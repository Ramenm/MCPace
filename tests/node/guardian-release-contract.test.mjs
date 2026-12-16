import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const GUARDIAN_RELEASE_PATHS = Object.freeze([
	"docs/superpowers/specs/2026-07-28-parent-death-process-guardian-design.md",
	"docs/superpowers/plans/2026-07-28-parent-death-process-guardian.md",
	"scripts/lib/process-capability.mjs",
	"scripts/lib/process-tree.mjs",
	"scripts/lib/test-process-guardian-protocol.mjs",
	"scripts/lib/test-process-guardian.mjs",
	"scripts/lib/test-process-runner.mjs",
	"scripts/lib/ci-step-runner.mjs",
	"scripts/lib/ci-sequence-runner.mjs",
	"tests/fixtures/process/orchestrator-parent-death.mjs",
	"tests/fixtures/process/parent-death-target.mjs",
	"tests/fixtures/process/guardian-premature-final.mjs",
	"tests/fixtures/process/large-output.mjs",
	"tests/fixtures/process/spawn-on-term.mjs",
]);

test("source releases retain the complete guardian capability and its runtime fixtures", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "release-manifest.json"), "utf8"));
	const included = new Set(manifest.includePaths);
	const missing = GUARDIAN_RELEASE_PATHS.filter((entry) => !included.has(entry));
	assert.deepEqual(missing, []);
	assert.equal(included.has("tests/node"), true);
	for (const relativePath of GUARDIAN_RELEASE_PATHS) {
		assert.equal(
			fs.statSync(path.join(repoRoot, relativePath), { throwIfNoEntry: false })?.isFile(),
			true,
			`guardian release path must be a regular file: ${relativePath}`,
		);
	}
});
