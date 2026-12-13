import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

function readJson(relativePath) {
	return JSON.parse(fs.readFileSync(`${repoRoot}/${relativePath}`, "utf8"));
}

function runJson(script, args = []) {
	const result = spawnSync(process.execPath, [script, ...args], {
		cwd: repoRoot,
		encoding: "utf8",
		windowsHide: true,
		maxBuffer: 32 * 1024 * 1024,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return JSON.parse(result.stdout);
}

test("CI owns application architecture drift before the broad test suite", () => {
	const report = runJson("scripts/check-ci.mjs", ["--list", "--json", "--skip-native-proofs"]);
	const labels = report.steps.map((step) => step.label);
	const architectureIndex = labels.indexOf("check:application-architecture");
	const testsIndex = labels.indexOf("test:npm");
	assert.ok(architectureIndex >= 0, "missing check:application-architecture CI step");
	assert.ok(architectureIndex < testsIndex, "application architecture drift should fail before broad tests");
	assert.match(
		report.steps[architectureIndex].command,
		/application-architecture-audit\.mjs --json --enforce/,
	);
});

test("endgame reports exact application debt as warning instead of false closure", () => {
	const report = runJson("scripts/endgame-readiness.mjs", ["--json"]);
	const finding = report.findings.find((item) => item.id === "application-architecture-audit");
	assert.equal(finding?.status, "warn");
	assert.match(finding?.detail ?? "", /closureStatus=open/);
	assert.match(finding?.detail ?? "", /remainingRuntimeDebt=6/);
	assert.ok(
		report.endgameDefinition.some((item) =>
			item.includes("typed application boundary") && item.includes("dependency cycles"),
		),
	);
});

test("project assurance distinguishes architecture no-regression from completed migration", () => {
	const report = runJson("scripts/project-assurance.mjs", ["--json"]);
	const claim = report.claims.find((item) => item.id === "application-architecture-boundary");
	assert.ok(claim, "missing application-architecture-boundary assurance claim");
	assert.equal(claim.status, "warn");
	assert.match(claim.title, /CLI bridges|dependency cycles/i);
	assert.ok(claim.evidence.includes("reports/application-architecture-baseline.json"));
	assert.match(claim.nextCheck, /typed application/i);
});

test("source release contains application architecture scanner, baseline, tests, and design", () => {
	const manifest = readJson("release-manifest.json");
	for (const required of [
		"scripts/lib/rust-application-architecture-scan.mjs",
		"scripts/application-architecture-audit.mjs",
		"reports/application-architecture-baseline.json",
		"tests/node/application-architecture-audit.test.mjs",
		"tests/node/application-architecture-integration.test.mjs",
		"docs/superpowers/specs/2026-07-28-application-boundary-ratchet-design.md",
		"docs/superpowers/plans/2026-07-28-application-boundary-ratchet.md",
	]) {
		assert.ok(manifest.includePaths.includes(required), `release manifest missing ${required}`);
	}
});
