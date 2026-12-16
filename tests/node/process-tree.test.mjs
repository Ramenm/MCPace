import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";

import {
	parseLinuxProcStat,
	processIdentityIsActive,
	processIdentityMatches,
	readProcessIdentity,
	terminateProcessTree,
} from "../../scripts/lib/process-tree.mjs";

function linuxStat({
	pid = 123,
	name = "worker name ) with spaces",
	state = "S",
	parentPid = 7,
	processGroupId = 9,
	startTimeTicks = "987654321",
} = {}) {
	const tail = Array.from({ length: 50 }, () => "0");
	tail[0] = state;
	tail[1] = String(parentPid);
	tail[2] = String(processGroupId);
	tail[19] = String(startTimeTicks);
	return `${pid} (${name}) ${tail.join(" ")}\n`;
}

test("Linux stat parsing uses the closing parenthesis nearest the state fields", () => {
	const identity = parseLinuxProcStat(linuxStat());
	assert.deepEqual(identity, {
		pid: 123,
		parentPid: 7,
		processGroupId: 9,
		startTimeTicks: "987654321",
		state: "S",
	});
});

test("Linux stat parsing preserves the kernel pgid=-1 sentinel as unknown", () => {
	const identity = parseLinuxProcStat(linuxStat({ processGroupId: -1 }));
	assert.equal(identity.processGroupId, null);
});

test("identity matching requires the same PID and Linux start token", () => {
	const expected = Object.freeze({
		pid: 42,
		parentPid: 1,
		processGroupId: 42,
		startTimeTicks: "100",
		state: "S",
	});
	assert.equal(processIdentityMatches(expected, { ...expected }), true);
	assert.equal(
		processIdentityMatches(expected, { ...expected, startTimeTicks: "101" }),
		false,
	);
});

test("zombie and dead Linux identities are inactive but remain identifiable", () => {
	for (const state of ["Z", "X", "x"]) {
		assert.equal(
			processIdentityIsActive({
				pid: 42,
				parentPid: 1,
				processGroupId: 42,
				startTimeTicks: "100",
				state,
			}),
			false,
		);
	}
	assert.equal(
		processIdentityIsActive({
			pid: 42,
			parentPid: 1,
			processGroupId: 42,
			startTimeTicks: "100",
			state: "S",
		}),
		true,
	);
});

test("the current process has a stable readable identity", () => {
	const first = readProcessIdentity(process.pid);
	const second = readProcessIdentity(process.pid);
	assert.ok(first);
	assert.ok(second);
	assert.equal(processIdentityMatches(first, second), true);
});

test("cleanup never signals a PID whose start token changed", async () => {
	const expected = Object.freeze({
		pid: 777,
		parentPid: 1,
		processGroupId: 777,
		startTimeTicks: "10",
		state: "S",
	});
	const reused = Object.freeze({ ...expected, startTimeTicks: "11" });
	const signals = [];
	const receipt = await terminateProcessTree(
		expected,
		{
			cleanupGraceMs: 10,
			cleanupVerifyMs: 20,
			pollIntervalMs: 1,
			ownershipMarker: null,
		},
		new Map([["777:10", expected]]),
		{
			listIdentities: () => [reused],
			readIdentity: () => reused,
			readEnvironment: () => null,
			sendSignal: (identity, signal) => signals.push({ identity, signal }),
			now: (() => {
				let value = 0;
				return () => (value += 5);
			})(),
			wait: async () => {},
		},
	);

	assert.deepEqual(signals, []);
	assert.equal(receipt.status, "verified");
	assert.deepEqual(receipt.remainingPids, []);
});

test("cleanup verifies the root identity even when process enumeration is unavailable", async () => {
	const root = Object.freeze({
		pid: 888,
		parentPid: null,
		processGroupId: 888,
		startTimeTicks: null,
		state: "?",
	});
	let active = true;
	const signals = [];
	const receipt = await terminateProcessTree(
		root,
		{
			cleanupGraceMs: 10,
			cleanupVerifyMs: 20,
			pollIntervalMs: 1,
			ownershipMarker: null,
		},
		new Map(),
		{
			listIdentities: () => [],
			readIdentity: () => (active ? root : null),
			readEnvironment: () => null,
			sendSignal(identity, signal) {
				signals.push({ pid: identity.pid, signal });
				active = false;
				return true;
			},
			now: (() => {
				let value = 0;
				return () => (value += 5);
			})(),
			wait: async () => {},
		},
	);

	assert.deepEqual(signals, [{ pid: 888, signal: "SIGTERM" }]);
	assert.equal(receipt.status, "verified");
	assert.deepEqual(receipt.observedPids, [888]);
});

test("cleanup policy rejects unknown fields and accessors without invoking them", async () => {
	await assert.rejects(
		() => terminateProcessTree(
			{ pid: 1, parentPid: 0, processGroupId: 1, startTimeTicks: "1", state: "S" },
			{
				cleanupGraceMs: 10,
				cleanupVerifyMs: 20,
				pollIntervalMs: 1,
				ownershipMarker: null,
				cleanupVerifyMss: 20,
			},
		),
		/unknown process cleanup policy/u,
	);

	let invoked = false;
	const policy = {
		cleanupVerifyMs: 20,
		pollIntervalMs: 1,
		ownershipMarker: null,
	};
	Object.defineProperty(policy, "cleanupGraceMs", {
		enumerable: true,
		get() {
			invoked = true;
			return 10;
		},
	});
	await assert.rejects(
		() => terminateProcessTree(
			{ pid: 1, parentPid: 0, processGroupId: 1, startTimeTicks: "1", state: "S" },
			policy,
		),
		/data properties/u,
	);
	assert.equal(invoked, false);
});
