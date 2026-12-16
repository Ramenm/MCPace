import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
import { cleanChildEnv } from "../../scripts/lib/safe-child-env.mjs";
import {
	publishFileNoReplaceSync,
	readRegularFileStableSync,
	withFileLockSync,
} from "../../scripts/lib/atomic-fs.mjs";
import { trustedNpmCliPath } from "../../scripts/lib/process.mjs";

function read(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

test("atomic filesystem helper uses exclusive temp files, stable file descriptors and rename commit", () => {
	const source = read("scripts/lib/atomic-fs.mjs");
	assert.match(source, /O_CREAT \| constants\.O_EXCL/);
	assert.match(source, /O_NOFOLLOW/);
	assert.match(source, /fs\.fstatSync\(fd, \{ bigint: true \}\)/);
	assert.match(source, /fs\.renameSync\(tempPath, target\)/);
	assert.doesNotMatch(source, /fs\.accessSync/);
});



test("atomic no-replace publication never overwrites an existing artifact", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-publish-no-replace-"));
	try {
		const candidate = path.join(tmp, ".archive.candidate");
		const target = path.join(tmp, "archive.zip");
		fs.writeFileSync(candidate, "new");
		fs.writeFileSync(target, "old");
		assert.throws(
			() => publishFileNoReplaceSync(candidate, target),
			/EEXIST|exists|replace/i,
		);
		assert.equal(fs.readFileSync(target, "utf8"), "old");
		assert.equal(fs.readFileSync(candidate, "utf8"), "new");

		fs.rmSync(target);
		const published = publishFileNoReplaceSync(candidate, target);
		assert.equal(fs.readFileSync(target, "utf8"), "new");
		assert.equal(fs.existsSync(candidate), false);
		assert.equal(published.candidateRemoved, true);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release builder stages verified candidates and publishes them without replacement", () => {
	const source = read("scripts/build-release-artifacts.mjs");
	assert.match(source, /copyRegularFileNoFollowSync/);
	assert.match(source, /lstatStableDirectorySync/);
	assert.match(source, /withFileLockSync/);
	assert.match(source, /writeFileAtomicSync\(\s*manifestCandidatePath/);
	assert.match(source, /publishFileNoReplaceSync\(archiveCandidatePath, archivePath\)/);
	assert.match(source, /publishFileNoReplaceSync\(manifestCandidatePath, manifestPath\)/);
	assert.doesNotMatch(source, /fs\.existsSync\(source\)/);
	assert.doesNotMatch(source, /fs\.copyFileSync/);
	assert.doesNotMatch(source, /fs\.rmSync\(archivePath/);
	assert.doesNotMatch(source, /fs\.writeFileSync\(manifestPath/);
});

test("ZIP policy snapshots source files before delegating atomic encoding", () => {
	const writer = read("scripts/lib/zip-writer.mjs");
	const encoder = read("tools/release/deterministic_zip.py");
	assert.match(
		writer,
		/readRegularFileStableSync\(absolutePath, \{ maxBytes: maxFileBytes \}\)/,
	);
	assert.match(writer, /encodeDeterministicZipSync/);
	assert.match(encoder, /O_NOFOLLOW/);
	assert.match(encoder, /tempfile\.mkstemp[\s\S]*os\.fsync[\s\S]*os\.replace/);
});

test("stable regular-file reader rejects symlink inputs instead of following them", (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-stable-read-"));
	try {
		const target = path.join(tmp, "target.txt");
		const link = path.join(tmp, "link.txt");
		fs.writeFileSync(target, "secret\n");
		try {
			fs.symlinkSync(target, link);
		} catch (error) {
			t.skip(
				`symlink unavailable in this environment: ${error?.message || error}`,
			);
			return;
		}
		assert.throws(
			() => readRegularFileStableSync(link),
			/ELOOP|symbolic|non-regular|not a regular/,
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("file lock recovers dead same-host owner pids but fails closed for foreign locks", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-lock-"));
	const lock = path.join(tmp, "release.lock");
	try {
		fs.writeFileSync(
			lock,
			`${JSON.stringify({ pid: 999999, host: os.hostname(), createdAtMs: Date.now() })}\n`,
		);
		assert.equal(
			withFileLockSync(lock, () => "recovered"),
			"recovered",
		);
		assert.equal(
			fs.existsSync(lock),
			false,
			"recovered lock must be cleaned after callback",
		);

		fs.writeFileSync(
			lock,
			`${JSON.stringify({ pid: 999999, host: "other-host", createdAtMs: 1 })}\n`,
		);
		assert.throws(
			() => withFileLockSync(lock, () => "unreachable"),
			/lock is already held|appears stale/,
		);
		assert.equal(
			fs.existsSync(lock),
			true,
			"foreign or ambiguous locks must not be removed automatically",
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("clean child environment drops common compiler, loader, Node and npm poisoning knobs", () => {
	const cleaned = cleanChildEnv(
		{},
		{
			PATH: "/usr/bin",
			NODE_OPTIONS: "--require ./evil.js",
			RUSTFLAGS: "-C link-arg=-Wl,evil",
			RUSTC_WRAPPER: "/tmp/fake-rustc-wrapper",
			LD_PRELOAD: "/tmp/fake.so",
			DYLD_INSERT_LIBRARIES: "/tmp/fake.dylib",
			npm_execpath: "/tmp/fake-npm-cli.js",
			CARGO_HOME: "/tmp/cargo-home",
		},
	);
	assert.equal(cleaned.PATH, "/usr/bin");
	assert.equal(cleaned.CARGO_HOME, "/tmp/cargo-home");
	for (const key of [
		"NODE_OPTIONS",
		"RUSTFLAGS",
		"RUSTC_WRAPPER",
		"LD_PRELOAD",
		"DYLD_INSERT_LIBRARIES",
		"npm_execpath",
	]) {
		assert.equal(
			Object.hasOwn(cleaned, key),
			false,
			`${key} must not be forwarded by default`,
		);
	}
});

test("npm CLI resolver ignores an injected npm_execpath outside the Node installation", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-fake-npm-"));
	try {
		const fake = path.join(tmp, "npm-cli.js");
		fs.writeFileSync(fake, 'console.log("fake")\n');
		const resolved = trustedNpmCliPath("npm", { npm_execpath: fake });
		assert.notEqual(resolved, path.resolve(fake));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("publish workflow forces manual dispatch through dry-run planning", () => {
	const workflow = read(".github/workflows/publish-npm.yml");
	assert.match(
		workflow,
		/MCPACE_PUBLISH_DRY_RUN:\s*>-\s*\n\s*\$\{\{\s*github\.event_name == 'workflow_dispatch'\s*\}\}/,
	);
	assert.doesNotMatch(workflow, /^\s+dry_run:\s*$/m);
	assert.match(
		workflow,
		/MCPACE_VERSION_OVERRIDE:\s*>-\s*\n\s*\$\{\{[\s\S]*?inputs\.version_override[\s\S]*?\}\}/,
	);
	assert.match(workflow, /group: publish-npm/);
	assert.match(workflow, /\[ "\$MCPACE_PUBLISH_DRY_RUN" = "true" \]/);
	const runBlocks =
		workflow.match(
			/run: \|[\s\S]*?(?=\n\s{6}- name:|\n\s{2}[A-Za-z_-]+:|\n?$)/g,
		) || [];
	for (const block of runBlocks) {
		assert.doesNotMatch(
			block,
			/\$\{\{[^\n]*inputs\.version_override[^\n]*\}\}/,
			"workflow input must not be interpolated directly inside a shell script",
		);
	}
});

test("tooling and local proof command discovery avoid shell command-v probes", () => {
	for (const relativePath of [
		"scripts/tooling-preflight.mjs",
		"scripts/local-proof.mjs",
	]) {
		const source = read(relativePath);
		assert.doesNotMatch(source, /command -v/);
		assert.doesNotMatch(source, /shell: true/);
	}
});
