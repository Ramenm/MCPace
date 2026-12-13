# Approval Authority Fitness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Convert the one-time approval receipt acceptance contract into an executable reference oracle and an exact no-growth audit for legacy caller-controlled grant paths.

**Architecture:** A dependency-free Node reference model specifies canonical JSON action digests, opaque random receipt identifiers, one-way receipt lookup, issue/revoke/expire/consume transitions, exact binding, replay denial, and redacted audit output. A separate Rust-source audit inventories every production occurrence of legacy `allow*` keys, grant fields/parsers/decisions, and environment bypasses. The oracle does not claim Rust runtime closure; the baseline remains open until native `ConsumedApprovalReceipt` enforcement replaces every legacy entry.

**Tech Stack:** Node.js 22 ESM, `node:test`, standard-library `crypto`, deterministic injected clock/randomness, existing CI/endgame/assurance/architecture/release scripts.

## Global Constraints

- Follow `docs/superpowers/handoffs/06-approval-receipts.md` and `docs/security/security-context-architecture.md`.
- Do not modify Rust production behavior without cargo check/test/fmt/clippy/build evidence.
- Receipt identifiers are opaque random secrets; the reference store keeps only a domain-separated one-way digest.
- Canonical action digest binds server, tool, arguments, risk class, and policy version.
- Consume occurs before dispatch and is irreversible; no restore API exists.
- Caller `allow*` booleans, arrays, descriptions, client/session strings, or environment flags never become authority in the oracle.
- Exact baselines require one stable occurrence ID and one non-empty migration reason per entry.
- New and stale legacy-authority entries both fail closed.
- Do not weaken existing quality/security/release gates.

---

### Task 1: Canonical action digest and bounded JSON model

**Files:**
- Create: `scripts/lib/approval-receipt-model.mjs`
- Create: `tests/node/approval-receipt-model.test.mjs`

- [x] **Step 1: Write failing tests** for key-order invariance, type/array-order sensitivity, domain binding, cycles, unsupported values, non-finite numbers, and resource limits.
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Implement bounded deterministic JSON canonicalization.**
- [x] **Step 4: Implement domain-separated SHA-256 action and receipt-id digests.**
- [x] **Step 5: Run focused tests and verify GREEN.**

### Task 2: One-time receipt state machine oracle

**Files:**
- Modify: `scripts/lib/approval-receipt-model.mjs`
- Modify: `tests/node/approval-receipt-model.test.mjs`

- [x] **Step 1: Write failing tests** for exact matching consume, replay, mismatch dimensions, expiry boundary, revocation, collision retry, and audit redaction.
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Implement injected clock/random source, issue/revoke/consume, typed errors, and immutable consumed capability.**
- [x] **Step 4: Prove failure after consume cannot restore authority.**
- [x] **Step 5: Run deterministic generated properties and verify GREEN.**

### Task 3: Exact legacy caller-authority scanner

**Files:**
- Create: `scripts/lib/rust-authority-scan.mjs`
- Create: `scripts/approval-authority-audit.mjs`
- Create: `reports/approval-authority-baseline.json`
- Create: `tests/node/approval-authority-audit.test.mjs`

- [x] **Step 1: Write failing lexical fixture tests** for exact grant keys, fields, parsers, generic `allow` prefix, environment bypass, test/comment/literal exclusion, and deterministic IDs.
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Implement comment/test-aware Rust string and identifier scanning.**
- [x] **Step 4: Implement exact baseline validation/comparison and closure reporting.**
- [x] **Step 5: Generate a reasoned baseline for all current production paths.**
- [x] **Step 6: Run focused and repository audits; verify GREEN.**

### Task 4: CI, assurance, architecture, and release integration

**Files:**
- Modify: `scripts/check-ci.mjs`
- Modify: `scripts/endgame-readiness.mjs`
- Modify: `scripts/project-assurance.mjs`
- Modify: `scripts/architecture-debt-inventory.mjs`
- Modify: `scripts/architecture-boundary-guard.mjs`
- Modify: `release-manifest.json`
- Add/modify corresponding Node integration tests and generated assurance/inventory reports.

- [x] **Step 1: Write failing integration tests.**
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Add audit before broad tests and report open closure honestly.**
- [x] **Step 4: Add exact debt to shared architecture inventory/budgets.**
- [x] **Step 5: Include oracle, scanner, baseline, tests, and plan in source release.**
- [x] **Step 6: Refresh reports and verify GREEN.**

### Task 5: Full verification and reproducible handoff

- [ ] **Step 1: Run all Node tests stable, reverse, and shuffle seed `20260728`.**
- [ ] **Step 2: Run all available syntax/static/security/dependency/workflow/architecture/archive/release gates.**
- [ ] **Step 3: Verify release-readiness remains blocked only by explicit native requirements.**
- [ ] **Step 4: Run complete diff review and commit cleanly.**
- [ ] **Step 5: Build and independently verify source release, project ZIP, bundle, patch, evidence archive, and checksums.**
