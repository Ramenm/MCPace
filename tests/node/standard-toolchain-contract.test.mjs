import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pathIsCoveredByRoots } from "../../scripts/lib/release-manifest.mjs";
import { resolveReleaseProfile } from "../../scripts/lib/release-profile.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function readJson(relativePath) {
  return JSON.parse(read(relativePath));
}

function selected(profileName, relativePath) {
  const profile = resolveReleaseProfile(repoRoot, profileName);
  return pathIsCoveredByRoots(relativePath, [
    ...profile.manifest.includePaths,
    ...profile.manifest.optionalIncludePaths,
  ]);
}


function assertPattern(value, pattern, message = `expected ${pattern} to match`) {
  assert.equal(pattern.test(value), true, message);
}

function assertNoPattern(value, pattern, message = `expected ${pattern} not to match`) {
  assert.equal(pattern.test(value), false, message);
}

function assertFullShaPinnedActions(workflow, name) {
  const entries = [...workflow.matchAll(/^\s*-?\s*uses:\s*([^\s#]+).*$/gm)]
    .map((match) => match[1])
    .filter((value) => !value.startsWith("./") && !value.startsWith("../"));
  assert.ok(entries.length > 0, `${name} must use at least one pinned action`);
  for (const entry of entries) {
    assertPattern(entry, /@[a-f0-9]{40}$/i, `${name}: ${entry} is not full-SHA pinned`);
  }
}

const tools = Object.freeze({
  nextest: "0.9.137",
  llvmCov: "0.8.6",
  audit: "0.22.1",
  deny: "0.19.7",
  mutants: "27.0.0",
  fuzz: "0.13.1",
});

test("package scripts expose fail-closed standard Rust tools", () => {
  const scripts = readJson("package.json").scripts;
  assert.equal(scripts["test:rust:nextest"], "cargo nextest run --locked --profile ci");
  assert.equal(scripts["audit:rust"], "cargo audit --deny warnings");
  assert.equal(scripts["deny:rust"], "cargo deny check");
  assert.equal(
    scripts["coverage:rust"],
    "cargo llvm-cov nextest --locked --workspace --all-features --lcov --output-path target/llvm-cov/lcov.info",
  );
  assert.equal(scripts["mutants:rust"], "cargo mutants --workspace --locked");
  assert.equal(scripts["fuzz:rust"], "cargo +nightly fuzz run json_parse -- -max_total_time=60");
  assert.equal(
    scripts["check:rust:standard"],
    "npm run deny:rust && npm run audit:rust && npm run test:rust:nextest",
  );
});

test("nextest is deterministic and never retries failures", () => {
  const config = read(".config/nextest.toml");
  assertPattern(config, /\[profile\.default\][\s\S]*?retries\s*=\s*0/);
  assertPattern(config, /\[profile\.ci\][\s\S]*?retries\s*=\s*0/);
  assertNoPattern(config, /retries\s*=\s*[1-9]/);
  assertPattern(config, /\[profile\.ci\][\s\S]*?fail-fast\s*=\s*false/);
});

test("pull-request Rust quality workflow pins tools and fails closed", () => {
  const workflow = read(".github/workflows/rust-quality.yml");
  assertPattern(workflow, /^permissions:\s*\n\s+contents:\s*read\s*$/m);
  assertNoPattern(workflow, /^\s+\w[\w-]*:\s*write\s*$/m);
  assertPattern(workflow, /^\s*pull_request:\s*$/m);
  assertPattern(workflow, /^\s*push:\s*$/m);
  assertFullShaPinnedActions(workflow, "rust-quality.yml");

  for (const [crate, version] of [
    ["cargo-nextest", tools.nextest],
    ["cargo-audit", tools.audit],
    ["cargo-deny", tools.deny],
  ]) {
    assertPattern(
      workflow,
      new RegExp(`cargo install ${crate} --version ${version.replaceAll(".", "\\.")} --locked`),
      `${crate} must be exact-version installed with --locked`,
    );
  }
  assertPattern(workflow, /cargo deny check/);
  assertPattern(workflow, /cargo audit --deny warnings/);
  assertPattern(workflow, /cargo nextest run --locked --profile ci/);
});

test("nightly workflow owns expensive coverage mutation and fuzzing", () => {
  const workflow = read(".github/workflows/nightly-quality.yml");
  assertPattern(workflow, /^permissions:\s*\n\s+contents:\s*read\s*$/m);
  assertPattern(workflow, /^\s*schedule:\s*$/m);
  assertPattern(workflow, /^\s*workflow_dispatch:\s*$/m);
  assertNoPattern(workflow, /^\s*pull_request:\s*$/m);
  assertFullShaPinnedActions(workflow, "nightly-quality.yml");

  for (const [crate, version] of [
    ["cargo-nextest", tools.nextest],
    ["cargo-llvm-cov", tools.llvmCov],
    ["cargo-mutants", tools.mutants],
    ["cargo-fuzz", tools.fuzz],
  ]) {
    assertPattern(
      workflow,
      new RegExp(`cargo install ${crate} --version ${version.replaceAll(".", "\\.")} --locked`),
      `${crate} must be exact-version installed with --locked`,
    );
  }
  assertPattern(workflow, /cargo nextest run --locked --profile ci/);
  assertPattern(workflow, /cargo llvm-cov nextest --locked --workspace --all-features --lcov/);
  assertPattern(workflow, /cargo mutants --workspace --locked/);
  assertPattern(workflow, /cargo \+nightly fuzz run json_parse -- -max_total_time=60/);
});

test("CodeQL keeps JavaScript and Rust data-flow analysis", () => {
  const workflow = read(".github/workflows/security.yml");
  assertPattern(workflow, /languages:\s*javascript-typescript/);
  assertPattern(workflow, /languages:\s*rust/);
  assertPattern(workflow, /queries:\s*security-extended/g);
  assertFullShaPinnedActions(workflow, "security.yml");
});

test("parser fuzz target checks successful JSON round trips", () => {
  const manifest = read("fuzz/Cargo.toml");
  const target = read("fuzz/fuzz_targets/json_parse.rs");
  assertPattern(manifest, /cargo-fuzz\s*=\s*true/);
  assertPattern(manifest, /name\s*=\s*"json_parse"/);
  assertPattern(manifest, /libfuzzer-sys\s*=\s*"0\.4"/);
  assertPattern(target, /fuzz_target!/);
  assertPattern(target, /json::parse_str/);
  assertPattern(target, /to_compact_string/);
  assertPattern(target, /assert_eq!/);
});

test("toolchain documentation separates PR nightly and release responsibilities", () => {
  const docs = read("docs/standard-toolchain.md");
  for (const heading of ["Pull requests", "Nightly", "Release", "Local commands", "Pinned tool versions"]) {
    assertPattern(docs, new RegExp(`^## ${heading}$`, "m"));
  }
  for (const tool of ["cargo-nextest", "cargo-audit", "cargo-deny", "cargo-llvm-cov", "cargo-mutants", "cargo-fuzz", "CodeQL"]) {
    assert.ok(docs.includes(tool), `documentation must cover ${tool}`);
  }
  assertPattern(docs, /Retries are disabled/);
  assertPattern(docs, /does not claim that these Rust commands were executed locally/);
});

test("standard quality tooling belongs to the developer artifact, not core", () => {
  for (const relativePath of [
    ".config/nextest.toml",
    ".github/workflows/rust-quality.yml",
    ".github/workflows/nightly-quality.yml",
    "docs/standard-toolchain.md",
    "fuzz/Cargo.toml",
    "fuzz/fuzz_targets/json_parse.rs",
  ]) {
    assert.equal(selected("developer", relativePath), true, `${relativePath} missing from developer profile`);
    assert.equal(selected("core", relativePath), false, `${relativePath} leaked into core profile`);
  }
});
