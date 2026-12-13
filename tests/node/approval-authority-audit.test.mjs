import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	compareApprovalAuthorityBaseline,
	scanApprovalAuthority,
} from "../../scripts/lib/rust-authority-scan.mjs";

function fixture(files) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-approval-authority-"));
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

function baselineFor(scan) {
	return {
		schema: "mcpace.approvalAuthorityBaseline.v1",
		entries: scan.findings.map((finding) => ({
			id: finding.id,
			kind: finding.kind,
			file: finding.file,
			function: finding.function,
			symbol: finding.symbol ?? null,
			value: finding.value ?? null,
			disposition: "runtime-debt",
			reason: `Fixture retains ${finding.kind} until one-time receipts own this boundary.`,
		})),
	};
}

test("approval authority scan maps keys, parsers, fields, generic grants, constants, and environment bypasses", () => {
	const root = fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": `
use std::collections::BTreeSet;
const ALLOW_UNKNOWN_TOOL_ARGUMENT: &str = "allowUnknownTool";
const ALLOW_UNKNOWN_UPSTREAM_TOOL_ARGUMENT: &str = r#"allowUnknownUpstreamTool"#;
struct Context {
    allow_argument: Option<String>,
    allow_arguments: BTreeSet<String>,
    allowed_tool_risk_classes: BTreeSet<String>,
}
fn collect_allow_arguments(arguments: &Value) -> BTreeSet<String> {
    let key = "allow\\u{41}rguments";
    let risk = "allowToolRiskClasses";
    let future = "allowFutureDanger";
    let allow_review = !future.is_empty();
    let _ = key.starts_with("allow");
    let _ = std::env::var("MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS");
    BTreeSet::new()
}
fn call(context: &Context) {
    let _ = context.allow_argument.as_ref();
    let _ = context.allow_arguments.contains(ALLOW_UNKNOWN_TOOL_ARGUMENT);
    let _ = context.allowed_tool_risk_classes.contains("filesystem-mutation");
    let _ = collect_allowed_tool_risk_classes(context);
    let _ = http_allow_arguments(context);
    let _ = allowed_tool_risk_classes_argument(context);
}
`,
	});
	try {
		const report = scanApprovalAuthority(root);
		assert.deepEqual(report.summary.byKind, {
			"caller-grant-constant": 3,
			"caller-grant-field": 7,
			"caller-grant-key": 5,
			"caller-grant-parser": 4,
			"environment-approval-bypass": 1,
			"generic-allow-prefix": 1,
		});
		assert.equal(report.findings.length, 21);
		assert.ok(report.findings.every((finding) => finding.file === "src/runtime.rs"));
		assert.ok(report.findings.every((finding) => finding.id.startsWith(`${finding.kind}:src/runtime.rs:`)));
		assert.ok(report.findings.some((finding) => finding.value === "allowArguments"));
		assert.ok(report.findings.some((finding) => finding.value === "allowUnknownUpstreamTool"));
		assert.ok(report.findings.some((finding) => finding.value === "allowFutureDanger"));
		assert.ok(report.findings.some((finding) => finding.value === "MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS"));
	} finally {
		dispose(root);
	}
});

test("approval authority scan ignores tests, cfg-test items, comments, chars, unrelated prose, and binaries", () => {
	const root = fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": `
// allow_arguments "allowArguments" starts_with("allow")
const PROSE: &str = "set allowUnknownTool=true after operator review";
const LETTER: char = 'a';
#[cfg(test)]
mod tests {
    fn fake() {
        let allow_arguments = "allowArguments";
        let _ = std::env::var("MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS");
    }
}
pub fn real() {}
`,
		"src/runtime/tests/ignored.rs": "fn fake() { let allow_arguments = \"allowArguments\"; }\n",
		"src/runtime_tests.rs": "fn fake() { let allow_arguments = \"allowArguments\"; }\n",
		"src/bin/helper.rs": "fn main() { let allow_arguments = \"allowArguments\"; }\n",
	});
	try {
		const report = scanApprovalAuthority(root);
		assert.deepEqual(report.findings, []);
		assert.deepEqual(report.summary.byKind, {});
	} finally {
		dispose(root);
	}
});

test("module-level findings are not attributed to an earlier closed function", () => {
	const root = fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": `
fn earlier() { let _ = 1; }
struct Context { allow_arguments: Vec<String> }
fn later() { let allowed_tool_risk_classes = Vec::<String>::new(); }
`,
	});
	try {
		const report = scanApprovalAuthority(root);
		const moduleField = report.findings.find((finding) => finding.symbol === "allow_arguments");
		const functionField = report.findings.find((finding) => finding.symbol === "allowed_tool_risk_classes");
		assert.equal(moduleField.function, "<module>");
		assert.equal(functionField.function, "later");
	} finally {
		dispose(root);
	}
});

test("approval authority finding ids are deterministic and independent of line numbers", () => {
	const make = (padding) => fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": `${"\n".repeat(padding)}fn parse() { let allow_arguments = \"allowArguments\"; }\n`,
	});
	const firstRoot = make(0);
	const secondRoot = make(7);
	try {
		const first = scanApprovalAuthority(firstRoot);
		const second = scanApprovalAuthority(secondRoot);
		assert.deepEqual(first.findings.map((finding) => finding.id), second.findings.map((finding) => finding.id));
		assert.notDeepEqual(first.findings.map((finding) => finding.line), second.findings.map((finding) => finding.line));
	} finally {
		dispose(firstRoot);
		dispose(secondRoot);
	}
});

test("exact approval authority baseline separates open debt from new and stale occurrences", () => {
	const root = fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": "fn parse() { let allow_arguments = \"allowArguments\"; }\n",
	});
	try {
		const scan = scanApprovalAuthority(root);
		const baseline = baselineFor(scan);
		const pass = compareApprovalAuthorityBaseline(scan, baseline);
		assert.equal(pass.status, "pass");
		assert.equal(pass.closureStatus, "open");
		assert.equal(pass.remainingRuntimeDebt, scan.findings.length);
		assert.deepEqual(pass.unexpected, []);
		assert.deepEqual(pass.stale, []);
		assert.deepEqual(pass.baselineErrors, []);

		fs.appendFileSync(path.join(root, "src/runtime.rs"), "fn bypass() { let _ = std::env::var(\"MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS\"); }\n");
		const unexpected = compareApprovalAuthorityBaseline(scanApprovalAuthority(root), baseline);
		assert.equal(unexpected.status, "fail");
		assert.equal(unexpected.unexpected.length, 1);

		fs.writeFileSync(path.join(root, "src/runtime.rs"), "pub fn safe() {}\n");
		const stale = compareApprovalAuthorityBaseline(scanApprovalAuthority(root), baseline);
		assert.equal(stale.status, "fail");
		assert.equal(stale.stale.length, baseline.entries.length);
	} finally {
		dispose(root);
	}
});

test("approval authority baseline rejects duplicates, missing reasons, invalid dispositions, and metadata drift", () => {
	const root = fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": "fn parse() { let allow_arguments = \"allowArguments\"; }\n",
	});
	try {
		const scan = scanApprovalAuthority(root);
		const valid = baselineFor(scan).entries[0];
		const malformed = {
			schema: "mcpace.approvalAuthorityBaseline.v1",
			entries: [
				valid,
				{ ...valid },
				{ ...valid, id: "other", reason: "" },
				{ ...valid, id: "third", disposition: "ignore-forever" },
				{ ...valid, id: "fourth", file: "src/moved.rs" },
			],
		};
		const report = compareApprovalAuthorityBaseline(scan, malformed);
		assert.equal(report.status, "fail");
		assert.ok(report.baselineErrors.some((error) => error.code === "duplicate-id"));
		assert.ok(report.baselineErrors.some((error) => error.code === "empty-reason"));
		assert.ok(report.baselineErrors.some((error) => error.code === "invalid-disposition"));
		assert.ok(report.baselineErrors.some((error) => error.code === "metadata-drift"));
	} finally {
		dispose(root);
	}
});

test("approval authority CLI enforces exact baselines and optional closure", () => {
	const root = fixture({
		"src/lib.rs": "pub mod runtime;\n",
		"src/runtime.rs": "fn parse() { let allow_arguments = \"allowArguments\"; }\n",
	});
	try {
		const baselinePath = path.join(root, "baseline.json");
		fs.writeFileSync(baselinePath, `${JSON.stringify(baselineFor(scanApprovalAuthority(root)), null, 2)}\n`);
		const script = path.resolve("scripts/approval-authority-audit.mjs");
		const pass = spawnSync(process.execPath, [script, "--json", "--enforce", "--repo", root, "--baseline", baselinePath], {
			encoding: "utf8",
		});
		assert.equal(pass.status, 0, pass.stderr || pass.stdout);
		assert.equal(JSON.parse(pass.stdout).closureStatus, "open");

		const closure = spawnSync(process.execPath, [script, "--json", "--require-closure", "--repo", root, "--baseline", baselinePath], {
			encoding: "utf8",
		});
		assert.equal(closure.status, 1);
		assert.ok(JSON.parse(closure.stdout).remainingRuntimeDebt > 0);
	} finally {
		dispose(root);
	}
});
