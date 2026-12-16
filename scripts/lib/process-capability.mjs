import process from "node:process";

export const MAX_PROCESS_ARGUMENT_COUNT = 4_096;
export const MAX_PROCESS_ARGUMENT_BYTES = 1_048_576;
export const MAX_PROCESS_STRING_BYTES = 65_536;
export const MAX_PROCESS_ENVIRONMENT_ENTRIES = 4_096;
export const MAX_PROCESS_ENVIRONMENT_BYTES = 1_048_576;
export const MAX_PROCESS_ENVIRONMENT_KEY_BYTES = 4_096;

function byteLength(value) {
	return Buffer.byteLength(value, "utf8");
}

export function boundedProcessString(
	value,
	label,
	{
		minBytes = 1,
		maxBytes = MAX_PROCESS_STRING_BYTES,
		allowNul = false,
	} = {},
) {
	if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
	const bytes = byteLength(value);
	if (bytes < minBytes || bytes > maxBytes) {
		throw new TypeError(`${label} must be between ${minBytes} and ${maxBytes} UTF-8 bytes`);
	}
	if (!allowNul && value.includes("\0")) throw new TypeError(`${label} cannot contain NUL`);
	return value;
}

export function copyDenseDataArray(
	value,
	label,
	{
		maxLength = Number.MAX_SAFE_INTEGER,
		map = (item) => item,
	} = {},
) {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
		throw new TypeError(`${label} must be a plain array`);
	}
	if (value.length > maxLength) {
		throw new TypeError(`${label} cannot contain more than ${maxLength} items`);
	}
	if (Object.getOwnPropertySymbols(value).length > 0) {
		throw new TypeError(`${label} cannot contain symbol keys`);
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	for (let index = 0; index < value.length; index += 1) {
		const descriptor = descriptors[String(index)];
		if (!descriptor || !("value" in descriptor)) {
			throw new TypeError(`${label} must be dense and contain only data properties`);
		}
	}
	for (const name of Object.keys(descriptors)) {
		if (name === "length") continue;
		if (!/^(?:0|[1-9]\d*)$/u.test(name) || Number(name) >= value.length) {
			throw new TypeError(`${label} cannot contain named properties`);
		}
	}
	return Object.freeze(
		Array.from({ length: value.length }, (_, index) =>
			map(descriptors[String(index)].value, index),
		),
	);
}

export function normalizeProcessArguments(value, label = "args") {
	let totalBytes = 0;
	return copyDenseDataArray(value, label, {
		maxLength: MAX_PROCESS_ARGUMENT_COUNT,
		map(item, index) {
			const normalized = boundedProcessString(item, `${label}[${index}]`, {
				minBytes: 0,
				maxBytes: MAX_PROCESS_STRING_BYTES,
			});
			totalBytes += byteLength(normalized) + 1;
			if (totalBytes > MAX_PROCESS_ARGUMENT_BYTES) {
				throw new TypeError(`${label} exceeds ${MAX_PROCESS_ARGUMENT_BYTES} UTF-8 bytes`);
			}
			return normalized;
		},
	});
}

function environmentDescriptors(value, label, allowHostEnvironment) {
	if (value === process.env && allowHostEnvironment) {
		return Object.getOwnPropertyDescriptors(value);
	}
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
	return Object.getOwnPropertyDescriptors(value);
}

export function normalizeProcessEnvironment(
	value,
	{
		label = "environment",
		allowUndefined = false,
		allowHostEnvironment = false,
	} = {},
) {
	const descriptors = environmentDescriptors(value, label, allowHostEnvironment);
	const names = Object.keys(descriptors);
	if (names.length > MAX_PROCESS_ENVIRONMENT_ENTRIES) {
		throw new TypeError(`${label} cannot contain more than ${MAX_PROCESS_ENVIRONMENT_ENTRIES} entries`);
	}
	const output = Object.create(null);
	let totalBytes = 0;
	for (const name of names) {
		const descriptor = descriptors[name];
		if (!("value" in descriptor)) {
			throw new TypeError(`${label} fields must be data properties`);
		}
		const raw = descriptor.value;
		if (raw === undefined && allowUndefined) continue;
		const key = boundedProcessString(name, `${label} key`, {
			minBytes: 1,
			maxBytes: MAX_PROCESS_ENVIRONMENT_KEY_BYTES,
		});
		if (key.includes("=")) throw new TypeError(`${label} key cannot contain '='`);
		const normalized = boundedProcessString(raw, `${label}.${key}`, {
			minBytes: 0,
			maxBytes: MAX_PROCESS_ENVIRONMENT_BYTES,
		});
		totalBytes += byteLength(key) + 1 + byteLength(normalized) + 1;
		if (totalBytes > MAX_PROCESS_ENVIRONMENT_BYTES) {
			throw new TypeError(`${label} exceeds ${MAX_PROCESS_ENVIRONMENT_BYTES} UTF-8 bytes`);
		}
		output[key] = normalized;
	}
	return Object.freeze(output);
}
