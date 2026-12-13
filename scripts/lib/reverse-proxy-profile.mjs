import net from "node:net";
import path from "node:path";

const PROFILE_KEYS = new Set([
	"publicUrl",
	"upstreamUrl",
	"upstreamSocketPath",
	"certificatePath",
	"certificateKeyPath",
	"protocolEra",
	"deploymentMode",
	"trustedProxyCidrs",
	"realIpHeader",
	"clientCaPath",
	"clientCrlPath",
	"clientVerifyDepth",
	"clientOcsp",
	"mcpPath",
	"exposeHealth",
	"healthPath",
	"maxBodyBytes",
	"connectTimeoutMs",
	"sendTimeoutMs",
	"readTimeoutMs",
	"connectionLimit",
	"requestRateLimit",
	"listenAddress",
	"allowedClientCidrs",
	"allowedOrigins",
	"oauth",
	"observability",
]);
const CONNECTION_LIMIT_KEYS = new Set(["global", "perClient", "zoneSizeMb", "dryRun"]);
const REQUEST_RATE_LIMIT_KEYS = new Set(["ratePerSecond", "burst", "zoneSizeMb", "dryRun"]);
const OAUTH_KEYS = new Set(["metadataPath", "resource", "authorizationServers", "scopes"]);
const OCSP_KEYS = new Set(["enabled", "resolver", "responder"]);
const OBSERVABILITY_KEYS = new Set(["accessLogPath", "errorLogPath"]);

const PROTOCOLS = Object.freeze({
	"stable-2025-11-25": Object.freeze({
		era: "stable-2025-11-25",
		version: "2025-11-25",
		allowedMethods: Object.freeze(["GET", "POST", "DELETE"]),
		requireStandardHeaders: false,
		forwardSessionHeaders: true,
	}),
	"preview-2026-07-28": Object.freeze({
		era: "preview-2026-07-28",
		version: "2026-07-28",
		allowedMethods: Object.freeze(["POST"]),
		requireStandardHeaders: true,
		forwardSessionHeaders: false,
	}),
});
const REAL_IP_HEADERS = new Set([
	"X-Forwarded-For",
	"X-Real-IP",
	"CF-Connecting-IP",
	"True-Client-IP",
]);
const UNSAFE_PATH_CHARACTERS = /[\u0000-\u001f\u007f"'`;{}$\\]/u;
const ENDPOINT_PATH_PATTERN = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/u;
const SCOPE_PATTERN = /^[A-Za-z0-9._~:/-]{1,128}$/u;
const DEFAULT_LIMITS = Object.freeze({
	maxBodyBytes: 2_097_152,
	connectTimeoutMs: 5_000,
	sendTimeoutMs: 300_000,
	readTimeoutMs: 300_000,
});

export class ReverseProxyProfileError extends Error {
	constructor(code, message, details = undefined) {
		super(message);
		this.name = "ReverseProxyProfileError";
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

function fail(code, message, details = undefined) {
	throw new ReverseProxyProfileError(code, message, details);
}

function strictRecord(value, label, allowedKeys, errorCode = "INVALID_OPTIONS") {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		fail(errorCode, `${label} must be a plain object`);
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		fail(errorCode, `${label} must be a plain object`);
	}
	if (Object.getOwnPropertySymbols(value).length > 0) {
		fail("SYMBOL_KEY", `${label} cannot contain symbol keys`);
	}
	const result = Object.create(null);
	for (const key of Object.getOwnPropertyNames(value)) {
		if (!allowedKeys.has(key)) {
			fail("UNKNOWN_OPTION", `unknown ${label} option: ${key}`, { option: key });
		}
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			fail("ACCESSOR_PROPERTY", `${label} options must be enumerable data properties`, {
				option: key,
			});
		}
		result[key] = descriptor.value;
	}
	return result;
}

function strictArray(value, label, errorCode = "INVALID_OPTION") {
	if (!Array.isArray(value)) fail(errorCode, `${label} must be an array`);
	if (Object.getOwnPropertySymbols(value).length > 0) {
		fail("SYMBOL_KEY", `${label} cannot contain symbol keys`);
	}
	const names = Object.getOwnPropertyNames(value);
	for (const name of names) {
		if (name === "length") continue;
		if (!/^(?:0|[1-9][0-9]*)$/u.test(name) || Number(name) >= value.length) {
			fail(errorCode, `${label} cannot contain named properties`);
		}
	}
	const copy = [];
	for (let index = 0; index < value.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor) fail(errorCode, `${label} cannot be sparse`);
		if (!("value" in descriptor)) {
			fail("ACCESSOR_PROPERTY", `${label} cannot contain accessors`, { index });
		}
		copy.push(descriptor.value);
	}
	return copy;
}

function normalizeStringArray(value, label, { maximum = 64, item, errorCode = "INVALID_OPTION" }) {
	const input = strictArray(value, label, errorCode);
	if (input.length > maximum) fail(errorCode, `${label} exceeds the entry limit`);
	const normalized = input.map((entry, index) => item(entry, `${label}[${index}]`));
	if (new Set(normalized).size !== normalized.length) {
		fail(errorCode, `${label} cannot contain duplicates`);
	}
	return Object.freeze(normalized);
}

function safeAbsolutePath(value, label) {
	if (typeof value !== "string" || value.length === 0 || !path.isAbsolute(value)) {
		fail("INVALID_PATH", `${label} must be an absolute path`);
	}
	if (value !== value.trim() || UNSAFE_PATH_CHARACTERS.test(value)) {
		fail("INVALID_PATH", `${label} contains characters unsafe in Nginx configuration`);
	}
	if (Buffer.byteLength(value, "utf8") > 4_096) {
		fail("INVALID_PATH", `${label} exceeds the path byte limit`);
	}
	return value;
}

function endpointPath(value, label, code = "INVALID_ENDPOINT_PATH") {
	if (typeof value !== "string" || !ENDPOINT_PATH_PATTERN.test(value)) {
		fail(code, `${label} must be an exact absolute endpoint path`);
	}
	if (Buffer.byteLength(value, "utf8") > 512) {
		fail(code, `${label} exceeds the path byte limit`);
	}
	return value;
}

function positiveInteger(value, label, maximum, code = "INVALID_LIMIT") {
	if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
		fail(code, `${label} must be a positive safe integer no greater than ${maximum}`);
	}
	return value;
}

function nonNegativeInteger(value, label, maximum, code = "INVALID_LIMIT") {
	if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
		fail(code, `${label} must be a non-negative safe integer no greater than ${maximum}`);
	}
	return value;
}

function booleanValue(value, label, code = "INVALID_OPTION") {
	if (typeof value !== "boolean") fail(code, `${label} must be boolean`);
	return value;
}

function parsePublicUrl(value) {
	if (typeof value !== "string" || value.length === 0) {
		fail("INVALID_PUBLIC_URL", "publicUrl is required");
	}
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		fail("INVALID_PUBLIC_URL", "publicUrl must be a valid HTTPS URL");
	}
	if (
		parsed.protocol !== "https:"
		|| parsed.username !== ""
		|| parsed.password !== ""
		|| parsed.pathname !== "/"
		|| parsed.search !== ""
		|| parsed.hash !== ""
		|| !parsed.hostname
	) {
		fail("INVALID_PUBLIC_URL", "publicUrl must be an HTTPS origin without credentials, path, query, or fragment");
	}
	const port = parsed.port === "" ? 443 : Number.parseInt(parsed.port, 10);
	if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) {
		fail("INVALID_PUBLIC_URL", "publicUrl contains an invalid port");
	}
	return Object.freeze({ origin: parsed.origin, host: parsed.hostname, port });
}

function parseUpstreamUrl(value) {
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		fail("INVALID_UPSTREAM_URL", "upstreamUrl must be a valid URL");
	}
	const hostname = parsed.hostname.toLowerCase();
	const loopback = hostname === "127.0.0.1" || hostname === "[::1]";
	if (
		parsed.protocol !== "http:"
		|| !loopback
		|| parsed.username !== ""
		|| parsed.password !== ""
		|| parsed.pathname !== "/"
		|| parsed.search !== ""
		|| parsed.hash !== ""
		|| parsed.port === ""
	) {
		fail("INVALID_UPSTREAM_URL", "upstreamUrl must be a cleartext loopback origin with an explicit port");
	}
	const port = Number.parseInt(parsed.port, 10);
	if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) {
		fail("INVALID_UPSTREAM_URL", "upstreamUrl contains an invalid port");
	}
	return Object.freeze({ kind: "tcp", origin: parsed.origin });
}

function normalizeUpstream(values) {
	const hasUrl = values.upstreamUrl !== undefined;
	const hasSocket = values.upstreamSocketPath !== undefined;
	if (Number(hasUrl) + Number(hasSocket) !== 1) {
		fail("INVALID_UPSTREAM", "exactly one of upstreamUrl or upstreamSocketPath is required");
	}
	if (hasUrl) {
		if (typeof values.upstreamUrl !== "string") {
			fail("INVALID_UPSTREAM_URL", "upstreamUrl must be a string");
		}
		return parseUpstreamUrl(values.upstreamUrl);
	}
	return Object.freeze({
		kind: "unix",
		socketPath: safeAbsolutePath(values.upstreamSocketPath, "upstreamSocketPath"),
	});
}

function normalizeCidr(value) {
	if (typeof value !== "string" || value !== value.trim() || value.length === 0) {
		fail("INVALID_CIDR", "CIDR must be a non-empty string");
	}
	const slash = value.lastIndexOf("/");
	const address = slash === -1 ? value : value.slice(0, slash);
	const prefixText = slash === -1 ? null : value.slice(slash + 1);
	const family = net.isIP(address);
	if (family === 0) fail("INVALID_CIDR", `invalid CIDR address: ${value}`);
	const maximum = family === 4 ? 32 : 128;
	let prefix = maximum;
	if (prefixText !== null) {
		if (!/^(?:0|[1-9][0-9]*)$/u.test(prefixText)) {
			fail("INVALID_CIDR", `invalid CIDR prefix: ${value}`);
		}
		prefix = Number.parseInt(prefixText, 10);
		if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > maximum) {
			fail("INVALID_CIDR", `invalid CIDR prefix: ${value}`);
		}
	}
	return `${address.toLowerCase()}/${prefix}`;
}

function normalizeDeployment(values) {
	const mode = values.deploymentMode ?? "direct-edge";
	if (!["direct-edge", "trusted-l4", "trusted-l7"].includes(mode)) {
		fail("INVALID_DEPLOYMENT", `unsupported deploymentMode: ${String(mode)}`);
	}
	const cidrs = values.trustedProxyCidrs === undefined
		? Object.freeze([])
		: normalizeStringArray(values.trustedProxyCidrs, "trustedProxyCidrs", {
			maximum: 64,
			item: normalizeCidr,
			errorCode: "INVALID_DEPLOYMENT",
		});
	if (mode === "direct-edge") {
		if (cidrs.length > 0 || values.realIpHeader !== undefined) {
			fail("INVALID_DEPLOYMENT", "direct-edge cannot configure trusted intermediaries");
		}
		return Object.freeze({ mode, trustedProxyCidrs: cidrs, realIpHeader: null });
	}
	if (cidrs.length === 0) {
		fail("INVALID_DEPLOYMENT", `${mode} requires at least one trusted proxy CIDR`);
	}
	if (mode === "trusted-l4") {
		if (values.realIpHeader !== undefined && values.realIpHeader !== "proxy_protocol") {
			fail("INVALID_REAL_IP_HEADER", "trusted-l4 uses only proxy_protocol identity");
		}
		return Object.freeze({ mode, trustedProxyCidrs: cidrs, realIpHeader: "proxy_protocol" });
	}
	const realIpHeader = values.realIpHeader ?? "X-Forwarded-For";
	if (!REAL_IP_HEADERS.has(realIpHeader)) {
		fail("INVALID_REAL_IP_HEADER", `unsupported realIpHeader: ${String(realIpHeader)}`);
	}
	return Object.freeze({ mode, trustedProxyCidrs: cidrs, realIpHeader });
}

function normalizeOcsp(value, hasCa) {
	if (value === undefined || value === null) {
		return Object.freeze({ enabled: false, resolver: null, responder: null });
	}
	if (!hasCa) fail("INVALID_MTLS_POLICY", "clientOcsp requires clientCaPath");
	const values = strictRecord(value, "clientOcsp", OCSP_KEYS, "INVALID_OCSP_POLICY");
	const enabled = values.enabled === undefined
		? true
		: booleanValue(values.enabled, "clientOcsp.enabled", "INVALID_OCSP_POLICY");
	if (!enabled) {
		if (values.resolver !== undefined || values.responder !== undefined) {
			fail("INVALID_OCSP_POLICY", "disabled clientOcsp cannot configure resolver or responder");
		}
		return Object.freeze({ enabled: false, resolver: null, responder: null });
	}
	if (typeof values.resolver !== "string" || net.isIP(values.resolver) === 0) {
		fail("INVALID_OCSP_POLICY", "clientOcsp.resolver must be an IPv4 or IPv6 address");
	}
	let responder = null;
	if (values.responder !== undefined) {
		if (typeof values.responder !== "string") {
			fail("INVALID_OCSP_POLICY", "clientOcsp.responder must be an HTTP or HTTPS URL");
		}
		let parsed;
		try {
			parsed = new URL(values.responder);
		} catch {
			fail("INVALID_OCSP_POLICY", "clientOcsp.responder must be an HTTP or HTTPS URL");
		}
		if (
			!["http:", "https:"].includes(parsed.protocol)
			|| parsed.username !== ""
			|| parsed.password !== ""
			|| parsed.search !== ""
			|| parsed.hash !== ""
		) {
			fail("INVALID_OCSP_POLICY", "clientOcsp.responder must not contain credentials, query, or fragment");
		}
		responder = parsed.href;
	}
	return Object.freeze({ enabled: true, resolver: values.resolver, responder });
}

function normalizeMtls(values) {
	const hasCa = values.clientCaPath !== undefined;
	const hasCrl = values.clientCrlPath !== undefined;
	const hasDepth = values.clientVerifyDepth !== undefined;
	if (!hasCa && (hasCrl || hasDepth || values.clientOcsp !== undefined)) {
		fail("INVALID_MTLS_POLICY", "client CRL, verify depth, and OCSP require clientCaPath");
	}
	if (!hasCa) {
		return Object.freeze({
			mode: "none",
			certificateAuthorityPath: null,
			certificateRevocationListPath: null,
			verifyDepth: 2,
			ocsp: normalizeOcsp(undefined, false),
		});
	}
	const verifyDepth = values.clientVerifyDepth === undefined
		? 2
		: positiveInteger(values.clientVerifyDepth, "clientVerifyDepth", 10, "INVALID_MTLS_POLICY");
	return Object.freeze({
		mode: "required",
		certificateAuthorityPath: safeAbsolutePath(values.clientCaPath, "clientCaPath"),
		certificateRevocationListPath: hasCrl
			? safeAbsolutePath(values.clientCrlPath, "clientCrlPath")
			: null,
		verifyDepth,
		ocsp: normalizeOcsp(values.clientOcsp, true),
	});
}

function normalizeConnectionLimit(value) {
	if (value === undefined || value === null) {
		return Object.freeze({ enabled: false, global: null, perClient: null, zoneSizeMb: 10, dryRun: true });
	}
	const values = strictRecord(value, "connectionLimit", CONNECTION_LIMIT_KEYS, "INVALID_LIMIT");
	if (values.global === undefined || values.perClient === undefined) {
		fail("INVALID_LIMIT", "connectionLimit requires global and perClient values");
	}
	return Object.freeze({
		enabled: true,
		global: positiveInteger(values.global, "connectionLimit.global", 1_000_000),
		perClient: positiveInteger(values.perClient, "connectionLimit.perClient", 100_000),
		zoneSizeMb: values.zoneSizeMb === undefined
			? 10
			: positiveInteger(values.zoneSizeMb, "connectionLimit.zoneSizeMb", 1_024),
		dryRun: values.dryRun === undefined
			? true
			: booleanValue(values.dryRun, "connectionLimit.dryRun", "INVALID_LIMIT"),
	});
}

function normalizeRequestRateLimit(value) {
	if (value === undefined || value === null) {
		return Object.freeze({ enabled: false, ratePerSecond: null, burst: null, zoneSizeMb: 10, dryRun: true });
	}
	const values = strictRecord(value, "requestRateLimit", REQUEST_RATE_LIMIT_KEYS, "INVALID_LIMIT");
	if (values.ratePerSecond === undefined || values.burst === undefined) {
		fail("INVALID_LIMIT", "requestRateLimit requires ratePerSecond and burst values");
	}
	return Object.freeze({
		enabled: true,
		ratePerSecond: positiveInteger(values.ratePerSecond, "requestRateLimit.ratePerSecond", 100_000),
		burst: nonNegativeInteger(values.burst, "requestRateLimit.burst", 1_000_000),
		zoneSizeMb: values.zoneSizeMb === undefined
			? 10
			: positiveInteger(values.zoneSizeMb, "requestRateLimit.zoneSizeMb", 1_024),
		dryRun: values.dryRun === undefined
			? true
			: booleanValue(values.dryRun, "requestRateLimit.dryRun", "INVALID_LIMIT"),
	});
}

function normalizeListener(value, port) {
	const address = value ?? "127.0.0.1";
	if (typeof address !== "string" || net.isIP(address) === 0) {
		fail("INVALID_LISTEN_ADDRESS", "listenAddress must be an IPv4 or IPv6 address");
	}
	return Object.freeze({ address, port });
}

function normalizeOrigins(value, publicOrigin) {
	const allowed = value === undefined
		? Object.freeze([publicOrigin])
		: normalizeStringArray(value, "allowedOrigins", {
		maximum: 32,
		errorCode: "INVALID_ORIGIN_POLICY",
		item: (entry, label) => {
			if (typeof entry !== "string") fail("INVALID_ORIGIN_POLICY", `${label} must be an HTTPS origin`);
			let parsed;
			try {
				parsed = new URL(entry);
			} catch {
				fail("INVALID_ORIGIN_POLICY", `${label} must be an HTTPS origin`);
			}
			if (
				parsed.protocol !== "https:"
				|| parsed.username !== ""
				|| parsed.password !== ""
				|| parsed.pathname !== "/"
				|| parsed.search !== ""
				|| parsed.hash !== ""
			) {
				fail("INVALID_ORIGIN_POLICY", `${label} must be an HTTPS origin`);
			}
			return parsed.origin;
		},
	});
	if (allowed.length === 0) {
		fail("INVALID_ORIGIN_POLICY", "allowedOrigins cannot be empty");
	}
	return Object.freeze({ allowMissing: true, allowed });
}

function httpsUrl(value, label) {
	if (typeof value !== "string" || value.length === 0) {
		fail("INVALID_OAUTH_METADATA", `${label} must be a non-empty HTTPS URL`);
	}
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		fail("INVALID_OAUTH_METADATA", `${label} must be a valid HTTPS URL`);
	}
	if (
		parsed.protocol !== "https:"
		|| parsed.username !== ""
		|| parsed.password !== ""
		|| parsed.search !== ""
		|| parsed.hash !== ""
	) {
		fail("INVALID_OAUTH_METADATA", `${label} must be HTTPS without credentials, query, or fragment`);
	}
	if (Buffer.byteLength(parsed.href, "utf8") > 2_048) {
		fail("INVALID_OAUTH_METADATA", `${label} exceeds the URL byte limit`);
	}
	return parsed.href;
}

function normalizeOAuth(value, paths) {
	if (value === undefined || value === null) {
		return Object.freeze({ mode: "bearer", metadata: null });
	}
	const values = strictRecord(value, "oauth", OAUTH_KEYS, "INVALID_OAUTH_METADATA");
	if (values.resource === undefined || values.authorizationServers === undefined) {
		fail("INVALID_OAUTH_METADATA", "oauth requires resource and authorizationServers");
	}
	const metadataPath = endpointPath(
		values.metadataPath ?? "/.well-known/oauth-protected-resource",
		"oauth.metadataPath",
		"INVALID_OAUTH_METADATA",
	);
	if (metadataPath === paths.mcp || metadataPath === paths.health) {
		fail("INVALID_OAUTH_METADATA", "oauth metadata path overlaps MCP or health path");
	}
	const authorizationServers = normalizeStringArray(
		values.authorizationServers,
		"oauth.authorizationServers",
		{ maximum: 16, errorCode: "INVALID_OAUTH_METADATA", item: httpsUrl },
	);
	if (authorizationServers.length === 0) {
		fail("INVALID_OAUTH_METADATA", "oauth.authorizationServers cannot be empty");
	}
	const scopes = values.scopes === undefined
		? Object.freeze([])
		: normalizeStringArray(values.scopes, "oauth.scopes", {
			maximum: 128,
			errorCode: "INVALID_OAUTH_METADATA",
			item: (entry, label) => {
				if (typeof entry !== "string" || !SCOPE_PATTERN.test(entry)) {
					fail("INVALID_OAUTH_METADATA", `${label} is not a valid scope token`);
				}
				return entry;
			},
		});
	return Object.freeze({
		mode: "bearer",
		metadata: Object.freeze({
			path: metadataPath,
			resource: httpsUrl(values.resource, "oauth.resource"),
			authorizationServers,
			scopes,
		}),
	});
}

function normalizeObservability(value) {
	if (value === undefined || value === null) {
		return Object.freeze({ enabled: false, accessLogPath: null, errorLogPath: null });
	}
	const values = strictRecord(value, "observability", OBSERVABILITY_KEYS, "INVALID_OPTION");
	if (values.accessLogPath === undefined || values.errorLogPath === undefined) {
		fail("INVALID_OPTION", "observability requires accessLogPath and errorLogPath");
	}
	return Object.freeze({
		enabled: true,
		accessLogPath: safeAbsolutePath(values.accessLogPath, "observability.accessLogPath"),
		errorLogPath: safeAbsolutePath(values.errorLogPath, "observability.errorLogPath"),
	});
}

export function normalizeReverseProxyProfile(input) {
	const values = strictRecord(input, "reverse proxy profile", PROFILE_KEYS);
	const publicProfile = parsePublicUrl(values.publicUrl);
	const upstream = normalizeUpstream(values);
	const protocolEra = values.protocolEra ?? "stable-2025-11-25";
	const protocol = PROTOCOLS[protocolEra];
	if (!protocol) fail("INVALID_PROTOCOL_ERA", `unsupported protocolEra: ${String(protocolEra)}`);
	const mcpPath = endpointPath(values.mcpPath ?? "/mcp", "mcpPath");
	const exposeHealth = values.exposeHealth === undefined
		? false
		: booleanValue(values.exposeHealth, "exposeHealth");
	const healthPath = endpointPath(values.healthPath ?? "/healthz", "healthPath");
	if (mcpPath === healthPath) {
		fail("INVALID_ENDPOINT_PATH", "mcpPath and healthPath must be different");
	}
	const paths = Object.freeze({ mcp: mcpPath, health: healthPath, exposeHealth });
	const clientCidrs = values.allowedClientCidrs === undefined
		? Object.freeze([])
		: normalizeStringArray(values.allowedClientCidrs, "allowedClientCidrs", {
			maximum: 128,
			item: normalizeCidr,
			errorCode: "INVALID_CIDR",
		});
	const maxBodyBytes = values.maxBodyBytes === undefined
		? DEFAULT_LIMITS.maxBodyBytes
		: positiveInteger(values.maxBodyBytes, "maxBodyBytes", 64 * 1024 * 1024);
	const connectTimeoutMs = values.connectTimeoutMs === undefined
		? DEFAULT_LIMITS.connectTimeoutMs
		: positiveInteger(values.connectTimeoutMs, "connectTimeoutMs", 300_000);
	const sendTimeoutMs = values.sendTimeoutMs === undefined
		? DEFAULT_LIMITS.sendTimeoutMs
		: positiveInteger(values.sendTimeoutMs, "sendTimeoutMs", 3_600_000);
	const readTimeoutMs = values.readTimeoutMs === undefined
		? DEFAULT_LIMITS.readTimeoutMs
		: positiveInteger(values.readTimeoutMs, "readTimeoutMs", 3_600_000);

	return Object.freeze({
		schema: "mcpace.reverseProxyProfile.v2",
		public: publicProfile,
		listener: normalizeListener(values.listenAddress, publicProfile.port),
		upstream,
		paths,
		protocol,
		deployment: normalizeDeployment(values),
		security: Object.freeze({ requireBearer: true }),
		origins: normalizeOrigins(values.allowedOrigins, publicProfile.origin),
		authorization: normalizeOAuth(values.oauth, paths),
		tls: Object.freeze({
			certificatePath: safeAbsolutePath(values.certificatePath, "certificatePath"),
			certificateKeyPath: safeAbsolutePath(values.certificateKeyPath, "certificateKeyPath"),
			protocols: Object.freeze(["TLSv1.2", "TLSv1.3"]),
			earlyData: false,
			clientAuthentication: normalizeMtls(values),
		}),
		limits: Object.freeze({ maxBodyBytes, connectTimeoutMs, sendTimeoutMs, readTimeoutMs }),
		admission: Object.freeze({
			clientCidrs,
			connections: normalizeConnectionLimit(values.connectionLimit),
			requests: normalizeRequestRateLimit(values.requestRateLimit),
		}),
		observability: normalizeObservability(values.observability),
	});
}
