# Outbound Boundary Fitness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the unresolved outbound-network/SSRF design into an executable policy oracle and a no-regression architecture gate without pretending that static evidence closes the Rust runtime task.

**Architecture:** A language-neutral decision corpus defines address classes and named policies. A dependency-free Node reference model executes the corpus and deterministic property checks. A separate Rust-source audit lexes production files, inventories every DNS/socket/generic-client boundary, and compares exact, reasoned findings against a ratcheting baseline. The gate reports remaining runtime debt separately from regressions.

**Tech Stack:** Node.js 22 ESM, `node:test`, standard-library `net`, filesystem fixtures, existing CI/endgame/release scripts.

## Global Constraints

- Do not modify Rust production behavior without `cargo check`, `cargo test`, `cargo fmt`, `cargo clippy`, and release-build evidence.
- No production tooling code without a failing test first.
- Source regex assertions do not close the central SSRF task.
- The policy oracle is a specification and review aid, not a replacement for the Rust connector.
- Every architecture-baseline exception must identify one exact occurrence and include a non-empty reason.
- New raw DNS/socket/generic HTTP-client occurrences fail closed.
- Removed occurrences are stale debt and also fail until the baseline is reduced.
- Do not modify `package.json`; it participates in current live-proof provenance.
- Preserve deterministic, machine-readable output.

---

### Task 1: Language-neutral outbound-policy decision corpus

**Files:**
- Create: `tests/fixtures/outbound-policy-corpus.json`
- Create: `scripts/lib/outbound-policy-model.mjs`
- Create: `tests/node/outbound-policy-model.test.mjs`

**Interfaces:**
- Produces: `classifyIpAddress(input) -> { family, canonical, class, mappedFrom? }`
- Produces: `evaluateAddress(policyId, input) -> { allowed, reason, classification }`
- Produces: `validateResolvedAddresses({ policyId, addresses, maxAnswers }) -> validated result or typed error`

- [ ] **Step 1: Write failing corpus/model tests** for IPv4/IPv6 loopback, private/ULA, link-local, shared/CGNAT, multicast, unspecified, documentation, benchmark/reserved, public, and IPv4-mapped IPv6 forms.
- [ ] **Step 2: Run the focused test and verify RED** because the model and corpus do not exist.
- [ ] **Step 3: Implement strict parsers and classification** without DNS or network access.
- [ ] **Step 4: Implement named policies** `local-loopback-only`, `remote-public-only`, and `private-network-explicit` with fail-closed unknown classifications.
- [ ] **Step 5: Implement deterministic answer-set validation**: reject empty/excessive sets, reject the whole mixed set when any answer is denied, deduplicate canonical addresses, and preserve stable order.
- [ ] **Step 6: Add deterministic generated properties** proving mapped IPv4 parity, policy determinism, canonicalization idempotence, and mixed-answer fail-closed behavior.
- [ ] **Step 7: Run focused tests and verify GREEN.**
- [ ] **Step 8: Commit** `test: define outbound policy oracle`.

### Task 2: Exact production-network boundary scanner

**Files:**
- Create: `scripts/lib/rust-network-scan.mjs`
- Create: `scripts/network-boundary-audit.mjs`
- Create: `reports/network-boundary-baseline.json`
- Create: `tests/node/network-boundary-audit.test.mjs`

**Interfaces:**
- Produces: `scanRustNetworkBoundaries(repoRoot) -> Finding[]`
- Produces: `compareNetworkBoundaryBaseline(findings, baseline) -> comparison`
- CLI: `node scripts/network-boundary-audit.mjs --json [--enforce] [--repo DIR] [--baseline FILE]`

- [ ] **Step 1: Write failing fixture tests** for exact match, unexpected occurrence, stale occurrence, duplicate baseline id, empty reason, comments/strings ignored, standalone Rust tests excluded, and deterministic ordering.
- [ ] **Step 2: Run the focused test and verify RED** because scanner/audit files do not exist.
- [ ] **Step 3: Implement a lightweight Rust lexical sanitizer** that preserves line numbers while removing comments, strings, byte strings, raw strings, and character literals from matching.
- [ ] **Step 4: Inventory production occurrences** of DNS resolution, TCP connect, generic ureq agent creation, raw URL request dispatch, and direct socket-address iteration.
- [ ] **Step 5: Generate stable occurrence ids** from kind, repository-relative file, normalized statement anchor, and duplicate ordinal.
- [ ] **Step 6: Implement exact baseline comparison** with `unexpected`, `stale`, and `baselineErrors` collections and non-zero enforcement exit.
- [ ] **Step 7: Create the repository baseline** with one reason per currently observed boundary and an explicit target-state category for runtime debt.
- [ ] **Step 8: Run focused tests and repository audit; verify GREEN.**
- [ ] **Step 9: Commit** `test: ratchet outbound network boundaries`.

### Task 3: CI, endgame, assurance, and release integration

**Files:**
- Modify: `scripts/check-ci.mjs`
- Modify: `scripts/endgame-readiness.mjs`
- Modify: `scripts/project-assurance.mjs`
- Modify: `tests/node/network-boundary-audit.test.mjs`
- Modify: `tests/node/project-assurance.test.mjs`
- Modify: `release-manifest.json`

**Interfaces:**
- CI label: `check:network-boundaries`
- Endgame finding: `network-boundary-audit`
- Assurance claim: `outbound-network-boundary`

- [ ] **Step 1: Write failing integration tests** proving the new gate is listed by CI/endgame, assurance distinguishes no-regression evidence from open runtime closure, and release selection includes all new tooling/corpus/baseline files.
- [ ] **Step 2: Run the focused tests and verify RED.**
- [ ] **Step 3: Add the audit before broad test execution in CI** so raw boundary regressions fail cheaply.
- [ ] **Step 4: Add the audit to endgame** with pass/fail for baseline integrity and an explicit warning/next check for unresolved validated-connector closure.
- [ ] **Step 5: Add an assurance claim** that never labels the SSRF task closed until the audit reports zero runtime-debt findings and native proof is current.
- [ ] **Step 6: Add new files to the source-release manifest.**
- [ ] **Step 7: Run integration tests and verify GREEN.**
- [ ] **Step 8: Commit** `ci: enforce outbound boundary fitness`.

### Task 4: Architecture debt inventory enrichment

**Files:**
- Modify: `scripts/architecture-debt-inventory.mjs`
- Modify: `tests/node/architecture-debt-inventory.test.mjs`
- Modify: `scripts/architecture-boundary-guard.mjs`
- Modify: `tests/node/architecture-boundary-guard.test.mjs`

**Interfaces:**
- Adds inventory summary: `outboundNetworkDebt`
- Adds guard check: `outbound-network-occurrences`

- [ ] **Step 1: Write failing tests** requiring architecture inventory to ingest the audit rather than duplicate scanning logic.
- [ ] **Step 2: Verify RED.**
- [ ] **Step 3: Read the audit JSON programmatically** and project counts by kind, owner, and runtime-debt category.
- [ ] **Step 4: Add a guard check** that requires zero regressions and exact baseline utilization.
- [ ] **Step 5: Run focused tests and verify GREEN.**
- [ ] **Step 6: Commit** `refactor: expose outbound debt in architecture inventory`.

### Task 5: Full non-native verification and reproducible handoff

**Files:**
- Modify only for reproduced failures with a failing regression test.

- [ ] **Step 1: Run focused policy, network-audit, architecture, assurance, and release-manifest tests.**
- [ ] **Step 2: Run all Node tests in stable order.**
- [ ] **Step 3: Run all Node tests in reverse order.**
- [ ] **Step 4: Run all Node tests with deterministic shuffle seed `20260728`.**
- [ ] **Step 5: Run syntax, Rust static guard, test-quality, architecture, security, dependency, workflow, inventory, source-archive, and release dry-run gates.**
- [ ] **Step 6: Run `git diff --check`, inspect the complete diff, and verify a clean committed branch.**
- [ ] **Step 7: Record unavailable Rust compile/test/fmt/clippy/build as a remaining blocker rather than weakening evidence.**
- [ ] **Step 8: Produce a Git bundle, patch, checksums, logs, and a verified project ZIP for handoff.**
