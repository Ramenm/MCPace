const LIMIT_KEYS = Object.freeze([
	"maxDepth",
	"maxNodes",
	"maxStringBytes",
	"maxOutputBytes",
]);
const LIMIT_KEY_SET = new Set(LIMIT_KEYS);
const OPTION_KEYS = Object.freeze(["errorFactory", "limits"]);
const OPTION_KEY_SET = new Set(OPTION_KEYS);

const DEFAULT_LIMITS = Object.freeze({
	maxDepth: 32,
	maxNodes: 10_000,
	maxStringBytes: 1_048_576,
	maxOutputBytes: 2_097_152,
});

export class CanonicalJsonError extends Error {
	constructor(code, message, details = undefined) {
		super(message);
		this.name = "CanonicalJsonError";
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

function defaultErrorFactory({ code, message, details }) {
	return new CanonicalJsonError(code, message, details);
}

function throwDomainError(state, code, message, details = undefined) {
	const error = state.errorFactory({ code, message, details });
	if (!(error instanceof Error)) {
		throw new CanonicalJsonError(
			"INVALID_ERROR_FACTORY",
			"canonical JSON errorFactory must return an Error instance",
		);
	}
	throw error;
}

function positiveInteger(state, name, value) {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throwDomainError(state, "INVALID_LIMIT", `${name} must be a positive safe integer`, {
			limit: name,
		});
	}
	return value;
}

function plainRecord(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function optionValues(options) {
	if (!plainRecord(options)) {
		throw new CanonicalJsonError("INVALID_OPTION", "canonical JSON options must be a plain object");
	}
	if (Object.getOwnPropertySymbols(options).length > 0) {
		throw new CanonicalJsonError("INVALID_OPTION", "canonical JSON options cannot contain symbol keys");
	}
	const values = Object.create(null);
	for (const key of Object.getOwnPropertyNames(options)) {
		if (!OPTION_KEY_SET.has(key)) {
			throw new CanonicalJsonError("INVALID_OPTION", `unknown canonical JSON option: ${key}`, {
				option: key,
			});
		}
		const descriptor = Object.getOwnPropertyDescriptor(options, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			throw new CanonicalJsonError(
				"INVALID_OPTION",
				"canonical JSON options must contain enumerable data properties only",
				{ option: key },
			);
		}
		values[key] = descriptor.value;
	}
	return values;
}

function normalizedLimits(state, limits) {
	if (limits === undefined) return DEFAULT_LIMITS;
	if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
		throwDomainError(state, "INVALID_LIMIT", "limits must be a plain object");
	}
	const prototype = Object.getPrototypeOf(limits);
	if (prototype !== Object.prototype && prototype !== null) {
		throwDomainError(state, "INVALID_LIMIT", "limits must be a plain object");
	}
	if (Object.getOwnPropertySymbols(limits).length > 0) {
		throwDomainError(state, "INVALID_LIMIT", "limits cannot contain symbol keys");
	}
	const values = Object.create(null);
	for (const key of Object.getOwnPropertyNames(limits)) {
		if (!LIMIT_KEY_SET.has(key)) {
			throwDomainError(state, "INVALID_LIMIT", `unknown canonical JSON limit: ${key}`, {
				limit: key,
			});
		}
		const descriptor = Object.getOwnPropertyDescriptor(limits, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			throwDomainError(state, "INVALID_LIMIT", "limits must contain enumerable data properties only", {
				limit: key,
			});
		}
		values[key] = descriptor.value;
	}
	const valueOrDefault = (key) => Object.hasOwn(values, key) ? values[key] : DEFAULT_LIMITS[key];
	return Object.freeze({
		maxDepth: positiveInteger(state, "maxDepth", valueOrDefault("maxDepth")),
		maxNodes: positiveInteger(state, "maxNodes", valueOrDefault("maxNodes")),
		maxStringBytes: positiveInteger(
			state,
			"maxStringBytes",
			valueOrDefault("maxStringBytes"),
		),
		maxOutputBytes: positiveInteger(
			state,
			"maxOutputBytes",
			valueOrDefault("maxOutputBytes"),
		),
	});
}

function canonicalString(value, state) {
	state.stringBytes += Buffer.byteLength(value, "utf8");
	if (state.stringBytes > state.limits.maxStringBytes) {
		throwDomainError(state, "STRING_LIMIT", "canonical JSON exceeds the string byte limit");
	}
	return JSON.stringify(value);
}

function visit(value, depth, state) {
	state.nodes += 1;
	if (state.nodes > state.limits.maxNodes) {
		throwDomainError(state, "NODE_LIMIT", "canonical JSON exceeds the node limit");
	}
	if (depth > state.limits.maxDepth) {
		throwDomainError(state, "DEPTH_LIMIT", "canonical JSON exceeds the depth limit");
	}
	if (value === null) return "null";
	if (typeof value === "string") return canonicalString(value, state);
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throwDomainError(state, "UNSUPPORTED_VALUE", "canonical JSON requires finite numbers");
		}
		return Object.is(value, -0) ? "0" : JSON.stringify(value);
	}
	if (typeof value !== "object") {
		throwDomainError(
			state,
			"UNSUPPORTED_VALUE",
			`unsupported canonical JSON type: ${typeof value}`,
		);
	}
	if (state.ancestors.has(value)) {
		throwDomainError(state, "CYCLIC_VALUE", "canonical JSON cannot contain cycles");
	}
	state.ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			if (Object.getOwnPropertySymbols(value).length > 0) {
				throwDomainError(
					state,
					"UNSUPPORTED_VALUE",
					"canonical JSON arrays cannot contain symbol keys",
				);
			}
			const names = Object.getOwnPropertyNames(value);
			for (const key of names) {
				if (key === "length") continue;
				if (!/^(?:0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length) {
					throwDomainError(
						state,
						"UNSUPPORTED_VALUE",
						"canonical JSON arrays cannot have named properties",
					);
				}
			}
			const parts = [];
			for (let index = 0; index < value.length; index += 1) {
				const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
				if (!descriptor) {
					throwDomainError(state, "SPARSE_ARRAY", "canonical JSON arrays cannot be sparse");
				}
				if (!("value" in descriptor)) {
					throwDomainError(
						state,
						"ACCESSOR_PROPERTY",
						"canonical JSON arrays cannot contain accessors",
					);
				}
				parts.push(visit(descriptor.value, depth + 1, state));
			}
			return `[${parts.join(",")}]`;
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) {
			throwDomainError(state, "UNSUPPORTED_VALUE", "canonical JSON requires plain objects");
		}
		if (Object.getOwnPropertySymbols(value).length > 0) {
			throwDomainError(
				state,
				"UNSUPPORTED_VALUE",
				"canonical JSON objects cannot contain symbol keys",
			);
		}
		const keys = Object.getOwnPropertyNames(value).sort((left, right) =>
			left < right ? -1 : left > right ? 1 : 0,
		);
		const parts = [];
		for (const key of keys) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !("value" in descriptor)) {
				throwDomainError(
					state,
					"ACCESSOR_PROPERTY",
					"canonical JSON objects cannot contain accessors",
				);
			}
			if (!descriptor.enumerable) {
				throwDomainError(
					state,
					"UNSUPPORTED_VALUE",
					"canonical JSON objects cannot contain non-enumerable properties",
				);
			}
			parts.push(`${canonicalString(key, state)}:${visit(descriptor.value, depth + 1, state)}`);
		}
		return `{${parts.join(",")}}`;
	} finally {
		state.ancestors.delete(value);
	}
}

function canonicalizeWithPolicy(value, errorFactory, limits) {
	const state = {
		errorFactory,
		limits,
		nodes: 0,
		stringBytes: 0,
		ancestors: new WeakSet(),
	};
	const canonical = visit(value, 0, state);
	if (Buffer.byteLength(canonical, "utf8") > state.limits.maxOutputBytes) {
		throwDomainError(state, "OUTPUT_LIMIT", "canonical JSON exceeds the output byte limit");
	}
	return canonical;
}

export function createCanonicalJsonPolicy(options = {}) {
	const values = optionValues(options);
	const errorFactory = Object.hasOwn(values, "errorFactory")
		? values.errorFactory
		: defaultErrorFactory;
	if (typeof errorFactory !== "function") {
		throw new CanonicalJsonError(
			"INVALID_ERROR_FACTORY",
			"canonical JSON errorFactory must be a function",
		);
	}
	const limitState = {
		errorFactory,
		limits: null,
	};
	const limits = normalizedLimits(
		limitState,
		Object.hasOwn(values, "limits") ? values.limits : undefined,
	);
	return Object.freeze({
		limits,
		canonicalize: (value) => canonicalizeWithPolicy(value, errorFactory, limits),
	});
}

export function canonicalizeJson(value, options = {}) {
	return createCanonicalJsonPolicy(options).canonicalize(value);
}
