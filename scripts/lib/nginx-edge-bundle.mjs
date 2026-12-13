import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { writeFileAtomicSync } from "./atomic-fs.mjs";

const CONFIG_MAX_BYTES = 2 * 1024 * 1024;
const RECEIPT_MAX_BYTES = 512 * 1024;
const VERIFY_MAX_BYTES = 64 * 1024;

function sha256(bytes) {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function ensureRegularFile(filePath, maximumBytes) {
	const stat = fs.lstatSync(filePath);
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error(`expected a regular file: ${filePath}`);
	}
	if (stat.size > maximumBytes) {
		throw new Error(`file exceeds ${maximumBytes} bytes: ${filePath}`);
	}
	return stat;
}

function exactMode(filePath, mode) {
	if (process.platform !== "win32") fs.chmodSync(filePath, mode);
}

function candidatePath(outDir) {
	const parent = path.dirname(outDir);
	const name = path.basename(outDir);
	return path.join(parent, `.${name}.candidate-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
}

function directoryIsEmpty(directory) {
	return fs.readdirSync(directory).length === 0;
}

export function verificationScript() {
	return `#!/bin/sh
set -eu
bundle_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
mkdir -p "$bundle_dir/runtime/client-body" "$bundle_dir/runtime/proxy"
exec nginx -t -p "$bundle_dir/" -c "$bundle_dir/nginx.conf"
`;
}

export function writeNginxEdgeBundle(outDir, rendered) {
	const target = path.resolve(outDir);
	const parent = path.dirname(target);
	fs.mkdirSync(parent, { recursive: true });
	let existingEmpty = false;
	if (fs.existsSync(target)) {
		const stat = fs.lstatSync(target);
		if (!stat.isDirectory() || stat.isSymbolicLink()) {
			throw new Error(`bundle destination must be a directory: ${target}`);
		}
		if (!directoryIsEmpty(target)) {
			throw new Error(`bundle destination must be empty: ${target}`);
		}
		existingEmpty = true;
	}
	const candidate = candidatePath(target);
	const receipt = {
		...rendered.receipt,
		bundleSchema: "mcpace.nginxEdgeBundle.v1",
		verifyScriptSha256: sha256(verificationScript()),
	};
	try {
		fs.mkdirSync(candidate, { mode: 0o700 });
		writeFileAtomicSync(path.join(candidate, "nginx.conf"), rendered.config, { mode: 0o644 });
		writeFileAtomicSync(path.join(candidate, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
		writeFileAtomicSync(path.join(candidate, "verify.sh"), verificationScript(), { mode: 0o755 });
		exactMode(path.join(candidate, "nginx.conf"), 0o644);
		exactMode(path.join(candidate, "receipt.json"), 0o644);
		exactMode(path.join(candidate, "verify.sh"), 0o755);
		fs.mkdirSync(path.join(candidate, "runtime", "client-body"), { recursive: true, mode: 0o700 });
		fs.mkdirSync(path.join(candidate, "runtime", "proxy"), { recursive: true, mode: 0o700 });
		if (existingEmpty) fs.rmdirSync(target);
		fs.renameSync(candidate, target);
		return Object.freeze({
			schema: "mcpace.nginxEdgeBundle.v1",
			bundlePath: target,
			configSha256: rendered.receipt.configSha256,
			receipt,
		});
	} catch (error) {
		fs.rmSync(candidate, { recursive: true, force: true });
		if (existingEmpty && !fs.existsSync(target)) fs.mkdirSync(target, { mode: 0o700 });
		throw error;
	}
}

export function checkNginxEdgeBundle(bundlePath, { nginxTest = false, nginxBinary = "nginx" } = {}) {
	const root = path.resolve(bundlePath);
	const configPath = path.join(root, "nginx.conf");
	const receiptPath = path.join(root, "receipt.json");
	const verifyPath = path.join(root, "verify.sh");
	const errors = [];
	let receipt = null;
	let config = null;
	try {
		const rootStat = fs.lstatSync(root);
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("bundle root is not a directory");
		ensureRegularFile(configPath, CONFIG_MAX_BYTES);
		ensureRegularFile(receiptPath, RECEIPT_MAX_BYTES);
		ensureRegularFile(verifyPath, VERIFY_MAX_BYTES);
		config = fs.readFileSync(configPath);
		receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
		const verify = fs.readFileSync(verifyPath);
		if (receipt.bundleSchema !== "mcpace.nginxEdgeBundle.v1") errors.push("invalid bundle schema");
		if (receipt.schema !== "mcpace.nginxEdgeReceipt.v1") errors.push("invalid receipt schema");
		if (receipt.configSha256 !== sha256(config)) errors.push("configuration digest mismatch");
		if (receipt.verifyScriptSha256 !== sha256(verify)) errors.push("verification script digest mismatch");
		if (process.platform !== "win32") {
			if ((fs.statSync(configPath).mode & 0o777) !== 0o644) errors.push("nginx.conf mode must be 0644");
			if ((fs.statSync(receiptPath).mode & 0o777) !== 0o644) errors.push("receipt.json mode must be 0644");
			if ((fs.statSync(verifyPath).mode & 0o777) !== 0o755) errors.push("verify.sh mode must be 0755");
		}
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	let nginx = null;
	if (nginxTest && errors.length === 0) {
		fs.mkdirSync(path.join(root, "runtime", "client-body"), { recursive: true });
		fs.mkdirSync(path.join(root, "runtime", "proxy"), { recursive: true });
		const result = spawnSync(nginxBinary, ["-t", "-p", `${root}${path.sep}`, "-c", configPath], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 30_000,
			env: { ...process.env, HOME: os.tmpdir() },
		});
		nginx = {
			status: result.status,
			signal: result.signal,
			stdout: result.stdout,
			stderr: result.stderr,
			error: result.error?.message ?? null,
		};
		if (result.status !== 0) errors.push("nginx configuration test failed");
	}
	return Object.freeze({
		schema: "mcpace.nginxEdgeBundleCheck.v1",
		status: errors.length === 0 ? "pass" : "failed",
		bundlePath: root,
		configSha256: config ? sha256(config) : null,
		receipt,
		nginx,
		errors: Object.freeze(errors),
	});
}
