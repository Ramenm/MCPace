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

test("CI owns approval-authority drift before the broad test suite", () => {
	const report = runJson("scripts/check-ci.mjs", ["--list", "--json", "--skip-native-proofs"]);
	const labels = report.steps.map((step) => step.label);
	const approvalIndex = labels.indexOf("check:approval-authority");
	const testsIndex = labels.indexOf("test:npm");
	assert.ok(approvalIndex >= 0, "missing check:approval-authority CI step");
	assert.ok(approvalIndex < testsIndex, "approval-authority drift should fail before broad tests");
	assert.match(
		report.steps[approvalIndex].command,
		/approval-authority-audit\.mjs --json --enforce/,
	);
});

test("endgame reports exact caller-controlled authority debt without false closure", () => {
	const report = runJson("scripts/endgame-readiness.mjs", ["--json"]);
	const finding = report.findings.find((item) => item.id === "approval-authority-audit");
	assert.equal(finding?.status, "warn");
	assert.match(finding?.detail ?? "", /closureStatus=open/);
	assert.match(finding?.detail ?? "", /remainingRuntimeDebt=72/);
	assert.ok(
		report.endgameDefinition.some(
			(item) => item.includes("one-time approval receipts") && item.includes("caller-controlled allow"),
		),
	);
});

test("project assurance separates exact approval drift control from native receipt enforcement", () => {
	const report = runJson("scripts/project-assurance.mjs", ["--json"]);
	const claim = report.claims.find((item) => item.id === "approval-authority-boundary");
	assert.ok(claim, "missing approval-authority-boundary assurance claim");
	assert.equal(claim.status, "warn");
	assert.match(claim.title, /caller-controlled|approval/i);
	assert.ok(claim.evidence.includes("reports/approval-authority-baseline.json"));
	assert.ok(claim.evidence.includes("scripts/lib/approval-receipt-model.mjs"));
	assert.match(claim.nextCheck, /ConsumedApprovalReceipt/);
});

test("architecture inventory and guard share the exact approval authority debt", () => {
	const inventory = runJson("scripts/architecture-debt-inventory.mjs", ["--json"]);
	assert.equal(inventory.approvalAuthority.status, "pass");
	assert.equal(inventory.approvalAuthority.closureStatus, "open");
	assert.equal(inventory.approvalAuthority.occurrences, 76);
	assert.equal(inventory.approvalAuthority.remainingRuntimeDebt, 72);
	assert.equal(inventory.summary.approvalAuthorityOccurrences, 76);
	assert.equal(inventory.summary.approvalAuthorityRuntimeDebt, 72);

	const guard = runJson("scripts/architecture-boundary-guard.mjs", ["--json", "--enforce"]);
	assert.equal(guard.budgets.approvalAuthorityRuntimeDebt, 72);
	const checks = new Map(guard.checks.map((item) => [item.id, item]));
	assert.equal(checks.get("approval-authority-no-regression")?.ok, true);
	assert.equal(checks.get("approval-authority-runtime-debt")?.actual, 72);
});

test("source release contains approval oracle, scanner, baseline, tests, and plan", () => {
	const manifest = readJson("release-manifest.json");
	for (const required of [
		"scripts/lib/approval-receipt-model.mjs",
		"scripts/lib/rust-authority-scan.mjs",
		"scripts/approval-authority-audit.mjs",
		"reports/approval-authority-baseline.json",
		"tests/node/approval-receipt-model.test.mjs",
		"tests/node/approval-authority-audit.test.mjs",
		"tests/node/approval-authority-integration.test.mjs",
		"docs/superpowers/plans/2026-07-28-approval-authority-fitness.md",
		"docs/superpowers/handoffs/06-approval-receipts.md",
	]) {
		assert.ok(manifest.includePaths.includes(required), `release manifest missing ${required}`);
	}
});
