import assert from "node:assert/strict";
import test from "node:test";

import {
	MAX_PROCESS_ARGUMENT_BYTES,
	MAX_PROCESS_ENVIRONMENT_BYTES,
	boundedProcessString,
	copyDenseDataArray,
	normalizeProcessArguments,
	normalizeProcessEnvironment,
} from "../../scripts/lib/process-capability.mjs";

test("process strings enforce UTF-8 byte bounds rather than JavaScript character counts", () => {
	assert.equal(boundedProcessString("😀", "value", { maxBytes: 4 }), "😀");
	assert.throws(
		() => boundedProcessString("😀", "value", { maxBytes: 3 }),
		/UTF-8 bytes/u,
	);
});

test("dense process arrays are immutable copies with no inherited or named authority", () => {
	const source = ["one", "two"];
	const copy = copyDenseDataArray(source, "items");
	source[0] = "changed";
	assert.deepEqual(copy, ["one", "two"]);
	assert.equal(Object.isFrozen(copy), true);

	class DerivedArray extends Array {}
	assert.throws(() => copyDenseDataArray(new DerivedArray("value"), "items"), /plain array/u);
});

test("process arguments enforce aggregate byte bounds", () => {
	const item = "x".repeat(65_536);
	const oversized = Array.from({ length: 17 }, () => item);
	assert.ok(oversized.reduce((total, value) => total + Buffer.byteLength(value) + 1, 0) > MAX_PROCESS_ARGUMENT_BYTES);
	assert.throws(() => normalizeProcessArguments(oversized), /exceeds.*UTF-8 bytes/u);
});

test("process environments are immutable copies and enforce aggregate bytes", () => {
	const source = { PATH: "/bin", TOKEN: "secret" };
	const copy = normalizeProcessEnvironment(source);
	source.TOKEN = "changed";
	assert.equal(copy.TOKEN, "secret");
	assert.equal(Object.isFrozen(copy), true);
	assert.equal(Object.getPrototypeOf(copy), null);

	assert.throws(
		() => normalizeProcessEnvironment({ VALUE: "x".repeat(MAX_PROCESS_ENVIRONMENT_BYTES) }),
		/exceeds.*UTF-8 bytes/u,
	);
});
