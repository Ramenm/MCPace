import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { normalizeReverseProxyProfile } from "../../scripts/lib/reverse-proxy-profile.mjs";
import { renderNginxMcpEdge } from "../../scripts/lib/nginx-mcpace-renderer.mjs";

const base = Object.freeze({
	publicUrl: "https://mcp.example.com/",
	upstreamUrl: "http://127.0.0.1:39022/",
	certificatePath: "/etc/nginx/tls/fullchain.pem",
	certificateKeyPath: "/etc/nginx/tls/privkey.pem",
});

function render(overrides = {}) {
	return renderNginxMcpEdge(normalizeReverseProxyProfile({ ...base, ...overrides }));
}

function sha256(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

test("stable renderer is deterministic, streaming-safe, non-retrying, and origin protected", () => {
	const first = render();
	const second = render();
	assert.equal(first.config, second.config);
	assert.deepEqual(first.receipt, second.receipt);
	assert.equal(first.receipt.schema, "mcpace.nginxEdgeReceipt.v1");
	assert.equal(first.receipt.configSha256, sha256(first.config));
	assert.equal(first.receipt.protocolEra, "stable-2025-11-25");
	assert.equal(first.receipt.clientCertificateRequired, false);
	assert.match(first.config, /ssl_protocols TLSv1\.2 TLSv1\.3;/u);
	assert.match(first.config, /ssl_early_data off;/u);
	assert.match(first.config, /ssl_session_tickets off;/u);
	assert.match(first.config, /ssl_reject_handshake on;/u);
	assert.match(first.config, /server_name _;[\s\S]*?return 421;/u);
	assert.match(first.config, /proxy_buffering off;/u);
	assert.match(first.config, /proxy_request_buffering off;/u);
	assert.match(first.config, /proxy_cache off;/u);
	assert.match(first.config, /proxy_next_upstream off;/u);
	assert.match(first.config, /proxy_ignore_client_abort off;/u);
	assert.match(first.config, /gzip off;/u);
	assert.match(first.config, /map \$http_origin \$mcpace_origin_ok/u);
	assert.match(first.config, /"https:\/\/mcp\.example\.com" 1;/u);
	assert.match(first.config, /if \(\$mcpace_origin_ok = 0\) \{ return 403; \}/u);
	assert.match(first.config, /GET 1;/u);
	assert.match(first.config, /POST 1;/u);
	assert.match(first.config, /DELETE 1;/u);
	assert.match(first.config, /add_header Allow \$mcpace_allow_header always;/u);
	assert.match(first.config, /proxy_pass http:\/\/127\.0\.0\.1:39022;/u);
});

test("stable POST and GET enforce MCP media negotiation without deep body inspection", () => {
	const { config } = render();
	assert.match(config, /map "\$request_method:\$http_content_type" \$mcpace_content_type_ok/u);
	assert.match(config, /POST:application\/json/u);
	assert.match(config, /if \(\$mcpace_content_type_ok = 0\) \{ return 415; \}/u);
	assert.match(config, /map "\$request_method:\$http_accept" \$mcpace_accept_ok/u);
	assert.match(config, /text\/event-stream/u);
	assert.match(config, /application\/json/u);
	assert.match(config, /if \(\$mcpace_accept_ok = 0\) \{ return 406; \}/u);
	assert.doesNotMatch(config, /Mcp-Method "";/u);
	assert.doesNotMatch(config, /Mcp-Session-Id "";/u);
});

test("Nginx map regular-expression keys preserve anchors and safely quote semicolons", () => {
	const { config } = render();
	const contentRule = config.split("\n").find((line) => line.includes("POST:application/json"));
	const bearerRule = config.split("\n").find((line) => line.includes("Bearer[[:space:]]"));
	assert.equal(contentRule?.trim(), '"~*^POST:application/json(?:[[:space:]]*;.*)?$" 1;');
	assert.equal(bearerRule?.trim(), "~^Bearer[[:space:]]+[A-Za-z0-9._~+/-]+=*$ 1;");
	assert.doesNotMatch(config, /\\\$/u);
});

test("preview renderer requires standardized headers and clears stateful session headers", () => {
	const { config, receipt } = render({ protocolEra: "preview-2026-07-28" });
	assert.equal(receipt.protocolVersion, "2026-07-28");
	assert.equal(receipt.sessionHeadersForwarded, false);
	assert.match(config, /map "\$request_method:\$http_mcp_protocol_version:\$http_mcp_method:\$http_mcp_name" \$mcpace_standard_headers_ok/u);
	assert.match(config, /2026-07-28/u);
	assert.match(config, /if \(\$mcpace_standard_headers_ok = 0\) \{ return 400; \}/u);
	assert.match(config, /proxy_set_header Mcp-Session-Id "";/u);
	assert.match(config, /proxy_set_header Last-Event-ID "";/u);
	assert.doesNotMatch(config, /^\s*DELETE 1;$/mu);
	assert.match(config, /default "POST";/u);
});

test("renderer requires Bearer syntax while leaving token value validation to MCPace", () => {
	const { config, receipt } = render();
	assert.match(config, /map \$http_authorization \$mcpace_bearer_syntax_ok/u);
	assert.match(config, /~\^Bearer/u);
	assert.match(config, /if \(\$mcpace_bearer_syntax_ok = 0\) \{ return 401; \}/u);
	assert.match(config, /WWW-Authenticate/u);
	assert.match(config, /proxy_set_header Authorization \$http_authorization;/u);
	assert.equal(receipt.applicationTokenValidatedByProxy, false);
	assert.equal(JSON.stringify(receipt).includes("Bearer "), false);
});

test("spoofable proxy, remote-user, cookie, request-id, and certificate headers are cleared", () => {
	const { config } = render();
	for (const header of [
		"Forwarded",

		"Proxy-Authorization",
		"Cookie",

		"Remote-User",
		"X-Remote-User",
		"X-Forwarded-Client-Cert",
		"X-Client-Cert",
		"X-SSL-Client-Verify",
		"SSL-Client-Cert",
		"Early-Data",
	]) {
		assert.match(config, new RegExp(`proxy_set_header ${header.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} "";`, "u"));
	}
	assert.match(config, /proxy_set_header X-Request-Id \$request_id;/u);
	assert.match(config, /proxy_set_header X-Forwarded-For \$remote_addr;/u);
	assert.match(config, /proxy_set_header X-Forwarded-Host \$host;/u);
	assert.match(config, /proxy_set_header X-Forwarded-Proto "https";/u);
	assert.match(config, /proxy_set_header X-Real-IP \$remote_addr;/u);
	assert.doesNotMatch(config, /\$ssl_client_(?:s_dn|i_dn|serial|fingerprint|cert)/u);
});

test("required mTLS and CRL exist only on the named public server", () => {
	const { config, receipt } = render({
		clientCaPath: "/etc/nginx/mcpace/client-ca.pem",
		clientCrlPath: "/etc/nginx/mcpace/client-ca.crl",
		clientVerifyDepth: 3,
	});
	assert.equal(receipt.clientCertificateRequired, true);
	assert.equal(receipt.clientCertificateRevocationEnabled, true);
	assert.equal(receipt.clientCertificateIdentityForwarded, false);
	assert.match(config, /ssl_client_certificate "\/etc\/nginx\/mcpace\/client-ca\.pem";/u);
	assert.match(config, /ssl_crl "\/etc\/nginx\/mcpace\/client-ca\.crl";/u);
	assert.match(config, /ssl_verify_client on;/u);
	assert.match(config, /ssl_verify_depth 3;/u);
	const defaultServer = config.slice(config.indexOf("server {\n\t\tlisten"), config.indexOf("server {\n\t\tlisten", config.indexOf("server {\n\t\tlisten") + 1));
	assert.doesNotMatch(defaultServer, /ssl_verify_client/u);
});

test("health is opt-in, never forwards Bearer, and remains inside the server mTLS boundary", () => {
	const absent = render().config;
	assert.doesNotMatch(absent, /location = \/healthz/u);
	const { config } = render({
		exposeHealth: true,
		clientCaPath: "/etc/nginx/client-ca.pem",
	});
	const healthStart = config.indexOf("location = /healthz");
	assert.notEqual(healthStart, -1);
	const health = config.slice(healthStart, config.indexOf("\n\t\t}", healthStart) + 4);
	assert.match(health, /proxy_set_header Authorization "";/u);
	assert.match(health, /proxy_pass http:\/\/127\.0\.0\.1:39022;/u);
});

test("trusted L4 and L7 modes render exact address normalization without trusting arbitrary headers", () => {
	const l4 = render({
		deploymentMode: "trusted-l4",
		trustedProxyCidrs: ["10.0.0.0/8"],
	}).config;
	assert.match(l4, /listen 127\.0\.0\.1:443 ssl proxy_protocol/u);
	assert.match(l4, /set_real_ip_from 10\.0\.0\.0\/8;/u);
	assert.match(l4, /real_ip_header proxy_protocol;/u);
	assert.doesNotMatch(l4, /real_ip_header X-Custom/u);

	const l7 = render({
		deploymentMode: "trusted-l7",
		trustedProxyCidrs: ["10.10.0.0/16"],
		realIpHeader: "CF-Connecting-IP",
	}).config;
	assert.match(l7, /set_real_ip_from 10\.10\.0\.0\/16;/u);
	assert.match(l7, /real_ip_header CF-Connecting-IP;/u);
	assert.match(l7, /real_ip_recursive off;/u);
	assert.doesNotMatch(l7, /proxy_protocol/u);
});

test("connection and request admission are rendered only when enabled", () => {
	const disabled = render().config;
	assert.doesNotMatch(disabled, /limit_conn_zone/u);
	assert.doesNotMatch(disabled, /limit_req_zone/u);
	const { config, receipt } = render({
		connectionLimit: { global: 500, perClient: 20, zoneSizeMb: 16, dryRun: true },
		requestRateLimit: { ratePerSecond: 25, burst: 50, zoneSizeMb: 8, dryRun: false },
	});
	assert.match(config, /limit_conn_zone \$server_name zone=mcpace_global:1m;/u);
	assert.match(config, /limit_conn_zone \$binary_remote_addr zone=mcpace_per_client:16m;/u);
	assert.match(config, /limit_conn mcpace_global 500;/u);
	assert.match(config, /limit_conn mcpace_per_client 20;/u);
	assert.match(config, /limit_conn_dry_run on;/u);
	assert.match(config, /limit_req_zone \$binary_remote_addr zone=mcpace_requests:8m rate=25r\/s;/u);
	assert.match(config, /limit_req zone=mcpace_requests burst=50 nodelay;/u);
	assert.match(config, /limit_req_dry_run off;/u);
	assert.equal(receipt.admission.connectionDryRun, true);
	assert.equal(receipt.admission.requestDryRun, false);
});

test("Unix socket upstreams render without exposing a local TCP port", () => {
	const { config, receipt } = render({
		upstreamUrl: undefined,
		upstreamSocketPath: "/run/mcpace/mcpace.sock",
	});
	assert.match(config, /proxy_pass http:\/\/unix:\/run\/mcpace\/mcpace\.sock:;/u);
	assert.equal(receipt.upstream.kind, "unix");
	assert.equal(receipt.upstream.socketPath, "/run/mcpace/mcpace.sock");
	assert.doesNotMatch(config, /127\.0\.0\.1:39022/u);
});


test("listener address, client CIDR admission, OAuth metadata, OCSP, and observability are deterministic", () => {
	const { config, receipt } = render({
		listenAddress: "0.0.0.0",
		allowedClientCidrs: ["203.0.113.0/24"],
		oauth: {
			resource: "https://mcp.example.com/mcp",
			authorizationServers: ["https://auth.example.com"],
			scopes: ["mcp.read"],
		},
		clientCaPath: "/etc/nginx/client-ca.pem",
		clientOcsp: {
			enabled: true,
			resolver: "1.1.1.1",
			responder: "http://ocsp.example.com/",
		},
		observability: {
			accessLogPath: "/var/log/nginx/mcpace-access.log",
			errorLogPath: "/var/log/nginx/mcpace-error.log",
		},
	});
	assert.match(config, /listen 0\.0\.0\.0:443 ssl;/u);
	assert.match(config, /allow 203\.0\.113\.0\/24;/u);
	assert.match(config, /deny all;/u);
	assert.match(config, /location = \/\.well-known\/oauth-protected-resource/u);
	assert.match(config, /authorization_servers/u);
	assert.match(config, /https:\/\/auth\.example\.com\//u);
	assert.match(config, /ssl_ocsp on;/u);
	assert.match(config, /resolver 1\.1\.1\.1 valid=300s ipv6=off;/u);
	assert.match(config, /ssl_ocsp_responder http:\/\/ocsp\.example\.com\//u);
	assert.match(config, /log_format mcpace_edge escape=json/u);
	assert.match(config, /access_log "\/var\/log\/nginx\/mcpace-access\.log" mcpace_edge;/u);
	assert.match(config, /error_log "\/var\/log\/nginx\/mcpace-error\.log" warn;/u);
	const logLine = config.split("\n").find((line) => line.includes("log_format mcpace_edge"));
	assert.ok(logLine);
	assert.doesNotMatch(logLine, /\$http_authorization/u);
	assert.doesNotMatch(config, /\$ssl_client_s_dn/u);
	assert.equal(receipt.oauthMetadataExposed, true);
	assert.equal(receipt.clientCertificateOcspEnabled, true);
});

test("preview is POST-only and requires Mcp-Name only for named methods", () => {
	const { config } = render({ protocolEra: "preview-2026-07-28" });
	assert.doesNotMatch(config, /^\s*GET 1;$/mu);
	assert.match(config, /tools\/call 1;/u);
	assert.match(config, /resources\/read 1;/u);
	assert.match(config, /prompts\/get 1;/u);
	assert.match(config, /map "\$mcpace_name_required:\$http_mcp_name" \$mcpace_name_ok/u);
});
