import { fork } from "node:child_process";
import crypto from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
	processIdentityKey,
	processIdentityMatches,
	terminateProcessTree,
} from "./process-tree.mjs";
import {
	GUARDIAN_PROTOCOL,
	parseGuardianResponse,
} from "./test-process-guardian-protocol.mjs";
import {
	boundedProcessString,
	normalizeProcessArguments,
	normalizeProcessEnvironment,
} from "./process-capability.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_CLEANUP_GRACE_MS = 500;
const DEFAULT_CLEANUP_VERIFY_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 20;
const MAX_CLEANUP_INTERVAL_MS = 30_000;
const MAX_POLL_INTERVAL_MS = 1_000;
const GUARDIAN_PATH = fileURLToPath(new URL("./test-process-guardian.mjs", import.meta.url));


function dataDescriptors(value, label, allowedFields = null) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new TypeError(`${label} must be a plain object`);
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError(`${label} must be a plain object`);
	}
	if (Object.getOwnPropertySymbols(value).length > 0) {
		throw new TypeError(`${label} cannot contain symbol keys`);
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const allowed = allowedFields ? new Set(allowedFields) : null;
	for (const [name, descriptor] of Object.entries(descriptors)) {
		if (allowed && !allowed.has(name)) {
			throw new TypeError(`unknown ${label}: ${name}`);
		}
		if (!("value" in descriptor)) {
			throw new TypeError(`${label} fields must be data properties`);
		}
	}
	return descriptors;
}

function valueOf(descriptors, name) {
	return descriptors[name]?.value;
}
function positiveInteger(value, fallback, label, maximum = Number.MAX_SAFE_INTEGER) {
	const resolved = value === undefined ? fallback : value;
	if (
		!Number.isSafeInteger(resolved) ||
		resolved <= 0 ||
		resolved > maximum
	) {
		throw new TypeError(`${label} must be a positive safe integer no greater than ${maximum}`);
	}
	return resolved;
}

function copyEnvironment(value) {
	return normalizeProcessEnvironment(value, {
		label: "runTestProcess environment",
		allowUndefined: true,
		allowHostEnvironment: true,
	});
}

function normalizeOptions(options = {}) {
	const descriptors = dataDescriptors(
		options,
		"runTestProcess option",
		[
			"cwd",
			"env",
			"timeoutMs",
			"maxOutputBytes",
			"cleanupGraceMs",
			"cleanupVerifyMs",
			"pollIntervalMs",
			"mirrorOutput",
			"shell",
			"windowsHide",
		],
	);
	const cwd = valueOf(descriptors, "cwd") ?? process.cwd();
	if (typeof cwd !== "string" || cwd.length === 0 || cwd.includes("\0")) {
		throw new TypeError("cwd must be a non-empty string without NUL");
	}
	const bool = (name, fallback) => {
		const value = valueOf(descriptors, name);
		if (value === undefined) return fallback;
		if (typeof value !== "boolean") throw new TypeError(`${name} must be boolean`);
		return value;
	};
	return Object.freeze({
		cwd,
		env: copyEnvironment(valueOf(descriptors, "env") ?? process.env),
		timeoutMs: positiveInteger(valueOf(descriptors, "timeoutMs"), DEFAULT_TIMEOUT_MS, "timeoutMs"),
		maxOutputBytes: positiveInteger(
			valueOf(descriptors, "maxOutputBytes"),
			DEFAULT_MAX_OUTPUT_BYTES,
			"maxOutputBytes",
		),
		cleanupGraceMs: positiveInteger(
			valueOf(descriptors, "cleanupGraceMs"),
			DEFAULT_CLEANUP_GRACE_MS,
			"cleanupGraceMs",
			MAX_CLEANUP_INTERVAL_MS,
		),
		cleanupVerifyMs: positiveInteger(
			valueOf(descriptors, "cleanupVerifyMs"),
			DEFAULT_CLEANUP_VERIFY_MS,
			"cleanupVerifyMs",
			MAX_CLEANUP_INTERVAL_MS,
		),
		pollIntervalMs: positiveInteger(
			valueOf(descriptors, "pollIntervalMs"),
			DEFAULT_POLL_INTERVAL_MS,
			"pollIntervalMs",
			MAX_POLL_INTERVAL_MS,
		),
		mirrorOutput: bool("mirrorOutput", false),
		shell: bool("shell", false),
		windowsHide: bool("windowsHide", true),
	});
}

function normalizeHooks(hooks = {}) {
	const descriptors = dataDescriptors(
		hooks,
		"runTestProcess hook",
		["onTargetSpawned", "onGuardianClose", "guardianPath"],
	);
	const onTargetSpawned = valueOf(descriptors, "onTargetSpawned");
	const onGuardianClose = valueOf(descriptors, "onGuardianClose");
	const guardianPath = valueOf(descriptors, "guardianPath");
	if (onTargetSpawned !== undefined && typeof onTargetSpawned !== "function") {
		throw new TypeError("onTargetSpawned must be a function");
	}
	if (onGuardianClose !== undefined && typeof onGuardianClose !== "function") {
		throw new TypeError("onGuardianClose must be a function");
	}
	if (guardianPath !== undefined && (typeof guardianPath !== "string" || guardianPath.length === 0)) {
		throw new TypeError("guardianPath must be a non-empty string");
	}
	return Object.freeze({
		onTargetSpawned: onTargetSpawned ?? null,
		onGuardianClose: onGuardianClose ?? null,
		guardianPath: guardianPath ?? GUARDIAN_PATH,
	});
}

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

function makeResult({
	reason,
	exitCode,
	signal,
	stdout,
	stderr,
	outputBytes,
	capturedOutputBytes,
	outputTruncated,
	cleanup,
	error,
}) {
	return Object.freeze({
		ok: reason === "exit" && exitCode === 0,
		reason,
		exitCode,
		signal,
		stdout,
		stderr,
		outputBytes,
		capturedOutputBytes,
		outputTruncated,
		observedPids: cleanup.observedPids,
		cleanup,
		error,
	});
}

function sendIpc(child, message) {
	if (!child.connected) return Promise.resolve(false);
	return new Promise((resolve) => {
		child.send(message, (error) => resolve(!error));
	});
}

function waitForClose(child, timeoutMs) {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve({ closed: true, code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve({ closed: false, code: null, signal: null });
		}, timeoutMs);
		const onClose = (code, signal) => {
			cleanup();
			resolve({ closed: true, code, signal });
		};
		function cleanup() {
			clearTimeout(timer);
			child.off("close", onClose);
		}
		child.once("close", onClose);
	});
}

export async function runTestProcess(command, args = [], options = {}, hooks = {}) {
	const normalizedCommand = boundedProcessString(command, "command");
	const normalizedArgs = normalizeProcessArguments(args, "args");
	const policy = normalizeOptions(options);
	const testHooks = normalizeHooks(hooks);
	const requestId = crypto.randomUUID();
	const ownershipMarker = crypto.randomBytes(32).toString("hex");
	const stdoutChunks = [];
	const stderrChunks = [];
	let outputBytes = 0;
	let capturedOutputBytes = 0;
	let outputTruncated = false;
	let targetIdentity = null;
	let finalReceipt = null;
	let settled = false;
	let stopReason = null;
	let fallbackPromise = null;

	const guardian = fork(testHooks.guardianPath, [], {
		cwd: policy.cwd,
		env: process.env,
		execArgv: [],
		stdio: ["ignore", "pipe", "pipe", "ipc"],
		windowsHide: true,
	});

	return new Promise((resolve) => {
		const capture = (stream, destination, mirror) => {
			stream.on("data", (chunk) => {
				const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				outputBytes += buffer.length;
				const available = Math.max(0, policy.maxOutputBytes - capturedOutputBytes);
				if (available > 0) {
					const slice = buffer.subarray(0, available);
					destination.push(slice);
					capturedOutputBytes += slice.length;
				}
				if (mirror) mirror.write(buffer);
				if (outputBytes > policy.maxOutputBytes && stopReason === null) {
					outputTruncated = true;
					void requestStop("output-limit");
				}
			});
		};

		capture(guardian.stdout, stdoutChunks, policy.mirrorOutput ? process.stdout : null);
		capture(guardian.stderr, stderrChunks, policy.mirrorOutput ? process.stderr : null);

		const clearTimers = () => {
			clearTimeout(timeoutTimer);
			clearTimeout(hardTimer);
		};

		const captured = () => ({
			stdout: Buffer.concat(stdoutChunks).toString("utf8"),
			stderr: Buffer.concat(stderrChunks).toString("utf8"),
		});

		const fallbackCleanup = async () => {
			if (!targetIdentity) return emptyCleanup();
			if (!fallbackPromise) {
				fallbackPromise = terminateProcessTree(
					targetIdentity,
					{
						cleanupGraceMs: policy.cleanupGraceMs,
						cleanupVerifyMs: policy.cleanupVerifyMs,
						pollIntervalMs: policy.pollIntervalMs,
						ownershipMarker,
					},
					new Map([[processIdentityKey(targetIdentity), targetIdentity]]),
				);
			}
			return fallbackPromise;
		};

		const finish = async ({
			reason,
			exitCode = null,
			signal = null,
			cleanup = emptyCleanup(),
			error = null,
		}) => {
			if (settled) return;
			settled = true;
			clearTimers();
			let guardianClose = await waitForClose(
				guardian,
				policy.cleanupVerifyMs + policy.pollIntervalMs,
			);
			if (!guardianClose.closed && guardian.exitCode === null && guardian.signalCode === null) {
				guardian.kill("SIGKILL");
				guardianClose = await waitForClose(guardian, policy.cleanupVerifyMs);
			}
			if (testHooks.onGuardianClose) {
				await testHooks.onGuardianClose({
					code: guardianClose.code,
					signal: guardianClose.signal,
				});
			}
			const text = captured();
			resolve(makeResult({
				reason,
				exitCode,
				signal,
				...text,
				outputBytes,
				capturedOutputBytes,
				outputTruncated,
				cleanup,
				error,
			}));
		};

		async function failGuardian(errorMessage) {
			if (settled) return;
			const cleanup = await fallbackCleanup();
			await finish({
				reason: "guardian-error",
				exitCode: null,
				signal: guardian.signalCode ?? null,
				cleanup,
				error: errorMessage,
			});
		}

		async function verifyFinal(message) {
			if (settled) return;
			if (targetIdentity && !processIdentityMatches(targetIdentity, message.targetIdentity)) {
				await failGuardian("guardian final target identity does not match spawned identity");
				return;
			}
			if (!targetIdentity && message.targetIdentity) targetIdentity = message.targetIdentity;
			const independent = await fallbackCleanup();
			const guardianClaimedSuccess = ["verified", "not-needed"].includes(message.cleanup.status);
			const independentIntervened = independent.signalAttempts.length > 0;
			if (
				message.cleanup.status === "failed" ||
				independent.status === "failed" ||
				(guardianClaimedSuccess && independentIntervened)
			) {
				await finish({
					reason: "guardian-error",
					exitCode: message.exitCode,
					signal: message.signal,
					cleanup: independent,
					error:
					message.error ??
					"guardian final receipt was inconsistent with independent process inventory",
				});
				return;
			}
			await finish({
				reason: message.reason,
				exitCode: message.exitCode,
				signal: message.signal,
				cleanup: message.cleanup,
				error: message.error,
			});
		}

		async function requestStop(reason) {
			if (stopReason !== null) return;
			stopReason = reason;
			await sendIpc(guardian, {
				protocol: GUARDIAN_PROTOCOL,
				type: "stop",
				requestId,
				reason,
			});
		}

		guardian.on("message", (raw) => {
			void (async () => {
				let message;
				try {
					message = parseGuardianResponse(raw);
				} catch (error) {
					await failGuardian(error?.message ?? String(error));
					return;
				}
				if (message.requestId !== requestId) {
					await failGuardian("guardian response requestId mismatch");
					return;
				}
				if (message.type === "spawned") {
					if (targetIdentity !== null) {
						await failGuardian("guardian sent duplicate spawned response");
						return;
					}
					targetIdentity = message.targetIdentity;
					if (testHooks.onTargetSpawned) {
						try {
							await testHooks.onTargetSpawned({
								guardianPid: guardian.pid,
								targetIdentity,
								ownershipMarker,
							});
						} catch (error) {
							await failGuardian(error?.message ?? String(error));
						}
					}
					return;
				}
				if (finalReceipt !== null) {
					await failGuardian("guardian sent duplicate final receipt");
					return;
				}
				finalReceipt = message;
				await verifyFinal(message);
			})();
		});

		guardian.once("error", (error) => {
			void failGuardian(error?.message ?? String(error));
		});
		guardian.once("exit", (code, signal) => {
			if (settled || finalReceipt !== null) return;
			void failGuardian(
				`guardian exited before a final receipt: ${code ?? signal ?? "unknown"}`,
			);
		});

		guardian.once("spawn", () => {
			void sendIpc(guardian, {
				protocol: GUARDIAN_PROTOCOL,
				type: "start",
				requestId,
				command,
				args: [...args],
				cwd: policy.cwd,
				env: { ...policy.env },
				shell: policy.shell,
				windowsHide: policy.windowsHide,
				ownershipMarker,
				cleanupPolicy: {
					cleanupGraceMs: policy.cleanupGraceMs,
					cleanupVerifyMs: policy.cleanupVerifyMs,
					pollIntervalMs: policy.pollIntervalMs,
				},
			});
		});

		const timeoutTimer = setTimeout(() => {
			void requestStop("timeout");
		}, policy.timeoutMs);
		timeoutTimer.unref?.();
		const hardTimer = setTimeout(() => {
			if (settled) return;
			guardian.kill("SIGKILL");
			void failGuardian("guardian exceeded the bounded cleanup deadline");
		},
		policy.timeoutMs +
			policy.cleanupGraceMs +
			policy.cleanupVerifyMs * 2 +
			1_000);
		hardTimer.unref?.();
	});
}
