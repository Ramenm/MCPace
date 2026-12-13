# MCPace Core Product Simplification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Separate the local scheduler product from optional lab, edge, and developer-tooling surfaces while tightening Rust and JSON boundaries without breaking existing commands.

**Architecture:** Introduce deterministic release profiles, make the Rust crate surface private, harden JSON numbers and migrated errors, and add standard quality-tool configurations. Preserve runtime behavior and existing external entry points.

**Tech Stack:** Rust 1.95, Node.js 22, npm 10, serde_json, thiserror, GitHub Actions.

## Global Constraints

- Default release profile is `core`.
- Existing CLI/script paths remain compatible.
- No test may be skipped or weakened.
- No generated evidence file may become runtime configuration.
- No Rust completion claim is allowed without a real Rust compiler run.

---

### Task 1: Release-profile model

**Files:** `release-profiles/*.json`, `scripts/lib/release-profile.mjs`, `scripts/build-release-artifacts.mjs`, `tests/node/release-profile.test.mjs`

- [x] Write failing tests for parsing, inheritance, cycles, duplicate removal, unknown profiles, and deterministic resolution.
- [x] Verify RED.
- [x] Implement immutable profile resolution and `--profile` support.
- [x] Run focused and release tests.
- [x] Commit.

### Task 2: Core/developer/edge/lab manifests

**Files:** `release-manifest*.json`, release tests and package contracts.

- [x] Write failing tests proving core excludes extended lab data, edge proofs, completed agent plans, and developer scanners.
- [x] Verify RED.
- [x] Split manifests while retaining every runtime-required file.
- [x] Verify deterministic, purpose-specific selections.
- [x] Commit.

### Task 3: Product-boundary documentation

**Files:** `tools/README.md`, `deploy/README.md`, `datasets/README.md`, `docs/architecture/product-boundaries.md`, `README.md`, `docs/README.md`

- [x] Write a failing boundary documentation contract.
- [x] Verify RED.
- [x] Document the four products and artifact selection.
- [x] Run docs/package tests.
- [x] Commit.

### Task 4: Private Rust crate surface

**Files:** `src/lib.rs`, architecture baseline, `tests/node/rust-public-surface.test.mjs`

- [x] Write a failing contract requiring zero public root modules and only the intended public entry points.
- [x] Verify RED.
- [x] Make feature modules crate-private.
- [x] Refresh baseline only by removing resolved debt.
- [x] Run Rust static and architecture tests.
- [x] Commit.

### Task 5: Safe standard JSON numbers

**Files:** `src/json.rs`, numeric consumers, Rust tests, `tests/node/rust-json-number-contract.test.mjs`

- [x] Add a failing contract requiring `serde_json::Number` storage and no string fallback.
- [x] Verify RED.
- [x] Replace number storage and adjust consumers.
- [x] Add Rust tests for large integers, exponent forms, invalid text, and type preservation.
- [x] Run static/source tests.
- [x] Commit.

### Task 6: Typed errors

**Files:** `Cargo.toml`, `Cargo.lock`, `src/json.rs`, `src/json_helpers.rs`, `src/tool_result.rs`, `tests/node/rust-error-contract.test.mjs`

- [x] Add failing contracts requiring `thiserror::Error` on migrated enums.
- [x] Verify RED.
- [x] Add the already-locked 2.x dependency and remove handwritten error boilerplate without changing messages.
- [x] Run static/source tests.
- [x] Commit.

### Task 7: Standard toolchain configuration

**Files:** `.config/nextest.toml`, Rust/CodeQL/nightly workflows, `docs/standard-toolchain.md`, `package.json`, `tests/node/standard-toolchain-contract.test.mjs`

- [x] Add failing tests for permissions, pinned actions, locked commands, nextest, audit, deny, coverage, mutants, fuzz, and CodeQL.
- [x] Verify RED.
- [x] Add fail-closed workflows and local wrappers.
- [x] Run workflow and dependency-policy tests.
- [x] Commit.

### Task 8: Verification and delivery

- [x] Build every profile twice with a fixed timestamp.
- [x] Verify byte reproducibility and every archive entry independently.
- [x] Run stable/reverse/shuffle Node matrices.
- [x] Run all available static, architecture, security, and packaging gates.
- [ ] Produce project, core, developer, edge, lab, bundle, patch, evidence, and checksum artifacts.
- [x] Record the Rust-toolchain limitation precisely.


## Verification receipt

- Release profiles `core`, `developer`, `edge`, and `lab` were each built twice with the same UTC timestamp; ZIP and manifest bytes matched within each profile.
- All 120 Node test files not requiring a current native binary passed in stable, reverse, and seeded-shuffle order: 360/360 file executions.
- The two excluded proof-bound files were run separately and failed only because the current Rust/package fingerprints cannot be bound to a newly built binary in this environment.
- Available static, architecture, security, archive, npm-pack, install, terminal, browser, and release-profile gates were executed.
- Rust 1.95.0, Cargo, rustfmt, and Clippy are unavailable in the execution environment; enforcing native-release gates remain fail-closed.
