import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
import {
	createTestRunPlan,
	parseTestRunOptions,
} from "../../scripts/lib/test-run-plan.mjs";

const files = Array.from({ length: 17 }, (_, index) => `tests/t${String(index).padStart(2, "0")}.test.mjs`);

function parse(args) {
	return parseTestRunOptions(args);
}

test("positive integer options reject zero, negative, fractional, missing, and duplicated values", () => {
	for (const option of ["--chunk-size", "--repeat"]) {
		for (const value of ["0", "-1", "1.5", "NaN", ""]) {
			const args = value === "" ? [option] : [option, value];
			assert.throws(() => parse(args), /positive integer|requires a value/i, `${option} ${value}`);
		}
		assert.throws(() => parse([option, "2", option, "3"]), /duplicate option/i);
	}
});

test("range options are paired, ordered, non-empty, and bounded by the discovered files", () => {
	for (const args of [
		["--from-index", "1"],
		["--to-index", "2"],
		["--from-index", "2", "--to-index", "2"],
		["--from-index", "3", "--to-index", "2"],
	]) {
		assert.throws(() => parse(args), /range|from-index|to-index/i);
	}
	const options = parse(["--from-index", "2", "--to-index", "5"]);
	assert.deepEqual(createTestRunPlan(files, options).rounds[0].files, files.slice(2, 5));
	assert.throws(
		() => createTestRunPlan(files, parse(["--from-index", "2", "--to-index", "99"])),
		/outside|file count/i,
	);
});

test("unknown, duplicate boolean, and incompatible options fail closed", () => {
	assert.throws(() => parse(["--unknown"]), /unknown option/i);
	assert.throws(() => parse(["--quiet", "--quiet"]), /duplicate option/i);
	assert.throws(() => parse(["--seed", "1"]), /requires --shuffle/i);
	assert.throws(() => parse(["--no-chunk", "--chunk-size", "4"]), /incompatible/i);
});

test("stable plan covers every selected file exactly once per round", () => {
	for (const chunkSize of [1, 2, 6, files.length, files.length + 10]) {
		for (const repeat of [1, 2, 4]) {
			const plan = createTestRunPlan(
				files,
				parse(["--chunk-size", String(chunkSize), "--repeat", String(repeat)]),
			);
			assert.equal(plan.rounds.length, repeat);
			assert.equal(plan.selectedCount, files.length);
			assert.equal(plan.totalFileExecutions, files.length * repeat);
			for (const round of plan.rounds) {
				assert.deepEqual(round.files, files);
				assert.deepEqual(round.chunks.flat(), files);
				assert.equal(round.chunks.every((chunk) => chunk.length > 0), true);
				assert.equal(round.chunks.every((chunk) => chunk.length <= chunkSize), true);
			}
		}
	}
});

test("reverse and deterministic shuffle have defined reproducible behavior", () => {
	const reversed = createTestRunPlan(files, parse(["--reverse", "--chunk-size", "5"]));
	assert.deepEqual(reversed.rounds[0].files, [...files].reverse());

	const options = parse(["--shuffle", "--seed", "20260728", "--repeat", "3", "--chunk-size", "4"]);
	const first = createTestRunPlan(files, options);
	const second = createTestRunPlan(files, options);
	assert.deepEqual(first, second);
	assert.notDeepEqual(first.rounds[0].files, files);
	assert.notDeepEqual(first.rounds[0].files, first.rounds[1].files);
	assert.notDeepEqual(
		first.rounds[0].files,
		createTestRunPlan(files, parse(["--shuffle", "--seed", "7"])).rounds[0].files,
	);
	for (const round of first.rounds) {
		assert.deepEqual([...round.files].sort(), [...files].sort());
	}
});

test("shuffle then reverse composition is explicit", () => {
	const shuffled = createTestRunPlan(files, parse(["--shuffle", "--seed", "42"]));
	const combined = createTestRunPlan(files, parse(["--shuffle", "--seed", "42", "--reverse"]));
	assert.deepEqual(combined.rounds[0].files, [...shuffled.rounds[0].files].reverse());
});

test("non-list plans cannot silently select zero tests", () => {
	assert.throws(() => createTestRunPlan([], parse([])), /zero tests|no test files/i);
	const listed = createTestRunPlan([], parse(["--list"]));
	assert.equal(listed.selectedCount, 0);
	assert.deepEqual(listed.rounds, []);
});

test("test file inventory must be unique and valid", () => {
	assert.throws(() => createTestRunPlan(["a", "a"], parse([])), /duplicate test file/i);
	assert.throws(() => createTestRunPlan([""], parse([])), /test file/i);
});

test("CLI rejects zero chunk size and empty ranges without hanging", () => {
	const script = path.join(repoRoot, "scripts", "run-node-tests.mjs");
	for (const args of [
		["--list", "--chunk-size", "0"],
		["--list", "--from-index", "2", "--to-index", "2"],
		["--list", "--chunk-size"],
	]) {
		const result = spawnSync(process.execPath, [script, ...args], {
			cwd: repoRoot,
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		});
		assert.equal(result.signal, null, `${args.join(" ")} timed out`);
		assert.notEqual(result.status, 0, `${args.join(" ")} unexpectedly passed`);
		assert.match(`${result.stdout}${result.stderr}`, /chunk-size|range|value/i);
	}
});
