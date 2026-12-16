import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	assertSafeReleaseOutput,
	computeReleaseSourceSnapshot,
	readReleaseSourceManifest,
	releaseSelectionIncludesPath,
	resolveReleaseSourceSelection,
} from "../../scripts/lib/release-source.mjs";

const SCHEMA = "mcpace.releaseSourceManifest.v3";

function tempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-release-source-"));
}

function write(root, relativePath, contents = relativePath) {
	const destination = path.join(root, ...relativePath.split("/"));
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	fs.writeFileSync(destination, contents);
	return destination;
}

function manifest(overrides = {}) {
	return {
		schema: SCHEMA,
		selection: "manifest-paths",
		includePaths: ["README.md", "release-manifest.json", "src"],
		optionalIncludePaths: ["docs"],
		requiredPaths: ["README.md", "src/app.js"],
		runtimeDirectories: ["logs"],
		executablePaths: [],
		outputDirectories: ["dist"],
		...overrides,
	};
}

function writeManifest(root, value = manifest()) {
	write(root, "release-manifest.json", `${JSON.stringify(value, null, 2)}\n`);
}

function runGit(root, args) {
	const result = spawnSync("git", ["-C", root, ...args], {
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
}

function buildFixture(root) {
	writeManifest(root);
	write(root, "README.md", "# demo\n");
	write(root, "src/app.js", "export const app = true;\n");
	write(root, "src/lib.js", "export const lib = true;\n");
	write(root, "docs/guide.md", "# guide\n");
	write(root, "extra.txt", "not selected\n");
	write(root, "logs/local.log", "runtime\n");
}

test("no-Git source archive selection is exact, sorted, and immutable", () => {
	const root = tempRoot();
	try {
		buildFixture(root);
		write(root, ".gitignore", "dist/\n");
		const selection = resolveReleaseSourceSelection(root);
		assert.equal(selection.inventory.mode, "source-archive");
		assert.deepEqual(selection.relativeFiles, [
			"README.md",
			"docs/guide.md",
			"release-manifest.json",
			"src/app.js",
			"src/lib.js",
		]);
		assert.deepEqual(selection.missingIncludePaths, []);
		assert.deepEqual(selection.missingOptionalIncludePaths, []);
		assert.deepEqual(selection.missingRequiredPaths, []);
		assert.throws(() => selection.relativeFiles.push("mutated"), TypeError);
		assert.equal(fs.existsSync(path.join(root, ".git")), false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("selection reports missing optional, include, and required paths separately", () => {
	const root = tempRoot();
	try {
		writeManifest(
			root,
			manifest({
				includePaths: ["README.md", "release-manifest.json", "src", "schemas"],
				optionalIncludePaths: ["docs", "examples"],
				requiredPaths: ["README.md", "src/app.js", "schemas/api.json"],
			}),
		);
		write(root, "README.md");
		write(root, "src/lib.js");
		const selection = resolveReleaseSourceSelection(root);
		assert.deepEqual(selection.missingIncludePaths, ["schemas"]);
		assert.deepEqual(selection.missingOptionalIncludePaths, ["docs", "examples"]);
		assert.deepEqual(selection.missingRequiredPaths, [
			"schemas/api.json",
			"src/app.js",
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("runtime and source policy exclusions are explicit", () => {
	const root = tempRoot();
	try {
		writeManifest(
			root,
			manifest({
				includePaths: ["README.md", "release-manifest.json", "src", "logs", "data"],
				optionalIncludePaths: [],
				requiredPaths: ["README.md", "src/app.js"],
			}),
		);
		write(root, "README.md");
		write(root, "src/app.js");
		write(root, "logs/local.log");
		write(root, "data/runtime/state.json");
		const selection = resolveReleaseSourceSelection(root);
		assert.deepEqual(selection.excludedRuntimePaths, ["logs"]);
		assert.deepEqual(selection.excludedPolicyPaths, ["data/runtime"]);
		assert.equal(selection.relativeFiles.includes("logs/local.log"), false);
		assert.equal(selection.relativeFiles.includes("data/runtime/state.json"), false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("Git checkout provenance keeps non-ignored working-tree files visible", () => {
	const root = tempRoot();
	try {
		buildFixture(root);
		runGit(root, ["init", "--quiet"]);
		runGit(root, ["add", "README.md", "release-manifest.json", "src/app.js"]);
		const selection = resolveReleaseSourceSelection(root);
		assert.equal(selection.inventory.mode, "git-index");
		assert.equal(selection.relativeFiles.includes("src/lib.js"), true);
		assert.equal(selection.relativeFiles.includes("docs/guide.md"), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("release selection inclusion queries preserve segment boundaries", () => {
	const root = tempRoot();
	try {
		buildFixture(root);
		const selection = resolveReleaseSourceSelection(root);
		assert.equal(releaseSelectionIncludesPath(selection, "src/app.js"), true);
		assert.equal(releaseSelectionIncludesPath(selection, "src"), true);
		assert.equal(releaseSelectionIncludesPath(selection, "src-other"), false);
		assert.equal(releaseSelectionIncludesPath(selection, "../outside"), false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("manifest reader prevents escaping the source root", () => {
	const root = tempRoot();
	try {
		writeManifest(root);
		const result = readReleaseSourceManifest(root);
		assert.equal(result.parsed.schema, SCHEMA);
		assert.equal(result.manifestPath, path.join(root, "release-manifest.json"));
		assert.throws(
			() => readReleaseSourceManifest(root, { manifestFile: "../outside.json" }),
			/stay within/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("release output must be external or inside an explicitly declared output root", () => {
	const root = tempRoot();
	const outside = tempRoot();
	try {
		buildFixture(root);
		const selection = resolveReleaseSourceSelection(root);
		assert.equal(assertSafeReleaseOutput(selection, outside), path.resolve(outside));
		assert.equal(
			assertSafeReleaseOutput(selection, path.join(root, "dist", "release")),
			path.join(root, "dist", "release"),
		);
		for (const unsafe of [
			root,
			path.dirname(root),
			path.join(root, "src", "generated"),
			path.join(root, "tmp"),
		]) {
			assert.throws(() => assertSafeReleaseOutput(selection, unsafe), /release output/i, unsafe);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("physical ignored files below selected roots are rejected rather than silently omitted", () => {
	const root = tempRoot();
	try {
		writeManifest(
			root,
			manifest({
				includePaths: ["README.md", "release-manifest.json", "secrets"],
				optionalIncludePaths: [],
				requiredPaths: ["README.md"],
			}),
		);
		write(root, "README.md");
		write(root, ".gitignore", "/secrets/*.json\n");
		write(root, "secrets/README.md", "public\n");
		write(root, "secrets/token.json", '{"token":"secret"}\n');
		const selection = resolveReleaseSourceSelection(root);
		assert.deepEqual(selection.relativeFiles, [
			"README.md",
			"release-manifest.json",
			"secrets/README.md",
		]);
		assert.deepEqual(selection.rejectedSourcePaths, [
			{
				path: "secrets/token.json",
				reason: "source entry is ignored by Git and cannot enter a release archive",
			},
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("symbolic links and special entries below selected roots are rejected", (t) => {
	const root = tempRoot();
	try {
		writeManifest(
			root,
			manifest({
				includePaths: ["README.md", "release-manifest.json", "src"],
				optionalIncludePaths: [],
				requiredPaths: ["README.md"],
			}),
		);
		write(root, "README.md");
		write(root, "outside.txt", "secret\n");
		fs.mkdirSync(path.join(root, "src"), { recursive: true });
		try {
			fs.symlinkSync(path.join(root, "outside.txt"), path.join(root, "src", "linked.txt"));
		} catch (error) {
			t.skip(`symlink unavailable in this environment: ${error?.message || error}`);
			return;
		}
		const selection = resolveReleaseSourceSelection(root);
		assert.deepEqual(selection.rejectedSourcePaths, [
			{ path: "src/linked.txt", reason: "source entry is a symbolic link" },
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("runtime, policy, and output directory roots are pruned before physical traversal", () => {
	const root = tempRoot();
	try {
		writeManifest(
			root,
			manifest({
				selection: "source-tree",
				includePaths: [],
				optionalIncludePaths: [],
				requiredPaths: ["README.md", "src/app.js"],
				outputDirectories: ["dist"],
			}),
		);
		write(root, "README.md");
		write(root, "src/app.js");
		write(root, "data/runtime/state.json");
		write(root, "logs/local.log");
		write(root, "dist/release.zip");
		const selection = resolveReleaseSourceSelection(root);
		assert.deepEqual(selection.skippedPaths, ["data/runtime", "dist", "logs"]);
		assert.deepEqual(selection.excludedRuntimePaths, ["logs"]);
		assert.deepEqual(selection.excludedPolicyPaths, ["data/runtime"]);
		assert.deepEqual(selection.rejectedSourcePaths, []);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("a selected file cannot satisfy a required descendant path", () => {
	const root = tempRoot();
	try {
		writeManifest(
			root,
			manifest({
				includePaths: ["README.md", "release-manifest.json"],
				optionalIncludePaths: [],
				requiredPaths: ["README.md/child"],
			}),
		);
		write(root, "README.md", "# file, not a directory\n");
		const selection = resolveReleaseSourceSelection(root);
		assert.deepEqual(selection.missingRequiredPaths, ["README.md/child"]);
		assert.equal(releaseSelectionIncludesPath(selection, "README.md/child"), false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("manifest reader rejects a symlinked manifest file or parent directory", () => {
	const root = tempRoot();
	const outside = tempRoot();
	try {
		write(outside, "release.json", `${JSON.stringify(manifest())}\n`);
		let linked = true;
		try {
			fs.symlinkSync(path.join(outside, "release.json"), path.join(root, "release-manifest.json"));
		} catch (error) {
			assert.match(String(error?.code || ""), /^(?:EPERM|EACCES|ENOSYS|UNKNOWN)$/);
			linked = false;
		}
		if (!linked) return;
		assert.throws(() => readReleaseSourceManifest(root), /symbolic link|alias/i);
		fs.rmSync(path.join(root, "release-manifest.json"));
		fs.mkdirSync(path.join(outside, "config"));
		write(outside, "config/release.json", `${JSON.stringify(manifest())}\n`);
		fs.symlinkSync(path.join(outside, "config"), path.join(root, "config"), "dir");
		assert.throws(
			() => readReleaseSourceManifest(root, { manifestFile: "config/release.json" }),
			/symbolic link|alias/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("release output rejects symlink aliases inside and outside the source root", () => {
	const root = tempRoot();
	const outside = tempRoot();
	try {
		buildFixture(root);
		const selection = resolveReleaseSourceSelection(root);
		let linked = true;
		try {
			fs.symlinkSync(path.join(root, "src"), path.join(root, "dist"), "dir");
		} catch (error) {
			assert.match(String(error?.code || ""), /^(?:EPERM|EACCES|ENOSYS|UNKNOWN)$/);
			linked = false;
		}
		if (!linked) return;
		assert.throws(
			() => assertSafeReleaseOutput(selection, path.join(root, "dist", "release")),
			/symbolic link|alias|release output/i,
		);
		fs.symlinkSync(path.join(root, "src"), path.join(outside, "alias"), "dir");
		assert.throws(
			() => assertSafeReleaseOutput(selection, path.join(outside, "alias", "release")),
			/symbolic link|alias|release output/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("release source snapshots are order-independent and use manifest-owned modes", () => {
	const root = tempRoot();
	try {
		writeManifest(root, manifest({ executablePaths: ["src/app.js"] }));
		write(root, "README.md", "# demo\n");
		write(root, "src/app.js", "export const app = true;\n");
		write(root, "src/lib.js", "export const lib = true;\n");
		write(root, "docs/guide.md", "# guide\n");
		if (process.platform !== "win32") {
			fs.chmodSync(path.join(root, "src", "app.js"), 0o755);
		}

		const selection = resolveReleaseSourceSelection(root);
		const snapshot = computeReleaseSourceSnapshot(selection);
		const reversed = computeReleaseSourceSnapshot({
			...selection,
			files: [...selection.files].reverse(),
			relativeFiles: [...selection.relativeFiles].reverse(),
		});

		assert.equal(snapshot.schema, "mcpace.releaseSourceSnapshot.v1");
		assert.equal(snapshot.sha256, reversed.sha256);
		assert.deepEqual(snapshot.entries, reversed.entries);
		assert.deepEqual(
			snapshot.entries.map((entry) => entry.path),
			[...selection.relativeFiles].sort(),
		);
		assert.equal(
			snapshot.entries.find((entry) => entry.path === "src/app.js")?.mode,
			0o755,
		);
		assert.equal(
			snapshot.entries.find((entry) => entry.path === "README.md")?.mode,
			0o644,
		);
		assert.ok(snapshot.entries.every((entry) => /^[a-f0-9]{64}$/.test(entry.sha256)));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("release source snapshot changes on content or executable policy, not ambient non-executable mode", () => {
	const root = tempRoot();
	try {
		buildFixture(root);
		const initialSelection = resolveReleaseSourceSelection(root);
		const initial = computeReleaseSourceSnapshot(initialSelection);

		if (process.platform !== "win32") {
			fs.chmodSync(path.join(root, "README.md"), 0o755);
			const ambientModeOnly = computeReleaseSourceSnapshot(
				resolveReleaseSourceSelection(root),
			);
			assert.equal(ambientModeOnly.sha256, initial.sha256);
		}

		write(root, "README.md", "# changed\n");
		const contentChanged = computeReleaseSourceSnapshot(
			resolveReleaseSourceSelection(root),
		);
		assert.notEqual(contentChanged.sha256, initial.sha256);

		writeManifest(root, manifest({ executablePaths: ["README.md"] }));
		const policyChanged = computeReleaseSourceSnapshot(
			resolveReleaseSourceSelection(root),
		);
		assert.notEqual(policyChanged.sha256, contentChanged.sha256);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
