import assert from "node:assert/strict";
import test from "node:test";
import {
	ApprovalModelError,
	approvalActionDigest,
	canonicalizeApprovalValue,
	createApprovalReceiptStore,
	receiptTokenDigest,
} from "../../scripts/lib/approval-receipt-model.mjs";

function expectCode(action, code) {
	assert.throws(action, (error) => {
		assert.ok(error instanceof ApprovalModelError);
		assert.equal(error.code, code);
		return true;
	});
}

function deterministicBytes(...hexValues) {
	let index = 0;
	return (size) => {
		assert.equal(size, 32);
		const value = hexValues[Math.min(index, hexValues.length - 1)];
		index += 1;
		return Buffer.from(value.repeat(64).slice(0, 64), "hex");
	};
}

const BASE_ACTION = Object.freeze({
	principalId: "principal:alice",
	serverId: "server:filesystem",
	toolName: "write_file",
	argumentsValue: { path: "/workspace/result.txt", content: "hello" },
	riskClass: "filesystem-mutation",
	policyVersion: "policy:v3",
});

test("canonical action digest is key-order invariant and binds every semantic dimension", () => {
	const left = {
		z: [1, true, null],
		a: { second: "two", first: "one" },
	};
	const right = {
		a: { first: "one", second: "two" },
		z: [1, true, null],
	};
	assert.equal(canonicalizeApprovalValue(left), canonicalizeApprovalValue(right));
	assert.equal(
		approvalActionDigest({ ...BASE_ACTION, argumentsValue: left }),
		approvalActionDigest({ ...BASE_ACTION, argumentsValue: right }),
	);

	const baseline = approvalActionDigest(BASE_ACTION);
	for (const changed of [
		{ serverId: "server:other" },
		{ toolName: "delete_file" },
		{ argumentsValue: { path: "/workspace/result.txt", content: "HELLO" } },
		{ argumentsValue: { content: "hello", path: ["/workspace/result.txt"] } },
		{ riskClass: "system-control" },
		{ policyVersion: "policy:v4" },
	]) {
		assert.notEqual(approvalActionDigest({ ...BASE_ACTION, ...changed }), baseline);
	}
	assert.notEqual(
		approvalActionDigest({ ...BASE_ACTION, argumentsValue: ["a", "b"] }),
		approvalActionDigest({ ...BASE_ACTION, argumentsValue: ["b", "a"] }),
	);
});

test("canonical object keys use locale-independent UTF-16 ordering", () => {
	const value = { Z: 1, a: 1, "ä": 1, "😀": 1, "\u0080": 1, A: 1, aa: 1 };
	assert.equal(
		canonicalizeApprovalValue(value),
		'{"A":1,"Z":1,"a":1,"aa":1,"\u0080":1,"ä":1,"😀":1}',
	);
});

test("canonicalization rejects ambiguous, executable, cyclic, sparse, and excessive values", () => {
	for (const value of [undefined, 1n, Symbol("x"), () => {}, Number.NaN, Number.POSITIVE_INFINITY]) {
		expectCode(() => canonicalizeApprovalValue(value), "UNSUPPORTED_ARGUMENT_VALUE");
	}
	const cycle = {};
	cycle.self = cycle;
	expectCode(() => canonicalizeApprovalValue(cycle), "CYCLIC_ARGUMENT_VALUE");

	const sparse = [];
	sparse[2] = "x";
	expectCode(() => canonicalizeApprovalValue(sparse), "SPARSE_ARGUMENT_ARRAY");

	const accessor = {};
	Object.defineProperty(accessor, "secret", { enumerable: true, get: () => "value" });
	expectCode(() => canonicalizeApprovalValue(accessor), "ACCESSOR_ARGUMENT_PROPERTY");

	expectCode(
		() => canonicalizeApprovalValue({ nested: { value: true } }, { maxDepth: 1 }),
		"ARGUMENT_DEPTH_LIMIT",
	);
	expectCode(
		() => canonicalizeApprovalValue([1, 2, 3], { maxNodes: 3 }),
		"ARGUMENT_NODE_LIMIT",
	);
	expectCode(
		() => canonicalizeApprovalValue("secret-value", { maxStringBytes: 4 }),
		"ARGUMENT_STRING_LIMIT",
	);
});

test("deterministic generated object permutations preserve the canonical digest", () => {
	const entries = [
		["alpha", 1],
		["beta", { z: false, a: true }],
		["gamma", ["x", "y"]],
		["delta", null],
	];
	const expected = approvalActionDigest({ ...BASE_ACTION, argumentsValue: Object.fromEntries(entries) });
	let state = 0x1a2b3c4d;
	for (let iteration = 0; iteration < 512; iteration += 1) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		const ordered = [...entries];
		for (let index = ordered.length - 1; index > 0; index -= 1) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			const swap = state % (index + 1);
			[ordered[index], ordered[swap]] = [ordered[swap], ordered[index]];
		}
		assert.equal(
			approvalActionDigest({ ...BASE_ACTION, argumentsValue: Object.fromEntries(ordered) }),
			expected,
		);
	}
});

test("a matching receipt is consumed exactly once before dispatch", () => {
	let now = 1_000;
	const events = [];
	const store = createApprovalReceiptStore({
		clock: () => now,
		randomBytes: deterministicBytes("11"),
		receiptTtlMs: 500,
		auditSink: (event) => events.push(event),
	});
	const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	assert.equal(issued.expiresAtMs, 1_500);
	assert.equal(issued.actionDigest, approvalActionDigest(BASE_ACTION));
	assert.equal(receiptTokenDigest(issued.receiptToken).startsWith("sha256:"), true);

	const consumed = store.consume({ ...BASE_ACTION, receiptToken: issued.receiptToken, auditContext: "audit:1" });
	assert.equal(consumed.principalId, BASE_ACTION.principalId);
	assert.equal(consumed.toolName, BASE_ACTION.toolName);
	assert.equal(consumed.argumentDigest, issued.actionDigest);
	assert.equal(consumed.auditContext, "audit:1");
	assert.equal(Object.isFrozen(consumed), true);
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: issued.receiptToken, auditContext: "audit:2" }),
		"RECEIPT_ALREADY_CONSUMED",
	);
	assert.deepEqual(events.map((event) => event.type), ["approval-issued", "approval-consumed", "approval-denied"]);
});

test("principal, server, tool, arguments, risk, and policy mismatches are denied independently", () => {
	const mismatches = [
		["PRINCIPAL_MISMATCH", { principalId: "principal:bob" }],
		["SERVER_MISMATCH", { serverId: "server:other" }],
		["TOOL_MISMATCH", { toolName: "delete_file" }],
		["ARGUMENTS_MISMATCH", { argumentsValue: { ...BASE_ACTION.argumentsValue, content: "changed" } }],
		["RISK_CLASS_MISMATCH", { riskClass: "system-control" }],
		["POLICY_VERSION_MISMATCH", { policyVersion: "policy:v4" }],
	];
	for (let index = 0; index < mismatches.length; index += 1) {
		const [code, changed] = mismatches[index];
		const store = createApprovalReceiptStore({
			clock: () => 10_000,
			randomBytes: deterministicBytes((index + 1).toString(16).padStart(2, "0")),
		});
		const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
		expectCode(
			() => store.consume({ ...BASE_ACTION, ...changed, receiptToken: issued.receiptToken, auditContext: "audit:mismatch" }),
			code,
		);
		assert.equal(
			store.consume({ ...BASE_ACTION, receiptToken: issued.receiptToken, auditContext: "audit:correct" }).toolName,
			BASE_ACTION.toolName,
		);
	}
});

test("expiry boundary and revocation deny consumption", () => {
	let now = 5_000;
	const store = createApprovalReceiptStore({
		clock: () => now,
		randomBytes: deterministicBytes("21", "22", "23"),
		receiptTtlMs: 100,
	});
	const beforeBoundary = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	now = 5_099;
	assert.equal(
		store.consume({ ...BASE_ACTION, receiptToken: beforeBoundary.receiptToken, auditContext: "audit:before" }).toolName,
		BASE_ACTION.toolName,
	);

	now = 6_000;
	const atBoundary = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	now = 6_100;
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: atBoundary.receiptToken, auditContext: "audit:expired" }),
		"RECEIPT_EXPIRED",
	);

	now = 7_000;
	const revoked = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	store.revoke(revoked.receiptToken, "operator-cancelled");
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: revoked.receiptToken, auditContext: "audit:revoked" }),
		"RECEIPT_REVOKED",
	);
});

test("authority bindings reject surrounding whitespace, controls, and non-canonical receipt tokens", () => {
	const store = createApprovalReceiptStore({
		clock: () => 10,
		randomBytes: deterministicBytes("5f"),
	});
	expectCode(
		() => store.issue({ ...BASE_ACTION, principalId: " principal:alice", operatorId: "operator:local" }),
		"INVALID_ACTION_BINDING",
	);
	for (const changed of [
		{ serverId: "server:filesystem " },
		{ toolName: "write\nfile" },
		{ riskClass: "filesystem\tmutation" },
		{ policyVersion: "policy:v3\u0000" },
	]) {
		expectCode(() => approvalActionDigest({ ...BASE_ACTION, ...changed }), "INVALID_ACTION_BINDING");
	}
	for (const token of [
		"A".repeat(42),
		"A".repeat(44),
		`${"A".repeat(42)}!`,
		`${"A".repeat(42)}B`,
	]) {
		expectCode(() => receiptTokenDigest(token), "INVALID_RECEIPT_TOKEN");
	}
});

test("revocation reason is a bounded audit-safe code rather than free-form text", () => {
	const events = [];
	const store = createApprovalReceiptStore({
		clock: () => 10,
		randomBytes: deterministicBytes("61", "62", "63", "64", "65", "66", "67"),
		auditSink: (event) => events.push(event),
	});
	for (const reason of [
		"operator cancelled",
		" operator-cancelled",
		"operator-cancelled ",
		"operator_cancelled",
		"x".repeat(65),
		"secret:super-secret-token",
	]) {
		const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
		expectCode(() => store.revoke(issued.receiptToken, reason), "INVALID_REVOCATION_REASON");
	}
	const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	store.revoke(issued.receiptToken, "operator-cancelled");
	assert.equal(events.at(-1).reason, "operator-cancelled");
});

test("receipt id collisions retry and eventually fail closed", () => {
	const repeated = deterministicBytes("31", "31", "32");
	const store = createApprovalReceiptStore({ clock: () => 1, randomBytes: repeated, maxCollisionAttempts: 3 });
	const first = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	const second = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	assert.notEqual(first.receiptToken, second.receiptToken);

	const failing = createApprovalReceiptStore({
		clock: () => 1,
		randomBytes: deterministicBytes("41"),
		maxCollisionAttempts: 2,
	});
	failing.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	expectCode(
		() => failing.issue({ ...BASE_ACTION, operatorId: "operator:local" }),
		"RECEIPT_ID_COLLISION",
	);
});

test("audit output never contains raw receipt tokens or sensitive arguments", () => {
	const events = [];
	const store = createApprovalReceiptStore({
		clock: () => 100,
		randomBytes: deterministicBytes("51"),
		auditSink: (event) => events.push(event),
	});
	const argumentsValue = { apiToken: "super-secret-token", nested: { password: "do-not-log" } };
	const action = { ...BASE_ACTION, argumentsValue };
	const issued = store.issue({ ...action, operatorId: "operator:local" });
	store.consume({ ...action, receiptToken: issued.receiptToken, auditContext: "audit:redacted" });
	const serialized = JSON.stringify(events);
	assert.equal(serialized.includes(issued.receiptToken), false);
	assert.doesNotMatch(serialized, /super-secret-token|do-not-log/);
	assert.match(serialized, /receiptFingerprint|argumentDigest/);
});

test("receipt TTL is server policy and caller TTL input is rejected", () => {
	const store = createApprovalReceiptStore({
		clock: () => 1_000,
		randomBytes: deterministicBytes("71", "72"),
		receiptTtlMs: 250,
	});
	const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	assert.equal(issued.expiresAtMs, 1_250);
	expectCode(
		() => store.issue({ ...BASE_ACTION, operatorId: "operator:local", ttlMs: 1 }),
		"CALLER_TTL_FORBIDDEN",
	);
});

test("clock rollback fails closed instead of extending receipt validity", () => {
	let now = 10_000;
	const store = createApprovalReceiptStore({
		clock: () => now,
		randomBytes: deterministicBytes("73"),
		receiptTtlMs: 100,
	});
	const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	now = 9_999;
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: issued.receiptToken, auditContext: "audit:rollback" }),
		"CLOCK_ROLLBACK",
	);
});

test("audit failure prevents issuance and burns an already consumed receipt", () => {
	let rejectedType = "approval-issued";
	const bytes = Buffer.from("74".repeat(32), "hex");
	const token = bytes.toString("base64url");
	const store = createApprovalReceiptStore({
		clock: () => 10,
		randomBytes: deterministicBytes("74", "75"),
		receiptTtlMs: 100,
		auditSink: (event) => {
			if (event.type === rejectedType) throw new Error("audit unavailable");
		},
	});
	expectCode(
		() => store.issue({ ...BASE_ACTION, operatorId: "operator:local" }),
		"AUDIT_UNAVAILABLE",
	);
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: token, auditContext: "audit:missing" }),
		"RECEIPT_NOT_FOUND",
	);

	rejectedType = null;
	const issued = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	rejectedType = "approval-consumed";
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: issued.receiptToken, auditContext: "audit:consume" }),
		"AUDIT_UNAVAILABLE",
	);
	rejectedType = null;
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: issued.receiptToken, auditContext: "audit:replay" }),
		"RECEIPT_ALREADY_CONSUMED",
	);
});

test("receipt store capacity is bounded and fails closed", () => {
	const store = createApprovalReceiptStore({
		clock: () => 10,
		randomBytes: deterministicBytes("76", "77", "78"),
		receiptTtlMs: 100,
		maxRecords: 2,
	});
	store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	expectCode(
		() => store.issue({ ...BASE_ACTION, operatorId: "operator:local" }),
		"RECEIPT_STORE_CAPACITY",
	);
});

test("capacity pressure reclaims only terminal receipts and never active authority", () => {
	let now = 100;
	const store = createApprovalReceiptStore({
		clock: () => now,
		randomBytes: deterministicBytes("79", "7a", "7b"),
		receiptTtlMs: 10,
		maxRecords: 1,
	});
	const active = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	expectCode(
		() => store.issue({ ...BASE_ACTION, operatorId: "operator:local" }),
		"RECEIPT_STORE_CAPACITY",
	);
	now = 110;
	const replacement = store.issue({ ...BASE_ACTION, operatorId: "operator:local" });
	assert.notEqual(replacement.receiptToken, active.receiptToken);
	expectCode(
		() => store.consume({ ...BASE_ACTION, receiptToken: active.receiptToken, auditContext: "audit:old" }),
		"RECEIPT_NOT_FOUND",
	);
	store.consume({ ...BASE_ACTION, receiptToken: replacement.receiptToken, auditContext: "audit:new" });
	now = 111;
	assert.doesNotThrow(() => store.issue({ ...BASE_ACTION, operatorId: "operator:local" }));
});
