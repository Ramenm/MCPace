import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeRustSource } from "./rust-network-scan.mjs";

const BASELINE_SCHEMA = "mcpace.approvalAuthorityBaseline.v1";
const ALLOWED_DISPOSITIONS = new Set(["owned-boundary", "runtime-debt"]);
const FINDING_KINDS = new Set([
	"caller-grant-constant",
	"caller-grant-field",
	"caller-grant-key",
	"caller-grant-parser",
	"environment-approval-bypass",
	"generic-allow-prefix",
]);
function isAllowAuthorityKey(value) {
	return typeof value === "string" && /^allow[A-Z][A-Za-z0-9]*$/u.test(value);
}
const ENVIRONMENT_BYPASS = "MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS";
const GRANT_FIELDS = new Set([
	"allow_argument",
	"allow_arguments",
	"allow_review",
	"allow_review_install",
	"allowed_tool_risk_classes",
]);
const GRANT_PARSERS = new Set([
	"allow_arguments",
	"allowed_tool_risk_classes_argument",
	"collect_allow_arguments",
	"collect_allowed_tool_risk_classes",
	"http_allow_arguments",
	"http_allowed_tool_risk_classes",
]);
const GRANT_CONSTANTS = new Set([
	"ALLOW_UNKNOWN_TOOL_ARGUMENT",
	"ALLOW_UNKNOWN_UPSTREAM_TOOL_ARGUMENT",
]);

function compareStrings(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function normalize(relativePath) {
	return relativePath.split(path.sep).join("/");
}

function replacePreservingNewlines(chars, start, end) {
	for (let index = start; index < end; index += 1) {
		if (chars[index] !== "\n" && chars[index] !== "\r") chars[index] = " ";
	}
}

function matchingBraceEnd(source, openIndex) {
	let depth = 0;
	for (let index = openIndex; index < source.length; index += 1) {
		if (source[index] === "{") depth += 1;
		else if (source[index] === "}") {
			depth -= 1;
			if (depth === 0) return index + 1;
		}
	}
	return source.length;
}

function blankCfgTestItemsPreservingStrings(source) {
	const sanitized = sanitizeRustSource(source);
	const chars = [...source];
	const marker = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/gu;
	let match;
	while ((match = marker.exec(sanitized)) !== null) {
		let cursor = marker.lastIndex;
		while (/\s/u.test(sanitized[cursor] ?? "")) cursor += 1;
		const semicolon = sanitized.indexOf(";", cursor);
		const brace = sanitized.indexOf("{", cursor);
		let end;
		if (semicolon !== -1 && (brace === -1 || semicolon < brace)) end = semicolon + 1;
		else if (brace !== -1) end = matchingBraceEnd(sanitized, brace);
		else end = source.length;
		replacePreservingNewlines(chars, match.index, end);
		marker.lastIndex = end;
	}
	return chars.join("");
}

function walkProductionRustFiles(repoRoot) {
	const srcRoot = path.join(repoRoot, "src");
	if (!fs.existsSync(srcRoot)) return [];
	const files = [];
	function visit(directory, depth) {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			compareStrings(a.name, b.name),
		)) {
			const absolute = path.join(directory, entry.name);
			const relative = normalize(path.relative(repoRoot, absolute));
			if (entry.isSymbolicLink()) {
				throw new Error(`approval authority scan refuses symlink ${relative}`);
			}
			if (entry.isDirectory()) {
				if ((depth === 0 && entry.name === "bin") || entry.name === "tests") continue;
				visit(absolute, depth + 1);
				continue;
			}
			if (
				!entry.isFile() ||
				!entry.name.endsWith(".rs") ||
				entry.name === "lib.rs" ||
				entry.name === "main.rs" ||
				entry.name === "tests.rs" ||
				entry.name.endsWith("_tests.rs")
			) continue;
			files.push({ absolute, relative });
		}
	}
	visit(srcRoot, 0);
	return files.sort((a, b) => compareStrings(a.relative, b.relative));
}

function rawStringStart(source, index) {
	let cursor = index;
	if (source[cursor] === "b" && source[cursor + 1] === "r") cursor += 1;
	else if (source[cursor] === "r" && source[cursor + 1] === "b") cursor += 1;
	if (source[cursor] !== "r") return null;
	cursor += 1;
	let hashes = 0;
	while (source[cursor] === "#") {
		hashes += 1;
		cursor += 1;
	}
	if (source[cursor] !== '"') return null;
	return { contentStart: cursor + 1, hashes };
}

function charLiteralEnd(source, index) {
	let cursor = index + 1;
	if (cursor >= source.length || source[cursor] === "\n" || source[cursor] === "\r") return null;
	if (source[cursor] === "\\") {
		cursor += 1;
		if (source[cursor] === "u" && source[cursor + 1] === "{") {
			const close = source.indexOf("}", cursor + 2);
			if (close === -1) return null;
			cursor = close + 1;
		} else if (source[cursor] === "x") cursor += 3;
		else cursor += 1;
	} else {
		const codePoint = source.codePointAt(cursor);
		if (codePoint === undefined) return null;
		cursor += codePoint > 0xffff ? 2 : 1;
	}
	return source[cursor] === "'" ? cursor + 1 : null;
}

function decodeRustEscape(source, cursor) {
	const escaped = source[cursor];
	const simple = new Map([
		["0", "\0"],
		["t", "\t"],
		["n", "\n"],
		["r", "\r"],
		['"', '"'],
		["'", "'"],
		["\\", "\\"],
	]);
	if (simple.has(escaped)) return { value: simple.get(escaped), next: cursor + 1 };
	if (escaped === "x") {
		const digits = source.slice(cursor + 1, cursor + 3);
		if (!/^[0-9A-Fa-f]{2}$/u.test(digits)) return null;
		return { value: String.fromCodePoint(Number.parseInt(digits, 16)), next: cursor + 3 };
	}
	if (escaped === "u" && source[cursor + 1] === "{") {
		const close = source.indexOf("}", cursor + 2);
		if (close === -1) return null;
		const digits = source.slice(cursor + 2, close).replaceAll("_", "");
		if (!/^[0-9A-Fa-f]{1,6}$/u.test(digits)) return null;
		const codePoint = Number.parseInt(digits, 16);
		if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
		return { value: String.fromCodePoint(codePoint), next: close + 1 };
	}
	if (escaped === "\n" || escaped === "\r") {
		let next = cursor + 1;
		if (escaped === "\r" && source[next] === "\n") next += 1;
		while (source[next] === " " || source[next] === "\t" || source[next] === "\n" || source[next] === "\r") {
			next += 1;
		}
		return { value: "", next };
	}
	return null;
}

function extractRustStrings(source) {
	const strings = [];
	let index = 0;
	while (index < source.length) {
		if (source.startsWith("//", index)) {
			const newline = source.indexOf("\n", index + 2);
			index = newline === -1 ? source.length : newline;
			continue;
		}
		if (source.startsWith("/*", index)) {
			let depth = 1;
			let cursor = index + 2;
			while (cursor < source.length && depth > 0) {
				if (source.startsWith("/*", cursor)) {
					depth += 1;
					cursor += 2;
				} else if (source.startsWith("*/", cursor)) {
					depth -= 1;
					cursor += 2;
				} else cursor += 1;
			}
			index = cursor;
			continue;
		}
		const raw = rawStringStart(source, index);
		if (raw) {
			const terminator = `"${"#".repeat(raw.hashes)}`;
			const found = source.indexOf(terminator, raw.contentStart);
			if (found === -1) break;
			strings.push({ index, end: found + terminator.length, value: source.slice(raw.contentStart, found) });
			index = found + terminator.length;
			continue;
		}
		const quoteIndex = source[index] === '"'
			? index
			: source[index] === "b" && source[index + 1] === '"'
				? index + 1
				: null;
		if (quoteIndex !== null) {
			let cursor = quoteIndex + 1;
			let value = "";
			let valid = true;
			while (cursor < source.length) {
				if (source[cursor] === '"') {
					cursor += 1;
					break;
				}
				if (source[cursor] === "\\") {
					const decoded = decodeRustEscape(source, cursor + 1);
					if (!decoded) {
						valid = false;
						cursor += 2;
					} else {
						value += decoded.value;
						cursor = decoded.next;
					}
					continue;
				}
				const codePoint = source.codePointAt(cursor);
				if (codePoint === undefined) break;
				value += String.fromCodePoint(codePoint);
				cursor += codePoint > 0xffff ? 2 : 1;
			}
			if (valid && source[cursor - 1] === '"') strings.push({ index, end: cursor, value });
			index = cursor;
			continue;
		}
		if (source[index] === "'") {
			const end = charLiteralEnd(source, index);
			if (end !== null) {
				index = end;
				continue;
			}
		}
		index += 1;
	}
	return strings;
}

function functionRanges(source) {
	const ranges = [];
	const matcher = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		const semicolon = source.indexOf(";", matcher.lastIndex);
		const brace = source.indexOf("{", matcher.lastIndex);
		if (brace === -1 || (semicolon !== -1 && semicolon < brace)) continue;
		ranges.push({ name: match[1], start: match.index, end: matchingBraceEnd(source, brace) });
	}
	return ranges.sort((a, b) => a.start - b.start || b.end - a.end);
}

function functionAt(ranges, index) {
	let selected = null;
	for (const range of ranges) {
		if (range.start <= index && index < range.end && (!selected || range.start >= selected.start)) {
			selected = range;
		}
	}
	return selected?.name ?? "<module>";
}

function lineAt(source, index) {
	let line = 1;
	for (let cursor = 0; cursor < index; cursor += 1) {
		if (source[cursor] === "\n") line += 1;
	}
	return line;
}

function lineAnchor(source, index) {
	const start = source.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
	const newline = source.indexOf("\n", index);
	const end = newline === -1 ? source.length : newline;
	return source.slice(start, end).replace(/\s+/gu, " ").trim().slice(0, 320);
}

function digest(value) {
	return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function previousCode(source, index, maxLength = 160) {
	return source.slice(Math.max(0, index - maxLength), index);
}

function isGenericAllowPrefix(sanitized, literal) {
	if (literal.value !== "allow") return false;
	return /\.\s*starts_with\s*\(\s*$/u.test(previousCode(sanitized, literal.index));
}

function isEnvironmentBypass(sanitized, literal) {
	if (literal.value !== ENVIRONMENT_BYPASS) return false;
	return /\b(?:std\s*::\s*)?env\s*::\s*var(?:_os)?\s*\(\s*$/u.test(previousCode(sanitized, literal.index));
}

function identifierFindings(source) {
	const findings = [];
	const matcher = /\b[A-Za-z_][A-Za-z0-9_]*\b/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		const symbol = match[0];
		let kind = null;
		if (GRANT_CONSTANTS.has(symbol)) kind = "caller-grant-constant";
		else if (GRANT_FIELDS.has(symbol)) {
			let cursor = matcher.lastIndex;
			while (/\s/u.test(source[cursor] ?? "")) cursor += 1;
			kind = source[cursor] === "(" ? "caller-grant-parser" : "caller-grant-field";
		} else if (GRANT_PARSERS.has(symbol)) kind = "caller-grant-parser";
		if (kind) findings.push({ kind, index: match.index, symbol });
	}
	return findings;
}

function findingId(kind, file, functionName, anchor, ordinal) {
	return `${kind}:${file}:${functionName}:${digest(anchor)}:${ordinal}`;
}

export function scanApprovalAuthority(repoRoot) {
	const raw = [];
	const files = walkProductionRustFiles(repoRoot);
	for (const file of files) {
		const original = fs.readFileSync(file.absolute, "utf8");
		const withoutTests = blankCfgTestItemsPreservingStrings(original);
		const sanitized = sanitizeRustSource(withoutTests);
		const ranges = functionRanges(sanitized);
		for (const finding of identifierFindings(sanitized)) {
			raw.push({
				...finding,
				file: file.relative,
				function: functionAt(ranges, finding.index),
				line: lineAt(original, finding.index),
				anchor: lineAnchor(original, finding.index),
			});
		}
		for (const literal of extractRustStrings(withoutTests)) {
			let kind = null;
			if (isAllowAuthorityKey(literal.value)) kind = "caller-grant-key";
			else if (isEnvironmentBypass(sanitized, literal)) kind = "environment-approval-bypass";
			else if (isGenericAllowPrefix(sanitized, literal)) kind = "generic-allow-prefix";
			if (!kind) continue;
			raw.push({
				kind,
				index: literal.index,
				value: literal.value,
				file: file.relative,
				function: functionAt(ranges, literal.index),
				line: lineAt(original, literal.index),
				anchor: lineAnchor(original, literal.index),
			});
		}
	}
	raw.sort((a, b) =>
		compareStrings(a.file, b.file) ||
		a.index - b.index ||
		compareStrings(a.kind, b.kind) ||
		compareStrings(a.symbol ?? a.value ?? "", b.symbol ?? b.value ?? ""),
	);
	const ordinals = new Map();
	const findings = raw.map(({ index: _index, ...finding }) => {
		const base = `${finding.kind}:${finding.file}:${finding.function}:${digest(finding.anchor)}`;
		const ordinal = ordinals.get(base) ?? 0;
		ordinals.set(base, ordinal + 1);
		return {
			id: findingId(finding.kind, finding.file, finding.function, finding.anchor, ordinal),
			...finding,
		};
	});
	const byKind = {};
	for (const kind of [...new Set(findings.map((finding) => finding.kind))].sort(compareStrings)) {
		byKind[kind] = findings.filter((finding) => finding.kind === kind).length;
	}
	return {
		schema: "mcpace.approvalAuthorityScan.v1",
		summary: {
			files: files.length,
			findings: findings.length,
			byKind,
		},
		findings,
	};
}

function validateBaseline(baseline) {
	const errors = [];
	if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
		return [{ code: "invalid-baseline", detail: "baseline must be an object" }];
	}
	if (baseline.schema !== BASELINE_SCHEMA) {
		errors.push({ code: "invalid-schema", detail: `expected ${BASELINE_SCHEMA}` });
	}
	if (!Array.isArray(baseline.entries)) {
		errors.push({ code: "invalid-entries", detail: "entries must be an array" });
		return errors;
	}
	const ids = new Set();
	for (let index = 0; index < baseline.entries.length; index += 1) {
		const entry = baseline.entries[index];
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			errors.push({ code: "invalid-entry", index });
			continue;
		}
		if (typeof entry.id !== "string" || entry.id.length === 0) errors.push({ code: "invalid-id", index });
		else if (ids.has(entry.id)) errors.push({ code: "duplicate-id", index, id: entry.id });
		else ids.add(entry.id);
		if (!FINDING_KINDS.has(entry.kind)) errors.push({ code: "invalid-kind", index, id: entry.id ?? null });
		if (typeof entry.file !== "string" || entry.file.length === 0) errors.push({ code: "invalid-file", index, id: entry.id ?? null });
		if (typeof entry.function !== "string" || entry.function.length === 0) errors.push({ code: "invalid-function", index, id: entry.id ?? null });
		if (entry.symbol !== null && typeof entry.symbol !== "string") errors.push({ code: "invalid-symbol", index, id: entry.id ?? null });
		if (entry.value !== null && typeof entry.value !== "string") errors.push({ code: "invalid-value", index, id: entry.id ?? null });
		if (!ALLOWED_DISPOSITIONS.has(entry.disposition)) errors.push({ code: "invalid-disposition", index, id: entry.id ?? null });
		if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) errors.push({ code: "empty-reason", index, id: entry.id ?? null });
		if (
			typeof entry.id === "string" &&
			typeof entry.kind === "string" &&
			typeof entry.file === "string" &&
			typeof entry.function === "string" &&
			!entry.id.startsWith(`${entry.kind}:${entry.file}:${entry.function}:`)
		) {
			errors.push({ code: "metadata-drift", index, id: entry.id, detail: "id/file/function/kind disagree" });
		}
	}
	return errors;
}

function metadataMatches(actual, entry) {
	return actual.kind === entry.kind &&
		actual.file === entry.file &&
		actual.function === entry.function &&
		(actual.symbol ?? null) === entry.symbol &&
		(actual.value ?? null) === entry.value;
}

export function compareApprovalAuthorityBaseline(scan, baseline) {
	const baselineErrors = validateBaseline(baseline);
	const entries = Array.isArray(baseline?.entries) ? baseline.entries : [];
	const baselineById = new Map();
	for (const entry of entries) {
		if (entry && typeof entry.id === "string" && !baselineById.has(entry.id)) baselineById.set(entry.id, entry);
	}
	const actualById = new Map(scan.findings.map((finding) => [finding.id, finding]));
	const unexpected = scan.findings.filter((finding) => !baselineById.has(finding.id));
	const stale = entries.filter((entry) => entry && typeof entry.id === "string" && !actualById.has(entry.id));
	for (const finding of scan.findings) {
		const entry = baselineById.get(finding.id);
		if (entry && !metadataMatches(finding, entry)) {
			baselineErrors.push({ code: "metadata-drift", id: finding.id, detail: "baseline metadata differs from scan" });
		}
	}
	const findings = scan.findings.map((finding) => {
		const entry = baselineById.get(finding.id);
		return entry ? { ...finding, disposition: entry.disposition, reason: entry.reason } : finding;
	});
	const remainingRuntimeDebt = findings.filter((finding) => finding.disposition === "runtime-debt").length;
	const status = baselineErrors.length === 0 && unexpected.length === 0 && stale.length === 0 ? "pass" : "fail";
	return {
		schema: "mcpace.approvalAuthorityAudit.v1",
		status,
		closureStatus: status === "pass" && remainingRuntimeDebt === 0 ? "closed" : "open",
		remainingRuntimeDebt,
		summary: {
			...scan.summary,
			baselineEntries: entries.length,
			unexpected: unexpected.length,
			stale: stale.length,
			baselineErrors: baselineErrors.length,
			remainingRuntimeDebt,
		},
		findings,
		unexpected,
		stale,
		baselineErrors,
	};
}
