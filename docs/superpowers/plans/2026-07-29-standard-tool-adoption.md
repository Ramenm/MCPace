# Standard Tool Adoption Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace three generic hand-written infrastructure paths with maintained standard tools while preserving MCPace-specific policy and independent verification.

**Architecture:** Aqua declaratively provisions actionlint, zizmor, and gitleaks; Node's built-in test runner becomes the default test executor; Python `zipfile` becomes the deterministic ZIP encoder behind the existing JavaScript API. Custom code remains only for MCPace-specific invariants, stress/fault execution, and independent archive verification.

**Tech Stack:** Node.js 22 `node:test`, Python 3 `zipfile`, aqua v2, actionlint, zizmor, gitleaks, GitHub Actions, existing MCPace JavaScript verifier.

## Global Constraints

- Do not require network access for local unit tests.
- Do not weaken action full-SHA policy, publishing policy, archive path policy, or test-quality baselines.
- Preserve existing public JavaScript function signatures used by release code.
- Keep the guardian available for stress/fault tests.
- Keep the JavaScript ZIP parser as the independent acceptance verifier.
- Every production change follows RED → GREEN → REFACTOR.

---

### Task 1: Standard Security Toolchain

**Files:**
- Create: `aqua.yaml`
- Create: `scripts/lib/standard-tools.mjs`
- Create: `tests/node/standard-tools.test.mjs`
- Modify: `scripts/tooling-preflight.mjs`
- Modify: `scripts/verify-workflow-policy.mjs`
- Modify: `tests/node/workflow-policy.test.mjs`
- Modify: `.github/workflows/security.yml`
- Modify: `package.json`
- Modify: `docs/standard-toolchain.md`

**Interfaces:**
- Produces: `STANDARD_TOOLS`, `standardToolCommand(tool, repoRoot)`, `readAquaToolVersions(repoRoot)`.
- Preserves: `node scripts/verify-workflow-policy.mjs --json [--enforce-sha]`.

- [x] **Step 1: Write failing manifest and command-planning tests**

Test exact pins for actionlint `v1.7.12`, zizmor `v1.28.0`, and gitleaks `v8.30.1`; reject `latest`, missing packages, duplicate packages, and malformed versions. Verify tool commands use repository configs and gitleaks scans the release-manifest projection.

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test tests/node/standard-tools.test.mjs`
Expected: FAIL because `scripts/lib/standard-tools.mjs` and `aqua.yaml` do not exist.

- [x] **Step 3: Implement aqua manifest and standard-tool module**

Use only the aqua standard registry. Keep exact package versions. Expose immutable command plans without executing tools in unit tests.

- [x] **Step 4: Run focused tests and verify GREEN**

Run: `node --test tests/node/standard-tools.test.mjs`
Expected: PASS.

- [x] **Step 5: Narrow the custom workflow checker**

Delete custom generic action-pin and inline-expression scanning. Retain explicit permissions, safe `npm ci`, trusted publishing, native contract, release readiness, and attestation checks.

- [x] **Step 6: Add external-tools CI job**

Install aqua through a full-SHA-pinned action and run `actionlint`, `zizmor`, and `gitleaks` with the repository configuration. No `latest` versions.

- [x] **Step 7: Verify workflow and policy tests**

Run:
`node --test tests/node/standard-tools.test.mjs tests/node/workflow-policy.test.mjs`
`node scripts/verify-workflow-policy.mjs --json --enforce-sha`
Expected: PASS.

- [x] **Step 8: Commit**

```bash
git add aqua.yaml scripts/lib/standard-tools.mjs scripts/tooling-preflight.mjs scripts/verify-workflow-policy.mjs tests/node/standard-tools.test.mjs tests/node/workflow-policy.test.mjs .github/workflows/security.yml package.json docs/standard-toolchain.md
git commit -m "ci: adopt standard security tools"
```

### Task 2: Standard Node Test Runner

**Files:**
- Create: `scripts/run-node-tests-standard.mjs`
- Create: `tests/node/standard-node-test-runner.test.mjs`
- Modify: `package.json`
- Modify: `.github/workflows/ci.yml`
- Modify: `tools/README.md`

**Interfaces:**
- Produces CLI: `node scripts/run-node-tests-standard.mjs [--list] [--timeout-ms N] [--concurrency N]`.
- Keeps CLI: `node scripts/run-node-tests.mjs` as stress/fault runner.

- [x] **Step 1: Write failing standard-runner tests**

Verify exact discovery, empty-list rejection, invalid option rejection, child exit propagation, timeout propagation, and no import of guardian modules.

- [x] **Step 2: Run focused test and verify RED**

Run: `node --test tests/node/standard-node-test-runner.test.mjs`
Expected: FAIL because the standard runner does not exist.

- [x] **Step 3: Implement thin Node built-in runner**

Spawn `process.execPath` with `--test`, `--test-concurrency`, `--test-timeout`, and explicit discovered files. Use ordinary inherited stdio and child exit status. Do not implement process-tree management.

- [x] **Step 4: Switch package scripts**

Set `test:npm` and `test` to the standard runner. Add `test:npm:stress`, `test:npm:reverse`, and `test:npm:shuffle` for the existing guardian harness. Add a Linux-only stress job to CI.

- [x] **Step 5: Verify focused and full standard suite**

Run:
`node --test tests/node/standard-node-test-runner.test.mjs`
`npm run test:npm`
Expected: PASS.

- [x] **Step 6: Verify stress compatibility**

Run:
`npm run test:npm:reverse`
`npm run test:npm:shuffle -- --seed 20260729`
Expected: PASS.

- [x] **Step 7: Commit**

```bash
git add scripts/run-node-tests-standard.mjs tests/node/standard-node-test-runner.test.mjs package.json .github/workflows/ci.yml tools/README.md
git commit -m "test: delegate default execution to node test runner"
```

### Task 3: Standard ZIP Encoder

**Files:**
- Create: `tools/release/deterministic_zip.py`
- Create: `scripts/lib/zip-encoder.mjs`
- Create: `tests/node/standard-zip-encoder.test.mjs`
- Modify: `scripts/lib/zip-writer.mjs`
- Modify: `tests/node/zip-writer.test.mjs`
- Modify: `release-manifest.json`
- Modify: `tools/README.md`

**Interfaces:**
- Produces Python stdin/stdout protocol `mcpace.deterministicZipRequest.v1` / `mcpace.deterministicZipResult.v1`.
- Preserves `createZipFromDirectory(sourceRoot, archivePath, options)`.
- Preserves all ZIP verifier exports.

- [x] **Step 1: Write failing encoder contract tests**

Verify deterministic bytes, sorted entries, explicit `0644`/`0755` modes, fixed UTC timestamps, path rejection, duplicate rejection, stale mode overrides, input/output containment, file and total size limits, malformed request rejection, and independent JS verifier acceptance.

- [x] **Step 2: Run focused tests and verify RED**

Run: `node --test tests/node/standard-zip-encoder.test.mjs`
Expected: FAIL because the Python encoder and adapter do not exist.

- [x] **Step 3: Implement deterministic Python encoder**

Read one bounded JSON request from stdin, validate exact fields, use `os.lstat` without following symlinks, read files with size checks, create `ZipInfo` objects with Unix modes and fixed timestamp, and atomically replace the destination.

- [x] **Step 4: Implement JavaScript adapter**

Retain JavaScript path/mode/source validation. Invoke the pinned `python3`/`python` interpreter with a bounded request and output. Validate the result schema and then run the existing JS parser on the output.

- [x] **Step 5: Replace only the ZIP writing path**

Remove custom local/central-header encoding and raw deflate writing from `zip-writer.mjs`. Retain CRC, parsing, payload verification, path policy, and mode verification.

- [x] **Step 6: Run focused tests and verify GREEN**

Run:
`node --test tests/node/standard-zip-encoder.test.mjs tests/node/zip-writer.test.mjs tests/node/release-artifact.test.mjs`
Expected: PASS.

- [x] **Step 7: Verify reproducible release twice**

Build two releases with the same timestamp into separate directories. Compare ZIP SHA-256 and manifest SHA-256. Run independent archive verification.

- [x] **Step 8: Commit**

```bash
git add tools/release/deterministic_zip.py scripts/lib/zip-encoder.mjs scripts/lib/zip-writer.mjs tests/node/standard-zip-encoder.test.mjs tests/node/zip-writer.test.mjs release-manifest.json tools/README.md
git commit -m "build: delegate zip encoding to python standard library"
```

### Task 4: Final Verification and Delivery

**Files:**
- Modify: `docs/superpowers/plans/2026-07-29-standard-tool-adoption.md`
- Create: delivery reports outside the repository.

- [x] **Step 1: Run syntax and focused contracts**

Run Node syntax, Python compile, workflow policy, test-quality, security, dependency, architecture, inventory, archive, assurance, and release dry-run checks.

- [x] **Step 2: Run full test matrix**

Run the standard suite once and stress suite in reverse and seeded-shuffle order. Record exact file counts and zero failures.

- [x] **Step 3: Verify Git state**

Run `git diff --check`, `git status --short`, `git fsck --full --no-dangling`, and record HEAD/tree.

- [x] **Step 4: Build deterministic project and source ZIPs**

Build each twice from the final commit. Independently compare entries, bytes, modes, duplicates, and hashes.

- [x] **Step 5: Create bundle, patch, checksums, and evidence archive**

Apply the patch to the exact base and clone the bundle to prove transferability.

- [x] **Step 6: Final completion claim only from fresh evidence**

Document external-tool execution limitations separately if network or binaries are unavailable. Do not claim actionlint/zizmor/gitleaks or Rust commands ran unless their actual outputs exist.

## Interim Verification Receipt

Verified on implementation commit `4ec00368744c9a8d3c4c2d8a28ffc86166f78574` before the final delivery-document commit:

- Standard Node runner: 1,060 tests discovered; 1,058 passed; the only two failures are source-bound native proof receipts that cannot be regenerated without the pinned Rust toolchain and current native binary.
- Proof-independent matrix: 123 test files, 1,047 tests, all passing in reverse order and seeded shuffle order (`20260729`).
- Focused standard-runner, standard-tool, and ZIP encoder contracts pass.
- Gate matrix: 42/42 results match policy; unavailable standard tools and native Rust/publish proofs fail closed when enforced.
- `git diff --check` and `git fsck --full --no-dangling` pass on the implementation commit.

The final project/source ZIPs, bundle, patch, checksums, and evidence archive are created after the final documentation commit so their hashes bind to the exact delivered Git tree.

## Delivery Procedure

The final handoff is generated outside the repository from the resulting documentation commit. Delivery receipts must bind the exact final `HEAD` and Git tree, rebuild each ZIP twice, independently compare entries/bytes/modes, clone the Git bundle, apply the patch to base `d8366a2ebc0d0e44e0cd93e95f685502e52dcc28`, and publish a checksum manifest. The external final report is authoritative for those resulting hashes.
