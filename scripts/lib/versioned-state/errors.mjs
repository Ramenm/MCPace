export function deepFreeze(value) {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
	for (const key of Object.getOwnPropertyNames(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor && "value" in descriptor) deepFreeze(descriptor.value);
	}
	return Object.freeze(value);
}

export class StateModelError extends Error {
	constructor(code, message, details = undefined) {
		super(message);
		this.name = "StateModelError";
		this.code = code;
		if (details !== undefined) this.details = deepFreeze(details);
	}
}

export function fail(code, message, details = undefined) {
	throw new StateModelError(code, message, details);
}
