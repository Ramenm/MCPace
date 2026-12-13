import crypto from "node:crypto";
import { createStateCanonicalPolicy, repairIntentDigest } from "./canonical-state.mjs";
import { decodeWithPolicy, encodeWithPolicy } from "./envelope.mjs";
import { StateModelError, deepFreeze, fail } from "./errors.mjs";
import {
	DEFAULT_MAX_INPUT_BYTES,
	EPOCH_BYTES,
	EPOCH_PREFIX,
	bytesDigest,
	decodeUtf8,
	inputBuffer,
	isValidEpoch,
	plainRecord,
	positiveInteger,
	recordValues,
	revisionEquals,
	validateDigest,
	validateExpectedRevision,
	validateFailpoint,
	validateRepairReason,
	validateSchema,
	validateVersion,
} from "./validation.mjs";

const DEFAULT_MAX_EPOCH_COLLISION_ATTEMPTS = 8;
const MAX_CONFIGURED_EPOCH_COLLISION_ATTEMPTS = 64;

function invokeAudit(auditSink, event) {
	const result = auditSink(deepFreeze(event));
	if (result && typeof result.then === "function") {
		Promise.resolve(result).catch(() => {});
		fail("ASYNC_AUDIT_UNSUPPORTED", "state audit sink must acknowledge synchronously");
	}
}

function observedEpochFromBytes(bytes) {
	try {
		const parsed = JSON.parse(decodeUtf8(bytes));
		if (!plainRecord(parsed)) return null;
		const descriptor = Object.getOwnPropertyDescriptor(parsed, "epoch");
		if (!descriptor || !("value" in descriptor)) return null;
		return isValidEpoch(descriptor.value) ? descriptor.value : null;
	} catch {
		return null;
	}
}

function nextRevision(current, generateEpoch) {
	if (current === null) {
		return deepFreeze({ epoch: generateEpoch(), generation: 1 });
	}
	if (current.generation === Number.MAX_SAFE_INTEGER) {
		fail("GENERATION_EXHAUSTED", "state generation cannot be incremented safely");
	}
	return deepFreeze({
		epoch: current.epoch,
		generation: current.generation + 1,
	});
}

export function createVersionedStateStore(options = {}) {
	const fields = recordValues(options, {
		code: "INVALID_STORE_OPTION",
		label: "state store options",
		allowed: [
			"auditSink",
			"canonicalLimits",
			"initialBytes",
			"maxInputBytes",
			"maxEpochCollisionAttempts",
			"randomBytes",
			"schema",
			"version",
		],
		required: ["schema"],
	});
	const schema = validateSchema(fields.schema);
	const version = validateVersion(Object.hasOwn(fields, "version") ? fields.version : 1);
	const maxInputBytes = positiveInteger(
		"maxInputBytes",
		Object.hasOwn(fields, "maxInputBytes") ? fields.maxInputBytes : DEFAULT_MAX_INPUT_BYTES,
		"INVALID_STORE_OPTION",
	);
	const maxEpochCollisionAttempts = positiveInteger(
		"maxEpochCollisionAttempts",
		Object.hasOwn(fields, "maxEpochCollisionAttempts")
			? fields.maxEpochCollisionAttempts
			: DEFAULT_MAX_EPOCH_COLLISION_ATTEMPTS,
		"INVALID_STORE_OPTION",
	);
	if (maxEpochCollisionAttempts > MAX_CONFIGURED_EPOCH_COLLISION_ATTEMPTS) {
		fail(
			"INVALID_STORE_OPTION",
			`maxEpochCollisionAttempts cannot exceed ${MAX_CONFIGURED_EPOCH_COLLISION_ATTEMPTS}`,
			{ field: "maxEpochCollisionAttempts" },
		);
	}
	const canonicalPolicy = createStateCanonicalPolicy(fields.canonicalLimits);
	const auditSink = Object.hasOwn(fields, "auditSink") ? fields.auditSink : (() => {});
	if (typeof auditSink !== "function") {
		fail("INVALID_STORE_OPTION", "auditSink must be a function");
	}
	const randomBytes = Object.hasOwn(fields, "randomBytes") ? fields.randomBytes : crypto.randomBytes;
	if (typeof randomBytes !== "function") {
		fail("INVALID_STORE_OPTION", "randomBytes must be a function");
	}
	let bytes = !Object.hasOwn(fields, "initialBytes") || fields.initialBytes === null
		? null
		: inputBuffer(fields.initialBytes, maxInputBytes);
	const quarantine = new Map();
	const epochHistory = new Set();
	let transitionActive = false;
	const decodePolicy = Object.freeze({
		expectedSchema: schema,
		supportedVersions: Object.freeze([version]),
		maxInputBytes,
		canonicalPolicy,
	});

	function reserveObservedEpoch(rawBytes) {
		if (rawBytes === null) return;
		const observedEpoch = observedEpochFromBytes(rawBytes);
		if (observedEpoch !== null) epochHistory.add(observedEpoch);
	}

	reserveObservedEpoch(bytes);

	function generateEpoch() {
		for (let attempt = 1; attempt <= maxEpochCollisionAttempts; attempt += 1) {
			let candidate;
			try {
				candidate = randomBytes(EPOCH_BYTES);
			} catch {
				fail("EPOCH_SOURCE_FAILED", "state epoch source failed");
			}
			if (!(Buffer.isBuffer(candidate) || candidate instanceof Uint8Array)) {
				fail("INVALID_EPOCH_SOURCE", "state epoch source must return bytes");
			}
			const copied = Buffer.from(candidate);
			if (copied.byteLength !== EPOCH_BYTES) {
				fail("INVALID_EPOCH_SOURCE", "state epoch source must return exactly 32 bytes", {
					byteLength: copied.byteLength,
				});
			}
			const epoch = `${EPOCH_PREFIX}${copied.toString("hex")}`;
			if (!epochHistory.has(epoch)) {
				epochHistory.add(epoch);
				return epoch;
			}
		}
		fail("EPOCH_COLLISION", "state epoch source repeated an existing epoch too many times");
	}

	function runTransition(operation) {
		if (transitionActive) {
			fail("REENTRANT_STATE_TRANSITION", "durable state transitions cannot re-enter themselves");
		}
		transitionActive = true;
		try {
			return operation();
		} finally {
			transitionActive = false;
		}
	}

	function decodeCurrent() {
		if (bytes === null) return null;
		try {
			const decoded = decodeWithPolicy(bytes, decodePolicy);
			epochHistory.add(decoded.revision.epoch);
			return decoded;
		} catch (error) {
			if (!(error instanceof StateModelError)) throw error;
			throw new StateModelError(
				"STATE_CORRUPT",
				"durable state is corrupt and requires explicit repair",
				{
					causeCode: error.code,
					byteLength: bytes.byteLength,
					bytesSha256: bytesDigest(bytes),
				},
			);
		}
	}

	function read() {
		const decoded = decodeCurrent();
		if (decoded === null) return Object.freeze({ status: "missing" });
		return deepFreeze({ status: "committed", ...decoded });
	}

	function commitInternal(input) {
		const values = recordValues(input, {
			code: "INVALID_COMMIT",
			label: "state commit",
			allowed: ["expectedRevision", "failpoint", "payload"],
			required: ["expectedRevision", "payload"],
		});
		const expectedRevision = validateExpectedRevision(values.expectedRevision);
		const failpoint = validateFailpoint(values.failpoint, [
			"before-replace",
			"after-replace-before-audit",
		]);
		const current = decodeCurrent();
		const actualRevision = current?.revision ?? null;
		if (!revisionEquals(expectedRevision, actualRevision)) {
			fail("REVISION_CONFLICT", "state revision changed before commit", {
				expectedRevision,
				actualRevision,
			});
		}
		const committedRevision = nextRevision(actualRevision, generateEpoch);
		const stagedBytes = encodeWithPolicy({
			schema,
			version,
			revision: committedRevision,
			payload: values.payload,
		}, canonicalPolicy);
		const staged = decodeWithPolicy(stagedBytes, decodePolicy);
		if (failpoint === "before-replace") {
			fail("SIMULATED_BEFORE_REPLACE", "simulated failure before atomic replacement");
		}
		bytes = Buffer.from(stagedBytes);
		const outcome = deepFreeze({
			status: "committed",
			revision: committedRevision,
			stateSha256: staged.stateSha256,
		});
		if (failpoint === "after-replace-before-audit") {
			fail("COMMITTED_BEFORE_AUDIT", "state was committed before the simulated audit failure", {
				committedRevision,
				stateSha256: staged.stateSha256,
				retrySafe: false,
			});
		}
		try {
			invokeAudit(auditSink, {
				type: "state-committed",
				schema,
				version,
				revision: committedRevision,
				stateSha256: staged.stateSha256,
			});
		} catch (error) {
			fail("COMMITTED_AUDIT_FAILED", "state was committed but its audit sink failed", {
				committedRevision,
				stateSha256: staged.stateSha256,
				retrySafe: false,
				causeCode: error instanceof StateModelError ? error.code : "AUDIT_SINK_FAILED",
			});
		}
		return outcome;
	}

	function commit(input) {
		return runTransition(() => commitInternal(input));
	}

	function repairInternal(input) {
		const values = recordValues(input, {
			code: "INVALID_REPAIR",
			label: "state repair",
			allowed: [
				"expectedCorruptBytesSha256",
				"failpoint",
				"reason",
				"replacementPayload",
			],
			required: ["expectedCorruptBytesSha256", "reason", "replacementPayload"],
		});
		const reason = validateRepairReason(values.reason);
		const expectedCorruptBytesSha256 = validateDigest(
			values.expectedCorruptBytesSha256,
			"INVALID_REPAIR",
			"expectedCorruptBytesSha256",
		);
		const failpoint = validateFailpoint(values.failpoint, [
			"before-quarantine",
			"before-replace",
			"after-quarantine-before-replace",
			"after-replace-before-audit",
		]);
		if (bytes === null) {
			fail("REPAIR_NOT_ALLOWED", "missing state does not require corruption repair");
		}
		let causeCode;
		try {
			decodeWithPolicy(bytes, decodePolicy);
			fail("REPAIR_NOT_ALLOWED", "valid state cannot be repaired as corrupt");
		} catch (error) {
			if (!(error instanceof StateModelError)) throw error;
			if (error.code === "REPAIR_NOT_ALLOWED") throw error;
			causeCode = error.code;
		}
		const corruptBytes = Buffer.from(bytes);
		const actualCorruptBytesSha256 = bytesDigest(corruptBytes);
		if (expectedCorruptBytesSha256 !== actualCorruptBytesSha256) {
			fail("CORRUPT_STATE_CHANGED", "corrupt state bytes changed before repair", {
				expectedCorruptBytesSha256,
				actualCorruptBytesSha256,
			});
		}
		const canonicalReplacementPayload = canonicalPolicy.canonicalize(values.replacementPayload);
		const replacementPayload = JSON.parse(canonicalReplacementPayload);
		const repairIntentSha256 = repairIntentDigest(
			canonicalPolicy,
			schema,
			version,
			reason,
			replacementPayload,
		);
		const prospectiveRecord = deepFreeze({
			schema,
			version,
			reason,
			causeCode,
			byteLength: corruptBytes.byteLength,
			bytesSha256: actualCorruptBytesSha256,
			repairIntentSha256,
		});
		const existing = quarantine.get(actualCorruptBytesSha256);
		if (existing) {
			if (existing.metadata.reason !== reason) {
				fail(
					"QUARANTINE_METADATA_CONFLICT",
					"quarantined corruption cannot be retried with a different audit reason",
				);
			}
			if (
				existing.metadata.causeCode !== causeCode ||
				existing.metadata.repairIntentSha256 !== repairIntentSha256 ||
				!existing.bytes.equals(corruptBytes)
			) {
				fail("QUARANTINE_CONFLICT", "quarantine digest already refers to different repair evidence");
			}
		}
		const committedRevision = deepFreeze({
			epoch: generateEpoch(),
			generation: 1,
		});
		const replacementBytes = encodeWithPolicy({
			schema,
			version,
			revision: committedRevision,
			payload: replacementPayload,
		}, canonicalPolicy);
		const replacement = decodeWithPolicy(replacementBytes, decodePolicy);
		if (failpoint === "before-quarantine") {
			fail("SIMULATED_BEFORE_QUARANTINE", "simulated failure before corruption quarantine");
		}
		if (!existing) {
			quarantine.set(actualCorruptBytesSha256, {
				metadata: prospectiveRecord,
				bytes: Buffer.from(corruptBytes),
			});
		}
		if (failpoint === "before-replace") {
			fail("SIMULATED_BEFORE_REPLACE", "simulated failure before repair replacement");
		}
		if (failpoint === "after-quarantine-before-replace") {
			fail("QUARANTINED_BEFORE_REPLACE", "corrupt bytes were quarantined before replacement", {
				quarantinedBytesSha256: actualCorruptBytesSha256,
				retrySafe: true,
			});
		}
		bytes = Buffer.from(replacementBytes);
		const outcome = deepFreeze({
			status: "repaired",
			revision: committedRevision,
			stateSha256: replacement.stateSha256,
			quarantinedBytesSha256: actualCorruptBytesSha256,
			repairIntentSha256,
		});
		if (failpoint === "after-replace-before-audit") {
			fail("REPAIR_COMMITTED_BEFORE_AUDIT", "state repair committed before simulated audit failure", {
				committedRevision,
				quarantinedBytesSha256: actualCorruptBytesSha256,
				retrySafe: false,
			});
		}
		try {
			invokeAudit(auditSink, {
				type: "state-repaired",
				schema,
				version,
				revision: committedRevision,
				reason,
				quarantinedBytesSha256: actualCorruptBytesSha256,
				repairIntentSha256,
				stateSha256: replacement.stateSha256,
			});
		} catch (error) {
			fail("REPAIR_COMMITTED_AUDIT_FAILED", "state repair committed but its audit sink failed", {
				committedRevision,
				quarantinedBytesSha256: actualCorruptBytesSha256,
				retrySafe: false,
				causeCode: error instanceof StateModelError ? error.code : "AUDIT_SINK_FAILED",
			});
		}
		return outcome;
	}

	function repair(input) {
		return runTransition(() => repairInternal(input));
	}

	function readQuarantinedBytes(bytesSha256) {
		const digest = validateDigest(bytesSha256, "INVALID_QUARANTINE_DIGEST", "bytesSha256");
		const record = quarantine.get(digest);
		return record ? Buffer.from(record.bytes) : null;
	}

	return Object.freeze({
		read,
		commit,
		repair,
		snapshotBytes: () => (bytes === null ? null : Buffer.from(bytes)),
		quarantineRecords: () => Object.freeze(
			[...quarantine.values()].map((record) => record.metadata),
		),
		readQuarantinedBytes,
	});
}
