import process from "node:process";

import { runTestProcess } from "./test-process-runner.mjs";

const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export function displayCiCommand(step) {
	return [step.command, ...(step.args ?? [])].join(" ");
}

export async function runCiStep(step, context = {}) {
	if (step === null || typeof step !== "object" || Array.isArray(step)) {
		throw new TypeError("CI step must be an object");
	}
	if (typeof step.label !== "string" || step.label.length === 0) {
		throw new TypeError("CI step label must be a non-empty string");
	}
	if (typeof step.command !== "string" || step.command.length === 0) {
		throw new TypeError("CI step command must be a non-empty string");
	}
	if (!Array.isArray(step.args) || step.args.some((arg) => typeof arg !== "string")) {
		throw new TypeError("CI step args must be an array of strings");
	}
	if (!Number.isSafeInteger(step.timeoutMs) || step.timeoutMs <= 0) {
		throw new TypeError("CI step timeoutMs must be a positive safe integer");
	}
	const startedAt = Date.now();
	const result = await runTestProcess(step.command, step.args, {
		cwd: context.cwd ?? process.cwd(),
		env: context.env ?? process.env,
		timeoutMs: step.timeoutMs,
		maxOutputBytes: context.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
		cleanupGraceMs: context.cleanupGraceMs,
		cleanupVerifyMs: context.cleanupVerifyMs,
		pollIntervalMs: context.pollIntervalMs,
		mirrorOutput: context.mirrorOutput !== false,
		shell: context.shell === true,
		windowsHide: context.windowsHide !== false,
	});
	const status = result.reason === "exit" ? result.exitCode : null;
	return Object.freeze({
		label: step.label,
		command: displayCiCommand(step),
		status,
		signal: result.signal,
		error:
			result.error ??
			(result.reason === "exit" || result.reason === "signal"
				? null
				: `managed command ended with reason ${result.reason}`),
		timedOut: result.reason === "timeout",
		reason: result.reason,
		timeoutMs: step.timeoutMs,
		durationMs: Date.now() - startedAt,
		cleanup: result.cleanup,
		outputBytes: result.outputBytes,
		outputTruncated: result.outputTruncated,
	});
}
