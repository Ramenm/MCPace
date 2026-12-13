import fs from "node:fs";
import path from "node:path";
import { inspectPhysicalPathBoundary } from "./path-boundary.mjs";
import {
	normalizeManifestPath,
	parseReleaseManifest,
	RELEASE_SOURCE_MANIFEST_SCHEMA,
} from "./release-manifest.mjs";
import { readReleaseSourceManifest } from "./release-source.mjs";

export const RELEASE_PROFILE_SCHEMA = "mcpace.releaseProfile.v1";
export const DEFAULT_RELEASE_PROFILE = "core";

const PROFILE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const ALLOWED_FIELDS = new Set([
	"schema",
	"name",
	"description",
	"extends",
	"manifests",
	"archiveLabel",
]);

function compareStrings(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueSorted(values) {
	return [...new Set(values)].sort(compareStrings);
}

function freezeArray(values) {
	return Object.freeze([...values]);
}

function freezeManifest(manifest) {
	const frozen = { ...manifest };
	for (const key of [
		"includePaths",
		"optionalIncludePaths",
		"requiredPaths",
		"runtimeDirectories",
		"executablePaths",
		"outputDirectories",
		"redundantIncludePaths",
		"redundantOptionalIncludePaths",
		"redundantOutputDirectories",
		"rejectedManifestPaths",
	]) {
		if (Array.isArray(frozen[key])) {
			frozen[key] = freezeArray(
				frozen[key].map((value) =>
					value && typeof value === "object" ? Object.freeze({ ...value }) : value,
				),
			);
		}
	}
	return Object.freeze(frozen);
}

function assertProfileName(value, label = "release profile name") {
	if (typeof value !== "string" || !PROFILE_NAME_PATTERN.test(value)) {
		throw new Error(`${label} must match ${PROFILE_NAME_PATTERN}`);
	}
	return value;
}

function normalizeStringList(raw, label, normalizer) {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw new Error(`${label} must be an array`);
	return uniqueSorted(raw.map((value) => normalizer(value)));
}

function normalizeDescription(value) {
	if (value === undefined) return "";
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error("release profile description must be a non-empty string");
	}
	return value.trim();
}

export function parseReleaseProfile(raw, { expectedName } = {}) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("release profile root must be an object");
	}
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_FIELDS.has(key)) {
			throw new Error(`unknown release profile field: ${key}`);
		}
	}
	if (raw.schema !== RELEASE_PROFILE_SCHEMA) {
		throw new Error(
			`release profile schema must use supported schema ${RELEASE_PROFILE_SCHEMA}`,
		);
	}
	const name = assertProfileName(raw.name);
	if (expectedName !== undefined && name !== expectedName) {
		throw new Error(
			`release profile file name ${expectedName} does not match declared name ${name}`,
		);
	}
	const extendsProfiles = normalizeStringList(
		raw.extends,
		"release profile extends",
		(value) => assertProfileName(value, "extended release profile name"),
	);
	if (extendsProfiles.includes(name)) {
		throw new Error(`release profile ${name} must not extend itself`);
	}
	const manifests = normalizeStringList(
		raw.manifests,
		"release profile manifests",
		(value) => {
			const normalized = normalizeManifestPath(value);
			if (!normalized.endsWith(".json")) {
				throw new Error("release profile manifest path must end with .json");
			}
			return normalized;
		},
	);
	if (manifests.length === 0) {
		throw new Error("release profile must declare at least one manifest");
	}
	const archiveLabel = assertProfileName(
		raw.archiveLabel ?? name,
		"release profile archiveLabel",
	);
	return Object.freeze({
		schema: RELEASE_PROFILE_SCHEMA,
		name,
		description: normalizeDescription(raw.description),
		extends: freezeArray(extendsProfiles),
		manifests: freezeArray(manifests),
		archiveLabel,
	});
}

function readProfile(root, profileDirectory, name) {
	const relativePath = normalizeManifestPath(`${profileDirectory}/${name}.json`);
	const boundary = inspectPhysicalPathBoundary(root, relativePath, {
		label: `release profile ${name}`,
		requireWithinRoot: true,
		requireExisting: false,
		expectedType: "file",
	});
	if (!boundary.exists) throw new Error(`unknown release profile: ${name}`);
	let raw;
	try {
		raw = JSON.parse(fs.readFileSync(boundary.lexicalPath, "utf8"));
	} catch (error) {
		throw new Error(
			`failed to read release profile ${name}: ${error?.message ?? String(error)}`,
		);
	}
	return {
		relativePath,
		absolutePath: boundary.lexicalPath,
		parsed: parseReleaseProfile(raw, { expectedName: name }),
	};
}

function mergeManifests(manifestReads) {
	if (manifestReads.length === 0) {
		throw new Error("resolved release profile contains no manifests");
	}
	const selections = uniqueSorted(
		manifestReads.map(({ parsed }) => parsed.selection),
	);
	if (selections.length !== 1) {
		throw new Error(
			`release profile manifests use incompatible selections: ${selections.join(", ")}`,
		);
	}
	for (const { relativePath, parsed } of manifestReads) {
		if (parsed.schema !== RELEASE_SOURCE_MANIFEST_SCHEMA) {
			throw new Error(
				`release profile manifest ${relativePath} uses unsupported schema ${parsed.schema}`,
			);
		}
		if ((parsed.rejectedManifestPaths ?? []).length > 0) {
			throw new Error(
				`release profile manifest ${relativePath} contains rejectedManifestPaths: ${JSON.stringify(parsed.rejectedManifestPaths)}`,
			);
		}
	}
	const mergedRaw = {
		schema: RELEASE_SOURCE_MANIFEST_SCHEMA,
		selection: selections[0],
	};
	for (const key of [
		"includePaths",
		"optionalIncludePaths",
		"requiredPaths",
		"runtimeDirectories",
		"executablePaths",
		"outputDirectories",
	]) {
		mergedRaw[key] = uniqueSorted(
			manifestReads.flatMap(({ parsed }) => parsed[key] ?? []),
		);
	}
	const merged = parseReleaseManifest(mergedRaw);
	if ((merged.rejectedManifestPaths ?? []).length > 0) {
		throw new Error(
			`resolved release profile contains rejectedManifestPaths: ${JSON.stringify(merged.rejectedManifestPaths)}`,
		);
	}
	return freezeManifest(merged);
}

export function resolveReleaseProfile(
	repoRoot,
	profileName = DEFAULT_RELEASE_PROFILE,
	{ profileDirectory = "release-profiles" } = {},
) {
	const root = path.resolve(repoRoot);
	const requestedName = assertProfileName(profileName);
	const normalizedProfileDirectory = normalizeManifestPath(profileDirectory);
	const cache = new Map();
	const orderedProfiles = [];
	const visited = new Set();
	const stack = [];

	function load(name) {
		if (!cache.has(name)) {
			cache.set(name, readProfile(root, normalizedProfileDirectory, name));
		}
		return cache.get(name);
	}

	function visit(name) {
		const cycleIndex = stack.indexOf(name);
		if (cycleIndex >= 0) {
			const cycle = [...stack.slice(cycleIndex), name];
			throw new Error(`release profile inheritance cycle: ${cycle.join(" -> ")}`);
		}
		if (visited.has(name)) return;
		const profileRead = load(name);
		stack.push(name);
		for (const parent of profileRead.parsed.extends) visit(parent);
		stack.pop();
		visited.add(name);
		orderedProfiles.push(profileRead);
	}

	visit(requestedName);
	const manifestFiles = [];
	const seenManifestFiles = new Set();
	for (const { parsed } of orderedProfiles) {
		for (const manifestFile of parsed.manifests) {
			if (seenManifestFiles.has(manifestFile)) continue;
			seenManifestFiles.add(manifestFile);
			manifestFiles.push(manifestFile);
		}
	}
	const manifestReads = manifestFiles.map((manifestFile) => {
		const read = readReleaseSourceManifest(root, { manifestFile });
		return { relativePath: manifestFile, ...read };
	});
	const requested = load(requestedName).parsed;
	return Object.freeze({
		schema: RELEASE_PROFILE_SCHEMA,
		name: requested.name,
		archiveLabel: requested.archiveLabel,
		description: requested.description,
		profileNames: freezeArray(orderedProfiles.map(({ parsed }) => parsed.name)),
		profileFiles: freezeArray(
			orderedProfiles.map(({ relativePath }) => relativePath),
		),
		manifestFiles: freezeArray(manifestFiles),
		manifest: mergeManifests(manifestReads),
	});
}
