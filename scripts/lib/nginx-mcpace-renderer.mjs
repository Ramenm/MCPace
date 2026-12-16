import crypto from "node:crypto";

const CERTIFICATE_IDENTITY_HEADERS = Object.freeze([
	"X-Forwarded-Client-Cert",
	"X-Forwarded-Tls-Client-Cert",
	"X-Client-Cert",
	"X-Client-Certificate",
	"X-Client-DN",
	"X-Client-Subject",
	"X-Client-Verify",
	"X-SSL-Client-Cert",
	"X-SSL-Client-DN",
	"X-SSL-Client-Fingerprint",
	"X-SSL-Client-Serial",
	"X-SSL-Client-Subject",
	"X-SSL-Client-Verify",
	"X-TLS-Client-Cert",
	"X-TLS-Client-Subject",
	"SSL-Client-Cert",
	"SSL-Client-DN",
	"SSL-Client-Verify",
	"Remote-User",
	"X-Remote-User",
]);
const HOP_BY_HOP_HEADERS = Object.freeze([
	"Connection",
	"Keep-Alive",
	"Proxy-Connection",
	"TE",
	"Trailer",
	"Upgrade",
]);

function sha256(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

function quote(value) {
	return `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$")}"`;
}

function quoteMapRegex(value) {
	return `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function singleQuote(value) {
	return `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function listenEndpoint(profile) {
	const address = profile.listener.address.includes(":")
		? `[${profile.listener.address}]`
		: profile.listener.address;
	return `${address}:${profile.listener.port}`;
}

function proxyPass(profile) {
	if (profile.upstream.kind === "unix") {
		return `http://unix:${profile.upstream.socketPath}:`;
	}
	return profile.upstream.origin;
}

function mapBlock(source, target, rows) {
	return [
		`\tmap ${source} ${target} {`,
		...rows.map((row) => `\t\t${row}`),
		"\t}",
	].join("\n");
}

function commonMaps(profile) {
	const methods = profile.protocol.allowedMethods;
	const allow = methods.join(", ");
	const originRows = ["default 0;", '"" 1;', ...profile.origins.allowed.map((origin) => `${quote(origin)} 1;`)];
	const methodRows = ["default 0;", ...methods.map((method) => `${method} 1;`)];
	const contentRows = [
		"default 1;",
		`${quoteMapRegex("~*^POST:application/json(?:[[:space:]]*;.*)?$")} 1;`,
		"~^POST: 0;",
	];
	const acceptRows = profile.protocol.era === "stable-2025-11-25"
		? [
			"default 1;",
			"~*^POST:(?=.*application/json)(?=.*text/event-stream).*$ 1;",
			"~*^GET:.*text/event-stream.*$ 1;",
			"~*^(?:POST|GET): 0;",
		]
		: [
			"default 1;",
			"~*^POST:(?=.*application/json)(?=.*text/event-stream).*$ 1;",
			"~*^POST: 0;",
		];
	const blocks = [
		mapBlock("$http_origin", "$mcpace_origin_ok", originRows),
		mapBlock("$request_method", "$mcpace_method_allowed", methodRows),
		mapBlock("$mcpace_method_allowed", "$mcpace_allow_header", [
			`default ${quote(allow)};`,
			'1 "";',
		]),
		mapBlock('"$request_method:$http_content_type"', "$mcpace_content_type_ok", contentRows),
		mapBlock('"$request_method:$http_accept"', "$mcpace_accept_ok", acceptRows),
		mapBlock("$http_authorization", "$mcpace_bearer_syntax_ok", [
			"default 0;",
			"~^Bearer[[:space:]]+[A-Za-z0-9._~+/-]+=*$ 1;",
		]),
		mapBlock("$mcpace_bearer_syntax_ok", "$mcpace_www_authenticate", [
			'default \'Bearer realm="mcpace"\';',
			'1 "";',
		]),
	];
	if (profile.protocol.requireStandardHeaders) {
		blocks.push(
			mapBlock("$http_mcp_method", "$mcpace_name_required", [
				"default 0;",
				"tools/call 1;",
				"resources/read 1;",
				"prompts/get 1;",
			]),
			mapBlock('"$mcpace_name_required:$http_mcp_name"', "$mcpace_name_ok", [
				"default 1;",
				'"1:" 0;',
			]),
			mapBlock(
				'"$request_method:$http_mcp_protocol_version:$http_mcp_method:$http_mcp_name"',
				"$mcpace_standard_headers_ok",
				[
					"default 0;",
					`~^POST:${profile.protocol.version}:[A-Za-z0-9._/-]+:.*$ 1;`,
				],
			),
		);
	}
	return blocks.join("\n\n");
}

function limitZones(profile) {
	const lines = [];
	if (profile.admission.connections.enabled) {
		lines.push("\tlimit_conn_zone $server_name zone=mcpace_global:1m;");
		lines.push(`\tlimit_conn_zone $binary_remote_addr zone=mcpace_per_client:${profile.admission.connections.zoneSizeMb}m;`);
	}
	if (profile.admission.requests.enabled) {
		lines.push(`\tlimit_req_zone $binary_remote_addr zone=mcpace_requests:${profile.admission.requests.zoneSizeMb}m rate=${profile.admission.requests.ratePerSecond}r/s;`);
	}
	return lines.join("\n");
}

function logDirectives(profile) {
	if (!profile.observability.enabled) {
		return ["\taccess_log off;", "\terror_log stderr warn;"].join("\n");
	}
	const format = '{"time":"$time_iso8601","request_id":"$request_id","remote_addr":"$remote_addr","method":"$request_method","uri":"$uri","status":$status,"bytes":$body_bytes_sent,"request_time":$request_time,"upstream_status":"$upstream_status","upstream_connect_time":"$upstream_connect_time","upstream_header_time":"$upstream_header_time","upstream_response_time":"$upstream_response_time","tls":"$ssl_protocol","mtls":"$ssl_client_verify"}';
	return [
		`\tlog_format mcpace_edge escape=json ${singleQuote(format)};`,
		`\taccess_log ${quote(profile.observability.accessLogPath)} mcpace_edge;`,
		`\terror_log ${quote(profile.observability.errorLogPath)} warn;`,
	].join("\n");
}

function tlsDirectives(profile, { reject = false } = {}) {
	const lines = [
		`\t\tssl_certificate ${quote(profile.tls.certificatePath)};`,
		`\t\tssl_certificate_key ${quote(profile.tls.certificateKeyPath)};`,
		`\t\tssl_protocols ${profile.tls.protocols.join(" ")};`,
		"\t\tssl_early_data off;",
		"\t\tssl_session_tickets off;",
		"\t\tssl_session_cache shared:mcpace_tls:10m;",
		"\t\tssl_session_timeout 10m;",
	];
	if (reject) {
		lines.push("\t\tssl_reject_handshake on;");
		return lines;
	}
	const client = profile.tls.clientAuthentication;
	if (client.mode === "required") {
		lines.push(`\t\tssl_client_certificate ${quote(client.certificateAuthorityPath)};`);
		if (client.certificateRevocationListPath) {
			lines.push(`\t\tssl_crl ${quote(client.certificateRevocationListPath)};`);
		}
		lines.push("\t\tssl_verify_client on;");
		lines.push(`\t\tssl_verify_depth ${client.verifyDepth};`);
		if (client.ocsp.enabled) {
			lines.push(`\t\tresolver ${client.ocsp.resolver} valid=300s ipv6=off;`);
			lines.push("\t\tssl_ocsp on;");
			if (client.ocsp.responder) {
				lines.push(`\t\tssl_ocsp_responder ${client.ocsp.responder};`);
			}
		}
	} else {
		lines.push("\t\tssl_verify_client off;");
	}
	return lines;
}

function realIpDirectives(profile) {
	if (profile.deployment.mode === "direct-edge") return [];
	const lines = profile.deployment.trustedProxyCidrs.map((cidr) => `\t\tset_real_ip_from ${cidr};`);
	lines.push(`\t\treal_ip_header ${profile.deployment.realIpHeader};`);
	lines.push("\t\treal_ip_recursive off;");
	return lines;
}

function clientAdmissionDirectives(profile) {
	if (profile.admission.clientCidrs.length === 0) return [];
	return [
		...profile.admission.clientCidrs.map((cidr) => `\t\tallow ${cidr};`),
		"\t\tdeny all;",
	];
}

function serverLimitDirectives(profile) {
	const lines = [];
	if (profile.admission.connections.enabled) {
		lines.push(`\t\tlimit_conn mcpace_global ${profile.admission.connections.global};`);
		lines.push(`\t\tlimit_conn mcpace_per_client ${profile.admission.connections.perClient};`);
		lines.push(`\t\tlimit_conn_dry_run ${profile.admission.connections.dryRun ? "on" : "off"};`);
	}
	return lines;
}

function commonProxyHeaders() {
	const lines = [
		"\t\t\tproxy_set_header Host $host;",
		"\t\t\tproxy_set_header Authorization $http_authorization;",
		"\t\t\tproxy_set_header Forwarded \"\";",
		"\t\t\tproxy_set_header X-Forwarded-For $remote_addr;",
		"\t\t\tproxy_set_header X-Forwarded-Host $host;",
		"\t\t\tproxy_set_header X-Forwarded-Proto \"https\";",
		"\t\t\tproxy_set_header X-Forwarded-Port $server_port;",
		"\t\t\tproxy_set_header X-Real-IP $remote_addr;",
		"\t\t\tproxy_set_header X-Request-Id $request_id;",
		"\t\t\tproxy_set_header Proxy-Authorization \"\";",
		"\t\t\tproxy_set_header Cookie \"\";",
		"\t\t\tproxy_set_header Early-Data \"\";",
	];
	for (const header of [...HOP_BY_HOP_HEADERS, ...CERTIFICATE_IDENTITY_HEADERS]) {
		lines.push(`\t\t\tproxy_set_header ${header} \"\";`);
	}
	return lines;
}

function proxyBehavior(profile, { authorization = true } = {}) {
	const lines = [
		"\t\t\tproxy_http_version 1.1;",
		"\t\t\tproxy_buffering off;",
		"\t\t\tproxy_request_buffering off;",
		"\t\t\tproxy_cache off;",
		"\t\t\tproxy_next_upstream off;",
		"\t\t\tproxy_ignore_client_abort off;",
		"\t\t\tproxy_redirect off;",
		"\t\t\tproxy_socket_keepalive on;",
		`\t\t\tproxy_connect_timeout ${profile.limits.connectTimeoutMs}ms;`,
		`\t\t\tproxy_send_timeout ${profile.limits.sendTimeoutMs}ms;`,
		`\t\t\tproxy_read_timeout ${profile.limits.readTimeoutMs}ms;`,
		...commonProxyHeaders(),
	];
	if (!authorization) {
		const index = lines.indexOf("\t\t\tproxy_set_header Authorization $http_authorization;");
		lines[index] = "\t\t\tproxy_set_header Authorization \"\";";
	}
	if (!profile.protocol.forwardSessionHeaders) {
		lines.push("\t\t\tproxy_set_header Mcp-Session-Id \"\";");
		lines.push("\t\t\tproxy_set_header Last-Event-ID \"\";");
	}
	lines.push(`\t\t\tproxy_pass ${proxyPass(profile)};`);
	return lines;
}

function oauthLocation(profile) {
	const metadata = profile.authorization.metadata;
	if (!metadata) return [];
	const body = JSON.stringify({
		resource: metadata.resource,
		authorization_servers: metadata.authorizationServers,
		scopes_supported: metadata.scopes,
	});
	return [
		`\t\tlocation = ${metadata.path} {`,
		"\t\t\tif ($request_method !~ ^(?:GET|HEAD)$) { return 405; }",
		"\t\t\tdefault_type application/json;",
		"\t\t\tadd_header Cache-Control \"no-store\" always;",
		`\t\t\treturn 200 ${singleQuote(body)};`,
		"\t\t}",
	];
}

function healthLocation(profile) {
	if (!profile.paths.exposeHealth) return [];
	return [
		`\t\tlocation = ${profile.paths.health} {`,
		"\t\t\tif ($request_method !~ ^(?:GET|HEAD)$) { return 405; }",
		...proxyBehavior(profile, { authorization: false }),
		"\t\t}",
	];
}

function mcpLocation(profile) {
	const lines = [
		`\t\tlocation = ${profile.paths.mcp} {`,
		`\t\t\tclient_max_body_size ${profile.limits.maxBodyBytes};`,
		`\t\t\tclient_body_timeout ${profile.limits.sendTimeoutMs}ms;`,
		`\t\t\tif ($host != ${quote(profile.public.host)}) { return 421; }`,
		"\t\t\tif ($mcpace_origin_ok = 0) { return 403; }",
		"\t\t\tif ($mcpace_method_allowed = 0) { return 405; }",
		"\t\t\tif ($mcpace_content_type_ok = 0) { return 415; }",
		"\t\t\tif ($mcpace_accept_ok = 0) { return 406; }",
	];
	if (profile.protocol.requireStandardHeaders) {
		lines.push("\t\t\tif ($mcpace_standard_headers_ok = 0) { return 400; }");
		lines.push("\t\t\tif ($mcpace_name_ok = 0) { return 400; }");
	}
	lines.push("\t\t\tif ($mcpace_bearer_syntax_ok = 0) { return 401; }");
	lines.push("\t\t\tadd_header Allow $mcpace_allow_header always;");
	lines.push("\t\t\tadd_header WWW-Authenticate $mcpace_www_authenticate always;");
	if (profile.admission.requests.enabled) {
		lines.push(`\t\t\tlimit_req zone=mcpace_requests burst=${profile.admission.requests.burst} nodelay;`);
		lines.push(`\t\t\tlimit_req_dry_run ${profile.admission.requests.dryRun ? "on" : "off"};`);
	}
	lines.push(...proxyBehavior(profile));
	lines.push("\t\t}");
	return lines;
}

function renderConfig(profile) {
	const endpoint = listenEndpoint(profile);
	const proxyProtocol = profile.deployment.mode === "trusted-l4" ? " proxy_protocol" : "";
	const zones = limitZones(profile);
	const lines = [
		"worker_processes 1;",
		"pid runtime/nginx.pid;",
		"events {",
		"\tworker_connections 2048;",
		"}",
		"http {",
		"\tserver_tokens off;",
		"\tgzip off;",
		"\tclient_body_temp_path runtime/client-body;",
		"\tproxy_temp_path runtime/proxy;",
		logDirectives(profile),
		commonMaps(profile),
	];
	if (zones) lines.push(zones);
	lines.push(
		"\tserver {",
		`\t\tlisten ${endpoint} ssl default_server${proxyProtocol};`,
		"\t\tserver_name _;",
		...tlsDirectives(profile, { reject: true }),
		"\t\treturn 421;",
		"\t}",
		"\tserver {",
		`\t\tlisten ${endpoint} ssl${proxyProtocol};`,
		`\t\tserver_name ${profile.public.host};`,
		"\t\thttp2 on;",
		...tlsDirectives(profile),
		...realIpDirectives(profile),
		...clientAdmissionDirectives(profile),
		...serverLimitDirectives(profile),
		...oauthLocation(profile),
		...healthLocation(profile),
		...mcpLocation(profile),
		"\t}",
		"}",
		"",
	);
	return lines.join("\n");
}

function createReceipt(profile, config) {
	return Object.freeze({
		schema: "mcpace.nginxEdgeReceipt.v1",
		configSha256: sha256(config),
		profileSchema: profile.schema,
		protocolEra: profile.protocol.era,
		protocolVersion: profile.protocol.version,
		allowedMethods: profile.protocol.allowedMethods,
		sessionHeadersForwarded: profile.protocol.forwardSessionHeaders,
		deploymentMode: profile.deployment.mode,
		trustedProxyCidrs: profile.deployment.trustedProxyCidrs,
		publicOrigin: profile.public.origin,
		listener: profile.listener,
		upstream: profile.upstream,
		healthExposed: profile.paths.exposeHealth,
		oauthMetadataExposed: profile.authorization.metadata !== null,
		clientCertificateRequired: profile.tls.clientAuthentication.mode === "required",
		clientCertificateRevocationEnabled: profile.tls.clientAuthentication.certificateRevocationListPath !== null,
		clientCertificateOcspEnabled: profile.tls.clientAuthentication.ocsp.enabled,
		clientCertificateIdentityForwarded: false,
		applicationTokenValidatedByProxy: false,
		tlsEarlyDataEnabled: false,
		admission: Object.freeze({
			clientCidrs: profile.admission.clientCidrs,
			connectionEnabled: profile.admission.connections.enabled,
			connectionDryRun: profile.admission.connections.dryRun,
			requestEnabled: profile.admission.requests.enabled,
			requestDryRun: profile.admission.requests.dryRun,
		}),
		assumptions: Object.freeze([
			"MCPace validates application credential values and authorization.",
			"Certificate identity is network admission only and is never forwarded as principal identity.",
			"The upstream is local loopback TCP or an absolute Unix socket.",
		]),
	});
}

export function renderNginxMcpEdge(profile) {
	if (!profile || profile.schema !== "mcpace.reverseProxyProfile.v2") {
		throw new TypeError("renderNginxMcpEdge requires a normalized reverse proxy profile");
	}
	const config = renderConfig(profile);
	return Object.freeze({ config, receipt: createReceipt(profile, config) });
}
