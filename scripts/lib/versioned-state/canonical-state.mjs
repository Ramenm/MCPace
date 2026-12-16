import crypto from "node:crypto";
import { createCanonicalJsonPolicy } from "../canonical-json.mjs";
import { StateModelError } from "./errors.mjs";

const STATE_DOMAIN = "mcpace.state-envelope.v1";
const REPAIR_INTENT_DOMAIN = "mcpace.state-repair-intent.v1";

export const PROTECTED_FIELDS = Object.freeze([
	"schema",
	"version",
	"epoch",
	"generation",
	"payload",
]);

const STATE_CANONICAL_CODES = Object.freeze({
	INVALID_LIMIT: "INVALID_STATE_LIMIT",
	STRING_LIMIT: "STATE_STRING_LIMIT",
	NODE_LIMIT: "STATE_NODE_LIMIT",
	DEPTH_LIMIT: "STATE_DEPTH_LIMIT",
	OUTPUT_LIMIT: "STATE_OUTPUT_LIMIT",
	UNSUPPORTED_VALUE: "UNSUPPORTED_STATE_VALUE",
	CYCLIC_VALUE: "CYCLIC_STATE_VALUE",
	SPARSE_ARRAY: "SPARSE_STATE_ARRAY",
	ACCESSOR_PROPERTY: "ACCESSOR_STATE_PROPERTY",
});

function stateCanonicalError({ code, message, details }) {
	return new StateModelError(
		STATE_CANONICAL_CODES[code] ?? "UNSUPPORTED_STATE_VALUE",
		message,
		details,
	);
}

export function createStateCanonicalPolicy(canonicalLimits) {
	return createCanonicalJsonPolicy({
		limits: canonicalLimits,
		errorFactory: stateCanonicalError,
	});
}

function domainDigest(domain, canonical) {
	return `sha256:${crypto
		.createHash("sha256")
		.update(domain)
		.update("\0")
		.update(canonical)
		.digest("hex")}`;
}

export function stateDigest(canonicalPolicy, schema, version, revision, payload) {
	return domainDigest(
		STATE_DOMAIN,
		canonicalPolicy.canonicalize({
			schema,
			version,
			epoch: revision.epoch,
			generation: revision.generation,
			payload,
		}),
	);
}

export function repairIntentDigest(canonicalPolicy, schema, version, reason, payload) {
	return domainDigest(
		REPAIR_INTENT_DOMAIN,
		canonicalPolicy.canonicalize({ schema, version, reason, payload }),
	);
}
