import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
	compareNetworkBoundaryBaseline,
	scanRustNetworkBoundaries,
} from "../../scripts/lib/rust-network-scan.mjs";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";

function fixtureRepo() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-network-audit-"));
	fs.mkdirSync(path.join(root, "src", "network", "tests"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "src", "network.rs"),
		String.raw`use std::net::{TcpStream, ToSocketAddrs};
use ureq::Agent;

const TEXT: &str = "TcpStream::connect_timeout and agent.get(raw_url)";
const RAW: &str = r###"(host, 443).to_socket_addrs()"###;
// TcpStream::connect("ignored")
/* agent.post(raw_url); /* nested TcpStream::connect */ */

fn bounded_agent() {
    let _agent = Agent::config_builder().build().new_agent();
}

fn connect_raw(host: &str, raw_url: &str, agent: &ureq::Agent) {
    let addresses = (host, 443).to_socket_addrs().unwrap();
    for address in addresses {
        let _ = TcpStream::connect_timeout(&address, std::time::Duration::from_secs(1));
    }
    let _ = agent.get(raw_url).call();
}

fn typed_transport(raw_url: &str, transport: &ureq::Agent) {
    let _ = transport.post(raw_url).call();
}

fn locally_constructed(raw_url: &str) {
    let outbound = Agent::config_builder().build().new_agent();
    let _ = outbound.delete(raw_url).call();
}

#[cfg(test)]
mod inline_tests {
    fn ignored() {
        let _ = ureq::get("https://ignored.invalid");
        let _ = TcpStream::connect("127.0.0.1:1");
    }
}
`,
	);
	fs.writeFileSync(
		path.join(root, "src", "test_support_tests.rs"),
		"fn test_only() { let _ = TcpStream::connect(\"127.0.0.1:1\"); }\n",
	);
	fs.writeFileSync(
		path.join(root, "src", "network", "tests.rs"),
		"fn test_only() { let _ = TcpStream::connect(\"127.0.0.1:1\"); }\n",
	);
	fs.writeFileSync(
		path.join(root, "src", "network", "tests", "helper.rs"),
		"fn test_only() { let _ = ureq::get(\"https://ignored.invalid\"); }\n",
	);
	return root;
}

function exactBaseline(findings) {
	return {
		schema: "mcpace.networkBoundaryBaseline.v1",
		entries: findings.map((finding, index) => ({
			id: finding.id,
			kind: finding.kind,
			file: finding.file,
			disposition: index === findings.length - 1 ? "runtime-debt" : "owned-boundary",
			reason: `fixture reason ${index + 1}`,
		})),
	};
}

test("Rust network scan finds executable production boundaries and ignores lexical/test noise", () => {
	const root = fixtureRepo();
	try {
		const findings = scanRustNetworkBoundaries(root);
		assert.deepEqual(
			findings.map(({ kind, file, function: functionName }) => [kind, file, functionName]),
			[
				["ureq-agent-construction", "src/network.rs", "bounded_agent"],
				["dns-resolution", "src/network.rs", "connect_raw"],
				["tcp-connect", "src/network.rs", "connect_raw"],
				["ureq-request-dispatch", "src/network.rs", "connect_raw"],
				["raw-authority-dispatch", "src/network.rs", "connect_raw"],
				["ureq-request-dispatch", "src/network.rs", "typed_transport"],
				["raw-authority-dispatch", "src/network.rs", "typed_transport"],
				["ureq-agent-construction", "src/network.rs", "locally_constructed"],
				["ureq-request-dispatch", "src/network.rs", "locally_constructed"],
				["raw-authority-dispatch", "src/network.rs", "locally_constructed"],
			],
		);
		assert.equal(new Set(findings.map((finding) => finding.id)).size, findings.length);
		assert.ok(findings.every((finding) => finding.line > 0));
		assert.ok(findings.every((finding) => finding.anchor.length > 0));
		assert.deepEqual(scanRustNetworkBoundaries(root), findings);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});



test("Rust network scan follows imported client aliases, factory returns, and local aliases", () => {
	const root = fixtureRepo();
	try {
		fs.writeFileSync(
			path.join(root, "src", "aliased.rs"),
			String.raw`use ureq::Agent as HttpAgent;

fn make_transport() -> HttpAgent {
    HttpAgent::config_builder().build().new_agent()
}

fn dispatch_with_alias<'a>(raw_url: &'a str) {
    let primary = make_transport();
    let borrowed = &primary;
    let _ = borrowed.put(raw_url).call();
}
`,
		);
		const findings = scanRustNetworkBoundaries(root).filter(
			(finding) => finding.file === "src/aliased.rs",
		);
		assert.deepEqual(
			findings.map(({ kind, function: functionName }) => [kind, functionName]),
			[
				["ureq-agent-construction", "make_transport"],
				["ureq-request-dispatch", "dispatch_with_alias"],
				["raw-authority-dispatch", "dispatch_with_alias"],
			],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("exact baseline passes and reports runtime debt separately from regressions", () => {
	const root = fixtureRepo();
	try {
		const findings = scanRustNetworkBoundaries(root);
		const comparison = compareNetworkBoundaryBaseline(findings, exactBaseline(findings));
		assert.equal(comparison.status, "pass");
		assert.equal(comparison.closureStatus, "open");
		assert.equal(comparison.unexpected.length, 0);
		assert.equal(comparison.stale.length, 0);
		assert.equal(comparison.baselineErrors.length, 0);
		assert.equal(comparison.remainingRuntimeDebt, 1);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("new raw connector and stale baseline entries both fail closed", () => {
	const root = fixtureRepo();
	try {
		const before = scanRustNetworkBoundaries(root);
		const baseline = exactBaseline(before);
		fs.appendFileSync(
			path.join(root, "src", "network.rs"),
			"\nfn bypass() { let _ = std::net::TcpStream::connect(\"127.0.0.1:9\"); }\n",
		);
		const afterAddition = compareNetworkBoundaryBaseline(
			scanRustNetworkBoundaries(root),
			baseline,
		);
		assert.equal(afterAddition.status, "fail");
		assert.equal(afterAddition.unexpected.length, 1);
		assert.equal(afterAddition.stale.length, 0);

		fs.writeFileSync(path.join(root, "src", "network.rs"), "fn no_network() {}\n");
		const afterRemoval = compareNetworkBoundaryBaseline(
			scanRustNetworkBoundaries(root),
			baseline,
		);
		assert.equal(afterRemoval.status, "fail");
		assert.equal(afterRemoval.unexpected.length, 0);
		assert.equal(afterRemoval.stale.length, before.length);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("baseline validation rejects duplicate ids, empty reasons, bad dispositions, and metadata drift", () => {
	const root = fixtureRepo();
	try {
		const findings = scanRustNetworkBoundaries(root);
		const baseline = exactBaseline(findings);
		baseline.entries.push({ ...baseline.entries[0] });
		baseline.entries[1].reason = "   ";
		baseline.entries[2].disposition = "accepted-forever";
		baseline.entries[3].kind = "tcp-connect";
		const comparison = compareNetworkBoundaryBaseline(findings, baseline);
		assert.equal(comparison.status, "fail");
		assert.deepEqual(
			new Set(comparison.baselineErrors.map((error) => error.code)),
			new Set([
				"DUPLICATE_BASELINE_ID",
				"EMPTY_REASON",
				"INVALID_DISPOSITION",
				"BASELINE_METADATA_MISMATCH",
			]),
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("network boundary CLI enforces fixture baselines with deterministic JSON", () => {
	const root = fixtureRepo();
	try {
		const findings = scanRustNetworkBoundaries(root);
		const baselinePath = path.join(root, "baseline.json");
		fs.writeFileSync(baselinePath, `${JSON.stringify(exactBaseline(findings), null, 2)}\n`);
		const pass = spawnSync(
			process.execPath,
			[
				path.join(repoRoot, "scripts", "network-boundary-audit.mjs"),
				"--json",
				"--enforce",
				"--repo",
				root,
				"--baseline",
				baselinePath,
			],
			{ encoding: "utf8", windowsHide: true },
		);
		assert.equal(pass.status, 0, pass.stderr || pass.stdout);
		const report = JSON.parse(pass.stdout);
		assert.equal(report.schema, "mcpace.networkBoundaryAudit.v1");
		assert.equal(report.status, "pass");
		assert.equal(report.closureStatus, "open");

		fs.appendFileSync(
			path.join(root, "src", "network.rs"),
			"\nfn bypass() { let _ = ureq::get(\"https://example.invalid\"); }\n",
		);
		const fail = spawnSync(
			process.execPath,
			[
				path.join(repoRoot, "scripts", "network-boundary-audit.mjs"),
				"--json",
				"--enforce",
				"--repo",
				root,
				"--baseline",
				baselinePath,
			],
			{ encoding: "utf8", windowsHide: true },
		);
		assert.equal(fail.status, 1, fail.stderr || fail.stdout);
		assert.equal(JSON.parse(fail.stdout).unexpected.length, 2);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
