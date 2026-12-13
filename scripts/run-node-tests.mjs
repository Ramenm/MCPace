#!/usr/bin/env node
import process from "node:process";
import { repoRoot } from "./lib/project-metadata.mjs";
import { discoverTestFiles, NODE_TEST_ROOTS } from "./lib/test-discovery.mjs";
import { runTestProcess } from "./lib/test-process-runner.mjs";
import {
	createTestRunPlan,
	parseTestRunOptions,
} from "./lib/test-run-plan.mjs";

const TEST_CHUNK_TIMEOUT_MS = 10 * 60 * 1000;
const TEST_CHUNK_OUTPUT_LIMIT = 32 * 1024 * 1024;

function collectTests() {
	return discoverTestFiles(repoRoot, NODE_TEST_ROOTS);
}

async function runTestFiles(files, quiet) {
	if (!quiet) {
		process.stdout.write(`\n# MCPace node test chunk (${files.length} files)\n`);
		for (const file of files) process.stdout.write(`# ${file}\n`);
	}
	return runTestProcess(process.execPath, ["--test", ...files], {
		cwd: repoRoot,
		env: process.env,
		timeoutMs: TEST_CHUNK_TIMEOUT_MS,
		maxOutputBytes: TEST_CHUNK_OUTPUT_LIMIT,
		cleanupGraceMs: 1_000,
		cleanupVerifyMs: 5_000,
		pollIntervalMs: 20,
		mirrorOutput: !quiet,
		windowsHide: true,
	});
}

function failureStatus(result) {
	if (result.reason === "timeout") return "timeout";
	if (result.reason === "output-limit") return "output limit";
	if (Number.isInteger(result.exitCode) && result.exitCode !== 0) {
		return `exit status ${result.exitCode}`;
	}
	if (result.signal) return `signal ${result.signal}`;
	if (result.error) return result.error;
	return result.reason || "unknown child-process failure";
}

async function main() {
	const options = parseTestRunOptions(process.argv.slice(2));
	const allTests = collectTests();
	const plan = createTestRunPlan(allTests, options);

	if (options.list) {
		process.stdout.write(
			`${JSON.stringify(
				{
					schema: "mcpace.nodeTestRunPlan.v1",
					options,
					...plan,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	if (plan.seed !== null) {
		process.stdout.write(`# MCPace node test shuffle seed: ${plan.seed}\n`);
	}
	let passed = 0;
	for (const round of plan.rounds) {
		if (plan.repeat > 1) {
			process.stdout.write(`\n# MCPace node test round ${round.index + 1}/${plan.repeat}\n`);
		}
		for (const chunk of round.chunks) {
			const result = await runTestFiles(chunk, options.quiet);
			if (!result.ok) {
				process.stderr.write(
					`\nFAIL node test chunk ${chunk[0]}..${chunk[chunk.length - 1]}: ${failureStatus(result)}\n`,
				);
				if (options.quiet) {
					process.stderr.write(`${result.stdout || ""}${result.stderr || ""}`);
				}
				process.exitCode =
					Number.isInteger(result.exitCode) && result.exitCode !== 0
						? result.exitCode
						: 1;
				return;
			}
			passed += chunk.length;
			if (options.quiet) {
				for (const file of chunk) {
					const roundLabel = plan.repeat > 1 ? ` [round ${round.index + 1}]` : "";
					process.stdout.write(`PASS ${file}${roundLabel}\n`);
				}
			}
		}
	}

	const denominator = plan.totalFileExecutions;
	const detail = plan.repeat > 1
		? ` (${plan.selectedCount} unique x ${plan.repeat} rounds)`
		: "";
	process.stdout.write(`\nPASS node test files: ${passed}/${denominator}${detail}\n`);
}

try {
	await main();
} catch (error) {
	process.stderr.write(`${error?.stack ?? error}\n`);
	process.exitCode = 1;
}
