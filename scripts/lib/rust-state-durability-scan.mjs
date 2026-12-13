import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	sanitizeRustSource,
	stripCfgTestItems,
} from "./rust-network-scan.mjs";

const BASELINE_SCHEMA = "mcpace.stateDurabilityBaseline.v1";
const SCAN_SCHEMA = "mcpace.stateDurabilityScan.v1";
const AUDIT_SCHEMA = "mcpace.stateDurabilityAudit.v1";
const FINDING_KINDS = Object.freeze([
	"direct-state-write",
	"ignored-file-delete",
	"ownerless-lock-drop",
	"parse-fallback",
	"suppressed-json-read",
]);
const FINDING_KIND_SET = new Set(FINDING_KINDS);
const DELETE_OPERATIONS = Object.freeze(["remove_file", "remove_dir", "remove_dir_all"]);
const WRITE_OPERATIONS = Object.freeze(["write", "rename", "copy"]);
const FS_OPERATIONS = Object.freeze([...DELETE_OPERATIONS, ...WRITE_OPERATIONS]);
const DISPOSITIONS = new Set(["owned-boundary", "reviewed-optional", "runtime-debt"]);
const REVIEWED_OPTIONAL_KINDS = new Set(["parse-fallback", "suppressed-json-read"]);
const BASELINE_ROOT_KEYS = new Set(["entries", "runtimeDebtCeiling", "schema"]);
const BASELINE_KEYS = new Set([
	"disposition",
	"file",
	"function",
	"id",
	"kind",
	"operation",
	"pathClass",
	"reason",
]);
const STATE_IDENTIFIER = /(?:^|_)(?:backup|cache|config|health|lease|manifest|policy|profile|receipt|registry|runtime|session|settings|state)(?:_|$)/iu;
const LOCK_IDENTIFIER = /(?:^|_)(?:guard|lock|mutex)(?:_|$)/iu;
const TRANSIENT_IDENTIFIER = /(?:^|_)(?:log|marker|pid|runner|stop|temp|temporary)(?:_|$)/iu;
const STATE_LITERAL = /(?:\.json\b|backup|cache|config|lease|manifest|policy|profile|receipt|registry|runtime[-_.]?state|session|settings|state)/iu;
const LOCK_LITERAL = /(?:\.lock\b|lock)/iu;
const TRANSIENT_LITERAL = /(?:\.log\b|marker|pid|runner|stop|temp)/iu;

function normalize(relativePath) {
	return relativePath.split(path.sep).join("/");
}

function walkProductionRustFiles(repoRoot) {
	const srcRoot = path.join(repoRoot, "src");
	if (!fs.existsSync(srcRoot)) return [];
	const files = [];
	function visit(directory) {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
			left.name.localeCompare(right.name),
		)) {
			const absolute = path.join(directory, entry.name);
			const relative = normalize(path.relative(repoRoot, absolute));
			if (entry.isSymbolicLink()) {
				throw new Error(`state durability scan refuses symlink ${relative}`);
			}
			if (entry.isDirectory()) {
				if (entry.name === "tests") continue;
				visit(absolute);
				continue;
			}
			if (
				!entry.isFile() ||
				!entry.name.endsWith(".rs") ||
				entry.name === "tests.rs" ||
				entry.name.endsWith("_tests.rs")
			) continue;
			files.push({ absolute, relative });
		}
	}
	visit(srcRoot);
	return files.sort((left, right) => left.relative.localeCompare(right.relative));
}

function matchingDelimiter(source, openIndex, open, close) {
	let depth = 0;
	for (let index = openIndex; index < source.length; index += 1) {
		if (source[index] === open) depth += 1;
		else if (source[index] === close) {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return -1;
}

function functionRanges(source) {
	const ranges = [];
	const matcher = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};]*>)?\s*\(/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		const parametersOpen = source.indexOf("(", match.index);
		const parametersClose = matchingDelimiter(source, parametersOpen, "(", ")");
		if (parametersClose === -1) continue;
		let cursor = parametersClose + 1;
		let bodyOpen = -1;
		while (cursor < source.length) {
			if (source[cursor] === ";") break;
			if (source[cursor] === "{") {
				bodyOpen = cursor;
				break;
			}
			cursor += 1;
		}
		if (bodyOpen === -1) continue;
		const bodyClose = matchingDelimiter(source, bodyOpen, "{", "}");
		if (bodyClose === -1) continue;
		const header = source.slice(match.index, bodyOpen);
		ranges.push({
			name: match[1],
			start: match.index,
			bodyOpen,
			bodyClose,
			end: bodyClose + 1,
			returnsOption: /->\s*(?:(?:std|core)\s*::\s*option\s*::\s*)?Option\s*</gu.test(header),
		});
		matcher.lastIndex = Math.max(matcher.lastIndex, bodyOpen + 1);
	}
	return ranges;
}

function dropImplRanges(source) {
	const ranges = [];
	const matcher = /\bimpl\s+(?:<[^>{}]*>\s*)?Drop\s+for\s+[^;{]+\{/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		const bodyOpen = source.indexOf("{", match.index);
		const bodyClose = matchingDelimiter(source, bodyOpen, "{", "}");
		if (bodyClose === -1) continue;
		ranges.push({ start: match.index, end: bodyClose + 1, bodyOpen, bodyClose });
		matcher.lastIndex = bodyClose + 1;
	}
	return ranges;
}

function containingFunction(ranges, index) {
	const candidates = ranges.filter((range) => range.bodyOpen < index && index < range.bodyClose);
	if (candidates.length === 0) return null;
	return candidates.sort((left, right) => (left.end - left.start) - (right.end - right.start))[0];
}

function containingDrop(ranges, index) {
	return ranges.find((range) => range.start <= index && index < range.end) ?? null;
}

function lineAt(source, index) {
	let line = 1;
	for (let cursor = 0; cursor < index; cursor += 1) {
		if (source[cursor] === "\n") line += 1;
	}
	return line;
}

function callBounds(source, index) {
	const open = source.indexOf("(", index);
	if (open === -1) return null;
	const close = matchingDelimiter(source, open, "(", ")");
	return close === -1 ? null : { open, close };
}

function statementBounds(source, index) {
	let start = index;
	while (start > 0 && !";{}".includes(source[start - 1])) start -= 1;
	let parens = 0;
	let brackets = 0;
	let braces = 0;
	for (let cursor = start; cursor < index; cursor += 1) {
		const char = source[cursor];
		if (char === "(") parens += 1;
		else if (char === ")") parens -= 1;
		else if (char === "[") brackets += 1;
		else if (char === "]") brackets -= 1;
		else if (char === "{") braces += 1;
		else if (char === "}") braces -= 1;
	}
	let end = index;
	for (; end < source.length; end += 1) {
		const char = source[end];
		if (char === "(") parens += 1;
		else if (char === ")") parens -= 1;
		else if (char === "[") brackets += 1;
		else if (char === "]") brackets -= 1;
		else if (char === "{") braces += 1;
		else if (char === "}") {
			if (braces === 0 && parens === 0 && brackets === 0) break;
			braces -= 1;
		} else if (char === ";" && parens === 0 && brackets === 0 && braces === 0) {
			end += 1;
			break;
		}
	}
	return { start, end };
}

function statementAt(source, index) {
	const bounds = statementBounds(source, index);
	return {
		bounds,
		callIndex: index,
		text: source.slice(bounds.start, bounds.end),
	};
}

function normalizedAnchor(source, bounds) {
	return source.slice(bounds.start, bounds.end).replace(/\s+/gu, " ").trim().slice(0, 480);
}

function digest(value) {
	return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function splitUseGroup(contents) {
	const values = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < contents.length; index += 1) {
		if (contents[index] === "{") depth += 1;
		else if (contents[index] === "}") depth -= 1;
		else if (contents[index] === "," && depth === 0) {
			values.push(contents.slice(start, index));
			start = index + 1;
		}
	}
	values.push(contents.slice(start));
	return values;
}

function importedReadAliases(source) {
	const aliases = new Set(["read_json_file"]);
	let match;
	const direct = /\buse\s+(?:crate\s*::\s*)?json_helpers\s*::\s*read_json_file(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
	while ((match = direct.exec(source)) !== null) aliases.add(match[1] ?? "read_json_file");
	const grouped = /\buse\s+(?:crate\s*::\s*)?json_helpers\s*::\s*\{([^}]*)\}\s*;/gu;
	while ((match = grouped.exec(source)) !== null) {
		for (const item of splitUseGroup(match[1])) {
			const parsed = item.trim().match(/^read_json_file(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/u);
			if (parsed) aliases.add(parsed[1] ?? "read_json_file");
		}
	}
	return aliases;
}

function importedParseAliases(source) {
	const aliases = new Map();
	const direct = /\buse\s+serde_json\s*::\s*(from_slice|from_str|from_reader)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
	let match;
	while ((match = direct.exec(source)) !== null) aliases.set(match[2] ?? match[1], match[1]);
	const grouped = /\buse\s+serde_json\s*::\s*\{([^}]*)\}\s*;/gu;
	while ((match = grouped.exec(source)) !== null) {
		for (const item of splitUseGroup(match[1])) {
			const parsed = item.trim().match(/^(from_slice|from_str|from_reader)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/u);
			if (parsed) aliases.set(parsed[2] ?? parsed[1], parsed[1]);
		}
	}
	return aliases;
}

function localFunctionAliases(source, functions, imports) {
	const values = {
		read: [],
		parse: [],
		...Object.fromEntries(FS_OPERATIONS.map((operation) => [operation, []])),
	};
	const readAliases = importedReadAliases(source);
	const parseAliases = importedParseAliases(source);
	const matcher = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:[^=;]+)?\s*=\s*([^;]+);/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		const fn = containingFunction(functions, match.index);
		if (!fn) continue;
		const alias = match[1];
		const expression = match[2].replace(/\s+/gu, "");
		const descriptor = {
			alias,
			definitionEnd: match.index + match[0].length,
			functionStart: fn.bodyOpen,
			functionEnd: fn.bodyClose,
		};
		if (
			/^(?:crate::)?json_helpers::read_json_file$/u.test(expression) ||
			readAliases.has(expression)
		) {
			values.read.push(descriptor);
			continue;
		}
		const parse = expression.match(/^serde_json::(from_slice|from_str|from_reader)$/u);
		if (parse || parseAliases.has(expression)) {
			values.parse.push({ ...descriptor, parser: parse?.[1] ?? parseAliases.get(expression) });
			continue;
		}
		for (const operation of FS_OPERATIONS) {
			const qualified = expression === `std::fs::${operation}`;
			const moduleQualified = [...imports.moduleAliases]
				.some((moduleAlias) => expression === `${moduleAlias}::${operation}`);
			const imported = imports.functionAliases[operation].has(expression);
			if (qualified || moduleQualified || imported) values[operation].push(descriptor);
		}
	}
	return values;
}

function collectScopedAliasCalls(source, descriptors, functions) {
	if (descriptors.length === 0) return [];
	const names = new Set(descriptors.map((descriptor) => descriptor.alias));
	return collectAliasCalls(source, names).filter((call) => {
		const fn = containingFunction(functions, call.index);
		return fn !== null && descriptors.some((descriptor) =>
			descriptor.alias === call.symbol &&
			call.index >= descriptor.definitionEnd &&
			fn.bodyOpen === descriptor.functionStart &&
			fn.bodyClose === descriptor.functionEnd,
		);
	});
}

function fsImports(source) {
	const moduleAliases = new Set(["fs"]);
	const functionAliases = Object.fromEntries(
		FS_OPERATIONS.map((operation) => [operation, new Set([operation])]),
	);
	const typeAliases = {
		File: new Set(["File"]),
		OpenOptions: new Set(["OpenOptions"]),
	};
	let match;
	const moduleUse = /\buse\s+std\s*::\s*fs(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
	while ((match = moduleUse.exec(source)) !== null) moduleAliases.add(match[1] ?? "fs");
	const direct = /\buse\s+std\s*::\s*fs\s*::\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
	while ((match = direct.exec(source)) !== null) {
		const name = match[1];
		const alias = match[2] ?? name;
		if (functionAliases[name]) functionAliases[name].add(alias);
		if (typeAliases[name]) typeAliases[name].add(alias);
	}
	const grouped = /\buse\s+std\s*::\s*fs\s*::\s*\{([^}]*)\}\s*;/gu;
	while ((match = grouped.exec(source)) !== null) {
		for (const rawItem of splitUseGroup(match[1])) {
			const item = rawItem.trim();
			const selfItem = item.match(/^self(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/u);
			if (selfItem) {
				moduleAliases.add(selfItem[1] ?? "fs");
				continue;
			}
			const parsed = item.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/u);
			if (!parsed) continue;
			const name = parsed[1];
			const alias = parsed[2] ?? name;
			if (functionAliases[name]) functionAliases[name].add(alias);
			if (typeAliases[name]) typeAliases[name].add(alias);
		}
	}
	return { moduleAliases, functionAliases, typeAliases };
}

function isFunctionDefinition(source, index) {
	return /\bfn\s*$/u.test(source.slice(Math.max(0, index - 32), index));
}

function collectAliasCalls(source, aliases) {
	const values = [];
	const matcher = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		if (!aliases.has(match[1]) || isFunctionDefinition(source, match.index)) continue;
		let previous = match.index - 1;
		while (previous >= 0 && /\s/u.test(source[previous])) previous -= 1;
		if (source[previous] === "." || source[previous] === ":") continue;
		values.push({ index: match.index, symbol: match[1] });
	}
	return values;
}

function collectReadCalls(source, localAliases, functions) {
	const byIndex = new Map();
	const qualified = /\b(?:crate\s*::\s*)?json_helpers\s*::\s*read_json_file\s*\(/gu;
	let match;
	while ((match = qualified.exec(source)) !== null) byIndex.set(match.index, { index: match.index });
	for (const value of collectAliasCalls(source, importedReadAliases(source))) byIndex.set(value.index, value);
	for (const value of collectScopedAliasCalls(source, localAliases, functions)) byIndex.set(value.index, value);
	return [...byIndex.values()].sort((left, right) => left.index - right.index);
}

function collectParseCalls(source, localAliases, functions) {
	const byIndex = new Map();
	const qualified = /\bserde_json\s*::\s*(from_slice|from_str|from_reader)\s*\(/gu;
	let match;
	while ((match = qualified.exec(source)) !== null) {
		byIndex.set(match.index, { index: match.index, parser: match[1] });
	}
	const aliases = importedParseAliases(source);
	for (const value of collectAliasCalls(source, new Set(aliases.keys()))) {
		byIndex.set(value.index, { index: value.index, parser: aliases.get(value.symbol) });
	}
	for (const value of collectScopedAliasCalls(source, localAliases, functions)) {
		const descriptor = localAliases.find((candidate) => candidate.alias === value.symbol && value.index >= candidate.definitionEnd);
		byIndex.set(value.index, { index: value.index, parser: descriptor?.parser ?? "from_slice" });
	}
	return [...byIndex.values()].sort((left, right) => left.index - right.index);
}

function operationIndex(match, operation) {
	return match.index + match[0].lastIndexOf(operation);
}

function collectFsFunctionCalls(source, imports, operation, localAliases = [], functions = []) {
	const byIndex = new Map();
	const full = /\bstd\s*::\s*fs\s*::\s*(remove_file|remove_dir|remove_dir_all|write|rename|copy)\s*\(/gu;
	let match;
	while ((match = full.exec(source)) !== null) {
		if (match[1] !== operation) continue;
		const index = operationIndex(match, match[1]);
		byIndex.set(index, { index });
	}
	const moduleCall = /\b([A-Za-z_][A-Za-z0-9_]*)\s*::\s*(remove_file|remove_dir|remove_dir_all|write|rename|copy)\s*\(/gu;
	while ((match = moduleCall.exec(source)) !== null) {
		if (match[2] !== operation || !imports.moduleAliases.has(match[1])) continue;
		const index = operationIndex(match, match[2]);
		byIndex.set(index, { index });
	}
	for (const value of collectAliasCalls(source, imports.functionAliases[operation])) {
		byIndex.set(value.index, value);
	}
	for (const value of collectScopedAliasCalls(source, localAliases, functions)) {
		byIndex.set(value.index, value);
	}
	return [...byIndex.values()].sort((left, right) => left.index - right.index);
}

function collectFileCreateCalls(source, imports) {
	const byIndex = new Map();
	const full = /\bstd\s*::\s*fs\s*::\s*File\s*::\s*create\s*\(/gu;
	let match;
	while ((match = full.exec(source)) !== null) {
		const index = operationIndex(match, "create");
		byIndex.set(index, { index });
	}
	const typed = /\b([A-Za-z_][A-Za-z0-9_]*)\s*::\s*create\s*\(/gu;
	while ((match = typed.exec(source)) !== null) {
		if (!imports.typeAliases.File.has(match[1])) continue;
		const index = operationIndex(match, "create");
		byIndex.set(index, { index });
	}
	const moduleTyped = /\b([A-Za-z_][A-Za-z0-9_]*)\s*::\s*File\s*::\s*create\s*\(/gu;
	while ((match = moduleTyped.exec(source)) !== null) {
		if (!imports.moduleAliases.has(match[1])) continue;
		const index = operationIndex(match, "create");
		byIndex.set(index, { index });
	}
	return [...byIndex.values()].sort((left, right) => left.index - right.index);
}

function collectOpenOptionsWrites(source, imports) {
	const values = [];
	const matcher = /\.\s*open\s*\(/gu;
	let match;
	while ((match = matcher.exec(source)) !== null) {
		const statement = statementAt(source, match.index);
		const compact = statement.text.replace(/\s+/gu, "");
		const constructor =
			compact.includes("std::fs::OpenOptions::new(") ||
			[...imports.moduleAliases].some((alias) => compact.includes(`${alias}::OpenOptions::new(`)) ||
			[...imports.typeAliases.OpenOptions].some((alias) => compact.includes(`${alias}::new(`));
		const writeCapable = [".write(true)", ".append(true)", ".truncate(true)", ".create(true)", ".create_new(true)"]
			.some((fragment) => compact.includes(fragment));
		if (constructor && writeCapable) values.push({ index: match.index });
	}
	return values;
}

function identifiers(value) {
	const result = [];
	const matcher = /\b[A-Za-z_][A-Za-z0-9_]*\b/gu;
	let match;
	while ((match = matcher.exec(value)) !== null) result.push(match[0]);
	return result;
}

function functionSlices(source, original, range) {
	if (!range) return { sanitized: source, original };
	return {
		sanitized: source.slice(range.bodyOpen + 1, range.bodyClose),
		original: original.slice(range.bodyOpen + 1, range.bodyClose),
	};
}

function stateVariables(source, original, range) {
	const slices = functionSlices(source, original, range);
	const assignments = [];
	const matcher = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;]+)?=\s*([^;]+);/gu;
	let match;
	while ((match = matcher.exec(slices.sanitized)) !== null) {
		assignments.push({
			name: match[1],
			expression: match[2],
			original: slices.original.slice(match.index, match.index + match[0].length),
		});
	}
	const state = new Set();
	const lock = new Set();
	const transient = new Set();
	for (const assignment of assignments) {
		if (LOCK_IDENTIFIER.test(assignment.name)) lock.add(assignment.name);
		else if (TRANSIENT_IDENTIFIER.test(assignment.name)) transient.add(assignment.name);
		else if (STATE_IDENTIFIER.test(assignment.name)) state.add(assignment.name);
		else if (LOCK_LITERAL.test(assignment.original)) lock.add(assignment.name);
		else if (TRANSIENT_LITERAL.test(assignment.original)) transient.add(assignment.name);
		else if (STATE_LITERAL.test(assignment.original)) state.add(assignment.name);
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const assignment of assignments) {
			if (lock.has(assignment.name) || state.has(assignment.name) || transient.has(assignment.name)) continue;
			const tokens = identifiers(assignment.expression);
			if (tokens.some((token) => lock.has(token))) {
				lock.add(assignment.name);
				changed = true;
			} else if (tokens.some((token) => transient.has(token))) {
				transient.add(assignment.name);
				changed = true;
			} else if (tokens.some((token) => state.has(token))) {
				state.add(assignment.name);
				changed = true;
			}
		}
	}
	return { state, lock, transient };
}

function argumentAt(source, bounds, wantedIndex) {
	let parens = 0;
	let brackets = 0;
	let braces = 0;
	let argumentStart = bounds.open + 1;
	let argumentIndex = 0;
	for (let index = argumentStart; index < bounds.close; index += 1) {
		const char = source[index];
		if (char === "(") parens += 1;
		else if (char === ")") parens -= 1;
		else if (char === "[") brackets += 1;
		else if (char === "]") brackets -= 1;
		else if (char === "{") braces += 1;
		else if (char === "}") braces -= 1;
		else if (char === "," && parens === 0 && brackets === 0 && braces === 0) {
			if (argumentIndex === wantedIndex) return source.slice(argumentStart, index);
			argumentIndex += 1;
			argumentStart = index + 1;
		}
	}
	return argumentIndex === wantedIndex ? source.slice(argumentStart, bounds.close) : "";
}

function classification(source, original, functionRange, call, { drop = false, argumentIndex = 0 } = {}) {
	if (drop) return "lock-like";
	const known = stateVariables(source, original, functionRange);
	const argument = argumentAt(source, call, argumentIndex);
	const originalCall = { open: call.open, close: call.close };
	const originalArgument = argumentAt(original, originalCall, argumentIndex);
	const tokens = identifiers(argument);
	if (tokens.some((token) => known.lock.has(token) || LOCK_IDENTIFIER.test(token)) || LOCK_LITERAL.test(originalArgument)) {
		return "lock-like";
	}
	if (tokens.some((token) => known.state.has(token) || STATE_IDENTIFIER.test(token)) || STATE_LITERAL.test(originalArgument)) {
		return "state-like";
	}
	if (tokens.some((token) => known.transient.has(token) || TRANSIENT_IDENTIFIER.test(token)) || TRANSIENT_LITERAL.test(originalArgument)) {
		return "transient-like";
	}
	return "unclassified";
}

function readSuppression(source, index, call) {
	const statement = statementAt(source, index);
	const prefix = statement.text.slice(0, index - statement.bounds.start);
	const suffix = statement.text.slice(call.close - statement.bounds.start + 1);
	if (/\.\s*unwrap_or_default\s*\(\s*\)/gu.test(suffix)) return "json-read-unwrap-or-default";
	if (/\.\s*unwrap_or_else\s*\(/gu.test(suffix)) return "json-read-unwrap-or-else";
	if (/\.\s*unwrap_or\s*\(/gu.test(suffix)) return "json-read-unwrap-or";
	if (/\.\s*ok\s*\(\s*\)/gu.test(suffix)) return "json-read-ok";
	if (/\blet\s+Ok\s*\(/gu.test(prefix)) return "json-read-let-ok";
	return null;
}

function parseFallback(source, index, call) {
	const statement = statementAt(source, index);
	const suffix = statement.text.slice(call.close - statement.bounds.start + 1);
	if (/\.\s*unwrap_or_default\s*\(\s*\)/gu.test(suffix)) return "unwrap-or-default";
	if (/\.\s*unwrap_or_else\s*\(/gu.test(suffix)) return "unwrap-or-else";
	if (/\.\s*unwrap_or\s*\(/gu.test(suffix)) return "unwrap-or";
	if (/\.\s*ok\s*\(\s*\)/gu.test(suffix)) return "ok";
	return null;
}

function deleteIsIgnored(statement, callClose) {
	const prefix = statement.text.slice(0, statement.callIndex - statement.bounds.start);
	const suffix = statement.text.slice(callClose - statement.bounds.start + 1);
	if (/\blet\s+_\s*=/gu.test(prefix)) return true;
	if (/\.\s*ok\s*\(\s*\)/gu.test(suffix)) return true;
	const compactPrefix = prefix.replace(/\s+/gu, "");
	const compactSuffix = suffix.replace(/\s+/gu, "");
	const qualifiedCallee = /^(?:[A-Za-z_][A-Za-z0-9_]*::)*$/u;
	if (compactSuffix === ";" && qualifiedCallee.test(compactPrefix)) return true;
	const wrappedPrefix = compactPrefix.match(/^(?:(?:std::mem::)?drop)\((.*)$/u);
	return wrappedPrefix !== null && compactSuffix === ");" && qualifiedCallee.test(wrappedPrefix[1]);
}

function ownerValidationExpression(expression) {
	if (/\b(?:compare_before_delete|lock_owner_matches|matches_lock_owner|validate_lock_owner)\s*\(/iu.test(expression)) {
		return true;
	}
	if (!/\bself\s*\.\s*path\b/u.test(expression)) return false;
	if (!/(?:==|!=|\bmatches!\s*\()/u.test(expression)) return false;
	return [...expression.matchAll(/\bself\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/gu)]
		.some((value) => value[1] !== "path");
}

function ownerValidationVariables(body) {
	const values = new Set();
	const matcher = /\blet\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);/gu;
	let match;
	while ((match = matcher.exec(body)) !== null) {
		if (ownerValidationExpression(match[2])) values.add(match[1]);
	}
	return values;
}

function conditionValidatesOwner(condition, variables) {
	const trimmed = condition.trim().replace(/^\(+|\)+$/gu, "").trim();
	if (ownerValidationExpression(trimmed)) return true;
	const identifier = trimmed.match(/^!?([A-Za-z_][A-Za-z0-9_]*)$/u);
	return identifier !== null && variables.has(identifier[1]);
}

function ifBlocks(source, range) {
	const blocks = [];
	const matcher = /\bif\b/gu;
	matcher.lastIndex = range.bodyOpen + 1;
	let match;
	while ((match = matcher.exec(source)) !== null && match.index < range.bodyClose) {
		let bodyOpen = match.index + match[0].length;
		let parens = 0;
		let brackets = 0;
		while (bodyOpen < range.bodyClose) {
			const char = source[bodyOpen];
			if (char === "(") parens += 1;
			else if (char === ")") parens -= 1;
			else if (char === "[") brackets += 1;
			else if (char === "]") brackets -= 1;
			else if (char === "{" && parens === 0 && brackets === 0) break;
			bodyOpen += 1;
		}
		if (bodyOpen >= range.bodyClose) continue;
		const bodyClose = matchingDelimiter(source, bodyOpen, "{", "}");
		if (bodyClose === -1) continue;
		blocks.push({
			start: match.index,
			condition: source.slice(match.index + match[0].length, bodyOpen),
			bodyOpen,
			bodyClose,
		});
	}
	return blocks;
}

function dropHasOwnerCheck(source, dropRange, deleteIndex) {
	if (!dropRange) return false;
	const body = source.slice(dropRange.bodyOpen + 1, dropRange.bodyClose);
	const variables = ownerValidationVariables(body);
	for (const block of ifBlocks(source, dropRange)) {
		if (
			block.bodyOpen < deleteIndex &&
			deleteIndex < block.bodyClose &&
			conditionValidatesOwner(block.condition, variables)
		) return true;
		if (block.bodyClose >= deleteIndex) continue;
		const condition = block.condition.trim();
		if (!condition.startsWith("!")) continue;
		const guardedBody = source.slice(block.bodyOpen + 1, block.bodyClose);
		if (/\breturn\b/u.test(guardedBody) && conditionValidatesOwner(condition.slice(1), variables)) return true;
	}
	return false;
}

function rawFinding({ kind, file, functionName, line, anchor, operation, pathClass, index }) {
	return {
		kind,
		file,
		function: functionName,
		line,
		anchor,
		operation,
		pathClass,
		index,
	};
}

function scanFile(file, originalSource) {
	const source = stripCfgTestItems(sanitizeRustSource(originalSource));
	const functions = functionRanges(source);
	const dropRanges = dropImplRanges(source);
	const imports = fsImports(source);
	const localAliases = localFunctionAliases(source, functions, imports);
	const findings = [];

	for (const occurrence of collectReadCalls(source, localAliases.read, functions)) {
		const call = callBounds(source, occurrence.index);
		if (!call) continue;
		const operation = readSuppression(source, occurrence.index, call);
		if (!operation) continue;
		const fn = containingFunction(functions, occurrence.index);
		const statement = statementAt(source, occurrence.index);
		findings.push(rawFinding({
			kind: "suppressed-json-read",
			file: file.relative,
			functionName: fn?.name ?? "<module>",
			line: lineAt(source, occurrence.index),
			anchor: normalizedAnchor(source, statement.bounds),
			operation,
			pathClass: fn?.returnsOption ? "optional-read" : "unclassified",
			index: occurrence.index,
		}));
	}

	for (const occurrence of collectParseCalls(source, localAliases.parse, functions)) {
		const call = callBounds(source, occurrence.index);
		if (!call) continue;
		const fallback = parseFallback(source, occurrence.index, call);
		if (!fallback) continue;
		const fn = containingFunction(functions, occurrence.index);
		const statement = statementAt(source, occurrence.index);
		findings.push(rawFinding({
			kind: "parse-fallback",
			file: file.relative,
			functionName: fn?.name ?? "<module>",
			line: lineAt(source, occurrence.index),
			anchor: normalizedAnchor(source, statement.bounds),
			operation: `serde-json-${occurrence.parser}-${fallback}`,
			pathClass: fn?.returnsOption ? "optional-read" : "unclassified",
			index: occurrence.index,
		}));
	}

	for (const operation of DELETE_OPERATIONS) {
		for (const occurrence of collectFsFunctionCalls(source, imports, operation, localAliases[operation], functions)) {
			const call = callBounds(source, occurrence.index);
			if (!call) continue;
			const statement = statementAt(source, occurrence.index);
			const fn = containingFunction(functions, occurrence.index);
			const drop = containingDrop(dropRanges, occurrence.index);
			if (drop && fn?.name === "drop" && !dropHasOwnerCheck(source, drop, occurrence.index)) {
				findings.push(rawFinding({
					kind: "ownerless-lock-drop",
					file: file.relative,
					functionName: "drop",
					line: lineAt(source, occurrence.index),
					anchor: normalizedAnchor(source, statement.bounds),
					operation: `drop-${operation.replaceAll("_", "-")}`,
					pathClass: "lock-like",
					index: occurrence.index,
				}));
				continue;
			}
			if (!deleteIsIgnored(statement, call.close)) continue;
			findings.push(rawFinding({
				kind: "ignored-file-delete",
				file: file.relative,
				functionName: fn?.name ?? "<module>",
				line: lineAt(source, occurrence.index),
				anchor: normalizedAnchor(source, statement.bounds),
				operation: operation.replaceAll("_", "-"),
				pathClass: classification(source, originalSource, fn, call, { drop: drop !== null }),
				index: occurrence.index,
			}));
		}
	}

	const rawWrites = [
		...collectFsFunctionCalls(source, imports, "write", localAliases.write, functions)
			.map((value) => ({ ...value, operation: "fs-write", argumentIndex: 0 })),
		...collectFsFunctionCalls(source, imports, "rename", localAliases.rename, functions)
			.map((value) => ({ ...value, operation: "fs-rename", argumentIndex: 1 })),
		...collectFsFunctionCalls(source, imports, "copy", localAliases.copy, functions)
			.map((value) => ({ ...value, operation: "fs-copy", argumentIndex: 1 })),
		...collectFileCreateCalls(source, imports).map((value) => ({ ...value, operation: "file-create", argumentIndex: 0 })),
		...collectOpenOptionsWrites(source, imports).map((value) => ({ ...value, operation: "open-options-write", argumentIndex: 0 })),
	].sort((left, right) => left.index - right.index || left.operation.localeCompare(right.operation));
	for (const occurrence of rawWrites) {
		const call = callBounds(source, occurrence.index);
		if (!call) continue;
		const fn = containingFunction(functions, occurrence.index);
		const statement = statementAt(source, occurrence.index);
		findings.push(rawFinding({
			kind: "direct-state-write",
			file: file.relative,
			functionName: fn?.name ?? "<module>",
			line: lineAt(source, occurrence.index),
			anchor: normalizedAnchor(source, statement.bounds),
			operation: occurrence.operation,
			pathClass: classification(source, originalSource, fn, call, { argumentIndex: occurrence.argumentIndex }),
			index: occurrence.index,
		}));
	}

	return findings;
}

function assignFindingIds(rawFindings) {
	const sorted = [...rawFindings].sort((left, right) =>
		left.file.localeCompare(right.file) ||
		left.function.localeCompare(right.function) ||
		left.index - right.index ||
		left.kind.localeCompare(right.kind) ||
		left.operation.localeCompare(right.operation),
	);
	const ordinals = new Map();
	return sorted.map(({ index: _index, ...finding }) => {
		const base = `${finding.kind}:${finding.file}:${finding.function}:${digest([
			finding.operation,
			finding.pathClass,
			finding.anchor,
		].join("\0"))}`;
		const ordinal = ordinals.get(base) ?? 0;
		ordinals.set(base, ordinal + 1);
		return { id: `${base}:${ordinal}`, ...finding };
	});
}

function byKind(findings) {
	return Object.fromEntries(FINDING_KINDS.map((kind) => [
		kind,
		findings.filter((finding) => finding.kind === kind).length,
	]));
}

export function scanStateDurability(repoRoot) {
	const files = walkProductionRustFiles(repoRoot);
	const rawFindings = [];
	for (const file of files) rawFindings.push(...scanFile(file, fs.readFileSync(file.absolute, "utf8")));
	const findings = assignFindingIds(rawFindings);
	return {
		schema: SCAN_SCHEMA,
		files: files.map((file) => file.relative),
		findings,
		summary: {
			files: files.length,
			findings: findings.length,
			byKind: byKind(findings),
		},
	};
}

function baselineError(code, index, id = null, detail = undefined) {
	return detail === undefined ? { code, index, id } : { code, index, id, detail };
}

function validateBaseline(baseline) {
	const errors = [];
	if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
		return [baselineError("invalid-baseline", -1)];
	}
	const unknownRoot = Object.keys(baseline)
		.filter((key) => !BASELINE_ROOT_KEYS.has(key))
		.sort();
	if (unknownRoot.length > 0) {
		errors.push(baselineError("unknown-root-field", -1, null, unknownRoot));
	}
	if (baseline.schema !== BASELINE_SCHEMA) {
		errors.push(baselineError("invalid-schema", -1, null, baseline.schema ?? null));
	}
	if (!Object.hasOwn(baseline, "runtimeDebtCeiling")) {
		errors.push(baselineError("missing-runtime-debt-ceiling", -1));
	} else if (
		!Number.isSafeInteger(baseline.runtimeDebtCeiling) ||
		baseline.runtimeDebtCeiling < 0
	) {
		errors.push(
			baselineError(
				"invalid-runtime-debt-ceiling",
				-1,
				null,
				baseline.runtimeDebtCeiling,
			),
		);
	}
	if (!Array.isArray(baseline.entries)) {
		errors.push(baselineError("invalid-entries", -1));
		return errors;
	}
	const seen = new Set();
	for (const [index, entry] of baseline.entries.entries()) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			errors.push(baselineError("invalid-entry", index));
			continue;
		}
		const unknown = Object.keys(entry).filter((key) => !BASELINE_KEYS.has(key)).sort();
		if (unknown.length > 0) errors.push(baselineError("unknown-field", index, entry.id ?? null, unknown));
		if (typeof entry.id !== "string" || entry.id.length === 0) {
			errors.push(baselineError("invalid-id", index));
			continue;
		}
		if (seen.has(entry.id)) errors.push(baselineError("duplicate-id", index, entry.id));
		seen.add(entry.id);
		if (!FINDING_KIND_SET.has(entry.kind)) errors.push(baselineError("invalid-kind", index, entry.id));
		if (!DISPOSITIONS.has(entry.disposition)) {
			errors.push(baselineError("invalid-disposition", index, entry.id));
		}
		if (entry.disposition === "reviewed-optional" && !REVIEWED_OPTIONAL_KINDS.has(entry.kind)) {
			errors.push(baselineError("invalid-optional-disposition", index, entry.id));
		}
		if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) {
			errors.push(baselineError("empty-reason", index, entry.id));
		}
		for (const field of ["file", "function", "operation", "pathClass"]) {
			if (typeof entry[field] !== "string" || entry[field].length === 0) {
				errors.push(baselineError(`invalid-${field}`, index, entry.id));
			}
		}
		if (
			typeof entry.kind === "string" &&
			typeof entry.file === "string" &&
			typeof entry.function === "string" &&
			!entry.id.startsWith(`${entry.kind}:${entry.file}:${entry.function}:`)
		) {
			errors.push(baselineError("metadata-drift", index, entry.id, "id/kind/file/function disagree"));
		}
	}
	if (Number.isSafeInteger(baseline.runtimeDebtCeiling) && baseline.runtimeDebtCeiling >= 0) {
		const reviewedRuntimeDebt = baseline.entries.filter(
			(entry) => entry?.disposition === "runtime-debt",
		).length;
		if (baseline.runtimeDebtCeiling !== reviewedRuntimeDebt) {
			errors.push(
				baselineError("runtime-debt-ceiling-mismatch", -1, null, {
					ceiling: baseline.runtimeDebtCeiling,
					reviewedRuntimeDebt,
				}),
			);
		}
	}
	return errors;
}

function metadataMatches(finding, entry) {
	return ["kind", "file", "function", "operation", "pathClass"]
		.every((field) => finding[field] === entry[field]);
}

export function compareStateDurabilityBaseline(scan, baseline) {
	const baselineErrors = validateBaseline(baseline);
	const entries = Array.isArray(baseline?.entries) ? baseline.entries : [];
	const entryById = new Map();
	for (const entry of entries) {
		if (entry && typeof entry.id === "string" && !entryById.has(entry.id)) entryById.set(entry.id, entry);
	}
	const findingById = new Map(scan.findings.map((finding) => [finding.id, finding]));
	const unexpected = scan.findings.filter((finding) => !entryById.has(finding.id));
	const stale = entries.filter((entry) => typeof entry?.id === "string" && !findingById.has(entry.id));
	for (const finding of scan.findings) {
		const entry = entryById.get(finding.id);
		if (entry && !metadataMatches(finding, entry)) {
			baselineErrors.push({ code: "metadata-drift", id: finding.id, index: entries.indexOf(entry) });
		}
	}
	const findings = scan.findings.map((finding) => {
		const entry = entryById.get(finding.id);
		return {
			...finding,
			disposition: entry?.disposition ?? null,
			reason: entry?.reason ?? null,
		};
	});
	const remainingRuntimeDebt = findings.filter((finding) => finding.disposition === "runtime-debt").length;
	const reviewedOptionalReads = findings.filter((finding) => finding.disposition === "reviewed-optional").length;
	const ownedBoundaries = findings.filter((finding) => finding.disposition === "owned-boundary").length;
	const status = unexpected.length === 0 && stale.length === 0 && baselineErrors.length === 0
		? "pass"
		: "fail";
	return {
		schema: AUDIT_SCHEMA,
		status,
		closureStatus: status === "pass" && remainingRuntimeDebt === 0 ? "closed" : "open",
		runtimeDebtCeiling: Number.isSafeInteger(baseline?.runtimeDebtCeiling)
			? baseline.runtimeDebtCeiling
			: null,
		remainingRuntimeDebt,
		reviewedOptionalReads,
		ownedBoundaries,
		summary: {
			files: scan.files.length,
			findings: scan.findings.length,
			byKind: byKind(scan.findings),
			unexpected: unexpected.length,
			stale: stale.length,
			baselineErrors: baselineErrors.length,
		},
		findings,
		unexpected,
		stale,
		baselineErrors,
	};
}
