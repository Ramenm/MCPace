import assert from "node:assert/strict";
import test from "node:test";

import {
	NGINX_EDGE_REQUIRED_SCENARIOS,
	validateNginxEdgeProofReceipt,
} from "../../scripts/lib/nginx-reverse-proxy-proof.mjs";

function validReceipt() {
	return {
		schema: "mcpace.nginxEdgeProof.v1",
		status: "pass",
		tools: { nginx: "nginx/1.26.3", openssl: "OpenSSL 3.5.5" },
		scenarios: NGINX_EDGE_REQUIRED_SCENARIOS.map((id) => ({ id, status: "pass", durationMs: 1 })),
		cleanup: {
			status: "verified",
			remainingPids: [],
			remainingSockets: [],
			remainingPaths: [],
		},
	};
}

test("proof receipt requires every security, protocol, streaming, and cleanup scenario exactly once", () => {
	assert.deepEqual(validateNginxEdgeProofReceipt(validReceipt()), []);
	const missing = validReceipt();
	missing.scenarios.pop();
	assert.match(validateNginxEdgeProofReceipt(missing).join("\n"), /missing required scenario/u);
	const duplicate = validReceipt();
	duplicate.scenarios.push({ ...duplicate.scenarios[0] });
	assert.match(validateNginxEdgeProofReceipt(duplicate).join("\n"), /duplicate scenario/u);
	const failed = validReceipt();
	failed.scenarios[0].status = "failed";
	assert.match(validateNginxEdgeProofReceipt(failed).join("\n"), /did not pass/u);
});

test("proof receipt fails closed when cleanup is incomplete", () => {
	for (const key of ["remainingPids", "remainingSockets", "remainingPaths"]) {
		const receipt = validReceipt();
		receipt.cleanup[key] = [key === "remainingPids" ? 123 : "leftover"];
		assert.match(validateNginxEdgeProofReceipt(receipt).join("\n"), new RegExp(key, "u"));
	}
	const receipt = validReceipt();
	receipt.cleanup.status = "failed";
	assert.match(validateNginxEdgeProofReceipt(receipt).join("\n"), /cleanup status/u);
});

test("proof receipt is bounded and cannot contain credentials or private keys", () => {
	const secretFields = [
		["authorization", "Bearer abc.def"],
		["privateKey", "-----BEGIN PRIVATE KEY-----"],
		["clientCertificate", "-----BEGIN CERTIFICATE-----"],
	];
	for (const [field, value] of secretFields) {
		const receipt = validReceipt();
		receipt[field] = value;
		assert.match(validateNginxEdgeProofReceipt(receipt).join("\n"), /secret|credential|certificate material/iu);
	}
	const huge = validReceipt();
	huge.diagnostic = "x".repeat(2 * 1024 * 1024);
	assert.match(validateNginxEdgeProofReceipt(huge).join("\n"), /size limit/u);
});
