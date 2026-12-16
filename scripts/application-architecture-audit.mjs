#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
	compareApplicationArchitectureBaseline,
	scanApplicationArchitecture,
} from "./lib/rust-application-architecture-scan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, "..");

function parseArgs(argv) {
	const options = {
		repoRoot: defaultRepoRoot,
		baselinePath: null,
		json: false,
		enforce: false,
		requireClosure: false,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === "--json") options.json = true;
		else if (token === "--enforce") options.enforce = true;
		else if (token === "--require-closure") options.requireClosure = true;
		else if (token === "--repo" || token === "--baseline") {
			const value = argv[index + 1];
			if (!value || value.startsWith("--")) throw new Error(`${token} requires a value`);
			index += 1;
			if (token === "--repo") options.repoRoot = path.resolve(value);
			else options.baselinePath = path.resolve(value);
		} else throw new Error(`unknown option: ${token}`);
	}
	if (!options.baselinePath) {
		options.baselinePath = path.join(options.repoRoot, "reports", "application-architecture-baseline.json");
	}
	return options;
}

function render(report) {
	return [
		`MCPace application architecture audit: ${report.status}`,
		`Closure: ${report.closureStatus}`,
		`Modules/edges: ${report.summary.modules}/${report.summary.edges}`,
		`CLI bridges/cycles: ${report.summary.cliBridges}/${report.summary.cycles}`,
		`Remaining runtime debt: ${report.remainingRuntimeDebt}`,
		`Unexpected/stale/baseline errors: ${report.summary.unexpected}/${report.summary.stale}/${report.summary.baselineErrors}`,
	].join("\n");
}

try {
	const options = parseArgs(process.argv.slice(2));
	const baseline = JSON.parse(fs.readFileSync(options.baselinePath, "utf8"));
	const report = compareApplicationArchitectureBaseline(
		scanApplicationArchitecture(options.repoRoot),
		baseline,
	);
	process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${render(report)}\n`);
	if ((options.enforce && report.status !== "pass") ||
		(options.requireClosure && (report.status !== "pass" || report.closureStatus !== "closed"))) {
		process.exitCode = 1;
	}
} catch (error) {
	process.stderr.write(`${error?.stack ?? error}\n`);
	process.exitCode = 1;
}
