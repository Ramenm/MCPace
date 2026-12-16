import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
import { listZipEntries } from "../../scripts/lib/zip-writer.mjs";
import {
	ALLOWED_SOURCE_ARCHIVE_DATABASE_PATHS,
	FORBIDDEN_SOURCE_ARCHIVE_BASENAMES,
	FORBIDDEN_SOURCE_ARCHIVE_EXTENSIONS,
	FORBIDDEN_SOURCE_ARCHIVE_PATTERNS,
	FORBIDDEN_SOURCE_ARCHIVE_PREFIXES,
	assertSourceArchivePolicy,
	normalizeArchivePath,
	sourceArchivePolicyIssue,
	sourceArchivePolicyViolations,
} from "../../scripts/lib/source-archive-policy.mjs";
import { runPython } from "./python-runner.mjs";

function runNode(args, options = {}) {
	return spawnSync(process.execPath, args, {
		cwd: options.cwd || repoRoot,
		encoding: "utf8",
		windowsHide: true,
	});
}

function parseJson(text, label) {
	try {
		return JSON.parse(text);
	} catch (error) {
		assert.fail(
			`${label} did not return valid JSON: ${error?.message || error}\n${text}`,
		);
	}
}

function unzipEntries(zipPath) {
	const entries = listZipEntries(zipPath);
	if (entries.length > 0 && entries.every((entry) => entry.includes("/"))) {
		const first = entries[0].split("/")[0];
		if (entries.every((entry) => entry.startsWith(`${first}/`))) {
			return entries.map((entry) => entry.split("/").slice(1).join("/"));
		}
	}
	return entries;
}

test("source archive policy rejects generated runtime state but allows review reports", () => {
	const entries = [
		"mcpace-v0.7.8/README.md",
		"mcpace-v0.7.8/reports/summary.md",
		"mcpace-v0.7.8/data/runtime/mcpace.sqlite",
		"mcpace-v0.7.8/data/runtime/service/mcpace-autostart.vbs",
		"mcpace-v0.7.8/data/runtime/bin/mcpace-serve-123.exe",
		"mcpace-v0.7.8/catalog/registry-cache-search-abc123.json",
		"mcpace-v0.7.8/.pi-subagents/artifacts/reviewer-transcript.jsonl",
		"mcpace-v0.7.8/eval/random-100-npm-sweep.partial.jsonl",
	];
	const violations = sourceArchivePolicyViolations(entries);
	assert.equal(
		violations.some((item) => item.path.endsWith("reports/summary.md")),
		false,
	);
	assert.ok(
		violations.some((item) => item.path.endsWith("data/runtime/mcpace.sqlite")),
	);
	assert.ok(
		violations.some((item) =>
			item.path.endsWith("data/runtime/service/mcpace-autostart.vbs"),
		),
	);
	assert.ok(
		violations.some((item) =>
			item.path.endsWith("data/runtime/bin/mcpace-serve-123.exe"),
		),
	);
	assert.ok(
		violations.some((item) =>
			item.path.endsWith("catalog/registry-cache-search-abc123.json"),
		),
	);
	assert.ok(
		violations.some((item) =>
			item.path.endsWith(".pi-subagents/artifacts/reviewer-transcript.jsonl"),
		),
	);
	assert.ok(
		violations.some((item) =>
			item.path.endsWith("eval/random-100-npm-sweep.partial.jsonl"),
		),
	);
});

test("verify-clean-archive fails closed for dirty source trees and clean ZIPs", () => {
	const tmp = fs.mkdtempSync(
		path.join(os.tmpdir(), "mcpace-clean-archive-policy-"),
	);
	try {
		fs.writeFileSync(path.join(tmp, "README.md"), "# Demo\n");
		fs.mkdirSync(path.join(tmp, "reports"), { recursive: true });
		fs.writeFileSync(path.join(tmp, "reports", "summary.md"), "# Summary\n");
		fs.mkdirSync(path.join(tmp, "data", "runtime", "service"), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(tmp, "data", "runtime", "service", "mcpace-autostart.vbs"),
			'WScript.Echo "no"\n',
		);

		const dirty = runNode([
			"scripts/verify-clean-archive.mjs",
			"--json",
			"--repo",
			tmp,
			"--source-tree",
		]);
		assert.notEqual(dirty.status, 0, dirty.stdout);
		const dirtyReport = JSON.parse(dirty.stdout);
		assert.equal(dirtyReport.status, "fail");
		assert.ok(
			dirtyReport.checks[0].violations.some(
				(item) => item.path === "data/runtime/service/mcpace-autostart.vbs",
			),
		);

		fs.rmSync(path.join(tmp, "data"), { recursive: true, force: true });
		const clean = runNode([
			"scripts/verify-clean-archive.mjs",
			"--json",
			"--repo",
			tmp,
			"--source-tree",
		]);
		assert.equal(clean.status, 0, clean.stderr || clean.stdout);
		assert.equal(JSON.parse(clean.stdout).status, "pass");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("cleanzip_fast strips project runtime directories from directory inputs", () => {
	const tmp = fs.mkdtempSync(
		path.join(os.tmpdir(), "mcpace-cleanzip-runtime-"),
	);
	try {
		const source = path.join(tmp, "source");
		const out = path.join(tmp, "clean.zip");
		fs.mkdirSync(path.join(source, "data", "runtime", "tool-list-cache"), {
			recursive: true,
		});
		fs.mkdirSync(path.join(source, "docs"), { recursive: true });
		fs.mkdirSync(path.join(source, "catalog"), { recursive: true });
		fs.writeFileSync(path.join(source, "README.md"), "# Demo\n");
		fs.writeFileSync(path.join(source, "docs", "README.md"), "# Docs\n");
		fs.writeFileSync(path.join(source, "data", "runtime", "mcpace.sqlite"), "");
		fs.writeFileSync(
			path.join(source, "data", "runtime", "tool-list-cache", "browser.json"),
			"{}",
		);
		fs.writeFileSync(
			path.join(source, "catalog", "approved-servers.json"),
			'{"servers":{}}',
		);
		fs.writeFileSync(
			path.join(source, "catalog", "registry-cache-search-abc123.json"),
			'{"servers":[]}',
		);

		const result = runPython(
			[path.join(repoRoot, "cleanzip_fast.py"), source, out],
			{
				cwd: repoRoot,
				encoding: "utf8",
				windowsHide: true,
			},
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);

		const entries = unzipEntries(out);
		assert.ok(entries.includes("README.md"));
		assert.ok(entries.includes("docs/README.md"));
		assert.ok(entries.includes("catalog/approved-servers.json"));
		assert.equal(
			entries.includes("catalog/registry-cache-search-abc123.json"),
			false,
		);
		assert.equal(
			entries.some((entry) => entry.startsWith("data/runtime/")),
			false,
			entries.join("\n"),
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("checked-in source tree has no generated runtime artifacts", () => {
	const result = runNode([
		"scripts/verify-clean-archive.mjs",
		"--json",
		"--source-tree",
	]);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.equal(
		parseJson(result.stdout, "source-tree archive check").status,
		"pass",
	);
});


test("archive path normalization is canonical across platform spellings", async (t) => {
	const cases = [
		[undefined, ""],
		["", ""],
		["README.md", "README.md"],
		["./README.md", "README.md"],
		[".\\nested\\file.txt", "nested/file.txt"],
		["///nested//file.txt", "nested/file.txt"],
		["/./nested///file.txt", "nested/file.txt"],
		["//././logs//service.log", "logs/service.log"],
		["root\\nested//file.txt", "root/nested/file.txt"],
	];
	for (const [input, expected] of cases) {
		await t.test(`${JSON.stringify(input)} -> ${expected || "<empty>"}`, () => {
			assert.equal(normalizeArchivePath(input), expected);
		});
	}
});

test("archive policy rejects ambiguous path syntax before normalization", async (t) => {
	const cases = [
		["../logs/service.log", /\. or \.\. segment/],
		["src/../logs/service.log", /\. or \.\. segment/],
		["src/./service.log", /\. or \.\. segment/],
		["src//service.log", /empty path segment/],
		["./metadata/metadata.sqlite3", /\. or \.\. segment/],
		["/logs/service.log", /relative/],
		["C:\\logs\\service.log", /relative/],
		["logs/\u0000service.log", /control/],
	];
	for (const [entry, expected] of cases) {
		await t.test(`rejects ${JSON.stringify(entry)}`, () => {
			assert.match(sourceArchivePolicyIssue(entry) || "", expected);
		});
	}
	assert.equal(sourceArchivePolicyIssue("src\\nested\\service.log"), null);
});

test("local agent and runtime roots are represented by one archive policy", () => {
	const expected = [".mainhub", ".omc", ".omx", ".playwright-mcp", ".runtime"];
	for (const prefix of expected) {
		assert.equal(FORBIDDEN_SOURCE_ARCHIVE_PREFIXES.includes(prefix), true, prefix);
		assert.notEqual(sourceArchivePolicyIssue(`${prefix}/state.json`), null);
		assert.equal(sourceArchivePolicyIssue(`${prefix}-safe/state.json`), null);
	}
});

test("every forbidden path prefix is enforced without same-prefix false positives", async (t) => {
	for (const prefix of FORBIDDEN_SOURCE_ARCHIVE_PREFIXES) {
		const leaf = `${prefix}/fixture.txt`;
		const forbiddenCases = [
			prefix,
			leaf,
			`mcpace-v-test/${leaf}`,
			leaf.replaceAll("/", "\\"),
			`./${leaf}`,
			leaf.toLocaleUpperCase("en-US"),
		];
		for (const entry of forbiddenCases) {
			await t.test(`rejects ${entry}`, () => {
				assert.notEqual(sourceArchivePolicyIssue(entry), null);
			});
		}
		await t.test(`allows sibling of ${prefix}`, () => {
			assert.equal(sourceArchivePolicyIssue(`${prefix}-safe/fixture.txt`), null);
		});
	}
});

test("every forbidden basename is enforced at any archive depth", async (t) => {
	for (const basename of FORBIDDEN_SOURCE_ARCHIVE_BASENAMES) {
		for (const entry of [
			basename,
			`nested/${basename}`,
			`mcpace-v-test/nested/${basename}`,
			`nested\\${basename}`,
			`nested/${basename.toLocaleUpperCase("en-US")}`,
		]) {
			await t.test(`rejects ${entry}`, () => {
				assert.match(
					sourceArchivePolicyIssue(entry) || "",
					/^forbidden generated\/runtime file:/,
				);
			});
		}
		await t.test(`allows basename suffix for ${basename}`, () => {
			assert.equal(sourceArchivePolicyIssue(`nested/${basename}.example`), null);
		});
	}
});

test("every forbidden generated extension is enforced with precise boundaries", async (t) => {
	for (const extension of FORBIDDEN_SOURCE_ARCHIVE_EXTENSIONS) {
		for (const entry of [
			`state${extension}`,
			`nested/state${extension}`,
			`mcpace-v-test/nested/state${extension}`,
			`nested\\state${extension}`,
			`nested/state${extension.toLocaleUpperCase("en-US")}`,
		]) {
			await t.test(`rejects ${entry}`, () => {
				assert.match(
					sourceArchivePolicyIssue(entry) || "",
					/^forbidden generated\/runtime extension:/,
				);
			});
		}
		await t.test(`allows a longer non-database suffix after ${extension}`, () => {
			assert.equal(sourceArchivePolicyIssue(`nested/state${extension}.json`), null);
		});
	}
});

test("the explicitly shipped metadata database is the only database exception", async (t) => {
	for (const allowed of ALLOWED_SOURCE_ARCHIVE_DATABASE_PATHS) {
		for (const entry of [
			allowed,
			`mcpace-v-test/${allowed}`,
			allowed.replaceAll("/", "\\"),
			allowed.toLocaleUpperCase("en-US"),
		]) {
			await t.test(`allows ${entry}`, () => {
				assert.equal(sourceArchivePolicyIssue(entry), null);
			});
		}
		const siblingDatabase = allowed.replace(
			"metadata.sqlite3",
			"copy.sqlite3",
		);
		await t.test(`does not over-extend exception to ${siblingDatabase}`, () => {
			assert.notEqual(sourceArchivePolicyIssue(siblingDatabase), null);
		});
		const nested = `nested/${allowed}`;
		await t.test(`treats ${nested} as a single-root archive path`, () => {
			assert.equal(sourceArchivePolicyIssue(nested), null);
		});
		await t.test(`rejects ${nested} as a source-tree path`, () => {
			assert.notEqual(
				sourceArchivePolicyIssue(nested, { allowSingleRoot: false }),
				null,
			);
		});
	}
});

test("pattern rules cover generated files while preserving near-neighbor source files", async (t) => {
	const cases = [
		["tool-list-cache/browser.json", "tool-list-cache-browser.json"],
		["catalog/registry-cache.json", "catalog/registry-cache.md"],
		["catalog/registry-cache-search-a1b2c3.json", "catalog/registry-cache-search-release.json"],
		["bin/mcpace-serve-local.bin", "bin/mcpace-serve-local.txt"],
		["service/mcpace-autostart.vbs", "service/mcpace-autostart.md"],
		["data/project-registry.json", "data/project-registry.schema.json"],
		["hub/leases.json", "hub/leases.schema.json"],
		["hub/state.json", "hub/state.schema.json"],
		["serve/state.json", "serve/state.schema.json"],
		["eval/sweep.partial.jsonl", "eval/sweep.complete.jsonl"],
		["pkg/__pycache__/module.cpython-313.pyc", "pkg/cache/module.py"],
	];
	for (const [forbidden, allowed] of cases) {
		await t.test(`rejects ${forbidden}`, () => {
			assert.notEqual(sourceArchivePolicyIssue(forbidden), null);
		});
		await t.test(`allows near-neighbor ${allowed}`, () => {
			assert.equal(sourceArchivePolicyIssue(allowed), null);
		});
	}
});

test("policy definitions are deterministic, unique, and safe for repeated evaluation", () => {
	for (const values of [
		FORBIDDEN_SOURCE_ARCHIVE_PREFIXES,
		FORBIDDEN_SOURCE_ARCHIVE_BASENAMES,
		ALLOWED_SOURCE_ARCHIVE_DATABASE_PATHS,
		FORBIDDEN_SOURCE_ARCHIVE_EXTENSIONS,
	]) {
		assert.equal(Object.isFrozen(values), true);
		assert.equal(new Set(values).size, values.length);
		assert.deepEqual(
			values,
			values.map((value) => normalizeArchivePath(value)),
		);
	}
	for (const pattern of FORBIDDEN_SOURCE_ARCHIVE_PATTERNS) {
		assert.equal(pattern.global, false, `${pattern} must not retain lastIndex`);
		assert.equal(pattern.sticky, false, `${pattern} must not retain lastIndex`);
	}
	const probe = "catalog/registry-cache.json";
	assert.equal(sourceArchivePolicyIssue(probe), sourceArchivePolicyIssue(probe));
});

test("violation reports normalize and sort paths independently of input order", () => {
	const entries = [
		"logs\\z.log",
		"README.md",
		"./data/runtime/a.sqlite",
		"catalog//registry-cache.json",
	];
	assert.deepEqual(
		sourceArchivePolicyViolations(entries).map(({ path: entry }) => entry),
		[
			"catalog/registry-cache.json",
			"data/runtime/a.sqlite",
			"logs/z.log",
		],
	);
});

test("single-root stripping is optional and explicit", () => {
	const nested = "release-root/logs/runtime.log";
	assert.notEqual(sourceArchivePolicyIssue(nested), null);
	assert.equal(
		sourceArchivePolicyIssue(nested, { allowSingleRoot: false }),
		null,
	);
});

test("policy assertion returns true for clean entries and reports every dirty path", () => {
	assert.equal(
		assertSourceArchivePolicy(["README.md", "reports/summary.md"]),
		true,
	);
	assert.throws(
		() =>
			assertSourceArchivePolicy([
				"README.md",
				"logs/runtime.log",
				"data/runtime/state.sqlite",
			]),
		(error) => {
			assert.match(error.message, /logs\/runtime\.log/);
			assert.match(error.message, /data\/runtime\/state\.sqlite/);
			return true;
		},
	);
});


test("Python test probes do not leave bytecode caches in their working directory", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-python-no-bytecode-"));
	try {
		fs.writeFileSync(path.join(tmp, "probe_module.py"), "VALUE = 42\n");
		const result = runPython(["-c", "import probe_module; assert probe_module.VALUE == 42"], {
			cwd: tmp,
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.equal(fs.existsSync(path.join(tmp, "__pycache__")), false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
