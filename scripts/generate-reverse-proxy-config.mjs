#!/usr/bin/env node
import process from "node:process";

import { writeNginxEdgeBundle } from "./lib/nginx-edge-bundle.mjs";
import { renderNginxMcpEdge } from "./lib/nginx-mcpace-renderer.mjs";
import { normalizeReverseProxyProfile } from "./lib/reverse-proxy-profile.mjs";

const VALUE_OPTIONS = new Map([
	["--public-url", "publicUrl"],
	["--upstream-url", "upstreamUrl"],
	["--upstream-socket", "upstreamSocketPath"],
	["--certificate", "certificatePath"],
	["--certificate-key", "certificateKeyPath"],
	["--protocol-era", "protocolEra"],
	["--deployment-mode", "deploymentMode"],
	["--real-ip-header", "realIpHeader"],
	["--client-ca", "clientCaPath"],
	["--client-crl", "clientCrlPath"],
	["--client-verify-depth", "clientVerifyDepth"],
	["--client-ocsp-resolver", "clientOcspResolver"],
	["--client-ocsp-responder", "clientOcspResponder"],
	["--mcp-path", "mcpPath"],
	["--health-path", "healthPath"],
	["--max-body-bytes", "maxBodyBytes"],
	["--connect-timeout-ms", "connectTimeoutMs"],
	["--send-timeout-ms", "sendTimeoutMs"],
	["--read-timeout-ms", "readTimeoutMs"],
	["--connection-global", "connectionGlobal"],
	["--connection-per-client", "connectionPerClient"],
	["--connection-zone-mb", "connectionZoneMb"],
	["--rate-per-second", "ratePerSecond"],
	["--rate-burst", "rateBurst"],
	["--rate-zone-mb", "rateZoneMb"],
	["--listen-address", "listenAddress"],
	["--oauth-resource", "oauthResource"],
	["--oauth-metadata-path", "oauthMetadataPath"],
	["--access-log", "accessLogPath"],
	["--error-log", "errorLogPath"],
	["--out-dir", "outDir"],
]);
const REPEAT_OPTIONS = new Map([
	["--trusted-proxy-cidr", "trustedProxyCidrs"],
	["--allowed-client-cidr", "allowedClientCidrs"],
	["--allowed-origin", "allowedOrigins"],
	["--authorization-server", "authorizationServers"],
	["--scope", "scopes"],
]);
const FLAG_OPTIONS = new Set([
	"--json",
	"--expose-health",
	"--connection-enforce",
	"--connection-dry-run",
	"--rate-enforce",
	"--rate-dry-run",
]);
const INTEGER_FIELDS = new Set([
	"clientVerifyDepth",
	"maxBodyBytes",
	"connectTimeoutMs",
	"sendTimeoutMs",
	"readTimeoutMs",
	"connectionGlobal",
	"connectionPerClient",
	"connectionZoneMb",
	"ratePerSecond",
	"rateBurst",
	"rateZoneMb",
]);

function parseArgs(argv) {
	const parsed = Object.create(null);
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (FLAG_OPTIONS.has(arg)) {
			parsed[arg.slice(2)] = true;
			continue;
		}
		const repeat = REPEAT_OPTIONS.get(arg);
		if (repeat) {
			if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`);
			(parsed[repeat] ??= []).push(argv[index += 1]);
			continue;
		}
		const key = VALUE_OPTIONS.get(arg);
		if (!key) throw new Error(`unknown option: ${arg}`);
		if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`);
		const raw = argv[index += 1];
		parsed[key] = INTEGER_FIELDS.has(key) ? Number(raw) : raw;
	}
	return parsed;
}

function buildProfile(values) {
	const profile = {
		publicUrl: values.publicUrl,
		upstreamUrl: values.upstreamUrl,
		upstreamSocketPath: values.upstreamSocketPath,
		certificatePath: values.certificatePath,
		certificateKeyPath: values.certificateKeyPath,
		protocolEra: values.protocolEra,
		deploymentMode: values.deploymentMode,
		trustedProxyCidrs: values.trustedProxyCidrs,
		realIpHeader: values.realIpHeader,
		clientCaPath: values.clientCaPath,
		clientCrlPath: values.clientCrlPath,
		clientVerifyDepth: values.clientVerifyDepth,
		mcpPath: values.mcpPath,
		exposeHealth: values["expose-health"],
		healthPath: values.healthPath,
		maxBodyBytes: values.maxBodyBytes,
		connectTimeoutMs: values.connectTimeoutMs,
		sendTimeoutMs: values.sendTimeoutMs,
		readTimeoutMs: values.readTimeoutMs,
		listenAddress: values.listenAddress,
		allowedClientCidrs: values.allowedClientCidrs,
		allowedOrigins: values.allowedOrigins,
	};
	for (const key of Object.keys(profile)) if (profile[key] === undefined) delete profile[key];
	if (values.clientOcspResolver !== undefined || values.clientOcspResponder !== undefined) {
		profile.clientOcsp = {
			enabled: true,
			resolver: values.clientOcspResolver,
			responder: values.clientOcspResponder,
		};
		for (const key of Object.keys(profile.clientOcsp)) if (profile.clientOcsp[key] === undefined) delete profile.clientOcsp[key];
	}
	if (values.connectionGlobal !== undefined || values.connectionPerClient !== undefined) {
		profile.connectionLimit = {
			global: values.connectionGlobal,
			perClient: values.connectionPerClient,
			zoneSizeMb: values.connectionZoneMb,
			dryRun: !values["connection-enforce"],
		};
		for (const key of Object.keys(profile.connectionLimit)) if (profile.connectionLimit[key] === undefined) delete profile.connectionLimit[key];
	}
	if (values.ratePerSecond !== undefined || values.rateBurst !== undefined) {
		profile.requestRateLimit = {
			ratePerSecond: values.ratePerSecond,
			burst: values.rateBurst,
			zoneSizeMb: values.rateZoneMb,
			dryRun: !values["rate-enforce"],
		};
		if (values["rate-dry-run"]) profile.requestRateLimit.dryRun = true;
		for (const key of Object.keys(profile.requestRateLimit)) if (profile.requestRateLimit[key] === undefined) delete profile.requestRateLimit[key];
	}
	if (values.oauthResource !== undefined || values.authorizationServers !== undefined) {
		profile.oauth = {
			resource: values.oauthResource,
			authorizationServers: values.authorizationServers,
			scopes: values.scopes,
			metadataPath: values.oauthMetadataPath,
		};
		for (const key of Object.keys(profile.oauth)) if (profile.oauth[key] === undefined) delete profile.oauth[key];
	}
	if (values.accessLogPath !== undefined || values.errorLogPath !== undefined) {
		profile.observability = {
			accessLogPath: values.accessLogPath,
			errorLogPath: values.errorLogPath,
		};
		for (const key of Object.keys(profile.observability)) if (profile.observability[key] === undefined) delete profile.observability[key];
	}
	return profile;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	if (!args.outDir) throw new Error("--out-dir is required");
	const normalized = normalizeReverseProxyProfile(buildProfile(args));
	const bundle = writeNginxEdgeBundle(args.outDir, renderNginxMcpEdge(normalized));
	const output = {
		schema: bundle.schema,
		bundlePath: bundle.bundlePath,
		configSha256: bundle.configSha256,
		protocolEra: bundle.receipt.protocolEra,
	};
	if (args.json) process.stdout.write(`${JSON.stringify(output)}\n`);
	else process.stdout.write(`Wrote Nginx edge bundle to ${bundle.bundlePath}\n`);
}

try {
	main();
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
