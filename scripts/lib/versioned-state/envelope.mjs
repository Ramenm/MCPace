import { createStateCanonicalPolicy, PROTECTED_FIELDS, stateDigest } from "./canonical-state.mjs";
import { deepFreeze, fail } from "./errors.mjs";
import {
	DEFAULT_MAX_INPUT_BYTES,
	arrayValues,
	decodeUtf8,
	inputBuffer,
	plainRecord,
	positiveInteger,
	recordValues,
	validateDigest,
	validateRevision,
	validateSchema,
	validateVersion,
} from "./validation.mjs";

const ENVELOPE_KEYS = Object.freeze([
	"epoch",
	"generation",
	"payload",
	"schema",
	"stateSha256",
	"version",
]);

function encoderPolicy(options) {
	const fields = recordValues(options, {
		code: "INVALID_STATE_OPTION",
		label: "state envelope options",
		allowed: ["canonicalLimits"],
		required: [],
	});
	return createStateCanonicalPolicy(fields.canonicalLimits);
}

export function normalizedDecodePolicy(options) {
	const fields = recordValues(options, {
		code: "INVALID_DECODER_POLICY",
		label: "state decoder policy",
		allowed: ["canonicalLimits", "expectedSchema", "maxInputBytes", "supportedVersions"],
		required: ["expectedSchema"],
	});
	const expectedSchema = validateSchema(fields.expectedSchema, "INVALID_DECODER_POLICY");
	const versions = Object.hasOwn(fields, "supportedVersions")
		? arrayValues(fields.supportedVersions, "INVALID_DECODER_POLICY", "supportedVersions")
		: [1];
	if (versions.length === 0) {
		fail("INVALID_DECODER_POLICY", "supportedVersions must be non-empty");
	}
	const supportedVersions = [];
	for (const version of versions) {
		const normalized = validateVersion(version, "INVALID_DECODER_POLICY");
		if (supportedVersions.includes(normalized)) {
			fail("INVALID_DECODER_POLICY", "supportedVersions cannot contain duplicates");
		}
		supportedVersions.push(normalized);
	}
	return Object.freeze({
		expectedSchema,
		supportedVersions: Object.freeze(supportedVersions),
		maxInputBytes: positiveInteger(
			"maxInputBytes",
			Object.hasOwn(fields, "maxInputBytes") ? fields.maxInputBytes : DEFAULT_MAX_INPUT_BYTES,
			"INVALID_DECODER_POLICY",
		),
		canonicalPolicy: createStateCanonicalPolicy(fields.canonicalLimits),
	});
}

export function encodeWithPolicy(input, canonicalPolicy) {
	const fields = recordValues(input, {
		code: "INVALID_ENVELOPE",
		label: "state envelope input",
		allowed: ["payload", "revision", "schema", "version"],
	});
	const schema = validateSchema(fields.schema);
	const version = validateVersion(fields.version);
	const revision = validateRevision(fields.revision);
	const canonicalPayload = canonicalPolicy.canonicalize(fields.payload);
	const payload = JSON.parse(canonicalPayload);
	const stateSha256 = stateDigest(canonicalPolicy, schema, version, revision, payload);
	return Buffer.from(canonicalPolicy.canonicalize({
		schema,
		version,
		epoch: revision.epoch,
		generation: revision.generation,
		payload,
		stateSha256,
	}), "utf8");
}

export function encodeStateEnvelope(input, options = {}) {
	return encodeWithPolicy(input, encoderPolicy(options));
}

function exactEnvelopeShape(value) {
	if (!plainRecord(value)) fail("INVALID_ENVELOPE", "state envelope must be a plain object");
	if (Object.getOwnPropertySymbols(value).length > 0) {
		fail("UNKNOWN_ENVELOPE_FIELD", "state envelope cannot contain symbol keys");
	}
	const names = Object.getOwnPropertyNames(value);
	const unknown = names.filter((key) => !ENVELOPE_KEYS.includes(key)).sort();
	if (unknown.length > 0) {
		fail("UNKNOWN_ENVELOPE_FIELD", "state envelope contains unknown fields", { fields: unknown });
	}
	const missing = ENVELOPE_KEYS.filter((key) => !names.includes(key));
	if (missing.length > 0) {
		fail("INVALID_ENVELOPE", "state envelope is missing required fields", { fields: missing });
	}
	const fields = Object.create(null);
	for (const key of names) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			fail("INVALID_ENVELOPE", "state envelope must contain enumerable data properties only", {
				field: key,
			});
		}
		fields[key] = descriptor.value;
	}
	return fields;
}

export function decodeWithPolicy(rawBytes, policy) {
	const bytes = inputBuffer(rawBytes, policy.maxInputBytes);
	const text = decodeUtf8(bytes);
	let envelope;
	try {
		envelope = JSON.parse(text);
	} catch {
		fail("MALFORMED_STATE", "state bytes do not contain valid JSON");
	}
	const fields = exactEnvelopeShape(envelope);
	const schema = validateSchema(fields.schema);
	if (schema !== policy.expectedSchema) {
		fail("SCHEMA_MISMATCH", "state schema does not match the decoder policy", {
			expected: policy.expectedSchema,
			actual: schema,
		});
	}
	const version = validateVersion(fields.version);
	if (!policy.supportedVersions.includes(version)) {
		fail("UNSUPPORTED_STATE_VERSION", "state version is not supported", {
			version,
			supportedVersions: policy.supportedVersions,
		});
	}
	const revision = validateRevision({ epoch: fields.epoch, generation: fields.generation });
	const actualDigest = validateDigest(fields.stateSha256, "INVALID_ENVELOPE", "stateSha256");
	const canonicalPayload = policy.canonicalPolicy.canonicalize(fields.payload);
	const payload = JSON.parse(canonicalPayload);
	const expectedDigest = stateDigest(policy.canonicalPolicy, schema, version, revision, payload);
	if (actualDigest !== expectedDigest) {
		fail("STATE_CHECKSUM_MISMATCH", "state checksum does not match protected envelope fields", {
			expected: expectedDigest,
			actual: actualDigest,
			protectedFields: PROTECTED_FIELDS,
		});
	}
	const canonicalEnvelope = policy.canonicalPolicy.canonicalize(envelope);
	if (canonicalEnvelope !== text) {
		fail("NON_CANONICAL_STATE", "state envelope bytes are not canonical");
	}
	return deepFreeze({
		schema,
		version,
		revision,
		payload,
		stateSha256: actualDigest,
	});
}

export function decodeStateEnvelope(rawBytes, options) {
	return decodeWithPolicy(rawBytes, normalizedDecodePolicy(options));
}
