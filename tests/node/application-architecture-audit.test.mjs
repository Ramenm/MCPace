import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	compareApplicationArchitectureBaseline,
	scanApplicationArchitecture,
} from "../../scripts/lib/rust-application-architecture-scan.mjs";

function fixture(files) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-application-architecture-"));
	for (const [relativePath, contents] of Object.entries(files)) {
		const absolute = path.join(root, relativePath);
		fs.mkdirSync(path.dirname(absolute), { recursive: true });
		fs.writeFileSync(absolute, contents);
	}
	return root;
}

function dispose(root) {
	fs.rmSync(root, { recursive: true, force: true });
}

test("application architecture scan finds grouped dependencies, cycles, and aliased CLI bridges", () => {
	const root = fixture({
		"src/lib.rs": "pub mod alpha; pub mod beta; pub mod gamma; pub mod delta; pub mod app; pub mod dashboard; pub mod mcp_server;\n",
		"src/alpha.rs": `
use crate::{beta, gamma::{Thing}, delta as renamed_delta};
fn call() {
    crate::epsilon::run();
    let _ = renamed_delta::value();
}
`,
		"src/beta.rs": "use crate::alpha;\npub fn value() {}\n",
		"src/gamma/mod.rs": "use crate::delta::{self, Value};\npub struct Thing;\n",
		"src/delta.rs": "pub struct Value;\npub fn value() {}\n",
		"src/app.rs": "pub fn run_internal() {}\n",
		"src/dashboard.rs": `
fn execute() {
    crate::app::run_internal(vec![], &mut vec![], &mut vec![]);
}
`,
		"src/mcp_server.rs": `
use crate::app::run_internal as dispatch_cli;
fn execute_tool() {
    dispatch_cli(vec![], &mut vec![], &mut vec![]);
}
`,
	});
	try {
		const report = scanApplicationArchitecture(root);
		assert.deepEqual(report.modules, [
			"alpha",
			"app",
			"beta",
			"dashboard",
			"delta",
			"gamma",
			"mcp_server",
		]);
		assert.deepEqual(report.edges, [
			{ from: "alpha", to: "beta" },
			{ from: "alpha", to: "delta" },
			{ from: "alpha", to: "epsilon" },
			{ from: "alpha", to: "gamma" },
			{ from: "beta", to: "alpha" },
			{ from: "dashboard", to: "app" },
			{ from: "gamma", to: "delta" },
			{ from: "mcp_server", to: "app" },
		]);
		assert.deepEqual(report.cycles.map((cycle) => cycle.members), [["alpha", "beta"]]);
		assert.equal(report.cliBridges.length, 2);
		assert.deepEqual(
			report.cliBridges.map(({ file, function: functionName }) => ({ file, functionName })),
			[
				{ file: "src/dashboard.rs", functionName: "execute" },
				{ file: "src/mcp_server.rs", functionName: "execute_tool" },
			],
		);
		assert.ok(report.cliBridges.every((finding) => finding.id.startsWith("cli-bridge:")));
		assert.ok(report.cycles[0].id.startsWith("dependency-cycle:"));
	} finally {
		dispose(root);
	}
});

test("application architecture scan ignores tests, literals, comments, cfg-test items, and binaries", () => {
	const root = fixture({
		"src/lib.rs": "pub mod alpha; pub mod beta;\n",
		"src/alpha.rs": `
// crate::beta::run(); crate::app::run_internal();
const TEXT: &str = "crate::beta::run(); crate::app::run_internal();";
#[cfg(test)]
mod tests {
    use crate::beta;
    fn fake() { crate::app::run_internal(); }
}
pub fn real() {}
`,
		"src/beta.rs": "pub fn run() {}\n",
		"src/alpha/tests/ignored.rs": "use crate::beta; fn fake() { crate::app::run_internal(); }\n",
		"src/alpha_tests.rs": "use crate::beta; fn fake() { crate::app::run_internal(); }\n",
		"src/bin/helper.rs": "use mcpace::alpha; fn main() { crate::app::run_internal(); }\n",
	});
	try {
		const report = scanApplicationArchitecture(root);
		assert.deepEqual(report.edges, []);
		assert.deepEqual(report.cycles, []);
		assert.deepEqual(report.cliBridges, []);
	} finally {
		dispose(root);
	}
});

test("application architecture output is deterministic and bridge ids do not depend on line numbers", () => {
	const create = (padding) => fixture({
		"src/lib.rs": "pub mod app; pub mod dashboard;\n",
		"src/app.rs": "pub fn run_internal() {}\n",
		"src/dashboard.rs": `${"\n".repeat(padding)}fn execute() { crate::app::run_internal(); }\n`,
	});
	const firstRoot = create(0);
	const secondRoot = create(4);
	try {
		const first = scanApplicationArchitecture(firstRoot);
		const second = scanApplicationArchitecture(secondRoot);
		assert.deepEqual(first.modules, second.modules);
		assert.deepEqual(first.edges, second.edges);
		assert.equal(first.cliBridges[0].id, second.cliBridges[0].id);
		assert.notEqual(first.cliBridges[0].line, second.cliBridges[0].line);
	} finally {
		dispose(firstRoot);
		dispose(secondRoot);
	}
});


function baselineFor(scan) {
	return {
		schema: "mcpace.applicationArchitectureBaseline.v1",
		entries: [
			...scan.cliBridges.map((finding) => ({
				id: finding.id,
				kind: "cli-bridge",
				file: finding.file,
				function: finding.function,
				disposition: "runtime-debt",
				reason: "Fixture still routes an internal use case through CLI framing.",
			})),
			...scan.cycles.map((cycle) => ({
				id: cycle.id,
				kind: "dependency-cycle",
				members: cycle.members,
				disposition: "runtime-debt",
				reason: "Fixture modules still form a strongly connected component.",
			})),
		],
	};
}

test("exact application architecture baseline separates open debt from regressions", () => {
	const root = fixture({
		"src/lib.rs": "pub mod app; pub mod alpha; pub mod beta; pub mod dashboard;\n",
		"src/app.rs": "pub fn run_internal() {}\n",
		"src/alpha.rs": "use crate::beta;\n",
		"src/beta.rs": "use crate::alpha;\n",
		"src/dashboard.rs": "fn execute() { crate::app::run_internal(); }\n",
	});
	try {
		const scan = scanApplicationArchitecture(root);
		const baseline = baselineFor(scan);
		const comparison = compareApplicationArchitectureBaseline(scan, baseline);
		assert.equal(comparison.status, "pass");
		assert.equal(comparison.closureStatus, "open");
		assert.equal(comparison.remainingRuntimeDebt, 2);
		assert.deepEqual(comparison.unexpected, []);
		assert.deepEqual(comparison.stale, []);
		assert.deepEqual(comparison.baselineErrors, []);

		fs.writeFileSync(path.join(root, "src", "extra.rs"), "fn call() { crate::app::run_internal(); }\n");
		const unexpected = compareApplicationArchitectureBaseline(
			scanApplicationArchitecture(root),
			baseline,
		);
		assert.equal(unexpected.status, "fail");
		assert.equal(unexpected.unexpected.length, 1);

		fs.rmSync(path.join(root, "src", "dashboard.rs"));
		fs.rmSync(path.join(root, "src", "extra.rs"));
		const stale = compareApplicationArchitectureBaseline(scanApplicationArchitecture(root), baseline);
		assert.equal(stale.status, "fail");
		assert.equal(stale.stale.length, 1);
	} finally {
		dispose(root);
	}
});

test("application architecture baseline rejects duplicate, unexplained, invalid, and drifted entries", () => {
	const root = fixture({
		"src/lib.rs": "pub mod app; pub mod dashboard;\n",
		"src/app.rs": "pub fn run_internal() {}\n",
		"src/dashboard.rs": "fn execute() { crate::app::run_internal(); }\n",
	});
	try {
		const scan = scanApplicationArchitecture(root);
		const valid = baselineFor(scan).entries[0];
		const malformed = {
			schema: "mcpace.applicationArchitectureBaseline.v1",
			entries: [
				valid,
				{ ...valid },
				{ ...valid, id: "other", reason: "" },
				{ ...valid, id: "third", disposition: "ignore-forever" },
				{ ...valid, id: "fourth", file: "src/moved.rs" },
			],
		};
		const comparison = compareApplicationArchitectureBaseline(scan, malformed);
		assert.equal(comparison.status, "fail");
		assert.ok(comparison.baselineErrors.some((error) => error.code === "duplicate-id"));
		assert.ok(comparison.baselineErrors.some((error) => error.code === "empty-reason"));
		assert.ok(comparison.baselineErrors.some((error) => error.code === "invalid-disposition"));
		assert.ok(comparison.baselineErrors.some((error) => error.code === "metadata-drift"));
	} finally {
		dispose(root);
	}
});

test("application architecture CLI enforces exact baselines and optional closure", () => {
	const root = fixture({
		"src/lib.rs": "pub mod app; pub mod dashboard;\n",
		"src/app.rs": "pub fn run_internal() {}\n",
		"src/dashboard.rs": "fn execute() { crate::app::run_internal(); }\n",
	});
	try {
		const baselinePath = path.join(root, "baseline.json");
		fs.writeFileSync(
			baselinePath,
			`${JSON.stringify(baselineFor(scanApplicationArchitecture(root)), null, 2)}\n`,
		);
		const script = path.resolve("scripts/application-architecture-audit.mjs");
		const pass = spawnSync(process.execPath, [script, "--json", "--enforce", "--repo", root, "--baseline", baselinePath], {
			encoding: "utf8",
		});
		assert.equal(pass.status, 0, pass.stderr || pass.stdout);
		assert.equal(JSON.parse(pass.stdout).closureStatus, "open");

		const closure = spawnSync(process.execPath, [script, "--json", "--require-closure", "--repo", root, "--baseline", baselinePath], {
			encoding: "utf8",
		});
		assert.equal(closure.status, 1);
		assert.equal(JSON.parse(closure.stdout).remainingRuntimeDebt, 1);
	} finally {
		dispose(root);
	}
});
