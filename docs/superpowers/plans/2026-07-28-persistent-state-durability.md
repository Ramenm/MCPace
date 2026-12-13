# Persistent State Durability Fitness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an executable versioned-state durability oracle and an exact no-growth audit for production Rust paths that suppress or bypass persistence failure semantics.

**Architecture:** A shared canonical JSON primitive provides deterministic bounded encoding to both approval receipts and the new state model. The state model defines schema/version/epoch/generation/checksum envelopes, compare-and-swap revisions, crash failpoints, post-commit audit behavior, corruption quarantine, repair-intent binding, and explicit repair. A separate source scanner inventories current Rust debt without claiming native closure.

**Tech Stack:** Node.js 22 ESM, `node:test`, standard-library `crypto`, deterministic injected storage/clock/audit/failpoints, existing Rust-source lexical scanners and CI/assurance/release scripts.

## Global Constraints

- Follow `docs/superpowers/specs/2026-07-28-persistent-state-durability-design.md`.
- Do not modify Rust production behavior without native Cargo evidence.
- Missing state and corrupt state must remain distinguishable.
- Ordinary reads never seed, repair, quarantine, or replace malformed state.
- Commit is `{ epoch, generation }` revision-checked and replacement is the linearization point.
- Post-replacement audit failure reports committed state; it never rolls back or advertises a safe blind retry.
- Exact baselines reject new, stale, duplicated, malformed, or metadata-drifted entries.
- Do not weaken test-quality, security, architecture, source-binding, or release gates.

---

### Task 1: Shared bounded canonical JSON primitive

**Files:**
- Create: `scripts/lib/canonical-json.mjs`
- Create: `tests/node/canonical-json.test.mjs`
- Modify: `scripts/lib/approval-receipt-model.mjs`
- Test: `tests/node/approval-receipt-model.test.mjs`

**Interfaces:**
- Produces: `canonicalizeJson(value, { limits, errorFactory }) -> string`.
- Preserves: every existing approval public error code and digest.

- [x] **Step 1: Write failing tests** for deterministic ordering, array order, `-0`, unsupported values, accessors, cycles, sparse arrays, and byte/node/depth limits.
- [x] **Step 2: Run the canonical JSON test and verify RED because the module does not exist.**
- [x] **Step 3: Implement the generic traversal with caller-owned typed errors.**
- [x] **Step 4: Replace the approval-local traversal with the shared primitive and explicit error-code mapping.**
- [x] **Step 5: Run canonical and approval suites and verify all historical digests/errors remain stable.**
- [x] **Step 6: Commit the extraction independently.**

### Task 2: Versioned state envelope and deterministic store

**Files:**
- Create: `scripts/lib/versioned-state-model.mjs`
- Create: `scripts/lib/versioned-state/errors.mjs`
- Create: `scripts/lib/versioned-state/validation.mjs`
- Create: `scripts/lib/versioned-state/canonical-state.mjs`
- Create: `scripts/lib/versioned-state/envelope.mjs`
- Create: `scripts/lib/versioned-state/store.mjs`
- Create: `tests/node/support/versioned-state-fixtures.mjs`
- Create: `tests/node/versioned-state-envelope.test.mjs`
- Create: `tests/node/versioned-state-store.test.mjs`
- Create: `tests/node/versioned-state-repair.test.mjs`

**Interfaces:**
- Produces: `encodeStateEnvelope`, `decodeStateEnvelope`, `createVersionedStateStore`, and `StateModelError`.
- Consumes: `canonicalizeJson` from Task 1.

- [x] **Step 1: Write failing envelope tests** for whole-envelope binding, exact revision shape, checksum mismatch, unknown keys, malformed JSON, non-canonical bytes, duplicate keys, and resource limits.
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Implement canonical envelope encode/decode with a domain-separated SHA-256 over schema, version, epoch, generation, and payload.**
- [x] **Step 4: Write failing store tests** for missing-vs-corrupt, stale epoch/generation, ABA after repair, before-replace failure, after-replace audit failure, explicit repair, exact quarantine bytes, bounded entropy retries, policy/buffer aliasing, and re-entrant or asynchronous audit sinks.
- [x] **Step 5: Implement deterministic commit/load/repair state transitions with epoch rotation and repair-intent binding.**
- [x] **Step 6: Run generated payload permutations and failpoint matrices; verify GREEN.**
- [x] **Step 7: Commit the oracle independently.**

### Task 3: Exact Rust persistence failure-semantics audit

**Files:**
- Create: `scripts/lib/rust-state-durability-scan.mjs`
- Create: `scripts/state-durability-audit.mjs`
- Create: `reports/state-durability-baseline.json`
- Create: `tests/node/state-durability-audit.test.mjs`

**Interfaces:**
- Produces: deterministic findings and `compareStateDurabilityBaseline(scan, baseline)`.
- Tracks: suppressed JSON errors, parse fallbacks, ignored durable deletes, ownerless lock cleanup, and direct state writes.

- [x] **Step 1: Write failing fixtures** covering aliases, multiline calls, cfg-test exclusion, comments/literals, optional-read classification, lock `Drop`, state-path propagation, and deterministic ids.
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Implement lexical scanning and containing-function attribution without dynamic regex construction.**
- [x] **Step 4: Implement exact baseline validation and open/closed reporting.**
- [x] **Step 5: Review every repository occurrence and generate a reasoned baseline with no count-only allowance.**
- [x] **Step 6: Run security-policy, test-quality, and repository audit; verify GREEN.**
- [x] **Step 7: Commit the scanner/baseline independently.**

### Task 4: CI, assurance, architecture, and release ownership

**Files:**
- Modify: `scripts/check-ci.mjs`
- Modify: `scripts/endgame-readiness.mjs`
- Modify: `scripts/project-assurance.mjs`
- Modify: `scripts/architecture-debt-inventory.mjs`
- Modify: `scripts/architecture-boundary-guard.mjs`
- Modify: `release-manifest.json`
- Create: `tests/node/state-durability-integration.test.mjs`
- Modify: generated assurance/inventory reports and existing consumer tests.

- [x] **Step 1: Write failing integration tests for gate order, warning semantics, architecture debt, and release inclusion.**
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Add exact audit before broad tests and preserve open closure as `warn`.**
- [x] **Step 4: Add runtime debt to the shared architecture ratchet.**
- [x] **Step 5: Refresh assurance and inventory deterministically.**
- [x] **Step 6: Run the complete related consumer suite and commit.**

### Task 5: Full verification and reproducible handoff

- [x] **Step 1: Run all Node tests in stable, reverse, and shuffle seed `20260728` orders.**
- [x] **Step 2: Run every available syntax/static/security/dependency/workflow/architecture/archive/release gate.**
- [x] **Step 3: Verify native readiness remains blocked only by explicit missing Rust tools/proofs.**
- [x] **Step 4: Review the complete diff and Git history; verify a clean tree.**
- [x] **Step 5: Build and independently verify source release, project ZIP, bundle, patch, evidence archive, and checksums.**
