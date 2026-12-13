import assert from "node:assert/strict";
import test from "node:test";
import {
	createVersionedStateStore,
	decodeStateEnvelope,
	encodeStateEnvelope,
} from "../../scripts/lib/versioned-state-model.mjs";
import {
	EPOCH_A,
	EPOCH_B,
	POLICY,
	SCHEMA,
	canonicalMutation,
	encode,
	expectCode,
	randomSequence,
	revision,
	sha256,
} from "./support/versioned-state-fixtures.mjs";

test("state store copies caller-owned initial bytes and snapshots canonical policy", () => {
	const original = new Uint8Array(encode({ value: "stable" }, revision(EPOCH_A, 4)));
	const limits = { maxDepth: 2 };
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: original,
		canonicalLimits: limits,
		randomBytes: randomSequence(0x33),
	});
	original.fill(0x7b);
	limits.maxDepth = 100;

	assert.deepEqual(store.read().payload, { value: "stable" });
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 4),
			payload: { a: { b: true } },
		}),
		"STATE_DEPTH_LIMIT",
	);
	expectCode(
		() => createVersionedStateStore({
			schema: SCHEMA,
			maxInputBytes: 8,
			initialBytes: Buffer.alloc(9),
		}),
		"STATE_INPUT_LIMIT",
	);
});
test("missing store creates an opaque epoch and uses full revision compare-and-swap", () => {
	const store = createVersionedStateStore({
		schema: SCHEMA,
		randomBytes: randomSequence(0x44),
	});
	assert.deepEqual(store.read(), { status: "missing" });

	const first = store.commit({ expectedRevision: null, payload: { value: 1 } });
	assert.equal(first.status, "committed");
	assert.deepEqual(first.revision, revision(`epoch:${"44".repeat(32)}`, 1));
	assert.deepEqual(store.read().revision, first.revision);

	expectCode(
		() => store.commit({ expectedRevision: null, payload: { value: 2 } }),
		"REVISION_CONFLICT",
	);
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_B, 1),
			payload: { value: 2 },
		}),
		"REVISION_CONFLICT",
	);

	const second = store.commit({ expectedRevision: first.revision, payload: { value: 2 } });
	assert.deepEqual(second.revision, revision(first.revision.epoch, 2));
	assert.equal(second.revision.epoch, first.revision.epoch);
});
test("epoch source must return exactly 32 copied bytes", () => {
	for (const randomBytes of [
		() => Buffer.alloc(31),
		() => Buffer.alloc(33),
		() => "not-bytes",
	]) {
		const store = createVersionedStateStore({ schema: SCHEMA, randomBytes });
		expectCode(
			() => store.commit({ expectedRevision: null, payload: { ok: true } }),
			"INVALID_EPOCH_SOURCE",
		);
	}

	const source = Buffer.alloc(32, 0x55);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		randomBytes: () => source,
	});
	const committed = store.commit({ expectedRevision: null, payload: { ok: true } });
	source.fill(0);
	assert.equal(committed.revision.epoch, `epoch:${"55".repeat(32)}`);
	assert.equal(store.read().revision.epoch, `epoch:${"55".repeat(32)}`);
});
test("aborted writes cannot reuse a consumed epoch", () => {
	const store = createVersionedStateStore({
		schema: SCHEMA,
		randomBytes: () => Buffer.alloc(32, 0x5a),
	});
	expectCode(
		() => store.commit({
			expectedRevision: null,
			payload: { value: 1 },
			failpoint: "before-replace",
		}),
		"SIMULATED_BEFORE_REPLACE",
	);
	expectCode(
		() => store.commit({ expectedRevision: null, payload: { value: 1 } }),
		"EPOCH_COLLISION",
	);
	assert.deepEqual(store.read(), { status: "missing" });
});
test("failure before replace preserves the previous committed bytes", () => {
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: encode({ value: "old" }, revision(EPOCH_A, 4)),
	});
	const before = store.snapshotBytes();
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 4),
			payload: { value: "new" },
			failpoint: "before-replace",
		}),
		"SIMULATED_BEFORE_REPLACE",
	);
	assert.deepEqual(store.snapshotBytes(), before);
	assert.deepEqual(store.read().payload, { value: "old" });
});
test("failure after replace preserves the new revision and makes blind retry conflict", () => {
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: encode({ value: "old" }, revision(EPOCH_A, 4)),
	});
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 4),
			payload: { value: "new" },
			failpoint: "after-replace-before-audit",
		}),
		"COMMITTED_BEFORE_AUDIT",
		(error) => error.details?.retrySafe === false && error.details?.committedRevision?.generation === 5,
	);
	const visible = store.read();
	assert.deepEqual(visible.revision, revision(EPOCH_A, 5));
	assert.deepEqual(visible.payload, { value: "new" });
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 4),
			payload: { value: "retry" },
		}),
		"REVISION_CONFLICT",
	);
});
test("audit failure after replace reports immutable committed state without payload disclosure", () => {
	const auditEvents = [];
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: encode({ value: 1 }, revision(EPOCH_A, 1)),
		auditSink(event) {
			auditEvents.push(event);
			assert.ok(Object.isFrozen(event));
			assert.ok(Object.isFrozen(event.revision));
			throw new Error("audit unavailable");
		},
	});
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 1),
			payload: { value: 2 },
		}),
		"COMMITTED_AUDIT_FAILED",
		(error) => error.details?.retrySafe === false && error.details?.committedRevision?.generation === 2,
	);
	assert.deepEqual(store.read().revision, revision(EPOCH_A, 2));
	assert.deepEqual(store.read().payload, { value: 2 });
	assert.equal(auditEvents.length, 1);
	assert.equal("payload" in auditEvents[0], false);
	assert.match(auditEvents[0].stateSha256, /^sha256:[0-9a-f]{64}$/u);
});
test("async audit sinks fail closed after the durable replacement", () => {
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: encode({ value: 1 }, revision(EPOCH_A, 1)),
		auditSink: async () => {},
	});
	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 1),
			payload: { value: 2 },
		}),
		"COMMITTED_AUDIT_FAILED",
	);
	assert.deepEqual(store.read().revision, revision(EPOCH_A, 2));
});
test("epoch collision budget is bounded and observed corrupt epochs cannot be reused", () => {
	expectCode(
		() => createVersionedStateStore({
			schema: SCHEMA,
			maxEpochAttempts: 65,
		}),
		"INVALID_STORE_OPTION",
	);

	const corrupt = canonicalMutation(
		encode({ value: "old" }, revision(EPOCH_A, 7)),
		(value) => { value.payload.value = "tampered"; },
	);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0x11, 0x22),
	});
	const repaired = store.repair({
		expectedCorruptBytesSha256: sha256(corrupt),
		replacementPayload: { recovered: true },
		reason: "operator-repair",
	});
	assert.equal(repaired.revision.epoch, EPOCH_B);
});
test("epoch allocation retries collisions, fails closed, and wraps source failure", () => {
	const existing = encode({ ok: true }, revision(`epoch:${"dd".repeat(32)}`, 1));
	const retrying = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: existing,
		randomBytes: randomSequence(0xdd, 0xee),
	});
	const repairedCorrupt = canonicalMutation(existing, (value) => { value.payload.ok = false; });
	const retryingRepair = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: repairedCorrupt,
		randomBytes: randomSequence(0xdd, 0xee),
	});
	const repaired = retryingRepair.repair({
		expectedCorruptBytesSha256: sha256(repairedCorrupt),
		replacementPayload: { ok: true },
		reason: "operator-repair",
	});
	assert.equal(repaired.revision.epoch, `epoch:${"ee".repeat(32)}`);
	assert.deepEqual(retrying.read().revision, revision(`epoch:${"dd".repeat(32)}`, 1));

	const colliding = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: repairedCorrupt,
		randomBytes: randomSequence(0xdd),
		maxEpochCollisionAttempts: 2,
	});
	expectCode(
		() => colliding.repair({
			expectedCorruptBytesSha256: sha256(repairedCorrupt),
			replacementPayload: { ok: true },
			reason: "operator-repair",
		}),
		"EPOCH_COLLISION",
	);

	const failedSource = createVersionedStateStore({
		schema: SCHEMA,
		randomBytes() {
			throw new Error("entropy unavailable");
		},
	});
	expectCode(
		() => failedSource.commit({ expectedRevision: null, payload: { ok: true } }),
		"EPOCH_SOURCE_FAILED",
	);
});
test("generation exhaustion is rejected before staging any replacement", () => {
	const maxRevision = revision(EPOCH_A, Number.MAX_SAFE_INTEGER);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: encode({ value: "max" }, maxRevision),
	});
	const before = store.snapshotBytes();
	expectCode(
		() => store.commit({ expectedRevision: maxRevision, payload: { value: "overflow" } }),
		"GENERATION_EXHAUSTED",
	);
	assert.deepEqual(store.snapshotBytes(), before);
});
test("synchronous store rejects asynchronous audit acknowledgement as committed-but-unconfirmed", async () => {
	const store = createVersionedStateStore({
		schema: SCHEMA,
		randomBytes: randomSequence(0xf3),
		auditSink: async () => {
			throw new Error("async audit unavailable");
		},
	});
	expectCode(
		() => store.commit({ expectedRevision: null, payload: { value: 1 } }),
		"COMMITTED_AUDIT_FAILED",
		(error) => error.details?.causeCode === "ASYNC_AUDIT_UNSUPPORTED" && error.details?.retrySafe === false,
	);
	assert.deepEqual(store.read().payload, { value: 1 });
	await new Promise((resolve) => setImmediate(resolve));
});
test("audit callbacks cannot re-enter durable transitions", () => {
	let store;
	store = createVersionedStateStore({
		schema: SCHEMA,
		randomBytes: randomSequence(0xf4),
		auditSink(event) {
			store.commit({ expectedRevision: event.revision, payload: { nested: true } });
		},
	});
	expectCode(
		() => store.commit({ expectedRevision: null, payload: { outer: true } }),
		"COMMITTED_AUDIT_FAILED",
		(error) => error.details?.causeCode === "REENTRANT_STATE_TRANSITION",
	);
	assert.deepEqual(store.read().revision, revision(`epoch:${"f4".repeat(32)}`, 1));
	assert.deepEqual(store.read().payload, { outer: true });
});
