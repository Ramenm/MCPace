import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { processIdentityIsActive, readProcessIdentity } from "../../scripts/lib/process-tree.mjs";
import { runTestProcess } from "../../scripts/lib/test-process-runner.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const parentDeathTarget = path.join(repoRoot, "tests/fixtures/process/parent-death-target.mjs");

const BASE_OPTIONS = Object.freeze({
	cwd: process.cwd(),
	timeoutMs: 5_000,
	maxOutputBytes: 1024 * 1024,
	cleanupGraceMs: 250,
	cleanupVerifyMs: 2_000,
	pollIntervalMs: 10,
});

test("runTestProcess preserves successful stdout and stderr", async () => {
	const result = await runTestProcess(
		process.execPath,
		["-e", "process.stdout.write('out'); process.stderr.write('err')"],
		BASE_OPTIONS,
	);

	assert.equal(result.ok, true);
	assert.equal(result.reason, "exit");
	assert.equal(result.exitCode, 0);
	assert.equal(result.signal, null);
	assert.equal(result.stdout, "out");
	assert.equal(result.stderr, "err");
	assert.equal(result.outputBytes, 6);
	assert.equal(result.capturedOutputBytes, 6);
	assert.equal(result.outputTruncated, false);
	assert.equal(result.cleanup.status, "not-needed");
});

test("runTestProcess preserves a non-zero exit without calling it a timeout", async () => {
	const result = await runTestProcess(
		process.execPath,
		["-e", "process.stderr.write('bad'); process.exit(7)"],
		BASE_OPTIONS,
	);

	assert.equal(result.ok, false);
	assert.equal(result.reason, "exit");
	assert.equal(result.exitCode, 7);
	assert.equal(result.signal, null);
	assert.equal(result.stderr, "bad");
});

test("runTestProcess bounds execution time and verifies cleanup", async () => {
	const result = await runTestProcess(
		process.execPath,
		["-e", "setInterval(() => {}, 1000)"],
		{ ...BASE_OPTIONS, timeoutMs: 75 },
	);

	assert.equal(result.ok, false);
	assert.equal(result.reason, "timeout");
	assert.equal(result.cleanup.status, "verified");
	assert.deepEqual(result.cleanup.remainingPids, []);
});

test("runTestProcess stops an output flood without exceeding the capture bound", async () => {
	const result = await runTestProcess(
		process.execPath,
		["-e", "for (;;) process.stdout.write('x'.repeat(4096))"],
		{ ...BASE_OPTIONS, maxOutputBytes: 32 * 1024 },
	);

	assert.equal(result.ok, false);
	assert.equal(result.reason, "output-limit");
	assert.equal(result.outputTruncated, true);
	assert.ok(result.outputBytes > result.capturedOutputBytes);
	assert.equal(result.capturedOutputBytes, 32 * 1024);
	assert.equal(result.cleanup.status, "verified");
	assert.deepEqual(result.cleanup.remainingPids, []);
});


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



test("runTestProcess lets the guardian finish its final receipt handshake", async () => {
	let guardianClose = null;
	const result = await runTestProcess(
		process.execPath,
		["-e", "process.exit(0)"],
		BASE_OPTIONS,
		{
			onGuardianClose(receipt) {
				guardianClose = receipt;
			},
		},
	);

	assert.equal(result.ok, true);
	assert.deepEqual(guardianClose, { code: 0, signal: null });
});

test("runTestProcess performs identity-aware fallback cleanup after guardian death", { skip: process.platform !== "linux" }, async () => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-guardian-crash-"));
	const pidFile = path.join(temp, "pids.json");
	let pids = null;
	try {
		const result = await runTestProcess(
			process.execPath,
			[parentDeathTarget, pidFile],
			BASE_OPTIONS,
			{
				async onTargetSpawned({ guardianPid }) {
					await waitUntil(() => fs.existsSync(pidFile), 5_000, "target PID file");
					pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
					process.kill(guardianPid, "SIGKILL");
				},
			},
		);

		assert.equal(result.ok, false);
		assert.equal(result.reason, "guardian-error");
		assert.equal(result.cleanup.status, "verified");
		assert.deepEqual(result.cleanup.remainingPids, []);
		assert.ok(pids);
		assert.equal(pidIsActive(pids.targetPid), false);
		assert.equal(pidIsActive(pids.descendantPid), false);
	} finally {
		if (pids) {
			for (const pid of [pids.targetPid, pids.descendantPid]) {
				if (!pidIsActive(pid)) continue;
				try { process.kill(pid, "SIGKILL"); } catch {}
			}
		}
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test("cleanup discovers a detached descendant created during SIGTERM handling", { skip: process.platform !== "linux" }, async () => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-dynamic-descendant-"));
	const pidFile = path.join(temp, "pids.json");
	const fixture = path.join(repoRoot, "tests/fixtures/process/spawn-on-term.mjs");
	let pids = null;
	try {
		const result = await runTestProcess(
			process.execPath,
			[fixture, pidFile],
			{ ...BASE_OPTIONS, timeoutMs: 250 },
		);
		pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
		assert.equal(result.reason, "timeout");
		assert.equal(result.cleanup.status, "verified");
		assert.ok(pids.descendantPid > 0);
		assert.ok(result.cleanup.observedPids.includes(pids.descendantPid));
		assert.equal(pidIsActive(pids.targetPid), false);
		assert.equal(pidIsActive(pids.descendantPid), false);
	} finally {
		if (pids) {
			for (const pid of Object.values(pids)) {
				if (!pidIsActive(pid)) continue;
				try { process.kill(pid, "SIGKILL"); } catch {}
			}
		}
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test("runner rejects a premature successful final receipt while the target is active", async () => {
	const fakeGuardian = path.join(
		repoRoot,
		"tests/fixtures/process/guardian-premature-final.mjs",
	);
	let targetIdentity = null;
	const result = await runTestProcess(
		process.execPath,
		["-e", "setInterval(() => {}, 1000)"],
		BASE_OPTIONS,
		{
			guardianPath: fakeGuardian,
			onTargetSpawned({ targetIdentity: identity }) {
				targetIdentity = identity;
			},
		},
	);

	assert.ok(targetIdentity);
	assert.equal(result.ok, false);
	assert.equal(result.reason, "guardian-error");
	assert.equal(result.cleanup.status, "verified");
	assert.equal(pidIsActive(targetIdentity.pid), false);
});

test("runner configuration rejects unknown fields and accessors without invoking them", async () => {
	await assert.rejects(
		() => runTestProcess(process.execPath, ["-e", "process.exit(0)"], {
			...BASE_OPTIONS,
			timeoutMss: 100,
		}),
		/unknown runTestProcess option/u,
	);

	let invoked = false;
	const options = { ...BASE_OPTIONS };
	Object.defineProperty(options, "timeoutMs", {
		enumerable: true,
		get() {
			invoked = true;
			return 100;
		},
	});
	await assert.rejects(
		() => runTestProcess(process.execPath, ["-e", "process.exit(0)"], options),
		/data properties/u,
	);
	assert.equal(invoked, false);
});

test("runner environment rejects accessors without reading secrets", async () => {
	let invoked = false;
	const env = {};
	Object.defineProperty(env, "SECRET", {
		enumerable: true,
		get() {
			invoked = true;
			return "secret";
		},
	});
	await assert.rejects(
		() => runTestProcess(process.execPath, ["-e", "process.exit(0)"], {
			...BASE_OPTIONS,
			env,
		}),
		/data properties/u,
	);
	assert.equal(invoked, false);
});

test("runner argument capabilities reject holes, accessors, named fields, symbols, and NUL", async () => {
	const sparse = new Array(1);
	await assert.rejects(
		() => runTestProcess(process.execPath, sparse, BASE_OPTIONS),
		/data properties|dense/u,
	);

	let invoked = false;
	const accessor = [];
	Object.defineProperty(accessor, "0", {
		enumerable: true,
		get() {
			invoked = true;
			return "-e";
		},
	});
	accessor.length = 1;
	await assert.rejects(
		() => runTestProcess(process.execPath, accessor, BASE_OPTIONS),
		/data properties/u,
	);
	assert.equal(invoked, false);

	const named = ["-e", "process.exit(0)"];
	named.extra = "unexpected";
	await assert.rejects(
		() => runTestProcess(process.execPath, named, BASE_OPTIONS),
		/named properties/u,
	);

	const symbol = ["-e", "process.exit(0)"];
	symbol[Symbol("unexpected")] = "value";
	await assert.rejects(
		() => runTestProcess(process.execPath, symbol, BASE_OPTIONS),
		/symbol keys/u,
	);

	await assert.rejects(
		() => runTestProcess("bad\0command", [], BASE_OPTIONS),
		/NUL/u,
	);
	await assert.rejects(
		() => runTestProcess(process.execPath, ["bad\0arg"], BASE_OPTIONS),
		/NUL/u,
	);
});

test("runner environment rejects invalid names and excessive total bytes", async () => {
	for (const env of [
		{ "": "value" },
		{ "BAD=NAME": "value" },
	]) {
		await assert.rejects(
			() => runTestProcess(process.execPath, ["-e", "process.exit(0)"], {
				...BASE_OPTIONS,
				env,
			}),
			/environment key/u,
		);
	}

	await assert.rejects(
		() => runTestProcess(process.execPath, ["-e", "process.exit(0)"], {
			...BASE_OPTIONS,
			env: { VALUE: "x".repeat(1024 * 1024) },
		}),
		/environment.*bytes|environment size/u,
	);
});

test("runner preserves exact stdout and stderr accounting under backpressure", async () => {
	const fixture = path.join(repoRoot, "tests/fixtures/process/large-output.mjs");
	const stdoutBytes = 1024 * 1024;
	const stderrBytes = 768 * 1024;
	const result = await runTestProcess(
		process.execPath,
		[fixture, String(stdoutBytes), String(stderrBytes)],
		{ ...BASE_OPTIONS, maxOutputBytes: 3 * 1024 * 1024 },
	);

	assert.equal(result.ok, true);
	assert.equal(result.outputBytes, stdoutBytes + stderrBytes);
	assert.equal(result.capturedOutputBytes, stdoutBytes + stderrBytes);
	assert.equal(Buffer.byteLength(result.stdout), stdoutBytes);
	assert.equal(Buffer.byteLength(result.stderr), stderrBytes);
	assert.equal(result.outputTruncated, false);
});

test("guardian bootstrap ignores incompatible inherited execArgv", () => {
	const runnerUrl = new URL("../../scripts/lib/test-process-runner.mjs", import.meta.url).href;
	const script = `
		const { runTestProcess } = await import(${JSON.stringify(runnerUrl)});
		const result = await runTestProcess(process.execPath, ["-e", "process.stdout.write('ok')"], {
			cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 1048576,
			cleanupGraceMs: 250, cleanupVerifyMs: 2000, pollIntervalMs: 10
		});
		process.stdout.write(JSON.stringify({ ok: result.ok, stdout: result.stdout }));
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.equal(child.status, 0, child.stderr);
	assert.deepEqual(JSON.parse(child.stdout), { ok: true, stdout: "ok" });
});
