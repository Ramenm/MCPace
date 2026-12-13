import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

function readJson(relativePath) {
	return JSON.parse(fs.readFileSync(`${repoRoot}/${relativePath}`, "utf8"));
}


function stateDurabilityPolicy() {
	const baseline = readJson("reports/state-durability-baseline.json");
	assert.equal(baseline.schema, "mcpace.stateDurabilityBaseline.v1");
	assert.ok(Array.isArray(baseline.entries));
	assert.ok(Number.isSafeInteger(baseline.runtimeDebtCeiling));
	const count = (disposition) =>
		baseline.entries.filter((entry) => entry.disposition === disposition).length;
	const remainingRuntimeDebt = count("runtime-debt");
	assert.equal(baseline.runtimeDebtCeiling, remainingRuntimeDebt);
	return {
		findings: baseline.entries.length,
		remainingRuntimeDebt: baseline.runtimeDebtCeiling,
		ownedBoundaries: count("owned-boundary"),
		reviewedOptional: count("reviewed-optional"),
	};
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

test("CI owns exact state-durability drift before the broad test suite", () => {
	const report = runJson("scripts/check-ci.mjs", ["--list", "--json", "--skip-native-proofs"]);
	const labels = report.steps.map((step) => step.label);
	const durabilityIndex = labels.indexOf("check:state-durability");
	const testsIndex = labels.indexOf("test:npm");
	assert.ok(durabilityIndex >= 0, "missing check:state-durability CI step");
	assert.ok(durabilityIndex < testsIndex, "state-durability drift should fail before broad tests");
	assert.match(
		report.steps[durabilityIndex].command,
		/state-durability-audit\.mjs --json --enforce/,
	);
});

test("endgame reports exact persistence audit closure without asserting native proof", () => {
	const policy = stateDurabilityPolicy();
	const report = runJson("scripts/endgame-readiness.mjs", ["--json"]);
	const finding = report.findings.find((item) => item.id === "state-durability-audit");
	assert.equal(finding?.status, policy.remainingRuntimeDebt === 0 ? "pass" : "warn");
	assert.match(
		finding?.detail ?? "",
		new RegExp(`closureStatus=${policy.remainingRuntimeDebt === 0 ? "closed" : "open"}`),
	);
	assert.match(
		finding?.detail ?? "",
		new RegExp(`remainingRuntimeDebt=${policy.remainingRuntimeDebt}(?:,|$)`),
	);
	assert.ok(
		report.endgameDefinition.some(
			(item) => item.includes("persistent state") && item.includes("epoch") && item.includes("durable"),
		),
	);
});

test("project assurance separates exact durability drift control from native closure", () => {
	const report = runJson("scripts/project-assurance.mjs", ["--json"]);
	const claim = report.claims.find((item) => item.id === "state-durability-boundary");
	assert.ok(claim, "missing state-durability-boundary assurance claim");
	assert.equal(claim.status, stateDurabilityPolicy().remainingRuntimeDebt === 0 ? "pass" : "warn");
	assert.match(claim.title, /persistent|durability|state/i);
	assert.ok(claim.evidence.includes("reports/state-durability-baseline.json"));
	assert.ok(claim.evidence.includes("scripts/lib/versioned-state-model.mjs"));
	assert.ok(claim.evidence.includes("scripts/lib/rust-state-durability-scan.mjs"));
	assert.match(claim.nextCheck, /epoch|fencing|durab|crash|repair/i);
});

test("architecture inventory and guard derive state durability debt from the exact baseline", () => {
	const policy = stateDurabilityPolicy();
	const inventory = runJson("scripts/architecture-debt-inventory.mjs", ["--json"]);
	assert.equal(inventory.stateDurability.status, "pass");
	assert.equal(inventory.stateDurability.closureStatus, policy.remainingRuntimeDebt === 0 ? "closed" : "open");
	assert.equal(inventory.stateDurability.findings, policy.findings);
	assert.equal(
		inventory.stateDurability.remainingRuntimeDebt,
		policy.remainingRuntimeDebt,
	);
	assert.equal(inventory.stateDurability.baselineRuntimeDebt, policy.remainingRuntimeDebt);
	assert.equal(inventory.stateDurability.ownedBoundaries, policy.ownedBoundaries);
	assert.equal(inventory.stateDurability.reviewedOptional, policy.reviewedOptional);
	assert.equal(inventory.summary.stateDurabilityFindings, policy.findings);
	assert.equal(
		inventory.summary.stateDurabilityRuntimeDebt,
		policy.remainingRuntimeDebt,
	);

	const guard = runJson("scripts/architecture-boundary-guard.mjs", ["--json", "--enforce"]);
	assert.equal(guard.budgets.stateDurabilityRuntimeDebt, policy.remainingRuntimeDebt);
	assert.equal(
		guard.budgetSources.stateDurabilityRuntimeDebt,
		"reports/state-durability-baseline.json",
	);
	const checks = new Map(guard.checks.map((item) => [item.id, item]));
	assert.equal(checks.get("state-durability-no-regression")?.ok, true);
	assert.equal(
		checks.get("state-durability-runtime-debt")?.actual,
		policy.remainingRuntimeDebt,
	);
	assert.equal(
		checks.get("state-durability-runtime-debt")?.max,
		policy.remainingRuntimeDebt,
	);
});

test("source release contains state durability oracle, scanner, baseline, tests, and design", () => {
	const manifest = readJson("release-manifest.json");
	for (const required of [
		"scripts/lib/canonical-json.mjs",
		"scripts/lib/versioned-state-model.mjs",
		"scripts/lib/versioned-state/canonical-state.mjs",
		"scripts/lib/versioned-state/envelope.mjs",
		"scripts/lib/versioned-state/errors.mjs",
		"scripts/lib/versioned-state/store.mjs",
		"scripts/lib/versioned-state/validation.mjs",
		"scripts/lib/rust-state-durability-scan.mjs",
		"scripts/state-durability-audit.mjs",
		"reports/state-durability-baseline.json",
		"tests/node/canonical-json.test.mjs",
		"tests/node/versioned-state-model.test.mjs",
		"tests/node/state-durability-audit.test.mjs",
		"tests/node/state-durability-integration.test.mjs",
		"docs/superpowers/specs/2026-07-28-persistent-state-durability-design.md",
		"docs/superpowers/plans/2026-07-28-persistent-state-durability.md",
	]) {
		assert.ok(manifest.includePaths.includes(required), `release manifest missing ${required}`);
	}
});
