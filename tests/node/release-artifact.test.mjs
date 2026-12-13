import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	deriveProjectName,
	deriveProjectVersion,
	repoRoot,
} from "../../scripts/lib/project-metadata.mjs";
import { sha256File } from "../../scripts/lib/rust-build-provenance.mjs";
import {
	listZipEntries,
	listZipEntryMetadata,
} from "../../scripts/lib/zip-writer.mjs";

function parseJson(text, label) {
	try {
		return JSON.parse(text);
	} catch (error) {
		assert.fail(
			`${label} did not return valid JSON: ${error?.message || error}\n${text}`,
		);
	}
}


function runGit(root, args) {
	const result = spawnSync("git", ["-C", root, ...args], {
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return result;
}

function commitAll(root, message = "fixture") {
	runGit(root, ["add", "--all"]);
	runGit(root, [
		"-c",
		"user.name=MCPace Test",
		"-c",
		"user.email=tests@mcpace.invalid",
		"commit",
		"--quiet",
		"-m",
		message,
	]);
}

function makeMiniReleaseRepo(includePaths, { initializeGit = true, manifestOverrides = {} } = {}) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-release-mini-"));
	fs.mkdirSync(path.join(tmp, "scripts", "lib"), { recursive: true });
	fs.mkdirSync(path.join(tmp, "tools", "release"), { recursive: true });
	for (const relativePath of [
		"scripts/build-release-artifacts.mjs",
		"scripts/lib/atomic-fs.mjs",
		"scripts/lib/project-metadata.mjs",
		"scripts/lib/path-boundary.mjs",
		"scripts/lib/repo-files.mjs",
		"scripts/lib/rust-build-provenance.mjs",
		"scripts/lib/zip-writer.mjs",
		"scripts/lib/zip-encoder.mjs",
		"scripts/lib/safe-child-env.mjs",
		"tools/release/deterministic_zip.py",
		"scripts/lib/source-archive-policy.mjs",
		"scripts/lib/release-manifest.mjs",
		"scripts/lib/release-profile.mjs",
		"scripts/lib/release-source.mjs",
		"scripts/lib/release-time.mjs",
	]) {
		fs.cpSync(path.join(repoRoot, relativePath), path.join(tmp, relativePath));
	}
	fs.writeFileSync(
		path.join(tmp, "package.json"),
		JSON.stringify({ name: "mcpace-workspace", version: "0.7.3" }, null, 2),
	);
	fs.writeFileSync(
		path.join(tmp, "Cargo.toml"),
		'[package]\nname = "mcpace"\nversion = "0.7.3"\n',
	);
	fs.writeFileSync(path.join(tmp, "README.md"), "# MCPace\n");
	fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
	fs.writeFileSync(path.join(tmp, "docs", "README.md"), "# Docs\n");
	fs.mkdirSync(path.join(tmp, "reports"), { recursive: true });
	fs.writeFileSync(path.join(tmp, "reports", "summary.md"), "# Summary\n");
	fs.writeFileSync(
		path.join(tmp, "release-manifest.json"),
		JSON.stringify(
			{
				schema: "mcpace.releaseSourceManifest.v3",
				selection: "manifest-paths",
				includePaths,
				optionalIncludePaths: [],
				requiredPaths: [
					"Cargo.toml",
					"README.md",
					"docs/README.md",
					"package.json",
					"reports/summary.md",
				],
				runtimeDirectories: [],
				executablePaths: [],
				outputDirectories: ["out"],
				...manifestOverrides,
			},
			null,
			2,
		),
	);
	if (initializeGit) {
		runGit(tmp, ["init", "--quiet"]);
		commitAll(tmp, "initial fixture");
	}
	return tmp;
}

function runMiniRelease(tmp, options = {}) {
	return spawnSync(
		process.execPath,
		[
			"scripts/build-release-artifacts.mjs",
			"--json",
			...(options.dryRun ? ["--dry-run"] : []),
			...(options.profile ? ["--profile", options.profile] : []),
			"--out-dir",
			options.outDir || path.join(tmp, "out"),
			"--timestamp",
			options.timestamp || "210526-120059",
		],
		{
			cwd: tmp,
			encoding: "utf8",
			env: options.env || process.env,
			windowsHide: true,
		},
	);
}


test("release artifact builder supports a no-Git source archive without weakening ignore policy", () => {
	const includePaths = [
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
		"release-manifest.json",
		"scripts",
		"bin",
	];
	const tmp = makeMiniReleaseRepo(includePaths, {
		initializeGit: false,
		manifestOverrides: { executablePaths: ["bin/fixture-tool"] },
	});
	try {
		fs.mkdirSync(path.join(tmp, "bin"), { recursive: true });
		const executable = path.join(tmp, "bin", "fixture-tool");
		fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n");
		if (process.platform !== "win32") fs.chmodSync(executable, 0o755);

		const result = runMiniRelease(tmp);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = parseJson(result.stdout, "source archive release");
		assert.equal(payload.status, "pass");
		assert.equal(payload.verificationReport.sourceInventoryMode, "source-archive");
		assert.equal(payload.verificationReport.requireTrackedFiles, false);
		assert.equal(fs.existsSync(path.join(tmp, ".git")), false);

		const artifactManifest = parseJson(
			fs.readFileSync(payload.manifestPath, "utf8"),
			"source archive artifact manifest",
		);
		const archived = listZipEntries(payload.archive.path)
			.map((entry) => entry.split("/").slice(1).join("/"))
			.sort();
		assert.deepEqual(archived, [...artifactManifest.files].sort());
		assert.ok(
			artifactManifest.files.every((file) =>
				includePaths.some(
					(included) => file === included || file.startsWith(`${included}/`),
				),
			),
			"every archived file must be selected by the release manifest",
		);

		if (process.platform !== "win32") {
			const metadata = listZipEntryMetadata(payload.archive.path).find(
				(entry) => entry.name === `${payload.rootName}/bin/fixture-tool`,
			);
			assert.ok(metadata);
			assert.notEqual(metadata.unixMode & 0o111, 0);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("no-Git release rejects ignored files found below an included directory", () => {
	const tmp = makeMiniReleaseRepo(
		[
			"README.md",
			"docs/README.md",
			"reports/summary.md",
			"Cargo.toml",
			"package.json",
			"secrets",
		],
		{ initializeGit: false },
	);
	try {
		fs.writeFileSync(path.join(tmp, ".gitignore"), "/secrets/*.json\n");
		fs.mkdirSync(path.join(tmp, "secrets"), { recursive: true });
		fs.writeFileSync(path.join(tmp, "secrets", "README.md"), "# Public\n");
		fs.writeFileSync(
			path.join(tmp, "secrets", "local.json"),
			'{"token":"fixture-secret"}\n',
		);

		const result = runMiniRelease(tmp);
		assert.notEqual(result.status, 0);
		const payload = parseJson(result.stdout, "no-Git ignored source rejection");
		assert.equal(payload.status, "failed");
		assert.match(payload.error, /ignored by Git/);
		assert.match(payload.error, /secrets\/local\.json/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release builder fails closed when neither a Git index nor Git ignore evaluation is available", () => {
	const tmp = makeMiniReleaseRepo(
		[
			"README.md",
			"docs/README.md",
			"reports/summary.md",
			"Cargo.toml",
			"package.json",
		],
		{ initializeGit: false },
	);
	const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-no-git-path-"));
	try {
		const result = runMiniRelease(tmp, {
			env: { ...process.env, PATH: emptyPath, Path: emptyPath },
		});
		assert.notEqual(result.status, 0);
		const payload = parseJson(result.stdout, "unproven source inventory");
		assert.equal(payload.status, "failed");
		assert.match(payload.error, /filesystem-fallback/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(emptyPath, { recursive: true, force: true });
	}
});

test("Git-index release rejects non-dry-run files that were not added to the index", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
	]);
	try {
		fs.writeFileSync(path.join(tmp, "docs", "untracked.md"), "# Untracked\n");
		const result = runMiniRelease(tmp);
		assert.notEqual(result.status, 0);
		const payload = parseJson(result.stdout, "untracked source rejection");
		assert.equal(payload.status, "failed");
		assert.match(payload.error, /untracked/);
		assert.match(payload.error, /docs\/untracked\.md/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release required paths are owned by the manifest rather than a builder literal", () => {
	const tmp = makeMiniReleaseRepo(
		["README.md", "Cargo.toml", "package.json", "release-manifest.json", "policy.txt"],
		{
			manifestOverrides: {
				requiredPaths: ["README.md", "Cargo.toml", "package.json", "release-manifest.json", "policy.txt"],
			},
		},
	);
	try {
		fs.writeFileSync(path.join(tmp, "policy.txt"), "policy\n");
		fs.rmSync(path.join(tmp, "docs"), { recursive: true, force: true });
		fs.rmSync(path.join(tmp, "reports"), { recursive: true, force: true });
		commitAll(tmp, "fixture update");
		const result = runMiniRelease(tmp);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = parseJson(result.stdout, "manifest-owned required paths");
		assert.deepEqual(payload.verificationReport.missingRequiredPaths, []);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release fails when a manifest-declared required path is absent", () => {
	const tmp = makeMiniReleaseRepo(
		["README.md", "docs", "reports/summary.md", "Cargo.toml", "package.json"],
		{ manifestOverrides: { requiredPaths: ["README.md", "docs/required-policy.txt"] } },
	);
	try {
		const result = runMiniRelease(tmp);
		assert.notEqual(result.status, 0);
		const payload = parseJson(result.stdout, "missing manifest required path");
		assert.match(payload.error, /docs\/required-policy\.txt/);
		assert.match(payload.error, /missingRequiredPaths|required path/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("missing optional release roots are reported but do not fail the build", () => {
	const tmp = makeMiniReleaseRepo(
		["README.md", "docs/README.md", "reports/summary.md", "Cargo.toml", "package.json"],
		{ manifestOverrides: { optionalIncludePaths: ["optional-docs"] } },
	);
	try {
		const result = runMiniRelease(tmp);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = parseJson(result.stdout, "optional release root");
		assert.deepEqual(payload.verificationReport.missingOptionalIncludePaths, ["optional-docs"]);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release output overlap is rejected before creating source-tree state", () => {
	const tmp = makeMiniReleaseRepo(
		["README.md", "docs/README.md", "reports/summary.md", "Cargo.toml", "package.json", "src"],
	);
	const unsafeOutput = path.join(tmp, "src", "generated-release");
	try {
		fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
		fs.writeFileSync(path.join(tmp, "src", "app.js"), "export {};\n");
		commitAll(tmp, "fixture update");
		const result = runMiniRelease(tmp, { outDir: unsafeOutput });
		assert.notEqual(result.status, 0);
		const payload = parseJson(result.stdout, "overlapping release output");
		assert.match(payload.error, /release output/i);
		assert.equal(fs.existsSync(unsafeOutput), false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("manifest executable paths must be executable before ZIP creation", (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX source mode contract is verified on Unix hosts");
		return;
	}
	const tmp = makeMiniReleaseRepo(
		["README.md", "docs/README.md", "reports/summary.md", "Cargo.toml", "package.json", "bin/tool"],
		{ manifestOverrides: { executablePaths: ["bin/tool"] } },
	);
	try {
		fs.mkdirSync(path.join(tmp, "bin"), { recursive: true });
		fs.writeFileSync(path.join(tmp, "bin", "tool"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
		fs.chmodSync(path.join(tmp, "bin", "tool"), 0o644);
		commitAll(tmp, "fixture update");
		const result = runMiniRelease(tmp);
		assert.notEqual(result.status, 0);
		const payload = parseJson(result.stdout, "non-executable release path");
		assert.match(payload.error, /executablePaths|not executable/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release artifacts bind content and canonical modes to one source snapshot", () => {
	const tmp = makeMiniReleaseRepo(
		[
			"README.md",
			"docs/README.md",
			"reports/summary.md",
			"Cargo.toml",
			"package.json",
			"bin/tool",
			"data/config.json",
		],
		{ manifestOverrides: { executablePaths: ["bin/tool"] } },
	);
	try {
		fs.mkdirSync(path.join(tmp, "bin"), { recursive: true });
		fs.mkdirSync(path.join(tmp, "data"), { recursive: true });
		fs.writeFileSync(path.join(tmp, "bin", "tool"), "#!/bin/sh\nexit 0\n");
		fs.writeFileSync(path.join(tmp, "data", "config.json"), "{}\n");
		if (process.platform !== "win32") {
			fs.chmodSync(path.join(tmp, "bin", "tool"), 0o755);
			fs.chmodSync(path.join(tmp, "data", "config.json"), 0o755);
		}
		commitAll(tmp, "add canonical mode fixtures");

		const result = runMiniRelease(tmp);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = parseJson(result.stdout, "snapshot-bound release");
		const artifactManifest = parseJson(
			fs.readFileSync(payload.manifestPath, "utf8"),
			"snapshot-bound artifact manifest",
		);

		assert.match(payload.sourceSnapshotSha256, /^[a-f0-9]{64}$/);
		assert.equal(
			payload.sourceSnapshotSha256,
			artifactManifest.sourceSnapshot.sha256,
		);
		assert.equal(
			payload.verificationReport.sourceSnapshotSha256,
			artifactManifest.sourceSnapshot.sha256,
		);
		assert.equal(
			payload.verificationReport.stagedSnapshotSha256,
			artifactManifest.sourceSnapshot.sha256,
		);
		assert.equal(payload.verificationReport.snapshotStatus, "pass");
		assert.deepEqual(payload.zipVerification.contentMismatches, []);

		const metadata = new Map(
			listZipEntryMetadata(payload.archive.path).map((entry) => [entry.name, entry]),
		);
		const sourceEntries = new Map(
			artifactManifest.sourceSnapshot.entries.map((entry) => [entry.path, entry]),
		);
		assert.equal(metadata.get(`${payload.rootName}/bin/tool`).unixMode & 0o777, 0o755);
		assert.equal(
			metadata.get(`${payload.rootName}/data/config.json`).unixMode & 0o777,
			0o644,
		);
		assert.equal(
			metadata.get(`${payload.rootName}/bin/tool`).payloadSha256,
			sourceEntries.get("bin/tool").sha256,
		);
		assert.equal(
			metadata.get(`${payload.rootName}/data/config.json`).payloadSha256,
			sourceEntries.get("data/config.json").sha256,
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("Git release binds non-dry-run artifacts to a clean committed checkout", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
	]);
	const dryOut = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-dirty-dry-run-"));
	const releaseOut = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-dirty-release-"));
	try {
		fs.appendFileSync(path.join(tmp, "README.md"), "dirty change\n");

		const dryRunResult = runMiniRelease(tmp, {
			dryRun: true,
			outDir: dryOut,
		});
		assert.equal(dryRunResult.status, 0, dryRunResult.stderr || dryRunResult.stdout);
		const dryRunPayload = parseJson(dryRunResult.stdout, "dirty release dry-run");
		assert.equal(dryRunPayload.verificationReport.workingTreeClean, false);
		assert.ok(
			dryRunPayload.verificationReport.workingTreeChanges.some((entry) =>
				entry.includes("README.md"),
			),
		);

		const releaseResult = runMiniRelease(tmp, {
			outDir: releaseOut,
		});
		assert.notEqual(releaseResult.status, 0);
		const releasePayload = parseJson(releaseResult.stdout, "dirty non-dry release");
		assert.match(releasePayload.error, /clean committed checkout|working tree|dirty/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(dryOut, { recursive: true, force: true });
		fs.rmSync(releaseOut, { recursive: true, force: true });
	}
});

test("release artifact builder creates a verified single-root source ZIP from the manifest", () => {
	const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-release-test-"));
	try {
		const result = spawnSync(
			process.execPath,
			[
				"scripts/build-release-artifacts.mjs",
				"--json",
				"--out-dir",
				outDir,
				"--timestamp",
				"210526-120001",
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				windowsHide: true,
			},
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = parseJson(result.stdout, "release artifact builder");
		assert.equal(payload.status, "pass");
		assert.equal(
			payload.rootName,
			`mcpace-v${deriveProjectVersion()}-core-210526-120001`,
		);
		assert.equal(payload.releaseProfile.name, "core");
		assert.equal(payload.verificationReport.sourceProofStatus, "pass");
		assert.deepEqual(payload.verificationReport.rejectedManifestPaths, []);
		assert.deepEqual(payload.verificationReport.rejectedSourcePaths, []);
		assert.equal(
			fs.existsSync(payload.archive.path),
			true,
			"ZIP archive was not created",
		);
		assert.equal(
			fs.existsSync(payload.manifestPath),
			true,
			"artifact manifest was not created",
		);

		const artifactManifest = parseJson(
			fs.readFileSync(payload.manifestPath, "utf8"),
			"artifact manifest",
		);
		assert.equal(
			artifactManifest.sourceRoot,
			".",
			"artifact manifest must not leak a machine-local absolute root",
		);
		assert.equal(artifactManifest.sourceRootName, deriveProjectName());
		const archiveSha256 = sha256File(payload.archive.path);
		assert.equal(payload.archive.sha256, archiveSha256);
		assert.equal(artifactManifest.archive.sha256, archiveSha256);
		assert.equal(artifactManifest.archive.name, payload.archive.name);
		assert.equal(artifactManifest.archive.status, "verified");
		assert.equal(
			artifactManifest.archive.bytes,
			fs.statSync(payload.archive.path).size,
		);

		const files = listZipEntries(payload.archive.path);
		const zipMetadata = listZipEntryMetadata(payload.archive.path);
		assert.equal(payload.zipVerification.status, "pass");
		assert.equal(payload.zipVerification.entryCount, files.length);
		assert.ok(
			files.every((entry) => entry.startsWith(`${payload.rootName}/`)),
			"archive must contain exactly one root directory",
		);
		assert.equal(artifactManifest.releaseProfile.name, "core");
		for (const required of [
			"README.md",
			"docs/README.md",
			"release-manifest.core.json",
			"release-profiles/core.json",
			"scripts/build-release-artifacts.mjs",
			"src/dashboard/frontend/app.runtime.js",
			"src/dashboard/frontend/app.render.details.js",
		]) {
			assert.ok(
				files.includes(`${payload.rootName}/${required}`),
				`archive missing ${required}`,
			);
		}

		const npmBin = zipMetadata.find(
			(entry) =>
				entry.name === `${payload.rootName}/packages/npm/cli/bin/mcpace.js`,
		);
		assert.ok(npmBin, "archive missing npm CLI bin shim");
		assert.equal(
			npmBin.hostSystem,
			3,
			"release ZIP should store Unix external attributes",
		);
		assert.notEqual(
			npmBin.unixMode & 0o111,
			0,
			"npm CLI bin shim must keep executable bits in the release ZIP",
		);
		for (const forbidden of [
			"node_modules/",
			".git/",
			"target/",
			"dist/",
			".cache/",
		]) {
			assert.equal(
				files.some((entry) => entry.includes(`/${forbidden}`)),
				false,
				`archive includes forbidden ${forbidden}`,
			);
		}
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
});

test("release artifact builder dry-run validates manifest without creating a ZIP", () => {
	const outDir = fs.mkdtempSync(
		path.join(os.tmpdir(), "mcpace-release-dry-run-"),
	);
	try {
		const result = spawnSync(
			process.execPath,
			[
				"scripts/build-release-artifacts.mjs",
				"--json",
				"--dry-run",
				"--out-dir",
				outDir,
				"--timestamp",
				"210526-120002",
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				windowsHide: true,
			},
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		const payload = parseJson(result.stdout, "release artifact dry-run");
		assert.equal(payload.dryRun, true);
		assert.equal(payload.releaseProofStatus, "dry-run");
		assert.equal(payload.verificationReport.sourceProofStatus, "pass");
		assert.deepEqual(payload.verificationReport.rejectedManifestPaths, []);
		assert.equal(
			fs.existsSync(payload.archive.path),
			false,
			"dry-run should not create a ZIP archive",
		);
		assert.equal(
			fs.existsSync(payload.manifestPath),
			true,
			"dry-run should still write a manifest for inspection",
		);
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
});

test("release artifact builder rejects manifest path traversal before staging", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
		"../outside.txt",
	]);
	try {
		const result = runMiniRelease(tmp);
		assert.notEqual(
			result.status,
			0,
			"path traversal manifest entry must fail release build",
		);
		const payload = parseJson(result.stdout, "path traversal rejection");
		assert.equal(payload.status, "failed");
		assert.match(payload.error, /rejectedManifestPaths/);
		assert.match(payload.error, /\.\. path segments/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release artifact builder rejects ignored files under included directories", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
		"mcp_settings.d",
	]);
	try {
		const settingsDir = path.join(tmp, "mcp_settings.d");
		fs.mkdirSync(settingsDir, { recursive: true });
		fs.writeFileSync(path.join(settingsDir, "README.md"), "# Settings\n");
		fs.writeFileSync(path.join(tmp, ".gitignore"), "/mcp_settings.d/*.json\n");
		commitAll(tmp, "add public settings policy");
		fs.writeFileSync(
			path.join(settingsDir, "local-secret.json"),
			'{"headers":{"Authorization":"Bearer fixture-secret"}}\n',
		);

		const result = runMiniRelease(tmp);
		assert.notEqual(
			result.status,
			0,
			"ignored settings must fail release build",
		);
		const payload = parseJson(result.stdout, "ignored source rejection");
		assert.equal(payload.status, "failed");
		assert.match(payload.error, /ignored by Git/);
		assert.match(payload.error, /mcp_settings\.d\/local-secret\.json/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("release artifact builder rejects symlinked source entries instead of following them", (t) => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
		"linked-secret.txt",
	]);
	try {
		fs.writeFileSync(
			path.join(tmp, "secret.txt"),
			"must not be copied through a link\n",
		);
		try {
			fs.symlinkSync(
				path.join(tmp, "secret.txt"),
				path.join(tmp, "linked-secret.txt"),
			);
		} catch (error) {
			t.skip(
				`symlink unavailable in this environment: ${error?.message || error}`,
			);
			return;
		}
		commitAll(tmp, "add symlink fixture");

		const result = runMiniRelease(tmp);
		assert.notEqual(
			result.status,
			0,
			"symlink manifest entry must fail release build",
		);
		const payload = parseJson(result.stdout, "symlink rejection");
		assert.equal(payload.status, "failed");
		assert.match(payload.error, /rejectedSourcePaths/);
		assert.match(payload.error, /symbolic link/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});



test("fixed timestamp makes release archive and manifest byte-for-byte reproducible", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
	]);
	const outA = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-repro-a-"));
	const outB = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-repro-b-"));
	try {
		const first = runMiniRelease(tmp, { outDir: outA, timestamp: "210526-120059" });
		const second = runMiniRelease(tmp, { outDir: outB, timestamp: "210526-120059" });
		assert.equal(first.status, 0, first.stderr || first.stdout);
		assert.equal(second.status, 0, second.stderr || second.stdout);
		const firstPayload = parseJson(first.stdout, "first reproducible release");
		const secondPayload = parseJson(second.stdout, "second reproducible release");
		assert.deepEqual(
			fs.readFileSync(firstPayload.archive.path),
			fs.readFileSync(secondPayload.archive.path),
		);
		assert.deepEqual(
			fs.readFileSync(firstPayload.manifestPath),
			fs.readFileSync(secondPayload.manifestPath),
		);
		const artifactManifest = parseJson(
			fs.readFileSync(firstPayload.manifestPath, "utf8"),
			"reproducible artifact manifest",
		);
		assert.equal(artifactManifest.generatedAt, "2026-05-21T12:00:59.000Z");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(outA, { recursive: true, force: true });
		fs.rmSync(outB, { recursive: true, force: true });
	}
});

test("release builder rejects impossible fixed timestamps before creating output", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
	]);
	const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-invalid-release-time-"));
	try {
		for (const timestamp of ["310226-120000", "210526-240000", "210526-120060"]) {
			const outDir = path.join(outputRoot, timestamp);
			const result = runMiniRelease(tmp, { outDir, timestamp });
			assert.notEqual(result.status, 0, timestamp);
			const payload = parseJson(result.stdout, `invalid release timestamp ${timestamp}`);
			assert.match(payload.error, /release timestamp/i);
			assert.equal(fs.existsSync(outDir), false);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(outputRoot, { recursive: true, force: true });
	}
});

test("release artifact names are immutable and an existing timestamp is never overwritten", () => {
	const tmp = makeMiniReleaseRepo([
		"README.md",
		"docs/README.md",
		"reports/summary.md",
		"Cargo.toml",
		"package.json",
	]);
	try {
		const first = runMiniRelease(tmp);
		assert.equal(first.status, 0, first.stderr || first.stdout);
		const firstPayload = parseJson(first.stdout, "first immutable release");
		const archiveBefore = fs.readFileSync(firstPayload.archive.path);
		const manifestBefore = fs.readFileSync(firstPayload.manifestPath);

		const second = runMiniRelease(tmp);
		assert.notEqual(second.status, 0, "same timestamp must not overwrite an existing artifact");
		const secondPayload = parseJson(second.stdout, "duplicate immutable release");
		assert.match(secondPayload.error, /already exists|immutable|collision/i);
		assert.deepEqual(fs.readFileSync(firstPayload.archive.path), archiveBefore);
		assert.deepEqual(fs.readFileSync(firstPayload.manifestPath), manifestBefore);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
