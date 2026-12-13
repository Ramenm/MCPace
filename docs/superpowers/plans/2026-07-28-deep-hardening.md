# Deep Hardening and Release Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove hidden correctness and reproducibility defects from MCPace's Node test runner, source-release policy, and ZIP layer while restoring clear architectural ownership and preserving the verified hardened baseline.

**Architecture:** Release intent is parsed by `release-manifest.mjs`; inventory provenance and source selection are resolved by `release-source.mjs`; the builder stages an immutable selection and delegates archive encoding/verification to `zip-writer.mjs`. Test execution is split into a pure deterministic plan and a thin process adapter. Path and quality policies fail closed and use ratchets instead of repository-shape magic numbers.

**Tech Stack:** Node.js 22 built-ins, ESM, `node:test`, Git CLI, existing atomic filesystem and repository inventory helpers; no new runtime dependencies.

## Global Constraints

- Work only on `feature/deep-hardening` in `/mnt/data/mcpace_handoff/.worktrees/deep-hardening`.
- Every production change requires a failing behavior test first and a recorded red/green command.
- Preserve existing stable-copy, no-symlink, atomic-write, and resource-limit guarantees.
- Do not infer authority from file content, caller-provided identity, or caller-provided risk flags.
- Do not add Rust production changes while `cargo`, `rustc`, `rustfmt`, and `clippy` are unavailable.
- Do not weaken an existing gate, add `skip`, lower a threshold, or expand an allowlist to make a test pass.
- Final release artifacts must be written outside the repository and verified against the exact committed source inventory.

---

### Task 1: Restore the Declarative Release Manifest Boundary

**Files:**
- Create: `scripts/lib/release-manifest.mjs`
- Create: `tests/node/release-manifest.test.mjs`
- Modify: `release-manifest.json`

**Interfaces:**
- Produces: `normalizeManifestPath(value) -> string`
- Produces: `canonicalizePathRoots(paths) -> { roots, redundant }`
- Produces: `pathIsCoveredByRoots(relativePath, roots) -> boolean`
- Produces: `parseReleaseManifest(raw) -> normalized manifest model`
- Manifest fields: `schema`, `selection`, `includePaths`, `optionalIncludePaths`, `requiredPaths`, `runtimeDirectories`, `executablePaths`, `outputDirectories`

- [ ] **Step 1: Write path-normalization failure tests**

Add table-driven tests for empty strings, NUL, POSIX/Windows absolute paths, empty segments, drive segments, `.` and `..`. Add passing cases for normalized repository-relative paths.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test tests/node/release-manifest.test.mjs`

Expected: FAIL because `scripts/lib/release-manifest.mjs` does not exist.

- [ ] **Step 3: Implement path normalization and canonical root coverage**

Implement strict normalization, root canonicalization, and deterministic redundant-root reporting. Do not touch the builder yet.

- [ ] **Step 4: Add manifest semantic tests**

Cover unsupported schema/selection, required and executable paths outside include roots, optional/required root overlap, output-root overlap, duplicates, non-array fields, and deterministic error ordering. Assert actual `release-manifest.json` parses with zero rejections and every required/executable path is covered.

- [ ] **Step 5: Implement the normalized manifest model**

Support schema `mcpace.releaseSourceManifest.v3` and fail closed on other schemas. Preserve descriptive metadata while returning normalized policy fields and sorted rejection records.

- [ ] **Step 6: Run focused tests and commit**

Run: `node --test tests/node/release-manifest.test.mjs`

Expected: PASS.

Commit: `refactor: restore declarative release manifest policy`

### Task 2: Restore the Release Source Selection Boundary

**Files:**
- Create: `scripts/lib/release-source.mjs`
- Create: `tests/node/release-source.test.mjs`
- Modify: `scripts/lib/repo-files.mjs` only if an existing provenance interface needs a narrow extension

**Interfaces:**
- Produces: `readReleaseSourceManifest(repoRoot, options) -> { manifestPath, raw, parsed }`
- Produces: `assertValidReleaseSourceManifest(manifest) -> manifest`
- Produces: `resolveReleaseSourceSelection(repoRoot, options) -> immutable sorted selection`
- Produces: `assertSafeReleaseOutput(selection, outDir) -> absolute output path`
- Consumes: `inspectWorkingTreeFiles(repoRoot)` provenance mode and file set

- [ ] **Step 1: Write temporary-tree selection tests**

Create Git and no-Git fixtures. Assert exact selection, deterministic order, optional missing roots, required missing paths, runtime exclusion, policy exclusion, and inventory provenance.

- [ ] **Step 2: Add output-overlap regression tests**

Reject output equal to source root, an ancestor of source root, and a descendant of a selected include root. Allow an external output directory and a manifest-declared ignored output root.

- [ ] **Step 3: Run focused tests and verify RED**

Run: `node --test tests/node/release-source.test.mjs`

Expected: FAIL because the module does not exist.

- [ ] **Step 4: Implement source selection and output containment**

Build the selection from inventory provenance and parsed manifest roots. Report missing required and optional roots separately. Freeze returned arrays/objects where practical to prevent builder mutation.

- [ ] **Step 5: Run focused tests and commit**

Run: `node --test tests/node/release-source.test.mjs`

Expected: PASS.

Commit: `refactor: centralize release source selection`

### Task 3: Make Source Archive Path Policy Fail Closed

**Files:**
- Modify: `scripts/lib/source-archive-policy.mjs`
- Modify: `.gitignore`
- Modify: `tests/node/source-archive-policy.test.mjs`
- Modify: `tests/node/clean-archive-hygiene.test.mjs` if needed for integration coverage

**Interfaces:**
- Preserves: `sourceArchivePolicyIssue(entryPath, options) -> string | null`
- Adds stable syntax-error reasons before generated/runtime matching
- Extends exported forbidden runtime/tool roots without duplicating them in tests

- [ ] **Step 1: Add traversal and local-tool regression tests**

Add failing cases for `../logs/x`, `src/../logs/x`, `src/./x`, absolute paths, control characters, `.mainhub`, `.playwright-mcp`, `.omx`, and `.omc`. Add same-prefix safe siblings to prevent overblocking.

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node --test tests/node/source-archive-policy.test.mjs tests/node/clean-archive-hygiene.test.mjs`

Expected: FAIL on dot-segment and missing runtime/tool roots.

- [ ] **Step 3: Implement strict archive path validation**

Validate the original path before lossy normalization. Return deterministic reasons for absolute, control, empty, `.` and `..` segments. Extend the exported prefix collection and restore matching `.gitignore` entries for locally generated state.

- [ ] **Step 4: Run focused tests and commit**

Run: `node --test tests/node/source-archive-policy.test.mjs tests/node/clean-archive-hygiene.test.mjs`

Expected: PASS.

Commit: `fix: reject ambiguous source archive paths`

### Task 4: Harden ZIP Metadata and Structural Verification

**Files:**
- Modify: `scripts/lib/zip-writer.mjs`
- Create: `tests/node/zip-writer.test.mjs`
- Modify: `tests/node/release-artifact.test.mjs`

**Interfaces:**
- Preserves: `createZipFromDirectory`, `listZipEntries`, `listZipEntryMetadata`
- Adds: `validateUniqueZipEntryNames(metadata) -> true`
- ZIP writer preserves `stat.mode & 0o777` and never infers executability from contents

- [ ] **Step 1: Add executable-mode regression test**

Create a normal `0644` file beginning with Rust `#![` and an explicitly executable CLI file. Assert ZIP metadata remains `0644` and `0755` respectively.

- [ ] **Step 2: Add ZIP parser/verification failure tests**

Cover false EOCD signatures, truncated central directory, non-zero disk fields, out-of-bounds local offsets, unsafe names, duplicate names, ZIP64 sentinels, and central-directory size mismatch using minimal synthetic buffers or exported pure validators.

- [ ] **Step 3: Run focused tests and verify RED**

Run: `node --test tests/node/zip-writer.test.mjs tests/node/release-artifact.test.mjs`

Expected: FAIL on shebang mode inference and missing structural checks.

- [ ] **Step 4: Implement mode preservation and bounded ZIP parsing**

Remove content-based mode promotion. Parse EOCD only when its comment length reaches EOF. Validate single-disk fields, classic limits, central bounds, each entry boundary, safe names, local offsets, and uniqueness.

- [ ] **Step 5: Add Windows-portable path character checks**

Reject `<`, `>`, `:`, `"`, `|`, `?`, and `*` within path segments while retaining existing control, reserved-name, trailing-dot/space, collision, and segment-length checks.

- [ ] **Step 6: Run focused tests and commit**

Run: `node --test tests/node/zip-writer.test.mjs tests/node/release-artifact.test.mjs`

Expected: PASS.

Commit: `fix: verify zip structure and preserve declared modes`

### Task 5: Extract a Strict Deterministic Test Run Planner

**Files:**
- Create: `scripts/lib/test-run-plan.mjs`
- Create: `tests/node/test-run-plan.test.mjs`
- Modify: `scripts/run-node-tests.mjs`
- Modify: `package.json`

**Interfaces:**
- Produces: `parseTestRunOptions(argv) -> normalized options`
- Produces: `createTestRunPlan(testFiles, options) -> { seed, rounds, chunks, selectedCount }`
- CLI supports: `--chunk-size`, `--repeat`, `--shuffle`, `--seed`, `--reverse`, `--from-index`, `--to-index`, `--no-chunk`, `--list`

- [ ] **Step 1: Add option validation regression tests**

Assert rejection of zero/negative/non-integer chunk size and repeat, missing values, one-sided ranges, reversed/empty/out-of-bounds ranges, incompatible flags, duplicate option occurrence, and unknown options.

- [ ] **Step 2: Add planning invariant tests**

For generated file counts, chunk sizes, repeat counts, and seeds, assert each selected file appears exactly once per round, no chunk is empty, stable order without transforms, reverse behavior, and same-seed reproducibility.

- [ ] **Step 3: Run focused tests and verify RED**

Run: `node --test tests/node/test-run-plan.test.mjs`

Expected: FAIL because the planner does not exist.

- [ ] **Step 4: Implement the pure planner**

Use a small deterministic PRNG implemented locally and Fisher-Yates shuffle. Keep option parsing side-effect free. Require positive integers and exact ranges.

- [ ] **Step 5: Refactor the runner into an adapter**

Discover files, create the plan, optionally print it, and execute exact chunks. Report signal termination distinctly. Ensure any non-list successful plan has at least one test file.

- [ ] **Step 6: Run focused and real runner tests**

Run:

```bash
node --test tests/node/test-run-plan.test.mjs
node scripts/run-node-tests.mjs --list --shuffle --seed 123 --repeat 2 --chunk-size 7
node scripts/run-node-tests.mjs --quiet --shuffle --seed 123 --chunk-size 6
```

Expected: focused tests PASS; list is deterministic; real shuffled suite passes.

Commit: `fix: make node test planning strict and reproducible`

### Task 6: Refactor the Release Builder Around the New Boundaries

**Files:**
- Modify: `scripts/build-release-artifacts.mjs`
- Modify: `tests/node/release-artifact.test.mjs`
- Modify: `tests/node/source-archive-hygiene.test.mjs`
- Modify: `tests/node/final-hardening-regressions.test.mjs`

**Interfaces:**
- Consumes normalized manifest and immutable source selection
- Artifact manifest records normalized policy, inventory provenance, executable paths, and exact verification results
- Builder contains no hard-coded required-file list or duplicated archive policy arrays

- [ ] **Step 1: Add builder regression tests**

Assert required paths come from the manifest, optional missing roots are reported but permitted, executable paths must exist and have executable source mode, output overlap is rejected before lock/staging, and a real no-Git source archive builds externally.

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node --test tests/node/release-artifact.test.mjs tests/node/source-archive-hygiene.test.mjs tests/node/final-hardening-regressions.test.mjs`

Expected: FAIL on manifest-owned required/executable/output behavior.

- [ ] **Step 3: Replace inlined parser/selection logic**

Import `readReleaseSourceManifest`, `assertValidReleaseSourceManifest`, `resolveReleaseSourceSelection`, and `assertSafeReleaseOutput`. Stage only the selected files with the existing stable-copy helper. Remove hard-coded required paths and duplicated manifest normalization.

- [ ] **Step 4: Enforce executable-path contract**

Before ZIP creation, require every declared executable path to be selected, regular, and executable. After ZIP creation, compare its UNIX mode metadata to the staged mode.

- [ ] **Step 5: Strengthen exact ZIP verification**

Reject duplicate entries before set comparison and include unique-entry, mode, root, missing, and extra results in the artifact manifest.

- [ ] **Step 6: Run focused tests and commit**

Run: `node --test tests/node/release-artifact.test.mjs tests/node/source-archive-hygiene.test.mjs tests/node/final-hardening-regressions.test.mjs`

Expected: PASS.

Commit: `refactor: build releases from verified source selections`

### Task 7: Add a Test Quality Ratchet

**Files:**
- Create: `scripts/test-quality-audit.mjs`
- Create: `tests/node/test-quality-audit.test.mjs`
- Create: `reports/test-quality-baseline.json`
- Modify: `scripts/check-ci.mjs`
- Modify: `release-manifest.json`
- Modify: `tests/node/assurance-report.test.mjs`
- Modify: `package.json` (remove proof-invalidating convenience aliases; keep runner options on the canonical CLI)

**Interfaces:**
- CLI: `node scripts/test-quality-audit.mjs --json [--write|--check]`
- Measures: source-text assertions, skipped/todo tests, fixed sleeps, empty assertions, and direct runner range use
- Baseline comparison permits equal or improved counts and rejects regressions

- [ ] **Step 1: Write fixture-based audit tests**

Create temporary test files containing source contracts, behavior assertions, skip/todo, fixed delay, and empty assertions. Assert deterministic categorization and file/line evidence.

- [ ] **Step 2: Run focused tests and verify RED**

Run: `node --test tests/node/test-quality-audit.test.mjs`

Expected: FAIL because the audit does not exist.

- [ ] **Step 3: Implement the audit and baseline comparison**

Use conservative lexical patterns with explicit category names. Do not claim semantic certainty; report findings as review signals. Compare aggregate counts and allowlisted files with reasons.

- [ ] **Step 4: Generate and check the repository baseline**

Run:

```bash
node scripts/test-quality-audit.mjs --json --write
node scripts/test-quality-audit.mjs --json --check
```

Expected: baseline is written once, then check passes without hidden absolute paths or timestamps that make it unstable.

- [ ] **Step 5: Add the gate and commit**

Add `check:test-quality` directly to the canonical `scripts/check-ci.mjs` plan immediately after Node tests. Keep `package.json` byte-compatible with the checked-in live-proof evidence by exposing reverse/shuffle through the strict runner CLI rather than convenience aliases; otherwise development-only script names would invalidate runtime evidence. Include the audit script and baseline in the release manifest.

Commit: `test: ratchet implementation-coupled test patterns`

### Task 8: Persist the Security Architecture Handoff

**Files:**
- Create: `docs/security/deep-hardening-threat-model.md`
- Create: `docs/security/security-context-architecture.md`
- Modify: `docs/superpowers/handoffs/03-http-mutation-auth.md`
- Modify: `docs/superpowers/handoffs/04-principal-bound-leases.md`
- Modify: `docs/superpowers/handoffs/05-central-ssrf-policy.md`
- Modify: `docs/superpowers/handoffs/06-approval-receipts.md`

**Interfaces:**
- Defines future Rust types: `AuthenticatedPrincipal`, `AuthorizedMutation`, `OwnedLease`, `ValidatedOutboundTarget`, `ConsumedApprovalReceipt`
- Defines falsifiable state-machine invariants and required executable tests

- [ ] **Step 1: Write the repository threat model**

Document assets, attacker-controlled entry points, trust boundaries, ambient authorities, privileged sinks, failure containment, and release assumptions. Distinguish observed, inferred, and proposed claims.

- [ ] **Step 2: Define the unified security context boundary**

Specify how HTTP/MCP identities, route classification, lease ownership, network validation, approval consumption, and audit correlation flow through privileged operations without caller-provided authority.

- [ ] **Step 3: Convert handoffs into implementation-ready acceptance contracts**

For each handoff, list exact failing tests, forbidden transitions, rollout compatibility, rollback, and verification commands. State that source regex assertions do not close the task.

- [ ] **Step 4: Review documentation consistency and commit**

Search for unresolved placeholders and contradictory identities/terms. Ensure all four handoffs use the same principal, epoch, target, receipt, and audit terminology.

Commit: `docs: define unified security context hardening`

### Task 9: Full Verification and Reproducible Artifact

**Files:**
- Modify only files required by verification failures
- Create external logs and release artifacts under `/mnt/data/deep-hardening-results/`

**Interfaces:**
- Produces a clean branch, external release ZIP, artifact manifest, test logs, and a change manifest tied to exact commit SHA

- [ ] **Step 1: Run focused test set**

Run all new focused test files together. Expected: PASS with zero skip/todo.

- [ ] **Step 2: Run complete Node suites in multiple orders**

Run:

```bash
npm test
node scripts/run-node-tests.mjs --quiet --reverse
node scripts/run-node-tests.mjs --quiet --shuffle --seed 20260728
```

Expected: all discovered files pass in stable, reverse, and deterministic shuffled order.

- [ ] **Step 3: Run all available non-native gates**

Run syntax, Rust static guard, inventory, platform, assurance, archive, source archive, modernization, security policy, dependency policy, workflow policy, test-quality, release readiness report, and endgame report.

Expected: every executable non-native gate exits zero. Rust toolchain absence remains an explicit report blocker, not a hidden skip.

- [ ] **Step 4: Build and verify an external release**

Run the dry-run and a real build with a fixed timestamp into `/mnt/data/deep-hardening-results/release/`. Verify exact entries, one root, no duplicates, portable names, executable modes, checksum, source inventory mode, and source revision.

- [ ] **Step 5: Verify repository state and package deliverable**

Require clean `git status`, record `git rev-parse HEAD`, generate a machine-readable change manifest, and create a project ZIP outside the worktree that preserves Git modes and excludes `.git`/`.worktrees`/generated results.

- [ ] **Step 6: Run final verification after packaging**

Re-run `npm test`, `npm run lint:npm`, `npm run check:clean-archive`, and `npm run release:dry-run` on the final tree. Read full outputs and report exact counts and remaining blockers.

## Plan Self-Review

- Every observed Node/release defect maps to a failing regression test before production changes.
- Release-manifest, source-selection, ZIP, runner, and test-quality responsibilities are separate and have explicit interfaces.
- No task claims Rust security closure without the locked toolchain.
- No step lowers existing gates or introduces repository-shape magic thresholds.
- Final verification includes stable, reverse, and shuffled test order plus a real external release build.
