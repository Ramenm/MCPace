import path from "node:path";

export const RELEASE_SOURCE_MANIFEST_SCHEMA =
	"mcpace.releaseSourceManifest.v3";

const VALID_SELECTIONS = new Set(["source-tree", "manifest-paths"]);

function windowsAbsolutePath(value) {
	return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

export function normalizeManifestPath(value) {
	if (typeof value !== "string") {
		throw new Error("manifest path must be a string");
	}
	if (value.length === 0) {
		throw new Error("manifest path must not be empty");
	}
	if (value.includes("\0")) {
		throw new Error("manifest path must not contain NUL characters");
	}
	if (path.isAbsolute(value) || windowsAbsolutePath(value)) {
		throw new Error("manifest path must be repository-relative");
	}

	const parts = value.split(/[\\/]/);
	if (parts.some((part) => part.length === 0)) {
		throw new Error("manifest path must not contain empty path segments");
	}
	if (parts.some((part) => part === "." || part === "..")) {
		throw new Error("manifest path must not contain . or .. path segments");
	}
	if (parts.some((part) => /^[A-Za-z]:$/.test(part))) {
		throw new Error("manifest path must not contain Windows drive segments");
	}
	return parts.join("/");
}

export function pathIsCoveredByRoots(relativePath, roots) {
	const normalized = normalizeManifestPath(relativePath);
	return roots.some((root) => {
		const normalizedRoot = normalizeManifestPath(root);
		return (
			normalized === normalizedRoot ||
			normalized.startsWith(`${normalizedRoot}/`)
		);
	});
}

function pathDepth(value) {
	return value.split("/").length;
}

export function canonicalizePathRoots(paths) {
	if (!Array.isArray(paths)) {
		throw new Error("manifest path roots must be an array");
	}
	const normalized = paths.map((value) => normalizeManifestPath(value));
	const candidates = [...new Set(normalized)].sort(
		(left, right) =>
			pathDepth(left) - pathDepth(right) || left.localeCompare(right),
	);
	const roots = [];
	const redundant = [];
	for (const candidate of candidates) {
		const coveredBy = roots.find(
			(root) =>
				candidate === root || candidate.startsWith(`${root}/`),
		);
		if (coveredBy) {
			redundant.push({ path: candidate, coveredBy });
		} else {
			roots.push(candidate);
		}
	}
	return {
		roots: roots.sort((left, right) => left.localeCompare(right)),
		redundant: redundant.sort((left, right) =>
			left.path.localeCompare(right.path),
		),
	};
}

function normalizePathList(raw, label, rejectedManifestPaths) {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		rejectedManifestPaths.push({
			path: label,
			reason: `${label} must be an array when present`,
		});
		return [];
	}

	const normalized = [];
	const seen = new Set();
	for (const rawPath of raw) {
		let value;
		try {
			value = normalizeManifestPath(rawPath);
		} catch (error) {
			rejectedManifestPaths.push({
				path: String(rawPath),
				reason: error?.message ?? String(error),
			});
			continue;
		}
		if (seen.has(value)) {
			rejectedManifestPaths.push({
				path: `${label}:${value}`,
				reason: `duplicate ${label} path`,
			});
			continue;
		}
		seen.add(value);
		normalized.push(value);
	}
	return normalized.sort((left, right) => left.localeCompare(right));
}

function pathsOverlap(left, right) {
	return (
		left === right ||
		left.startsWith(`${right}/`) ||
		right.startsWith(`${left}/`)
	);
}

function overlapRoot(pathValue, roots) {
	return roots.find((root) => pathsOverlap(pathValue, root));
}

function requireCoverage(paths, label, includeRoots, rejectedManifestPaths) {
	for (const relativePath of paths) {
		if (!pathIsCoveredByRoots(relativePath, includeRoots)) {
			rejectedManifestPaths.push({
				path: `${label}:${relativePath}`,
				reason:
					label === "requiredPaths"
						? "required path is not covered by includePaths"
						: "executable path is not covered by includePaths",
			});
		}
	}
}

export function parseReleaseManifest(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("release manifest root must be an object");
	}

	const rejectedManifestPaths = [];
	const schema = raw.schema;
	if (schema !== RELEASE_SOURCE_MANIFEST_SCHEMA) {
		rejectedManifestPaths.push({
			path: "schema",
			reason: `schema must use supported schema ${RELEASE_SOURCE_MANIFEST_SCHEMA}`,
		});
	}

	const selection = raw.selection;
	if (!VALID_SELECTIONS.has(selection)) {
		rejectedManifestPaths.push({
			path: "selection",
			reason: "selection must be source-tree or manifest-paths",
		});
	}

	const rawIncludePaths = normalizePathList(
		raw.includePaths,
		"includePaths",
		rejectedManifestPaths,
	);
	const rawOptionalIncludePaths = normalizePathList(
		raw.optionalIncludePaths,
		"optionalIncludePaths",
		rejectedManifestPaths,
	);
	const requiredPaths = normalizePathList(
		raw.requiredPaths,
		"requiredPaths",
		rejectedManifestPaths,
	);
	const runtimeDirectories = normalizePathList(
		raw.runtimeDirectories,
		"runtimeDirectories",
		rejectedManifestPaths,
	);
	const executablePaths = normalizePathList(
		raw.executablePaths,
		"executablePaths",
		rejectedManifestPaths,
	);
	const rawOutputDirectories = normalizePathList(
		raw.outputDirectories,
		"outputDirectories",
		rejectedManifestPaths,
	);

	const canonicalIncludes = canonicalizePathRoots(rawIncludePaths);
	const canonicalOptional = canonicalizePathRoots(rawOptionalIncludePaths);
	const canonicalOutputs = canonicalizePathRoots(rawOutputDirectories);

	for (const optionalPath of canonicalOptional.roots) {
		const overlap = overlapRoot(optionalPath, canonicalIncludes.roots);
		if (overlap) {
			rejectedManifestPaths.push({
				path: `optionalIncludePaths:${optionalPath}`,
				reason: `optional include path overlaps required include path ${overlap}`,
			});
		}
	}

	const selectedRoots = [
		...canonicalIncludes.roots,
		...canonicalOptional.roots,
	];
	for (const outputDirectory of canonicalOutputs.roots) {
		const overlap = overlapRoot(outputDirectory, selectedRoots);
		if (overlap) {
			rejectedManifestPaths.push({
				path: `outputDirectories:${outputDirectory}`,
				reason: `output directory overlaps selected include root ${overlap}`,
			});
		}
	}

	if (
		selection === "source-tree" &&
		(canonicalIncludes.roots.length > 0 || canonicalOptional.roots.length > 0)
	) {
		rejectedManifestPaths.push({
			path: "includePaths",
			reason:
				"source-tree selection must not declare includePaths or optionalIncludePaths",
		});
	}
	if (selection === "manifest-paths" && canonicalIncludes.roots.length === 0) {
		rejectedManifestPaths.push({
			path: "includePaths",
			reason:
				"manifest-paths selection requires at least one includePaths entry",
		});
	}
	if (selection === "manifest-paths" && canonicalIncludes.roots.length > 0) {
		requireCoverage(
			requiredPaths,
			"requiredPaths",
			canonicalIncludes.roots,
			rejectedManifestPaths,
		);
		requireCoverage(
			executablePaths,
			"executablePaths",
			canonicalIncludes.roots,
			rejectedManifestPaths,
		);
	}

	return {
		...raw,
		schema,
		selection,
		includePaths: canonicalIncludes.roots,
		optionalIncludePaths: canonicalOptional.roots,
		requiredPaths,
		runtimeDirectories,
		executablePaths,
		outputDirectories: canonicalOutputs.roots,
		redundantIncludePaths: canonicalIncludes.redundant,
		redundantOptionalIncludePaths: canonicalOptional.redundant,
		redundantOutputDirectories: canonicalOutputs.redundant,
		rejectedManifestPaths: rejectedManifestPaths.sort(
			(left, right) =>
				left.path.localeCompare(right.path) ||
				left.reason.localeCompare(right.reason),
		),
	};
}
