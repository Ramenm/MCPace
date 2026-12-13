import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { processIdentityIsActive, readProcessIdentity } from "../../scripts/lib/process-tree.mjs";
import { runCiStep } from "../../scripts/lib/ci-step-runner.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const parentDeathTarget = path.join(repoRoot, "tests/fixtures/process/parent-death-target.mjs");

function active(pid) {
	return processIdentityIsActive(readProcessIdentity(pid));
}

test("CI step runner preserves a non-zero exit without classifying it as timeout", async () => {
	const result = await runCiStep({
		label: "failing",
		command: process.execPath,
		args: ["-e", "process.exit(9)"],
		timeoutMs: 5_000,
	}, { cwd: repoRoot, env: process.env, mirrorOutput: false });

	assert.equal(result.status, 9);
	assert.equal(result.signal, null);
	assert.equal(result.timedOut, false);
	assert.equal(result.reason, "exit");
});

test("CI step timeout revokes detached descendants through the shared guardian", async () => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-ci-step-"));
	const pidFile = path.join(temp, "pids.json");
	let pids = null;
	try {
		const result = await runCiStep({
			label: "timeout",
			command: process.execPath,
			args: [parentDeathTarget, pidFile],
			timeoutMs: 500,
		}, { cwd: repoRoot, env: process.env, mirrorOutput: false });
		pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));

		assert.equal(result.timedOut, true);
		assert.equal(result.reason, "timeout");
		assert.equal(result.cleanup.status, "verified");
		assert.equal(active(pids.targetPid), false);
		assert.equal(active(pids.descendantPid), false);
	} finally {
		if (pids) {
			for (const pid of Object.values(pids)) {
				if (!active(pid)) continue;
				try { process.kill(pid, "SIGKILL"); } catch {}
			}
		}
		fs.rmSync(temp, { recursive: true, force: true });
	}
});
