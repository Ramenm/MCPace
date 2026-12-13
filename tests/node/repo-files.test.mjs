import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
	inspectWorkingTreeFiles,
	listTrackedFiles,
	listWorkingTreeFiles,
} from "../../scripts/lib/repo-files.mjs";

function relativeFiles(root, files) {
	return files
		.map((file) => path.relative(root, file).split(path.sep).join("/"))
		.sort();
}

function writeFile(root, relativePath, contents = `${relativePath}\n`) {
	const file = path.join(root, ...relativePath.split("/"));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, contents);
	return file;
}

function initGit(root) {
	const result = spawnSync("git", ["init", "--quiet"], {
		cwd: root,
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
}

function addGit(root, ...relativePaths) {
	const result = spawnSync("git", ["add", "--", ...relativePaths], {
		cwd: root,
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("no-Git source inventory applies root and nested ignore rules without modifying the tree", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-source-inventory-"));
	try {
		writeFile(
			root,
			".gitignore",
			["/ignored-root/", "*.log", "!keep.log", ""].join("\n"),
		);
		writeFile(root, "README.md");
		writeFile(root, "drop.log");
		writeFile(root, "keep.log");
		writeFile(root, "ignored-root/private.txt");
		writeFile(root, "nested/.gitignore", "*.secret\n!keep.secret\n");
		writeFile(root, "nested/drop.secret");
		writeFile(root, "nested/keep.secret");
		writeFile(root, "nested/source.txt");

		const inventory = inspectWorkingTreeFiles(root);

		assert.equal(inventory.mode, "source-archive");
		assert.deepEqual(relativeFiles(root, inventory.files), [
			".gitignore",
			"README.md",
			"keep.log",
			"nested/.gitignore",
			"nested/keep.secret",
			"nested/source.txt",
		]);
		assert.equal(fs.existsSync(path.join(root, ".git")), false);
		assert.deepEqual(relativeFiles(root, listWorkingTreeFiles(root)), [
			".gitignore",
			"README.md",
			"drop.log",
			"ignored-root/private.txt",
			"keep.log",
			"nested/.gitignore",
			"nested/drop.secret",
			"nested/keep.secret",
			"nested/source.txt",
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("source inventory ignores a parent repository and evaluates the requested root", () => {
	const parent = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-parent-repo-"));
	try {
		initGit(parent);
		writeFile(parent, ".gitignore", "");
		writeFile(parent, "parent.txt");
		addGit(parent, ".gitignore", "parent.txt");
		const root = path.join(parent, "unpacked-source");
		writeFile(root, ".gitignore", "*.secret\n");
		writeFile(root, "README.md");
		writeFile(root, "local.secret");

		const inventory = inspectWorkingTreeFiles(root);

		assert.equal(inventory.mode, "source-archive");
		assert.deepEqual(relativeFiles(root, inventory.files), [
			".gitignore",
			"README.md",
		]);
	} finally {
		fs.rmSync(parent, { recursive: true, force: true });
	}
});

test("Git checkout inventory includes tracked and non-ignored untracked files", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-git-inventory-"));
	try {
		initGit(root);
		writeFile(root, ".gitignore", "*.secret\n");
		writeFile(root, "tracked.txt");
		writeFile(root, "untracked.txt");
		writeFile(root, "ignored.secret");
		addGit(root, ".gitignore", "tracked.txt");

		const inventory = inspectWorkingTreeFiles(root);

		assert.equal(inventory.mode, "git-index");
		assert.deepEqual(relativeFiles(root, inventory.files), [
			".gitignore",
			"tracked.txt",
			"untracked.txt",
		]);
		assert.deepEqual(relativeFiles(root, listTrackedFiles(root)), [
			".gitignore",
			"tracked.txt",
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("filesystem fallback is explicit and deterministic when Git is unavailable", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-fallback-inventory-"));
	try {
		writeFile(root, ".gitignore", "*.secret\n");
		writeFile(root, "z.txt");
		writeFile(root, "a.txt");
		writeFile(root, "included.secret");
		writeFile(root, "node_modules/ignored.js");
		writeFile(root, "target/ignored.bin");

		const inventory = inspectWorkingTreeFiles(root, {
			gitExecutable: "mcpace-test-missing-git-executable",
		});

		assert.equal(inventory.mode, "filesystem-fallback");
		assert.deepEqual(relativeFiles(root, inventory.files), [
			".gitignore",
			"a.txt",
			"included.secret",
			"z.txt",
		]);
		assert.deepEqual(inventory.files, [...inventory.files].sort());
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
