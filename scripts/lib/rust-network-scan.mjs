import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BASELINE_SCHEMA = "mcpace.networkBoundaryBaseline.v1";
const ALLOWED_DISPOSITIONS = new Set(["owned-boundary", "runtime-debt"]);

const OCCURRENCE_PATTERNS = Object.freeze([
	{
		kind: "dns-resolution",
		priority: 20,
		regex: /\.\s*to_socket_addrs\s*\(|\b(?:tokio\s*::\s*net\s*::\s*)?lookup_host\s*\(/gu,
	},
	{
		kind: "tcp-connect",
		priority: 30,
		regex: /\b(?:(?:std|tokio)\s*::\s*net\s*::\s*)?TcpStream\s*::\s*connect(?:_timeout)?\s*\(/gu,
	},
	{
		kind: "udp-connect",
		priority: 40,
		regex: /\b(?:(?:std|tokio)\s*::\s*net\s*::\s*)?UdpSocket\s*::\s*connect\s*\(/gu,
	},
	{
		kind: "ureq-request-dispatch",
		priority: 50,
		regex: /\bureq\s*::\s*(?:get|post|put|delete|patch|request)\s*\(/gu,
		emitsRawAuthority: true,
	},
	{
		kind: "reqwest-request-dispatch",
		priority: 50,
		regex: /\breqwest\s*::\s*get\s*\(/gu,
		emitsRawAuthority: true,
	},
]);

function normalize(relativePath) {
	return relativePath.split(path.sep).join("/");
}

function replacePreservingNewlines(chars, start, end) {
	for (let index = start; index < end; index += 1) {
		if (chars[index] !== "\n" && chars[index] !== "\r") chars[index] = " ";
	}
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
	return { contentStart: cursor + 1, hashes, prefixEnd: cursor + 1 };
}

function charLiteralEnd(source, index) {
	let cursor = index + 1;
	if (cursor >= source.length || source[cursor] === "\n" || source[cursor] === "\r") {
		return null;
	}
	if (source[cursor] === "\\") {
		cursor += 1;
		if (source[cursor] === "u" && source[cursor + 1] === "{") {
			const close = source.indexOf("}", cursor + 2);
			if (close === -1) return null;
			cursor = close + 1;
		} else if (source[cursor] === "x") {
			cursor += 3;
		} else cursor += 1;
	} else {
		const codePoint = source.codePointAt(cursor);
		if (codePoint === undefined) return null;
		cursor += codePoint > 0xffff ? 2 : 1;
	}
	return source[cursor] === "'" ? cursor + 1 : null;
}

export function sanitizeRustSource(source) {
	const chars = [...source];
	let index = 0;
	while (index < source.length) {
		if (source.startsWith("//", index)) {
			let end = source.indexOf("\n", index + 2);
			if (end === -1) end = source.length;
			replacePreservingNewlines(chars, index, end);
			index = end;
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
			replacePreservingNewlines(chars, index, cursor);
			index = cursor;
			continue;
		}

		const raw = rawStringStart(source, index);
		if (raw) {
			const terminator = `"${"#".repeat(raw.hashes)}`;
			const found = source.indexOf(terminator, raw.contentStart);
			const end = found === -1 ? source.length : found + terminator.length;
			replacePreservingNewlines(chars, index, end);
			index = end;
			continue;
		}

		const stringPrefix =
			source[index] === '"'
				? index
				: source[index] === "b" && source[index + 1] === '"'
					? index + 1
					: null;
		if (stringPrefix !== null) {
			let cursor = stringPrefix + 1;
			while (cursor < source.length) {
				if (source[cursor] === "\\") cursor += 2;
				else if (source[cursor] === '"') {
					cursor += 1;
					break;
				} else cursor += 1;
			}
			replacePreservingNewlines(chars, index, cursor);
			index = cursor;
			continue;
		}

		if (source[index] === "'") {
			const end = charLiteralEnd(source, index);
			if (end !== null) {
				replacePreservingNewlines(chars, index, end);
				index = end;
				continue;
			}
		}
		index += 1;
	}
	return chars.join("");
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

function matchingDelimiterEnd(source, openIndex, open, close) {
	let depth = 0;
	for (let index = openIndex; index < source.length; index += 1) {
		if (source[index] === open) depth += 1;
		else if (source[index] === close) {
			depth -= 1;
			if (depth === 0) return index + 1;
		}
	}
	return source.length;
}

function attributeAt(source, start) {
	let cursor = start;
	if (source[cursor] !== "#") return null;
	cursor += 1;
	while (/\s/u.test(source[cursor] ?? "")) cursor += 1;
	if (source[cursor] !== "[") return null;
	const end = matchingDelimiterEnd(source, cursor, "[", "]");
	return {
		start,
		end,
		body: source.slice(cursor + 1, Math.max(cursor + 1, end - 1)).replace(/\s+/gu, " ").trim(),
	};
}

function testOnlyAttribute(body) {
	if (/^(?:(?:tokio|async_std)\s*::\s*)?test(?:\s*\([^]*\))?$/u.test(body)) return true;
	const cfg = body.match(/^cfg\s*\(([^]*)\)$/u);
	return cfg !== null && /(?:^|[^A-Za-z0-9_])test(?:[^A-Za-z0-9_]|$)/u.test(cfg[1]);
}

function attributedItemEnd(source, attributeEnd) {
	let cursor = attributeEnd;
	while (true) {
		while (/\s/u.test(source[cursor] ?? "")) cursor += 1;
		const attribute = attributeAt(source, cursor);
		if (!attribute) break;
		cursor = attribute.end;
	}
	const semicolon = source.indexOf(";", cursor);
	const brace = source.indexOf("{", cursor);
	if (semicolon !== -1 && (brace === -1 || semicolon < brace)) return semicolon + 1;
	if (brace !== -1) return matchingBraceEnd(source, brace);
	return source.length;
}

export function stripCfgTestItems(source) {
	const chars = [...source];
	for (let index = 0; index < source.length; index += 1) {
		if (source[index] !== "#") continue;
		const attribute = attributeAt(source, index);
		if (!attribute || !testOnlyAttribute(attribute.body)) continue;
		const end = attributedItemEnd(source, attribute.end);
		replacePreservingNewlines(chars, attribute.start, end);
		index = end - 1;
	}
	return chars.join("");
}

function walkRustFiles(root) {
	const srcRoot = path.join(root, "src");
	if (!fs.existsSync(srcRoot)) return [];
	const files = [];
	function visit(directory, segments) {
		const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
			left.name.localeCompare(right.name),
		);
		for (const entry of entries) {
			const absolute = path.join(directory, entry.name);
			const nextSegments = [...segments, entry.name];
			if (entry.isSymbolicLink()) {
				throw new Error(`network boundary scan refuses symlink ${normalize(path.relative(root, absolute))}`);
			}
			if (entry.isDirectory()) {
				if (entry.name === "tests") continue;
				visit(absolute, nextSegments);
				continue;
			}
			if (
				!entry.isFile() ||
				!entry.name.endsWith(".rs") ||
				entry.name === "tests.rs" ||
				entry.name.endsWith("_tests.rs")
			) continue;
			files.push({ absolute, relative: normalize(path.relative(root, absolute)) });
		}
	}
	visit(srcRoot, ["src"]);
	return files.sort((left, right) => left.relative.localeCompare(right.relative));
}

function functionAt(source, index) {
	const prefix = source.slice(0, index);
	const matcher = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};]*>)?\s*\(/gu;
	let name = "<module>";
	let match;
	while ((match = matcher.exec(prefix)) !== null) name = match[1];
	return name;
}

function statementAnchor(source, index, matchText) {
	const relativeOpen = matchText.lastIndexOf("(");
	if (relativeOpen === -1) return matchText.replace(/\s+/gu, " ").trim();
	const open = index + relativeOpen;
	let depth = 0;
	let end = open + 1;
	for (let cursor = open; cursor < source.length; cursor += 1) {
		if (source[cursor] === "(") depth += 1;
		else if (source[cursor] === ")") {
			depth -= 1;
			if (depth === 0) {
				end = cursor + 1;
				break;
			}
		}
	}
	return source.slice(index, end).replace(/\s+/gu, " ").trim().slice(0, 320);
}

function lineAt(source, index) {
	let line = 1;
	for (let cursor = 0; cursor < index; cursor += 1) {
		if (source[cursor] === "\n") line += 1;
	}
	return line;
}

function findingBaseId(kind, file, functionName, anchor) {
	const digest = crypto.createHash("sha256").update(anchor).digest("hex").slice(0, 16);
	return `${kind}:${file}:${functionName}:${digest}`;
}

function collectMatches(regex, source, select) {
	const values = new Set();
	regex.lastIndex = 0;
	let match;
	while ((match = regex.exec(source)) !== null) {
		const value = select(match);
		if (value) values.add(value);
	}
	return values;
}

function compactRustPath(value) {
	return value.replace(/\s+/gu, "");
}

function importedClientTypeNames(source, kind) {
	const names = new Set();
	if (kind === "ureq") {
		names.add("ureq::Agent");
		const direct = /\buse\s+ureq\s*::\s*Agent(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
		let match;
		while ((match = direct.exec(source)) !== null) names.add(match[1] ?? "Agent");
	} else {
		names.add("reqwest::Client");
		names.add("reqwest::blocking::Client");
		const direct = /\buse\s+reqwest\s*::\s*(?:blocking\s*::\s*)?Client(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
		let match;
		while ((match = direct.exec(source)) !== null) names.add(match[1] ?? "Client");
	}
	return names;
}

function textContainsRustPath(text, expectedPath) {
	const compact = compactRustPath(text);
	let offset = 0;
	while (offset <= compact.length - expectedPath.length) {
		const index = compact.indexOf(expectedPath, offset);
		if (index === -1) return false;
		const before = compact[index - 1] ?? "";
		const after = compact[index + expectedPath.length] ?? "";
		if (!/[A-Za-z0-9_:]/u.test(before) && !/[A-Za-z0-9_:]/u.test(after)) return true;
		offset = index + 1;
	}
	return false;
}

function textMatchesAnyClientType(text, typeNames) {
	for (const typeName of typeNames) {
		if (textContainsRustPath(text, typeName)) return true;
	}
	return false;
}

function discoverReturnedClientFactories(source, typeNames) {
	const matcher = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};]*>)?\s*\([^;{}]*\)\s*->\s*([^\n{;]{1,180})/gu;
	return collectMatches(matcher, source, (match) =>
		textMatchesAnyClientType(match[2], typeNames) ? match[1] : null,
	);
}

function discoverClientVariables(source, kind) {
	const typeNames = importedClientTypeNames(source, kind);
	const variables = collectMatches(
		/\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^,;)\n]{1,160})/gu,
		source,
		(match) => textMatchesAnyClientType(match[2], typeNames) ? match[1] : null,
	);

	if (kind === "ureq") {
		const constructors = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;]+)?=\s*[^;]{0,700}?\.\s*new_agent\s*\(/gu;
		for (const variable of collectMatches(constructors, source, (match) => match[1])) {
			variables.add(variable);
		}
	} else {
		const constructors = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;]+)?=\s*[^;]{0,700}?reqwest\s*::\s*(?:blocking\s*::\s*)?Client\s*::/gu;
		for (const variable of collectMatches(constructors, source, (match) => match[1])) {
			variables.add(variable);
		}
	}

	const factories = discoverReturnedClientFactories(source, typeNames);
	const assignments = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu;
	assignments.lastIndex = 0;
	let assignment;
	while ((assignment = assignments.exec(source)) !== null) {
		if (factories.has(assignment[2])) variables.add(assignment[1]);
	}

	let changed = true;
	const aliases = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;]+)?=\s*&?\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*clone\s*\(\s*\))?\s*;/gu;
	while (changed) {
		changed = false;
		aliases.lastIndex = 0;
		let alias;
		while ((alias = aliases.exec(source)) !== null) {
			if (variables.has(alias[2]) && !variables.has(alias[1])) {
				variables.add(alias[1]);
				changed = true;
			}
		}
	}
	return { typeNames, variables };
}

const CLIENT_CONSTRUCTION_PATTERN = /\b((?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*[A-Za-z_][A-Za-z0-9_]*)\s*::\s*config_builder\s*\(/gu;
const CLIENT_REQUEST_PATTERN = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:get|post|put|delete|patch|request)\s*\(/gu;

function discoveredClientPatterns(source) {
	const metadata = new Map([
		["ureq", discoverClientVariables(source, "ureq")],
		["reqwest", discoverClientVariables(source, "reqwest")],
	]);
	const occurrences = [];

	CLIENT_CONSTRUCTION_PATTERN.lastIndex = 0;
	let construction;
	while ((construction = CLIENT_CONSTRUCTION_PATTERN.exec(source)) !== null) {
		if (!textMatchesAnyClientType(construction[1], metadata.get("ureq").typeNames)) continue;
		occurrences.push({
			kind: "ureq-agent-construction",
			priority: 10,
			index: construction.index,
			matchText: construction[0],
			emitsRawAuthority: false,
		});
	}

	CLIENT_REQUEST_PATTERN.lastIndex = 0;
	let request;
	while ((request = CLIENT_REQUEST_PATTERN.exec(source)) !== null) {
		for (const [kind, details] of metadata) {
			if (!details.variables.has(request[1])) continue;
			occurrences.push({
				kind: `${kind}-request-dispatch`,
				priority: 50,
				index: request.index,
				matchText: request[0],
				emitsRawAuthority: true,
			});
		}
	}
	return occurrences;
}

export function scanRustNetworkBoundaries(repoRoot) {
	const rawFindings = [];
	for (const file of walkRustFiles(repoRoot)) {
		const original = fs.readFileSync(file.absolute, "utf8");
		const sanitized = stripCfgTestItems(sanitizeRustSource(original));
		const occurrences = [...discoveredClientPatterns(sanitized)];
		for (const pattern of OCCURRENCE_PATTERNS) {
			pattern.regex.lastIndex = 0;
			let match;
			while ((match = pattern.regex.exec(sanitized)) !== null) {
				occurrences.push({
					kind: pattern.kind,
					priority: pattern.priority,
					index: match.index,
					matchText: match[0],
					emitsRawAuthority: pattern.emitsRawAuthority === true,
				});
			}
		}
		for (const occurrence of occurrences) {
			const functionName = functionAt(sanitized, occurrence.index);
			const anchor = statementAnchor(sanitized, occurrence.index, occurrence.matchText);
			rawFindings.push({
				kind: occurrence.kind,
				file: file.relative,
				function: functionName,
				line: lineAt(sanitized, occurrence.index),
				index: occurrence.index,
				priority: occurrence.priority,
				anchor,
			});
			if (occurrence.emitsRawAuthority) {
				rawFindings.push({
					kind: "raw-authority-dispatch",
					file: file.relative,
					function: functionName,
					line: lineAt(sanitized, occurrence.index),
					index: occurrence.index,
					priority: occurrence.priority + 1,
					anchor,
				});
			}
		}
	}

	rawFindings.sort(
		(left, right) =>
			left.file.localeCompare(right.file) ||
			left.index - right.index ||
			left.priority - right.priority ||
			left.kind.localeCompare(right.kind),
	);
	const ordinals = new Map();
	return rawFindings.map(({ index: _index, priority: _priority, ...finding }) => {
		const base = findingBaseId(finding.kind, finding.file, finding.function, finding.anchor);
		const ordinal = (ordinals.get(base) ?? 0) + 1;
		ordinals.set(base, ordinal);
		return Object.freeze({ ...finding, id: `${base}:${ordinal}` });
	});
}

function baselineError(code, detail, entryIndex = null, id = null) {
	return { code, detail, ...(entryIndex === null ? {} : { entryIndex }), ...(id ? { id } : {}) };
}

export function compareNetworkBoundaryBaseline(findings, baseline) {
	const baselineErrors = [];
	if (baseline?.schema !== BASELINE_SCHEMA) {
		baselineErrors.push(
			baselineError(
				"INVALID_BASELINE_SCHEMA",
				`expected ${BASELINE_SCHEMA}, received ${JSON.stringify(baseline?.schema)}`,
			),
		);
	}
	const entries = Array.isArray(baseline?.entries) ? baseline.entries : [];
	if (!Array.isArray(baseline?.entries)) {
		baselineErrors.push(baselineError("INVALID_BASELINE_ENTRIES", "baseline entries must be an array"));
	}
	const byId = new Map();
	for (const [index, entry] of entries.entries()) {
		if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || entry.id.length === 0) {
			baselineErrors.push(baselineError("INVALID_BASELINE_ID", "baseline id must be a non-empty string", index));
			continue;
		}
		if (byId.has(entry.id)) {
			baselineErrors.push(
				baselineError("DUPLICATE_BASELINE_ID", `duplicate baseline id ${entry.id}`, index, entry.id),
			);
		} else byId.set(entry.id, entry);
		if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
			baselineErrors.push(baselineError("EMPTY_REASON", `baseline ${entry.id} needs a reason`, index, entry.id));
		}
		if (!ALLOWED_DISPOSITIONS.has(entry.disposition)) {
			baselineErrors.push(
				baselineError(
					"INVALID_DISPOSITION",
					`baseline ${entry.id} has invalid disposition ${JSON.stringify(entry.disposition)}`,
					index,
					entry.id,
				),
			);
		}
	}

	const findingById = new Map(findings.map((finding) => [finding.id, finding]));
	const unexpected = findings.filter((finding) => !byId.has(finding.id));
	const stale = entries.filter((entry) => typeof entry?.id === "string" && !findingById.has(entry.id));
	for (const entry of entries) {
		const finding = findingById.get(entry?.id);
		if (!finding) continue;
		if (entry.kind !== finding.kind || entry.file !== finding.file) {
			baselineErrors.push(
				baselineError(
					"BASELINE_METADATA_MISMATCH",
					`baseline ${entry.id} metadata does not match the scanned occurrence`,
					entries.indexOf(entry),
					entry.id,
				),
			);
		}
	}

	const enrichedFindings = findings.map((finding) => {
		const entry = byId.get(finding.id);
		return {
			...finding,
			disposition: entry?.disposition ?? null,
			reason: typeof entry?.reason === "string" ? entry.reason : null,
		};
	});
	const remainingRuntimeDebt = enrichedFindings.filter(
		(finding) => finding.disposition === "runtime-debt",
	).length;
	const failed = unexpected.length > 0 || stale.length > 0 || baselineErrors.length > 0;
	return {
		status: failed ? "fail" : "pass",
		closureStatus: !failed && remainingRuntimeDebt === 0 ? "closed" : "open",
		findings: enrichedFindings,
		unexpected,
		stale,
		baselineErrors,
		remainingRuntimeDebt,
		baselineEntries: entries.length,
	};
}

export { BASELINE_SCHEMA as NETWORK_BOUNDARY_BASELINE_SCHEMA };
