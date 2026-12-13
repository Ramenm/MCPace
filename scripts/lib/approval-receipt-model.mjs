import crypto from "node:crypto";
import { canonicalizeJson } from "./canonical-json.mjs";

const ACTION_DOMAIN = "mcpace.approval-action.v1";
const RECEIPT_DOMAIN = "mcpace.approval-receipt-id.v1";
const DEFAULT_RECEIPT_TTL_MS = 15 * 60 * 1_000;
const DEFAULT_MAX_RECORDS = 10_000;

export class ApprovalModelError extends Error {
	constructor(code, message, details = undefined) {
		super(message);
		this.name = "ApprovalModelError";
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

function fail(code, message, details) {
	throw new ApprovalModelError(code, message, details);
}

function positiveInteger(name, value) {
	if (!Number.isSafeInteger(value) || value <= 0) {
		fail("INVALID_MODEL_LIMIT", `${name} must be a positive safe integer`);
	}
	return value;
}

const APPROVAL_CANONICAL_CODES = Object.freeze({
	INVALID_LIMIT: "INVALID_MODEL_LIMIT",
	STRING_LIMIT: "ARGUMENT_STRING_LIMIT",
	NODE_LIMIT: "ARGUMENT_NODE_LIMIT",
	DEPTH_LIMIT: "ARGUMENT_DEPTH_LIMIT",
	OUTPUT_LIMIT: "ARGUMENT_OUTPUT_LIMIT",
	UNSUPPORTED_VALUE: "UNSUPPORTED_ARGUMENT_VALUE",
	CYCLIC_VALUE: "CYCLIC_ARGUMENT_VALUE",
	SPARSE_ARRAY: "SPARSE_ARGUMENT_ARRAY",
	ACCESSOR_PROPERTY: "ACCESSOR_ARGUMENT_PROPERTY",
});

function approvalCanonicalError({ code, message, details }) {
	return new ApprovalModelError(
		APPROVAL_CANONICAL_CODES[code] ?? "UNSUPPORTED_ARGUMENT_VALUE",
		message,
		details,
	);
}

export function canonicalizeApprovalValue(value, limitOverrides = {}) {
	return canonicalizeJson(value, {
		limits: limitOverrides,
		errorFactory: approvalCanonicalError,
	});
}

function nonEmptyString(name, value, maxBytes = 4_096) {
	if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
		fail("INVALID_ACTION_BINDING", `${name} must be a canonical non-empty string`, { field: name });
	}
	if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
		fail("INVALID_ACTION_BINDING", `${name} cannot contain control characters`, { field: name });
	}
	if (Buffer.byteLength(value, "utf8") > maxBytes) {
		fail("INVALID_ACTION_BINDING", `${name} exceeds its byte limit`, { field: name });
	}
	return value;
}

function actionProjection(action) {
	if (!action || typeof action !== "object" || Array.isArray(action)) {
		fail("INVALID_ACTION_BINDING", "approval action must be an object");
	}
	if (!("argumentsValue" in action)) {
		fail("INVALID_ACTION_BINDING", "approval action requires argumentsValue", { field: "argumentsValue" });
	}
	return {
		serverId: nonEmptyString("serverId", action.serverId),
		toolName: nonEmptyString("toolName", action.toolName),
		argumentsValue: action.argumentsValue,
		riskClass: nonEmptyString("riskClass", action.riskClass),
		policyVersion: nonEmptyString("policyVersion", action.policyVersion),
	};
}

function sha256Domain(domain, value) {
	return crypto.createHash("sha256").update(domain).update("\0").update(value).digest("hex");
}

export function approvalActionDigest(action, limitOverrides = {}) {
	const projection = actionProjection(action);
	const canonicalArguments = canonicalizeApprovalValue(projection.argumentsValue, limitOverrides);
	const canonicalEnvelope = canonicalizeApprovalValue({
		serverId: projection.serverId,
		toolName: projection.toolName,
		arguments: JSON.parse(canonicalArguments),
		riskClass: projection.riskClass,
		policyVersion: projection.policyVersion,
	}, limitOverrides);
	return `sha256:${sha256Domain(ACTION_DOMAIN, canonicalEnvelope)}`;
}

function validReceiptToken(token) {
	if (typeof token !== "string" || token.length !== 43 || !/^[A-Za-z0-9_-]+$/u.test(token)) {
		fail("INVALID_RECEIPT_TOKEN", "receipt token must be canonical base64url for exactly 32 bytes");
	}
	const bytes = Buffer.from(token, "base64url");
	if (bytes.byteLength !== 32 || bytes.toString("base64url") !== token) {
		fail("INVALID_RECEIPT_TOKEN", "receipt token must be canonical base64url for exactly 32 bytes");
	}
	return token;
}

export function receiptTokenDigest(token) {
	return `sha256:${sha256Domain(RECEIPT_DOMAIN, validReceiptToken(token))}`;
}

function fingerprintFromDigest(tokenDigest) {
	return tokenDigest.slice("sha256:".length, "sha256:".length + 16);
}

function boundedTime(clock) {
	const value = clock();
	if (!Number.isSafeInteger(value) || value < 0) {
		fail("INVALID_CLOCK", "approval clock must return a non-negative safe integer");
	}
	return value;
}

function immutable(value) {
	return Object.freeze(value);
}

export function createApprovalReceiptStore(options = {}) {
	const clock = options.clock ?? Date.now;
	const randomBytes = options.randomBytes ?? crypto.randomBytes;
	const auditSink = options.auditSink ?? (() => {});
	const receiptTtlMs = positiveInteger(
		"receiptTtlMs",
		options.receiptTtlMs ?? DEFAULT_RECEIPT_TTL_MS,
	);
	const maxRecords = positiveInteger("maxRecords", options.maxRecords ?? DEFAULT_MAX_RECORDS);
	const maxCollisionAttempts = positiveInteger(
		"maxCollisionAttempts",
		options.maxCollisionAttempts ?? 8,
	);
	if (typeof clock !== "function" || typeof randomBytes !== "function" || typeof auditSink !== "function") {
		fail("INVALID_STORE_OPTION", "clock, randomBytes, and auditSink must be functions");
	}
	const records = new Map();
	let lastObservedTimeMs = null;

	function now() {
		const value = boundedTime(clock);
		if (lastObservedTimeMs !== null && value < lastObservedTimeMs) {
			fail("CLOCK_ROLLBACK", "approval clock moved backwards");
		}
		lastObservedTimeMs = value;
		return value;
	}

	function emitBestEffort(event) {
		try {
			auditSink(immutable({ ...event }));
		} catch {
			// Denials and expiry remain fail-closed even if the audit consumer is unavailable.
		}
	}

	function emitRequired(event) {
		try {
			auditSink(immutable({ ...event }));
		} catch {
			fail("AUDIT_UNAVAILABLE", "approval audit sink rejected a state transition");
		}
	}

	function denied(record, code) {
		emitBestEffort({
			type: "approval-denied",
			code,
			receiptFingerprint: record?.receiptFingerprint ?? null,
			argumentDigest: record?.argumentDigest ?? null,
		});
		fail(code, `approval receipt denied: ${code}`);
	}

	function findRecord(receiptToken) {
		const tokenDigest = receiptTokenDigest(receiptToken);
		return { tokenDigest, record: records.get(tokenDigest) ?? null };
	}

	function expireIfNeeded(record, now) {
		if (record.status === "issued" && now >= record.expiresAtMs) {
			record.status = "expired";
			record.expiredAtMs = now;
			emitBestEffort({
				type: "approval-expired",
				receiptFingerprint: record.receiptFingerprint,
				argumentDigest: record.argumentDigest,
				expiredAtMs: now,
			});
		}
	}

	function reclaimTerminalRecords(currentTime) {
		for (const [tokenDigest, record] of records) {
			expireIfNeeded(record, currentTime);
			if (record.status !== "issued") records.delete(tokenDigest);
		}
	}

	return immutable({
		issue(request) {
			if (!request || typeof request !== "object" || Array.isArray(request)) {
				fail("INVALID_ISSUE_REQUEST", "approval issue request must be an object");
			}
			if (Object.hasOwn(request, "ttlMs")) {
				fail("CALLER_TTL_FORBIDDEN", "receipt TTL is fixed by server policy");
			}
			const principalId = nonEmptyString("principalId", request.principalId);
			const operatorId = nonEmptyString("operatorId", request.operatorId);
			const projection = actionProjection(request);
			const issuedAtMs = now();
			reclaimTerminalRecords(issuedAtMs);
			if (records.size >= maxRecords) {
				fail("RECEIPT_STORE_CAPACITY", "approval receipt store reached its configured capacity");
			}
			if (issuedAtMs > Number.MAX_SAFE_INTEGER - receiptTtlMs) {
				fail("INVALID_RECEIPT_TTL", "receipt expiry overflows the safe integer range");
			}
			const argumentDigest = approvalActionDigest(projection);
			let receiptToken = null;
			let tokenDigest = null;
			for (let attempt = 0; attempt < maxCollisionAttempts; attempt += 1) {
				const bytes = randomBytes(32);
				if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
					fail("INVALID_RANDOM_SOURCE", "randomBytes must return exactly 32 bytes");
				}
				receiptToken = Buffer.from(bytes).toString("base64url");
				tokenDigest = receiptTokenDigest(receiptToken);
				if (!records.has(tokenDigest)) break;
				receiptToken = null;
				tokenDigest = null;
			}
			if (!receiptToken || !tokenDigest) {
				fail("RECEIPT_ID_COLLISION", "could not allocate a unique receipt identifier");
			}
			const receiptFingerprint = fingerprintFromDigest(tokenDigest);
			const record = {
				status: "issued",
				receiptFingerprint,
				principalId,
				operatorId,
				serverId: projection.serverId,
				toolName: projection.toolName,
				argumentDigest,
				riskClass: projection.riskClass,
				policyVersion: projection.policyVersion,
				issuedAtMs,
				expiresAtMs: issuedAtMs + receiptTtlMs,
			};
			records.set(tokenDigest, record);
			try {
				emitRequired({
					type: "approval-issued",
					receiptFingerprint,
					argumentDigest,
					principalId,
					operatorId,
					serverId: projection.serverId,
					toolName: projection.toolName,
					riskClass: projection.riskClass,
					policyVersion: projection.policyVersion,
					issuedAtMs,
					expiresAtMs: record.expiresAtMs,
				});
			} catch (error) {
				records.delete(tokenDigest);
				throw error;
			}
			return immutable({
				receiptToken,
				receiptFingerprint,
				actionDigest: argumentDigest,
				issuedAtMs,
				expiresAtMs: record.expiresAtMs,
			});
		},

		consume(request) {
			if (!request || typeof request !== "object" || Array.isArray(request)) {
				fail("INVALID_CONSUME_REQUEST", "approval consume request must be an object");
			}
			const { record } = findRecord(request.receiptToken);
			if (!record) denied(null, "RECEIPT_NOT_FOUND");
			const currentTime = now();
			expireIfNeeded(record, currentTime);
			if (record.status === "consumed") denied(record, "RECEIPT_ALREADY_CONSUMED");
			if (record.status === "revoked") denied(record, "RECEIPT_REVOKED");
			if (record.status === "expired") denied(record, "RECEIPT_EXPIRED");

			const principalId = nonEmptyString("principalId", request.principalId);
			const projection = actionProjection(request);
			if (principalId !== record.principalId) denied(record, "PRINCIPAL_MISMATCH");
			if (projection.serverId !== record.serverId) denied(record, "SERVER_MISMATCH");
			if (projection.toolName !== record.toolName) denied(record, "TOOL_MISMATCH");
			if (projection.riskClass !== record.riskClass) denied(record, "RISK_CLASS_MISMATCH");
			if (projection.policyVersion !== record.policyVersion) denied(record, "POLICY_VERSION_MISMATCH");
			const argumentDigest = approvalActionDigest(projection);
			if (argumentDigest !== record.argumentDigest) denied(record, "ARGUMENTS_MISMATCH");
			const auditContext = nonEmptyString("auditContext", request.auditContext);

			// Consume before returning authority. No API can transition this record back to issued.
			record.status = "consumed";
			record.consumedAtMs = currentTime;
			emitRequired({
				type: "approval-consumed",
				receiptFingerprint: record.receiptFingerprint,
				argumentDigest: record.argumentDigest,
				principalId: record.principalId,
				serverId: record.serverId,
				toolName: record.toolName,
				riskClass: record.riskClass,
				policyVersion: record.policyVersion,
				consumedAtMs: currentTime,
			});
			return immutable({
				receiptFingerprint: record.receiptFingerprint,
				principalId: record.principalId,
				serverId: record.serverId,
				toolName: record.toolName,
				argumentDigest: record.argumentDigest,
				riskClass: record.riskClass,
				policyVersion: record.policyVersion,
				auditContext,
				consumedAtMs: currentTime,
			});
		},

		revoke(receiptToken, reason) {
			const { record } = findRecord(receiptToken);
			if (!record) denied(null, "RECEIPT_NOT_FOUND");
			const currentTime = now();
			expireIfNeeded(record, currentTime);
			if (record.status === "consumed") denied(record, "RECEIPT_ALREADY_CONSUMED");
			if (record.status === "expired") denied(record, "RECEIPT_EXPIRED");
			if (record.status === "revoked") denied(record, "RECEIPT_REVOKED");
			if (typeof reason !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(reason)) {
				fail("INVALID_REVOCATION_REASON", "revocation reason must be a bounded lowercase audit code");
			}
			const revocationReason = reason;
			record.status = "revoked";
			record.revokedAtMs = currentTime;
			emitRequired({
				type: "approval-revoked",
				receiptFingerprint: record.receiptFingerprint,
				argumentDigest: record.argumentDigest,
				revokedAtMs: currentTime,
				reason: revocationReason,
			});
			return immutable({
				receiptFingerprint: record.receiptFingerprint,
				revokedAtMs: currentTime,
			});
		},
	});
}
