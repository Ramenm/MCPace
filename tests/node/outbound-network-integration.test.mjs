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
		maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return JSON.parse(result.stdout);
}

test("CI owns the outbound network boundary ratchet before the broad test suite", () => {
	const report = runJson("scripts/check-ci.mjs", ["--list", "--json", "--skip-native-proofs"]);
	const labels = report.steps.map((step) => step.label);
	const boundaryIndex = labels.indexOf("check:network-boundaries");
	const testsIndex = labels.indexOf("test:npm");
	assert.ok(boundaryIndex >= 0, "missing check:network-boundaries CI step");
	assert.ok(boundaryIndex < testsIndex, "network boundary drift should fail before the broad test suite");
	assert.match(report.steps[boundaryIndex].command, /network-boundary-audit\.mjs --json --enforce/);
});

test("endgame reports tested outbound boundaries closed without drift", () => {
	const report = runJson("scripts/endgame-readiness.mjs", ["--json"]);
	const finding = report.findings.find((item) => item.id === "network-boundary-audit");
	assert.equal(finding?.status, "pass");
	assert.match(finding?.detail ?? "", /closureStatus=closed/);
	assert.match(finding?.detail ?? "", /remainingRuntimeDebt=0/);
	assert.ok(
		report.endgameDefinition.some((item) =>
			item.includes("post-resolution outbound network policy"),
		),
	);
});

test("project assurance reports native connector runtime closure", () => {
	const report = runJson("scripts/project-assurance.mjs", ["--json"]);
	const claim = report.claims.find((item) => item.id === "outbound-network-boundary");
	assert.ok(claim, "missing outbound-network-boundary assurance claim");
	assert.equal(claim.status, "pass");
	assert.match(claim.title, /runtime closure/i);
	assert.ok(claim.evidence.includes("reports/network-boundary-baseline.json"));
	assert.ok(claim.evidence.includes("tests/fixtures/outbound-policy-corpus.json"));
	assert.match(claim.nextCheck, /exact boundary baseline/i);
});

test("source release contains the policy oracle, scanner, exact baseline, and corpus", () => {
	const manifest = readJson("release-manifest.json");
	for (const required of [
		"scripts/lib/outbound-policy-model.mjs",
		"scripts/lib/rust-network-scan.mjs",
		"scripts/network-boundary-audit.mjs",
		"reports/network-boundary-baseline.json",
		"tests/fixtures/outbound-policy-corpus.json",
	]) {
		assert.ok(manifest.includePaths.includes(required), `release manifest missing ${required}`);
	}
});
