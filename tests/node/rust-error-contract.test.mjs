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
const lock = fs.readFileSync(`${repoRoot}/Cargo.lock`, "utf8");
const json = fs.readFileSync(`${repoRoot}/src/json.rs`, "utf8");
const helpers = fs.readFileSync(`${repoRoot}/src/json_helpers.rs`, "utf8");
const toolResult = fs.readFileSync(`${repoRoot}/src/tool_result.rs`, "utf8");

function requireDerivedError(source, typeName) {
  assertPattern(
    source,
    new RegExp(`#\\[derive\\([^\\]]*(?:thiserror::Error|Error)[^\\]]*\\)\\][\\s\\S]{0,240}(?:struct|enum)\\s+${typeName}\\b`),
  );
  assertNoPattern(source, new RegExp(`impl\\s+fmt::Display\\s+for\\s+${typeName}\\b`));
  assertNoPattern(source, new RegExp(`impl\\s+std::error::Error\\s+for\\s+${typeName}\\b`));
}

test("root crate uses the already-locked thiserror 2 dependency", () => {
  assertPattern(cargo, /^thiserror\s*=\s*"2"$/m);
  const rootPackage = lock.match(/\[\[package\]\]\nname = "mcpace"[\s\S]*?\n\]/)?.[0] ?? "";
  assertPattern(rootPackage, /"thiserror 2\.0\.18"/);
});

test("migrated Rust errors derive thiserror instead of handwritten boilerplate", () => {
  requireDerivedError(json, "JsonParseError");
  requireDerivedError(helpers, "JsonFileError");
  requireDerivedError(toolResult, "ToolResultError");
});

test("typed error messages preserve the existing external wording", () => {
  assertPattern(json, /#\[error\("\{message\}"\)\]/);
  assertPattern(helpers, /#\[error\("failed to read \{path\}: \{detail\}"\)\]/);
  assertPattern(helpers, /#\[error\("failed to parse \{path\}: \{source\}"\)\]/);
  assertPattern(toolResult, /#\[error\("\{reason\}"\)\]/);
  assertPattern(toolResult, /#\[error\("unsupported \{field\} '\{value\}'; use \{expected\}"\)\]/);
  assertPattern(toolResult, /#\[error\("unknown tokenReducerPlugins entry '\{plugin\}'; supported built-ins are \{supported\}"\)\]/);
});
