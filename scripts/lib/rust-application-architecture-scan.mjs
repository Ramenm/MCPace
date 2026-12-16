import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	sanitizeRustSource,
	stripCfgTestItems,
} from "./rust-network-scan.mjs";

function normalize(relativePath) {
	return relativePath.split(path.sep).join("/");
}

function topLevelOwner(relativePath) {
	const segments = normalize(relativePath).split("/");
	if (segments[0] !== "src" || segments.length < 2) return null;
	if (segments[1] === "bin" || segments[1] === "lib.rs" || segments[1] === "main.rs") {
		return null;
	}
	return segments[1].endsWith(".rs")
		? segments[1].slice(0, -3)
		: segments[1];
}

function walkProductionRustFiles(repoRoot) {
	const srcRoot = path.join(repoRoot, "src");
	if (!fs.existsSync(srcRoot)) return [];
	const files = [];
	function visit(directory, segments) {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const absolute = path.join(directory, entry.name);
			const nextSegments = [...segments, entry.name];
			const relative = normalize(path.relative(repoRoot, absolute));
			if (entry.isSymbolicLink()) {
				throw new Error(`application architecture scan refuses symlink ${relative}`);
			}
			if (entry.isDirectory()) {
				if ((segments.length === 1 && entry.name === "bin") || entry.name === "tests") continue;
				visit(absolute, nextSegments);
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
			const owner = topLevelOwner(relative);
			if (owner) files.push({ absolute, relative, owner });
		}
	}
	visit(srcRoot, ["src"]);
	return files.sort((a, b) => a.relative.localeCompare(b.relative));
}

function matchingBrace(source, openIndex) {
	let depth = 0;
	for (let index = openIndex; index < source.length; index += 1) {
		if (source[index] === "{") depth += 1;
		else if (source[index] === "}") {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return -1;
}

function splitTopLevelGroup(contents) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < contents.length; index += 1) {
		if (contents[index] === "{") depth += 1;
		else if (contents[index] === "}") depth -= 1;
		else if (contents[index] === "," && depth === 0) {
			parts.push(contents.slice(start, index));
			start = index + 1;
		}
	}
	parts.push(contents.slice(start));
	return parts;
}

function groupedCrateDependencies(source) {
	const dependencies = new Set();
	const marker = /\bcrate\s*::\s*\{/gu;
	let match;
	while ((match = marker.exec(source)) !== null) {
		const open = source.indexOf("{", match.index);
		const close = matchingBrace(source, open);
		if (close === -1) continue;
		for (const part of splitTopLevelGroup(source.slice(open + 1, close))) {
			const name = part.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/u)?.[1];
			if (name && name !== "self" && name !== "super") dependencies.add(name);
		}
		marker.lastIndex = close + 1;
	}
	return dependencies;
}

function crateDependencies(source) {
	const dependencies = groupedCrateDependencies(source);
	const direct = /\bcrate\s*::\s*([A-Za-z_][A-Za-z0-9_]*)/gu;
	let match;
	while ((match = direct.exec(source)) !== null) {
		if (match[1] !== "self" && match[1] !== "super") dependencies.add(match[1]);
	}
	return dependencies;
}

function functionAt(source, index) {
	const prefix = source.slice(0, index);
	const matcher = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};]*>)?\s*\(/gu;
	let name = "<module>";
	let match;
	while ((match = matcher.exec(prefix)) !== null) name = match[1];
	return name;
}

function lineAt(source, index) {
	let line = 1;
	for (let cursor = 0; cursor < index; cursor += 1) {
		if (source[cursor] === "\n") line += 1;
	}
	return line;
}

function callAnchor(source, index) {
	const open = source.indexOf("(", index);
	if (open === -1) return source.slice(index, index + 160).replace(/\s+/gu, " ").trim();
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

function digest(value) {
	return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function importedRunInternalAliases(source) {
	const aliases = new Set();
	const direct = /\buse\s+crate\s*::\s*app\s*::\s*run_internal(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;/gu;
	let match;
	while ((match = direct.exec(source)) !== null) aliases.add(match[1] ?? "run_internal");
	return aliases;
}

function cliBridgeOccurrences(source) {
	const occurrences = new Map();
	const direct = /\b(?:crate\s*::\s*)?app\s*::\s*run_internal\s*\(/gu;
	let match;
	while ((match = direct.exec(source)) !== null) occurrences.set(match.index, match.index);

	const aliases = importedRunInternalAliases(source);
	if (aliases.size > 0) {
		const calls = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu;
		while ((match = calls.exec(source)) !== null) {
			if (aliases.has(match[1])) occurrences.set(match.index, match.index);
		}
	}
	return [...occurrences.values()].sort((a, b) => a - b);
}

function stronglyConnectedComponents(modules, edges) {
	const vertices = new Set(modules);
	const adjacency = new Map(modules.map((module) => [module, []]));
	for (const edge of edges) {
		if (vertices.has(edge.from) && vertices.has(edge.to)) adjacency.get(edge.from).push(edge.to);
	}
	for (const targets of adjacency.values()) targets.sort((a, b) => a.localeCompare(b));

	let nextIndex = 0;
	const indices = new Map();
	const lowLinks = new Map();
	const stack = [];
	const onStack = new Set();
	const components = [];

	function connect(vertex) {
		indices.set(vertex, nextIndex);
		lowLinks.set(vertex, nextIndex);
		nextIndex += 1;
		stack.push(vertex);
		onStack.add(vertex);

		for (const target of adjacency.get(vertex)) {
			if (!indices.has(target)) {
				connect(target);
				lowLinks.set(vertex, Math.min(lowLinks.get(vertex), lowLinks.get(target)));
			} else if (onStack.has(target)) {
				lowLinks.set(vertex, Math.min(lowLinks.get(vertex), indices.get(target)));
			}
		}

		if (lowLinks.get(vertex) === indices.get(vertex)) {
			const members = [];
			while (stack.length > 0) {
				const member = stack.pop();
				onStack.delete(member);
				members.push(member);
				if (member === vertex) break;
			}
			members.sort((a, b) => a.localeCompare(b));
			if (members.length > 1) components.push(members);
		}
	}

	for (const module of modules) if (!indices.has(module)) connect(module);
	return components.sort((a, b) => a.join("\0").localeCompare(b.join("\0")));
}

export function scanApplicationArchitecture(repoRoot) {
	const files = walkProductionRustFiles(repoRoot);
	const modules = [...new Set(files.map((file) => file.owner))].sort((a, b) => a.localeCompare(b));
	const edgeKeys = new Set();
	const rawBridges = [];

	for (const file of files) {
		const source = stripCfgTestItems(sanitizeRustSource(fs.readFileSync(file.absolute, "utf8")));
		for (const dependency of crateDependencies(source)) {
			if (dependency !== file.owner) edgeKeys.add(`${file.owner}\0${dependency}`);
		}
		for (const index of cliBridgeOccurrences(source)) {
			const functionName = functionAt(source, index);
			const anchor = callAnchor(source, index);
			rawBridges.push({
				file: file.relative,
				function: functionName,
				line: lineAt(source, index),
				index,
				anchor,
			});
		}
	}

	const edges = [...edgeKeys]
		.map((key) => {
			const [from, to] = key.split("\0");
			return { from, to };
		})
		.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

	rawBridges.sort((a, b) => a.file.localeCompare(b.file) || a.index - b.index);
	const duplicateOrdinals = new Map();
	const cliBridges = rawBridges.map(({ index: _index, ...finding }) => {
		const base = `cli-bridge:${finding.file}:${finding.function}:${digest(finding.anchor)}`;
		const ordinal = duplicateOrdinals.get(base) ?? 0;
		duplicateOrdinals.set(base, ordinal + 1);
		return { id: `${base}:${ordinal}`, ...finding };
	});

	const cycles = stronglyConnectedComponents(modules, edges).map((members) => {
		const memberSet = new Set(members);
		const internalEdges = edges.filter((edge) => memberSet.has(edge.from) && memberSet.has(edge.to));
		return {
			id: `dependency-cycle:${digest(members.join("\0"))}`,
			members,
			edges: internalEdges,
		};
	});

	return {
		schema: "mcpace.applicationArchitectureScan.v1",
		modules,
		edges,
		cycles,
		cliBridges,
	};
}

const APPLICATION_BASELINE_SCHEMA = "mcpace.applicationArchitectureBaseline.v1";
const APPLICATION_FINDING_KINDS = new Set(["cli-bridge", "dependency-cycle"]);
const APPLICATION_DISPOSITIONS = new Set(["runtime-debt", "owned-boundary"]);

function actualApplicationFindings(scan) {
	return [
		...scan.cliBridges.map((finding) => ({
			id: finding.id,
			kind: "cli-bridge",
			file: finding.file,
			function: finding.function,
			line: finding.line,
			anchor: finding.anchor,
		})),
		...scan.cycles.map((cycle) => ({
			id: cycle.id,
			kind: "dependency-cycle",
			members: cycle.members,
			edges: cycle.edges,
		})),
	].sort((a, b) => a.id.localeCompare(b.id));
}

function baselineMetadataError(entry, index) {
	if (entry.kind === "cli-bridge") {
		if (typeof entry.file !== "string" || entry.file.length === 0) {
			return { code: "invalid-file", index, id: entry.id ?? null };
		}
		if (typeof entry.function !== "string" || entry.function.length === 0) {
			return { code: "invalid-function", index, id: entry.id ?? null };
		}
		if (!entry.id.startsWith(`cli-bridge:${entry.file}:${entry.function}:`)) {
			return { code: "metadata-drift", index, id: entry.id, detail: "CLI bridge id/file/function disagree" };
		}
	} else if (entry.kind === "dependency-cycle") {
		if (
			!Array.isArray(entry.members) ||
			entry.members.length < 2 ||
			entry.members.some((member) => typeof member !== "string" || member.length === 0) ||
			new Set(entry.members).size !== entry.members.length ||
			[...entry.members].sort((a, b) => a.localeCompare(b)).join("\0") !== entry.members.join("\0")
		) {
			return { code: "invalid-members", index, id: entry.id ?? null };
		}
		const expectedId = `dependency-cycle:${digest(entry.members.join("\0"))}`;
		if (entry.id !== expectedId) {
			return { code: "metadata-drift", index, id: entry.id, detail: "Cycle id/members disagree" };
		}
	}
	return null;
}

function validateApplicationArchitectureBaseline(baseline) {
	const errors = [];
	if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
		return [{ code: "invalid-baseline", detail: "baseline must be an object" }];
	}
	if (baseline.schema !== APPLICATION_BASELINE_SCHEMA) {
		errors.push({ code: "invalid-schema", detail: `expected ${APPLICATION_BASELINE_SCHEMA}` });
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
		if (typeof entry.id !== "string" || entry.id.length === 0) {
			errors.push({ code: "invalid-id", index });
		} else if (ids.has(entry.id)) {
			errors.push({ code: "duplicate-id", index, id: entry.id });
		} else ids.add(entry.id);
		if (!APPLICATION_FINDING_KINDS.has(entry.kind)) {
			errors.push({ code: "invalid-kind", index, id: entry.id ?? null });
		}
		if (!APPLICATION_DISPOSITIONS.has(entry.disposition)) {
			errors.push({ code: "invalid-disposition", index, id: entry.id ?? null });
		}
		if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
			errors.push({ code: "empty-reason", index, id: entry.id ?? null });
		}
		if (APPLICATION_FINDING_KINDS.has(entry.kind) && typeof entry.id === "string") {
			const metadataError = baselineMetadataError(entry, index);
			if (metadataError) errors.push(metadataError);
		}
	}
	return errors;
}

function sameStringArray(left, right) {
	return Array.isArray(left) && Array.isArray(right) &&
		left.length === right.length && left.every((value, index) => value === right[index]);
}

function findingMetadataMatches(actual, baseline) {
	if (actual.kind !== baseline.kind) return false;
	if (actual.kind === "cli-bridge") {
		return actual.file === baseline.file && actual.function === baseline.function;
	}
	return sameStringArray(actual.members, baseline.members);
}

export function compareApplicationArchitectureBaseline(scan, baseline) {
	const baselineErrors = validateApplicationArchitectureBaseline(baseline);
	const findings = actualApplicationFindings(scan);
	const entries = Array.isArray(baseline?.entries) ? baseline.entries : [];
	const baselineById = new Map();
	for (const entry of entries) {
		if (entry && typeof entry.id === "string" && !baselineById.has(entry.id)) {
			baselineById.set(entry.id, entry);
		}
	}
	const actualById = new Map(findings.map((finding) => [finding.id, finding]));
	const unexpected = findings.filter((finding) => !baselineById.has(finding.id));
	const stale = entries.filter((entry) => entry && typeof entry.id === "string" && !actualById.has(entry.id));
	for (const finding of findings) {
		const entry = baselineById.get(finding.id);
		if (entry && !findingMetadataMatches(finding, entry)) {
			baselineErrors.push({
				code: "metadata-drift",
				id: finding.id,
				detail: "baseline metadata does not match the scanned finding",
			});
		}
	}
	const matched = findings.map((finding) => {
		const entry = baselineById.get(finding.id);
		return entry
			? { ...finding, disposition: entry.disposition, reason: entry.reason }
			: finding;
	});
	const remainingRuntimeDebt = matched.filter((finding) => finding.disposition === "runtime-debt").length;
	const status = baselineErrors.length === 0 && unexpected.length === 0 && stale.length === 0
		? "pass"
		: "fail";
	return {
		schema: "mcpace.applicationArchitectureAudit.v1",
		status,
		closureStatus: status === "pass" && remainingRuntimeDebt === 0 ? "closed" : "open",
		remainingRuntimeDebt,
		summary: {
			modules: scan.modules.length,
			edges: scan.edges.length,
			cycles: scan.cycles.length,
			cliBridges: scan.cliBridges.length,
			baselineEntries: entries.length,
			unexpected: unexpected.length,
			stale: stale.length,
			baselineErrors: baselineErrors.length,
			remainingRuntimeDebt,
		},
		modules: scan.modules,
		edges: scan.edges,
		cycles: scan.cycles,
		cliBridges: scan.cliBridges,
		findings: matched,
		unexpected,
		stale,
		baselineErrors,
	};
}
