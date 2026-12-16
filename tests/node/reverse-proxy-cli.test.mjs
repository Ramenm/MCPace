import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function run(args) {
	return spawnSync(process.execPath, ["scripts/generate-reverse-proxy-config.mjs", ...args], {
		cwd: repoRoot,
		encoding: "utf8",
		windowsHide: true,
	});
}

function sha256(bytes) {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function requiredArgs(outDir) {
	return [
		"--public-url", "https://mcp.example.com/",
		"--upstream-url", "http://127.0.0.1:39022/",
		"--certificate", "/etc/nginx/tls/fullchain.pem",
		"--certificate-key", "/etc/nginx/tls/privkey.pem",
		"--out-dir", outDir,
		"--json",
	];
}

test("CLI writes a deterministic atomic deployment bundle with a bound receipt", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-nginx-cli-"));
	try {
		const firstDir = path.join(root, "first");
		const secondDir = path.join(root, "second");
		const first = run(requiredArgs(firstDir));
		assert.equal(first.status, 0, first.stderr || first.stdout);
		const second = run(requiredArgs(secondDir));
		assert.equal(second.status, 0, second.stderr || second.stdout);

		const firstPayload = JSON.parse(first.stdout);
		const secondPayload = JSON.parse(second.stdout);
		assert.equal(firstPayload.schema, "mcpace.nginxEdgeBundle.v1");
		assert.equal(firstPayload.configSha256, secondPayload.configSha256);
		for (const name of ["nginx.conf", "receipt.json", "verify.sh"]) {
			assert.equal(fs.existsSync(path.join(firstDir, name)), true, name);
			assert.deepEqual(fs.readFileSync(path.join(firstDir, name)), fs.readFileSync(path.join(secondDir, name)));
		}
		const config = fs.readFileSync(path.join(firstDir, "nginx.conf"));
		const receipt = JSON.parse(fs.readFileSync(path.join(firstDir, "receipt.json"), "utf8"));
		assert.equal(receipt.configSha256, sha256(config));
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(path.join(firstDir, "nginx.conf")).mode & 0o777, 0o644);
			assert.equal(fs.statSync(path.join(firstDir, "receipt.json")).mode & 0o777, 0o644);
			assert.equal(fs.statSync(path.join(firstDir, "verify.sh")).mode & 0o777, 0o755);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("CLI supports preview, trusted proxy, mTLS, CRL, health, and admission options", () => {
	const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-nginx-options-"));
	try {
		const result = run([
			...requiredArgs(outDir).slice(0, -1),
			"--protocol-era", "preview-2026-07-28",
			"--deployment-mode", "trusted-l7",
			"--trusted-proxy-cidr", "10.0.0.0/8",
			"--real-ip-header", "CF-Connecting-IP",
			"--client-ca", "/etc/nginx/client-ca.pem",
			"--client-crl", "/etc/nginx/client-ca.crl",
			"--client-verify-depth", "3",
			"--expose-health",
			"--connection-global", "500",
			"--connection-per-client", "20",
			"--connection-enforce",
			"--rate-per-second", "25",
			"--rate-burst", "50",
			"--rate-dry-run",
			"--json",
		]);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const receipt = JSON.parse(fs.readFileSync(path.join(outDir, "receipt.json"), "utf8"));
		assert.equal(receipt.protocolEra, "preview-2026-07-28");
		assert.equal(receipt.deploymentMode, "trusted-l7");
		assert.equal(receipt.clientCertificateRequired, true);
		assert.equal(receipt.clientCertificateRevocationEnabled, true);
		assert.equal(receipt.healthExposed, true);
		assert.equal(receipt.admission.connectionDryRun, false);
		assert.equal(receipt.admission.requestDryRun, true);
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
});

test("CLI fails without leaving a partial bundle", () => {
	const outDir = path.join(os.tmpdir(), `mcpace-nginx-invalid-${process.pid}-${Date.now()}`);
	const result = run([
		...requiredArgs(outDir).slice(0, -1),
		"--client-crl", "/etc/nginx/client.crl",
		"--json",
	]);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /client CRL|clientCaPath|client-ca/iu);
	assert.equal(fs.existsSync(outDir), false);
});

test("portable contract checker verifies bundle hashes and rejects tampering", () => {
	const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-nginx-check-"));
	try {
		const generated = run(requiredArgs(outDir));
		assert.equal(generated.status, 0, generated.stderr || generated.stdout);
		const check = spawnSync(process.execPath, ["scripts/check-nginx-proxy-contract.mjs", "--bundle", outDir, "--json"], {
			cwd: repoRoot,
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(check.status, 0, check.stderr || check.stdout);
		assert.equal(JSON.parse(check.stdout).status, "pass");
		fs.appendFileSync(path.join(outDir, "nginx.conf"), "# tampered\n");
		const tampered = spawnSync(process.execPath, ["scripts/check-nginx-proxy-contract.mjs", "--bundle", outDir, "--json"], {
			cwd: repoRoot,
			encoding: "utf8",
			windowsHide: true,
		});
		assert.notEqual(tampered.status, 0);
		assert.equal(JSON.parse(tampered.stdout).status, "failed");
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
});
