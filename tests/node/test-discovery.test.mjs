import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverTestFiles } from "../../scripts/lib/test-discovery.mjs";
import { auditRepository } from "../../scripts/test-quality-audit.mjs";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

function tempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-test-discovery-"));
}

function write(root, relativePath, contents = "") {
	const destination = path.join(root, ...relativePath.split("/"));
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	fs.writeFileSync(destination, contents);
	return destination;
}

test("test discovery is recursive, deterministic, and ignores non-test regular files", () => {
	const root = tempRoot();
	try {
		write(root, "tests/node/z.test.mjs", "");
		write(root, "tests/node/nested/b.test.mjs", "");
		write(root, "tests/node/nested/a.test.mjs", "");
		write(root, "tests/node/nested/readme.txt", "");
		write(root, "packages/npm/cli/test/c.test.mjs", "");
		assert.deepEqual(
			discoverTestFiles(root, ["tests/node", "packages/npm/cli/test"]),
			[
				"packages/npm/cli/test/c.test.mjs",
				"tests/node/nested/a.test.mjs",
				"tests/node/nested/b.test.mjs",
				"tests/node/z.test.mjs",
			],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("configured test roots must exist and stay inside the repository", () => {
	const root = tempRoot();
	try {
		fs.mkdirSync(path.join(root, "tests", "node"), { recursive: true });
		assert.throws(
			() => discoverTestFiles(root, ["tests/node", "missing-tests"]),
			/missing-tests|does not exist/i,
		);
		assert.throws(
			() => discoverTestFiles(root, ["../outside"]),
			/repository|relative|outside/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("test discovery rejects symbolic links instead of following them", (t) => {
	const root = tempRoot();
	try {
		const tests = path.join(root, "tests", "node");
		fs.mkdirSync(tests, { recursive: true });
		const outside = write(root, "outside.test.mjs", "");
		try {
			fs.symlinkSync(outside, path.join(tests, "linked.test.mjs"));
		} catch (error) {
			assert.match(String(error?.code || ""), /^(?:EPERM|EACCES|ENOSYS|UNKNOWN)$/);
			return;
		}
		assert.throws(
			() => discoverTestFiles(root, ["tests/node"]),
			/symbolic link|symlink/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("test discovery rejects special filesystem entries", (t) => {
	if (process.platform === "win32") {
		assert.equal(process.platform, "win32");
		return;
	}
	const root = tempRoot();
	try {
		const tests = path.join(root, "tests", "node");
		fs.mkdirSync(tests, { recursive: true });
		const fifo = path.join(tests, "blocked.test.mjs");
		const result = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
		if (result.status !== 0) {
			assert.match(`${result.stderr || ""}${result.error?.message || ""}`, /mkfifo|not found|permission/i);
			return;
		}
		assert.throws(
			() => discoverTestFiles(root, ["tests/node"]),
			/regular file|special filesystem entry/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("the quality audit and canonical runner expose the same nested test inventory", () => {
	const nested = "tests/node/nested/nested-discovery.test.mjs";
	const discovered = discoverTestFiles(repoRoot, [
		"packages/npm/cli/test",
		"tests/node",
	]);
	assert.equal(discovered.includes(nested), true);
	assert.equal(auditRepository(repoRoot).files.includes(nested), true);

	const runner = spawnSync(
		process.execPath,
		["scripts/run-node-tests.mjs", "--list"],
		{ cwd: repoRoot, encoding: "utf8", windowsHide: true },
	);
	assert.equal(runner.status, 0, runner.stderr || runner.stdout);
	const plan = JSON.parse(runner.stdout);
	assert.equal(plan.rounds[0].files.includes(nested), true);
});
