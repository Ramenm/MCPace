import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectPhysicalPathBoundary } from "../../scripts/lib/path-boundary.mjs";

function tempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-path-boundary-"));
}

function symlink(target, linkPath, type) {
	try {
		fs.symlinkSync(target, linkPath, type);
		return true;
	} catch (error) {
		assert.match(String(error?.code || ""), /^(?:EPERM|EACCES|ENOSYS|UNKNOWN)$/);
		return false;
	}
}

test("physical path inspection preserves a missing tail below a real ancestor", () => {
	const root = tempRoot();
	try {
		fs.mkdirSync(path.join(root, "dist"));
		const boundary = inspectPhysicalPathBoundary(root, path.join(root, "dist", "release", "x.zip"));
		assert.equal(boundary.lexicalPath, path.join(root, "dist", "release", "x.zip"));
		assert.equal(boundary.nearestExistingPath, path.join(root, "dist"));
		assert.deepEqual(boundary.missingSegments, ["release", "x.zip"]);
		assert.equal(boundary.effectivePath, boundary.lexicalPath);
		assert.equal(boundary.exists, false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("physical path inspection rejects direct and intermediate symlink aliases", () => {
	const root = tempRoot();
	const outside = tempRoot();
	try {
		fs.mkdirSync(path.join(outside, "target"));
		const direct = path.join(root, "direct");
		if (!symlink(path.join(outside, "target"), direct, "dir")) return;
		assert.throws(
			() => inspectPhysicalPathBoundary(root, path.join(direct, "missing")),
			/symbolic link|alias/i,
		);
		fs.mkdirSync(path.join(outside, "target", "existing"));
		assert.throws(
			() => inspectPhysicalPathBoundary(root, path.join(direct, "existing")),
			/symbolic link|alias/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("physical path inspection rejects traversing below a regular file", () => {
	const root = tempRoot();
	try {
		fs.writeFileSync(path.join(root, "file"), "x");
		assert.throws(
			() => inspectPhysicalPathBoundary(root, path.join(root, "file", "child")),
			/not a directory|regular file|ancestor/i,
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
