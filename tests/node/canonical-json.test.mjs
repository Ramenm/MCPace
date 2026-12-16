import assert from "node:assert/strict";
import test from "node:test";
import {
	CanonicalJsonError,
	canonicalizeJson,
	createCanonicalJsonPolicy,
} from "../../scripts/lib/canonical-json.mjs";

function expectCode(callback, expectedCode) {
	assert.throws(callback, (error) => {
		assert.ok(error instanceof CanonicalJsonError, error?.stack ?? String(error));
		assert.equal(error.code, expectedCode);
		return true;
	});
}

test("canonical JSON uses locale-independent key ordering and preserves array semantics", () => {
	assert.equal(
		canonicalizeJson({ z: -0, a: [3, 2, 1], "ä": true, Z: null }),
		'{"Z":null,"a":[3,2,1],"z":0,"ä":true}',
	);
	assert.notEqual(canonicalizeJson([1, 2]), canonicalizeJson([2, 1]));
	assert.equal(
		canonicalizeJson({ nested: { b: 2, a: 1 } }),
		'{"nested":{"a":1,"b":2}}',
	);
});

test("canonical JSON accepts only plain inert JSON data", () => {
	for (const value of [undefined, 1n, Symbol("x"), () => {}, Number.NaN, Infinity, -Infinity]) {
		expectCode(() => canonicalizeJson(value), "UNSUPPORTED_VALUE");
	}
	expectCode(() => canonicalizeJson(new Date(0)), "UNSUPPORTED_VALUE");

	const symbolKey = { safe: true };
	symbolKey[Symbol("hidden")] = "secret";
	expectCode(() => canonicalizeJson(symbolKey), "UNSUPPORTED_VALUE");

	const nullPrototype = Object.create(null);
	nullPrototype.b = 2;
	nullPrototype.a = 1;
	assert.equal(canonicalizeJson(nullPrototype), '{"a":1,"b":2}');
});

test("canonical JSON rejects cycles, sparse arrays, named array properties, and accessors without invoking them", () => {
	const cycle = {};
	cycle.self = cycle;
	expectCode(() => canonicalizeJson(cycle), "CYCLIC_VALUE");

	const sparse = [];
	sparse.length = 2;
	sparse[1] = "present";
	expectCode(() => canonicalizeJson(sparse), "SPARSE_ARRAY");

	const named = [1];
	named.extra = 2;
	expectCode(() => canonicalizeJson(named), "UNSUPPORTED_VALUE");

	let invoked = false;
	const accessor = {};
	Object.defineProperty(accessor, "value", {
		enumerable: true,
		get() {
			invoked = true;
			return 1;
		},
	});
	expectCode(() => canonicalizeJson(accessor), "ACCESSOR_PROPERTY");
	assert.equal(invoked, false);

	const hidden = { visible: true };
	Object.defineProperty(hidden, "secret", {
		enumerable: false,
		value: "not-part-of-json",
	});
	expectCode(() => canonicalizeJson(hidden), "UNSUPPORTED_VALUE");

	const hiddenArrayProperty = [1];
	Object.defineProperty(hiddenArrayProperty, "secret", {
		enumerable: false,
		value: 2,
	});
	expectCode(() => canonicalizeJson(hiddenArrayProperty), "UNSUPPORTED_VALUE");
});

test("canonical JSON enforces depth, node, string, and output limits before unbounded growth", () => {
	expectCode(
		() => canonicalizeJson({ a: { b: { c: true } } }, { limits: { maxDepth: 2 } }),
		"DEPTH_LIMIT",
	);
	expectCode(
		() => canonicalizeJson([1, 2, 3], { limits: { maxNodes: 3 } }),
		"NODE_LIMIT",
	);
	expectCode(
		() => canonicalizeJson({ abc: "def" }, { limits: { maxStringBytes: 5 } }),
		"STRING_LIMIT",
	);
	expectCode(
		() => canonicalizeJson({ abc: "def" }, { limits: { maxOutputBytes: 8 } }),
		"OUTPUT_LIMIT",
	);
});

test("canonical JSON validates limit configuration and lets domains own their typed error", () => {
	expectCode(() => canonicalizeJson({}, { limits: { maxDepth: 0 } }), "INVALID_LIMIT");
	expectCode(() => canonicalizeJson({}, { limits: [] }), "INVALID_LIMIT");
	expectCode(() => canonicalizeJson({}, { limits: { maxDepht: 2 } }), "INVALID_LIMIT");
	let invoked = false;
	const accessorLimits = {};
	Object.defineProperty(accessorLimits, "maxDepth", {
		enumerable: true,
		get() {
			invoked = true;
			return 2;
		},
	});
	expectCode(() => canonicalizeJson({}, { limits: accessorLimits }), "INVALID_LIMIT");
	assert.equal(invoked, false);
	expectCode(() => canonicalizeJson({}, { limtis: { maxDepth: 2 } }), "INVALID_OPTION");

	let optionGetterInvoked = false;
	const accessorOptions = {};
	Object.defineProperty(accessorOptions, "limits", {
		enumerable: true,
		get() {
			optionGetterInvoked = true;
			return { maxDepth: 2 };
		},
	});
	expectCode(() => canonicalizeJson({}, accessorOptions), "INVALID_OPTION");
	assert.equal(optionGetterInvoked, false);

	class DomainError extends Error {
		constructor(code, message, details) {
			super(message);
			this.code = `DOMAIN_${code}`;
			this.details = details;
		}
	}
	assert.throws(
		() =>
			canonicalizeJson(undefined, {
				errorFactory: ({ code, message, details }) => new DomainError(code, message, details),
			}),
		(error) => error instanceof DomainError && error.code === "DOMAIN_UNSUPPORTED_VALUE",
	);
});

test("canonical JSON policy snapshots and freezes validated limits", () => {
	const limits = { maxDepth: 1, maxNodes: 10 };
	const policy = createCanonicalJsonPolicy({ limits });

	assert.ok(Object.isFrozen(policy));
	assert.ok(Object.isFrozen(policy.limits));
	assert.equal(policy.limits.maxDepth, 1);
	limits.maxDepth = 100;
	limits.maxNodes = 100_000;

	expectCode(() => policy.canonicalize({ a: { b: true } }), "DEPTH_LIMIT");
	assert.equal(policy.canonicalize({ a: true }), '{"a":true}');
});


test("canonical JSON is deterministic across generated object insertion orders", () => {
	let seed = 0x5eed1234;
	const next = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed;
	};
	const keys = ["alpha", "Beta", "z", "ä", "zero", "nested"];
	const expected = canonicalizeJson({
		alpha: 1,
		Beta: false,
		z: null,
		"ä": "utf8",
		zero: -0,
		nested: { b: 2, a: 1 },
	});
	for (let round = 0; round < 256; round += 1) {
		const shuffled = [...keys];
		for (let index = shuffled.length - 1; index > 0; index -= 1) {
			const swap = next() % (index + 1);
			[shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
		}
		const values = {
			alpha: 1,
			Beta: false,
			z: null,
			"ä": "utf8",
			zero: -0,
			nested: { b: 2, a: 1 },
		};
		const candidate = {};
		for (const key of shuffled) candidate[key] = values[key];
		assert.equal(canonicalizeJson(candidate), expected);
	}
});
