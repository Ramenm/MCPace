import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
import {
	auditSourceText,
	buildTestQualityReport,
	compareTestQualityBaseline,
} from "../../scripts/test-quality-audit.mjs";

const metricNames = [
	"sourceTextAssertions",
	"skippedOrTodo",
	"fixedSleeps",
	"emptyTestBodies",
	"directRunnerRanges",
];

test("test-quality audit reports deterministic review signals with file and line evidence", () => {
	const source = [
		'import fs from "node:fs";',
		'const implementation = fs.readFileSync("src/example.js", "utf8");',
		'test("source contract", () => {',
		'  assert.match(implementation, /unsafeCall/);',
		'});',
		'test.skip("platform fixture", () => { assert.ok(true); });',
		'test.todo("future behavior");',
		'test("fixed wait", async () => {',
		'  await new Promise((resolve) => setTimeout(resolve, 500));',
		'  assert.ok(true);',
		'});',
		'test("empty", () => {',
		'});',
	].join("\n");

	assert.deepEqual(auditSourceText(source, { path: "tests/node/example.test.mjs", scope: "test" }), [
		{
			category: "sourceTextAssertions",
			path: "tests/node/example.test.mjs",
			line: 4,
			evidence: "assert.match(implementation, /unsafeCall/);",
		},
		{
			category: "skippedOrTodo",
			path: "tests/node/example.test.mjs",
			line: 6,
			evidence: 'test.skip("platform fixture", () => { assert.ok(true); });',
		},
		{
			category: "skippedOrTodo",
			path: "tests/node/example.test.mjs",
			line: 7,
			evidence: 'test.todo("future behavior");',
		},
		{
			category: "fixedSleeps",
			path: "tests/node/example.test.mjs",
			line: 9,
			evidence: "await new Promise((resolve) => setTimeout(resolve, 500));",
		},
		{
			category: "emptyTestBodies",
			path: "tests/node/example.test.mjs",
			line: 12,
			evidence: 'test("empty", () => {',
		},
	]);
});

test("command audit flags direct index slicing of the shared node test runner", () => {
	const source =
		'"test:part": "node scripts/run-node-tests.mjs --from-index 0 --to-index 6"';
	assert.deepEqual(
		auditSourceText(source, { path: "package.json", scope: "command" }),
		[
			{
				category: "directRunnerRanges",
				path: "package.json",
				line: 1,
				evidence: source,
			},
			{
				category: "directRunnerRanges",
				path: "package.json",
				line: 1,
				evidence: source,
			},
		],
	);
});

test("bounded allowlist entries suppress only their declared existing count", () => {
	const findings = [
		...Array.from({ length: 3 }, (_, index) => ({
			category: "sourceTextAssertions",
			path: "tests/node/static-contract.test.mjs",
			line: index + 1,
			evidence: `assert.match(source, /${index}/);`,
		})),
		{
			category: "fixedSleeps",
			path: "tests/node/runtime.test.mjs",
			line: 9,
			evidence: "setTimeout(resolve, 50)",
		},
	];
	const report = buildTestQualityReport(findings, {
		allowlist: [
			{
				category: "sourceTextAssertions",
				path: "tests/node/static-contract.test.mjs",
				maxCount: 2,
				reason: "Static architecture contract intentionally inspects source boundaries.",
			},
		],
	});
	assert.deepEqual(report.rawCounts, {
		sourceTextAssertions: 3,
		skippedOrTodo: 0,
		fixedSleeps: 1,
		emptyTestBodies: 0,
		directRunnerRanges: 0,
	});
	assert.deepEqual(report.allowedCounts, {
		sourceTextAssertions: 2,
		skippedOrTodo: 0,
		fixedSleeps: 0,
		emptyTestBodies: 0,
		directRunnerRanges: 0,
	});
	assert.deepEqual(report.metrics, {
		sourceTextAssertions: 1,
		skippedOrTodo: 0,
		fixedSleeps: 1,
		emptyTestBodies: 0,
		directRunnerRanges: 0,
	});
});

test("baseline comparison permits equal or improved metrics and rejects regressions", () => {
	const baseline = {
		schema: "mcpace.testQualityBaseline.v1",
		metrics: Object.fromEntries(metricNames.map((name) => [name, 2])),
		allowlist: [],
	};
	const equal = compareTestQualityBaseline(
		{ metrics: Object.fromEntries(metricNames.map((name) => [name, 2])) },
		baseline,
	);
	assert.equal(equal.status, "pass");
	assert.deepEqual(equal.regressions, []);

	const improved = compareTestQualityBaseline(
		{ metrics: Object.fromEntries(metricNames.map((name) => [name, 1])) },
		baseline,
	);
	assert.equal(improved.status, "pass");

	const regressed = compareTestQualityBaseline(
		{
			metrics: {
				...Object.fromEntries(metricNames.map((name) => [name, 2])),
				fixedSleeps: 3,
			},
		},
		baseline,
	);
	assert.equal(regressed.status, "failed");
	assert.deepEqual(regressed.regressions, [
		{ category: "fixedSleeps", baseline: 2, actual: 3, delta: 1 },
	]);
});

test("allowlist entries require exact paths, bounded counts, and a non-empty reason", () => {
	for (const entry of [
		{
			category: "sourceTextAssertions",
			path: "../outside.test.mjs",
			maxCount: 1,
			reason: "invalid path",
		},
		{
			category: "sourceTextAssertions",
			path: "tests/node/static-contract.test.mjs",
			maxCount: -1,
			reason: "invalid count",
		},
		{
			category: "sourceTextAssertions",
			path: "tests/node/static-contract.test.mjs",
			maxCount: 1,
			reason: "   ",
		},
	]) {
		assert.throws(
			() => buildTestQualityReport([], { allowlist: [entry] }),
			/release-relative|non-negative|reason/i,
		);
	}
});

test("test-quality audit ignores review-pattern text inside comments and string fixtures", () => {
	const source = [
		'const fixture = "test.skip(\\\"not real\\\") setTimeout(resolve, 500) assert.match(source, /x/)";',
		'// test.todo("not real");',
		'test("real behavior", () => { assert.equal(fixture.length > 0, true); });',
	].join("\n");
	assert.deepEqual(
		auditSourceText(source, { path: "tests/node/strings.test.mjs", scope: "test" }),
		[],
	);
});


test("CI runs the test-quality ratchet immediately after the Node test suite", () => {
	const result = spawnSync(
		process.execPath,
		["scripts/check-ci.mjs", "--list", "--json"],
		{ cwd: repoRoot, encoding: "utf8", windowsHide: true },
	);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const payload = JSON.parse(result.stdout);
	const labels = payload.steps.map((step) => step.label);
	const tests = labels.indexOf("test:npm");
	const quality = labels.indexOf("check:test-quality");
	assert.notEqual(tests, -1);
	assert.equal(quality, tests + 1);
	assert.match(
		payload.steps[quality].command,
		/test-quality-audit\.mjs --json --check/,
	);
});

test("quality allowlist utilization must match the baseline exactly", () => {
	const allowlist = [
		{
			category: "sourceTextAssertions",
			path: "tests/node/static-contract.test.mjs",
			maxCount: 2,
			reason: "Static architecture contract intentionally inspects source boundaries.",
		},
	];
	const baseline = {
		schema: "mcpace.testQualityBaseline.v1",
		metrics: Object.fromEntries(metricNames.map((name) => [name, 0])),
		allowlist,
	};
	const finding = (line) => ({
		category: "sourceTextAssertions",
		path: "tests/node/static-contract.test.mjs",
		line,
		evidence: `assert.match(source, /${line}/);`,
	});

	const exact = compareTestQualityBaseline(
		buildTestQualityReport([finding(1), finding(2)], { allowlist }),
		baseline,
	);
	assert.equal(exact.status, "pass");
	assert.deepEqual(exact.allowlistDebt, []);
	assert.deepEqual(exact.allowlistRegressions, []);

	const partial = compareTestQualityBaseline(
		buildTestQualityReport([finding(1)], { allowlist }),
		baseline,
	);
	assert.equal(partial.status, "failed");
	assert.deepEqual(partial.allowlistDebt, [
		{
			category: "sourceTextAssertions",
			path: "tests/node/static-contract.test.mjs",
			expected: 2,
			actual: 1,
			unused: 1,
		},
	]);

	const unused = compareTestQualityBaseline(
		buildTestQualityReport([], { allowlist }),
		baseline,
	);
	assert.equal(unused.status, "failed");
	assert.equal(unused.allowlistDebt[0].unused, 2);

	const exceeded = compareTestQualityBaseline(
		buildTestQualityReport([finding(1), finding(2), finding(3)], { allowlist }),
		baseline,
	);
	assert.equal(exceeded.status, "failed");
	assert.deepEqual(exceeded.allowlistRegressions, [
		{
			category: "sourceTextAssertions",
			path: "tests/node/static-contract.test.mjs",
			expected: 2,
			actual: 3,
			delta: 1,
		},
	]);
});
