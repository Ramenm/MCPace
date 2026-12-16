#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { repoRoot as defaultRepoRoot } from "./lib/project-metadata.mjs";
import {
	compareNetworkBoundaryBaseline,
	scanRustNetworkBoundaries,
} from "./lib/rust-network-scan.mjs";

function parseArgs(argv) {
	const args = {
		json: false,
		enforce: false,
		requireClosure: false,
		repoRoot: defaultRepoRoot,
		baselinePath: null,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--json") args.json = true;
		else if (arg === "--enforce") args.enforce = true;
		else if (arg === "--require-closure") args.requireClosure = true;
		else if (arg === "--repo") args.repoRoot = path.resolve(argv[++index]);
		else if (arg === "--baseline") args.baselinePath = path.resolve(argv[++index]);
		else if (arg === "--help" || arg === "-h") {
			console.log(
				"Usage: node scripts/network-boundary-audit.mjs [--json] [--enforce] [--require-closure] [--repo DIR] [--baseline FILE]",
			);
			process.exit(0);
		} else throw new Error(`unknown argument: ${arg}`);
	}
	args.baselinePath ??= path.join(args.repoRoot, "reports", "network-boundary-baseline.json");
	return args;
}

function readBaseline(file) {
	let source;
	try {
		source = fs.readFileSync(file, "utf8");
	} catch (error) {
		throw new Error(`failed to read network boundary baseline ${file}: ${error.message}`, { cause: error });
	}
	try {
		return JSON.parse(source);
	} catch (error) {
		throw new Error(`invalid JSON in network boundary baseline ${file}: ${error.message}`, { cause: error });
	}
}

function normalize(relativePath) {
	return relativePath.split(path.sep).join("/");
}

function buildReport(args) {
	const findings = scanRustNetworkBoundaries(args.repoRoot);
	const comparison = compareNetworkBoundaryBaseline(findings, readBaseline(args.baselinePath));
	const countsByKind = {};
	const countsByFile = {};
	for (const finding of comparison.findings) {
		countsByKind[finding.kind] = (countsByKind[finding.kind] ?? 0) + 1;
		countsByFile[finding.file] = (countsByFile[finding.file] ?? 0) + 1;
	}
	return {
		schema: "mcpace.networkBoundaryAudit.v1",
		generatedAt: new Date().toISOString(),
		repoRoot: normalize(path.relative(process.cwd(), args.repoRoot) || "."),
		baseline: normalize(path.relative(args.repoRoot, args.baselinePath)),
		status: comparison.status,
		closureStatus: comparison.closureStatus,
		summary: {
			occurrences: comparison.findings.length,
			baselineEntries: comparison.baselineEntries,
			unexpected: comparison.unexpected.length,
			stale: comparison.stale.length,
			baselineErrors: comparison.baselineErrors.length,
			remainingRuntimeDebt: comparison.remainingRuntimeDebt,
			countsByKind,
			countsByFile,
		},
		...comparison,
		targetInvariant:
			"raw URL/hostname values must not reach a connector; runtime closure requires post-resolution ValidatedOutboundTarget evidence in native tests",
	};
}

function printText(report) {
	console.log(
		`${report.status}: ${report.summary.occurrences} outbound boundary occurrences, ${report.summary.unexpected} unexpected, ${report.summary.stale} stale, ${report.summary.remainingRuntimeDebt} runtime debt`,
	);
	for (const finding of report.findings) {
		console.log(
			`- ${finding.disposition ?? "unexpected"} ${finding.kind} ${finding.file}:${finding.line} ${finding.function}`,
		);
	}
	for (const error of report.baselineErrors) console.log(`- baseline-error ${error.code}: ${error.detail}`);
}

try {
	const args = parseArgs(process.argv.slice(2));
	const report = buildReport(args);
	if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	else printText(report);
	if (
		(args.enforce && report.status !== "pass") ||
		(args.requireClosure && report.closureStatus !== "closed")
	) {
		process.exitCode = 1;
	}
} catch (error) {
	console.error(error?.stack ?? String(error));
	process.exitCode = 1;
}
