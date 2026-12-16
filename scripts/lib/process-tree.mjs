import { spawnSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";
import { setTimeout as waitFor } from "node:timers/promises";

export const PROCESS_OWNER_ENV_KEY = "MCPACE_TEST_PROCESS_OWNER";

const INACTIVE_LINUX_STATES = new Set(["Z", "X", "x"]);
const MAX_CLEANUP_INTERVAL_MS = 30_000;
const MAX_POLL_INTERVAL_MS = 1_000;

function parseInteger(value, label, { min = 0, allowMinusOne = false } = {}) {
	if (!/^-?\d+$/.test(value)) throw new Error(`invalid Linux ${label}`);
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed)) throw new Error(`invalid Linux ${label}`);
	if (allowMinusOne && parsed === -1) return null;
	if (parsed < min) throw new Error(`invalid Linux ${label}`);
	return parsed;
}

export function parseLinuxProcStat(source) {
	if (typeof source !== "string" || source.length === 0) {
		throw new TypeError("Linux process stat must be a non-empty string");
	}
	const open = source.indexOf("(");
	const close = source.lastIndexOf(")");
	if (open <= 0 || close <= open) throw new Error("invalid Linux process stat framing");
	const pidText = source.slice(0, open).trim();
	const fields = source.slice(close + 1).trim().split(/\s+/u);
	if (fields.length < 20) throw new Error("incomplete Linux process stat");
	const state = fields[0];
	if (!/^[A-Za-z]$/u.test(state)) throw new Error("invalid Linux process state");
	const startTimeTicks = fields[19];
	if (!/^\d+$/u.test(startTimeTicks)) throw new Error("invalid Linux process start time");
	return Object.freeze({
		pid: parseInteger(pidText, "pid", { min: 1 }),
		parentPid: parseInteger(fields[1], "parent pid", { min: 0 }),
		processGroupId: parseInteger(fields[2], "process group id", {
			min: 0,
			allowMinusOne: true,
		}),
		startTimeTicks,
		state,
	});
}

export function processIdentityKey(identity) {
	if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid <= 0) {
		throw new TypeError("process identity requires a positive PID");
	}
	return `${identity.pid}:${identity.startTimeTicks ?? "unknown"}`;
}

export function processIdentityMatches(expected, actual) {
	if (!expected || !actual || expected.pid !== actual.pid) return false;
	if (expected.startTimeTicks !== null && expected.startTimeTicks !== undefined) {
		return expected.startTimeTicks === actual.startTimeTicks;
	}
	return actual.startTimeTicks === null || actual.startTimeTicks === undefined;
}

export function processIdentityIsActive(identity) {
	if (!identity) return false;
	// A parsed Linux identity keeps Linux state semantics even if this
	// helper is tested on another host OS. Generic Windows identities use
	// state '?' and are unaffected.
	if (INACTIVE_LINUX_STATES.has(identity.state)) {
		return false;
	}
	return true;
}

function readLinuxIdentity(pid) {
	try {
		return parseLinuxProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch (error) {
		if (["ENOENT", "ESRCH", "ENOTDIR"].includes(error?.code)) return null;
		throw error;
	}
}

function genericIdentity(pid) {
	try {
		process.kill(pid, 0);
		return Object.freeze({
			pid,
			parentPid: null,
			processGroupId: null,
			startTimeTicks: null,
			state: "?",
		});
	} catch (error) {
		if (error?.code === "ESRCH") return null;
		if (error?.code === "EPERM") {
			return Object.freeze({
				pid,
				parentPid: null,
				processGroupId: null,
				startTimeTicks: null,
				state: "?",
			});
		}
		throw error;
	}
}

export function readProcessIdentity(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	return process.platform === "linux" ? readLinuxIdentity(pid) : genericIdentity(pid);
}

function listLinuxIdentities() {
	const names = fs.readdirSync("/proc");
	const identities = [];
	for (const name of names) {
		if (!/^\d+$/u.test(name)) continue;
		const identity = readLinuxIdentity(Number(name));
		if (identity) identities.push(identity);
	}
	return identities;
}

function listGenericIdentities() {
	return [];
}

export function listProcessIdentities() {
	return process.platform === "linux" ? listLinuxIdentities() : listGenericIdentities();
}

function readLinuxEnvironment(pid) {
	try {
		return fs.readFileSync(`/proc/${pid}/environ`);
	} catch (error) {
		if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error?.code)) return null;
		throw error;
	}
}

function environmentHasOwner(buffer, marker) {
	if (!Buffer.isBuffer(buffer)) return false;
	const needle = Buffer.from(`${PROCESS_OWNER_ENV_KEY}=${marker}\0`, "utf8");
	return buffer.includes(needle);
}

function normalizeInterval(value, fallback, label, maximum) {
	const resolved = value === undefined ? fallback : value;
	if (!Number.isSafeInteger(resolved) || resolved <= 0 || resolved > maximum) {
		throw new TypeError(`${label} must be a positive safe integer no greater than ${maximum}`);
	}
	return resolved;
}

function normalizePolicy(policy = {}) {
	if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
		throw new TypeError("process cleanup policy must be a plain object");
	}
	const prototype = Object.getPrototypeOf(policy);
	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError("process cleanup policy must be a plain object");
	}
	if (Object.getOwnPropertySymbols(policy).length > 0) {
		throw new TypeError("process cleanup policy cannot contain symbol keys");
	}
	const allowed = new Set([
		"cleanupGraceMs",
		"cleanupVerifyMs",
		"pollIntervalMs",
		"ownershipMarker",
	]);
	const descriptors = Object.getOwnPropertyDescriptors(policy);
	for (const [name, descriptor] of Object.entries(descriptors)) {
		if (!allowed.has(name)) throw new TypeError(`unknown process cleanup policy field: ${name}`);
		if (!("value" in descriptor)) {
			throw new TypeError("process cleanup policy fields must be data properties");
		}
	}
	const value = (name) => descriptors[name]?.value;
	const marker = value("ownershipMarker");
	if (marker !== undefined && marker !== null && !/^[a-f0-9]{64}$/u.test(marker)) {
		throw new TypeError("ownershipMarker must be null or 64 lowercase hexadecimal characters");
	}
	return Object.freeze({
		cleanupGraceMs: normalizeInterval(
			value("cleanupGraceMs"),
			500,
			"cleanupGraceMs",
			MAX_CLEANUP_INTERVAL_MS,
		),
		cleanupVerifyMs: normalizeInterval(
			value("cleanupVerifyMs"),
			2_000,
			"cleanupVerifyMs",
			MAX_CLEANUP_INTERVAL_MS,
		),
		pollIntervalMs: normalizeInterval(
			value("pollIntervalMs"),
			20,
			"pollIntervalMs",
			MAX_POLL_INTERVAL_MS,
		),
		ownershipMarker: marker ?? null,
	});
}

const DEFAULT_SYSTEM = Object.freeze({
	listIdentities: listProcessIdentities,
	readIdentity: readProcessIdentity,
	readEnvironment: process.platform === "linux" ? readLinuxEnvironment : () => null,
	sendSignal(identity, signal) {
		const current = readProcessIdentity(identity.pid);
		if (!processIdentityMatches(identity, current) || !processIdentityIsActive(current)) {
			return false;
		}
		if (process.platform === "win32") {
			const result = spawnSync("taskkill.exe", ["/PID", String(identity.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			return result.status === 0;
		}
		try {
			process.kill(identity.pid, signal);
			return true;
		} catch (error) {
			if (error?.code === "ESRCH") return false;
			throw error;
		}
	},
	now: Date.now,
	wait: (milliseconds) => waitFor(milliseconds),
});

function currentIdentityMap(system) {
	const map = new Map();
	for (const identity of system.listIdentities()) {
		map.set(identity.pid, identity);
	}
	return map;
}

function addMatchingObserved(current, observed, managed, system) {
	for (const identity of observed.values()) {
		let actual = current.get(identity.pid);
		if (!actual) {
			actual = system.readIdentity(identity.pid);
			if (actual) current.set(actual.pid, actual);
		}
		if (processIdentityMatches(identity, actual)) managed.set(identity.pid, actual);
	}
}

function addTopologyDescendants(current, managed) {
	let changed = true;
	while (changed) {
		changed = false;
		for (const identity of current.values()) {
			if (managed.has(identity.pid)) continue;
			if (managed.has(identity.parentPid)) {
				managed.set(identity.pid, identity);
				changed = true;
			}
		}
	}
}

function addOwnershipMatches(current, managed, marker, system) {
	if (!marker) return;
	for (const identity of current.values()) {
		if (managed.has(identity.pid) || identity.pid === process.pid) continue;
		const before = system.readIdentity(identity.pid);
		if (!processIdentityMatches(identity, before)) continue;
		const environment = system.readEnvironment(identity.pid);
		if (!environmentHasOwner(environment, marker)) continue;
		const after = system.readIdentity(identity.pid);
		if (!processIdentityMatches(identity, after)) continue;
		managed.set(identity.pid, after);
	}
}

function refreshManaged(rootIdentity, observed, policy, system) {
	const current = currentIdentityMap(system);
	const managed = new Map();
	let root = current.get(rootIdentity.pid);
	if (!root) {
		root = system.readIdentity(rootIdentity.pid);
		if (root) current.set(root.pid, root);
	}
	if (processIdentityMatches(rootIdentity, root)) managed.set(root.pid, root);
	addMatchingObserved(current, observed, managed, system);
	addTopologyDescendants(current, managed);
	addOwnershipMatches(current, managed, policy.ownershipMarker, system);
	addTopologyDescendants(current, managed);
	for (const identity of managed.values()) {
		observed.set(processIdentityKey(identity), identity);
	}
	return managed;
}

function depthFor(identity, managed) {
	let depth = 0;
	let current = identity;
	const seen = new Set();
	while (managed.has(current.parentPid) && !seen.has(current.parentPid)) {
		seen.add(current.parentPid);
		current = managed.get(current.parentPid);
		depth += 1;
	}
	return depth;
}

function activeInSignalOrder(managed, rootIdentity) {
	return [...managed.values()]
		.filter(processIdentityIsActive)
		.sort((left, right) => {
			if (left.pid === rootIdentity.pid) return 1;
			if (right.pid === rootIdentity.pid) return -1;
			const depthDifference = depthFor(right, managed) - depthFor(left, managed);
			return depthDifference || right.pid - left.pid;
		});
}

function attemptSignals(managed, rootIdentity, signal, alreadySignalled, attempts, system) {
	for (const identity of activeInSignalOrder(managed, rootIdentity)) {
		const key = `${signal}:${processIdentityKey(identity)}`;
		if (alreadySignalled.has(key)) continue;
		alreadySignalled.add(key);
		try {
			const sent = system.sendSignal(identity, signal);
			attempts.push(Object.freeze({
				pid: identity.pid,
				startTimeTicks: identity.startTimeTicks ?? null,
				signal,
				sent: sent === true,
				error: null,
			}));
		} catch (error) {
			attempts.push(Object.freeze({
				pid: identity.pid,
				startTimeTicks: identity.startTimeTicks ?? null,
				signal,
				sent: false,
				error: error?.message ?? String(error),
			}));
		}
	}
}

async function signalUntilDeadline({
	rootIdentity,
	observed,
	policy,
	system,
	signal,
	deadline,
	attempts,
	signalled,
}) {
	let managed = refreshManaged(rootIdentity, observed, policy, system);
	attemptSignals(managed, rootIdentity, signal, signalled, attempts, system);
	while (system.now() < deadline) {
		managed = refreshManaged(rootIdentity, observed, policy, system);
		const active = [...managed.values()].filter(processIdentityIsActive);
		if (active.length === 0) return managed;
		attemptSignals(managed, rootIdentity, signal, signalled, attempts, system);
		await system.wait(policy.pollIntervalMs);
	}
	return refreshManaged(rootIdentity, observed, policy, system);
}

export async function terminateProcessTree(
	rootIdentity,
	policyInput = {},
	observedInput = new Map(),
	systemInput = DEFAULT_SYSTEM,
) {
	if (!rootIdentity) throw new TypeError("root process identity is required");
	const policy = normalizePolicy(policyInput);
	const system = Object.freeze({ ...DEFAULT_SYSTEM, ...systemInput });
	const observed = new Map(observedInput);
	observed.set(processIdentityKey(rootIdentity), rootIdentity);
	const attempts = [];
	const signalled = new Set();
	const startedAt = system.now();

	await signalUntilDeadline({
		rootIdentity,
		observed,
		policy,
		system,
		signal: "SIGTERM",
		deadline: startedAt + policy.cleanupGraceMs,
		attempts,
		signalled,
	});

	await signalUntilDeadline({
		rootIdentity,
		observed,
		policy,
		system,
		signal: "SIGKILL",
		deadline: system.now() + policy.cleanupVerifyMs,
		attempts,
		signalled,
	});

	let managed = refreshManaged(rootIdentity, observed, policy, system);
	const verifyDeadline = system.now() + policy.cleanupVerifyMs;
	while ([...managed.values()].some(processIdentityIsActive) && system.now() < verifyDeadline) {
		attemptSignals(managed, rootIdentity, "SIGKILL", signalled, attempts, system);
		await system.wait(policy.pollIntervalMs);
		managed = refreshManaged(rootIdentity, observed, policy, system);
	}

	const remainingPids = [...managed.values()]
		.filter(processIdentityIsActive)
		.map((identity) => identity.pid)
		.sort((a, b) => a - b);
	const unreapedPids = [...managed.values()]
		.filter((identity) => !processIdentityIsActive(identity))
		.map((identity) => identity.pid)
		.sort((a, b) => a - b);
	const observedPids = [...new Set([...observed.values()].map((identity) => identity.pid))]
		.sort((a, b) => a - b);
	return Object.freeze({
		status: remainingPids.length === 0 ? "verified" : "failed",
		observedPids,
		remainingPids,
		unreapedPids,
		signalAttempts: Object.freeze(attempts),
		durationMs: Math.max(0, system.now() - startedAt),
	});
}
