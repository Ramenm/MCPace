#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { writeFileAtomicSync } from "./lib/atomic-fs.mjs";
import { repoRoot } from "./lib/project-metadata.mjs";
import { discoverTestFiles, NODE_TEST_ROOTS } from "./lib/test-discovery.mjs";

const REPORT_SCHEMA = "mcpace.testQualityAudit.v1";
const BASELINE_SCHEMA = "mcpace.testQualityBaseline.v1";
const DEFAULT_BASELINE_PATH = path.join(repoRoot, "reports", "test-quality-baseline.json");

export const TEST_QUALITY_METRICS = Object.freeze([
	"sourceTextAssertions",
	"skippedOrTodo",
	"fixedSleeps",
	"emptyTestBodies",
	"directRunnerRanges",
]);

function compareStrings(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelativePath(value, label = "path") {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${label} must be a non-empty release-relative path`);
	}
	if (value.includes("\\") || path.posix.isAbsolute(value)) {
		throw new Error(`${label} must be a release-relative POSIX path`);
	}
	const normalized = path.posix.normalize(value);
	if (
		normalized !== value ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		value.includes("\0")
	) {
		throw new Error(`${label} must be a canonical release-relative path`);
	}
	return normalized;
}

function lineNumberAt(source, offset) {
	let line = 1;
	for (let index = 0; index < offset; index += 1) {
		if (source.charCodeAt(index) === 10) line += 1;
	}
	return line;
}

function lineEvidence(source, offset) {
	const start = source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
	const newline = source.indexOf("\n", offset);
	const end = newline === -1 ? source.length : newline;
	const value = source.slice(start, end).trim();
	return value.length <= 200 ? value : `${value.slice(0, 197)}...`;
}

function maskNonCode(source) {
	const output = [...source];
	let state = "code";
	let escaped = false;
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index];
		const next = source[index + 1];
		if (state === "line-comment") {
			if (char === "\n") state = "code";
			else output[index] = " ";
			continue;
		}
		if (state === "block-comment") {
			if (char === "*" && next === "/") {
				output[index] = " ";
				output[index + 1] = " ";
				index += 1;
				state = "code";
			} else if (char !== "\n") {
				output[index] = " ";
			}
			continue;
		}
		if (state !== "code") {
			if (char === "\n") {
				escaped = false;
				if (state !== "template") state = "code";
				continue;
			}
			output[index] = " ";
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (
				(state === "single" && char === "'") ||
				(state === "double" && char === '"') ||
				(state === "template" && char === "`")
			) {
				state = "code";
			}
			continue;
		}
		if (char === "/" && next === "/") {
			output[index] = " ";
			output[index + 1] = " ";
			index += 1;
			state = "line-comment";
		} else if (char === "/" && next === "*") {
			output[index] = " ";
			output[index + 1] = " ";
			index += 1;
			state = "block-comment";
		} else if (char === "'") {
			output[index] = " ";
			state = "single";
		} else if (char === '"') {
			output[index] = " ";
			state = "double";
		} else if (char === "`") {
			output[index] = " ";
			state = "template";
		}
	}
	return output.join("");
}

function matchingBrace(masked, opening) {
	let depth = 0;
	for (let index = opening; index < masked.length; index += 1) {
		if (masked[index] === "{") depth += 1;
		else if (masked[index] === "}") {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return -1;
}

function emptyTestBodyOffsets(source) {
	const masked = maskNonCode(source);
	const starts = [];
	const call = /\b(?:test|it)\s*\(/g;
	for (let match = call.exec(masked); match; match = call.exec(masked)) {
		starts.push(match.index);
	}
	const offsets = [];
	for (let index = 0; index < starts.length; index += 1) {
		const start = starts[index];
		const limit = starts[index + 1] ?? masked.length;
		const arrow = masked.indexOf("=>", start);
		if (arrow === -1 || arrow >= limit) continue;
		const opening = masked.indexOf("{", arrow + 2);
		if (opening === -1 || opening >= limit) continue;
		const closing = matchingBrace(masked, opening);
		if (closing === -1 || closing >= limit) continue;
		if (masked.slice(opening + 1, closing).trim().length === 0) {
			offsets.push(start);
		}
	}
	return offsets;
}

function addFinding(findings, seen, source, filePath, category, offset) {
	const key = `${category}\0${offset}`;
	if (seen.has(key)) return;
	seen.add(key);
	findings.push({
		category,
		path: filePath,
		line: lineNumberAt(source, offset),
		evidence: lineEvidence(source, offset),
	});
}

function sourceTextBindings(source) {
	const bindings = new Set();
	const assignment = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:(?:fs\.)?readFileSync|(?:fs\.)?readFile|read|readText|readSource)\s*\(/g;
	for (let match = assignment.exec(source); match; match = assignment.exec(source)) {
		bindings.add(match[1]);
	}
	return bindings;
}

export function auditSourceText(source, { path: filePath, scope = "test" } = {}) {
	if (typeof source !== "string") throw new TypeError("audit source must be text");
	const normalizedPath = normalizeRelativePath(filePath, "audit path");
	if (scope !== "test" && scope !== "command") {
		throw new Error("audit scope must be test or command");
	}
	const findings = [];
	const seen = new Set();

	if (scope === "test") {
		const masked = maskNonCode(source);
		const bindings = sourceTextBindings(masked);
		const assertion = /\bassert\.(?:match|doesNotMatch)\s*\(\s*([A-Za-z_$][\w$]*|(?:(?:fs\.)?readFileSync|read|readText|readSource)\s*\()/g;
		for (let match = assertion.exec(masked); match; match = assertion.exec(masked)) {
			const firstArgument = match[1];
			if (bindings.has(firstArgument) || firstArgument.endsWith("(")) {
				addFinding(
					findings,
					seen,
					source,
					normalizedPath,
					"sourceTextAssertions",
					match.index,
				);
			}
		}

		const skipped = /\b(?:test|it|describe|suite|t)\.(?:skip|todo)\s*\(/g;
		for (let match = skipped.exec(masked); match; match = skipped.exec(masked)) {
			addFinding(findings, seen, source, normalizedPath, "skippedOrTodo", match.index);
		}
		const skippedOption = /\b(?:skip|todo)\s*:\s*true\b/g;
		for (let match = skippedOption.exec(masked); match; match = skippedOption.exec(masked)) {
			addFinding(findings, seen, source, normalizedPath, "skippedOrTodo", match.index);
		}

		for (const pattern of [
			/\bsetTimeout\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*\d[\d_]*\s*\)/g,
			/\b(?:sleep|delay|waitForTimeout)\s*\(\s*\d[\d_]*\s*\)/g,
		]) {
			for (let match = pattern.exec(masked); match; match = pattern.exec(masked)) {
				addFinding(findings, seen, source, normalizedPath, "fixedSleeps", match.index);
			}
		}

		for (const offset of emptyTestBodyOffsets(source)) {
			addFinding(findings, seen, source, normalizedPath, "emptyTestBodies", offset);
		}
	} else {
		const lines = source.split(/\r?\n/);
		let offset = 0;
		for (const line of lines) {
			if (line.includes("run-node-tests.mjs")) {
				const range = /--(?:from-index|to-index)\b/g;
				for (let match = range.exec(line); match; match = range.exec(line)) {
					addFinding(
						findings,
						seen,
						source,
						normalizedPath,
						"directRunnerRanges",
						offset + match.index,
					);
				}
			}
			offset += line.length + 1;
		}
	}

	return findings.sort(
		(left, right) =>
			compareStrings(left.path, right.path) ||
			left.line - right.line ||
			compareStrings(left.category, right.category) ||
			compareStrings(left.evidence, right.evidence),
	);
}

function emptyMetrics() {
	return Object.fromEntries(TEST_QUALITY_METRICS.map((name) => [name, 0]));
}

function validateAllowlist(allowlist) {
	if (!Array.isArray(allowlist)) throw new Error("test-quality allowlist must be an array");
	const seen = new Set();
	return allowlist
		.map((entry, index) => {
			if (!entry || typeof entry !== "object") {
				throw new Error(`allowlist entry ${index} must be an object`);
			}
			if (!TEST_QUALITY_METRICS.includes(entry.category)) {
				throw new Error(`allowlist entry ${index} has an unknown category`);
			}
			const filePath = normalizeRelativePath(entry.path, `allowlist entry ${index} path`);
			if (!Number.isSafeInteger(entry.maxCount) || entry.maxCount < 0) {
				throw new Error(`allowlist entry ${index} maxCount must be a non-negative integer`);
			}
			if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
				throw new Error(`allowlist entry ${index} must include a non-empty reason`);
			}
			const key = `${entry.category}\0${filePath}`;
			if (seen.has(key)) {
				throw new Error(`duplicate test-quality allowlist entry: ${entry.category} ${filePath}`);
			}
			seen.add(key);
			return Object.freeze({
				category: entry.category,
				path: filePath,
				maxCount: entry.maxCount,
				reason: entry.reason.trim(),
			});
		})
		.sort(
			(left, right) =>
				compareStrings(left.category, right.category) ||
				compareStrings(left.path, right.path),
		);
}

export function buildTestQualityReport(findings, { allowlist = [] } = {}) {
	if (!Array.isArray(findings)) throw new TypeError("test-quality findings must be an array");
	const normalizedAllowlist = validateAllowlist(allowlist);
	const sortedFindings = [...findings].sort(
		(left, right) =>
			compareStrings(left.path, right.path) ||
			left.line - right.line ||
			compareStrings(left.category, right.category) ||
			compareStrings(left.evidence, right.evidence),
	);
	const rawCounts = emptyMetrics();
	for (const finding of sortedFindings) {
		if (!TEST_QUALITY_METRICS.includes(finding.category)) {
			throw new Error(`unknown test-quality finding category: ${finding.category}`);
		}
		rawCounts[finding.category] += 1;
	}
	const allowedCounts = emptyMetrics();
	const allowlistUtilization = normalizedAllowlist.map((entry) => {
		const actual = sortedFindings.filter(
			(finding) =>
				finding.category === entry.category && finding.path === entry.path,
		).length;
		const allowed = Math.min(actual, entry.maxCount);
		allowedCounts[entry.category] += allowed;
		return { ...entry, actual, allowed };
	});
	const metrics = Object.fromEntries(
		TEST_QUALITY_METRICS.map((name) => [
			name,
			Math.max(0, rawCounts[name] - allowedCounts[name]),
		]),
	);
	return Object.freeze({
		schema: REPORT_SCHEMA,
		findings: Object.freeze(sortedFindings),
		rawCounts: Object.freeze(rawCounts),
		allowedCounts: Object.freeze(allowedCounts),
		metrics: Object.freeze(metrics),
		allowlist: Object.freeze(normalizedAllowlist),
		allowlistUtilization: Object.freeze(allowlistUtilization),
	});
}

function validateMetricObject(metrics, label) {
	if (!metrics || typeof metrics !== "object") {
		throw new Error(`${label} metrics are required`);
	}
	for (const name of TEST_QUALITY_METRICS) {
		if (!Number.isSafeInteger(metrics[name]) || metrics[name] < 0) {
			throw new Error(`${label} metric ${name} must be a non-negative integer`);
		}
	}
	return metrics;
}

export function compareTestQualityBaseline(report, baseline) {
	if (!baseline || baseline.schema !== BASELINE_SCHEMA) {
		throw new Error(`test-quality baseline schema must be ${BASELINE_SCHEMA}`);
	}
	const actual = validateMetricObject(report?.metrics, "actual");
	const expected = validateMetricObject(baseline.metrics, "baseline");
	const baselineAllowlist = validateAllowlist(baseline.allowlist ?? []);
	const utilization = Array.isArray(report?.allowlistUtilization)
		? report.allowlistUtilization
		: [];
	const utilizationByKey = new Map(
		utilization.map((entry) => [
			`${entry.category}\0${entry.path}`,
			entry,
		]),
	);
	const baselineByKey = new Map(
		baselineAllowlist.map((entry) => [
			`${entry.category}\0${entry.path}`,
			entry,
		]),
	);
	const regressions = TEST_QUALITY_METRICS.flatMap((category) =>
		actual[category] > expected[category]
			? [
					{
						category,
						baseline: expected[category],
						actual: actual[category],
						delta: actual[category] - expected[category],
					},
				]
			: [],
	);
	const allowlistDebt = [];
	const allowlistRegressions = [];
	for (const expectedEntry of baselineAllowlist) {
		const key = `${expectedEntry.category}\0${expectedEntry.path}`;
		const actualCount = utilizationByKey.get(key)?.actual ?? 0;
		if (!Number.isSafeInteger(actualCount) || actualCount < 0) {
			throw new Error(`invalid allowlist utilization for ${expectedEntry.category} ${expectedEntry.path}`);
		}
		if (actualCount < expectedEntry.maxCount) {
			allowlistDebt.push({
				category: expectedEntry.category,
				path: expectedEntry.path,
				expected: expectedEntry.maxCount,
				actual: actualCount,
				unused: expectedEntry.maxCount - actualCount,
			});
		} else if (actualCount > expectedEntry.maxCount) {
			allowlistRegressions.push({
				category: expectedEntry.category,
				path: expectedEntry.path,
				expected: expectedEntry.maxCount,
				actual: actualCount,
				delta: actualCount - expectedEntry.maxCount,
			});
		}
	}
	for (const entry of utilization) {
		const key = `${entry.category}\0${entry.path}`;
		if (baselineByKey.has(key)) continue;
		allowlistRegressions.push({
			category: entry.category,
			path: entry.path,
			expected: 0,
			actual: entry.actual,
			delta: entry.actual,
		});
	}
	allowlistDebt.sort(
		(left, right) =>
			compareStrings(left.category, right.category) ||
			compareStrings(left.path, right.path),
	);
	allowlistRegressions.sort(
		(left, right) =>
			compareStrings(left.category, right.category) ||
			compareStrings(left.path, right.path),
	);
	const status =
		regressions.length === 0 &&
		allowlistDebt.length === 0 &&
		allowlistRegressions.length === 0
			? "pass"
			: "failed";
	return Object.freeze({
		status,
		regressions: Object.freeze(regressions),
		allowlistDebt: Object.freeze(allowlistDebt),
		allowlistRegressions: Object.freeze(allowlistRegressions),
	});
}

function walkRegularFiles(root, accept) {
	const result = [];
	if (!fs.existsSync(root)) return result;
	const stack = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		const entries = fs
			.readdirSync(current, { withFileTypes: true })
			.sort((left, right) => compareStrings(left.name, right.name));
		for (const entry of entries) {
			const absolute = path.join(current, entry.name);
			const stat = fs.lstatSync(absolute);
			if (stat.isSymbolicLink()) {
				throw new Error(`test-quality audit refuses symbolic links: ${absolute}`);
			}
			if (stat.isDirectory()) stack.push(absolute);
			else if (stat.isFile() && accept(absolute)) result.push(absolute);
		}
	}
	return result.sort(compareStrings);
}

export function auditRepository(root = repoRoot, { allowlist = [] } = {}) {
	const absoluteRoot = path.resolve(root);
	const inputs = discoverTestFiles(absoluteRoot, NODE_TEST_ROOTS).map((relative) => ({
		absolute: path.join(absoluteRoot, ...relative.split("/")),
		scope: "test",
	}));
	const packageFile = path.join(absoluteRoot, "package.json");
	if (fs.existsSync(packageFile)) inputs.push({ absolute: packageFile, scope: "command" });
	for (const absolute of walkRegularFiles(
		path.join(absoluteRoot, ".github", "workflows"),
		(file) => /\.ya?ml$/i.test(file),
	)) {
		inputs.push({ absolute, scope: "command" });
	}
	inputs.sort((left, right) => compareStrings(left.absolute, right.absolute));
	const findings = [];
	const files = [];
	for (const input of inputs) {
		const relative = path.relative(absoluteRoot, input.absolute).split(path.sep).join("/");
		files.push(relative);
		findings.push(
			...auditSourceText(fs.readFileSync(input.absolute, "utf8"), {
				path: relative,
				scope: input.scope,
			}),
		);
	}
	const report = buildTestQualityReport(findings, { allowlist });
	return Object.freeze({
		...report,
		fileCount: files.length,
		files: Object.freeze(files),
	});
}

function parseCliArgs(argv) {
	const options = { json: false, mode: "report", baselinePath: DEFAULT_BASELINE_PATH };
	const seen = new Set();
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (seen.has(token)) throw new Error(`duplicate test-quality option: ${token}`);
		if (token === "--json") {
			seen.add(token);
			options.json = true;
		} else if (token === "--write" || token === "--check") {
			seen.add(token);
			if (options.mode !== "report") throw new Error("--write and --check are mutually exclusive");
			options.mode = token.slice(2);
		} else if (token === "--baseline") {
			seen.add(token);
			const value = argv[index + 1];
			if (value === undefined || value.startsWith("--")) {
				throw new Error("--baseline requires a value");
			}
			options.baselinePath = path.resolve(value);
			index += 1;
		} else {
			throw new Error(`unknown test-quality option: ${token}`);
		}
	}
	return Object.freeze(options);
}

function readBaseline(filePath, { required }) {
	if (!fs.existsSync(filePath)) {
		if (required) throw new Error(`test-quality baseline does not exist: ${filePath}`);
		return null;
	}
	const baseline = JSON.parse(fs.readFileSync(filePath, "utf8"));
	if (baseline.schema !== BASELINE_SCHEMA) {
		throw new Error(`test-quality baseline schema must be ${BASELINE_SCHEMA}`);
	}
	validateMetricObject(baseline.metrics, "baseline");
	baseline.allowlist = validateAllowlist(baseline.allowlist ?? []);
	return baseline;
}

function writeBaseline(filePath, report) {
	const baseline = {
		schema: BASELINE_SCHEMA,
		metrics: report.metrics,
		allowlist: report.allowlistUtilization
			.filter((entry) => entry.actual > 0)
			.map(({ actual, allowed: _allowed, ...entry }) => ({
				...entry,
				maxCount: actual,
			})),
	};
	writeFileAtomicSync(filePath, `${JSON.stringify(baseline, null, 2)}\n`, { mode: 0o644 });
	return baseline;
}

function runCli(argv) {
	const options = parseCliArgs(argv);
	const existing = readBaseline(options.baselinePath, { required: options.mode === "check" });
	const allowlist = existing?.allowlist ?? [];
	const report = auditRepository(repoRoot, { allowlist });
	let baseline = existing;
	let comparison = null;
	if (options.mode === "write") baseline = writeBaseline(options.baselinePath, report);
	if (options.mode === "check") comparison = compareTestQualityBaseline(report, baseline);
	const status = comparison?.status ?? "pass";
	const payload = {
		schema: REPORT_SCHEMA,
		status,
		mode: options.mode,
		fileCount: report.fileCount,
		rawCounts: report.rawCounts,
		allowedCounts: report.allowedCounts,
		metrics: report.metrics,
		allowlistUtilization: report.allowlistUtilization,
		regressions: comparison?.regressions ?? [],
		allowlistDebt: comparison?.allowlistDebt ?? [],
		allowlistRegressions: comparison?.allowlistRegressions ?? [],
		findings: report.findings,
	};
	if (options.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
	else {
		process.stdout.write(`test-quality ${status}: ${JSON.stringify(report.metrics)}\n`);
		for (const regression of payload.regressions) {
			process.stderr.write(
				`${regression.category}: ${regression.actual} > ${regression.baseline}\n`,
			);
		}
		for (const debt of payload.allowlistDebt) {
			process.stderr.write(
				`stale allowlist ${debt.category} ${debt.path}: ${debt.actual} < ${debt.expected}\n`,
			);
		}
		for (const regression of payload.allowlistRegressions) {
			process.stderr.write(
				`allowlist regression ${regression.category} ${regression.path}: ${regression.actual} > ${regression.expected}\n`,
			);
		}
	}
	if (status !== "pass") process.exitCode = 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
	try {
		runCli(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${error?.stack ?? error}\n`);
		process.exitCode = 1;
	}
}
