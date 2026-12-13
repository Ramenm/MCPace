import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
import { pathIsCoveredByRoots } from "../../scripts/lib/release-manifest.mjs";
import { resolveReleaseProfile } from "../../scripts/lib/release-profile.mjs";

function rootsFor(profile) {
	return [
		...(profile.manifest.includePaths ?? []),
		...(profile.manifest.optionalIncludePaths ?? []),
	];
}

function isSelected(profile, relativePath) {
	return pathIsCoveredByRoots(relativePath, rootsFor(profile));
}

const coreRequired = [
	"Cargo.toml",
	"Cargo.lock",
	"src/lib.rs",
	"src/main.rs",
	"README.md",
	"LICENSE",
	"package.json",
	"package-lock.json",
	"packages/npm/cli/bin/mcpace.js",
	"release-manifest.json",
	"release-manifest.core.json",
	"release-manifest.developer.json",
	"release-manifest.edge.json",
	"release-manifest.lab.json",
	"release-profiles/core.json",
	"release-profiles/developer.json",
	"release-profiles/edge.json",
	"release-profiles/lab.json",
	"scripts/build-release-artifacts.mjs",
	"scripts/lib/release-profile.mjs",
];

const coreExcluded = [
	".github/workflows/ci.yml",
	"docs/superpowers/plans/2026-07-29-version-aware-mcp-edge.md",
	"eval/random-500-npm-sweep.json",
	"reports/application-architecture-baseline.json",
	"scripts/application-architecture-audit.mjs",
	"scripts/nginx-reverse-proxy-proof.mjs",
	"scripts/lib/test-process-guardian.mjs",
	"tests/node/application-architecture-audit.test.mjs",
	"tests/node/reverse-proxy-profile.test.mjs",
];

test("core profile contains the product source and release entry points", () => {
	const profile = resolveReleaseProfile(repoRoot, "core");
	for (const relativePath of coreRequired) {
		assert.equal(fs.existsSync(new URL(`../../${relativePath}`, import.meta.url)), true, relativePath);
		assert.equal(isSelected(profile, relativePath), true, relativePath);
	}
});

test("core profile excludes lab, edge proof, completed plans, scanners, and tests", () => {
	const profile = resolveReleaseProfile(repoRoot, "core");
	for (const relativePath of coreExcluded) {
		assert.equal(isSelected(profile, relativePath), false, relativePath);
	}
	for (const forbiddenRoot of [".github", "docs/superpowers", "eval", "reports", "tests"] ) {
		assert.equal(profile.manifest.includePaths.includes(forbiddenRoot), false, forbiddenRoot);
	}
	assert.equal(profile.manifest.includePaths.includes("scripts"), false, "scripts must be selected file-by-file");
});

test("edge profile contains proxy deployment source without the research corpus", () => {
	const profile = resolveReleaseProfile(repoRoot, "edge");
	for (const relativePath of [
		"docs/reverse-proxy.md",
		"scripts/generate-reverse-proxy-config.mjs",
		"scripts/check-nginx-proxy-contract.mjs",
		"scripts/nginx-reverse-proxy-proof.mjs",
		"scripts/lib/reverse-proxy-profile.mjs",
		"tests/node/reverse-proxy-profile.test.mjs",
	]) {
		assert.equal(isSelected(profile, relativePath), true, relativePath);
	}
	assert.equal(isSelected(profile, "eval/random-500-npm-sweep.json"), false);
});

test("lab profile contains the extended corpus without edge proof tooling", () => {
	const profile = resolveReleaseProfile(repoRoot, "lab");
	for (const relativePath of [
		"eval/random-500-npm-sweep.json",
		"eval/random-500-reviewed-each-server.json",
		"docs/lab-harness.md",
		"docs/research/security-hardening-sources.md",
	]) {
		assert.equal(isSelected(profile, relativePath), true, relativePath);
	}
	assert.equal(isSelected(profile, "scripts/nginx-reverse-proxy-proof.mjs"), false);
});

test("developer profile contains all optional surfaces and verification source", () => {
	const profile = resolveReleaseProfile(repoRoot, "developer");
	for (const relativePath of [
		...coreRequired,
		...coreExcluded,
		"cleanzip_fast.py",
		"deny.toml",
		"scripts/check-ci.mjs",
		"scripts/test-quality-audit.mjs",
	]) {
		assert.equal(isSelected(profile, relativePath), true, relativePath);
	}
});


test("developer profile covers every tracked repository file", () => {
	const result = spawnSync("git", ["-C", repoRoot, "ls-files", "-z"], {
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const profile = resolveReleaseProfile(repoRoot, "developer");
	const missing = result.stdout
		.split("\0")
		.filter(Boolean)
		.filter((relativePath) => !isSelected(profile, relativePath));
	assert.deepEqual(missing, []);
});
