import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { processIdentityIsActive, readProcessIdentity } from "../../scripts/lib/process-tree.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const orchestrator = path.join(
	repoRoot,
	"tests/fixtures/process/orchestrator-parent-death.mjs",
);

function pidIsActive(pid) {
	return processIdentityIsActive(readProcessIdentity(pid));
}
async function waitUntil(predicate, timeoutMs, description) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error(`timed out waiting for ${description}`);
}

async function waitForExit(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise((resolve, reject) => {
		child.once("exit", resolve);
		child.once("error", reject);
	});
}

function forceKill(pid) {
	if (!pidIsActive(pid)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if (error?.code !== "ESRCH") throw error;
	}
}

async function assertParentDeathRevokesTree(signal) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-parent-death-"));
	const pidFile = path.join(temp, "pids.json");
	const guardianFile = path.join(temp, "guardian.json");
	const child = spawn(process.execPath, [orchestrator, pidFile, guardianFile], {
		cwd: repoRoot,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let pids = null;
	let guardian = null;
	try {
		await waitUntil(
			() => fs.existsSync(pidFile) && fs.existsSync(guardianFile),
			5_000,
			"target and guardian PID files",
		);
		pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
		guardian = JSON.parse(fs.readFileSync(guardianFile, "utf8"));
		assert.equal(pidIsActive(guardian.guardianPid), true);
		assert.equal(pidIsActive(pids.targetPid), true);
		assert.equal(pidIsActive(pids.descendantPid), true);

		child.kill(signal);
		await waitForExit(child);
		await waitUntil(
			() =>
				!pidIsActive(guardian.guardianPid) &&
				!pidIsActive(pids.targetPid) &&
				!pidIsActive(pids.descendantPid),
			2_000,
			`${signal} cleanup of guardian, target, and detached descendant`,
		);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		if (guardian) forceKill(guardian.guardianPid);
		if (pids) {
			forceKill(pids.targetPid);
			forceKill(pids.descendantPid);
		}
		fs.rmSync(temp, { recursive: true, force: true });
	}
}

test("orchestrator SIGTERM revokes the target and detached descendant", { skip: process.platform !== "linux" }, async () => {
	await assertParentDeathRevokesTree("SIGTERM");
});

test("orchestrator SIGKILL revokes the target and detached descendant", { skip: process.platform !== "linux" }, async () => {
	await assertParentDeathRevokesTree("SIGKILL");
});
