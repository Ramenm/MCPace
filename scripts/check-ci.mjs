#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import { runCiSequence } from "./lib/ci-sequence-runner.mjs";
import { runCiStep } from "./lib/ci-step-runner.mjs";
import { repoRoot } from "./lib/project-metadata.mjs";
import { childEnvForCommand } from "./lib/safe-child-env.mjs";
import {
	commandForPlatform,
	commandNeedsShell,
	windowsCommandShell,
} from "./lib/process.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const SHORT_TIMEOUT_MS = 3 * 60 * 1000;
// The Rust proof permits four 30-minute Cargo commands plus a bounded fmt
// check; keep the parent deadline above that theoretical sequential budget.
const ENDGAME_TIMEOUT_MS = 135 * 60 * 1000;
const NATIVE_PROOF_LABELS = new Set([
	"check:endgame",
	"proof:live-mcp-e2e",
]);
const RELEASE_BINARY = path.join(
	repoRoot,
	"target",
	"release",
	process.platform === "win32" ? "mcpace.exe" : "mcpace",
);

function nodeScript(scriptPath, args = [], timeoutMs = DEFAULT_TIMEOUT_MS) {
	return {
		name: scriptPath.replace(/^scripts\//, "").replace(/\.mjs$/, ""),
		command: process.execPath,
		args: [scriptPath, ...args],
		timeoutMs,
	};
}

function binScript(relativePath, args = [], timeoutMs = SHORT_TIMEOUT_MS) {
	return {
		name: relativePath.replace(/^node_modules\/\.bin\//, ""),
		command: commandForPlatform(path.join(repoRoot, relativePath)),
		args,
		timeoutMs,
	};
}

export const CI_STEPS = Object.freeze([
	{
		label: "lint:node-syntax",
		...nodeScript("scripts/check-node-syntax.mjs", ["--json"]),
	},
	{
		label: "lint:rust-static",
		...nodeScript("scripts/rust-static-guard.mjs", ["--json"]),
	},
	{
		label: "check:rust-boundaries",
		...nodeScript(
			"scripts/rust-boundary-contract.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:network-boundaries",
		...nodeScript(
			"scripts/network-boundary-audit.mjs",
			["--json", "--enforce"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:application-architecture",
		...nodeScript(
			"scripts/application-architecture-audit.mjs",
			["--json", "--enforce"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:approval-authority",
		...nodeScript(
			"scripts/approval-authority-audit.mjs",
			["--json", "--enforce"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:state-durability",
		...nodeScript(
			"scripts/state-durability-audit.mjs",
			["--json", "--enforce"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:nginx-proxy",
		...nodeScript(
			"scripts/check-nginx-proxy-contract.mjs",
			["--self-test", "--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "test:npm",
		...nodeScript("scripts/run-node-tests-standard.mjs"),
	},
	{
		label: "check:test-quality",
		...nodeScript(
			"scripts/test-quality-audit.mjs",
			["--json", "--check"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:platform",
		...nodeScript("scripts/platform-proof.mjs", ["--check"], SHORT_TIMEOUT_MS),
	},
	{
		label: "check:assurance",
		...nodeScript(
			"scripts/project-assurance.mjs",
			["--check"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:clean-archive",
		...nodeScript(
			"scripts/verify-clean-archive.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "inventory:modernization",
		...nodeScript(
			"scripts/modernization-inventory.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "inventory:legacy",
		...nodeScript(
			"scripts/legacy-subsystem-map.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:modernization-budget",
		...nodeScript(
			"scripts/verify-modernization-budget.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:dependency-policy",
		...nodeScript(
			"scripts/verify-dependency-policy.mjs",
			["--json", "--enforce-cargo-lock"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:workflow-policy",
		...nodeScript(
			"scripts/verify-workflow-policy.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:security-policy",
		...nodeScript("scripts/security-policy-check.mjs", [], SHORT_TIMEOUT_MS),
	},
	{
		label: "check:mcp-transport",
		...nodeScript(
			"scripts/mcp-transport-contract.mjs",
			["--json"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:supply-chain-evidence",
		...nodeScript(
			"scripts/supply-chain-evidence.mjs",
			["--json", "--enforce"],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:release-ready",
		...nodeScript(
			"scripts/release-readiness.mjs",
			["--json", "--enforce"],
			SHORT_TIMEOUT_MS,
		),
	},
	// Endgame owns the one live Rust proof invocation. Full CI writes host-local
	// binding evidence so the following live MCP proof can verify this OS binary.
	{
		label: "check:endgame",
		...nodeScript(
			"scripts/endgame-readiness.mjs",
			["--json", "--enforce", "--write-rust-proof"],
			ENDGAME_TIMEOUT_MS,
		),
	},
	{
		label: "proof:live-mcp-e2e",
		...nodeScript(
			"scripts/live-mcp-e2e-proof.mjs",
			["--json", "--write", "--binary", RELEASE_BINARY],
			SHORT_TIMEOUT_MS,
		),
	},
	{
		label: "check:package",
		...binScript("node_modules/.bin/publint", ["packages/npm/cli"]),
	},
	{
		label: "check:install-smoke",
		...nodeScript("scripts/install-smoke.mjs", [], SHORT_TIMEOUT_MS),
	},
	{
		label: "check:terminal",
		...nodeScript("scripts/terminal-contract.mjs", [], SHORT_TIMEOUT_MS),
	},
	{
		label: "proof:browser-lifecycle",
		...nodeScript("scripts/browser-lifecycle-proof.mjs", [], SHORT_TIMEOUT_MS),
	},
	{
		label: "check:publish-trust",
		...nodeScript("scripts/publish-trust-preflight.mjs", [], SHORT_TIMEOUT_MS),
	},
	{
		label: "release:dry-run",
		...nodeScript(
			"scripts/build-release-artifacts.mjs",
			["--json", "--dry-run", "--out-dir", "dist"],
			SHORT_TIMEOUT_MS,
		),
	},
]);

function parseArgs(argv) {
	return {
		json: argv.includes("--json"),
		list: argv.includes("--list"),
		skipNativeProofs: argv.includes("--skip-native-proofs"),
	};
}

function selectedSteps(args) {
	return args.skipNativeProofs
		? CI_STEPS.filter((step) => !NATIVE_PROOF_LABELS.has(step.label))
		: CI_STEPS;
}

function displayCommand(step) {
	return [step.command, ...step.args].join(" ");
}

function printJson(payload) {
	process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function runStep(step) {
	const needsShell = commandNeedsShell(step.command);
	const invocation = needsShell
		? {
			...step,
			command: windowsCommandShell(),
			args: ["/d", "/s", "/c", step.command, ...step.args],
		}
		: step;
	const result = await runCiStep(invocation, {
		cwd: repoRoot,
		env: childEnvForCommand(step.command),
		mirrorOutput: true,
		windowsHide: true,
	});
	return Object.freeze({ ...result, command: displayCommand(step) });
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const steps = selectedSteps(args);
	if (args.list) {
		const payload = {
			schema: "mcpace.ciEntrypoint.v1",
			profile: args.skipNativeProofs ? "without-native-proofs" : "full",
			steps: steps.map((step) => ({
				label: step.label,
				command: displayCommand(step),
				timeoutMs: step.timeoutMs,
			})),
		};
		if (args.json) printJson(payload);
		else
			process.stdout.write(
				`${payload.steps.map((step) => `${step.label}: ${step.command}`).join("\n")}\n`,
			);
		return 0;
	}

	const sequence = await runCiSequence(steps, {
		runStep,
		onStepStart(step) {
			process.stdout.write(`\n==> ${step.label}: ${displayCommand(step)}\n`);
		},
	});
	if (sequence.status === "fail") {
		const result = sequence.results.at(-1);
		const reason = result.timedOut
			? `timed out after ${result.timeoutMs}ms`
			: result.error ||
				`exit status ${result.status ?? "<null>"}${result.signal ? ` signal ${result.signal}` : ""}`;
		process.stderr.write(`\nFAIL check:ci step ${sequence.failedStep}: ${reason}\n`);
		if (args.json) {
			printJson({
				schema: "mcpace.ciEntrypoint.v1",
				status: "fail",
				failedStep: sequence.failedStep,
				results: sequence.results,
			});
		}
		return sequence.exitCode;
	}

	process.stdout.write("\nPASS check:ci entrypoint\n");
	if (args.json) {
		printJson({ schema: "mcpace.ciEntrypoint.v1", status: "pass", results: sequence.results });
	}
	return 0;
}

try {
	process.exitCode = await main();
} catch (error) {
	process.stderr.write(`${error?.stack || error}\n`);
	process.exitCode = 1;
}
