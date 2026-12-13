import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
import {
	RELEASE_PROFILE_SCHEMA,
	parseReleaseProfile,
	resolveReleaseProfile,
} from "../../scripts/lib/release-profile.mjs";

const RELEASE_MANIFEST_SCHEMA = "mcpace.releaseSourceManifest.v3";

function writeJson(root, relativePath, value) {
	const absolutePath = path.join(root, ...relativePath.split("/"));
	fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
	fs.writeFileSync(absolutePath, `${JSON.stringify(value, null, 2)}\n`);
}

function releaseManifest(includePaths) {
	return {
		schema: RELEASE_MANIFEST_SCHEMA,
		selection: "manifest-paths",
		includePaths,
		optionalIncludePaths: [],
		requiredPaths: [],
		runtimeDirectories: ["runtime"],
		executablePaths: [],
		outputDirectories: ["dist"],
	};
}

function withProfileRepository(run) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-release-profile-"));
	try {
		writeJson(root, "release-manifest.json", releaseManifest(["src"]));
		writeJson(root, "release-manifest.edge.json", releaseManifest(["deploy/edge"]));
		writeJson(root, "release-manifest.lab.json", releaseManifest(["eval"]));
		writeJson(root, "release-manifest.developer.json", releaseManifest(["tests"]));
		return run(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test("profile parser normalizes immutable deterministic fields", () => {
	const parsed = parseReleaseProfile({
		schema: RELEASE_PROFILE_SCHEMA,
		name: "developer",
		description: "Full developer source",
		extends: ["lab", "core", "lab"],
		manifests: ["release-manifest.developer.json", "release-manifest.developer.json"],
		archiveLabel: "developer",
	});

	assert.deepEqual(parsed.extends, ["core", "lab"]);
	assert.deepEqual(parsed.manifests, ["release-manifest.developer.json"]);
	assert.equal(Object.isFrozen(parsed), true);
	assert.equal(Object.isFrozen(parsed.extends), true);
	assert.equal(Object.isFrozen(parsed.manifests), true);
});

test("profile parser rejects ambiguous or unsafe configuration", () => {
	assert.throws(
		() => parseReleaseProfile({ schema: RELEASE_PROFILE_SCHEMA, name: "Core", manifests: ["release-manifest.json"] }),
		/profile name/i,
	);
	assert.throws(
		() => parseReleaseProfile({ schema: RELEASE_PROFILE_SCHEMA, name: "core", manifests: ["../release-manifest.json"] }),
		/repository-relative|path segment/i,
	);
	assert.throws(
		() => parseReleaseProfile({ schema: RELEASE_PROFILE_SCHEMA, name: "core", manifests: ["release-manifest.json"], surprise: true }),
		/unknown release profile field/i,
	);
	assert.throws(
		() => parseReleaseProfile({ schema: "mcpace.releaseProfile.v999", name: "core", manifests: ["release-manifest.json"] }),
		/supported schema/i,
	);
});

test("resolver orders inherited profiles and removes duplicate manifests", () => {
	withProfileRepository((root) => {
		writeJson(root, "release-profiles/core.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "core",
			extends: [],
			manifests: ["release-manifest.json"],
			archiveLabel: "core",
		});
		writeJson(root, "release-profiles/edge.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "edge",
			extends: ["core"],
			manifests: ["release-manifest.edge.json"],
			archiveLabel: "edge",
		});
		writeJson(root, "release-profiles/lab.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "lab",
			extends: ["core"],
			manifests: ["release-manifest.lab.json"],
			archiveLabel: "lab",
		});
		writeJson(root, "release-profiles/developer.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "developer",
			extends: ["lab", "edge", "core"],
			manifests: ["release-manifest.developer.json", "release-manifest.json"],
			archiveLabel: "developer",
		});

		const resolved = resolveReleaseProfile(root, "developer");
		assert.deepEqual(resolved.profileNames, ["core", "edge", "lab", "developer"]);
		assert.deepEqual(resolved.manifestFiles, [
			"release-manifest.json",
			"release-manifest.edge.json",
			"release-manifest.lab.json",
			"release-manifest.developer.json",
		]);
		assert.deepEqual(resolved.manifest.includePaths, ["deploy/edge", "eval", "src", "tests"]);
		assert.deepEqual(resolved.manifest.runtimeDirectories, ["runtime"]);
		assert.equal(resolved.archiveLabel, "developer");
		assert.equal(Object.isFrozen(resolved), true);
		assert.equal(Object.isFrozen(resolved.manifest), true);
	});
});

test("resolver rejects inheritance cycles with the complete cycle", () => {
	withProfileRepository((root) => {
		writeJson(root, "release-profiles/core.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "core",
			extends: ["developer"],
			manifests: ["release-manifest.json"],
		});
		writeJson(root, "release-profiles/developer.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "developer",
			extends: ["core"],
			manifests: ["release-manifest.developer.json"],
		});
		assert.throws(
			() => resolveReleaseProfile(root, "developer"),
			/developer -> core -> developer/i,
		);
	});
});

test("resolver rejects unknown profiles before reading source inputs", () => {
	withProfileRepository((root) => {
		assert.throws(
			() => resolveReleaseProfile(root, "missing"),
			/unknown release profile: missing/i,
		);
	});
});

test("resolver rejects invalid inherited manifest policy", () => {
	withProfileRepository((root) => {
		writeJson(root, "release-profiles/core.json", {
			schema: RELEASE_PROFILE_SCHEMA,
			name: "core",
			manifests: ["release-manifest.json"],
		});
		writeJson(root, "release-manifest.json", { ...releaseManifest(["src"]), requiredPaths: ["README.md"] });
		assert.throws(
			() => resolveReleaseProfile(root, "core"),
			/rejectedManifestPaths/i,
		);
	});
});

test("repository release profiles resolve to valid deterministic policies", () => {
	for (const name of ["core", "developer", "edge", "lab"]) {
		const resolved = resolveReleaseProfile(repoRoot, name);
		assert.equal(resolved.name, name);
		assert.deepEqual(resolved.manifest.rejectedManifestPaths, []);
		assert.ok(resolved.manifest.includePaths.length > 0);
	}
});


test("release builder exposes the selected profile in dry-run output", () => {
	const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-profile-build-"));
	try {
		const result = spawnSync(
			process.execPath,
			[
				"scripts/build-release-artifacts.mjs",
				"--json",
				"--dry-run",
				"--profile",
				"edge",
				"--timestamp",
				"210526-120059",
				"--out-dir",
				outputRoot,
			],
			{ cwd: repoRoot, encoding: "utf8", windowsHide: true },
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = JSON.parse(result.stdout);
		assert.equal(payload.releaseProfile.name, "edge");
		assert.equal(payload.releaseProfile.archiveLabel, "edge");
		assert.match(payload.rootName, /-edge-210526-120059$/);
	} finally {
		fs.rmSync(outputRoot, { recursive: true, force: true });
	}
});

test("release builder rejects an unknown explicit profile", () => {
	const result = spawnSync(
		process.execPath,
		[
			"scripts/build-release-artifacts.mjs",
			"--json",
			"--dry-run",
			"--profile",
			"missing",
			"--timestamp",
			"210526-120059",
		],
		{ cwd: repoRoot, encoding: "utf8", windowsHide: true },
	);
	assert.notEqual(result.status, 0);
	const payload = JSON.parse(result.stdout);
	assert.match(payload.error, /unknown release profile: missing/i);
});
