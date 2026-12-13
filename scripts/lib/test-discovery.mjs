import fs from "node:fs";
import path from "node:path";

export const NODE_TEST_ROOTS = Object.freeze([
	"packages/npm/cli/test",
	"tests/node",
]);

function compareStrings(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelativeRoot(value) {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("test root must be a non-empty repository-relative path");
	}
	if (value.includes("\\") || value.includes("\0") || path.posix.isAbsolute(value)) {
		throw new Error(`test root must be a repository-relative POSIX path: ${value}`);
	}
	const normalized = path.posix.normalize(value);
	if (
		normalized !== value ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../")
	) {
		throw new Error(`test root must stay inside the repository: ${value}`);
	}
	return normalized;
}

function repositoryRelative(root, absolute) {
	const relative = path.relative(root, absolute);
	if (
		relative === "" ||
		path.isAbsolute(relative) ||
		relative === ".." ||
		relative.startsWith(`..${path.sep}`)
	) {
		throw new Error(`test discovery path is outside the repository: ${absolute}`);
	}
	return relative.split(path.sep).join("/");
}

function lstatOrThrow(absolute, label) {
	try {
		return fs.lstatSync(absolute);
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
			throw new Error(`${label} does not exist: ${absolute}`);
		}
		throw error;
	}
}

export function discoverTestFiles(root, relativeRoots = NODE_TEST_ROOTS) {
	const absoluteRoot = path.resolve(root);
	const rootStat = lstatOrThrow(absoluteRoot, "repository root");
	if (rootStat.isSymbolicLink()) {
		throw new Error(`repository root is a symbolic link: ${absoluteRoot}`);
	}
	if (!rootStat.isDirectory()) {
		throw new Error(`repository root is not a directory: ${absoluteRoot}`);
	}
	if (!Array.isArray(relativeRoots) || relativeRoots.length === 0) {
		throw new Error("at least one configured test root is required");
	}

	const normalizedRoots = relativeRoots.map(normalizeRelativeRoot);
	if (new Set(normalizedRoots).size !== normalizedRoots.length) {
		throw new Error("configured test roots must be unique");
	}

	const discovered = [];
	const seen = new Set();

	function visitDirectory(absoluteDirectory) {
		const entries = fs
			.readdirSync(absoluteDirectory, { withFileTypes: true })
			.sort((left, right) => compareStrings(left.name, right.name));
		for (const entry of entries) {
			const absolute = path.join(absoluteDirectory, entry.name);
			const relative = repositoryRelative(absoluteRoot, absolute);
			const stat = fs.lstatSync(absolute);
			if (stat.isSymbolicLink()) {
				throw new Error(`test discovery refuses symbolic link: ${relative}`);
			}
			if (stat.isDirectory()) {
				visitDirectory(absolute);
				continue;
			}
			if (!stat.isFile()) {
				throw new Error(`test discovery refuses special filesystem entry: ${relative}`);
			}
			if (!entry.name.endsWith(".test.mjs")) continue;
			if (seen.has(relative)) {
				throw new Error(`duplicate discovered test file: ${relative}`);
			}
			seen.add(relative);
			discovered.push(relative);
		}
	}

	for (const relativeRoot of normalizedRoots.sort(compareStrings)) {
		const absolute = path.join(absoluteRoot, ...relativeRoot.split("/"));
		const stat = lstatOrThrow(absolute, `configured test root ${relativeRoot}`);
		if (stat.isSymbolicLink()) {
			throw new Error(`configured test root is a symbolic link: ${relativeRoot}`);
		}
		if (!stat.isDirectory()) {
			throw new Error(`configured test root is not a directory: ${relativeRoot}`);
		}
		visitDirectory(absolute);
	}

	return Object.freeze(discovered.sort(compareStrings));
}
