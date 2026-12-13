#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	compareStateDurabilityBaseline,
	scanStateDurability,
} from "./lib/rust-state-durability-scan.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(SCRIPT_DIR, "..");

function parseArgs(args) {
	const options = {
		repoRoot: DEFAULT_REPO,
		baselinePath: path.join(DEFAULT_REPO, "reports", "state-durability-baseline.json"),
		json: false,
		enforce: false,
		requireClosure: false,
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--json") options.json = true;
		else if (arg === "--enforce") options.enforce = true;
		else if (arg === "--require-closure") options.requireClosure = true;
		else if (arg === "--repo") options.repoRoot = path.resolve(args[++index]);
		else if (arg === "--baseline") options.baselinePath = path.resolve(args[++index]);
		else throw new Error(`unknown argument: ${arg}`);
	}
	return options;
}

function render(report) {
	return [
		`MCPace state durability audit: ${report.status}`,
		`Closure: ${report.closureStatus}`,
		`Production Rust files: ${report.summary.files}`,
		`Persistence findings: ${report.summary.findings}`,
		`Remaining runtime debt / owned boundaries: ${report.remainingRuntimeDebt}/${report.ownedBoundaries}`,
		`Unexpected/stale/baseline errors: ${report.summary.unexpected}/${report.summary.stale}/${report.summary.baselineErrors}`,
	].join("\n");
}

try {
	const options = parseArgs(process.argv.slice(2));
	const baseline = JSON.parse(fs.readFileSync(options.baselinePath, "utf8"));
	const report = compareStateDurabilityBaseline(scanStateDurability(options.repoRoot), baseline);
	process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${render(report)}\n`);
	if (
		(options.enforce && report.status !== "pass") ||
		(options.requireClosure && (report.status !== "pass" || report.closureStatus !== "closed"))
	) process.exitCode = 1;
} catch (error) {
	process.stderr.write(`${error?.stack ?? error}\n`);
	process.exitCode = 1;
}
