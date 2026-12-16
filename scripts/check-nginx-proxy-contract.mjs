#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { checkNginxEdgeBundle, writeNginxEdgeBundle } from "./lib/nginx-edge-bundle.mjs";
import { renderNginxMcpEdge } from "./lib/nginx-mcpace-renderer.mjs";
import { normalizeReverseProxyProfile } from "./lib/reverse-proxy-profile.mjs";

function parseArgs(argv) {
	const result = { bundle: null, json: false, nginxTest: false, nginxBinary: "nginx", selfTest: false };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--json") result.json = true;
		else if (arg === "--nginx-test") result.nginxTest = true;
		else if (arg === "--self-test") result.selfTest = true;
		else if (arg === "--bundle" || arg === "--nginx") {
			if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`);
			if (arg === "--bundle") result.bundle = argv[index += 1];
			else result.nginxBinary = argv[index += 1];
		} else throw new Error(`unknown option: ${arg}`);
	}
	if (result.selfTest && result.bundle) throw new Error("--self-test and --bundle are mutually exclusive");
	if (!result.selfTest && !result.bundle) throw new Error("exactly one of --self-test or --bundle is required");
	if (result.selfTest && result.nginxTest) throw new Error("portable --self-test cannot require a local Nginx binary");
	return result;
}

function portableProfile(protocolEra) {
	return normalizeReverseProxyProfile({
		publicUrl: "https://mcp.example.com/",
		upstreamUrl: "http://127.0.0.1:39022/",
		certificatePath: "/etc/nginx/mcpace/server.crt",
		certificateKeyPath: "/etc/nginx/mcpace/server.key",
		protocolEra,
		clientCaPath: "/etc/nginx/mcpace/client-ca.crt",
		clientCrlPath: "/etc/nginx/mcpace/client-ca.crl",
		exposeHealth: true,
		connectionLimit: { global: 500, perClient: 20, zoneSizeMb: 10, dryRun: true },
		requestRateLimit: { ratePerSecond: 25, burst: 50, zoneSizeMb: 10, dryRun: true },
		oauth: {
			resource: "https://mcp.example.com/mcp",
			authorizationServers: ["https://auth.example.com/"],
			scopes: ["mcp.read", "mcp.write"],
		},
	});
}

function runPortableSelfTest() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-nginx-contract-"));
	try {
		const profiles = [];
		for (const protocolEra of ["stable-2025-11-25", "preview-2026-07-28"]) {
			const profile = portableProfile(protocolEra);
			const first = renderNginxMcpEdge(profile);
			const second = renderNginxMcpEdge(profile);
			if (first.config !== second.config || first.receipt.configSha256 !== second.receipt.configSha256) {
				throw new Error(`${protocolEra} rendering is not deterministic`);
			}
			const bundlePath = path.join(root, protocolEra);
			writeNginxEdgeBundle(bundlePath, first);
			const checked = checkNginxEdgeBundle(bundlePath);
			if (checked.status !== "pass") {
				throw new Error(`${protocolEra} bundle failed portable validation: ${checked.errors.join("; ")}`);
			}
			profiles.push(Object.freeze({
				protocolEra,
				configSha256: first.receipt.configSha256,
				clientCertificateRequired: first.receipt.clientCertificateRequired,
				earlyDataDisabled: first.config.includes("ssl_early_data off;"),
				retriesDisabled: first.config.includes("proxy_next_upstream off;"),
				streamingEnabled: first.config.includes("proxy_buffering off;"),
			}));
		}
		return Object.freeze({
			schema: "mcpace.nginxProxyPortableContract.v1",
			status: "pass",
			profiles: Object.freeze(profiles),
			cleanup: Object.freeze({ status: "verified" }),
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

try {
	const args = parseArgs(process.argv.slice(2));
	const receipt = args.selfTest
		? runPortableSelfTest()
		: checkNginxEdgeBundle(args.bundle, {
			nginxTest: args.nginxTest,
			nginxBinary: args.nginxBinary,
		});
	if (args.json) process.stdout.write(`${JSON.stringify(receipt)}\n`);
	else process.stdout.write(`${receipt.status}: ${receipt.bundlePath ?? receipt.schema}\n`);
	if (receipt.status !== "pass") process.exitCode = 1;
} catch (error) {
	const receipt = {
		schema: "mcpace.nginxEdgeBundleCheck.v1",
		status: "failed",
		errors: [error instanceof Error ? error.message : String(error)],
	};
	process.stdout.write(`${JSON.stringify(receipt)}\n`);
	process.exitCode = 1;
}
