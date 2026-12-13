#!/usr/bin/env node
import { spawn } from "node:child_process";
import process from "node:process";
import { setTimeout as waitFor } from "node:timers/promises";

import {
	PROCESS_OWNER_ENV_KEY,
	processIdentityKey,
	readProcessIdentity,
	terminateProcessTree,
} from "./process-tree.mjs";
import {
	guardianFinalMessage,
	guardianSpawnedMessage,
	parseGuardianRequest,
} from "./test-process-guardian-protocol.mjs";

const IDENTITY_WAIT_MS = 1_000;

function emptyCleanup(status = "not-needed") {
	return Object.freeze({
		status,
		observedPids: [],
		remainingPids: [],
		unreapedPids: [],
		signalAttempts: [],
		durationMs: 0,
	});
}

function forwardStream(source, destination) {
	let writable = true;
	const onDestinationError = () => {
		writable = false;
		source.resume();
	};
	destination.on("error", onDestinationError);
	source.on("data", (chunk) => {
		if (!writable) return;
		if (!destination.write(chunk)) {
			source.pause();
			destination.once("drain", () => source.resume());
		}
	});
	source.on("error", () => {});
	source.once("close", () => destination.off("error", onDestinationError));
}

async function identityEventually(pid) {
	const deadline = Date.now() + IDENTITY_WAIT_MS;
	while (Date.now() < deadline) {
		const identity = readProcessIdentity(pid);
		if (identity) return identity;
		await new Promise((resolve) => setImmediate(resolve));
	}
	return readProcessIdentity(pid);
}

async function sendMessage(message) {
	if (!process.connected || typeof process.send !== "function") return false;
	return new Promise((resolve) => {
		process.send(message, (error) => resolve(!error));
	});
}

async function waitForTargetClose(targetClosePromise, timeoutMs) {
	if (!targetClosePromise) return;
	await Promise.race([
		targetClosePromise,
		waitFor(timeoutMs),
	]);
}

function naturalCleanup(receipt) {
	if (
		receipt.status === "verified" &&
		receipt.remainingPids.length === 0 &&
		receipt.unreapedPids.length === 0 &&
		receipt.signalAttempts.length === 0
	) {
		return Object.freeze({ ...receipt, status: "not-needed" });
	}
	return receipt;
}

class GuardianRuntime {
	constructor() {
		this.request = null;
		this.target = null;
		this.targetIdentity = null;
		this.observed = new Map();
		this.terminal = Object.freeze({ exitCode: null, signal: null });
		this.targetClosePromise = null;
		this.resolveTargetClose = null;
		this.targetReadyPromise = null;
		this.resolveTargetReady = null;
		this.stopReason = null;
		this.stopError = null;
		this.stopPromise = null;
		this.finalized = false;
		this.parentConnected = true;
	}

	async handleMessage(raw) {
		let message;
		try {
			message = parseGuardianRequest(raw);
		} catch (error) {
			if (this.request === null) {
				this.abortBeforeStart();
				return;
			}
			await this.requestStop("guardian-error", error?.message ?? String(error));
			return;
		}
		if (message.type === "start") {
			if (this.request !== null) {
				await this.requestStop("guardian-error", "guardian received duplicate start");
				return;
			}
			this.request = message;
			this.spawnTarget();
			return;
		}
		if (this.request !== null && message.requestId !== this.request.requestId) {
			await this.requestStop("guardian-error", "guardian requestId mismatch");
			return;
		}
		await this.requestStop(message.reason, null);
	}


	abortBeforeStart() {
		if (this.finalized) return;
		this.finalized = true;
		this.parentConnected = false;
		process.exitCode = 64;
		setImmediate(() => process.exit(64));
	}

	spawnTarget() {
		const request = this.request;
		this.targetReadyPromise = new Promise((resolve) => {
			this.resolveTargetReady = resolve;
		});
		this.targetClosePromise = new Promise((resolve) => {
			this.resolveTargetClose = resolve;
		});
		const env = {
			...request.env,
			[PROCESS_OWNER_ENV_KEY]: request.ownershipMarker,
		};
		try {
			this.target = spawn(request.command, request.args, {
				cwd: request.cwd,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
				shell: request.shell,
				windowsHide: request.windowsHide,
			});
		} catch (error) {
			this.resolveTargetReady?.();
			this.resolveTargetClose?.();
			void this.finalize({
				reason: "spawn-error",
				exitCode: null,
				signal: null,
				cleanup: emptyCleanup(),
				error: error?.message ?? String(error),
			});
			return;
		}

		forwardStream(this.target.stdout, process.stdout);
		forwardStream(this.target.stderr, process.stderr);

		this.target.once("spawn", async () => {
			this.targetIdentity = await identityEventually(this.target.pid);
			this.resolveTargetReady?.();
			if (!this.targetIdentity) {
				await this.requestStop(
					"guardian-error",
					`unable to read target identity for PID ${this.target.pid}`,
				);
				return;
			}
			this.observed.set(processIdentityKey(this.targetIdentity), this.targetIdentity);
			await sendMessage(
				guardianSpawnedMessage(this.request.requestId, this.targetIdentity),
			);
			if (this.stopReason !== null) await this.requestStop(this.stopReason, this.stopError);
		});

		this.target.once("error", async (error) => {
			this.resolveTargetReady?.();
			this.resolveTargetClose?.();
			if (this.targetIdentity === null) {
				await this.finalize({
					reason: "spawn-error",
					exitCode: null,
					signal: null,
					cleanup: emptyCleanup(),
					error: error?.message ?? String(error),
				});
				return;
			}
			await this.requestStop("guardian-error", error?.message ?? String(error));
		});

		this.target.once("close", async (exitCode, signal) => {
			this.terminal = Object.freeze({
				exitCode: Number.isInteger(exitCode) ? exitCode : null,
				signal: signal ?? null,
			});
			this.resolveTargetClose?.();
			if (this.stopReason !== null || this.stopPromise !== null || this.finalized) return;
			if (!this.targetIdentity) {
				await this.finalize({
					reason: signal ? "signal" : "exit",
					...this.terminal,
					cleanup: emptyCleanup(),
					error: null,
				});
				return;
			}
			const cleanup = naturalCleanup(
				await terminateProcessTree(
					this.targetIdentity,
					{
						...this.request.cleanupPolicy,
						ownershipMarker: this.request.ownershipMarker,
					},
					this.observed,
				),
			);
			await this.finalize({
				reason: signal ? "signal" : "exit",
				...this.terminal,
				cleanup,
				error: cleanup.status === "failed" ? "managed processes remain after target exit" : null,
			});
		});
	}

	async requestStop(reason, error) {
		if (this.finalized) return;
		if (this.stopReason === null) {
			this.stopReason = reason;
			this.stopError = error;
		}
		if (this.stopPromise) return this.stopPromise;
		this.stopPromise = this.performStop();
		return this.stopPromise;
	}

	async performStop() {
		if (this.targetReadyPromise) await this.targetReadyPromise;
		let cleanup = emptyCleanup();
		if (this.targetIdentity) {
			cleanup = await terminateProcessTree(
				this.targetIdentity,
				{
					...this.request.cleanupPolicy,
					ownershipMarker: this.request.ownershipMarker,
				},
				this.observed,
			);
			await waitForTargetClose(
				this.targetClosePromise,
				this.request.cleanupPolicy.cleanupVerifyMs,
			);
		}
		await this.finalize({
			reason: this.stopReason ?? "guardian-error",
			...this.terminal,
			cleanup,
			error:
				this.stopError ??
				(cleanup.status === "failed" ? "managed processes remain after cleanup" : null),
		});
	}

	async finalize({ reason, exitCode, signal, cleanup, error }) {
		if (this.finalized) return;
		this.finalized = true;
		if (this.parentConnected && process.connected && this.request) {
			await sendMessage(
				guardianFinalMessage({
					requestId: this.request.requestId,
					reason,
					exitCode,
					signal,
					targetIdentity: this.targetIdentity,
					cleanup,
					error,
				}),
			);
		}
		if (process.connected) process.disconnect();
		process.exitCode = cleanup.status === "failed" ? 1 : 0;
		setImmediate(() => process.exit(process.exitCode ?? 0));
	}

	async parentDisconnected() {
		if (this.finalized) return;
		this.parentConnected = false;
		if (this.request === null) {
			this.finalized = true;
			process.exit(0);
			return;
		}
		await this.requestStop("parent-disconnect", null);
	}
}

if (typeof process.send !== "function") {
	process.exitCode = 64;
} else {
	const runtime = new GuardianRuntime();
	process.on("message", (message) => {
		void runtime.handleMessage(message);
	});
	process.once("disconnect", () => {
		void runtime.parentDisconnected();
	});
	for (const signal of ["SIGTERM", "SIGINT"]) {
		process.once(signal, () => {
			void runtime.requestStop("parent-disconnect", `guardian received ${signal}`);
		});
	}
}
