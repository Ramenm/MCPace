import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	lstatStableDirectorySync,
	readRegularFileStableSync,
} from "./atomic-fs.mjs";
import {
	canonicalizePathRoots,
	normalizeManifestPath,
	parseReleaseManifest,
	pathIsCoveredByRoots,
} from "./release-manifest.mjs";
import { inspectWorkingTreeFiles } from "./repo-files.mjs";
import { sourceArchivePolicyIssue } from "./source-archive-policy.mjs";
import { inspectPhysicalPathBoundary } from "./path-boundary.mjs";

const STRUCTURAL_DIRECTORY_NAMES = new Set([".git", "node_modules", "target"]);
const STRUCTURAL_FILE_NAMES = new Set([".DS_Store", "Thumbs.db"]);
export const RELEASE_SOURCE_SNAPSHOT_SCHEMA = "mcpace.releaseSourceSnapshot.v1";
export const RELEASE_REGULAR_FILE_MODE = 0o644;
export const RELEASE_EXECUTABLE_FILE_MODE = 0o755;

function compareStrings(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelative(root, absolutePath) {
	return path.relative(root, absolutePath).split(path.sep).join("/");
}

function pathContains(rootPath, candidatePath) {
	return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}/`);
}

function pathExistsInSet(relativePath, files) {
	return files.some((file) => pathContains(relativePath, file));
}

function runtimePath(relativePath, runtimeDirectories) {
	return runtimeDirectories.some((runtimeDirectory) =>
		pathIsCoveredByRoots(relativePath, [runtimeDirectory]),
	);
}

function outputPath(relativePath, outputDirectories) {
	return outputDirectories.some((outputDirectory) =>
		pathIsCoveredByRoots(relativePath, [outputDirectory]),
	);
}

function structuralPath(relativePath, isDirectory) {
	const basename = path.posix.basename(relativePath);
	return isDirectory
		? STRUCTURAL_DIRECTORY_NAMES.has(basename)
		: STRUCTURAL_FILE_NAMES.has(basename);
}

function freezeArray(values) {
	return Object.freeze([...values]);
}

function freezeInventory(inventory) {
	return Object.freeze({
		...inventory,
		files: freezeArray(inventory.files ?? []),
	});
}

function sortedUnique(values) {
	return [...new Set(values)].sort(compareStrings);
}

function sortedIssues(values) {
	return [...values].sort(
		(left, right) =>
			compareStrings(left.path, right.path) ||
			compareStrings(left.reason, right.reason),
	);
}

export function canonicalReleaseFileMode(manifest, relativePath) {
	const normalized = normalizeManifestPath(relativePath);
	return new Set(manifest?.executablePaths ?? []).has(normalized)
		? RELEASE_EXECUTABLE_FILE_MODE
		: RELEASE_REGULAR_FILE_MODE;
}

function snapshotEntryDigest(entry) {
	return `${JSON.stringify({
		path: entry.path,
		mode: entry.mode,
		size: entry.size,
		sha256: entry.sha256,
	})}\n`;
}

export function computeReleaseSourceSnapshot(
	selection,
	{ maxFileBytes } = {},
) {
	if (!selection || typeof selection !== "object") {
		throw new TypeError("release source snapshot requires a source selection");
	}
	if (!selection.manifest || typeof selection.manifest !== "object") {
		throw new TypeError("release source snapshot requires a parsed manifest");
	}
	if (
		!Array.isArray(selection.relativeFiles) ||
		!Array.isArray(selection.files) ||
		selection.relativeFiles.length !== selection.files.length
	) {
		throw new Error(
			"release source snapshot requires aligned relativeFiles and files arrays",
		);
	}

	const pairs = selection.relativeFiles.map((relativePath, index) => ({
		path: normalizeManifestPath(relativePath),
		absolutePath: path.resolve(selection.files[index]),
	}));
	pairs.sort((left, right) => compareStrings(left.path, right.path));
	for (let index = 1; index < pairs.length; index += 1) {
		if (pairs[index - 1].path === pairs[index].path) {
			throw new Error(`release source snapshot contains duplicate path: ${pairs[index].path}`);
		}
	}

	const entries = pairs.map(({ path: relativePath, absolutePath }) => {
		const { data } = readRegularFileStableSync(absolutePath, {
			maxBytes: maxFileBytes,
		});
		return Object.freeze({
			path: relativePath,
			mode: canonicalReleaseFileMode(selection.manifest, relativePath),
			size: data.length,
			sha256: crypto.createHash("sha256").update(data).digest("hex"),
		});
	});
	const hash = crypto.createHash("sha256");
	hash.update(`${RELEASE_SOURCE_SNAPSHOT_SCHEMA}\n`, "utf8");
	for (const entry of entries) hash.update(snapshotEntryDigest(entry), "utf8");

	return Object.freeze({
		schema: RELEASE_SOURCE_SNAPSHOT_SCHEMA,
		sha256: hash.digest("hex"),
		entryCount: entries.length,
		entries: Object.freeze(entries),
	});
}

function statEntry(absolutePath) {
	try {
		return { stat: fs.lstatSync(absolutePath), error: null };
	} catch (error) {
		return { stat: null, error };
	}
}

function missingError(error) {
	return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function scanPhysicalSelection(root, manifest, allowedPaths) {
	const files = new Map();
	const presentIncludePaths = new Set();
	const presentOptionalIncludePaths = new Set();
	const skippedPaths = [];
	const excludedRuntimePaths = [];
	const excludedPolicyPaths = [];
	const excludedOutputPaths = [];
	const rejectedSourcePaths = [];

	function reject(relativePath, reason) {
		rejectedSourcePaths.push({ path: relativePath, reason });
	}

	function skipReason(relativePath, isDirectory) {
		if (runtimePath(relativePath, manifest.runtimeDirectories ?? [])) {
			excludedRuntimePaths.push(relativePath);
			return true;
		}
		if (outputPath(relativePath, manifest.outputDirectories ?? [])) {
			excludedOutputPaths.push(relativePath);
			return true;
		}
		if (structuralPath(relativePath, isDirectory)) return true;
		if (sourceArchivePolicyIssue(relativePath, { allowSingleRoot: false })) {
			excludedPolicyPaths.push(relativePath);
			return true;
		}
		return false;
	}

	function visit(absolutePath, relativePath) {
		const { stat, error } = statEntry(absolutePath);
		if (error) {
			if (!missingError(error)) reject(relativePath, error?.message ?? String(error));
			return;
		}
		if (stat.isSymbolicLink()) {
			reject(relativePath, "source entry is a symbolic link");
			return;
		}
		if (stat.isDirectory()) {
			if (skipReason(relativePath, true)) {
				skippedPaths.push(relativePath);
				return;
			}
			let entries;
			try {
				({ entries } = lstatStableDirectorySync(absolutePath));
			} catch (directoryError) {
				reject(relativePath, directoryError?.message ?? String(directoryError));
				return;
			}
			for (const entry of entries) {
				visit(
					path.join(absolutePath, entry.name),
					path.posix.join(relativePath, entry.name),
				);
			}
			return;
		}
		if (!stat.isFile()) {
			reject(relativePath, "source entry is not a regular file");
			return;
		}
		if (skipReason(relativePath, false)) {
			skippedPaths.push(relativePath);
			return;
		}
		if (!allowedPaths.has(relativePath)) {
			reject(
				relativePath,
				"source entry is ignored by Git and cannot enter a release archive",
			);
			return;
		}
		files.set(relativePath, absolutePath);
	}

	function visitManifestRoot(relativePath, presenceSet) {
		const absolutePath = path.join(root, ...relativePath.split("/"));
		const { stat, error } = statEntry(absolutePath);
		if (error) {
			if (!missingError(error)) reject(relativePath, error?.message ?? String(error));
			return;
		}
		presenceSet.add(relativePath);
		if (stat.isSymbolicLink()) {
			reject(relativePath, "source entry is a symbolic link");
			return;
		}
		visit(absolutePath, relativePath);
	}

	if (manifest.selection === "source-tree") {
		let entries;
		try {
			({ entries } = lstatStableDirectorySync(root));
		} catch (error) {
			reject(".", error?.message ?? String(error));
			return {
				files,
				presentIncludePaths,
				presentOptionalIncludePaths,
				skippedPaths,
				excludedRuntimePaths,
				excludedPolicyPaths,
				excludedOutputPaths,
				rejectedSourcePaths,
			};
		}
		for (const entry of entries) {
			visit(path.join(root, entry.name), entry.name);
		}
	} else {
		for (const relativePath of manifest.includePaths ?? []) {
			visitManifestRoot(relativePath, presentIncludePaths);
		}
		for (const relativePath of manifest.optionalIncludePaths ?? []) {
			visitManifestRoot(relativePath, presentOptionalIncludePaths);
		}
	}

	return {
		files,
		presentIncludePaths,
		presentOptionalIncludePaths,
		skippedPaths,
		excludedRuntimePaths,
		excludedPolicyPaths,
		excludedOutputPaths,
		rejectedSourcePaths,
	};
}

export function readReleaseSourceManifest(
	repoRoot,
	{ manifestFile = "release-manifest.json" } = {},
) {
	const root = path.resolve(repoRoot);
	const boundary = inspectPhysicalPathBoundary(root, manifestFile, {
		label: "release manifest path",
		requireWithinRoot: true,
		requireExisting: true,
		expectedType: "file",
	});
	const manifestPath = boundary.lexicalPath;
	const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	return {
		manifestPath,
		raw,
		parsed: parseReleaseManifest(raw),
	};
}

export function assertValidReleaseSourceManifest(manifest) {
	if (!manifest || typeof manifest !== "object") {
		throw new Error("release manifest is required");
	}
	if ((manifest.rejectedManifestPaths ?? []).length > 0) {
		throw new Error(
			`release manifest is invalid: ${JSON.stringify(manifest.rejectedManifestPaths)}`,
		);
	}
	return manifest;
}

export function resolveReleaseSourceSelection(
	repoRoot,
	{ manifest, inventory, inventoryOptions } = {},
) {
	const root = path.resolve(repoRoot);
	const parsedManifest = assertValidReleaseSourceManifest(
		manifest ?? readReleaseSourceManifest(root).parsed,
	);
	const resolvedInventory =
		inventory ?? inspectWorkingTreeFiles(root, inventoryOptions);
	const allowedPaths = new Set(
		(resolvedInventory.files ?? [])
			.map((absolutePath) => normalizeRelative(root, path.resolve(absolutePath)))
			.filter(
				(relativePath) =>
					relativePath.length > 0 &&
					!relativePath.startsWith("../") &&
					!path.posix.isAbsolute(relativePath),
			),
	);

	const physical = scanPhysicalSelection(root, parsedManifest, allowedPaths);
	const relativeFiles = [...physical.files.keys()].sort(compareStrings);
	const files = relativeFiles.map((relativePath) => physical.files.get(relativePath));
	const missingIncludePaths =
		parsedManifest.selection === "source-tree"
			? []
			: (parsedManifest.includePaths ?? []).filter(
					(relativePath) => !physical.presentIncludePaths.has(relativePath),
				);
	const missingOptionalIncludePaths =
		parsedManifest.selection === "source-tree"
			? []
			: (parsedManifest.optionalIncludePaths ?? []).filter(
					(relativePath) => !physical.presentOptionalIncludePaths.has(relativePath),
				);
	const missingRequiredPaths = (parsedManifest.requiredPaths ?? []).filter(
		(relativePath) => !pathExistsInSet(relativePath, relativeFiles),
	);

	return Object.freeze({
		root,
		manifest: Object.freeze({ ...parsedManifest }),
		inventory: freezeInventory(resolvedInventory),
		files: freezeArray(files),
		relativeFiles: freezeArray(relativeFiles),
		skippedPaths: freezeArray(sortedUnique(physical.skippedPaths)),
		excludedRuntimePaths: freezeArray(
			sortedUnique(physical.excludedRuntimePaths),
		),
		excludedPolicyPaths: freezeArray(
			sortedUnique(physical.excludedPolicyPaths),
		),
		excludedOutputPaths: freezeArray(
			sortedUnique(physical.excludedOutputPaths),
		),
		rejectedSourcePaths: freezeArray(
			sortedIssues(physical.rejectedSourcePaths),
		),
		missingIncludePaths: freezeArray(missingIncludePaths.sort(compareStrings)),
		missingOptionalIncludePaths: freezeArray(
			missingOptionalIncludePaths.sort(compareStrings),
		),
		missingRequiredPaths: freezeArray(missingRequiredPaths.sort(compareStrings)),
	});
}

export function releaseSelectionIncludesPath(selection, relativePath) {
	let normalized;
	try {
		normalized = normalizeManifestPath(relativePath);
	} catch {
		return false;
	}
	if (
		runtimePath(normalized, selection.manifest.runtimeDirectories ?? []) ||
		outputPath(normalized, selection.manifest.outputDirectories ?? [])
	) {
		return false;
	}
	if (sourceArchivePolicyIssue(normalized, { allowSingleRoot: false })) {
		return false;
	}
	return selection.relativeFiles.some((selectedPath) =>
		pathContains(normalized, selectedPath),
	);
}

export function releaseSourceIncludesPath(repoRoot, relativePath, options = {}) {
	return releaseSelectionIncludesPath(
		resolveReleaseSourceSelection(repoRoot, options),
		relativePath,
	);
}

function pathIsInside(parent, child) {
	const relative = path.relative(parent, child);
	return (
		relative.length > 0 &&
		!relative.startsWith(`..${path.sep}`) &&
		relative !== ".." &&
		!path.isAbsolute(relative)
	);
}

export function assertSafeReleaseOutput(selection, outDir) {
	if (!selection || typeof selection !== "object") {
		throw new Error("release output validation requires a source selection");
	}
	if (typeof outDir !== "string" || outDir.length === 0) {
		throw new Error("release output path must not be empty");
	}
	const root = path.resolve(selection.root);
	const boundary = inspectPhysicalPathBoundary(root, outDir, {
		label: "release output path",
		expectedType: "directory",
	});
	const effectiveRoot = boundary.effectiveRoot;
	const output = boundary.effectivePath;
	if (output === effectiveRoot || pathIsInside(output, effectiveRoot)) {
		throw new Error("release output must not equal or contain the source root");
	}
	if (pathIsInside(effectiveRoot, output)) {
		const relative = normalizeRelative(effectiveRoot, output);
		if (
			!pathIsCoveredByRoots(
				relative,
				selection.manifest.outputDirectories ?? [],
			)
		) {
			throw new Error(
				`release output inside the source root must be covered by outputDirectories: ${relative}`,
			);
		}
	}
	return boundary.lexicalPath;
}
