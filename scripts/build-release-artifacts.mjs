#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	copyRegularFileNoFollowSync,
	lstatStableDirectorySync,
	publishFileNoReplaceSync,
	writeFileAtomicSync,
	withFileLockSync,
} from "./lib/atomic-fs.mjs";
import {
	deriveProjectName,
	deriveProjectVersion,
	repoRoot,
} from "./lib/project-metadata.mjs";
import { listTrackedFiles } from "./lib/repo-files.mjs";
import {
	assertSafeReleaseOutput,
	computeReleaseSourceSnapshot,
	readReleaseSourceManifest,
	resolveReleaseSourceSelection,
} from "./lib/release-source.mjs";
import {
	DEFAULT_RELEASE_PROFILE,
	resolveReleaseProfile,
} from "./lib/release-profile.mjs";
import { sha256File } from "./lib/rust-build-provenance.mjs";
import {
	assertSourceArchivePolicy,
	sourceArchivePolicyIssue,
} from "./lib/source-archive-policy.mjs";
import { resolveReleaseTime } from "./lib/release-time.mjs";
import {
	analyzePortableZipPaths,
	createZipFromDirectory,
	listZipEntryMetadata,
} from "./lib/zip-writer.mjs";

const DEFAULT_MAX_RELEASE_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_RELEASE_TOTAL_BYTES = 512 * 1024 * 1024;
const BUILD_SCHEMA = "mcpace.releaseArtifactBuild.v1";
const ARTIFACT_MANIFEST_SCHEMA = "mcpace.releaseArtifactManifest.v1";

function compareStrings(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelative(root, absolutePath) {
	return path.relative(root, absolutePath).split(path.sep).join("/");
}

function positiveIntegerEnv(name, fallback) {
	const raw = process.env[name];
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive safe integer`);
	}
	return value;
}

function parseCliArgs(tokens) {
	const options = {
		json: false,
		dryRun: false,
		outDir: path.join(repoRoot, ".artifacts"),
		timestamp: process.env.MCPACE_RELEASE_TIMESTAMP || null,
		profile: DEFAULT_RELEASE_PROFILE,
		profileExplicit: false,
	};
	const seen = new Set();
	const booleans = new Map([
		["--json", "json"],
		["--dry-run", "dryRun"],
	]);
	const values = new Map([
		["--out-dir", "outDir"],
		["--timestamp", "timestamp"],
		["--profile", "profile"],
	]);

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (seen.has(token)) throw new Error(`duplicate release option: ${token}`);
		if (booleans.has(token)) {
			seen.add(token);
			options[booleans.get(token)] = true;
			continue;
		}
		if (values.has(token)) {
			seen.add(token);
			const value = tokens[index + 1];
			if (value === undefined || value.startsWith("--")) {
				throw new Error(`${token} requires a value`);
			}
			options[values.get(token)] = value;
			if (token === "--profile") options.profileExplicit = true;
			index += 1;
			continue;
		}
		throw new Error(`unknown release option: ${token}`);
	}
	options.outDir = path.resolve(options.outDir);
	return Object.freeze({
		...options,
		releaseTime: resolveReleaseTime(options.timestamp),
	});
}

function currentGitRevision(root) {
	const result = spawnSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], {
		encoding: "utf8",
		windowsHide: true,
	});
	return result.status === 0 && result.stdout.trim()
		? result.stdout.trim()
		: null;
}

function relativePathIsCovered(relativePath, roots) {
	return roots.some(
		(root) =>
			relativePath === root || relativePath.startsWith(`${root}/`),
	);
}

function gitWorkingTreeState(root, excludedRoots = []) {
	const result = spawnSync(
		"git",
		["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
		{
			encoding: "utf8",
			windowsHide: true,
		},
	);
	if (result.status !== 0 || typeof result.stdout !== "string") {
		return {
			readable: false,
			clean: false,
			changes: ["Git working-tree status is unavailable"],
		};
	}
	const tokens = result.stdout.split("\0").filter(Boolean);
	const changes = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const record = tokens[index];
		const hasStatus = record.length >= 4 && record[2] === " ";
		const status = hasStatus ? record.slice(0, 2) : "??";
		const paths = [hasStatus ? record.slice(3) : record];
		if (hasStatus && /[RC]/.test(status) && tokens[index + 1]) {
			paths.push(tokens[index + 1]);
			index += 1;
		}
		const normalizedPaths = paths.map((value) => value.replace(/\\/g, "/"));
		if (
			normalizedPaths.length > 0 &&
			normalizedPaths.every((value) =>
				relativePathIsCovered(value, excludedRoots),
			)
		) {
			continue;
		}
		changes.push(`${status} ${normalizedPaths.join(" -> ")}`);
	}
	changes.sort(compareStrings);
	return { readable: true, clean: changes.length === 0, changes };
}

function trackedPathSet(root) {
	return new Set(
		listTrackedFiles(root).map((absolutePath) =>
			normalizeRelative(root, absolutePath),
		),
	);
}

function pathsEqual(left, right) {
	return (
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}

function issuesEqual(left, right) {
	return JSON.stringify(left) === JSON.stringify(right);
}

function selectionChanged(before, after) {
	const fields = [
		"relativeFiles",
		"skippedPaths",
		"excludedRuntimePaths",
		"excludedPolicyPaths",
		"excludedOutputPaths",
		"missingIncludePaths",
		"missingOptionalIncludePaths",
		"missingRequiredPaths",
	];
	const changedFields = fields.filter(
		(field) => !pathsEqual(before[field] ?? [], after[field] ?? []),
	);
	if (!issuesEqual(before.rejectedSourcePaths ?? [], after.rejectedSourcePaths ?? [])) {
		changedFields.push("rejectedSourcePaths");
	}
	if (before.inventory.mode !== after.inventory.mode) {
		changedFields.push("sourceInventoryMode");
	}
	return changedFields.sort(compareStrings);
}

function executablePathIssues(selection) {
	if (process.platform === "win32") return [];
	const selected = new Set(selection.relativeFiles);
	const issues = [];
	for (const relativePath of selection.manifest.executablePaths ?? []) {
		if (!selected.has(relativePath)) {
			issues.push({
				path: relativePath,
				reason: "executablePaths entry is absent from the selected source files",
			});
			continue;
		}
		try {
			const stat = fs.lstatSync(path.join(selection.root, ...relativePath.split("/")));
			if (!stat.isFile() || stat.isSymbolicLink()) {
				issues.push({
					path: relativePath,
					reason: "executablePaths entry is not a regular source file",
				});
			} else if ((stat.mode & 0o111) === 0) {
				issues.push({
					path: relativePath,
					reason: "executablePaths entry is not executable",
				});
			}
		} catch (error) {
			issues.push({ path: relativePath, reason: error?.message ?? String(error) });
		}
	}
	return issues.sort((left, right) => compareStrings(left.path, right.path));
}

function untrackedPathIssues(selection, trackedPaths, requireTrackedFiles) {
	if (!requireTrackedFiles) return [];
	return selection.relativeFiles
		.filter((relativePath) => !trackedPaths.has(relativePath))
		.map((relativePath) => ({
			path: relativePath,
			reason:
				"source entry is untracked and cannot enter a non-dry-run release archive",
		}));
}

function forbiddenSelectedPaths(selection) {
	return selection.relativeFiles.filter((relativePath) =>
		Boolean(sourceArchivePolicyIssue(relativePath, { allowSingleRoot: false })),
	);
}

function makeVerificationReport({
	selection,
	requireTrackedFiles,
	sourceRevision,
	workingTreeState,
	trackedIssues,
	executableIssues,
	portablePathAnalysis,
	resourceLimits,
	copiedFileCount = 0,
	copiedBytes = 0,
	copyIssues = [],
	resourceLimitIssues = [],
	selectionStability = { status: "not-checked", changedFields: [] },
	sourceSnapshotSha256 = null,
	stagedSnapshotSha256 = null,
	secondSourceSnapshotSha256 = null,
	snapshotStatus = "not-checked",
}) {
	const rejectedSourcePaths = [
		...(selection.rejectedSourcePaths ?? []),
		...trackedIssues,
		...copyIssues,
	].sort(
		(left, right) =>
			compareStrings(left.path, right.path) ||
			compareStrings(left.reason, right.reason),
	);
	const forbiddenIncludedPaths = forbiddenSelectedPaths(selection);
	const committedGitSourceIsValid =
		!requireTrackedFiles ||
		(Boolean(sourceRevision) && workingTreeState?.readable && workingTreeState.clean);
	const sourceProofStatus =
		selection.inventory.mode !== "filesystem-fallback" &&
		committedGitSourceIsValid &&
		rejectedSourcePaths.length === 0 &&
		(selection.missingIncludePaths ?? []).length === 0 &&
		(selection.missingRequiredPaths ?? []).length === 0 &&
		forbiddenIncludedPaths.length === 0 &&
		portablePathAnalysis.issues.length === 0 &&
		portablePathAnalysis.collisions.length === 0 &&
		executableIssues.length === 0 &&
		resourceLimitIssues.length === 0 &&
		snapshotStatus !== "failed" &&
		selectionStability.status !== "failed"
			? "pass"
			: "failed";

	return {
		sourceInventoryMode: selection.inventory.mode,
		sourceRevision,
		requireTrackedFiles,
		workingTreeClean:
			selection.inventory.mode === "git-index" ? Boolean(workingTreeState?.clean) : null,
		workingTreeChanges:
			selection.inventory.mode === "git-index" ? [...(workingTreeState?.changes ?? [])] : [],
		sourceProofStatus,
		selectedFileCount: selection.relativeFiles.length,
		copiedFileCount,
		skippedPaths: [...(selection.skippedPaths ?? [])],
		excludedRuntimePaths: [...(selection.excludedRuntimePaths ?? [])],
		excludedPolicyPaths: [...(selection.excludedPolicyPaths ?? [])],
		excludedOutputPaths: [...(selection.excludedOutputPaths ?? [])],
		rejectedManifestPaths: [...(selection.manifest.rejectedManifestPaths ?? [])],
		rejectedSourcePaths,
		missingManifestPaths: [...(selection.missingIncludePaths ?? [])],
		missingOptionalIncludePaths: [
			...(selection.missingOptionalIncludePaths ?? []),
		],
		missingRequiredPaths: [...(selection.missingRequiredPaths ?? [])],
		forbiddenIncludedPaths,
		executablePathIssues: executableIssues,
		portablePathIssues: portablePathAnalysis.issues,
		portablePathCollisions: portablePathAnalysis.collisions,
		resourceLimits,
		copiedBytes,
		resourceLimitIssues,
		selectionStability,
		sourceSnapshotSha256,
		stagedSnapshotSha256,
		secondSourceSnapshotSha256,
		snapshotStatus,
	};
}

function assertSourceProof(report) {
	if (report.sourceInventoryMode === "filesystem-fallback") {
		throw new Error(
			"release source inventory mode filesystem-fallback cannot prove ignore policy; Git index or source-archive ignore evaluation is required",
		);
	}
	if (
		report.requireTrackedFiles &&
		(!report.sourceRevision || report.workingTreeClean !== true)
	) {
		throw new Error(
			`non-dry-run Git release requires a clean committed checkout: ${JSON.stringify(report, null, 2)}`,
		);
	}
	if (report.sourceProofStatus !== "pass") {
		throw new Error(
			`source bundle verification failed: ${JSON.stringify(report, null, 2)}`,
		);
	}
}

function walkStagedFiles(root) {
	const files = [];
	const modes = new Map();
	const stack = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		let entries;
		try {
			({ entries } = lstatStableDirectorySync(current));
		} catch (error) {
			throw new Error(
				`failed to inspect staged release directory '${normalizeRelative(root, current)}': ${error?.message ?? error}`,
			);
		}
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			const stat = fs.lstatSync(full);
			const relative = normalizeRelative(root, full);
			if (stat.isSymbolicLink()) {
				throw new Error(`staged release entry is a symbolic link: ${relative}`);
			}
			if (stat.isDirectory()) {
				stack.push(full);
			} else if (stat.isFile()) {
				files.push(relative);
				modes.set(relative, stat.mode & 0o777);
			} else {
				throw new Error(
					`staged release entry is not a regular file: ${relative}`,
				);
			}
		}
	}
	files.sort(compareStrings);
	return { files, modes };
}

function stageSelectedFiles(selection, stagedRoot, resourceLimits) {
	const copyIssues = [];
	let copiedBytes = 0;
	for (let index = 0; index < selection.relativeFiles.length; index += 1) {
		const relativePath = selection.relativeFiles[index];
		const sourcePath = selection.files[index];
		const destination = path.join(stagedRoot, ...relativePath.split("/"));
		try {
			const copied = copyRegularFileNoFollowSync(sourcePath, destination, {
				maxBytes: resourceLimits.maxFileBytes,
			});
			copiedBytes += copied.size;
		} catch (error) {
			copyIssues.push({
				path: relativePath,
				reason: error?.message ?? String(error),
			});
		}
	}
	return { copiedBytes, copyIssues };
}

function validateZipContents(
	archivePath,
	rootName,
	stagedFiles,
	expectedModes,
	expectedHashes,
) {
	const metadata = listZipEntryMetadata(archivePath);
	const expectedNames = stagedFiles.map((file) => `${rootName}/${file}`);
	const expected = new Set(expectedNames);
	const actual = metadata.map((entry) => entry.name);
	const actualSet = new Set(actual);
	const outsideRoot = actual.filter(
		(entry) => !entry.startsWith(`${rootName}/`),
	);
	const missing = expectedNames.filter((entry) => !actualSet.has(entry));
	const extra = actual.filter((entry) => !expected.has(entry));
	const modeMismatches = [];
	const contentMismatches = [];
	const byName = new Map(metadata.map((entry) => [entry.name, entry]));
	for (const relativePath of stagedFiles) {
		const entry = byName.get(`${rootName}/${relativePath}`);
		if (!entry) continue;
		const expectedMode = expectedModes.get(relativePath);
		const actualMode = entry.unixMode & 0o777;
		if (actualMode !== expectedMode) {
			modeMismatches.push({ path: relativePath, expectedMode, actualMode });
		}
		const expectedSha256 = expectedHashes.get(relativePath);
		if (entry.payloadSha256 !== expectedSha256) {
			contentMismatches.push({
				path: relativePath,
				expectedSha256,
				actualSha256: entry.payloadSha256,
			});
		}
	}
	return {
		status:
			outsideRoot.length === 0 &&
			missing.length === 0 &&
			extra.length === 0 &&
			modeMismatches.length === 0 &&
			contentMismatches.length === 0
				? "pass"
				: "failed",
		entryCount: actual.length,
		outsideRoot,
		missing,
		extra,
		duplicateEntries: [],
		modeMismatches,
		contentMismatches,
	};
}

function assertOutputSlotsAvailable(archivePath, manifestPath) {
	const existing = [archivePath, manifestPath].filter((candidate) =>
		fs.existsSync(candidate),
	);
	if (existing.length > 0) {
		throw new Error(
			`release artifact path already exists and is immutable: ${existing.join(", ")}`,
		);
	}
}

function hiddenCandidatePath(finalPath) {
	return path.join(
		path.dirname(finalPath),
		`.${path.basename(finalPath)}.candidate-${process.pid}-${crypto.randomBytes(8).toString("hex")}`,
	);
}

function resolveBuildProfile(options) {
	const profileDirectory = path.join(repoRoot, "release-profiles");
	if (fs.existsSync(profileDirectory)) {
		const resolved = resolveReleaseProfile(repoRoot, options.profile);
		return Object.freeze({
			profiled: true,
			name: resolved.name,
			archiveLabel: resolved.archiveLabel,
			profileNames: resolved.profileNames,
			profileFiles: resolved.profileFiles,
			manifestFiles: resolved.manifestFiles,
			manifest: resolved.manifest,
		});
	}
	if (options.profileExplicit) {
		throw new Error(
			`release profile ${options.profile} was requested but release-profiles is unavailable`,
		);
	}
	const manifestRead = readReleaseSourceManifest(repoRoot);
	return Object.freeze({
		profiled: false,
		name: "compatibility",
		archiveLabel: null,
		profileNames: Object.freeze([]),
		profileFiles: Object.freeze([]),
		manifestFiles: Object.freeze(["release-manifest.json"]),
		manifest: manifestRead.parsed,
	});
}

function prepareBuild(options) {
	const releaseProfile = resolveBuildProfile(options);
	const manifest = releaseProfile.manifest;
	if ((manifest.rejectedManifestPaths ?? []).length > 0) {
		throw new Error(
			`release manifest contains rejectedManifestPaths: ${JSON.stringify(manifest.rejectedManifestPaths, null, 2)}`,
		);
	}
	const safeOutput = assertSafeReleaseOutput(
		{ root: repoRoot, manifest },
		options.outDir,
	);
	const selection = resolveReleaseSourceSelection(repoRoot, { manifest });
	const requireTrackedFiles =
		selection.inventory.mode === "git-index" && !options.dryRun;
	const trackedPaths =
		selection.inventory.mode === "git-index"
			? trackedPathSet(repoRoot)
			: new Set();
	const trackedIssues = untrackedPathIssues(
		selection,
		trackedPaths,
		requireTrackedFiles,
	);
	const sourceRevision =
		selection.inventory.mode === "git-index" ? currentGitRevision(repoRoot) : null;
	const workingTreeState =
		selection.inventory.mode === "git-index"
			? gitWorkingTreeState(repoRoot, selection.manifest.outputDirectories ?? [])
			: { readable: true, clean: true, changes: [] };
	const portablePathAnalysis = analyzePortableZipPaths(selection.relativeFiles);
	const executableIssues = executablePathIssues(selection);
	const resourceLimits = Object.freeze({
		maxFileBytes: positiveIntegerEnv(
			"MCPACE_RELEASE_MAX_FILE_BYTES",
			DEFAULT_MAX_RELEASE_FILE_BYTES,
		),
		maxTotalBytes: positiveIntegerEnv(
			"MCPACE_RELEASE_MAX_TOTAL_BYTES",
			DEFAULT_MAX_RELEASE_TOTAL_BYTES,
		),
	});
	const sourceSnapshot = computeReleaseSourceSnapshot(selection, {
		maxFileBytes: resourceLimits.maxFileBytes,
	});
	const verificationReport = makeVerificationReport({
		selection,
		releaseProfile,
		requireTrackedFiles,
		sourceRevision,
		workingTreeState,
		trackedIssues,
		executableIssues,
		portablePathAnalysis,
		resourceLimits,
		sourceSnapshotSha256: sourceSnapshot.sha256,
	});
	assertSourceProof(verificationReport);

	const name = deriveProjectName();
	const version = deriveProjectVersion();
	const { stamp, generatedAt } = options.releaseTime;
	const rootName = releaseProfile.profiled
		? `${name}-v${version}-${releaseProfile.archiveLabel}-${stamp}`
		: `${name}-v${version}-${stamp}`;
	const archiveName = `${rootName}.zip`;
	return {
		options,
		selection,
		releaseProfile,
		requireTrackedFiles,
		trackedPaths,
		trackedIssues,
		sourceRevision,
		workingTreeState,
		portablePathAnalysis,
		executableIssues,
		resourceLimits,
		sourceSnapshot,
		outDir: safeOutput,
		rootName,
		generatedAt,
		archiveName,
		archivePath: path.join(safeOutput, archiveName),
		manifestPath: path.join(safeOutput, `${rootName}.manifest.json`),
	};
}

function build(prepared) {
	const {
		options,
		selection,
		releaseProfile,
		requireTrackedFiles,
		trackedIssues,
		sourceRevision,
		workingTreeState,
		portablePathAnalysis,
		executableIssues,
		resourceLimits,
		sourceSnapshot,
		outDir,
		rootName,
		generatedAt,
		archiveName,
		archivePath,
		manifestPath,
	} = prepared;
	assertOutputSlotsAvailable(archivePath, manifestPath);

	const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-release-"));
	const stagedRoot = path.join(tempParent, rootName);
	const archiveCandidatePath = hiddenCandidatePath(archivePath);
	const manifestCandidatePath = hiddenCandidatePath(manifestPath);
	try {
		fs.mkdirSync(stagedRoot, { recursive: true });
		const staged = stageSelectedFiles(selection, stagedRoot, resourceLimits);
		const stagedSnapshot = walkStagedFiles(stagedRoot);
		const stagedSourceSnapshot = computeReleaseSourceSnapshot(
			{
				manifest: selection.manifest,
				relativeFiles: stagedSnapshot.files,
				files: stagedSnapshot.files.map((relativePath) =>
					path.join(stagedRoot, ...relativePath.split("/")),
				),
			},
			{ maxFileBytes: resourceLimits.maxFileBytes },
		);
		const stagedMissing = selection.relativeFiles.filter(
			(relativePath) => !stagedSnapshot.files.includes(relativePath),
		);
		const stagedExtra = stagedSnapshot.files.filter(
			(relativePath) => !selection.relativeFiles.includes(relativePath),
		);
		const copyIssues = [
			...staged.copyIssues,
			...stagedMissing.map((relativePath) => ({
				path: relativePath,
				reason: "selected source file was not present in the staged snapshot",
			})),
			...stagedExtra.map((relativePath) => ({
				path: relativePath,
				reason: "staged snapshot contains a file outside the selected source set",
			})),
		];
		const resourceLimitIssues =
			staged.copiedBytes > resourceLimits.maxTotalBytes
				? [
						{
							reason: `release source inputs exceed maximum total size of ${resourceLimits.maxTotalBytes} bytes`,
							copiedBytes: staged.copiedBytes,
						},
					]
				: [];

		const secondSelection = resolveReleaseSourceSelection(repoRoot, {
			manifest: selection.manifest,
		});
		const secondSourceSnapshot = computeReleaseSourceSnapshot(secondSelection, {
			maxFileBytes: resourceLimits.maxFileBytes,
		});
		const changedFields = selectionChanged(selection, secondSelection);
		if (sourceSnapshot.sha256 !== stagedSourceSnapshot.sha256) {
			changedFields.push("stagedSourceSnapshot");
		}
		if (sourceSnapshot.sha256 !== secondSourceSnapshot.sha256) {
			changedFields.push("sourceSnapshot");
		}
		let trackedStateChanged = false;
		if (selection.inventory.mode === "git-index") {
			const secondTrackedPaths = trackedPathSet(repoRoot);
			trackedStateChanged =
				secondTrackedPaths.size !== prepared.trackedPaths.size ||
				[...prepared.trackedPaths].some(
					(relativePath) => !secondTrackedPaths.has(relativePath),
				);
			if (trackedStateChanged) changedFields.push("trackedPaths");
		}
		const secondRevision =
			selection.inventory.mode === "git-index"
				? currentGitRevision(repoRoot)
				: null;
		if (secondRevision !== sourceRevision) changedFields.push("sourceRevision");
		const secondWorkingTreeState =
			selection.inventory.mode === "git-index"
				? gitWorkingTreeState(repoRoot, selection.manifest.outputDirectories ?? [])
				: { readable: true, clean: true, changes: [] };
		if (JSON.stringify(secondWorkingTreeState) !== JSON.stringify(workingTreeState)) {
			changedFields.push("workingTreeState");
		}
		const selectionStability = {
			status: changedFields.length === 0 ? "pass" : "failed",
			changedFields: [...new Set(changedFields)].sort(compareStrings),
		};
		const snapshotStatus =
			sourceSnapshot.sha256 === stagedSourceSnapshot.sha256 &&
			sourceSnapshot.sha256 === secondSourceSnapshot.sha256
				? "pass"
				: "failed";

		const verificationReport = makeVerificationReport({
			selection,
			requireTrackedFiles,
			sourceRevision,
			workingTreeState,
			trackedIssues,
			executableIssues,
			portablePathAnalysis,
			resourceLimits,
			copiedFileCount: stagedSnapshot.files.length,
			copiedBytes: staged.copiedBytes,
			copyIssues,
			resourceLimitIssues,
			selectionStability,
			sourceSnapshotSha256: sourceSnapshot.sha256,
			stagedSnapshotSha256: stagedSourceSnapshot.sha256,
			secondSourceSnapshotSha256: secondSourceSnapshot.sha256,
			snapshotStatus,
		});
		assertSourceProof(verificationReport);

		let archiveSha256 = null;
		let archiveBytes = 0;
		let zipVerification = {
			status: "dry-run",
			entryCount: 0,
			outsideRoot: [],
			missing: [],
			extra: [],
			duplicateEntries: [],
			modeMismatches: [],
			contentMismatches: [],
		};
		if (!options.dryRun) {
			const canonicalModes = new Map(
				sourceSnapshot.entries.map((entry) => [entry.path, entry.mode]),
			);
			const canonicalHashes = new Map(
				sourceSnapshot.entries.map((entry) => [entry.path, entry.sha256]),
			);
			createZipFromDirectory(stagedRoot, archiveCandidatePath, {
				rootName,
				date: new Date(0),
				maxFileBytes: resourceLimits.maxFileBytes,
				maxTotalUncompressedBytes: resourceLimits.maxTotalBytes,
				modeOverrides: canonicalModes,
			});
			zipVerification = validateZipContents(
				archiveCandidatePath,
				rootName,
				stagedSnapshot.files,
				canonicalModes,
				canonicalHashes,
			);
			if (zipVerification.status !== "pass") {
				throw new Error(
					`ZIP verification failed: ${JSON.stringify(zipVerification, null, 2)}`,
				);
			}
			const zipEntries = listZipEntryMetadata(archiveCandidatePath).map(
				(entry) => entry.name,
			);
			assertSourceArchivePolicy(zipEntries);
			archiveSha256 = sha256File(archiveCandidatePath);
			archiveBytes = fs.statSync(archiveCandidatePath).size;
		}

		writeFileAtomicSync(
			manifestCandidatePath,
			`${JSON.stringify(
				{
					schema: ARTIFACT_MANIFEST_SCHEMA,
					generatedAt,
					rootName,
					archiveName,
					archive: {
						name: archiveName,
						sha256: archiveSha256,
						bytes: archiveBytes,
						status: options.dryRun ? "dry-run" : "verified",
					},
					releaseProfile: {
						name: releaseProfile.name,
						archiveLabel: releaseProfile.archiveLabel,
						profiled: releaseProfile.profiled,
						profiles: releaseProfile.profileNames,
						profileFiles: releaseProfile.profileFiles,
						manifestFiles: releaseProfile.manifestFiles,
					},
					sourceRoot: ".",
					sourceRootName: deriveProjectName(),
					sourceRevision,
						sourceSnapshot,
					selection: selection.manifest.selection,
					includePaths: selection.manifest.includePaths,
					optionalIncludePaths: selection.manifest.optionalIncludePaths,
					requiredPaths: selection.manifest.requiredPaths,
					runtimeDirectories: selection.manifest.runtimeDirectories,
					executablePaths: selection.manifest.executablePaths,
					outputDirectories: selection.manifest.outputDirectories,
					files: stagedSnapshot.files,
					verificationReport,
					zipVerification,
				},
				null,
				2,
			)}\n`,
			{ mode: 0o644 },
		);
		if (!options.dryRun) {
			publishFileNoReplaceSync(archiveCandidatePath, archivePath);
		}
		publishFileNoReplaceSync(manifestCandidatePath, manifestPath);

		return {
			schema: BUILD_SCHEMA,
			status: "pass",
			dryRun: options.dryRun,
			rootName,
			releaseProfile: {
				name: releaseProfile.name,
				archiveLabel: releaseProfile.archiveLabel,
				profiled: releaseProfile.profiled,
				profiles: releaseProfile.profileNames,
				manifestFiles: releaseProfile.manifestFiles,
			},
			archive: {
				name: archiveName,
				path: archivePath,
				sha256: archiveSha256,
				bytes: archiveBytes,
			},
			manifestPath,
			sourceSnapshotSha256: sourceSnapshot.sha256,
			releaseProofStatus: options.dryRun ? "dry-run" : "pass",
			verificationReport,
			zipVerification,
		};
	} catch (error) {
		throw error;
	} finally {
		fs.rmSync(archiveCandidatePath, { force: true });
		fs.rmSync(manifestCandidatePath, { force: true });
		fs.rmSync(tempParent, { recursive: true, force: true });
	}
}

const rawArgs = process.argv.slice(2);
const wantsJson = rawArgs.includes("--json");
try {
	const options = parseCliArgs(rawArgs);
	const prepared = prepareBuild(options);
	const result = withFileLockSync(
		path.join(prepared.outDir, ".mcpace-release.lock"),
		() => build(prepared),
	);
	if (options.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`Built ${result.archive.path}\n`);
		process.stdout.write(`Manifest ${result.manifestPath}\n`);
	}
} catch (error) {
	if (wantsJson) {
		process.stdout.write(
			`${JSON.stringify(
				{
					schema: BUILD_SCHEMA,
					status: "failed",
					error: error?.message ?? String(error),
				},
				null,
				2,
			)}\n`,
		);
	} else {
		process.stderr.write(`${error?.stack ?? error}\n`);
	}
	process.exitCode = 1;
}
