#!/usr/bin/env node
import process from "node:process";
import { runNginxReverseProxyProof } from "./lib/nginx-reverse-proxy-proof.mjs";

function parseArgs(argv) {
	const result = { json: false, nginxBinary: "nginx", opensslBinary: "openssl" };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--json") result.json = true;
		else if (arg === "--nginx" || arg === "--openssl") {
			if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`);
			if (arg === "--nginx") result.nginxBinary = argv[index += 1];
			else result.opensslBinary = argv[index += 1];
		} else throw new Error(`unknown option: ${arg}`);
	}
	return result;
}

try {
	const args = parseArgs(process.argv.slice(2));
	const receipt = await runNginxReverseProxyProof(args);
	if (args.json) process.stdout.write(`${JSON.stringify(receipt)}\n`);
	else process.stdout.write(`${receipt.status}: ${receipt.summary.passed}/${receipt.summary.total} scenarios\n`);
	if (receipt.status !== "pass") process.exitCode = 1;
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exitCode = 1;
}
