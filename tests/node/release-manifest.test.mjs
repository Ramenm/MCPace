import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
import {
	RELEASE_SOURCE_MANIFEST_SCHEMA,
	canonicalizePathRoots,
	normalizeManifestPath,
	parseReleaseManifest,
	pathIsCoveredByRoots,
} from "../../scripts/lib/release-manifest.mjs";

const unsafePaths = [
	"",
	"/absolute",
	"\\\\server\\share",
	"C:\\secret",
	"C:/secret",
	"C:",
	"../secret",
	"a/../b",
	"./a",
	"a/./b",
	"a//b",
	"a\\\\b",
	"a/",
	"a\\",
	"a\0b",
];

for (const value of unsafePaths) {
	test(`manifest path rejects ${JSON.stringify(value)}`, () => {
		assert.throws(() => normalizeManifestPath(value), /manifest path/i);
	});
}

test("manifest path rejects non-string values", () => {
	for (const value of [null, undefined, 1, {}, []]) {
		assert.throws(() => normalizeManifestPath(value), /string/i);
	}
});

test("normalization is idempotent and separator independent", () => {
	const once = normalizeManifestPath("docs\\guide.md");
	assert.equal(once, "docs/guide.md");
	assert.equal(normalizeManifestPath(once), once);
});

test("root coverage uses segment boundaries", () => {
	assert.equal(pathIsCoveredByRoots("src/lib.rs", ["src"]), true);
	assert.equal(pathIsCoveredByRoots("src", ["src"]), true);
	assert.equal(pathIsCoveredByRoots("src-old/lib.rs", ["src"]), false);
});

test("canonical roots remove covered descendants deterministically", () => {
	const result = canonicalizePathRoots([
		"src/dashboard.rs",
		"docs/README.md",
		"src",
		"scripts/lib",
		"scripts/lib/process.mjs",
	]);
	assert.deepEqual(result.roots, ["docs/README.md", "scripts/lib", "src"]);
	assert.deepEqual(result.redundant, [
		{ path: "scripts/lib/process.mjs", coveredBy: "scripts/lib" },
		{ path: "src/dashboard.rs", coveredBy: "src" },
	]);
});

test("manifest parser rejects invalid root and unsupported schema", () => {
	for (const raw of [null, [], "manifest", 42]) {
		assert.throws(() => parseReleaseManifest(raw), /object/i);
	}
	const parsed = parseReleaseManifest({
		schema: "mcpace.releaseSourceManifest.v999",
		selection: "manifest-paths",
		includePaths: ["src"],
	});
	assert.match(
		parsed.rejectedManifestPaths.find(({ path }) => path === "schema")?.reason ?? "",
		/supported schema/i,
	);
});

test("manifest parser reports independent errors in stable order", () => {
	const parsed = parseReleaseManifest({
		schema: RELEASE_SOURCE_MANIFEST_SCHEMA,
		selection: "everything",
		includePaths: ["src", "src", "../outside"],
		optionalIncludePaths: ["src/optional"],
		requiredPaths: "README.md",
		runtimeDirectories: ["logs", "logs"],
		executablePaths: ["scripts/run.mjs", "scripts/run.mjs"],
		outputDirectories: ["src/dist"],
	});
	assert.deepEqual(parsed.rejectedManifestPaths, [
		{ path: "../outside", reason: "manifest path must not contain . or .. path segments" },
		{ path: "executablePaths:scripts/run.mjs", reason: "duplicate executablePaths path" },
		{ path: "includePaths:src", reason: "duplicate includePaths path" },
		{ path: "optionalIncludePaths:src/optional", reason: "optional include path overlaps required include path src" },
		{ path: "outputDirectories:src/dist", reason: "output directory overlaps selected include root src" },
		{ path: "requiredPaths", reason: "requiredPaths must be an array when present" },
		{ path: "runtimeDirectories:logs", reason: "duplicate runtimeDirectories path" },
		{ path: "selection", reason: "selection must be source-tree or manifest-paths" },
	]);
});

test("manifest paths that require release inclusion must be covered", () => {
	const parsed = parseReleaseManifest({
		schema: RELEASE_SOURCE_MANIFEST_SCHEMA,
		selection: "manifest-paths",
		includePaths: ["src", "README.md"],
		requiredPaths: ["README.md", "docs/README.md"],
		executablePaths: ["packages/npm/cli/bin/mcpace.js"],
		outputDirectories: ["dist"],
	});
	assert.deepEqual(parsed.rejectedManifestPaths, [
		{ path: "executablePaths:packages/npm/cli/bin/mcpace.js", reason: "executable path is not covered by includePaths" },
		{ path: "requiredPaths:docs/README.md", reason: "required path is not covered by includePaths" },
	]);
});

test("source-tree selection rejects include roots but accepts policy paths", () => {
	const parsed = parseReleaseManifest({
		schema: RELEASE_SOURCE_MANIFEST_SCHEMA,
		selection: "source-tree",
		includePaths: ["src"],
		requiredPaths: ["README.md"],
		executablePaths: ["bin/tool"],
		outputDirectories: ["dist"],
	});
	assert.match(
		parsed.rejectedManifestPaths.find(({ path }) => path === "includePaths")?.reason ?? "",
		/source-tree/i,
	);
	assert.equal(
		parsed.rejectedManifestPaths.some(({ path }) => path.startsWith("requiredPaths:")),
		false,
	);
});

test("actual release manifest is a valid complete policy model", () => {
	const raw = JSON.parse(fs.readFileSync(new URL("../../release-manifest.json", import.meta.url), "utf8"));
	const parsed = parseReleaseManifest(raw);
	assert.equal(parsed.schema, RELEASE_SOURCE_MANIFEST_SCHEMA);
	assert.equal(parsed.selection, "manifest-paths");
	assert.deepEqual(parsed.rejectedManifestPaths, []);
	assert.ok(parsed.requiredPaths.length > 0);
	assert.ok(parsed.executablePaths.length > 0);
	assert.ok(parsed.outputDirectories.length > 0);
	for (const requiredPath of [...parsed.requiredPaths, ...parsed.executablePaths]) {
		assert.equal(pathIsCoveredByRoots(requiredPath, parsed.includePaths), true, requiredPath);
		assert.equal(fs.existsSync(new URL(`../../${requiredPath}`, import.meta.url)), true, requiredPath);
	}
	assert.equal(repoRoot.endsWith("deep-hardening") || fs.existsSync(repoRoot), true);
});
