import assert from "node:assert/strict";
import test from "node:test";

import {
	ReverseProxyProfileError,
	normalizeReverseProxyProfile,
} from "../../scripts/lib/reverse-proxy-profile.mjs";

const baseInput = Object.freeze({
	publicUrl: "https://mcp.example.com/",
	upstreamUrl: "http://127.0.0.1:39022/",
	certificatePath: "/etc/nginx/tls/fullchain.pem",
	certificateKeyPath: "/etc/nginx/tls/privkey.pem",
});

function profile(overrides = {}) {
	return normalizeReverseProxyProfile({ ...baseInput, ...overrides });
}

function assertProfileError(fn, code) {
	assert.throws(fn, (error) => {
		assert.ok(error instanceof ReverseProxyProfileError);
		assert.equal(error.code, code);
		return true;
	});
}

test("profile defaults to the stable stateful MCP edge and is deeply immutable", () => {
	const result = profile();
	assert.equal(result.schema, "mcpace.reverseProxyProfile.v2");
	assert.deepEqual(result.public, {
		origin: "https://mcp.example.com",
		host: "mcp.example.com",
		port: 443,
	});
	assert.deepEqual(result.listener, { address: "127.0.0.1", port: 443 });
	assert.deepEqual(result.upstream, {
		kind: "tcp",
		origin: "http://127.0.0.1:39022",
	});
	assert.deepEqual(result.paths, {
		mcp: "/mcp",
		health: "/healthz",
		exposeHealth: false,
	});
	assert.deepEqual(result.protocol, {
		era: "stable-2025-11-25",
		version: "2025-11-25",
		allowedMethods: ["GET", "POST", "DELETE"],
		requireStandardHeaders: false,
		forwardSessionHeaders: true,
	});
	assert.deepEqual(result.deployment, {
		mode: "direct-edge",
		trustedProxyCidrs: [],
		realIpHeader: null,
	});
	assert.deepEqual(result.tls.clientAuthentication, {
		mode: "none",
		certificateAuthorityPath: null,
		certificateRevocationListPath: null,
		verifyDepth: 2,
		ocsp: { enabled: false, resolver: null, responder: null },
	});
	assert.deepEqual(result.security, { requireBearer: true });
	assert.deepEqual(result.origins, {
		allowMissing: true,
		allowed: ["https://mcp.example.com"],
	});
	assert.deepEqual(result.authorization, { mode: "bearer", metadata: null });
	assert.deepEqual(result.observability, { enabled: false, accessLogPath: null, errorLogPath: null });
	assert.equal(result.tls.earlyData, false);
	assert.deepEqual(result.tls.protocols, ["TLSv1.2", "TLSv1.3"]);
	assert.equal(Object.isFrozen(result), true);
	assert.equal(Object.isFrozen(result.protocol), true);
	assert.equal(Object.isFrozen(result.protocol.allowedMethods), true);
	assert.throws(() => result.protocol.allowedMethods.push("PATCH"), TypeError);
});

test("preview protocol is explicit, stateless, and POST-only", () => {
	const result = profile({ protocolEra: "preview-2026-07-28" });
	assert.deepEqual(result.protocol, {
		era: "preview-2026-07-28",
		version: "2026-07-28",
		allowedMethods: ["POST"],
		requireStandardHeaders: true,
		forwardSessionHeaders: false,
	});
	assertProfileError(
		() => profile({ protocolEra: "latest" }),
		"INVALID_PROTOCOL_ERA",
	);
});

test("profile options are strict data objects and never execute accessors", () => {
	let getterCalls = 0;
	const input = { ...baseInput };
	Object.defineProperty(input, "protocolEra", {
		enumerable: true,
		get() {
			getterCalls += 1;
			return "stable-2025-11-25";
		},
	});
	assertProfileError(() => normalizeReverseProxyProfile(input), "ACCESSOR_PROPERTY");
	assert.equal(getterCalls, 0);
	assertProfileError(() => profile({ unknownOption: true }), "UNKNOWN_OPTION");
	const withSymbol = { ...baseInput, [Symbol("hidden")]: true };
	assertProfileError(() => normalizeReverseProxyProfile(withSymbol), "SYMBOL_KEY");
	assertProfileError(
		() => normalizeReverseProxyProfile(Object.assign(Object.create({ inherited: true }), baseInput)),
		"INVALID_OPTIONS",
	);
});

test("public URL is an HTTPS origin without credentials, query, fragment, or path", () => {
	for (const publicUrl of [
		"http://mcp.example.com/",
		"https://user:mypass@mcp.example.com/",
		"https://mcp.example.com/mcp",
		"https://mcp.example.com/?debug=1",
		"https://mcp.example.com/#fragment",
	]) {
		assertProfileError(() => profile({ publicUrl }), "INVALID_PUBLIC_URL");
	}
	assert.equal(profile({ publicUrl: "https://mcp.example.com:8443/" }).public.port, 8443);
});

test("upstream is exactly one local TCP origin or one absolute Unix socket", () => {
	assertProfileError(
		() => profile({ upstreamUrl: undefined }),
		"INVALID_UPSTREAM",
	);
	assertProfileError(
		() => profile({ upstreamSocketPath: "/run/mcpace.sock" }),
		"INVALID_UPSTREAM",
	);
	assertProfileError(
		() => profile({ upstreamUrl: "https://127.0.0.1:39022/" }),
		"INVALID_UPSTREAM_URL",
	);
	assertProfileError(
		() => profile({ upstreamUrl: "http://192.168.1.10:39022/" }),
		"INVALID_UPSTREAM_URL",
	);
	assertProfileError(
		() => profile({ upstreamUrl: "http://127.0.0.1:39022/mcp" }),
		"INVALID_UPSTREAM_URL",
	);
	const unix = profile({ upstreamUrl: undefined, upstreamSocketPath: "/run/mcpace/mcpace.sock" });
	assert.deepEqual(unix.upstream, {
		kind: "unix",
		socketPath: "/run/mcpace/mcpace.sock",
	});
});

test("filesystem references are absolute and reject Nginx metacharacter injection", () => {
	for (const [key, value] of [
		["certificatePath", "relative.pem"],
		["certificateKeyPath", "/tmp/key.pem; include /tmp/evil"],
		["clientCaPath", "/tmp/ca\nssl_verify_client off"],
		["upstreamSocketPath", "/run/mcpace/$variable.sock"],
	]) {
		assertProfileError(
			() => profile({ upstreamUrl: key === "upstreamSocketPath" ? undefined : baseInput.upstreamUrl, [key]: value }),
			"INVALID_PATH",
		);
	}
});

test("mTLS is disabled or required and CRL requires a client CA", () => {
	const required = profile({
		clientCaPath: "/etc/nginx/mcpace/client-ca.pem",
		clientCrlPath: "/etc/nginx/mcpace/client-ca.crl",
		clientVerifyDepth: 3,
	});
	assert.deepEqual(required.tls.clientAuthentication, {
		mode: "required",
		certificateAuthorityPath: "/etc/nginx/mcpace/client-ca.pem",
		certificateRevocationListPath: "/etc/nginx/mcpace/client-ca.crl",
		verifyDepth: 3,
		ocsp: { enabled: false, resolver: null, responder: null },
	});
	assertProfileError(() => profile({ clientVerifyDepth: 3 }), "INVALID_MTLS_POLICY");
	assertProfileError(
		() => profile({ clientCrlPath: "/etc/nginx/client.crl" }),
		"INVALID_MTLS_POLICY",
	);
	for (const clientVerifyDepth of [0, -1, 11, 1.5, Number.NaN]) {
		assertProfileError(
			() => profile({ clientCaPath: "/etc/nginx/client-ca.pem", clientVerifyDepth }),
			"INVALID_MTLS_POLICY",
		);
	}
});

test("trusted intermediary modes require exact bounded CIDRs", () => {
	assertProfileError(
		() => profile({ deploymentMode: "trusted-l4" }),
		"INVALID_DEPLOYMENT",
	);
	assertProfileError(
		() => profile({ deploymentMode: "trusted-l7", trustedProxyCidrs: [] }),
		"INVALID_DEPLOYMENT",
	);
	assertProfileError(
		() => profile({ trustedProxyCidrs: ["10.0.0.0/8"] }),
		"INVALID_DEPLOYMENT",
	);
	assertProfileError(
		() => profile({ deploymentMode: "trusted-l4", trustedProxyCidrs: ["10.0.0.0/33"] }),
		"INVALID_CIDR",
	);
	const l4 = profile({
		deploymentMode: "trusted-l4",
		trustedProxyCidrs: ["10.0.0.0/8", "2001:db8::/32"],
	});
	assert.deepEqual(l4.deployment, {
		mode: "trusted-l4",
		trustedProxyCidrs: ["10.0.0.0/8", "2001:db8::/32"],
		realIpHeader: "proxy_protocol",
	});
});

test("trusted L7 accepts only a fixed real-IP header allowlist", () => {
	const result = profile({
		deploymentMode: "trusted-l7",
		trustedProxyCidrs: ["10.10.0.0/16"],
		realIpHeader: "CF-Connecting-IP",
	});
	assert.deepEqual(result.deployment, {
		mode: "trusted-l7",
		trustedProxyCidrs: ["10.10.0.0/16"],
		realIpHeader: "CF-Connecting-IP",
	});
	assertProfileError(
		() => profile({
			deploymentMode: "trusted-l7",
			trustedProxyCidrs: ["10.10.0.0/16"],
			realIpHeader: "X-Custom-Identity",
		}),
		"INVALID_REAL_IP_HEADER",
	);
});

test("body, timeout, connection, and rate admission limits are bounded", () => {
	const result = profile({
		maxBodyBytes: 4_194_304,
		connectTimeoutMs: 7_000,
		sendTimeoutMs: 120_000,
		readTimeoutMs: 180_000,
		connectionLimit: { global: 500, perClient: 20, zoneSizeMb: 16, dryRun: true },
		requestRateLimit: { ratePerSecond: 25, burst: 50, zoneSizeMb: 8, dryRun: false },
	});
	assert.deepEqual(result.limits, {
		maxBodyBytes: 4_194_304,
		connectTimeoutMs: 7_000,
		sendTimeoutMs: 120_000,
		readTimeoutMs: 180_000,
	});
	assert.deepEqual(result.admission.connections, {
		enabled: true,
		global: 500,
		perClient: 20,
		zoneSizeMb: 16,
		dryRun: true,
	});
	assert.deepEqual(result.admission.requests, {
		enabled: true,
		ratePerSecond: 25,
		burst: 50,
		zoneSizeMb: 8,
		dryRun: false,
	});
	for (const overrides of [
		{ maxBodyBytes: 0 },
		{ connectTimeoutMs: 0 },
		{ readTimeoutMs: 3_600_001 },
		{ connectionLimit: { global: 0, perClient: 1 } },
		{ requestRateLimit: { ratePerSecond: 1, burst: -1 } },
	]) {
		assertProfileError(() => profile(overrides), "INVALID_LIMIT");
	}
});

test("nested policy objects are strict and are copied before freezing", () => {
	let calls = 0;
	const connectionLimit = { global: 100, perClient: 5, dryRun: true };
	Object.defineProperty(connectionLimit, "zoneSizeMb", {
		enumerable: true,
		get() {
			calls += 1;
			return 10;
		},
	});
	assertProfileError(() => profile({ connectionLimit }), "ACCESSOR_PROPERTY");
	assert.equal(calls, 0);

	const cidrs = ["10.0.0.0/8"];
	const result = profile({ deploymentMode: "trusted-l4", trustedProxyCidrs: cidrs });
	cidrs[0] = "192.168.0.0/16";
	assert.deepEqual(result.deployment.trustedProxyCidrs, ["10.0.0.0/8"]);
	assert.equal(Object.isFrozen(result.deployment.trustedProxyCidrs), true);
});

test("MCP and health paths are exact normalized endpoint paths", () => {
	const result = profile({ mcpPath: "/gateway/mcp", exposeHealth: true, healthPath: "/ready" });
	assert.deepEqual(result.paths, {
		mcp: "/gateway/mcp",
		health: "/ready",
		exposeHealth: true,
	});
	for (const mcpPath of ["mcp", "/", "/mcp/", "/mcp?x=1", "/mcp;deny all"] ) {
		assertProfileError(() => profile({ mcpPath }), "INVALID_ENDPOINT_PATH");
	}
	assertProfileError(
		() => profile({ exposeHealth: true, healthPath: "/mcp" }),
		"INVALID_ENDPOINT_PATH",
	);
});

test("Origin policy defaults to the public origin and accepts only strict HTTPS origins", () => {
	assert.deepEqual(profile().origins, {
		allowMissing: true,
		allowed: ["https://mcp.example.com"],
	});
	const custom = profile({
		allowedOrigins: ["https://app.example.com/", "https://admin.example.com:8443/"],
	});
	assert.deepEqual(custom.origins, {
		allowMissing: true,
		allowed: ["https://app.example.com", "https://admin.example.com:8443"],
	});
	for (const allowedOrigins of [
		[],
		["http://app.example.com/"],
		["https://user@app.example.com/"],
		["https://app.example.com/path"],
		["https://app.example.com/", "https://app.example.com/"],
	]) {
		assertProfileError(() => profile({ allowedOrigins }), "INVALID_ORIGIN_POLICY");
	}
});


test("listener, client CIDR admission, and allowed origins are explicit and bounded", () => {
	const result = profile({
		listenAddress: "0.0.0.0",
		allowedClientCidrs: ["203.0.113.0/24", "2001:db8:1::/48"],
		allowedOrigins: ["https://console.example.com", "https://mcp.example.com"],
	});
	assert.deepEqual(result.listener, { address: "0.0.0.0", port: 443 });
	assert.deepEqual(result.admission.clientCidrs, ["203.0.113.0/24", "2001:db8:1::/48"]);
	assert.deepEqual(result.origins.allowed, ["https://console.example.com", "https://mcp.example.com"]);
	assertProfileError(() => profile({ listenAddress: "example.com" }), "INVALID_LISTEN_ADDRESS");
	assertProfileError(() => profile({ allowedClientCidrs: ["203.0.113.0/99"] }), "INVALID_CIDR");
	assertProfileError(() => profile({ allowedOrigins: ["http://console.example.com"] }), "INVALID_ORIGIN_POLICY");
});

test("OAuth protected-resource metadata is canonical, HTTPS-only, and immutable", () => {
	const result = profile({
		oauth: {
			resource: "https://mcp.example.com/mcp",
			authorizationServers: ["https://auth.example.com", "https://backup.example.com/"],
			scopes: ["mcp.read", "mcp.write"],
		},
	});
	assert.deepEqual(result.authorization, {
		mode: "bearer",
		metadata: {
			path: "/.well-known/oauth-protected-resource",
			resource: "https://mcp.example.com/mcp",
			authorizationServers: ["https://auth.example.com/", "https://backup.example.com/"],
			scopes: ["mcp.read", "mcp.write"],
		},
	});
	assert.equal(Object.isFrozen(result.authorization.metadata.authorizationServers), true);
	assertProfileError(() => profile({ oauth: { resource: "http://mcp.example.com/mcp", authorizationServers: ["https://auth.example.com"] } }), "INVALID_OAUTH_METADATA");
	assertProfileError(() => profile({ oauth: { resource: "https://mcp.example.com/mcp", authorizationServers: [] } }), "INVALID_OAUTH_METADATA");
	assertProfileError(() => profile({ oauth: { resource: "https://mcp.example.com/mcp", authorizationServers: ["https://auth.example.com"], scopes: ["bad scope"] } }), "INVALID_OAUTH_METADATA");
});

test("client OCSP requires mTLS and a bounded resolver configuration", () => {
	const result = profile({
		clientCaPath: "/etc/nginx/mcpace/client-ca.pem",
		clientOcsp: {
			enabled: true,
			resolver: "1.1.1.1",
			responder: "http://ocsp.example.com/",
		},
	});
	assert.deepEqual(result.tls.clientAuthentication.ocsp, {
		enabled: true,
		resolver: "1.1.1.1",
		responder: "http://ocsp.example.com/",
	});
	assertProfileError(() => profile({ clientOcsp: { enabled: true, resolver: "1.1.1.1" } }), "INVALID_MTLS_POLICY");
	assertProfileError(() => profile({ clientCaPath: "/etc/nginx/client-ca.pem", clientOcsp: { enabled: true } }), "INVALID_OCSP_POLICY");
	assertProfileError(() => profile({ clientCaPath: "/etc/nginx/client-ca.pem", clientOcsp: { enabled: true, resolver: "bad resolver" } }), "INVALID_OCSP_POLICY");
});

test("observability paths are absolute and receipts never need secret values", () => {
	const result = profile({
		observability: {
			accessLogPath: "/var/log/nginx/mcpace-access.log",
			errorLogPath: "/var/log/nginx/mcpace-error.log",
		},
	});
	assert.deepEqual(result.observability, {
		enabled: true,
		accessLogPath: "/var/log/nginx/mcpace-access.log",
		errorLogPath: "/var/log/nginx/mcpace-error.log",
	});
	assertProfileError(() => profile({ observability: { accessLogPath: "relative.log", errorLogPath: "/tmp/error.log" } }), "INVALID_PATH");
});
