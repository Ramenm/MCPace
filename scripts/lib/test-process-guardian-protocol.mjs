import {
	boundedProcessString,
	copyDenseDataArray,
	normalizeProcessArguments,
	normalizeProcessEnvironment,
} from "./process-capability.mjs";

export const GUARDIAN_PROTOCOL = "mcpace.testProcessGuardian.v2";

const MAX_CLEANUP_INTERVAL_MS = 30_000;
const MAX_POLL_INTERVAL_MS = 1_000;
const STOP_REASONS = new Set(["timeout", "output-limit", "caller-stop"]);
const FINAL_REASONS = new Set([
	"exit",
	"signal",
	"spawn-error",
	"timeout",
	"output-limit",
	"caller-stop",
	"parent-disconnect",
	"guardian-error",
]);

function dataObject(value, label, allowed, required = allowed) {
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
	const allowedSet = new Set(allowed);
	const descriptors = Object.getOwnPropertyDescriptors(value);
	for (const name of Object.keys(descriptors)) {
		if (!allowedSet.has(name)) throw new TypeError(`unknown ${label} field: ${name}`);
		const descriptor = descriptors[name];
		if (!("value" in descriptor)) {
			throw new TypeError(`${label} fields must be data properties`);
		}
	}
	for (const name of required) {
		if (!Object.hasOwn(descriptors, name)) throw new TypeError(`${label}.${name} is required`);
	}
	return descriptors;
}

function descriptorValue(descriptors, name) {
	return descriptors[name]?.value;
}

function boundedString(value, label, { min = 1, max = 65_536, pattern = null } = {}) {
	const normalized = boundedProcessString(value, label, {
		minBytes: min,
		maxBytes: max,
	});
	if (pattern && !pattern.test(normalized)) throw new TypeError(`${label} has invalid syntax`);
	return normalized;
}

function booleanValue(value, label) {
	if (typeof value !== "boolean") throw new TypeError(`${label} must be boolean`);
	return value;
}

function boundedInteger(value, label, maximum) {
	if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
		throw new TypeError(`${label} must be a positive safe integer no greater than ${maximum}`);
	}
	return value;
}

function stringArray(value, label) {
	return normalizeProcessArguments(value, label);
}

function environmentObject(value) {
	return normalizeProcessEnvironment(value, {
		label: "guardian environment",
		allowUndefined: false,
		allowHostEnvironment: false,
	});
}

function cleanupPolicy(value) {
	const descriptors = dataObject(
		value,
		"guardian cleanup policy",
		["cleanupGraceMs", "cleanupVerifyMs", "pollIntervalMs"],
	);
	return Object.freeze({
		cleanupGraceMs: boundedInteger(
			descriptorValue(descriptors, "cleanupGraceMs"),
			"cleanupGraceMs",
			MAX_CLEANUP_INTERVAL_MS,
		),
		cleanupVerifyMs: boundedInteger(
			descriptorValue(descriptors, "cleanupVerifyMs"),
			"cleanupVerifyMs",
			MAX_CLEANUP_INTERVAL_MS,
		),
		pollIntervalMs: boundedInteger(
			descriptorValue(descriptors, "pollIntervalMs"),
			"pollIntervalMs",
			MAX_POLL_INTERVAL_MS,
		),
	});
}

function processIdentity(value) {
	if (value === null || value === undefined) throw new TypeError("target identity is required");
	const descriptors = dataObject(
		value,
		"target identity",
		["pid", "parentPid", "processGroupId", "startTimeTicks", "state"],
	);
	const pid = descriptorValue(descriptors, "pid");
	const parentPid = descriptorValue(descriptors, "parentPid");
	const processGroupId = descriptorValue(descriptors, "processGroupId");
	const startTimeTicks = descriptorValue(descriptors, "startTimeTicks");
	const state = descriptorValue(descriptors, "state");
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError("target identity pid is invalid");
	if (parentPid !== null && (!Number.isSafeInteger(parentPid) || parentPid < 0)) {
		throw new TypeError("target identity parentPid is invalid");
	}
	if (
		processGroupId !== null &&
		(!Number.isSafeInteger(processGroupId) || processGroupId < 0)
	) {
		throw new TypeError("target identity processGroupId is invalid");
	}
	if (
		startTimeTicks !== null &&
		(typeof startTimeTicks !== "string" || !/^\d+$/u.test(startTimeTicks))
	) {
		throw new TypeError("target identity startTimeTicks is invalid");
	}
	if (typeof state !== "string" || state.length !== 1) {
		throw new TypeError("target identity state is invalid");
	}
	return Object.freeze({ pid, parentPid, processGroupId, startTimeTicks, state });
}

function integerArray(value, label) {
	const result = copyDenseDataArray(value, label, {
		maxLength: 65_536,
		map(item) {
			if (!Number.isSafeInteger(item) || item <= 0) {
				throw new TypeError(`${label} contains invalid PID`);
			}
			return item;
		},
	});
	if (new Set(result).size !== result.length) throw new TypeError(`${label} contains duplicate PIDs`);
	return result;
}

function signalAttempts(value) {
	return copyDenseDataArray(value, "cleanup signalAttempts", {
		maxLength: 131_072,
		map(attempt) {
			const descriptors = dataObject(
				attempt,
				"cleanup signal attempt",
				["pid", "startTimeTicks", "signal", "sent", "error"],
			);
			const pid = descriptorValue(descriptors, "pid");
			if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError("cleanup signal PID is invalid");
			const startTimeTicks = descriptorValue(descriptors, "startTimeTicks");
			if (
				startTimeTicks !== null &&
				(typeof startTimeTicks !== "string" || !/^\d+$/u.test(startTimeTicks))
			) {
				throw new TypeError("cleanup signal start time is invalid");
			}
			const signal = boundedString(descriptorValue(descriptors, "signal"), "cleanup signal", {
				max: 32,
			});
			const sent = booleanValue(descriptorValue(descriptors, "sent"), "cleanup signal sent");
			const error = descriptorValue(descriptors, "error");
			if (error !== null) boundedString(error, "cleanup signal error", { min: 0, max: 65_536 });
			return Object.freeze({ pid, startTimeTicks, signal, sent, error });
		},
	});
}

function cleanupReceipt(value) {
	const descriptors = dataObject(
		value,
		"cleanup receipt",
		["status", "observedPids", "remainingPids", "unreapedPids", "signalAttempts", "durationMs"],
	);
	const status = descriptorValue(descriptors, "status");
	if (!new Set(["not-needed", "verified", "failed"]).has(status)) {
		throw new TypeError("cleanup receipt status is invalid");
	}
	const durationMs = descriptorValue(descriptors, "durationMs");
	if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
		throw new TypeError("cleanup receipt durationMs is invalid");
	}
	const observedPids = integerArray(descriptorValue(descriptors, "observedPids"), "observedPids");
	const remainingPids = integerArray(descriptorValue(descriptors, "remainingPids"), "remainingPids");
	const unreapedPids = integerArray(descriptorValue(descriptors, "unreapedPids"), "unreapedPids");
	const attempts = signalAttempts(descriptorValue(descriptors, "signalAttempts"));
	const observed = new Set(observedPids);
	if (remainingPids.some((pid) => !observed.has(pid))) {
		throw new TypeError("remainingPids must be a subset of observedPids");
	}
	if (unreapedPids.some((pid) => !observed.has(pid))) {
		throw new TypeError("unreapedPids must be a subset of observedPids");
	}
	const remaining = new Set(remainingPids);
	if (unreapedPids.some((pid) => remaining.has(pid))) {
		throw new TypeError("remainingPids and unreapedPids must be disjoint");
	}
	if (attempts.some((attempt) => !observed.has(attempt.pid))) {
		throw new TypeError("cleanup signal attempt PIDs must be a subset of observedPids");
	}
	if (["verified", "not-needed"].includes(status) && remainingPids.length > 0) {
		throw new TypeError(`${status} cleanup cannot contain remainingPids`);
	}
	if (status === "not-needed" && (unreapedPids.length > 0 || attempts.length > 0)) {
		throw new TypeError("not-needed cleanup cannot contain unreapedPids or signalAttempts");
	}
	return Object.freeze({
		status,
		observedPids,
		remainingPids,
		unreapedPids,
		signalAttempts: attempts,
		durationMs,
	});
}

function parseStart(descriptors) {
	return Object.freeze({
		protocol: GUARDIAN_PROTOCOL,
		type: "start",
		requestId: boundedString(descriptorValue(descriptors, "requestId"), "guardian requestId", { max: 256 }),
		command: boundedString(descriptorValue(descriptors, "command"), "guardian command"),
		args: stringArray(descriptorValue(descriptors, "args"), "guardian args"),
		cwd: boundedString(descriptorValue(descriptors, "cwd"), "guardian cwd"),
		env: environmentObject(descriptorValue(descriptors, "env")),
		shell: booleanValue(descriptorValue(descriptors, "shell"), "guardian shell"),
		windowsHide: booleanValue(descriptorValue(descriptors, "windowsHide"), "guardian windowsHide"),
		ownershipMarker: boundedString(
			descriptorValue(descriptors, "ownershipMarker"),
			"guardian ownership marker",
			{ min: 64, max: 64, pattern: /^[a-f0-9]{64}$/u },
		),
		cleanupPolicy: cleanupPolicy(descriptorValue(descriptors, "cleanupPolicy")),
	});
}

export function parseGuardianRequest(value) {
	const base = dataObject(
		value,
		"guardian request envelope",
		Object.getOwnPropertyNames(value),
		["protocol", "type", "requestId"],
	);
	if (descriptorValue(base, "protocol") !== GUARDIAN_PROTOCOL) {
		throw new TypeError("unsupported guardian protocol");
	}
	const type = descriptorValue(base, "type");
	if (type === "start") {
		const exact = dataObject(
			value,
			"guardian start",
			["protocol", "type", "requestId", "command", "args", "cwd", "env", "shell", "windowsHide", "ownershipMarker", "cleanupPolicy"],
		);
		return parseStart(exact);
	}
	if (type === "stop") {
		const exact = dataObject(
			value,
			"guardian stop",
			["protocol", "type", "requestId", "reason"],
		);
		const reason = descriptorValue(exact, "reason");
		if (!STOP_REASONS.has(reason)) throw new TypeError("invalid guardian stop reason");
		return Object.freeze({
			protocol: GUARDIAN_PROTOCOL,
			type: "stop",
			requestId: boundedString(descriptorValue(exact, "requestId"), "guardian requestId", { max: 256 }),
			reason,
		});
	}
	throw new TypeError("invalid guardian request type");
}

export function guardianSpawnedMessage(requestId, targetIdentity) {
	return Object.freeze({
		protocol: GUARDIAN_PROTOCOL,
		type: "spawned",
		requestId: boundedString(requestId, "guardian requestId", { max: 256 }),
		targetIdentity: processIdentity(targetIdentity),
	});
}

export function guardianFinalMessage({
	requestId,
	reason,
	exitCode,
	signal,
	targetIdentity,
	cleanup,
	error,
}) {
	if (!FINAL_REASONS.has(reason)) throw new TypeError("invalid guardian final reason");
	if (exitCode !== null && (!Number.isSafeInteger(exitCode) || exitCode < 0)) {
		throw new TypeError("guardian final exitCode is invalid");
	}
	if (signal !== null && typeof signal !== "string") {
		throw new TypeError("guardian final signal is invalid");
	}
	if (error !== null && typeof error !== "string") {
		throw new TypeError("guardian final error is invalid");
	}
	return Object.freeze({
		protocol: GUARDIAN_PROTOCOL,
		type: "final",
		requestId: boundedString(requestId, "guardian requestId", { max: 256 }),
		reason,
		exitCode,
		signal,
		targetIdentity: targetIdentity === null ? null : processIdentity(targetIdentity),
		cleanup: cleanupReceipt(cleanup),
		error,
	});
}

export function parseGuardianResponse(value) {
	const base = dataObject(
		value,
		"guardian response",
		["protocol", "type", "requestId", "targetIdentity", "reason", "exitCode", "signal", "cleanup", "error"],
		["protocol", "type", "requestId"],
	);
	if (descriptorValue(base, "protocol") !== GUARDIAN_PROTOCOL) {
		throw new TypeError("unsupported guardian protocol");
	}
	const type = descriptorValue(base, "type");
	if (type === "spawned") {
		const exact = dataObject(
			value,
			"guardian spawned response",
			["protocol", "type", "requestId", "targetIdentity"],
		);
		return guardianSpawnedMessage(
			descriptorValue(exact, "requestId"),
			descriptorValue(exact, "targetIdentity"),
		);
	}
	if (type === "final") {
		const exact = dataObject(
			value,
			"guardian final response",
			["protocol", "type", "requestId", "reason", "exitCode", "signal", "targetIdentity", "cleanup", "error"],
		);
		return guardianFinalMessage({
			requestId: descriptorValue(exact, "requestId"),
			reason: descriptorValue(exact, "reason"),
			exitCode: descriptorValue(exact, "exitCode"),
			signal: descriptorValue(exact, "signal"),
			targetIdentity: descriptorValue(exact, "targetIdentity"),
			cleanup: descriptorValue(exact, "cleanup"),
			error: descriptorValue(exact, "error"),
		});
	}
	throw new TypeError("invalid guardian response type");
}
