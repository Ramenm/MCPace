import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
function assertPattern(value, pattern, message = `expected ${pattern} to match`) {
  assert.equal(pattern.test(value), true, message);
}

function assertNoPattern(value, pattern, message = `expected ${pattern} not to match`) {
  assert.equal(pattern.test(value), false, message);
}

import { pathIsCoveredByRoots } from "../../scripts/lib/release-manifest.mjs";
import { resolveReleaseProfile } from "../../scripts/lib/release-profile.mjs";

function read(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function selected(profileName, relativePath) {
	const profile = resolveReleaseProfile(repoRoot, profileName);
	return pathIsCoveredByRoots(relativePath, [
		...profile.manifest.includePaths,
		...profile.manifest.optionalIncludePaths,
	]);
}

test("repository documents four explicit product surfaces", () => {
	const architecture = read("docs/architecture/product-boundaries.md");
	for (const phrase of [
		"Core product",
		"Developer tooling",
		"Remote edge",
		"Lab dataset",
		"local-first MCP process scheduler",
		"interfaces → application → domain",
		"compatibility wrappers",
	]) {
		assert.ok(architecture.includes(phrase), phrase);
	}
	for (const relativePath of [
		"tools/README.md",
		"deploy/README.md",
		"datasets/README.md",
	]) {
		assert.equal(fs.statSync(path.join(repoRoot, relativePath)).isFile(), true);
	}
});

test("top-level documentation links product boundaries and release profiles", () => {
	const readme = read("README.md");
	const docs = read("docs/README.md");
	for (const required of [
		"docs/architecture/product-boundaries.md",
		"release profile",
		"core",
		"developer",
		"edge",
		"lab",
	]) {
		assertPattern(`${readme}\n${docs}`, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
	}
});

test("boundary readmes identify ownership and supported alternatives", () => {
	const tools = read("tools/README.md");
	const deploy = read("deploy/README.md");
	const datasets = read("datasets/README.md");
	assertPattern(tools, /test guardian/i);
	assertPattern(tools, /architecture scanners/i);
	assertPattern(tools, /not part of the runtime product/i);
	assertPattern(deploy, /optional/i);
	assertPattern(deploy, /Caddy/i);
	assertPattern(deploy, /Pomerium/i);
	assertPattern(deploy, /does not create an application principal/i);
	assertPattern(datasets, /extended classification corpus/i);
	assertPattern(datasets, /golden corpus/i);
	assertPattern(datasets, /not required to run MCPace/i);
});

test("boundary documentation ships only in its owning release profile", () => {
	assert.equal(selected("core", "docs/architecture/product-boundaries.md"), true);
	assert.equal(selected("core", "tools/README.md"), false);
	assert.equal(selected("core", "deploy/README.md"), false);
	assert.equal(selected("core", "datasets/README.md"), false);
	assert.equal(selected("developer", "tools/README.md"), true);
	assert.equal(selected("edge", "deploy/README.md"), true);
	assert.equal(selected("lab", "datasets/README.md"), true);
});
