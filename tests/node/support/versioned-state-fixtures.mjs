import assert from "node:assert/strict";
import crypto from "node:crypto";
import { canonicalizeJson } from "../../../scripts/lib/canonical-json.mjs";
import {
	StateModelError,
	encodeStateEnvelope,
} from "../../../scripts/lib/versioned-state-model.mjs";

export const SCHEMA = "mcpace.example-state.v1";
export const EPOCH_A = `epoch:${"11".repeat(32)}`;
export const EPOCH_B = `epoch:${"22".repeat(32)}`;
export const POLICY = Object.freeze({
	expectedSchema: SCHEMA,
	supportedVersions: [1],
});

export function expectCode(callback, expectedCode, predicate = undefined) {
	assert.throws(callback, (error) => {
		assert.ok(error instanceof StateModelError, error?.stack ?? String(error));
		assert.equal(error.code, expectedCode);
		if (predicate) assert.equal(predicate(error), true);
		return true;
	});
}

export function revision(epoch = EPOCH_A, generation = 1) {
	return Object.freeze({ epoch, generation });
}

export function encode(payload, currentRevision = revision(), overrides = {}, options = {}) {
	return encodeStateEnvelope({
		schema: SCHEMA,
		version: 1,
		revision: currentRevision,
		payload,
		...overrides,
	}, options);
}

export function canonicalMutation(bytes, mutate) {
	const value = JSON.parse(Buffer.from(bytes).toString("utf8"));
	mutate(value);
	return Buffer.from(canonicalizeJson(value));
}

export function sha256(bytes) {
	return `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
}

export function randomSequence(...fillBytes) {
	let index = 0;
	return (size) => {
		assert.equal(size, 32);
		const fill = fillBytes[index] ?? fillBytes.at(-1) ?? 0x7f;
		index += 1;
		return Buffer.alloc(size, fill);
	};
}
