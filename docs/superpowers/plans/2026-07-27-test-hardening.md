# Test Hardening and Source-Archive Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the no-Git source handoff testable and releasable through behavior-driven, data-derived tests rather than additional source-text hardcoding.

**Architecture:** `scripts/lib/repo-files.mjs` will expose an explicit source inventory describing both files and provenance mode. A no-Git archive will reuse Git's own ignore engine through an ephemeral external Git directory; `scripts/build-release-artifacts.mjs` will accept that proven mode while preserving stricter tracked-file rules in a real checkout. Tests will build temporary repositories and archives and derive expected sets from their fixture contents.

**Tech Stack:** Node.js 22 built-in test runner, ESM, Git CLI, existing MCPace ZIP/atomic-file helpers; no new dependencies.

## Global Constraints

- Do not create `.git` inside the supplied project tree.
- Do not add network-dependent tests or packages.
- Do not modify Rust product behavior because `cargo` and `rustc` are unavailable in the execution environment.
- Every release input must remain manifest-selected, non-ignored, stable, regular, non-symlinked, portable, and bounded by existing size limits.
- Literal repository counts must be derived from actual metadata or fixtures; retain literals only when they are explicit policy values.
- Generated runtime state, logs, browser traces, and agent transcripts must not be present in the final deliverable.

---

### Task 1: Source Inventory Provenance

**Files:**
- Modify: `scripts/lib/repo-files.mjs`
- Create: `tests/node/repo-files.test.mjs`

**Interfaces:**
- Produces: `inspectWorkingTreeFiles(repoRoot) -> { files: string[], mode: "git-index" | "source-archive" | "filesystem-fallback" }`
- Preserves: `listWorkingTreeFiles(repoRoot) -> string[]`
- Preserves: `listTrackedFiles(repoRoot) -> string[]`, still failing without a readable index.

- [ ] **Step 1: Write failing no-Git ignore tests**

Create temporary source trees with root and nested `.gitignore` files. Assert that `inspectWorkingTreeFiles` returns `source-archive`, includes non-ignored and negated files, excludes ignored files, normalizes deterministic ordering, and leaves the source tree without `.git`.

- [ ] **Step 2: Run the focused test and verify failure**

Run: `node --test tests/node/repo-files.test.mjs`

Expected: FAIL because `inspectWorkingTreeFiles` is not exported.

- [ ] **Step 3: Implement ephemeral Git ignore inventory**

Create a temporary bare Git directory outside the source tree, run `git ls-files --others --exclude-standard -z` with `GIT_DIR` and `GIT_WORK_TREE`, map returned paths to stable regular files, and remove the temporary Git directory in `finally`. Fall back to the deterministic filesystem walk only when neither a real index nor ephemeral Git evaluation is available.

- [ ] **Step 4: Add real-checkout and fallback tests**

Initialize a temporary Git repository and assert `git-index` mode includes tracked plus non-ignored untracked files. Simulate unavailable Git with an injected command option or exported helper boundary and assert `filesystem-fallback` remains deterministic and skips only the existing structural skip directories.

- [ ] **Step 5: Run focused tests**

Run: `node --test tests/node/repo-files.test.mjs`

Expected: PASS.

### Task 2: Release Builder Support for Source Archives

**Files:**
- Modify: `scripts/build-release-artifacts.mjs`
- Modify: `tests/node/release-artifact.test.mjs`

**Interfaces:**
- Consumes: `inspectWorkingTreeFiles(repoRoot)` from Task 1.
- Produces in artifact manifest and command result: `verificationReport.sourceInventoryMode` and `verificationReport.requireTrackedFiles`.

- [ ] **Step 1: Add failing source-archive release tests**

Extend the mini-release fixture builder with `{ initializeGit: false }`. Add tests proving a no-Git archive builds and dry-runs successfully, records `source-archive`, does not create `.git`, preserves executable bits, and produces exactly the manifest-selected non-ignored file set.

- [ ] **Step 2: Add failing ignored-file and fail-closed tests**

In a no-Git fixture, place an ignored secret below an included directory and assert packaging rejects it. Add a test that forces `filesystem-fallback` and asserts release packaging fails before staging because ignore policy is unproven.

- [ ] **Step 3: Run focused tests and verify failures**

Run: `node --test tests/node/release-artifact.test.mjs`

Expected: existing no-Git root tests and new source-archive tests FAIL with the readable-Git-index error or missing inventory metadata.

- [ ] **Step 4: Implement mode-aware source policy**

Use `inspectWorkingTreeFiles` for the allowed set. Attempt `listTrackedFiles` only in `git-index` mode. Set `requireTrackedFiles` to `!dryRun` only for `git-index`; set it to `false` for `source-archive`; reject `filesystem-fallback`. Keep the existing per-file `allowed` check so ignored files encountered while walking an included directory are rejected.

- [ ] **Step 5: Run focused release tests**

Run: `node --test tests/node/release-artifact.test.mjs`

Expected: PASS.

### Task 3: Data-Driven Archive Policy Tests

**Files:**
- Modify: `tests/node/source-archive-policy.test.mjs`
- Modify: `tests/node/clean-archive-hygiene.test.mjs`

**Interfaces:**
- Consumes existing exports from `scripts/lib/source-archive-policy.mjs`.
- No production interface changes unless a missing policy collection must be exported for test derivation.

- [ ] **Step 1: Add table-driven equivalence classes**

Generate cases from exported forbidden prefixes, basenames, extensions, and patterns. For each, test plain, single-root, Windows-separator, and mixed-case forms where the policy is case-insensitive. Derive the expected violation count from the generated case table.

- [ ] **Step 2: Add boundary and false-positive cases**

Cover exact prefix, child path, same-prefix sibling, allowed static database, normalized repeated separators, leading `./`, duplicate violations, and stable sorted output.

- [ ] **Step 3: Run focused policy tests**

Run: `node --test tests/node/source-archive-policy.test.mjs tests/node/clean-archive-hygiene.test.mjs`

Expected: PASS after any narrowly required export adjustment.

### Task 4: Remove Repository-Shape Magic Counts

**Files:**
- Modify: `tests/node/npm-publish-contract.test.mjs`
- Modify: `tests/node/platform-proof.test.mjs`
- Modify: `tests/node/random-100-npm-sweep.test.mjs`
- Modify: `tests/node/random-500-npm-sweep.test.mjs`
- Modify: `tests/node/random-500-reviewed-each-server.test.mjs`
- Modify: `tests/node/random-live-mcp-sweep.test.mjs`
- Modify: `tests/node/lab-metadata-sweep.test.mjs`

**Interfaces:**
- Tests derive expected counts from `release-targets.json`, command catalogs, and fixture arrays already loaded by each test.

- [ ] **Step 1: Replace duplicated literal counts**

Compare report counts to filtered metadata arrays or record lengths. For threshold assertions, calculate bounds from the corpus size or declared acceptance policy fields rather than embedding dataset-name numbers.

- [ ] **Step 2: Add consistency invariants**

Assert totals equal the sum of buckets, identifiers are unique, enabled targets have packages and artifacts, and review deltas reconcile to before/after counts.

- [ ] **Step 3: Run the focused files**

Run: `node --test tests/node/npm-publish-contract.test.mjs tests/node/platform-proof.test.mjs tests/node/random-100-npm-sweep.test.mjs tests/node/random-500-npm-sweep.test.mjs tests/node/random-500-reviewed-each-server.test.mjs tests/node/random-live-mcp-sweep.test.mjs tests/node/lab-metadata-sweep.test.mjs`

Expected: PASS.

### Task 5: Clean Handoff and Full Verification

**Files:**
- Remove generated paths from working copy: `.pi-subagents/`, `.playwright-mcp/`, `.mainhub/`, `data/runtime/`, `.ci-*.log`, and local test logs.
- Preserve executable mode on `packages/npm/cli/bin/mcpace.js`.
- Create final archive outside the project tree.

**Interfaces:**
- Produces: clean project directory and a downloadable ZIP with one named root.

- [ ] **Step 1: Remove only generated/runtime artifacts**

Use the repository's source-archive policy and `.gitignore` as the evidence for removals. Do not delete source, fixtures, reports required by `release-manifest.json`, or the new design/plan documents.

- [ ] **Step 2: Run syntax and focused tests**

Run: `npm run lint:npm` and every focused command from Tasks 1-4.

Expected: PASS.

- [ ] **Step 3: Run the complete Node suite**

Run: `npm test`

Expected: all discovered Node test files PASS from the no-Git tree.

- [ ] **Step 4: Run release and hygiene gates**

Run: `npm run check:clean-archive`, `npm run release:dry-run`, and `node scripts/build-release-artifacts.mjs --json --out-dir <external-temp-dir> --timestamp 270726-180000`.

Expected: source tree, dry-run, ZIP verification, checksum, single-root, and executable-mode checks PASS.

- [ ] **Step 5: Package and inspect final deliverable**

Create a clean ZIP outside the project, list its entries, verify one root, verify forbidden paths are absent, and verify `packages/npm/cli/bin/mcpace.js` has executable bits in ZIP metadata.

## Plan Self-Review

- Spec coverage: source inventory, no-Git release, ignored secret rejection, data-driven tests, artifact cleanup, and final verification are each assigned to a task.
- Placeholder scan: no TBD/TODO or unspecified implementation steps remain.
- Interface consistency: `inspectWorkingTreeFiles` and the two verification report fields are named consistently across tasks.
- Git note: the supplied handoff has no Git metadata, so implementation commits cannot be created without contaminating the deliverable; verification evidence replaces commit checkpoints in this execution.
