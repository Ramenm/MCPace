import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const FALLBACK_SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"target",
	"dist",
	".artifacts",
]);

function normalize(value) {
	return value.split(path.sep).join("/");
}

function comparablePath(value) {
	let resolved;
	try {
		resolved = fs.realpathSync(value);
	} catch {
		resolved = path.resolve(value);
	}
	return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
}

function samePath(left, right) {
	return comparablePath(left) === comparablePath(right);
}

function regularFilesFromGitOutput(repoRoot, stdout) {
	return stdout
		.split("\0")
		.filter(Boolean)
		.map((relative) => path.resolve(repoRoot, ...relative.split("/")))
		.filter((file) => {
			const relative = path.relative(repoRoot, file);
			if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
			try {
				return fs.lstatSync(file).isFile();
			} catch {
				return false;
			}
		})
		.sort();
}

function exactGitRoot(repoRoot, gitExecutable) {
	const result = spawnSync(
		gitExecutable,
		["-C", repoRoot, "rev-parse", "--show-toplevel"],
		{
			encoding: "utf8",
			windowsHide: true,
		},
	);
	if (result.status !== 0 || typeof result.stdout !== "string") return null;
	const root = result.stdout.trim();
	return root && samePath(root, repoRoot) ? root : null;
}

function gitFiles(repoRoot, args, gitExecutable) {
	if (!exactGitRoot(repoRoot, gitExecutable)) return null;
	const result = spawnSync(
		gitExecutable,
		["-C", repoRoot, "ls-files", ...args, "-z"],
		{
			encoding: "utf8",
			windowsHide: true,
		},
	);
	if (result.status !== 0 || typeof result.stdout !== "string") return null;
	return regularFilesFromGitOutput(repoRoot, result.stdout);
}

function gitWorkingTreeFiles(repoRoot, gitExecutable) {
	return gitFiles(
		repoRoot,
		["--cached", "--others", "--exclude-standard"],
		gitExecutable,
	);
}

function isolatedGitEnvironment(home) {
	return {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: home,
	};
}

function sourceArchiveFiles(repoRoot, gitExecutable) {
	const tempParent = fs.mkdtempSync(
		path.join(os.tmpdir(), "mcpace-source-inventory-"),
	);
	const gitDir = path.join(tempParent, "git");
	const home = path.join(tempParent, "home");
	fs.mkdirSync(home, { recursive: true });
	const env = isolatedGitEnvironment(home);
	try {
		const initialized = spawnSync(
			gitExecutable,
			["init", "--bare", "--quiet", gitDir],
			{
				encoding: "utf8",
				env,
				windowsHide: true,
			},
		);
		if (initialized.status !== 0) return null;

		const result = spawnSync(
			gitExecutable,
			[
				`--git-dir=${gitDir}`,
				`--work-tree=${repoRoot}`,
				"ls-files",
				"--others",
				"--exclude-standard",
				"-z",
			],
			{
				encoding: "utf8",
				env,
				windowsHide: true,
			},
		);
		if (result.status !== 0 || typeof result.stdout !== "string") return null;
		return regularFilesFromGitOutput(repoRoot, result.stdout);
	} finally {
		fs.rmSync(tempParent, { recursive: true, force: true });
	}
}

function fallbackWalkFiles(repoRoot) {
	const files = [];
	const stack = [repoRoot];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!fs.existsSync(current)) continue;
		for (const entry of fs
			.readdirSync(current, { withFileTypes: true })
			.sort((left, right) => left.name.localeCompare(right.name))) {
			const full = path.join(current, entry.name);
			const relative = normalize(path.relative(repoRoot, full));
			if (entry.isDirectory()) {
				if (
					!FALLBACK_SKIP_DIRS.has(entry.name) &&
					!relative.split("/").some((part) => FALLBACK_SKIP_DIRS.has(part))
				) {
					stack.push(full);
				}
			} else if (entry.isFile()) {
				files.push(full);
			}
		}
	}
	return files.sort();
}

/**
 * Inspect source files together with the evidence used to classify them.
 * A no-Git source archive is evaluated with Git's canonical ignore engine in
 * an external temporary Git directory; the source tree itself is untouched.
 */
export function inspectWorkingTreeFiles(repoRoot, options = {}) {
	const root = path.resolve(repoRoot);
	const gitExecutable = options.gitExecutable || "git";
	const hasLocalGitMetadata = fs.existsSync(path.join(root, ".git"));

	if (hasLocalGitMetadata) {
		const files = gitWorkingTreeFiles(root, gitExecutable);
		if (files) return { files, mode: "git-index" };
		return { files: fallbackWalkFiles(root), mode: "filesystem-fallback" };
	}

	const archiveFiles = sourceArchiveFiles(root, gitExecutable);
	if (archiveFiles) return { files: archiveFiles, mode: "source-archive" };
	return { files: fallbackWalkFiles(root), mode: "filesystem-fallback" };
}

/**
 * Return the physical source-tree files used by hygiene and structural checks.
 * A Git checkout follows the index plus ignore rules; a source archive without
 * Git metadata is inspected as delivered, including ignored generated files.
 */
export function listWorkingTreeFiles(repoRoot, options = {}) {
	const root = path.resolve(repoRoot);
	const inventory = inspectWorkingTreeFiles(root, options);
	return inventory.mode === "git-index"
		? inventory.files
		: fallbackWalkFiles(root);
}

/** Return only paths represented in the Git index; fail closed outside Git. */
export function listTrackedFiles(repoRoot, options = {}) {
	const files = gitFiles(
		path.resolve(repoRoot),
		["--cached"],
		options.gitExecutable || "git",
	);
	if (!files) {
		throw new Error("release source tracking requires a readable Git index");
	}
	return files;
}
