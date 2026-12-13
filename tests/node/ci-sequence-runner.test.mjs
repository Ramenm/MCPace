import assert from "node:assert/strict";
import test from "node:test";

import { runCiSequence } from "../../scripts/lib/ci-sequence-runner.mjs";

test("CI sequence stops after the first failed step", async () => {
	const calls = [];
	const result = await runCiSequence(
		[{ label: "one" }, { label: "two" }, { label: "three" }],
		{
			async runStep(step) {
				calls.push(step.label);
				return {
					label: step.label,
					status: step.label === "two" ? 7 : 0,
					signal: null,
					error: null,
					timedOut: false,
				};
			},
		},
	);

	assert.deepEqual(calls, ["one", "two"]);
	assert.equal(result.status, "fail");
	assert.equal(result.failedStep, "two");
	assert.equal(result.exitCode, 7);
	assert.equal(result.results.length, 2);
});

test("CI sequence reports pass only after every step completes", async () => {
	const result = await runCiSequence(
		[{ label: "one" }, { label: "two" }],
		{
			async runStep(step) {
				return {
					label: step.label,
					status: 0,
					signal: null,
					error: null,
					timedOut: false,
				};
			},
		},
	);
	assert.equal(result.status, "pass");
	assert.equal(result.failedStep, null);
	assert.equal(result.exitCode, 0);
	assert.equal(result.results.length, 2);
});
