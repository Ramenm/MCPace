import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

function trackedExecutablePaths() {
	const result = spawnSync(
		"git",
		["-C", repoRoot, "ls-files", "--stage", "-z"],
		{ encoding: "utf8", windowsHide: true },
	);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return result.stdout
		.split("\0")
		.filter(Boolean)
		.map((record) => {
			const match = /^(\d+) [0-9a-f]+ \d+\t(.+)$/.exec(record);
			assert.ok(match, `unexpected git index record: ${JSON.stringify(record)}`);
			return { mode: match[1], path: match[2] };
		})
		.filter((entry) => entry.mode === "100755")
		.map((entry) => entry.path)
		.sort();
}

test("Git executable modes exactly match the release executable policy", () => {
	const manifest = JSON.parse(
		fs.readFileSync(`${repoRoot}/release-manifest.json`, "utf8"),
	);
	const expected = [...manifest.executablePaths].sort();
	assert.deepEqual(
		trackedExecutablePaths(),
		expected,
		"tracked executable bits must be declared in release-manifest.json and no policy path may lose its executable bit",
	);
});
