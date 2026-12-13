import assert from "node:assert/strict";
import { fork } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	GUARDIAN_PROTOCOL,
	parseGuardianResponse,
} from "../../scripts/lib/test-process-guardian-protocol.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const guardianPath = path.join(repoRoot, "scripts/lib/test-process-guardian.mjs");
const parentDeathTarget = path.join(
	repoRoot,
	"tests/fixtures/process/parent-death-target.mjs",
);

function startRequest(command, args, overrides = {}) {
	return {
		protocol: GUARDIAN_PROTOCOL,
		type: "start",
		requestId: crypto.randomUUID(),
		command,
		args,
		cwd: repoRoot,
		env: { ...process.env },
		shell: false,
		windowsHide: true,
		ownershipMarker: crypto.randomBytes(32).toString("hex"),
		cleanupPolicy: {
			cleanupGraceMs: 250,
			cleanupVerifyMs: 2_000,
			pollIntervalMs: 10,
		},
		...overrides,
	};
}

function forkGuardian() {
	return fork(guardianPath, [], {
		cwd: repoRoot,
		env: process.env,
		execArgv: [],
		stdio: ["ignore", "pipe", "pipe", "ipc"],
		windowsHide: true,
	});
}

function collect(stream) {
	const chunks = [];
	stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
	return () => Buffer.concat(chunks).toString("utf8");
}

function waitForMessage(child, predicate, timeoutMs = 5_000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error("timed out waiting for guardian message"));
		}, timeoutMs);
		const onMessage = (raw) => {
			let message;
			try {
				message = parseGuardianResponse(raw);
			} catch (error) {
				cleanup();
				reject(error);
				return;
			}
			if (!predicate(message)) return;
			cleanup();
			resolve(message);
		};
		const onExit = (code, signal) => {
			cleanup();
			reject(new Error(`guardian exited before message: ${code ?? signal}`));
		};
		function cleanup() {
			clearTimeout(timer);
			child.off("message", onMessage);
			child.off("exit", onExit);
		}
		child.on("message", onMessage);
		child.once("exit", onExit);
	});
}

async function waitForExit(child, timeoutMs = 5_000) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out waiting for guardian exit")), timeoutMs);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		child.once("error", reject);
	});
}

function pidIsAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error?.code === "ESRCH") return false;
		if (error?.code === "EPERM") return true;
		throw error;
	}
}

async function waitUntil(predicate, timeoutMs, description) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error(`timed out waiting for ${description}`);
}

function killIfAlive(pid) {
	if (!pidIsAlive(pid)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if (error?.code !== "ESRCH") throw error;
	}
}

test("guardian forwards output and reports a normal exit", async () => {
	const child = forkGuardian();
	const stdout = collect(child.stdout);
	const stderr = collect(child.stderr);
	const request = startRequest(process.execPath, [
		"-e",
		"process.stdout.write('out'); process.stderr.write('err')",
	]);
	child.send(request);
	const spawned = await waitForMessage(child, (message) => message.type === "spawned");
	assert.ok(spawned.targetIdentity.pid > 0);
	const final = await waitForMessage(child, (message) => message.type === "final");
	await waitForExit(child);
	assert.equal(final.reason, "exit");
	assert.equal(final.exitCode, 0);
	assert.equal(final.cleanup.status, "not-needed");
	assert.equal(stdout(), "out");
	assert.equal(stderr(), "err");
});

test("guardian reports a target spawn error", async () => {
	const child = forkGuardian();
	child.send(startRequest(path.join(repoRoot, "missing-command"), []));
	const final = await waitForMessage(child, (message) => message.type === "final");
	await waitForExit(child);
	assert.equal(final.reason, "spawn-error");
	assert.equal(final.targetIdentity, null);
	assert.match(final.error, /ENOENT|spawn/u);
});

test("guardian stop is idempotent and verifies cleanup", async () => {
	const child = forkGuardian();
	const request = startRequest(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
	child.send(request);
	const spawned = await waitForMessage(child, (message) => message.type === "spawned");
	const stop = {
		protocol: GUARDIAN_PROTOCOL,
		type: "stop",
		requestId: request.requestId,
		reason: "timeout",
	};
	child.send(stop);
	child.send(stop);
	const final = await waitForMessage(child, (message) => message.type === "final");
	await waitForExit(child);
	assert.equal(final.reason, "timeout");
	assert.equal(final.cleanup.status, "verified");
	assert.deepEqual(final.cleanup.remainingPids, []);
	assert.equal(pidIsAlive(spawned.targetIdentity.pid), false);
});

test("guardian IPC disconnect revokes target and detached descendant", async () => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-guardian-disconnect-"));
	const pidFile = path.join(temp, "pids.json");
	const child = forkGuardian();
	let pids = null;
	try {
		child.send(startRequest(process.execPath, [parentDeathTarget, pidFile]));
		await waitForMessage(child, (message) => message.type === "spawned");
		await waitUntil(() => fs.existsSync(pidFile), 5_000, "target pid file");
		pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
		child.disconnect();
		await waitForExit(child);
		await waitUntil(
			() => !pidIsAlive(pids.targetPid) && !pidIsAlive(pids.descendantPid),
			5_000,
			"guardian disconnect cleanup",
		);
	} finally {
		if (pids) {
			killIfAlive(pids.targetPid);
			killIfAlive(pids.descendantPid);
		}
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test("guardian rejects malformed IPC before start with a clean usage exit", async () => {
	const child = forkGuardian();
	const stderr = collect(child.stderr);
	child.send({ protocol: GUARDIAN_PROTOCOL, type: "unknown", requestId: "request-1" });
	await waitForExit(child);
	assert.equal(child.exitCode, 64);
	assert.equal(stderr(), "");
});

test("guardian malformed IPC while running revokes the target and reports guardian-error", async () => {
	const child = forkGuardian();
	const request = startRequest(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
	child.send(request);
	const spawned = await waitForMessage(child, (message) => message.type === "spawned");
	child.send({ protocol: GUARDIAN_PROTOCOL, type: "unknown", requestId: request.requestId });
	const final = await waitForMessage(child, (message) => message.type === "final");
	await waitForExit(child);
	assert.equal(final.reason, "guardian-error");
	assert.equal(final.cleanup.status, "verified");
	assert.equal(pidIsAlive(spawned.targetIdentity.pid), false);
});
