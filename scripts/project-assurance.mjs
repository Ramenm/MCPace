#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomicSync } from "./lib/atomic-fs.mjs";
import { sameStringRecord } from "./lib/proof-records.mjs";
import { generatedReportFreshness } from "./lib/report-freshness.mjs";
import {
	compareApplicationArchitectureBaseline,
	scanApplicationArchitecture,
} from "./lib/rust-application-architecture-scan.mjs";
import {
	compareNetworkBoundaryBaseline,
	scanRustNetworkBoundaries,
} from "./lib/rust-network-scan.mjs";
import {
	compareApprovalAuthorityBaseline,
	scanApprovalAuthority,
} from "./lib/rust-authority-scan.mjs";
import {
	compareStateDurabilityBaseline,
	scanStateDurability,
} from "./lib/rust-state-durability-scan.mjs";
import { deriveProjectName } from "./lib/project-metadata.mjs";
import {
	rustBuildProvenance,
	sha256File,
	verifyRustProofRecord,
} from "./lib/rust-build-provenance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const args = new Set(process.argv.slice(2));
const write = args.has("--write");
const check = args.has("--check");
const jsonOnly = args.has("--json");

function posix(relativePath) {
	return relativePath.split(path.sep).join("/");
}

function exists(relativePath) {
	return fs.existsSync(path.join(repoRoot, relativePath));
}

function read(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function readJson(relativePath) {
	try {
		return JSON.parse(read(relativePath));
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid JSON in ${posix(relativePath)}: ${detail}`, {
			cause: error,
		});
	}
}

function validLiveMcpProof(proof) {
	if (proof?.schema !== "mcpace.liveMcpE2eProof.v1" || proof.status !== "pass")
		return false;
	const requiredSteps = [
		"dashboard-add-disabled",
		"dashboard-enable",
		"dashboard-test",
		"client-initialize",
		"client-tools-list",
		"client-read-only-upstream-call",
		"runtime-resource-row",
		"process-tree-cleanup",
	];
	if (
		!requiredSteps.every((id) =>
			proof.steps?.some((step) => step.id === id && step.status === "pass"),
		)
	)
		return false;
	const provenance = rustBuildProvenance(repoRoot);
	const requiredProofInputs = [
		"package.json",
		"reports/rust-live-proof.json",
		"scripts/lib/rust-build-provenance.mjs",
		"scripts/live-mcp-e2e-proof.mjs",
	];
	const expectedProofInputs = Object.fromEntries(
		requiredProofInputs.map((relativePath) => [
			relativePath,
			sha256File(path.join(repoRoot, relativePath)),
		]),
	);
	const liveGenerator = expectedProofInputs["scripts/live-mcp-e2e-proof.mjs"];
	let verifiedRust;
	try {
		verifiedRust = verifyRustProofRecord({
			repoRoot,
			report: readJson("reports/rust-live-proof.json"),
			proofGeneratorPath: path.join(repoRoot, "scripts", "rust-live-proof.mjs"),
		});
	} catch {
		return false;
	}
	const snapshotsStable = [
		proof.proofInputSnapshots?.before,
		proof.proofInputSnapshots?.after,
	].every((snapshot) => sameStringRecord(snapshot, expectedProofInputs));
	return (
		sameStringRecord(proof.sourceFiles, provenance.fileHashes) &&
		sameStringRecord(proof.proofInputs, expectedProofInputs) &&
		proof.sourceFileCount === provenance.fileCount &&
		proof.sourceFingerprint === provenance.fingerprint &&
		proof.proofGeneratorSha256 === liveGenerator &&
		proof.binarySha256 === verifiedRust.binarySha256 &&
		proof.binaryStability?.stable === true &&
		proof.binaryStability?.strategy === "private-hash-verified-copy" &&
		proof.binaryStability?.selectedBeforeSha256 === proof.binarySha256 &&
		proof.binaryStability?.privateCopyBeforeSha256 === proof.binarySha256 &&
		proof.binaryStability?.privateCopyAfterSha256 === proof.binarySha256 &&
		proof.binaryStability?.selectedAfterSha256 === proof.binarySha256 &&
		proof.processTreeCleanup?.verified === true &&
		proof.processTreeCleanup?.containment?.endsWith("+verified-pids") &&
		proof.processTreeCleanup?.ownedPids?.length >= 1 &&
		snapshotsStable &&
		JSON.stringify(proof.rustBuildBinding) ===
			JSON.stringify(verifiedRust.rustBuildBinding)
	);
}

function validRustLiveProof(proof) {
	try {
		verifyRustProofRecord({
			repoRoot,
			report: proof,
			proofGeneratorPath: path.join(repoRoot, "scripts", "rust-live-proof.mjs"),
		});
		return true;
	} catch {
		return false;
	}
}

function readDashboardJs() {
	return [
		"src/dashboard/frontend/app.js",
		"src/dashboard/frontend/app.runtime.js",
		"src/dashboard/frontend/app.model.js",
		"src/dashboard/frontend/app.render.js",
		"src/dashboard/frontend/app.render.details.js",
		"src/dashboard/frontend/app.actions.js",
		"src/dashboard/frontend/app.boot.js",
	]
		.map((file) => read(file))
		.join("\n");
}

function all(...checks) {
	return checks.every(Boolean);
}

function claim({
	id,
	title,
	status,
	why,
	evidence = [],
	failureMode,
	nextCheck,
}) {
	return { id, title, status, why, evidence, failureMode, nextCheck };
}

function statusOrder(status) {
	return { fail: 0, warn: 1, unverified: 2, pass: 3 }[status] ?? -1;
}

function worstStatus(claims) {
	return (
		claims
			.map((item) => item.status)
			.sort((a, b) => statusOrder(a) - statusOrder(b))[0] ?? "unverified"
	);
}

function dashboardRouteCount() {
	const source = read("src/dashboard.rs");
	return [...source.matchAll(/\("(GET|POST|DELETE)",\s*"([^"]+)"\)/g)].length;
}

function buildAssurance() {
	const mcpSettings = readJson("mcp_settings.json");
	const packageJson = readJson("package.json");
	const manifest = readJson("release-manifest.json");
	const dashboardHtml = read("src/dashboard/index.html");
	const dashboardCss = read("src/dashboard/frontend/styles.css");
	const dashboardApp = readDashboardJs();
	const dashboardFrontend = `${dashboardHtml}\n${dashboardCss}\n${dashboardApp}`;
	const dashboardBackend = read("src/dashboard.rs");
	const overview = read("src/dashboard/overview.rs");
	const httpBoundary = read("src/dashboard/http_boundary.rs");
	const httpSession = read("src/dashboard/http_session.rs");
	const mcpHttp = read("src/dashboard/mcp_http.rs");
	const response = read("src/dashboard/response.rs");
	const dashboardTest = read("tests/node/dashboard-contract.test.mjs");
	const releaseTest = read("tests/node/docs-and-package.test.mjs");
	const serverModel = read("src/server/model.rs");
	const packageScripts = packageJson.scripts ?? {};
	const platformProof = exists("reports/platform-proof.json")
		? readJson("reports/platform-proof.json")
		: null;
	const liveMcpProof = exists("reports/live-mcp-e2e-proof.json")
		? readJson("reports/live-mcp-e2e-proof.json")
		: null;
	const rustLiveProof = exists("reports/rust-live-proof.json")
		? readJson("reports/rust-live-proof.json")
		: null;
	const liveMcpProofValid = validLiveMcpProof(liveMcpProof);
	const rustLiveProofValid = validRustLiveProof(rustLiveProof);
	const platformWorkflow = exists(".github/workflows/platform-proof.yml")
		? read(".github/workflows/platform-proof.yml")
		: "";
	const cargoToml = read("Cargo.toml");
	const networkBoundary = compareNetworkBoundaryBaseline(
		scanRustNetworkBoundaries(repoRoot),
		readJson("reports/network-boundary-baseline.json"),
	);
	const networkBoundaryStatus =
		networkBoundary.status !== "pass"
			? "fail"
			: networkBoundary.closureStatus === "closed"
				? "pass"
				: "warn";
	const applicationArchitecture = compareApplicationArchitectureBaseline(
		scanApplicationArchitecture(repoRoot),
		readJson("reports/application-architecture-baseline.json"),
	);
	const applicationArchitectureStatus =
		applicationArchitecture.status !== "pass"
			? "fail"
			: applicationArchitecture.closureStatus === "closed"
				? "pass"
				: "warn";
	const approvalAuthority = compareApprovalAuthorityBaseline(
		scanApprovalAuthority(repoRoot),
		readJson("reports/approval-authority-baseline.json"),
	);
	const approvalAuthorityStatus =
		approvalAuthority.status !== "pass"
			? "fail"
			: approvalAuthority.closureStatus === "closed"
				? "pass"
				: "warn";
	const stateDurability = compareStateDurabilityBaseline(
		scanStateDurability(repoRoot),
		readJson("reports/state-durability-baseline.json"),
	);
	const stateDurabilityStatus =
		stateDurability.status !== "pass"
			? "fail"
			: stateDurability.closureStatus === "closed"
				? "pass"
				: "warn";

	const claims = [
		claim({
			id: "safe-empty-default",
			title: "Fresh bundle starts with no silently enabled upstream server",
			status:
				Object.keys(mcpSettings.mcpServers ?? {}).length === 0
					? "pass"
					: "fail",
			why: "A user should not accidentally expose filesystem, memory, browser, or shell tools just by installing MCPace.",
			evidence: [
				"mcp_settings.json:mcpServers",
				"README.md:does not add a filesystem server",
			],
			failureMode:
				"Silent default tools would make the dashboard look useful while hiding a high-risk permission grant.",
			nextCheck:
				"Install one explicit server, verify it stays disabled by default, then run Test manually.",
		}),
		claim({
			id: "user-readiness",
			title:
				"Dashboard starts with a backend-owned foundation verdict, not raw internals",
			status: all(
				overview.includes("mcpace.dashboardFoundation.v1"),
				overview.includes("build_dashboard_foundation_json"),
				dashboardHtml.includes('id="base-setup"'),
				dashboardFrontend.includes("renderBaseSetup"),
				/buildFoundationModelFromOverview\(\s*overview\.dashboardFoundation/.test(
					dashboardFrontend,
				),
			)
				? "pass"
				: "fail",
			why: "The first screen should answer the base setup path: backend, client, source, tools, and routing.",
			evidence: [
				"src/dashboard/overview.rs:dashboardFoundation",
				"src/dashboard/frontend/app.render.js:renderBaseSetup",
			],
			failureMode:
				"Users see many facts but cannot decide what basic setup step to complete next.",
			nextCheck:
				"Open dashboard after mcpace up and confirm the base foundation changes when no servers, parked servers, unchecked servers, and ready servers are present.",
		}),
		claim({
			id: "operator-plan",
			title: "Backend produces a per-server operator plan and runbook",
			status: all(
				overview.includes("mcpace.operatorPlan.v1"),
				overview.includes("build_operator_plan_json"),
				overview.includes("operator_commands"),
				dashboardFrontend.includes("renderServerRunbook"),
			)
				? "pass"
				: "fail",
			why: "Per-server UI should be driven by backend evidence: lane, blocker, next action, and commands to run.",
			evidence: [
				"src/dashboard/overview.rs:operatorPlan",
				"src/dashboard/frontend/app.render.js:renderServerRunbook",
			],
			failureMode:
				"Frontend invents readiness from partial fields and drifts away from backend runtime truth.",
			nextCheck:
				"Compare each server row with mcpace advanced server capabilities <name> --json and verify the same launch/evidence/policy direction.",
		}),
		claim({
			id: "runtime-control-plane",
			title:
				"Runtime control combines live evidence, risk, parallelism, isolation, and resource budgets",
			status: all(
				overview.includes("mcpace.runtimeControlPlane.v1"),
				overview.includes("toolRisk"),
				overview.includes("parallelism"),
				overview.includes("isolation"),
				overview.includes("resourceBudget"),
				overview.includes("mcpace.serverResourceMonitoring.v1"),
				dashboardFrontend.includes("renderRuntimeControl"),
			)
				? "pass"
				: "fail",
			why: "A useful MCP runtime manager must not stop at server lists; it should explain when to probe, serialize, approve, restrict, or sandbox each server.",
			evidence: [
				"src/dashboard/overview.rs:runtimeControlPlane",
				"src/dashboard/overview.rs:serverResourceMonitoring",
				"src/dashboard/frontend/app.render.js:renderRuntimeControl",
			],
			failureMode:
				"The UI claims readiness without connecting tool evidence, risk, concurrency, isolation, and observed resource use.",
			nextCheck:
				"Run a harmless upstream_call and verify /api/resources reports a live per-server session row with pid/resource data.",
		}),
		claim({
			id: "frontend-backend-contract",
			title:
				"Dashboard frontend calls are covered by backend routes and DOM contract tests",
			status: all(
				dashboardTest.includes("frontend references only backend routes"),
				dashboardTest.includes("element registry only points"),
				dashboardTest.includes("action payload contract"),
			)
				? "pass"
				: "fail",
			why: "UI can be pretty but useless if buttons, routes, payload keys, or DOM ids drift independently.",
			evidence: [
				"tests/node/dashboard-contract.test.mjs",
				`src/dashboard.rs:${dashboardRouteCount()} static routes`,
			],
			failureMode:
				"A user clicks Enable/Test/Add server and nothing real happens, or an action reaches backend with the wrong JSON.",
			nextCheck:
				"Run npm run check before every release and add a new assertion for every new UI action.",
		}),
		claim({
			id: "server-launch-visible",
			title: "Each server exposes how it starts without leaking secrets",
			status: all(
				serverModel.includes("sourceCommand"),
				serverModel.includes("sourceArgs"),
				serverModel.includes("sourceEnvNames"),
				serverModel.includes("sourceHeaderNames"),
				overview.includes("launch_command_for_server"),
				dashboardFrontend.includes("sourceEnvNames"),
			)
				? "pass"
				: "fail",
			why: "A user must see command/URL, but only names of env/header keys, never secret values.",
			evidence: [
				"src/server/model.rs:sourceCommand/sourceArgs/sourceEnvNames/sourceHeaderNames",
				"src/dashboard/overview.rs:launch_command_for_server",
			],
			failureMode:
				"The dashboard either cannot explain what will run, or it leaks tokens/API keys.",
			nextCheck:
				"Create a server with env/header config and verify dashboard shows key names only.",
		}),
		claim({
			id: "add-server-preflight",
			title:
				"Adding a server by command is preflighted and does not execute shell compositions",
			status: all(
				dashboardBackend.includes("command_line_uses_shell_composition"),
				dashboardFrontend.includes("commandLineLooksComposed"),
				dashboardBackend.includes(
					"server install commandLine cannot contain control characters or newlines",
				),
				dashboardFrontend.includes('postServerAction("server-install-command"'),
			)
				? "pass"
				: "fail",
			why: "Paste-a-command UX is useful only if it is a source-record workflow, not a hidden arbitrary shell execution path.",
			evidence: [
				"src/dashboard.rs:write_server_install_command_action",
				"src/dashboard/frontend/app.js:commandLineLooksComposed",
			],
			failureMode:
				"A malicious or accidental command line can chain extra operations through ;, &&, pipes, redirects, backticks, or command substitution.",
			nextCheck:
				"Try npx/uvx/url/local-path examples and then try blocked shell-composition strings; all blocked strings should be rejected before install.",
		}),
		claim({
			id: "http-boundary",
			title:
				"Local Streamable HTTP boundary has explicit origin/header/session checks",
			status: all(
				httpBoundary.includes("is_allowed_local_authority"),
				httpBoundary.includes("localhost"),
				mcpHttp.includes("missing required Accept header entries"),
				mcpHttp.includes("missing required Content-Type header"),
				httpSession.includes("MCP-Protocol-Version"),
				response.includes("X-Frame-Options"),
			)
				? "pass"
				: "fail",
			why: "Local HTTP MCP endpoints need browser-facing hardening: origin/host checks, expected content types, session binding, and hardened dashboard responses.",
			evidence: [
				"src/dashboard/http_boundary.rs",
				"src/dashboard/mcp_http.rs",
				"src/dashboard/http_session.rs",
				"src/dashboard/response.rs",
			],
			failureMode:
				"Browser-origin or DNS-rebinding style access can reach a local MCP endpoint without the user intending it.",
			nextCheck:
				"Run negative HTTP tests for bad Origin, bad Host, missing Accept, missing Content-Type, reused request id, and stale session id.",
		}),
		claim({
			id: "outbound-network-boundary",
			title:
				networkBoundaryStatus === "pass"
					? "Outbound network policy has source and native runtime closure"
					: networkBoundaryStatus === "warn"
						? "Outbound network boundary has no untracked drift but runtime closure is incomplete"
						: "Outbound network boundary drift invalidates the security model",
			status: networkBoundaryStatus,
			why:
				"Hostname and URL syntax checks are not SSRF closure. Every concrete DNS answer must be classified after resolution, and connectors must consume only a validated target rather than re-resolving raw authority.",
			evidence: [
				"reports/network-boundary-baseline.json",
				"scripts/network-boundary-audit.mjs",
				"scripts/lib/outbound-policy-model.mjs",
				"tests/fixtures/outbound-policy-corpus.json",
			],
			failureMode:
				networkBoundaryStatus === "fail"
					? "A new or moved raw DNS/socket/HTTP boundary bypasses the exact reviewed inventory."
					: "Generic HTTP clients can still resolve or re-resolve a host after source-level syntax checks and reach denied address classes.",
			nextCheck:
				networkBoundaryStatus === "pass"
					? "Keep the exact boundary baseline empty of runtime-debt entries and rerun native negative tests after connector changes."
					: "Implement a native ValidatedOutboundTarget resolver/connector, prove mixed-answer and rebinding denial in Rust tests, then remove every runtime-debt baseline entry.",
		}),
		claim({
			id: "application-architecture-boundary",
			title:
				applicationArchitectureStatus === "pass"
					? "Typed application boundaries have replaced CLI bridges and dependency cycles"
					: applicationArchitectureStatus === "warn"
						? "Internal CLI bridges and dependency cycles are exactly ratcheted but still open"
						: "Application architecture drift invalidates the migration boundary",
			status: applicationArchitectureStatus,
			why:
				"CLI argv/stdout framing is an interface adapter, not an internal application API. Bidirectional module dependencies make state ownership, authority, and error semantics harder to preserve.",
			evidence: [
				"reports/application-architecture-baseline.json",
				"scripts/application-architecture-audit.mjs",
				"scripts/lib/rust-application-architecture-scan.mjs",
				"docs/superpowers/specs/2026-07-28-application-boundary-ratchet-design.md",
			],
			failureMode:
				applicationArchitectureStatus === "fail"
					? "A new or moved CLI bridge or dependency cycle bypasses the exact reviewed migration inventory."
					: "Interfaces continue to communicate through CLI serialization and feature modules remain mutually dependent, so typed errors and authority can be lost across internal boundaries.",
			nextCheck:
				applicationArchitectureStatus === "pass"
					? "Keep the application architecture baseline empty of runtime debt and reject new interface-to-interface dependencies."
					: "Replace dashboard and MCP CLI bridges with typed application queries/commands, then break each dependency cycle and delete the corresponding exact baseline entry.",
		}),
		claim({
			id: "approval-authority-boundary",
			title:
				approvalAuthorityStatus === "pass"
					? "One-time approval receipts own every privileged grant path"
					: approvalAuthorityStatus === "warn"
						? "Caller-controlled approval authority is exactly ratcheted but still open"
						: "Approval authority drift invalidates the trust boundary",
			status: approvalAuthorityStatus,
			why:
				"Caller-supplied allow booleans, risk-class arrays, descriptions, and environment flags are data, not authority. Privileged dispatch requires a server-issued, principal-bound, action-bound, expiring, one-time receipt consumed before execution.",
			evidence: [
				"reports/approval-authority-baseline.json",
				"scripts/approval-authority-audit.mjs",
				"scripts/lib/approval-receipt-model.mjs",
				"tests/node/approval-receipt-model.test.mjs",
				"docs/superpowers/handoffs/06-approval-receipts.md",
			],
			failureMode:
				approvalAuthorityStatus === "fail"
					? "A new or moved caller-controlled grant path bypasses the exact reviewed inventory."
					: "Caller-controlled allow fields and environment bypasses can still authorize behavior without an unforgeable, single-use server capability.",
			nextCheck:
				approvalAuthorityStatus === "pass"
					? "Keep the authority baseline empty and require ConsumedApprovalReceipt at every privileged sink."
					: "Implement native ConsumedApprovalReceipt enforcement, remove caller allow grants from privileged decisions, and delete each exact runtime-debt baseline entry.",
		}),
		claim({
			id: "state-durability-boundary",
			title:
				stateDurabilityStatus === "pass"
					? "Persistent state transitions have epoch-fenced durable closure"
					: stateDurabilityStatus === "warn"
						? "Persistent state durability is exactly ratcheted but native closure is incomplete"
						: "Persistent state durability drift invalidates crash-consistency claims",
			status: stateDurabilityStatus,
			why:
				"Missing state is not corrupted state. Durable transitions require versioned envelopes, epoch plus generation fencing, whole-envelope integrity, failure-atomic replace, explicit corruption quarantine, and success audit only after commit.",
			evidence: [
				"reports/state-durability-baseline.json",
				"scripts/state-durability-audit.mjs",
				"scripts/lib/rust-state-durability-scan.mjs",
				"scripts/lib/versioned-state-model.mjs",
				"tests/node/versioned-state-model.test.mjs",
			],
			failureMode:
				stateDurabilityStatus === "fail"
					? "A new, moved, or reclassified silent persistence boundary bypasses the exact reviewed inventory."
					: "Production Rust paths can still suppress read/delete failures, write state outside an atomic boundary, or remove lock files without durable owner fencing.",
			nextCheck:
				stateDurabilityStatus === "pass"
					? "Keep the state durability baseline empty of runtime debt and prove every new persisted state transition under crash and repair tests."
					: "Migrate open Rust paths to epoch-fenced repositories with durable replace, owner-token cleanup, explicit corruption repair, and commit-ordered audit; then remove each exact runtime-debt baseline entry.",
		}),
		claim({
			id: "human-in-loop-tools",
			title:
				"Tools are not treated as trusted until visible evidence and an explicit operator action exist",
			status: all(
				overview.includes("tools/list evidence"),
				overview.includes("no tools/list evidence is assumed"),
				overview.includes(
					"Run Test to collect initialize and tools/list evidence",
				),
				dashboardFrontend.includes("Test"),
			)
				? "pass"
				: "fail",
			why: "MCP tools expose external actions; the UI should make tool exposure and evidence visible instead of quietly trusting package names.",
			evidence: [
				"src/dashboard/overview.rs:operator_plan_for_server",
				"src/dashboard/frontend/app.render.js:server-test",
			],
			failureMode:
				"The user thinks a server is ready just because it is configured, even though no live initialize/tools-list proof exists.",
			nextCheck:
				"For a new server: add disabled, enable intentionally, run Test once, compare tool names/count with server capabilities JSON.",
		}),
		claim({
			id: "release-reproducibility",
			title:
				"Release artifact is manifest-driven and excludes heavy/runtime directories",
			status: all(
				manifest.includePaths.includes("tests/node"),
				manifest.includePaths.includes("scripts/build-release-artifacts.mjs"),
				releaseTest.includes("source bundle excludes"),
				releaseTest.includes("release manifest matches"),
			)
				? "pass"
				: "fail",
			why: "A reliable project review needs a deterministic source bundle with tests, scripts, schemas, docs, and no node_modules/.git/target/dist cargo.",
			evidence: [
				"release-manifest.json",
				"scripts/build-release-artifacts.mjs",
				"tests/node/docs-and-package.test.mjs",
			],
			failureMode:
				"The archive looks complete but omits checks or includes local build/cache state that hides reproducibility issues.",
			nextCheck:
				"Run npm run build:release-artifacts and verify zipVerification.status is pass.",
		}),
		claim({
			id: "platform-proof-matrix",
			title: "Linux, macOS, and Windows have an explicit static proof plan",
			status: all(
				platformProof?.overall === "pass",
				platformProof?.evidenceKind === "static-plan-contract",
				platformProof?.executionEvidence === false,
				platformWorkflow.includes("macos-latest"),
				platformWorkflow.includes("windows-latest"),
				platformWorkflow.includes("ubuntu-latest"),
				packageScripts["check:platform"],
				packageScripts["platform:binary-smoke"],
			)
				? "pass"
				: "fail",
			why: "This claim proves the declared cross-platform plan and smoke coverage only. Actual readiness still requires successful Node checks, Rust build/test, and native binary smoke artifacts from each desktop OS.",
			evidence: [
				".github/workflows/platform-proof.yml",
				"reports/platform-proof.json",
				"scripts/platform-binary-smoke.mjs",
			],
			failureMode:
				"The project appears portable while Windows/macOS path, shell, process, service, or binary resolution code is untested.",
			nextCheck:
				"Run the manual platform-proof workflow with full=true and retain per-OS artifacts bound to the release commit; the static report alone is not execution evidence.",
		}),
		claim({
			id: "console-ui-scope",
			title:
				"Console UI scope avoids pulling Tauri before platform proof is green",
			status: all(
				platformProof?.uiDecision?.decision?.includes("Tauri"),
				platformProof?.uiDecision?.nextTuiGate?.includes("Ratatui"),
				!/\btauri\b/i.test(cargoToml),
			)
				? "pass"
				: "fail",
			why: "Tauri is the right family for a packaged desktop webview, not a terminal UI. The safer console path is to reuse backend readiness/operatorPlan in a future Ratatui TUI after native platform proof passes.",
			evidence: ["reports/platform-proof.md:Console UI decision", "Cargo.toml"],
			failureMode:
				"A heavy desktop shell duplicates dashboard logic before the native CLI/runtime has been proven on Linux/macOS/Windows.",
			nextCheck:
				"After platform-proof is green on all OS families, add `mcpace tui` as a thin terminal view over userReadiness/operatorPlan.",
		}),
		claim({
			id: "rust-runtime-unverified-here",
			title: rustLiveProofValid
				? "Rust check/test/format/Clippy and release build are source-bound"
				: "Rust compile/clippy/test pass remains a required live gate",
			status: rustLiveProofValid ? "pass" : "warn",
			why: rustLiveProofValid
				? "The tracked Rust live proof records a stable full build-input fingerprint and the SHA-256 of the release binary produced after all locked Cargo gates passed."
				: "Static assurance does not execute cargo itself; the release gate still requires rustfmt, clippy, tests, and a release build on a Rust 1.95.0 host.",
			evidence: rustLiveProofValid
				? ["reports/rust-live-proof.json", "scripts/rust-live-proof.mjs"]
				: [
						"package.json:check:rust",
						"scripts/cargo-task.mjs",
						"rust-toolchain.toml",
					],
			failureMode:
				"Dashboard/static contracts are green but the shipped native binary fails to build or runtime paths fail under Cargo tests.",
			nextCheck: rustLiveProofValid
				? "Regenerate the proof after any Rust build-input or proof-generator change."
				: "Run on a Rust host: rustup toolchain install 1.95.0 && npm run proof:rust-live:enforce -- --write.",
		}),
		claim({
			id: "live-e2e-unverified-here",
			title: liveMcpProofValid
				? "Live add-enable-test-upstream-call path is proven on this source"
				: "Live add-enable-test-upstream-call path needs one real target-machine proof",
			status: liveMcpProofValid ? "pass" : "warn",
			why: liveMcpProofValid
				? "A source-bound proof used dashboard add/enable/Test, initialized a real /mcp client, listed adapter tools, executed one harmless read-only upstream_call, and observed its runtime resource row."
				: "Static checks show wiring and contracts, but user confidence also needs one real server and one real client call through /mcp.",
			evidence: liveMcpProofValid
				? ["reports/live-mcp-e2e-proof.json", "scripts/live-mcp-e2e-proof.mjs"]
				: [
						"scripts/live-mcp-e2e-proof.mjs",
						"src/dashboard/overview.rs:flow",
						"tests/node/dashboard-contract.test.mjs",
					],
			failureMode:
				"Everything is connected in source, but target OS process spawning, firewall, client config path, or upstream stdio runtime fails in practice.",
			nextCheck: liveMcpProofValid
				? "Repeat proof:live-mcp-e2e on each release target after building the final binary."
				: "Run npm run proof:live-mcp-e2e:write with a current MCPace binary.",
		}),
	];

	const failCount = claims.filter((item) => item.status === "fail").length;
	const warnCount = claims.filter((item) => item.status === "warn").length;
	const passCount = claims.filter((item) => item.status === "pass").length;
	const overall =
		failCount > 0 ? "fail" : warnCount > 0 ? "needs-live-rust-proof" : "pass";

	return {
		schema: "mcpace.projectAssurance.v1",
		generatedAt: new Date().toISOString(),
		root: ".",
		rootName: deriveProjectName(),
		overall,
		summary: {
			pass: passCount,
			warn: warnCount,
			fail: failCount,
			worstStatus: worstStatus(claims),
		},
		reviewModel: [
			{
				question: "What should a normal user see?",
				answer:
					"One readiness verdict, endpoint, server launch command/URL, evidence state, and one safe next action.",
			},
			{
				question: "What should an operator see?",
				answer:
					"Per-server lane, blockers, safeguards, recommended policy, command runbook, and whether policy drift exists.",
			},
			{
				question: "What should stay hidden by default?",
				answer:
					"Secret values, raw JSON/logs, manual concurrency controls, and disabled tools represented as usable.",
			},
			{
				question: "What proves the product is smarter?",
				answer:
					"Backend evidence drives UI decisions; package names alone do not grant trust; runtimeControlPlane ties evidence, risk, isolation, resources, and parallelism into one reviewable model.",
			},
		],
		correctVerificationFlow: [
			"Static source contract: npm run check:assurance and npm run check.",
			"Release contract: npm run build:release-artifacts and inspect zipVerification.status.",
			"Platform static contract: npm run check:platform and inspect reports/platform-proof.md.",
			"Rust host contract: npm run check:rust and cargo build --release on a machine with Rust 1.95.0.",
			"Live user contract: mcpace up, open dashboard, add one harmless server disabled, enable intentionally, run Test once.",
			"MCP client contract: point one client at /mcp, run tools/list, then one read-only upstream_call.",
			"Security negative contract: bad Origin/Host/content headers/session/request-id tests must fail closed.",
			"Outbound network contract: the exact boundary audit must have no drift; production closure additionally requires native post-DNS ValidatedOutboundTarget tests.",
			"Application architecture contract: exact CLI bridge and dependency-cycle inventories must not drift; closure requires typed application commands and an acyclic top-level graph.",
			"Persistent state contract: exact suppression/write/delete/lock inventories must not drift; closure requires epoch-fenced durable repositories, explicit repair, and commit-ordered audit.",
		],
		claims,
	};
}

function renderMarkdown(report) {
	const lines = [];
	lines.push("# MCPace assurance review");
	lines.push("");
	lines.push(
		"Generated by `npm run assurance`. This report answers: what is smart/useful, what is proven, what is still unproven, and how to review the product without fooling yourself.",
	);
	lines.push("");
	lines.push(`- Overall: **${report.overall}**`);
	lines.push(
		`- Claims: ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail`,
	);
	lines.push("");
	lines.push("## How to look at the product");
	lines.push("");
	for (const item of report.reviewModel) {
		lines.push(`- **${item.question}** ${item.answer}`);
	}
	lines.push("");
	lines.push("## Correct verification flow");
	lines.push("");
	for (
		let index = 0;
		index < report.correctVerificationFlow.length;
		index += 1
	) {
		lines.push(`${index + 1}. ${report.correctVerificationFlow[index]}`);
	}
	lines.push("");
	lines.push("## Assurance claims");
	lines.push("");
	lines.push("| Status | Claim | Why it matters | Evidence | Next check |");
	lines.push("|---|---|---|---|---|");
	for (const item of report.claims) {
		const evidence = item.evidence.map((value) => `\`${value}\``).join("<br>");
		lines.push(
			`| ${item.status} | ${item.title.replace(/\|/g, "\\|")} | ${item.why.replace(/\|/g, "\\|")} | ${evidence || "—"} | ${item.nextCheck.replace(/\|/g, "\\|")} |`,
		);
	}
	lines.push("");
	lines.push("## How to identify wrong vs right states");
	lines.push("");
	lines.push(
		"- **Right:** empty install exposes no upstream tools; user adds one server intentionally; dashboard shows command, evidence, and one next action.",
	);
	lines.push(
		"- **Right:** ready means live `initialize + tools/list` evidence exists, not just a package name or config entry.",
	);
	lines.push(
		"- **Right:** sensitive/stateful/external servers stay serialized/session/project-isolated until stronger evidence exists.",
	);
	lines.push(
		"- **Wrong:** UI claims a server is usable while it is disabled, untested, missing launch metadata, or blocked by policy/source mismatch.",
	);
	lines.push(
		"- **Wrong:** a pasted command can chain shell operations, leak env/header values, or auto-enable tools without explicit Test.",
	);
	lines.push(
		"- **Wrong:** green Node tests are treated as production proof without Rust build and one live MCP client call.",
	);
	lines.push("");
	return `${lines.join("\n")}\n`;
}

const report = buildAssurance();
const markdown = renderMarkdown(report);
const freshnessFindings =
	check || args.has("--ci")
		? generatedReportFreshness({
				repoRoot,
				jsonPath: "reports/assurance.json",
				expectedReport: report,
				markdownPath: "reports/assurance.md",
				expectedMarkdown: markdown,
			})
		: [];
if (write) {
	const reportsDir = path.join(repoRoot, "reports");
	fs.mkdirSync(reportsDir, { recursive: true });
	writeFileAtomicSync(
		path.join(reportsDir, "assurance.json"),
		JSON.stringify(report, null, 2) + "\n",
		{ mode: 0o644 },
	);
	writeFileAtomicSync(
		path.join(reportsDir, "assurance.md"),
		markdown,
		{ mode: 0o644 },
	);
}

if (jsonOnly) {
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else if (check || args.has("--ci")) {
	process.stdout.write(
		`MCPace assurance: ${report.overall} (${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail)\n`,
	);
} else if (!write) {
	process.stdout.write(markdown);
}

if ((check || args.has("--ci")) && freshnessFindings.length > 0) {
	process.stderr.write(
		`MCPace assurance reports are stale:\n- ${freshnessFindings.join("\n- ")}\n`,
	);
}
if (
	(check || args.has("--ci")) &&
	(report.summary.fail > 0 || freshnessFindings.length > 0)
) {
	if (report.summary.fail > 0) {
		process.stderr.write(
			`MCPace assurance failed: ${report.summary.fail} failed claim(s).\n`,
		);
	}
	process.exit(1);
}
