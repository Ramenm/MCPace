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

test("state envelope is deterministic and binds every revision and payload field", () => {
	const left = encode({ z: 3, nested: { b: 2, a: 1 } }, revision(EPOCH_A, 7));
	const right = encode({ nested: { a: 1, b: 2 }, z: 3 }, revision(EPOCH_A, 7));
	assert.deepEqual(left, right);

	const decoded = decodeStateEnvelope(left, POLICY);
	assert.equal(decoded.schema, SCHEMA);
	assert.equal(decoded.version, 1);
	assert.deepEqual(decoded.revision, revision(EPOCH_A, 7));
	assert.deepEqual(decoded.payload, { nested: { a: 1, b: 2 }, z: 3 });
	assert.match(decoded.stateSha256, /^sha256:[0-9a-f]{64}$/u);
	assert.ok(Object.isFrozen(decoded));
	assert.ok(Object.isFrozen(decoded.revision));
	assert.ok(Object.isFrozen(decoded.payload));

	for (const candidate of [
		encode({ z: 3, nested: { b: 2, a: 1 } }, revision(EPOCH_B, 7)),
		encode({ z: 3, nested: { b: 2, a: 1 } }, revision(EPOCH_A, 8)),
		encode({ z: 4, nested: { b: 2, a: 1 } }, revision(EPOCH_A, 7)),
		encode({ z: 3, nested: { b: 2, a: 1 } }, revision(EPOCH_A, 7), {
			schema: "mcpace.other-state.v1",
		}),
		encode({ z: 3, nested: { b: 2, a: 1 } }, revision(EPOCH_A, 7), { version: 2 }),
	]) {
		assert.notDeepEqual(candidate, left);
	}
});
test("state checksum rejects tampering with epoch, generation, schema, version, or payload", () => {
	const bytes = encode({ value: 1 }, revision(EPOCH_A, 9));
	for (const [name, mutate, policy] of [
		["epoch", (value) => { value.epoch = EPOCH_B; }, POLICY],
		["generation", (value) => { value.generation = 10; }, POLICY],
		["payload", (value) => { value.payload.value = 2; }, POLICY],
		[
			"schema",
			(value) => { value.schema = "mcpace.other-state.v1"; },
			{ ...POLICY, expectedSchema: "mcpace.other-state.v1" },
		],
		[
			"version",
			(value) => { value.version = 2; },
			{ ...POLICY, supportedVersions: [1, 2] },
		],
	]) {
		expectCode(
			() => decodeStateEnvelope(canonicalMutation(bytes, mutate), policy),
			"STATE_CHECKSUM_MISMATCH",
			(error) => error.details?.protectedFields?.includes(name) === true,
		);
	}
});
test("state decoder rejects malformed, non-canonical, oversized, invalid UTF-8, and ambiguous envelopes", () => {
	expectCode(() => decodeStateEnvelope(Buffer.from("{"), POLICY), "MALFORMED_STATE");
	expectCode(
		() => decodeStateEnvelope(Buffer.concat([encode({ ok: true }), Buffer.from("\n")]), POLICY),
		"NON_CANONICAL_STATE",
	);
	expectCode(
		() => decodeStateEnvelope(encode({ text: "0123456789" }), { ...POLICY, maxInputBytes: 16 }),
		"STATE_INPUT_LIMIT",
	);
	expectCode(
		() => decodeStateEnvelope(Buffer.from([0xff, 0xfe, 0xfd]), POLICY),
		"INVALID_STATE_UTF8",
	);
	const bytes = encode({ value: 1 });
	expectCode(
		() => decodeStateEnvelope(canonicalMutation(bytes, (value) => { value.extra = true; }), POLICY),
		"UNKNOWN_ENVELOPE_FIELD",
	);
	expectCode(
		() => decodeStateEnvelope(canonicalMutation(bytes, (value) => { delete value.generation; }), POLICY),
		"INVALID_ENVELOPE",
	);
	expectCode(
		() => decodeStateEnvelope(bytes, { ...POLICY, expectedSchema: "mcpace.wrong.v1" }),
		"SCHEMA_MISMATCH",
	);
	expectCode(
		() => decodeStateEnvelope(encode({ value: 1 }, revision(), { version: 2 }), POLICY),
		"UNSUPPORTED_STATE_VERSION",
	);
	const canonical = encode({ duplicate: true }).toString("utf8");
	const duplicateGeneration = canonical.replace(
		'"generation":1,',
		'"generation":1,"generation":1,',
	);
	expectCode(
		() => decodeStateEnvelope(Buffer.from(duplicateGeneration), POLICY),
		"NON_CANONICAL_STATE",
	);
});
test("state envelope validates inert metadata, revision shape, and canonical limits", () => {
	expectCode(() => encode({ ok: true }, revision(EPOCH_A, -1)), "INVALID_REVISION");
	expectCode(() => encode({ ok: true }, revision("epoch:short", 1)), "INVALID_REVISION");
	expectCode(
		() => encode({ ok: true }, revision(), { schema: " padded " }),
		"INVALID_STATE_SCHEMA",
	);
	expectCode(() => encode({ ok: true }, revision(), { version: 0 }), "INVALID_STATE_VERSION");
	expectCode(
		() => encodeStateEnvelope({
			schema: SCHEMA,
			version: 1,
			revision: revision(),
			payload: { a: { b: { c: true } } },
		}, { canonicalLimits: { maxDepth: 2 } }),
		"STATE_DEPTH_LIMIT",
	);

	let invoked = false;
	const accessorRevision = {};
	Object.defineProperty(accessorRevision, "epoch", {
		enumerable: true,
		get() {
			invoked = true;
			return EPOCH_A;
		},
	});
	Object.defineProperty(accessorRevision, "generation", {
		enumerable: true,
		value: 1,
	});
	expectCode(() => encode({ ok: true }, accessorRevision), "INVALID_REVISION");
	assert.equal(invoked, false);
});
test("committed revisions start at one and decoder policy arrays are inert", () => {
	expectCode(() => encode({ value: 1 }, revision(EPOCH_A, 0)), "INVALID_REVISION");

	let invoked = false;
	const versions = [];
	Object.defineProperty(versions, "0", {
		enumerable: true,
		get() {
			invoked = true;
			return 1;
		},
	});
	versions.length = 1;
	expectCode(
		() => decodeStateEnvelope(encode({ value: 1 }), {
			expectedSchema: SCHEMA,
			supportedVersions: versions,
		}),
		"INVALID_DECODER_POLICY",
	);
	assert.equal(invoked, false);
});
test("generated payload insertion orders preserve full envelope bytes", () => {
	let seed = 0x51a7e;
	const next = () => {
		seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
		return seed;
	};
	const keys = ["alpha", "Beta", "z", "ä", "nested"];
	const values = { alpha: 1, Beta: false, z: null, "ä": "utf8", nested: { b: 2, a: 1 } };
	const expected = encode(values, revision(EPOCH_A, 9));
	for (let round = 0; round < 256; round += 1) {
		const shuffled = [...keys];
		for (let index = shuffled.length - 1; index > 0; index -= 1) {
			const swap = next() % (index + 1);
			[shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
		}
		const payload = {};
		for (const key of shuffled) payload[key] = values[key];
		assert.deepEqual(encode(payload, revision(EPOCH_A, 9)), expected);
	}
});
test("decoder and store policies reject accessors, symbols, and unknown fields without invoking them", () => {
	let invoked = false;
	const versions = [];
	Object.defineProperty(versions, "0", {
		enumerable: true,
		get() {
			invoked = true;
			return 1;
		},
	});
	versions.length = 1;
	expectCode(
		() => decodeStateEnvelope(encode({ ok: true }), {
			expectedSchema: SCHEMA,
			supportedVersions: versions,
		}),
		"INVALID_DECODER_POLICY",
	);
	assert.equal(invoked, false);

	expectCode(
		() => createVersionedStateStore({ schema: SCHEMA, unknown: true }),
		"INVALID_STORE_OPTION",
	);
	const commitAccessor = {};
	Object.defineProperty(commitAccessor, "expectedRevision", {
		enumerable: true,
		get() {
			invoked = true;
			return null;
		},
	});
	Object.defineProperty(commitAccessor, "payload", { enumerable: true, value: {} });
	const store = createVersionedStateStore({ schema: SCHEMA, randomBytes: randomSequence(0xcc) });
	expectCode(() => store.commit(commitAccessor), "INVALID_COMMIT");
	assert.equal(invoked, false);
});
