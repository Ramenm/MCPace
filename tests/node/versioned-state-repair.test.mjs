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

test("corrupt state never defaults to missing or empty", () => {
	for (const corrupt of [
		Buffer.from("{"),
		Buffer.from("null"),
		canonicalMutation(encode({ a: 1 }), (value) => { value.payload.a = 2; }),
	]) {
		const store = createVersionedStateStore({
			schema: SCHEMA,
			initialBytes: corrupt,
			randomBytes: randomSequence(0x66),
		});
		expectCode(() => store.read(), "STATE_CORRUPT");
		expectCode(
			() => store.commit({ expectedRevision: null, payload: {} }),
			"STATE_CORRUPT",
		);
	}
});
test("repair quarantines exact bytes, rotates epoch, and permanently fences stale writers", () => {
	const original = encode({ value: "old" }, revision(EPOCH_A, 7));
	const corrupt = canonicalMutation(original, (value) => { value.payload.value = "tampered"; });
	const corruptDigest = sha256(corrupt);
	const auditEvents = [];
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0x77),
		auditSink: (event) => auditEvents.push(event),
	});

	const repaired = store.repair({
		expectedCorruptBytesSha256: corruptDigest,
		replacementPayload: { recovered: true },
		reason: "operator-repair",
	});
	assert.equal(repaired.status, "repaired");
	assert.deepEqual(repaired.revision, revision(`epoch:${"77".repeat(32)}`, 1));
	assert.notEqual(repaired.revision.epoch, EPOCH_A);
	assert.deepEqual(store.read().payload, { recovered: true });

	const quarantine = store.quarantineRecords();
	assert.equal(quarantine.length, 1);
	assert.equal(quarantine[0].byteLength, corrupt.byteLength);
	assert.equal(quarantine[0].bytesSha256, corruptDigest);
	assert.match(quarantine[0].repairIntentSha256, /^sha256:[0-9a-f]{64}$/u);
	assert.equal("bytes" in quarantine[0], false);
	assert.deepEqual(store.readQuarantinedBytes(corruptDigest), corrupt);
	assert.notEqual(store.readQuarantinedBytes(corruptDigest), corrupt);
	assert.deepEqual(auditEvents.map((event) => event.type), ["state-repaired"]);

	expectCode(
		() => store.commit({
			expectedRevision: revision(EPOCH_A, 7),
			payload: { stale: true },
		}),
		"REVISION_CONFLICT",
	);
});
test("repair quarantine is idempotent across failure between quarantine and replacement", () => {
	const corrupt = Buffer.from('{"broken":true');
	const digest = sha256(corrupt);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0x88, 0x99),
	});

	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { recovered: true },
			reason: "operator-repair",
			failpoint: "after-quarantine-before-replace",
		}),
		"QUARANTINED_BEFORE_REPLACE",
	);
	expectCode(() => store.read(), "STATE_CORRUPT");
	assert.equal(store.quarantineRecords().length, 1);
	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { recovered: "different" },
			reason: "operator-repair",
		}),
		"QUARANTINE_CONFLICT",
	);

	const repaired = store.repair({
		expectedCorruptBytesSha256: digest,
		replacementPayload: { recovered: true },
		reason: "operator-repair",
	});
	assert.equal(repaired.revision.epoch, `epoch:${"99".repeat(32)}`);
	assert.equal(store.quarantineRecords().length, 1);
});
test("repair audit failure reports committed replacement and cannot be retried as corruption", () => {
	const corrupt = Buffer.from("{");
	const digest = sha256(corrupt);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0xaa),
		auditSink() {
			throw new Error("audit unavailable");
		},
	});
	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { recovered: true },
			reason: "operator-repair",
		}),
		"REPAIR_COMMITTED_AUDIT_FAILED",
		(error) => error.details?.retrySafe === false && error.details?.committedRevision?.generation === 1,
	);
	assert.deepEqual(store.read().payload, { recovered: true });
	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { recovered: true },
			reason: "operator-repair",
		}),
		"REPAIR_NOT_ALLOWED",
	);
});
test("repair rejects missing, valid, changed corruption, and unsafe reasons", () => {
	const missing = createVersionedStateStore({ schema: SCHEMA });
	expectCode(
		() => missing.repair({
			expectedCorruptBytesSha256: sha256(Buffer.from("{")),
			replacementPayload: {},
			reason: "operator-repair",
		}),
		"REPAIR_NOT_ALLOWED",
	);

	const valid = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: encode({ ok: true }),
	});
	expectCode(
		() => valid.repair({
			expectedCorruptBytesSha256: sha256(valid.snapshotBytes()),
			replacementPayload: {},
			reason: "operator-repair",
		}),
		"REPAIR_NOT_ALLOWED",
	);

	const corrupt = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: Buffer.from("{"),
		randomBytes: randomSequence(0xbb),
	});
	expectCode(
		() => corrupt.repair({
			expectedCorruptBytesSha256: `sha256:${"00".repeat(32)}`,
			replacementPayload: {},
			reason: "operator-repair",
		}),
		"CORRUPT_STATE_CHANGED",
	);
	expectCode(
		() => corrupt.repair({
			expectedCorruptBytesSha256: sha256(Buffer.from("{")),
			replacementPayload: {},
			reason: "free form reason!",
		}),
		"INVALID_REPAIR_REASON",
	);
});
test("retrying a quarantined repair cannot change its audit reason", () => {
	const corrupt = Buffer.from("{");
	const digest = sha256(corrupt);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0x31, 0x32),
	});
	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { recovered: true },
			reason: "operator-repair",
			failpoint: "after-quarantine-before-replace",
		}),
		"QUARANTINED_BEFORE_REPLACE",
	);
	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { recovered: true },
			reason: "different-repair",
		}),
		"QUARANTINE_METADATA_CONFLICT",
	);
	assert.equal(store.quarantineRecords().length, 1);
});
test("quarantine metadata and bytes are immutable caller snapshots", () => {
	const corrupt = Buffer.from("{");
	const digest = sha256(corrupt);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0xef),
	});
	store.repair({
		expectedCorruptBytesSha256: digest,
		replacementPayload: { ok: true },
		reason: "operator-repair",
	});
	const records = store.quarantineRecords();
	assert.equal(Object.isFrozen(records), true);
	assert.equal(Object.isFrozen(records[0]), true);
	const copy = store.readQuarantinedBytes(digest);
	copy.fill(0);
	assert.deepEqual(store.readQuarantinedBytes(digest), corrupt);
});
test("repair failure before quarantine leaves no side effects", () => {
	const corrupt = Buffer.from("{");
	const digest = sha256(corrupt);
	const store = createVersionedStateStore({
		schema: SCHEMA,
		initialBytes: corrupt,
		randomBytes: randomSequence(0xf1, 0xf2),
	});
	expectCode(
		() => store.repair({
			expectedCorruptBytesSha256: digest,
			replacementPayload: { ok: true },
			reason: "operator-repair",
			failpoint: "before-quarantine",
		}),
		"SIMULATED_BEFORE_QUARANTINE",
	);
	assert.deepEqual(store.snapshotBytes(), corrupt);
	assert.deepEqual(store.quarantineRecords(), []);
	const repaired = store.repair({
		expectedCorruptBytesSha256: digest,
		replacementPayload: { ok: true },
		reason: "operator-repair",
	});
	assert.equal(repaired.revision.epoch, `epoch:${"f2".repeat(32)}`);
});
