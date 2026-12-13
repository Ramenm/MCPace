import fs from "node:fs";
import path from "node:path";

function comparable(value) {
	const resolved = path.resolve(value);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function insideOrEqual(parent, candidate) {
	const relative = path.relative(parent, candidate);
	return (
		relative === "" ||
		(!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
	);
}

function missingPathError(error) {
	return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function assertType(stat, expectedType, label) {
	if (expectedType === undefined) return;
	if (expectedType === "file" && !stat.isFile()) {
		throw new Error(`${label} must be a regular file`);
	}
	if (expectedType === "directory" && !stat.isDirectory()) {
		throw new Error(`${label} must be a directory`);
	}
	if (expectedType !== "file" && expectedType !== "directory") {
		throw new Error(`unsupported physical path expectedType: ${expectedType}`);
	}
}

export function inspectPhysicalPathBoundary(
	root,
	requestedPath,
	{
		label = "path",
		requireWithinRoot = false,
		requireExisting = false,
		expectedType,
	} = {},
) {
	if (typeof root !== "string" || root.length === 0) {
		throw new Error(`${label} root must not be empty`);
	}
	if (typeof requestedPath !== "string" || requestedPath.length === 0) {
		throw new Error(`${label} must not be empty`);
	}
	const lexicalRoot = path.resolve(root);
	const lexicalPath = path.isAbsolute(requestedPath)
		? path.resolve(requestedPath)
		: path.resolve(lexicalRoot, requestedPath);

	let rootStat;
	try {
		rootStat = fs.lstatSync(lexicalRoot);
	} catch (error) {
		throw new Error(`${label} root is not accessible: ${lexicalRoot}: ${error?.message || error}`);
	}
	if (rootStat.isSymbolicLink()) {
		throw new Error(`${label} root must not be a symbolic link: ${lexicalRoot}`);
	}
	if (!rootStat.isDirectory()) {
		throw new Error(`${label} root must be a directory: ${lexicalRoot}`);
	}
	const effectiveRoot = fs.realpathSync.native(lexicalRoot);

	if (requireWithinRoot && !insideOrEqual(lexicalRoot, lexicalPath)) {
		throw new Error(`${label} must stay within its root: ${lexicalPath}`);
	}

	let nearestExistingPath = lexicalPath;
	const missingSegments = [];
	let nearestStat;
	for (;;) {
		try {
			nearestStat = fs.lstatSync(nearestExistingPath);
			break;
		} catch (error) {
			if (!missingPathError(error)) throw error;
			const parent = path.dirname(nearestExistingPath);
			if (parent === nearestExistingPath) {
				throw new Error(`${label} has no accessible existing ancestor: ${lexicalPath}`);
			}
			missingSegments.unshift(path.basename(nearestExistingPath));
			nearestExistingPath = parent;
		}
	}

	if (nearestStat.isSymbolicLink()) {
		throw new Error(`${label} contains a symbolic link component: ${nearestExistingPath}`);
	}
	if (missingSegments.length > 0 && !nearestStat.isDirectory()) {
		throw new Error(`${label} existing ancestor is not a directory: ${nearestExistingPath}`);
	}

	const effectiveAncestor = fs.realpathSync.native(nearestExistingPath);
	let aliasDetected;
	if (insideOrEqual(lexicalRoot, nearestExistingPath)) {
		const lexicalRelative = path.relative(lexicalRoot, nearestExistingPath);
		const effectiveRelative = path.relative(effectiveRoot, effectiveAncestor);
		aliasDetected = comparable(lexicalRelative || ".") !== comparable(effectiveRelative || ".");
	} else {
		aliasDetected = comparable(nearestExistingPath) !== comparable(effectiveAncestor);
	}
	if (aliasDetected) {
		throw new Error(
			`${label} contains a symbolic link or filesystem alias: ${nearestExistingPath} resolves to ${effectiveAncestor}`,
		);
	}

	const effectivePath = path.join(effectiveAncestor, ...missingSegments);
	if (requireWithinRoot && !insideOrEqual(effectiveRoot, effectivePath)) {
		throw new Error(`${label} resolves outside its root: ${effectivePath}`);
	}
	const exists = missingSegments.length === 0;
	if (requireExisting && !exists) {
		throw new Error(`${label} does not exist: ${lexicalPath}`);
	}
	if (exists) assertType(nearestStat, expectedType, label);
	else if (expectedType === "file" && requireExisting) {
		throw new Error(`${label} does not exist: ${lexicalPath}`);
	}

	return Object.freeze({
		lexicalRoot,
		effectiveRoot,
		lexicalPath,
		nearestExistingPath,
		effectiveAncestor,
		effectivePath,
		missingSegments: Object.freeze([...missingSegments]),
		exists,
		stat: exists ? nearestStat : null,
	});
}
