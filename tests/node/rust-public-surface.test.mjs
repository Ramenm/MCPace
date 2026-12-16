import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
function assertPattern(value, pattern, message = `expected ${pattern} to match`) {
  assert.equal(pattern.test(value), true, message);
}

function assertNoPattern(value, pattern, message = `expected ${pattern} not to match`) {
  assert.equal(pattern.test(value), false, message);
}


const libSource = fs.readFileSync(`${repoRoot}/src/lib.rs`, "utf8");

function publicRootItems(source) {
	return source
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => /^pub(?:\s|$)/.test(line) && !line.startsWith("pub(crate)"));
}

test("Rust library exposes no public root modules", () => {
	assert.deepEqual(
		publicRootItems(libSource).filter((line) => /^pub\s+mod\s+/.test(line)),
		[],
	);
});

test("Rust library exposes only the executable integration entry points", () => {
	assert.deepEqual(publicRootItems(libSource), [
		"pub use app::run;",
		"pub fn write_startup_diagnostic(stderr: &mut dyn std::io::Write, message: &str) {",
		"pub struct ProcessContainmentError(String);",
		"pub fn enable_kill_on_exit_process_tree() -> Result<(), ProcessContainmentError> {",
	]);
});

test("architecture budget requires zero public root modules", () => {
	const guard = fs.readFileSync(`${repoRoot}/scripts/architecture-boundary-guard.mjs`, "utf8");
	assertPattern(guard, /publicRootModules:\s*0\b/);
});
