import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

const REQUIRED_RELEASE_PATHS = Object.freeze([
	"docs/reverse-proxy.md",
	"docs/superpowers/specs/2026-07-29-version-aware-mcp-edge-design.md",
	"docs/superpowers/plans/2026-07-29-version-aware-mcp-edge.md",
	"scripts/generate-reverse-proxy-config.mjs",
	"scripts/check-nginx-proxy-contract.mjs",
	"scripts/nginx-reverse-proxy-proof.mjs",
	"scripts/lib/reverse-proxy-profile.mjs",
	"scripts/lib/nginx-mcpace-renderer.mjs",
	"scripts/lib/nginx-edge-bundle.mjs",
	"scripts/lib/nginx-proof-backend.mjs",
	"scripts/lib/nginx-proof-client.mjs",
	"scripts/lib/nginx-proof-pki.mjs",
	"scripts/lib/nginx-reverse-proxy-proof.mjs",
	"tests/node/reverse-proxy-profile.test.mjs",
	"tests/node/nginx-mcpace-renderer.test.mjs",
	"tests/node/reverse-proxy-cli.test.mjs",
	"tests/node/nginx-proof-backend.test.mjs",
	"tests/node/nginx-reverse-proxy-proof-contract.test.mjs",
	"tests/node/reverse-proxy-release-contract.test.mjs",
]);

function readJson(relativePath) {
	return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), "utf8"));
}

function runJson(script, args = []) {
	const result = spawnSync(process.execPath, [script, ...args], {
		cwd: repoRoot,
		encoding: "utf8",
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return JSON.parse(result.stdout);
}

test("proxy CLIs are executable without invalidating the source-bound live MCP proof", () => {
	const proxyClis = [
		"scripts/generate-reverse-proxy-config.mjs",
		"scripts/check-nginx-proxy-contract.mjs",
		"scripts/nginx-reverse-proxy-proof.mjs",
	];
	if (process.platform !== "win32") {
		for (const relativePath of proxyClis) {
			const mode = fs.statSync(path.join(repoRoot, relativePath)).mode & 0o777;
			assert.notEqual(mode & 0o111, 0, `${relativePath} must remain executable`);
		}
	} else {
		const gitModes = spawnSync("git", ["-C", repoRoot, "ls-files", "--stage", "--", ...proxyClis], {
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(gitModes.status, 0, gitModes.stderr || gitModes.stdout);
		const modesByPath = new Map(
			gitModes.stdout
				.split(/\r?\n/)
				.filter(Boolean)
				.map((line) => {
					const match = /^(\d+) [0-9a-f]+ \d+\t(.+)$/.exec(line);
					assert.ok(match, `unexpected git stage line: ${line}`);
					return [match[2], match[1]];
				}),
		);
		for (const relativePath of proxyClis) {
			assert.equal(
				modesByPath.get(relativePath),
				"100755",
				`${relativePath} must remain executable (100755) in Git index`,
			);
		}
	}
	const packageBytes = fs.readFileSync(path.join(repoRoot, "package.json"));
	const proof = readJson("reports/live-mcp-e2e-proof.json");
	assert.equal(
		crypto.createHash("sha256").update(packageBytes).digest("hex"),
		proof.proofInputs?.["package.json"],
		"proxy tooling must not silently stale the source-bound live MCP proof",
	);
});

test("portable Nginx edge contract runs before the broad Node suite in CI", () => {
	const report = runJson("scripts/check-ci.mjs", ["--list", "--json", "--skip-native-proofs"]);
	const labels = report.steps.map((step) => step.label);
	const proxyIndex = labels.indexOf("check:nginx-proxy");
	const testsIndex = labels.indexOf("test:npm");
	assert.ok(proxyIndex >= 0, "missing check:nginx-proxy CI step");
	assert.ok(proxyIndex < testsIndex, "proxy contract should fail before the broad Node suite");
	assert.ok(
		report.steps[proxyIndex].command.includes("check-nginx-proxy-contract.mjs --self-test --json"),
	);
});

test("source release contains the complete proxy generator, proof, documentation, and design", () => {
	const manifest = readJson("release-manifest.json");
	const included = new Set(manifest.includePaths);
	assert.deepEqual(REQUIRED_RELEASE_PATHS.filter((entry) => !included.has(entry)), []);
	for (const relativePath of REQUIRED_RELEASE_PATHS) {
		assert.equal(
			fs.statSync(path.join(repoRoot, relativePath), { throwIfNoEntry: false })?.isFile(),
			true,
			`proxy release path must be a regular file: ${relativePath}`,
		);
	}
});

test("reverse-proxy operations guide preserves trust boundaries and protocol-era differences", () => {
	const guide = fs.readFileSync(path.join(repoRoot, "docs/reverse-proxy.md"), "utf8");
	for (const required of [
		"stable-2025-11-25",
		"preview-2026-07-28",
		"mTLS does not create an MCPace application principal",
		"Forwarded headers are not credentials",
		"proxy_next_upstream off",
		"ssl_early_data off",
		"client certificate revocation",
		"Unix domain socket",
		"rollback",
	]) {
		assert.ok(guide.includes(required), `reverse-proxy guide missing: ${required}`);
	}
});
