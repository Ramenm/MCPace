import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { repoRoot } from "../../scripts/lib/project-metadata.mjs";
function assertPattern(value, pattern, message = `expected ${pattern} to match`) {
  assert.equal(pattern.test(value), true, message);
}

function assertNoPattern(value, pattern, message = `expected ${pattern} not to match`) {
  assert.equal(pattern.test(value), false, message);
}


const cargo = fs.readFileSync(`${repoRoot}/Cargo.toml`, "utf8");
const json = fs.readFileSync(`${repoRoot}/src/json.rs`, "utf8");
const jsonTests = fs.readFileSync(`${repoRoot}/src/json/tests.rs`, "utf8");

function productionRustSources() {
  return fs
    .readdirSync(`${repoRoot}/src`, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".rs"))
    .map((entry) => fs.readFileSync(`${entry.parentPath}/${entry.name}`, "utf8"))
    .join("\n");
}

test("JSON numbers use serde_json::Number with arbitrary precision", () => {
  assertPattern(
    cargo,
    /serde_json\s*=\s*\{[^}]*features\s*=\s*\[[^\]]*"arbitrary_precision"[^\]]*\][^}]*\}/s,
  );
  assertPattern(json, /Number\(serde_json::Number\)/);
  assertNoPattern(json, /Number\(String\)/);
});

test("invalid numeric text is rejected instead of changing JSON type", () => {
  assertPattern(json, /pub fn try_number<T:\s*ToString>\([^)]*\)\s*->\s*Result<Self, JsonParseError>/s);
  assertPattern(json, /serde_json::Value::Number\(value\.clone\(\)\)/);
  assertNoPattern(
    json,
    /unwrap_or_else\([^)]*serde_json::Value::String/s,
  );
  assertPattern(jsonTests, /fn rejects_invalid_number_text_without_string_coercion\(\)/);
  assertPattern(jsonTests, /fn preserves_numeric_type_across_round_trip\(\)/);
});

test("production Rust does not construct numeric variants from raw strings", () => {
  assertNoPattern(productionRustSources(), /JsonValue::Number\(\s*"/);
  assertNoPattern(productionRustSources(), /JsonValue::Number\(\s*String::/);
});
