# Hidden Boundary Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove false-green test discovery, release path-containment, ZIP payload-integrity, and quality-allowlist states.

**Architecture:** Introduce one recursive test discovery module shared by runner and audit, split directional containment from symmetric overlap, validate physical paths without following symlink aliases, verify ZIP headers and payload bytes as one invariant, and make every quality allowlist row exact. Existing orchestrators remain thin consumers of these focused boundaries.

**Tech Stack:** Node.js ESM, `node:test`, filesystem primitives, zlib, Git fixtures, existing MCPace release and quality scripts.

## Global Constraints

- Do not modify Rust production behavior without `cargo test`, `cargo fmt`, `cargo clippy`, and release-build evidence.
- Do not modify `package.json`; it participates in live-proof provenance.
- No production change without a failing test first.
- Reject symlinks and unsupported archive variants instead of following or guessing.
- Preserve deterministic sorted inventories and machine-readable failure details.

---

### Task 1: Shared recursive test discovery

**Files:**
- Create: `scripts/lib/test-discovery.mjs`
- Create: `tests/node/test-discovery.test.mjs`
- Modify: `scripts/run-node-tests.mjs`
- Modify: `scripts/test-quality-audit.mjs`
- Modify: `tests/node/test-quality-audit.test.mjs`
- Modify: `release-manifest.json`

**Interfaces:**
- Produces: `discoverTestFiles(root, relativeRoots) -> readonly string[]`
- Consumes: repository root plus repository-relative POSIX test roots.

- [ ] **Step 1: Write failing tests** for nested discovery, deterministic order, missing root, symlink, special entry where supported, and parity between runner/audit inventory.
- [ ] **Step 2: Run the focused tests and verify RED** because nested tests are absent and the shared module does not exist.
- [ ] **Step 3: Implement the strict recursive walker** with `lstat`, path-containment checks, sorted traversal, and regular-file filtering.
- [ ] **Step 4: Replace both private traversal implementations** with the shared module.
- [ ] **Step 5: Run focused tests, syntax, and test-quality check; verify GREEN.**
- [ ] **Step 6: Commit** `fix: make test discovery recursive and shared`.

### Task 2: Directional release paths and symlink-safe boundaries

**Files:**
- Create: `scripts/lib/path-boundary.mjs`
- Create: `tests/node/path-boundary.test.mjs`
- Modify: `scripts/lib/release-source.mjs`
- Modify: `tests/node/release-source.test.mjs`
- Modify: `tests/node/release-artifact.test.mjs`
- Modify: `release-manifest.json`

**Interfaces:**
- Produces: `inspectPhysicalPathBoundary(root, requestedPath, options)` with lexical path, nearest existing ancestor, effective ancestor, and missing tail.
- Produces: directional `pathContains(root, candidate)` semantics inside release selection.

- [ ] **Step 1: Write failing tests** proving a file cannot satisfy a required descendant and symlinked manifest/output components are rejected.
- [ ] **Step 2: Run focused tests and verify RED** for the existing symmetric and lexical checks.
- [ ] **Step 3: Implement physical-boundary inspection** without following requested symlink components.
- [ ] **Step 4: Replace required/include checks with directional containment** and use physical identity for manifest/output safety.
- [ ] **Step 5: Run release-source and artifact tests; verify GREEN.**
- [ ] **Step 6: Commit** `fix: enforce physical release path boundaries`.

### Task 3: ZIP payload-integrity verification

**Files:**
- Modify: `scripts/lib/zip-writer.mjs`
- Modify: `tests/node/zip-writer.test.mjs`
- Modify: `tests/node/release-artifact.test.mjs`

**Interfaces:**
- Extends: `parseZipEntryMetadata(buffer, limits?)` to verify payload bytes while preserving returned metadata.
- Consumes: classic single-disk stored/deflated entries only.

- [ ] **Step 1: Write failing mutation tests** for local/central flag, method, CRC and size mismatches; corrupted compressed bytes; overlapping data ranges; encryption; data descriptors; unsupported method; and uncompressed limits.
- [ ] **Step 2: Run the focused tests and verify RED.**
- [ ] **Step 3: Parse all central fields and cross-check local headers.**
- [ ] **Step 4: Validate data extents, decompress stored/deflated payloads, enforce limits, and recompute CRC.**
- [ ] **Step 5: Run ZIP and release artifact tests; verify GREEN.**
- [ ] **Step 6: Commit** `fix: verify zip payload integrity`.

### Task 4: Exact quality-allowlist ratchet

**Files:**
- Modify: `scripts/test-quality-audit.mjs`
- Modify: `tests/node/test-quality-audit.test.mjs`
- Modify: `reports/test-quality-baseline.json` only if current findings changed.

**Interfaces:**
- Extends: `compareTestQualityBaseline` result with `allowlistDebt` entries for `actual < maxCount`.

- [ ] **Step 1: Write failing tests** for unused, partially used, exact, and exceeded allowlist rows.
- [ ] **Step 2: Run focused tests and verify RED** because stale capacity currently passes.
- [ ] **Step 3: Implement exact-utilization comparison and CLI reporting.**
- [ ] **Step 4: Run the repository audit; reduce any stale baseline rows to exact current counts.**
- [ ] **Step 5: Run focused tests and `--check`; verify GREEN.**
- [ ] **Step 6: Commit** `test: require exact quality allowlist utilization`.

### Task 5: Release source snapshot identity and canonical modes

**Files:**
- Modify: `scripts/lib/release-source.mjs`
- Modify: `scripts/lib/zip-writer.mjs`
- Modify: `scripts/build-release-artifacts.mjs`
- Modify: `tests/node/release-source.test.mjs`
- Modify: `tests/node/zip-writer.test.mjs`
- Modify: `tests/node/release-artifact.test.mjs`

**Interfaces:**
- Produces: deterministic `sourceSnapshotSha256` over path, mode, size, and content digest.
- Extends: ZIP writer with explicit per-path canonical mode overrides derived from manifest executable policy.

- [ ] **Step 1: Write failing tests** for snapshot determinism/content/mode sensitivity and explicit executable/non-executable ZIP modes.
- [ ] **Step 2: Verify RED.**
- [ ] **Step 3: Implement streaming snapshot records and canonical mode mapping.**
- [ ] **Step 4: Include snapshot identity in release JSON and final manifest; verify staged and source identities agree.**
- [ ] **Step 5: Run focused release tests; verify GREEN.**
- [ ] **Step 6: Commit** `feat: bind releases to canonical source snapshots`.

### Task 6: Final verification and reproducible artifacts

**Files:**
- Modify only when a verification failure has a reproduced root cause and failing test.

- [ ] **Step 1: Verify clean Git status and review the complete diff.**
- [ ] **Step 2: Run all 80+ Node test files in stable order.**
- [ ] **Step 3: Run reverse order and deterministic shuffle seed `20260728`.**
- [ ] **Step 4: Run syntax, test-quality, source-archive, assurance, modernization, architecture, and release-readiness non-native gates.**
- [ ] **Step 5: Build a real release from the final clean commit into an external directory and verify exact inventory, modes, payload integrity, source revision, snapshot digest, and checksums.**
- [ ] **Step 6: Record Rust toolchain absence as an explicit remaining blocker; do not claim Rust/security closure.**
- [ ] **Step 7: Produce a clean project ZIP and verification evidence for the user.**

### Task 7: Standard ZIP directory-entry interoperability

**Files:**
- Modify: `scripts/lib/zip-writer.mjs`
- Modify: `tests/node/zip-writer.test.mjs`

**Interfaces:**
- Extends: parsed ZIP metadata with `isDirectory`.
- Preserves: `listZipEntries()` as a file inventory by filtering already-validated directory metadata.

- [x] **Step 1: Reproduce the false rejection** with a safe stored `root/` entry and a real `git archive` ZIP.
- [x] **Step 2: Verify RED** because the trailing slash was treated as an empty path segment.
- [x] **Step 3: Accept only safe empty directory entries** and reject payload-bearing directory entries.
- [x] **Step 4: Reject Unix symlink/special types and name/attribute file-directory disagreement.**
- [x] **Step 5: Verify GREEN** with focused ZIP tests and the full Git project archive.
