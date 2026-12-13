import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";

import { checkNginxEdgeBundle, writeNginxEdgeBundle } from "./nginx-edge-bundle.mjs";
import { renderNginxMcpEdge } from "./nginx-mcpace-renderer.mjs";
import { nginxProofRequest, nginxRawTlsRequest } from "./nginx-proof-client.mjs";
import { startNginxProofBackend } from "./nginx-proof-backend.mjs";
import { generateNginxProofPki } from "./nginx-proof-pki.mjs";
import { normalizeReverseProxyProfile } from "./reverse-proxy-profile.mjs";

const RECEIPT_SCHEMA = "mcpace.nginxEdgeProof.v1";
const MAX_RECEIPT_BYTES = 1024 * 1024;
const SAFE_ERROR_BYTES = 8 * 1024;

export const NGINX_EDGE_REQUIRED_SCENARIOS = Object.freeze([
	"stable_missing_bearer_rejected",
	"stable_malformed_bearer_rejected",
	"stable_wrong_token_reaches_application_boundary",
	"stable_valid_post",
	"stable_bad_origin_rejected",
	"stable_bad_content_type_rejected",
	"stable_bad_accept_rejected",
	"stable_unknown_method_rejected",
	"stable_session_headers_forwarded",
	"stable_spoofed_identity_headers_cleared",
	"stable_streaming_is_unbuffered",
	"stable_upstream_failure_is_not_retried",
	"stable_client_abort_propagated",
	"oauth_metadata_is_public_and_deterministic",
	"host_mismatch_rejected",
	"parser_duplicate_content_length_rejected",
	"parser_transfer_encoding_conflict_rejected",
	"preview_get_rejected",
	"preview_missing_standard_headers_rejected",
	"preview_named_method_requires_name",
	"preview_valid_post",
	"preview_session_headers_stripped",
	"mtls_missing_client_rejected",
	"mtls_untrusted_client_rejected",
	"mtls_wrong_eku_rejected",
	"mtls_revoked_client_rejected",
	"mtls_valid_client_accepted",
	"mtls_bearer_still_required",
	"mtls_health_requires_client_certificate",
	"mtls_health_omits_application_credential",
	"unix_socket_upstream_works",
]);

// Compatibility alias retained for the first proof prototype.
export const NGINX_EDGE_PROOF_SCENARIOS = NGINX_EDGE_REQUIRED_SCENARIOS;

function isPlainObject(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function boundedError(error) {
	const text = error instanceof Error ? error.message : String(error);
	return Buffer.byteLength(text, "utf8") <= SAFE_ERROR_BYTES
		? text
		: Buffer.from(text, "utf8").subarray(0, SAFE_ERROR_BYTES).toString("utf8");
}

export function validateNginxEdgeProofReceipt(receipt) {
	const errors = [];
	if (!isPlainObject(receipt)) return ["proof receipt must be a plain object"];
	let serialized;
	try {
		serialized = JSON.stringify(receipt);
	} catch (error) {
		return [`proof receipt is not serializable: ${boundedError(error)}`];
	}
	if (Buffer.byteLength(serialized, "utf8") > MAX_RECEIPT_BYTES) {
		errors.push(`proof receipt exceeds the ${MAX_RECEIPT_BYTES}-byte size limit`);
	}
	if (/Bearer[\t ]+[A-Za-z0-9._~+/-]+=*/iu.test(serialized)) {
		errors.push("proof receipt contains a bearer credential or secret");
	}
	if (/-----BEGIN (?:[A-Z ]*PRIVATE KEY|CERTIFICATE)-----/u.test(serialized)) {
		errors.push("proof receipt contains private key or certificate material");
	}
	if (receipt.schema !== RECEIPT_SCHEMA) errors.push(`unexpected proof schema: ${String(receipt.schema)}`);
	if (receipt.status !== "pass") errors.push(`proof status must be pass, got ${String(receipt.status)}`);
	if (!isPlainObject(receipt.tools) || typeof receipt.tools.nginx !== "string" || typeof receipt.tools.openssl !== "string") {
		errors.push("proof receipt must record Nginx and OpenSSL tool versions");
	}
	if (!Array.isArray(receipt.scenarios)) {
		errors.push("proof receipt scenarios must be an array");
	} else {
		const seen = new Set();
		for (const [index, scenario] of receipt.scenarios.entries()) {
			if (!isPlainObject(scenario) || typeof scenario.id !== "string") {
				errors.push(`scenario at index ${index} is malformed`);
				continue;
			}
			if (seen.has(scenario.id)) errors.push(`duplicate scenario: ${scenario.id}`);
			seen.add(scenario.id);
			if (scenario.status !== "pass") errors.push(`scenario did not pass: ${scenario.id}`);
			if (typeof scenario.durationMs !== "number" || !Number.isFinite(scenario.durationMs) || scenario.durationMs < 0) {
				errors.push(`scenario duration is invalid: ${scenario.id}`);
			}
		}
		for (const required of NGINX_EDGE_REQUIRED_SCENARIOS) {
			if (!seen.has(required)) errors.push(`missing required scenario: ${required}`);
		}
		for (const id of seen) {
			if (!NGINX_EDGE_REQUIRED_SCENARIOS.includes(id)) errors.push(`unexpected scenario: ${id}`);
		}
	}
	if (!isPlainObject(receipt.cleanup)) {
		errors.push("proof cleanup receipt is missing");
	} else {
		if (receipt.cleanup.status !== "verified") {
			errors.push(`cleanup status must be verified, got ${String(receipt.cleanup.status)}`);
		}
		for (const field of ["remainingPids", "remainingSockets", "remainingPaths"]) {
			if (!Array.isArray(receipt.cleanup[field])) errors.push(`cleanup ${field} must be an array`);
			else if (receipt.cleanup[field].length > 0) errors.push(`cleanup ${field} is not empty`);
		}
	}
	return errors;
}

function toolVersion(command, args) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		windowsHide: true,
		timeout: 10_000,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} is unavailable: ${result.stderr || result.stdout}`);
	return `${result.stdout}${result.stderr}`.trim().split("\n")[0];
}

async function freePort() {
	const server = net.createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : null;
	await new Promise((resolve) => server.close(resolve));
	if (!port) throw new Error("failed to allocate a loopback proof port");
	return port;
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs, label) {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (await predicate()) return;
		await delay(20);
	}
	throw new Error(`timed out waiting for ${label}`);
}

async function socketAcceptsConnections(port, timeoutMs = 200) {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host: "127.0.0.1", port });
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(timeoutMs, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

async function waitForPort(port, child, timeoutMs = 5_000) {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error("Nginx exited before accepting connections");
		}
		if (await socketAcceptsConnections(port, 100)) return;
		await delay(20);
	}
	throw new Error(`Nginx did not listen on port ${port} within ${timeoutMs}ms`);
}

function boundedAppend(current, chunk, maximum = 256 * 1024) {
	const combined = `${current}${chunk}`;
	return combined.length <= maximum ? combined : combined.slice(combined.length - maximum);
}

async function waitForExit(child, timeoutMs) {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) return true;
		await delay(20);
	}
	return child.exitCode !== null || child.signalCode !== null;
}

function processAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error?.code === "EPERM") return true;
		if (error?.code === "ESRCH") return false;
		throw error;
	}
}

async function stopProcessGroup(child) {
	if (!child || child.pid === undefined) return true;
	if (child.exitCode === null && child.signalCode === null) {
		try {
			if (process.platform === "win32") child.kill("SIGTERM");
			else process.kill(-child.pid, "SIGTERM");
		} catch {}
	}
	if (!(await waitForExit(child, 3_000))) {
		try {
			if (process.platform === "win32") child.kill("SIGKILL");
			else process.kill(-child.pid, "SIGKILL");
		} catch {}
		await waitForExit(child, 2_000);
	}
	return !processAlive(child.pid);
}

async function startNginx({ root, name, profileInput, nginxBinary }) {
	const bundlePath = path.join(root, name);
	const profile = normalizeReverseProxyProfile(profileInput);
	writeNginxEdgeBundle(bundlePath, renderNginxMcpEdge(profile));
	const checked = checkNginxEdgeBundle(bundlePath, { nginxTest: true, nginxBinary });
	if (checked.status !== "pass") {
		throw new Error(`Nginx configuration failed validation: ${JSON.stringify(checked.errors)}`);
	}
	let stdout = "";
	let stderr = "";
	const child = spawn(nginxBinary, [
		"-p", `${bundlePath}${path.sep}`,
		"-c", path.join(bundlePath, "nginx.conf"),
		"-g", "daemon off; master_process off;",
	], {
		stdio: ["ignore", "pipe", "pipe"],
		detached: process.platform !== "win32",
		windowsHide: true,
	});
	child.stdout.on("data", (chunk) => { stdout = boundedAppend(stdout, chunk); });
	child.stderr.on("data", (chunk) => { stderr = boundedAppend(stderr, chunk); });
	try {
		await waitForPort(profile.listener.port, child);
	} catch (error) {
		await stopProcessGroup(child);
		throw new Error(`${boundedError(error)}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	}
	return Object.freeze({
		profile,
		child,
		bundlePath,
		logs: () => Object.freeze({ stdout, stderr }),
		stop: () => stopProcessGroup(child),
	});
}

function baseHeaders(port, overrides = {}) {
	return {
		Host: "localhost",
		Origin: `https://localhost:${port}`,
		Authorization: "Bearer proof-secret",
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		...overrides,
	};
}

function parseJson(response) {
	try {
		return JSON.parse(response.body);
	} catch {
		return null;
	}
}

function tlsRejected(response) {
	return response.error !== null || (response.status !== null && response.status >= 400);
}

function rawRequest(port, ca, headers) {
	return nginxRawTlsRequest({
		port,
		ca,
		requestBytes: `${headers.join("\r\n")}\r\n\r\n`,
	});
}

function safeScenarioDetails(value) {
	if (value === undefined || value === null) return null;
	const serialized = JSON.stringify(value);
	if (Buffer.byteLength(serialized, "utf8") > 16 * 1024) {
		throw new Error("scenario details exceeded the 16 KiB bound");
	}
	if (/Bearer[\t ]+[A-Za-z0-9._~+/-]+=*/iu.test(serialized)) {
		throw new Error("scenario details attempted to include a credential");
	}
	return value;
}

export async function runNginxReverseProxyProof({
	nginxBinary = "nginx",
	opensslBinary = "openssl",
} = {}) {
	const startedAt = new Date().toISOString();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-nginx-proof-"));
	if (process.platform !== "win32") fs.chmodSync(root, 0o711);
	const backends = [];
	const nginxInstances = [];
	const trackedPorts = new Set();
	const trackedSocketPaths = new Set();
	const scenarios = [];
	const failures = [];
	let tools = { nginx: "unavailable", openssl: "unavailable" };
	let fatalError = null;
	const requestCount = () => backends.reduce((total, backend) => total + backend.requests.length, 0);
	const record = async (id, operation) => {
		const before = requestCount();
		const started = performance.now();
		try {
			const details = safeScenarioDetails(await operation());
			const entry = Object.freeze({
				id,
				status: "pass",
				durationMs: performance.now() - started,
				backendDelta: requestCount() - before,
				details,
			});
			scenarios.push(entry);
			return entry;
		} catch (error) {
			const entry = Object.freeze({
				id,
				status: "failed",
				durationMs: performance.now() - started,
				backendDelta: requestCount() - before,
				error: boundedError(error),
			});
			scenarios.push(entry);
			failures.push(entry);
			return entry;
		}
	};

	try {
		tools = Object.freeze({
			nginx: toolVersion(nginxBinary, ["-v"]),
			openssl: toolVersion(opensslBinary, ["version"]),
		});
		const pki = generateNginxProofPki(path.join(root, "pki"), { openssl: opensslBinary });
		const serverCa = fs.readFileSync(pki.serverCa.certificate);
		const identities = Object.freeze({
			valid: Object.freeze({ cert: fs.readFileSync(pki.validClient.certificate), key: fs.readFileSync(pki.validClient.key) }),
			wrongEku: Object.freeze({ cert: fs.readFileSync(pki.wrongEkuClient.certificate), key: fs.readFileSync(pki.wrongEkuClient.key) }),
			revoked: Object.freeze({ cert: fs.readFileSync(pki.revokedClient.certificate), key: fs.readFileSync(pki.revokedClient.key) }),
			untrusted: Object.freeze({ cert: fs.readFileSync(pki.untrustedClient.certificate), key: fs.readFileSync(pki.untrustedClient.key) }),
		});

		const stableBackendPort = await freePort();
		trackedPorts.add(stableBackendPort);
		const stableBackend = await startNginxProofBackend({ port: stableBackendPort });
		backends.push(stableBackend);
		const stablePort = await freePort();
		trackedPorts.add(stablePort);
		const stable = await startNginx({
			root,
			name: "stable",
			nginxBinary,
			profileInput: {
				publicUrl: `https://localhost:${stablePort}/`,
				listenAddress: "127.0.0.1",
				upstreamUrl: `http://127.0.0.1:${stableBackendPort}/`,
				certificatePath: pki.server.certificate,
				certificateKeyPath: pki.server.key,
				exposeHealth: true,
				allowedClientCidrs: ["127.0.0.1/32"],
				oauth: {
					resource: `https://localhost:${stablePort}/mcp`,
					authorizationServers: ["https://auth.example.com/"],
					scopes: ["mcp.read", "mcp.write"],
				},
			},
		});
		nginxInstances.push(stable);
		const stableRequest = (options = {}) => nginxProofRequest({ port: stablePort, ca: serverCa, ...options });
		const jsonBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		const stableBackendCount = () => stableBackend.requests.length;

		await record("stable_missing_bearer_rejected", async () => {
			const before = stableBackendCount();
			const headers = baseHeaders(stablePort);
			delete headers.Authorization;
			const response = await stableRequest({ method: "POST", headers, body: jsonBody });
			assert.equal(response.status, 401);
			assert.equal(stableBackendCount(), before);
		});
		await record("stable_malformed_bearer_rejected", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort, { Authorization: "Basic opaque" }), body: jsonBody });
			assert.equal(response.status, 401);
			assert.equal(stableBackendCount(), before);
		});
		await record("stable_wrong_token_reaches_application_boundary", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort, { Authorization: "Bearer wrong-token" }), body: jsonBody });
			assert.equal(response.status, 401);
			assert.equal(stableBackendCount(), before + 1);
		});
		await record("stable_valid_post", async () => {
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort), body: jsonBody });
			assert.equal(response.status, 200);
			assert.equal(parseJson(response)?.ok, true);
			return { status: response.status };
		});
		await record("stable_bad_origin_rejected", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort, { Origin: "https://evil.example" }), body: jsonBody });
			assert.equal(response.status, 403);
			assert.equal(stableBackendCount(), before);
		});
		await record("stable_bad_content_type_rejected", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort, { "Content-Type": "text/plain" }), body: jsonBody });
			assert.equal(response.status, 415);
			assert.equal(stableBackendCount(), before);
		});
		await record("stable_bad_accept_rejected", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort, { Accept: "application/json" }), body: jsonBody });
			assert.equal(response.status, 406);
			assert.equal(stableBackendCount(), before);
		});
		await record("stable_unknown_method_rejected", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "PATCH", headers: baseHeaders(stablePort), body: jsonBody });
			assert.equal(response.status, 405);
			assert.match(String(response.headers.allow ?? ""), /GET/u);
			assert.equal(stableBackendCount(), before);
		});
		await record("stable_session_headers_forwarded", async () => {
			const response = await stableRequest({
				method: "POST",
				headers: baseHeaders(stablePort, { "Mcp-Session-Id": "session-proof", "Last-Event-ID": "event-proof" }),
				body: jsonBody,
			});
			const headers = parseJson(response)?.headers ?? {};
			assert.equal(headers["mcp-session-id"], "session-proof");
			assert.equal(headers["last-event-id"], "event-proof");
		});
		await record("stable_spoofed_identity_headers_cleared", async () => {
			const response = await stableRequest({
				method: "POST",
				headers: baseHeaders(stablePort, {
					Forwarded: "for=192.0.2.1;proto=http",
					"X-Forwarded-For": "192.0.2.2",
					"X-Remote-User": "admin",
					"X-Forwarded-Client-Cert": "forged",
					"X-SSL-Client-Subject": "forged",
					"X-Request-Id": "attacker-controlled",
					Cookie: "opaque-cookie",
					"Proxy-Authorization": "Basic opaque",
				}),
				body: jsonBody,
			});
			const headers = parseJson(response)?.headers ?? {};
			assert.equal(headers.forwarded, undefined);
			assert.equal(headers["x-remote-user"], undefined);
			assert.equal(headers["x-forwarded-client-cert"], undefined);
			assert.equal(headers["x-ssl-client-subject"], undefined);
			assert.equal(headers.cookie, undefined);
			assert.equal(headers["proxy-authorization"], undefined);
			assert.equal(headers["x-forwarded-for"], "127.0.0.1");
			assert.notEqual(headers["x-request-id"], "attacker-controlled");
		});
		await record("stable_streaming_is_unbuffered", async () => {
			const response = await stableRequest({
				method: "POST",
				headers: baseHeaders(stablePort, { "X-Proof-Mode": "stream" }),
				body: jsonBody,
				timeoutMs: 3_000,
			});
			assert.equal(response.status, 200);
			assert.match(response.body, /data: first/u);
			assert.match(response.body, /data: final/u);
			assert.ok(response.firstChunkMs !== null);
			assert.ok(response.durationMs - response.firstChunkMs >= 100, `stream gap was ${response.durationMs - response.firstChunkMs}ms`);
			return { firstChunkMs: response.firstChunkMs, durationMs: response.durationMs };
		});
		await record("stable_upstream_failure_is_not_retried", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({
				method: "POST",
				headers: baseHeaders(stablePort, { "X-Proof-Mode": "close" }),
				body: jsonBody,
			});
			assert.equal(response.status, 502);
			assert.equal(stableBackendCount(), before + 1);
			return { status: response.status };
		});
		await record("stable_client_abort_propagated", async () => {
			const beforeClosed = stableBackend.closedResponses.length;
			const response = await stableRequest({
				method: "POST",
				headers: baseHeaders(stablePort, { "X-Proof-Mode": "hold" }),
				body: jsonBody,
				abortAfterMs: 100,
				timeoutMs: 2_000,
			});
			assert.notEqual(response.error, null);
			await waitUntil(() => stableBackend.closedResponses.length === beforeClosed + 1, 2_000, "upstream response close after client abort");
		});
		await record("oauth_metadata_is_public_and_deterministic", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "GET", path: "/.well-known/oauth-protected-resource", headers: { Host: "localhost" } });
			assert.equal(response.status, 200);
			const payload = parseJson(response);
			assert.equal(payload?.resource, `https://localhost:${stablePort}/mcp`);
			assert.deepEqual(payload?.authorization_servers, ["https://auth.example.com/"]);
			assert.deepEqual(payload?.scopes_supported, ["mcp.read", "mcp.write"]);
			assert.equal(stableBackendCount(), before);
		});
		await record("host_mismatch_rejected", async () => {
			const before = stableBackendCount();
			const response = await stableRequest({ method: "POST", headers: baseHeaders(stablePort, { Host: "evil.example" }), body: jsonBody });
			assert.equal(response.status, 421);
			assert.equal(stableBackendCount(), before);
		});
		await record("parser_duplicate_content_length_rejected", async () => {
			const before = stableBackendCount();
			const response = await rawRequest(stablePort, serverCa, [
				"POST /mcp HTTP/1.1",
				"Host: localhost",
				`Origin: https://localhost:${stablePort}`,
				"Authorization: Bearer proof-secret",
				"Content-Type: application/json",
				"Accept: application/json, text/event-stream",
				"Content-Length: 0",
				"Content-Length: 1",
				"Connection: close",
			]);
			assert.equal(response.status, 400);
			assert.equal(stableBackendCount(), before);
		});
		await record("parser_transfer_encoding_conflict_rejected", async () => {
			const before = stableBackendCount();
			const response = await rawRequest(stablePort, serverCa, [
				"POST /mcp HTTP/1.1",
				"Host: localhost",
				`Origin: https://localhost:${stablePort}`,
				"Authorization: Bearer proof-secret",
				"Content-Type: application/json",
				"Accept: application/json, text/event-stream",
				"Content-Length: 0",
				"Transfer-Encoding: chunked",
				"Connection: close",
			]);
			assert.equal(response.status, 400);
			assert.equal(stableBackendCount(), before);
		});
		assert.equal(await stable.stop(), true);

		const previewPort = await freePort();
		trackedPorts.add(previewPort);
		const preview = await startNginx({
			root,
			name: "preview",
			nginxBinary,
			profileInput: {
				publicUrl: `https://localhost:${previewPort}/`,
				listenAddress: "127.0.0.1",
				upstreamUrl: `http://127.0.0.1:${stableBackendPort}/`,
				certificatePath: pki.server.certificate,
				certificateKeyPath: pki.server.key,
				protocolEra: "preview-2026-07-28",
			},
		});
		nginxInstances.push(preview);
		const previewRequest = (options = {}) => nginxProofRequest({ port: previewPort, ca: serverCa, ...options });
		const previewHeaders = (overrides = {}) => baseHeaders(previewPort, {
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": "server/discover",
			...overrides,
		});
		await record("preview_get_rejected", async () => {
			const response = await previewRequest({ method: "GET", headers: previewHeaders() });
			assert.equal(response.status, 405);
		});
		await record("preview_missing_standard_headers_rejected", async () => {
			const response = await previewRequest({ method: "POST", headers: baseHeaders(previewPort), body: jsonBody });
			assert.equal(response.status, 400);
		});
		await record("preview_named_method_requires_name", async () => {
			const response = await previewRequest({
				method: "POST",
				headers: previewHeaders({ "Mcp-Method": "tools/call" }),
				body: jsonBody,
			});
			assert.equal(response.status, 400);
		});
		await record("preview_valid_post", async () => {
			const response = await previewRequest({ method: "POST", headers: previewHeaders(), body: jsonBody });
			assert.equal(response.status, 200);
			const headers = parseJson(response)?.headers ?? {};
			assert.equal(headers["mcp-protocol-version"], "2026-07-28");
			assert.equal(headers["mcp-method"], "server/discover");
		});
		await record("preview_session_headers_stripped", async () => {
			const response = await previewRequest({
				method: "POST",
				headers: previewHeaders({ "Mcp-Session-Id": "must-not-pass", "Last-Event-ID": "must-not-pass" }),
				body: jsonBody,
			});
			const headers = parseJson(response)?.headers ?? {};
			assert.equal(headers["mcp-session-id"], undefined);
			assert.equal(headers["last-event-id"], undefined);
		});
		assert.equal(await preview.stop(), true);

		const mtlsBackendPort = await freePort();
		trackedPorts.add(mtlsBackendPort);
		const mtlsBackend = await startNginxProofBackend({ port: mtlsBackendPort });
		backends.push(mtlsBackend);
		const mtlsPort = await freePort();
		trackedPorts.add(mtlsPort);
		const mtls = await startNginx({
			root,
			name: "mtls",
			nginxBinary,
			profileInput: {
				publicUrl: `https://localhost:${mtlsPort}/`,
				listenAddress: "127.0.0.1",
				upstreamUrl: `http://127.0.0.1:${mtlsBackendPort}/`,
				certificatePath: pki.server.certificate,
				certificateKeyPath: pki.server.key,
				clientCaPath: pki.clientCa.certificate,
				clientCrlPath: pki.clientCrl,
				exposeHealth: true,
			},
		});
		nginxInstances.push(mtls);
		const mtlsRequest = (identity, options = {}) => nginxProofRequest({ port: mtlsPort, ca: serverCa, ...identity, ...options });
		const mtlsBackendCount = () => mtlsBackend.requests.length;
		await record("mtls_missing_client_rejected", async () => {
			const before = mtlsBackendCount();
			const response = await mtlsRequest({}, { method: "POST", headers: baseHeaders(mtlsPort), body: jsonBody });
			assert.equal(tlsRejected(response), true);
			assert.equal(mtlsBackendCount(), before);
		});
		await record("mtls_untrusted_client_rejected", async () => {
			const before = mtlsBackendCount();
			const response = await mtlsRequest(identities.untrusted, { method: "POST", headers: baseHeaders(mtlsPort), body: jsonBody });
			assert.equal(tlsRejected(response), true);
			assert.equal(mtlsBackendCount(), before);
		});
		await record("mtls_wrong_eku_rejected", async () => {
			const before = mtlsBackendCount();
			const response = await mtlsRequest(identities.wrongEku, { method: "POST", headers: baseHeaders(mtlsPort), body: jsonBody });
			assert.equal(tlsRejected(response), true);
			assert.equal(mtlsBackendCount(), before);
		});
		await record("mtls_revoked_client_rejected", async () => {
			const before = mtlsBackendCount();
			const response = await mtlsRequest(identities.revoked, { method: "POST", headers: baseHeaders(mtlsPort), body: jsonBody });
			assert.equal(tlsRejected(response), true);
			assert.equal(mtlsBackendCount(), before);
		});
		await record("mtls_valid_client_accepted", async () => {
			const response = await mtlsRequest(identities.valid, { method: "POST", headers: baseHeaders(mtlsPort), body: jsonBody });
			assert.equal(response.status, 200);
			const headers = parseJson(response)?.headers ?? {};
			for (const name of ["x-ssl-client-verify", "x-forwarded-client-cert", "x-client-cert", "remote-user", "x-remote-user"]) {
				assert.equal(headers[name], undefined);
			}
		});
		await record("mtls_bearer_still_required", async () => {
			const before = mtlsBackendCount();
			const headers = baseHeaders(mtlsPort);
			delete headers.Authorization;
			const response = await mtlsRequest(identities.valid, { method: "POST", headers, body: jsonBody });
			assert.equal(response.status, 401);
			assert.equal(mtlsBackendCount(), before);
		});
		await record("mtls_health_requires_client_certificate", async () => {
			const before = mtlsBackendCount();
			const response = await mtlsRequest({}, { method: "GET", path: "/healthz", headers: { Host: "localhost" } });
			assert.equal(tlsRejected(response), true);
			assert.equal(mtlsBackendCount(), before);
		});
		await record("mtls_health_omits_application_credential", async () => {
			const response = await mtlsRequest(identities.valid, {
				method: "GET",
				path: "/healthz",
				headers: { Host: "localhost", Authorization: "Bearer must-not-forward" },
			});
			assert.equal(response.status, 200);
			assert.equal(parseJson(response)?.authorization, null);
		});
		assert.equal(await mtls.stop(), true);

		const socketPath = path.join(root, "backend.sock");
		trackedSocketPaths.add(socketPath);
		const unixBackend = await startNginxProofBackend({ socketPath });
		if (process.platform !== "win32") fs.chmodSync(socketPath, 0o666);
		backends.push(unixBackend);
		const unixPort = await freePort();
		trackedPorts.add(unixPort);
		const unixNginx = await startNginx({
			root,
			name: "unix",
			nginxBinary,
			profileInput: {
				publicUrl: `https://localhost:${unixPort}/`,
				listenAddress: "127.0.0.1",
				upstreamSocketPath: socketPath,
				certificatePath: pki.server.certificate,
				certificateKeyPath: pki.server.key,
			},
		});
		nginxInstances.push(unixNginx);
		await record("unix_socket_upstream_works", async () => {
			const response = await nginxProofRequest({
				port: unixPort,
				ca: serverCa,
				method: "POST",
				headers: baseHeaders(unixPort),
				body: jsonBody,
			});
			assert.equal(response.status, 200);
		});
		assert.equal(await unixNginx.stop(), true);
	} catch (error) {
		fatalError = boundedError(error);
	} finally {
		for (const instance of nginxInstances) {
			try { await instance.stop(); } catch {}
		}
		for (const backend of backends) {
			if (backend.server.listening) {
				try { await backend.close(); } catch {}
			}
		}
	}

	const remainingPids = nginxInstances
		.map((instance) => instance.child.pid)
		.filter((pid) => processAlive(pid));
	const remainingSockets = [];
	for (const port of trackedPorts) {
		if (await socketAcceptsConnections(port)) remainingSockets.push(`tcp:127.0.0.1:${port}`);
	}
	for (const socketPath of trackedSocketPaths) {
		if (fs.existsSync(socketPath)) remainingSockets.push("unix:proof-backend.sock");
	}
	try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
	const remainingPaths = fs.existsSync(root) ? ["proof-root"] : [];
	const cleanup = Object.freeze({
		status: remainingPids.length === 0 && remainingSockets.length === 0 && remainingPaths.length === 0 ? "verified" : "failed",
		remainingPids: Object.freeze(remainingPids),
		remainingSockets: Object.freeze(remainingSockets),
		remainingPaths: Object.freeze(remainingPaths),
	});
	const completedAt = new Date().toISOString();
	let status = fatalError === null
		&& failures.length === 0
		&& scenarios.length === NGINX_EDGE_REQUIRED_SCENARIOS.length
		&& cleanup.status === "verified"
		? "pass"
		: "failed";
	let receipt = {
		schema: RECEIPT_SCHEMA,
		status,
		startedAt,
		completedAt,
		tools,
		protocolEras: Object.freeze(["stable-2025-11-25", "preview-2026-07-28"]),
		scenarios: Object.freeze(scenarios),
		summary: Object.freeze({
			total: scenarios.length,
			passed: scenarios.filter((entry) => entry.status === "pass").length,
			failed: failures.length,
		}),
		cleanup,
	};
	if (fatalError !== null) receipt.fatalError = fatalError;
	const validationErrors = validateNginxEdgeProofReceipt(receipt);
	if (validationErrors.length > 0) {
		status = "failed";
		receipt = { ...receipt, status, validationErrors: Object.freeze(validationErrors) };
	}
	return Object.freeze(receipt);
}
