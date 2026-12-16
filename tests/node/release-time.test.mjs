import assert from "node:assert/strict";
import test from "node:test";

import { resolveReleaseTime } from "../../scripts/lib/release-time.mjs";

test("fixed release timestamps resolve to one deterministic UTC instant", () => {
	assert.deepEqual(resolveReleaseTime("210526-120059"), {
		stamp: "210526-120059",
		generatedAt: "2026-05-21T12:00:59.000Z",
	});
});

test("implicit release timestamps use UTC components from one validated Date", () => {
	assert.deepEqual(
		resolveReleaseTime(null, new Date("2026-07-28T23:04:05.678Z")),
		{
			stamp: "280726-230405",
			generatedAt: "2026-07-28T23:04:05.000Z",
		},
	);
});

test("release time rejects impossible calendar and clock values", () => {
	for (const value of [
		"",
		"210526-12005",
		"310226-120000",
		"210526-240000",
		"210526-126000",
		"210526-120060",
	]) {
		assert.throws(() => resolveReleaseTime(value), /release timestamp/i, value);
	}
});

test("release time rejects invalid or coercible clock objects", () => {
	assert.throws(() => resolveReleaseTime(null, new Date(Number.NaN)), /valid Date/i);
	assert.throws(() => resolveReleaseTime(null, "2026-07-28T00:00:00Z"), /valid Date/i);
	assert.throws(() => resolveReleaseTime(null, null), /valid Date/i);
});

test("release time rejects caller objects without invoking coercion or proxy traps", () => {
	let coercions = 0;
	const timestamp = {
		toString() {
			coercions += 1;
			return "210526-120059";
		},
	};
	assert.throws(() => resolveReleaseTime(timestamp), /release timestamp/i);
	assert.equal(coercions, 0);

	let prototypeTraps = 0;
	const clock = new Proxy(new Date("2026-07-28T00:00:00Z"), {
		getPrototypeOf() {
			prototypeTraps += 1;
			throw new Error("prototype trap must not run");
		},
	});
	assert.throws(() => resolveReleaseTime(null, clock), /valid Date/i);
	assert.equal(prototypeTraps, 0);
});
