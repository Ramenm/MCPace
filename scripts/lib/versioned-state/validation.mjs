import crypto from "node:crypto";
import { TextDecoder } from "node:util";
import { deepFreeze, fail } from "./errors.mjs";

export const DEFAULT_MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const EPOCH_PREFIX = "epoch:";
export const EPOCH_BYTES = 32;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function plainRecord(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function recordValues(value, {
	code,
	label,
	allowed,
	required = allowed,
}) {
	if (!plainRecord(value)) fail(code, `${label} must be a plain object`);
	if (Object.getOwnPropertySymbols(value).length > 0) {
		fail(code, `${label} cannot contain symbol keys`);
	}
	const allowedSet = new Set(allowed);
	const names = Object.getOwnPropertyNames(value);
	const unknown = names.filter((key) => !allowedSet.has(key)).sort();
	if (unknown.length > 0) {
		fail(code, `${label} contains unknown fields`, { fields: unknown });
	}
	const missing = required.filter((key) => !names.includes(key));
	if (missing.length > 0) {
		fail(code, `${label} is missing required fields`, { fields: missing });
	}
	const values = Object.create(null);
	for (const key of names) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			fail(code, `${label} must contain enumerable data properties only`, { field: key });
		}
		values[key] = descriptor.value;
	}
	return values;
}

export function arrayValues(value, code, label) {
	if (!Array.isArray(value)) fail(code, `${label} must be an array`);
	if (Object.getOwnPropertySymbols(value).length > 0) {
		fail(code, `${label} cannot contain symbol keys`);
	}
	const names = Object.getOwnPropertyNames(value);
	for (const key of names) {
		if (key === "length") continue;
		if (!/^(?:0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length) {
			fail(code, `${label} cannot contain named properties`);
		}
	}
	const result = [];
	for (let index = 0; index < value.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor)) {
			fail(code, `${label} must be a dense data array`);
		}
		result.push(descriptor.value);
	}
	return result;
}

export function validateSchema(value, code = "INVALID_STATE_SCHEMA") {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value !== value.trim() ||
		Buffer.byteLength(value, "utf8") > 128 ||
		!/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u.test(value)
	) {
		fail(code, "state schema must be a bounded lowercase dotted identifier");
	}
	return value;
}

export function validateVersion(value, code = "INVALID_STATE_VERSION") {
	if (!Number.isSafeInteger(value) || value <= 0) {
		fail(code, "state version must be a positive safe integer");
	}
	return value;
}

export function validateGeneration(value, code = "INVALID_REVISION") {
	if (!Number.isSafeInteger(value) || value <= 0) {
		fail(code, "state generation must be a positive safe integer");
	}
	return value;
}

export function isValidEpoch(value) {
	return typeof value === "string" && /^epoch:[0-9a-f]{64}$/u.test(value);
}

export function validateEpoch(value, code = "INVALID_REVISION") {
	if (!isValidEpoch(value)) {
		fail(code, "state epoch must encode exactly 32 bytes as lowercase hexadecimal");
	}
	return value;
}

export function validateRevision(value, code = "INVALID_REVISION") {
	const fields = recordValues(value, {
		code,
		label: "state revision",
		allowed: ["epoch", "generation"],
	});
	return deepFreeze({
		epoch: validateEpoch(fields.epoch, code),
		generation: validateGeneration(fields.generation, code),
	});
}

export function validateExpectedRevision(value) {
	if (value === null) return null;
	return validateRevision(value, "INVALID_EXPECTED_REVISION");
}

export function positiveInteger(name, value, code) {
	if (!Number.isSafeInteger(value) || value <= 0) {
		fail(code, `${name} must be a positive safe integer`, { field: name });
	}
	return value;
}

export function validateDigest(value, code, field) {
	if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(value)) {
		fail(code, `${field} must be canonical SHA-256`, { field });
	}
	return value;
}

export function inputBuffer(value, maxInputBytes = undefined) {
	let byteLength;
	if (typeof value === "string") {
		byteLength = Buffer.byteLength(value, "utf8");
	} else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
		byteLength = value.byteLength;
	} else {
		fail("INVALID_STATE_BYTES", "state bytes must be a string, Buffer, or Uint8Array");
	}
	if (maxInputBytes !== undefined && byteLength > maxInputBytes) {
		fail("STATE_INPUT_LIMIT", "state bytes exceed the configured input limit", {
			byteLength,
			maxInputBytes,
		});
	}
	return typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
}

export function decodeUtf8(bytes) {
	try {
		return UTF8_DECODER.decode(bytes);
	} catch {
		fail("INVALID_STATE_UTF8", "state bytes are not valid UTF-8");
	}
}

export function bytesDigest(bytes) {
	return `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
}

export function revisionEquals(left, right) {
	if (left === null || right === null) return left === right;
	return left.epoch === right.epoch && left.generation === right.generation;
}

export function validateFailpoint(value, allowed) {
	if (value === undefined || value === null) return null;
	if (!allowed.includes(value)) fail("INVALID_FAILPOINT", "unknown state-model failpoint");
	return value;
}

export function validateRepairReason(value) {
	if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(value)) {
		fail("INVALID_REPAIR_REASON", "repair reason must be a bounded lowercase audit code");
	}
	return value;
}
