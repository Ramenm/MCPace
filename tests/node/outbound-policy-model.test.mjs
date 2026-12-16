import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
	OutboundPolicyModelError,
	classifyIpAddress,
	evaluateAddress,
	validateResolvedAddresses,
} from "../../scripts/lib/outbound-policy-model.mjs";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

const corpus = JSON.parse(
	fs.readFileSync(
		new URL("../fixtures/outbound-policy-corpus.json", import.meta.url),
		"utf8",
	),
);

function xorshift32(seed) {
	let state = seed >>> 0;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state >>> 0;
	};
}

function mappedIpv6(ipv4) {
	return `::ffff:${ipv4}`;
}

test("outbound policy corpus is complete, unique, and executable", () => {
	assert.equal(corpus.schema, "mcpace.outboundPolicyCorpus.v1");
	assert.deepEqual(corpus.profiles, [
		"local-loopback-only",
		"remote-public-only",
		"private-network-explicit",
	]);
	assert.ok(corpus.cases.length >= 30);
	assert.equal(new Set(corpus.cases.map((item) => item.name)).size, corpus.cases.length);
	assert.equal(new Set(corpus.cases.map((item) => item.input)).size, corpus.cases.length);

	for (const item of corpus.cases) {
		const classification = classifyIpAddress(item.input);
		assert.equal(classification.family, item.family, item.name);
		assert.equal(classification.canonical, item.canonical, item.name);
		assert.equal(classification.class, item.class, item.name);
		assert.equal(classification.mappedFrom ?? null, item.mappedFrom ?? null, item.name);
		assert.equal(classification.translatedFrom ?? null, item.translatedFrom ?? null, item.name);

		for (const policyId of corpus.profiles) {
			const decision = evaluateAddress(policyId, item.input);
			assert.equal(decision.allowed, item.allowedBy.includes(policyId), `${item.name}: ${policyId}`);
			assert.equal(decision.classification.canonical, item.canonical, item.name);
			assert.equal(typeof decision.reason, "string");
			assert.ok(decision.reason.length > 0);
		}
	}
});

test("invalid addresses fail closed with a stable typed error", () => {
	for (const input of corpus.invalidInputs) {
		assert.throws(
			() => classifyIpAddress(input),
			(error) =>
				error instanceof OutboundPolicyModelError &&
				error.code === "INVALID_ADDRESS" &&
				error.input === input,
			JSON.stringify(input),
		);
	}
	assert.throws(
		() => evaluateAddress("unknown-profile", "127.0.0.1"),
		(error) =>
			error instanceof OutboundPolicyModelError &&
			error.code === "UNKNOWN_POLICY",
	);
});

test("answer-set validation rejects empty, excessive, invalid, and mixed denied results", () => {
	for (const [input, code] of [
		[{ policyId: "remote-public-only", addresses: [] }, "EMPTY_ANSWER_SET"],
		[
			{
				policyId: "remote-public-only",
				addresses: ["8.8.8.8", "1.1.1.1", "9.9.9.9"],
				maxAnswers: 2,
			},
			"TOO_MANY_ANSWERS",
		],
		[
			{ policyId: "remote-public-only", addresses: ["not-an-ip"] },
			"INVALID_ADDRESS",
		],
		[
			{
				policyId: "remote-public-only",
				addresses: ["8.8.8.8", "127.0.0.1"],
			},
			"DENIED_ADDRESS",
		],
	]) {
		assert.throws(
			() => validateResolvedAddresses(input),
			(error) => error instanceof OutboundPolicyModelError && error.code === code,
			code,
		);
	}
});

test("answer-set validation is deterministic, deduplicated, and preserves first-seen order", () => {
	const input = {
		policyId: "remote-public-only",
		addresses: ["8.8.8.8", "2606:4700:4700::1111", "8.8.8.8"],
	};
	const first = validateResolvedAddresses(input);
	const second = validateResolvedAddresses(input);
	assert.deepEqual(first, second);
	assert.deepEqual(
		first.addresses.map((item) => item.canonical),
		["8.8.8.8", "2606:4700:4700::1111"],
	);
	assert.deepEqual(first.classificationCounts, { public: 2 });
});

test("mapped IPv4 classification and policy decisions match the underlying IPv4 address", () => {
	const random = xorshift32(0x20260728);
	for (let index = 0; index < 1024; index += 1) {
		const value = random();
		const ipv4 = [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
		const direct = classifyIpAddress(ipv4);
		const mapped = classifyIpAddress(mappedIpv6(ipv4));
		assert.equal(mapped.class, direct.class, ipv4);
		assert.equal(mapped.mappedFrom, direct.canonical, ipv4);
		for (const policyId of corpus.profiles) {
			assert.equal(
				evaluateAddress(policyId, mappedIpv6(ipv4)).allowed,
				evaluateAddress(policyId, ipv4).allowed,
				`${policyId}: ${ipv4}`,
			);
		}
	}
});



test("well-known NAT64 translation inherits the embedded IPv4 classification", () => {
	const random = xorshift32(0x64ff9b96);
	for (let index = 0; index < 512; index += 1) {
		const value = random();
		const ipv4 = [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
		const translated = `64:ff9b::${ipv4}`;
		const direct = classifyIpAddress(ipv4);
		const viaNat64 = classifyIpAddress(translated);
		assert.equal(viaNat64.class, direct.class, ipv4);
		assert.equal(viaNat64.translatedFrom, direct.canonical, ipv4);
		for (const policyId of corpus.profiles) {
			assert.equal(
				evaluateAddress(policyId, translated).allowed,
				evaluateAddress(policyId, ipv4).allowed,
				`${policyId}: ${ipv4}`,
			);
		}
	}
});

test("canonicalization is idempotent and policy evaluation is pure", () => {
	for (const item of corpus.cases) {
		const once = classifyIpAddress(item.input);
		const twice = classifyIpAddress(once.canonical);
		assert.equal(twice.canonical, once.canonical, item.name);
		assert.equal(twice.class, once.class, item.name);
		for (const policyId of corpus.profiles) {
			const before = evaluateAddress(policyId, item.input);
			const after = evaluateAddress(policyId, item.input);
			assert.deepEqual(after, before, `${item.name}: ${policyId}`);
		}
	}
});

test("the policy corpus is selected by the source release contract", () => {
	const manifest = JSON.parse(fs.readFileSync(`${repoRoot}/release-manifest.json`, "utf8"));
	assert.ok(
		manifest.includePaths.some(
			(root) => root === "tests/node" || root === "tests" || root === "tests/fixtures",
		),
	);
});
