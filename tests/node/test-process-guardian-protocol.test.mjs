import assert from "node:assert/strict";
import test from "node:test";

import {
	GUARDIAN_PROTOCOL,
	guardianFinalMessage,
	guardianSpawnedMessage,
	parseGuardianRequest,
	parseGuardianResponse,
} from "../../scripts/lib/test-process-guardian-protocol.mjs";

function startMessage(overrides = {}) {
	return {
		protocol: GUARDIAN_PROTOCOL,
		type: "start",
		requestId: "request-1",
		command: process.execPath,
		args: ["-e", "process.exit(0)"],
		cwd: process.cwd(),
		env: { PATH: process.env.PATH ?? "" },
		shell: false,
		windowsHide: true,
		ownershipMarker: "a".repeat(64),
		cleanupPolicy: {
			cleanupGraceMs: 250,
			cleanupVerifyMs: 2_000,
			pollIntervalMs: 10,
		},
		...overrides,
	};
}

const IDENTITY = Object.freeze({
	pid: 123,
	parentPid: 1,
	processGroupId: 123,
	startTimeTicks: "456",
	state: "S",
});

test("guardian start requests are copied into an immutable capability", () => {
	const source = startMessage();
	const parsed = parseGuardianRequest(source);
	assert.notEqual(parsed, source);
	assert.notEqual(parsed.args, source.args);
	assert.notEqual(parsed.env, source.env);
	assert.notEqual(parsed.cleanupPolicy, source.cleanupPolicy);
	assert.equal(Object.isFrozen(parsed), true);
	assert.equal(Object.isFrozen(parsed.args), true);
	assert.equal(Object.isFrozen(parsed.env), true);
	assert.equal(Object.isFrozen(parsed.cleanupPolicy), true);

	source.args[0] = "changed";
	source.env.PATH = "changed";
	assert.equal(parsed.args[0], "-e");
	assert.notEqual(parsed.env.PATH, "changed");
});

test("guardian protocol rejects unknown fields and accessors without invoking them", () => {
	assert.throws(
		() => parseGuardianRequest(startMessage({ unexpected: true })),
		/unknown guardian start field/u,
	);
	let invoked = false;
	const request = startMessage();
	Object.defineProperty(request, "command", {
		enumerable: true,
		get() {
			invoked = true;
			return process.execPath;
		},
	});
	assert.throws(() => parseGuardianRequest(request), /data properties/u);
	assert.equal(invoked, false);
});

test("guardian cleanup intervals cannot exceed the public runner capability", () => {
	for (const [field, value] of [
		["cleanupGraceMs", 30_001],
		["cleanupVerifyMs", 30_001],
		["pollIntervalMs", 1_001],
	]) {
		assert.throws(
			() => parseGuardianRequest(startMessage({
				cleanupPolicy: {
					cleanupGraceMs: 250,
					cleanupVerifyMs: 2_000,
					pollIntervalMs: 10,
					[field]: value,
				},
			})),
			new RegExp(field, "u"),
		);
	}
});

test("guardian stop requests accept only bounded known reasons", () => {
	const parsed = parseGuardianRequest({
		protocol: GUARDIAN_PROTOCOL,
		type: "stop",
		requestId: "request-1",
		reason: "timeout",
	});
	assert.equal(parsed.reason, "timeout");
	assert.throws(
		() => parseGuardianRequest({
			protocol: GUARDIAN_PROTOCOL,
			type: "stop",
			requestId: "request-1",
			reason: "invented",
		}),
		/guardian stop reason/u,
	);
});

test("spawned responses require a concrete target identity", () => {
	assert.throws(() => guardianSpawnedMessage("request-1", null), /target identity/u);
	const message = guardianSpawnedMessage("request-1", IDENTITY);
	assert.equal(parseGuardianResponse(message).targetIdentity.pid, 123);
});

test("final responses are immutable and preserve active versus unreaped identities", () => {
	const final = guardianFinalMessage({
		requestId: "request-1",
		reason: "timeout",
		exitCode: null,
		signal: "SIGTERM",
		targetIdentity: IDENTITY,
		cleanup: {
			status: "verified",
			observedPids: [123, 124],
			remainingPids: [],
			unreapedPids: [124],
			signalAttempts: [],
			durationMs: 10,
		},
		error: null,
	});
	const parsed = parseGuardianResponse(final);
	assert.equal(Object.isFrozen(parsed), true);
	assert.deepEqual(parsed.cleanup.remainingPids, []);
	assert.deepEqual(parsed.cleanup.unreapedPids, [124]);
});

test("guardian cleanup arrays reject sparse, accessor, named, symbol, and inconsistent receipts", () => {
	const base = {
		status: "verified",
		observedPids: [123, 124],
		remainingPids: [],
		unreapedPids: [124],
		signalAttempts: [],
		durationMs: 10,
	};
	const finalWith = (cleanup) => guardianFinalMessage({
		requestId: "request-1",
		reason: "timeout",
		exitCode: null,
		signal: "SIGTERM",
		targetIdentity: IDENTITY,
		cleanup,
		error: null,
	});

	const sparse = new Array(1);
	assert.throws(() => finalWith({ ...base, observedPids: sparse }), /data properties|dense/u);

	let invoked = false;
	const accessor = [];
	Object.defineProperty(accessor, "0", {
		enumerable: true,
		get() {
			invoked = true;
			return 123;
		},
	});
	accessor.length = 1;
	assert.throws(() => finalWith({ ...base, observedPids: accessor }), /data properties/u);
	assert.equal(invoked, false);

	const named = [123];
	named.extra = 124;
	assert.throws(() => finalWith({ ...base, observedPids: named }), /named properties/u);

	const symbol = [123];
	symbol[Symbol("pid")] = 124;
	assert.throws(() => finalWith({ ...base, observedPids: symbol }), /symbol keys/u);

	assert.throws(
		() => finalWith({ ...base, remainingPids: [999] }),
		/subset of observedPids/u,
	);
	assert.throws(
		() => finalWith({ ...base, remainingPids: [123], unreapedPids: [123] }),
		/disjoint/u,
	);
	assert.throws(
		() => finalWith({ ...base, remainingPids: [123] }),
		/verified.*remainingPids/u,
	);
});

test("guardian environment rejects invalid names and excessive aggregate bytes", () => {
	assert.throws(
		() => parseGuardianRequest(startMessage({ env: { "": "value" } })),
		/environment key/u,
	);
	assert.throws(
		() => parseGuardianRequest(startMessage({ env: { "BAD=NAME": "value" } })),
		/environment key/u,
	);
	assert.throws(
		() => parseGuardianRequest(startMessage({ env: { VALUE: "x".repeat(1024 * 1024) } })),
		/environment.*bytes|environment size/u,
	);
});
