import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { startNginxProofBackend } from "../../scripts/lib/nginx-proof-backend.mjs";

function request(port, headers = {}) {
	return new Promise((resolve) => {
		const req = http.request({
		host: "127.0.0.1",
			port,
			method: "POST",
			path: "/mcp",
			headers: {
				Authorization: "Bearer proof-secret",
				"Content-Type": "application/json",
				...headers,
			},
		}, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), error: null }));
		});
		req.on("error", (error) => resolve({ status: null, body: "", error: error.message }));
		req.end("{}\n");
	});
}

async function freePort() {
	const server = http.createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : null;
	await new Promise((resolve) => server.close(resolve));
	assert.ok(port);
	return port;
}

test("proof backend can terminate an upstream response without returning a successful HTTP reply", async () => {
	const port = await freePort();
	const backend = await startNginxProofBackend({ port });
	try {
		const response = await request(port, { "X-Proof-Mode": "close" });
		assert.equal(response.status, null);
		assert.match(response.error ?? "", /socket hang up|reset|closed/iu);
		assert.equal(backend.requests.length, 1);
	} finally {
		await backend.close();
	}
});
