import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	compareStateDurabilityBaseline,
	scanStateDurability,
} from "../../scripts/lib/rust-state-durability-scan.mjs";

function fixture(files) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-state-durability-"));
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

function baselineFor(scan, dispositionFor = () => "runtime-debt") {
	const entries = scan.findings.map((finding) => ({
		id: finding.id,
		kind: finding.kind,
		file: finding.file,
		function: finding.function,
		operation: finding.operation,
		pathClass: finding.pathClass,
		disposition: dispositionFor(finding),
		reason: `Fixture reviews ${finding.kind} at ${finding.function}.`,
	}));
	return {
		schema: "mcpace.stateDurabilityBaseline.v1",
		runtimeDebtCeiling: entries.filter(
			(entry) => entry.disposition === "runtime-debt",
		).length,
		entries,
	};
}

test("durability scan maps aliases, multiline suppression, fallbacks, deletes, writes, lock drops, and propagated state paths", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
use crate::json_helpers::read_json_file as load_state;
use serde_json::from_slice as decode_state;
use std::fs::{self as file_system, remove_file as unlink, write as direct_write, File as StateFile, OpenOptions as StateOpenOptions};

fn optional_read(path: &Path) -> Option<Value> {
    load_state(
        path,
    )
    .ok()?
}

fn discarded_read(path: &Path) {
    let Ok(_state) = load_state(path) else {
        return;
    };
}

fn parse_with_default(bytes: &[u8]) -> Value {
    decode_state(
        bytes,
    )
    .unwrap_or_default()
}

fn ignored_delete(path: &Path) {
    let _ = unlink(path);
    file_system::remove_file(path).ok();
}

fn runtime_state_path(root: &Path) -> PathBuf {
    root.join("runtime-state.json")
}

fn direct_writes(root: &Path) {
    let state_target = runtime_state_path(root);
    direct_write(&state_target, b"{}").unwrap();
    let _file = StateFile::create(&state_target).unwrap();
    let _append = StateOpenOptions::new()
        .create(true)
        .append(true)
        .open(&state_target)
        .unwrap();
}

struct LockGuard { path: PathBuf }
impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = unlink(&self.path);
    }
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(report.summary.byKind, {
			"direct-state-write": 3,
			"ignored-file-delete": 2,
			"ownerless-lock-drop": 1,
			"parse-fallback": 1,
			"suppressed-json-read": 2,
		});
		assert.equal(report.findings.length, 9);
		assert.ok(report.findings.every((finding) => finding.file === "src/state.rs"));
		assert.ok(report.findings.every((finding) => finding.id.startsWith(`${finding.kind}:src/state.rs:`)));
		const writes = report.findings.filter((finding) => finding.kind === "direct-state-write");
		assert.deepEqual(writes.map((finding) => finding.operation).sort(), [
			"file-create",
			"fs-write",
			"open-options-write",
		]);
		assert.ok(writes.every((finding) => finding.pathClass === "state-like"));
		assert.ok(report.findings.some((finding) =>
			finding.kind === "suppressed-json-read" && finding.function === "discarded_read"));
		assert.ok(report.findings.some((finding) =>
			finding.kind === "ownerless-lock-drop" && finding.function === "drop"));
	} finally {
		dispose(root);
	}
});

test("durability scan ignores tests, cfg-test items, comments, literals, handled errors, and ownership-checked lock cleanup", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
// read_json_file(path).ok()?; let _ = fs::remove_file(path); fs::write(path, b"x");
const PROSE: &str = r#"serde_json::from_slice(bytes).unwrap_or_default()"#;
#[cfg(test)]
mod tests {
    fn fake(path: &Path) {
        let _ = std::fs::remove_file(path);
        std::fs::write(path, b"x").unwrap();
    }
}
#[cfg(all(test, windows))]
mod platform_tests {
    fn fake(path: &Path) {
        let _ = std::fs::remove_file(path);
        std::fs::write(path, b"x").unwrap();
    }
}
#[test]
fn standalone_test(path: &Path) {
    let _ = std::fs::remove_file(path);
    std::fs::write(path, b"x").unwrap();
}
fn handled(path: &Path) -> Result<(), Error> {
    let _state = crate::json_helpers::read_json_file(path)?;
    std::fs::remove_file(path)?;
    crate::runtimepaths::atomic_write(path, b"x")?;
    Ok(())
}
struct OwnedGuard { path: PathBuf, owner_token: String }
impl Drop for OwnedGuard {
    fn drop(&mut self) {
        if lock_owner_matches(&self.path, &self.owner_token) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
struct DerivedOwnedGuard { path: PathBuf, owner_pid: u32 }
impl Drop for DerivedOwnedGuard {
    fn drop(&mut self) {
        let owns_lock = read_owner_pid(&self.path).ok() == Some(self.owner_pid);
        if owns_lock {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
`,
		"src/state/tests/ignored.rs": "fn fake() { let _ = std::fs::remove_file(\"x\"); }\n",
		"src/state_tests.rs": "fn fake() { std::fs::write(\"x\", b\"x\").unwrap(); }\n",
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(report.findings.map((finding) => finding.kind), [
			"ignored-file-delete",
			"ignored-file-delete",
		]);
		assert.ok(report.findings.every((finding) => finding.function === "drop"));
		assert.ok(report.findings.every((finding) => finding.pathClass === "lock-like"));
	} finally {
		dispose(root);
	}
});

test("durability finding ids are deterministic and independent of line numbers", () => {
	const make = (padding) => fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `${"\n".repeat(padding)}fn read(path: &Path) { let _ = crate::json_helpers::read_json_file(path).ok(); }\n`,
	});
	const firstRoot = make(0);
	const secondRoot = make(9);
	try {
		const first = scanStateDurability(firstRoot);
		const second = scanStateDurability(secondRoot);
		assert.deepEqual(first.findings.map((finding) => finding.id), second.findings.map((finding) => finding.id));
		assert.notDeepEqual(first.findings.map((finding) => finding.line), second.findings.map((finding) => finding.line));
	} finally {
		dispose(firstRoot);
		dispose(secondRoot);
	}
});

test("exact durability baseline separates reviewed optional reads and owned boundaries from runtime debt", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn optional(path: &Path) -> Option<Value> {
    crate::json_helpers::read_json_file(path).ok()
}
fn optional_parse(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes).ok()
}
fn debt(path: &Path) {
    let _ = std::fs::remove_file(path);
}
fn owned(path: &Path) {
    std::fs::write(path, b"x").unwrap();
}
`,
	});
	try {
		const scan = scanStateDurability(root);
		const baseline = baselineFor(scan, (finding) => {
			if (["suppressed-json-read", "parse-fallback"].includes(finding.kind)) return "reviewed-optional";
			if (finding.kind === "direct-state-write") return "owned-boundary";
			return "runtime-debt";
		});
		const pass = compareStateDurabilityBaseline(scan, baseline);
		assert.equal(pass.status, "pass");
		assert.equal(pass.closureStatus, "open");
		assert.equal(pass.remainingRuntimeDebt, 1);
		assert.equal(pass.reviewedOptionalReads, 2);
		assert.equal(pass.ownedBoundaries, 1);
		assert.deepEqual(pass.unexpected, []);
		assert.deepEqual(pass.stale, []);

		fs.appendFileSync(path.join(root, "src/state.rs"), "fn bypass(p: &Path) { let _ = std::fs::remove_file(p); }\n");
		const unexpected = compareStateDurabilityBaseline(scanStateDurability(root), baseline);
		assert.equal(unexpected.status, "fail");
		assert.equal(unexpected.unexpected.length, 1);

		fs.writeFileSync(path.join(root, "src/state.rs"), "pub fn safe() {}\n");
		const stale = compareStateDurabilityBaseline(scanStateDurability(root), baseline);
		assert.equal(stale.status, "fail");
		assert.equal(stale.stale.length, baseline.entries.length);
	} finally {
		dispose(root);
	}
});

test("durability baseline rejects duplicates, missing reasons, invalid dispositions, illegal optional classifications, and metadata drift", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": "fn write(path: &Path) { std::fs::write(path, b\"x\").unwrap(); }\n",
	});
	try {
		const scan = scanStateDurability(root);
		const valid = baselineFor(scan).entries[0];
		const malformed = {
			schema: "mcpace.stateDurabilityBaseline.v1",
			entries: [
				valid,
				{ ...valid },
				{ ...valid, id: "other", reason: "" },
				{ ...valid, id: "third", disposition: "ignore-forever" },
				{ ...valid, id: "fourth", disposition: "reviewed-optional" },
				{ ...valid, id: "fifth", operation: "different-operation" },
			],
		};
		const report = compareStateDurabilityBaseline(scan, malformed);
		assert.equal(report.status, "fail");
		assert.ok(report.baselineErrors.some((error) => error.code === "duplicate-id"));
		assert.ok(report.baselineErrors.some((error) => error.code === "empty-reason"));
		assert.ok(report.baselineErrors.some((error) => error.code === "invalid-disposition"));
		assert.ok(report.baselineErrors.some((error) => error.code === "invalid-optional-disposition"));
		assert.ok(report.baselineErrors.some((error) => error.code === "metadata-drift"));
	} finally {
		dispose(root);
	}
});


test("durability baseline requires an exact runtime-debt ceiling with no hidden slack", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": "fn cleanup(path: &Path) { let _ = std::fs::remove_file(path); }\n",
	});
	try {
		const scan = scanStateDurability(root);
		const valid = baselineFor(scan);
		const pass = compareStateDurabilityBaseline(scan, valid);
		assert.equal(pass.status, "pass");
		assert.equal(pass.runtimeDebtCeiling, pass.remainingRuntimeDebt);

		for (const [variant, expectedCode] of [
			[{ schema: valid.schema, entries: valid.entries }, "missing-runtime-debt-ceiling"],
			[{ ...valid, runtimeDebtCeiling: -1 }, "invalid-runtime-debt-ceiling"],
			[{ ...valid, runtimeDebtCeiling: 1.5 }, "invalid-runtime-debt-ceiling"],
			[{ ...valid, runtimeDebtCeiling: valid.runtimeDebtCeiling + 1 }, "runtime-debt-ceiling-mismatch"],
			[{ ...valid, undocumentedPolicy: true }, "unknown-root-field"],
		]) {
			const report = compareStateDurabilityBaseline(scan, variant);
			assert.equal(report.status, "fail");
			assert.ok(
				report.baselineErrors.some((error) => error.code === expectedCode),
				`missing ${expectedCode}: ${JSON.stringify(report.baselineErrors)}`,
			);
		}
	} finally {
		dispose(root);
	}
});

test("durability CLI enforces exact baselines and optional closure", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": "fn read(path: &Path) { let _ = crate::json_helpers::read_json_file(path).ok(); }\n",
	});
	try {
		const baselinePath = path.join(root, "baseline.json");
		fs.writeFileSync(baselinePath, `${JSON.stringify(baselineFor(scanStateDurability(root)), null, 2)}\n`);
		const script = path.resolve("scripts/state-durability-audit.mjs");
		const pass = spawnSync(process.execPath, [
			script,
			"--json",
			"--enforce",
			"--repo",
			root,
			"--baseline",
			baselinePath,
		], { encoding: "utf8" });
		assert.equal(pass.status, 0, pass.stderr || pass.stdout);
		assert.equal(JSON.parse(pass.stdout).closureStatus, "open");

		const closure = spawnSync(process.execPath, [
			script,
			"--json",
			"--require-closure",
			"--repo",
			root,
			"--baseline",
			baselinePath,
		], { encoding: "utf8" });
		assert.equal(closure.status, 1);
		assert.ok(JSON.parse(closure.stdout).remainingRuntimeDebt > 0);
	} finally {
		dispose(root);
	}
});

test("durability scan catches standalone deletes and is not fooled by an unused owner token", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
use std::fs;

fn standalone_delete(path: &Path) {
    fs::remove_file(path);
}

struct FakeOwnedGuard { path: PathBuf, owner_token: String }
impl Drop for FakeOwnedGuard {
    fn drop(&mut self) {
        let _claimed_owner = &self.owner_token;
        fs::remove_file(&self.path);
    }
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(
			report.findings.map(({ kind, function: functionName }) => [kind, functionName]),
			[
				["ownerless-lock-drop", "drop"],
				["ignored-file-delete", "standalone_delete"],
			],
		);
	} finally {
		dispose(root);
	}
});

test("durability scan follows local function aliases for reads, parses, deletes, and writes", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn local_aliases(path: &Path, bytes: &[u8]) {
    let load_state = crate::json_helpers::read_json_file;
    let parse_state = serde_json::from_slice;
    let erase_state = std::fs::remove_file;
    let persist_state = std::fs::write;

    let _ = load_state(path).ok();
    let _: Value = parse_state(bytes).unwrap_or_default();
    let _ = erase_state(path);
    persist_state(path, bytes).unwrap();
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(report.summary.byKind, {
			"direct-state-write": 1,
			"ignored-file-delete": 1,
			"ownerless-lock-drop": 0,
			"parse-fallback": 1,
			"suppressed-json-read": 1,
		});
	} finally {
		dispose(root);
	}
});

test("baseline failures can never report durability closure", () => {
	const root = fixture({
		"src/lib.rs": "pub fn safe() {}\n",
	});
	try {
		const report = compareStateDurabilityBaseline(scanStateDurability(root), {
			schema: "wrong-schema",
			entries: [],
		});
		assert.equal(report.status, "fail");
		assert.equal(report.closureStatus, "open");
	} finally {
		dispose(root);
	}
});

test("durability scan treats discarded delete results through drop wrappers as ignored", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn wrapped_delete(path: &Path) {
    std::mem::drop(std::fs::remove_file(path));
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(
			report.findings.map(({ kind, function: functionName }) => [kind, functionName]),
			[["ignored-file-delete", "wrapped_delete"]],
		);
	} finally {
		dispose(root);
	}
});

test("durability scan requires ownership validation to control the lock deletion", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
struct UnusedCheckGuard { path: PathBuf, owner_token: String }
impl Drop for UnusedCheckGuard {
    fn drop(&mut self) {
        let _ = lock_owner_matches(&self.path, &self.owner_token);
        let _ = std::fs::remove_file(&self.path);
    }
}

struct DetachedGuardGuard { path: PathBuf, owner_pid: u32 }
impl Drop for DetachedGuardGuard {
    fn drop(&mut self) {
        let owns_lock = read_owner_pid(&self.path).ok() == Some(self.owner_pid);
        if owns_lock {
            record_ownership_check();
        }
        let _ = std::fs::remove_file(&self.path);
    }
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(
			report.findings.map(({ kind, function: functionName }) => [kind, functionName]),
			[
				["ownerless-lock-drop", "drop"],
				["ownerless-lock-drop", "drop"],
			],
		);
	} finally {
		dispose(root);
	}
});

test("durability scan follows typed local function aliases", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn typed_aliases(path: &Path, bytes: &[u8]) {
    let load_state: fn(&Path) -> Result<Value, Error> = crate::json_helpers::read_json_file;
    let erase_state: fn(&Path) -> std::io::Result<()> = std::fs::remove_file;
    let persist_state: fn(&Path, &[u8]) -> std::io::Result<()> = std::fs::write;

    let _ = load_state(path).ok();
    erase_state(path);
    persist_state(path, bytes).unwrap();
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(report.summary.byKind, {
			"direct-state-write": 1,
			"ignored-file-delete": 1,
			"ownerless-lock-drop": 0,
			"parse-fallback": 0,
			"suppressed-json-read": 1,
		});
	} finally {
		dispose(root);
	}
});

test("durability scan detects read fallbacks that replace unreadable JSON", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn fallback_reads(path: &Path) {
    let _first = crate::json_helpers::read_json_file(path).unwrap_or_default();
    let _second = crate::json_helpers::read_json_file(path).unwrap_or(Value::Null);
    let _third = crate::json_helpers::read_json_file(path).unwrap_or_else(|_| Value::Null);
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(
			report.findings.map(({ kind, operation }) => [kind, operation]),
			[
				["suppressed-json-read", "json-read-unwrap-or-default"],
				["suppressed-json-read", "json-read-unwrap-or"],
				["suppressed-json-read", "json-read-unwrap-or-else"],
			],
		);
	} finally {
		dispose(root);
	}
});

test("durability path classification gives explicit transient targets precedence over state roots", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn open_log(state_root: &Path) {
    let stdout_log_path = state_root.join("stdout.log");
    let _file = std::fs::File::create(&stdout_log_path).unwrap();
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.equal(report.findings.length, 1);
		assert.equal(report.findings[0].kind, "direct-state-write");
		assert.equal(report.findings[0].pathClass, "transient-like");
	} finally {
		dispose(root);
	}
});

test("durability scan covers ignored directory deletion and direct rename or copy destinations", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
use std::fs::{copy as duplicate_file, remove_dir_all as wipe_tree, rename as move_file};

fn mutate(temp_path: &Path, source_path: &Path, state_path: &Path, backup_path: &Path, state_dir: &Path) {
    wipe_tree(state_dir);
    move_file(temp_path, state_path).unwrap();
    duplicate_file(source_path, backup_path).unwrap();
}
`,
	});
	try {
		const report = scanStateDurability(root);
		assert.deepEqual(
			report.findings.map(({ kind, operation, pathClass }) => [kind, operation, pathClass]),
			[
				["ignored-file-delete", "remove-dir-all", "state-like"],
				["direct-state-write", "fs-rename", "state-like"],
				["direct-state-write", "fs-copy", "state-like"],
			],
		);
	} finally {
		dispose(root);
	}
});

test("durability baseline permits reviewed optional parse fallbacks but not write mutations", () => {
	const root = fixture({
		"src/lib.rs": "pub mod state;\n",
		"src/state.rs": `
fn optional_parse(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes).ok()
}
fn write_state(path: &Path) {
    std::fs::write(path, b"{}").unwrap();
}
`,
	});
	try {
		const scan = scanStateDurability(root);
		const baseline = baselineFor(scan, (finding) =>
			finding.kind === "parse-fallback" ? "reviewed-optional" : "owned-boundary",
		);
		const report = compareStateDurabilityBaseline(scan, baseline);
		assert.equal(report.status, "pass");
		assert.equal(report.reviewedOptionalReads, 1);

		baseline.entries.find((entry) => entry.kind === "direct-state-write").disposition = "reviewed-optional";
		const invalid = compareStateDurabilityBaseline(scan, baseline);
		assert.equal(invalid.status, "fail");
		assert.ok(invalid.baselineErrors.some((error) => error.code === "invalid-optional-disposition"));
	} finally {
		dispose(root);
	}
});
