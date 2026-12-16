# Application Boundary Ratchet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create a deterministic no-regression gate for internal CLI dispatch bridges and top-level Rust module dependency cycles.

**Architecture:** A dependency-free Node scanner reuses the Rust lexical sanitizer, maps production files to top-level module owners, extracts `crate::` dependencies, computes strongly connected components, and inventories executable `app::run_internal` calls. Exact reasoned baselines distinguish current migration debt from new regressions.

**Tech Stack:** Node.js 22 ESM, `node:test`, filesystem fixtures, Tarjan SCC, existing CI/endgame/assurance/architecture scripts.

## Global Constraints

- Do not modify Rust production behavior without native Rust verification.
- Follow RED → GREEN → REFACTOR for scanner and integration changes.
- Do not encode allowed counts without exact IDs and reasons.
- Unexpected and stale baseline entries both fail closed.
- Do not classify `src/bin/*`, tests, comments, literals, or `#[cfg(test)]` items as library architecture.
- Preserve deterministic JSON and repository-relative paths.
- Do not weaken existing test-quality, security, release, or architecture gates.

---

### Task 1: Production Rust dependency and CLI-bridge scanner

**Files:**
- Create: `scripts/lib/rust-application-architecture-scan.mjs`
- Create: `tests/node/application-architecture-audit.test.mjs`

**Interfaces:**
- Produces: `scanApplicationArchitecture(repoRoot) -> { modules, edges, cycles, cliBridges }`

- [ ] **Step 1: Write failing fixture tests** for direct and aliased `run_internal` calls, grouped imports, deterministic SCCs, test/literal exclusion, and stable IDs.
- [ ] **Step 2: Run focused tests and verify expected RED imports.**
- [ ] **Step 3: Implement production-file discovery and top-level ownership.**
- [ ] **Step 4: Implement grouped/direct `crate::` dependency extraction and Tarjan SCC calculation.**
- [ ] **Step 5: Implement direct/import-aliased CLI bridge detection with exact anchors.**
- [ ] **Step 6: Run focused tests and verify GREEN.**

### Task 2: Exact baseline and audit CLI

**Files:**
- Create: `scripts/application-architecture-audit.mjs`
- Create: `reports/application-architecture-baseline.json`
- Modify: `tests/node/application-architecture-audit.test.mjs`

**Interfaces:**
- Produces: `compareApplicationArchitectureBaseline(scan, baseline) -> comparison`
- CLI: `node scripts/application-architecture-audit.mjs --json [--enforce] [--require-closure]`

- [ ] **Step 1: Add failing tests** for unexpected, stale, duplicate, malformed, and metadata-drift entries.
- [ ] **Step 2: Verify RED.**
- [ ] **Step 3: Implement exact baseline validation and comparison.**
- [ ] **Step 4: Generate one reasoned entry per current bridge and cycle.**
- [ ] **Step 5: Verify repository audit passes with closure explicitly open.**
- [ ] **Step 6: Commit scanner and baseline.**

### Task 3: CI, assurance, endgame, and release ownership

**Files:**
- Modify: `scripts/check-ci.mjs`
- Modify: `scripts/endgame-readiness.mjs`
- Modify: `scripts/project-assurance.mjs`
- Modify: `release-manifest.json`
- Modify: `tests/node/application-architecture-audit.test.mjs`
- Modify: `tests/node/outbound-network-integration.test.mjs`
- Modify: `tests/node/assurance-report.test.mjs`
- Modify: `tests/node/endgame-readiness.test.mjs`
- Modify: `tests/node/docs-and-package.test.mjs`

- [ ] **Step 1: Write failing integration tests** for CI ordering, endgame warning, assurance claim, and release inclusion.
- [ ] **Step 2: Verify RED.**
- [ ] **Step 3: Add `check:application-architecture` before the broad suite.**
- [ ] **Step 4: Add honest open-debt endgame and assurance results.**
- [ ] **Step 5: Add all new evidence files to the release contract.**
- [ ] **Step 6: Run focused tests and verify GREEN.**

### Task 4: Architecture inventory and budget ratchet

**Files:**
- Modify: `scripts/architecture-debt-inventory.mjs`
- Modify: `scripts/architecture-boundary-guard.mjs`
- Modify: `tests/node/architecture-debt-inventory.test.mjs`
- Modify: `tests/node/architecture-boundary-guard.test.mjs`

- [ ] **Step 1: Write failing tests** requiring bridge/cycle debt in the shared inventory.
- [ ] **Step 2: Verify RED.**
- [ ] **Step 3: Project scanner comparison without duplicate scanning rules.**
- [ ] **Step 4: Add budgets that may decrease but cannot grow.**
- [ ] **Step 5: Verify GREEN and commit.**

### Task 5: Full verification and evidence handoff

- [ ] **Step 1: Refresh assurance and inventory reports in dependency order.**
- [ ] **Step 2: Run all Node tests stable, reverse, and shuffle seed `20260728`.**
- [ ] **Step 3: Run all available syntax/static/security/dependency/workflow/architecture/archive/release gates.**
- [ ] **Step 4: Verify exact native blockers remain visible.**
- [ ] **Step 5: Run `git diff --check`, review complete diff, and commit a clean branch.**
- [ ] **Step 6: Build and independently verify project ZIP, source release, Git bundle, patch, checksums, and evidence archive.**
