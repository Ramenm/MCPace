# Parent-Death Process Guardian Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Ensure every managed test/CI command tree is revoked when its Node orchestrator exits, including `SIGKILL` parent death.

**Architecture:** A forked guardian owns target spawning and cleanup through a private IPC capability. Shared process-tree code uses PID plus Linux start-time identity and provides bounded fallback cleanup to both guardian and caller.

**Tech Stack:** Node.js 22 ESM, `node:child_process`, Linux `/proc`, Windows `taskkill`, `node:test`.

## Global Constraints

- Production changes follow RED → GREEN → REFACTOR.
- No global signal handlers are installed on module import.
- Existing `runTestProcess` call signatures and output fields remain compatible.
- Test-quality, architecture, security, and release allowlists may not be widened.
- All waits and process-table walks remain bounded.
- A sent signal is never reported as verified cleanup without identity disappearance.

---

### Task 1: Reproduce parent-death leaks

**Files:**
- Create: `tests/fixtures/process/orchestrator-parent-death.mjs`
- Create: `tests/node/test-process-parent-death.test.mjs`

**Interfaces:**
- Consumes: existing `runTestProcess(command, args, options)`.
- Produces: a runtime regression test that kills the orchestrator by signal and checks target PIDs.

- [x] **Step 1: Add a fixture that writes target and detached-descendant PIDs, then waits indefinitely.**
- [x] **Step 2: Add `SIGTERM` and Linux `SIGKILL` tests that require both PIDs to disappear.**
- [x] **Step 3: Run the focused test and record RED showing the target survives.**

Run:
```bash
node --test tests/node/test-process-parent-death.test.mjs
```
Expected: FAIL because at least one target identity remains alive after the orchestrator exits.

### Task 2: Extract identity-aware process-tree operations

**Files:**
- Create: `scripts/lib/process-tree.mjs`
- Create: `tests/node/process-tree.test.mjs`
- Modify: `scripts/lib/test-process-runner.mjs`

**Interfaces:**
- Produces: `readProcessIdentity(pid)`, `observeProcessTree(rootIdentity, observed)`, `terminateProcessTree(rootIdentity, policy, observed)`, and immutable cleanup receipts.

- [x] **Step 1: Write tests for Linux stat parsing with spaces and `)` in process names, start-token comparison, and mismatched identity no-signal behavior.**
- [x] **Step 2: Run the tests and verify RED because the module does not exist.**
- [x] **Step 3: Move bounded process-table and cleanup logic into the module and add start-time ticks.**
- [x] **Step 4: Run process-tree and existing process-runner tests.**

### Task 3: Add guardian launch protocol

**Files:**
- Create: `scripts/lib/test-process-guardian.mjs`
- Create: `scripts/lib/test-process-guardian-protocol.mjs`
- Create: `tests/node/test-process-guardian.test.mjs`

**Interfaces:**
- Consumes one strict `start` IPC message and optional `stop` message.
- Produces `spawned` and exactly one immutable final receipt.

- [x] **Step 1: Write protocol validation and target spawn/output tests.**
- [x] **Step 2: Verify RED.**
- [x] **Step 3: Implement strict data-property validation and guardian state machine.**
- [x] **Step 4: Test normal exit, spawn error, timeout stop, duplicate stop, and IPC disconnect cleanup.**

### Task 4: Route `runTestProcess` through the guardian

**Files:**
- Modify: `scripts/lib/test-process-runner.mjs`
- Modify: `tests/node/test-process-runner.test.mjs`

**Interfaces:**
- Preserves the public `runTestProcess` result contract.
- Adds internal `guardian-error` classification only when no valid final receipt exists.

- [x] **Step 1: Add a failing test for guardian crash followed by caller fallback cleanup.**
- [x] **Step 2: Fork guardian before target creation and send the immutable start request.**
- [x] **Step 3: Keep timeout/output accounting in the caller and send idempotent stop messages.**
- [x] **Step 4: Implement bounded fallback cleanup after guardian failure.**
- [x] **Step 5: Run all process-runner, CI-step, and CI-sequence tests.**

### Task 5: Prove parent-death containment and repeatability

**Files:**
- Modify: `tests/node/test-process-parent-death.test.mjs`

- [x] **Step 1: Re-run the original `SIGTERM` and `SIGKILL` tests and verify GREEN.**
- [x] **Step 2: Run twenty independent repetitions and check no fixture PID or guardian remains.**
- [x] **Step 3: Run stable, reverse, and seeded-shuffle repository test plans.**


### Task 5A: Harden untrusted guardian capabilities and receipts

**Files:**
- Modify: `scripts/lib/test-process-runner.mjs`
- Modify: `scripts/lib/test-process-guardian-protocol.mjs`
- Modify: `scripts/lib/test-process-guardian.mjs`
- Modify: `tests/node/test-process-runner.test.mjs`
- Modify: `tests/node/test-process-guardian-protocol.test.mjs`
- Modify: `tests/node/test-process-guardian.test.mjs`
- Create: `tests/fixtures/process/guardian-malformed-runtime.mjs`
- Create: `tests/fixtures/process/large-output.mjs`

**Interfaces:**
- Consumes: the existing public `runTestProcess(command, args, options, hooks)` API and guardian IPC protocol v2.
- Produces: immutable, getter-free, bounded command arguments/environment and independently validated cleanup receipts.

- [x] **Step 1: Add RED tests proving argument arrays, cleanup PID arrays, signal-attempt arrays, and environments reject holes, named fields, symbols, accessors, invalid names, and excessive byte totals without invoking getters.**
- [x] **Step 2: Add RED guardian runtime tests for malformed IPC before start and while a target is running; require bounded exit and verified target cleanup.**
- [x] **Step 3: Implement strict dense-array and bounded-environment normalization shared by request/response parsing and the public runner.**
- [x] **Step 4: Add a large stdout/stderr fixture and verify exact accounting below the limit plus bounded truncation above the limit under pipe backpressure.**
- [x] **Step 5: Run the focused guardian/process-runner suite and record zero active managed identities after every test.**

Run:
```bash
node --test \
  tests/node/process-tree.test.mjs \
  tests/node/test-process-guardian-protocol.test.mjs \
  tests/node/test-process-guardian.test.mjs \
  tests/node/test-process-runner.test.mjs \
  tests/node/test-process-parent-death.test.mjs \
  tests/node/ci-step-runner.test.mjs \
  tests/node/ci-sequence-runner.test.mjs
```
Expected: PASS with zero failed, skipped, or todo tests.

### Task 5B: Stress process lifecycle repeatability

**Files:**
- Modify: `tests/node/test-process-parent-death.test.mjs`
- Modify: `docs/superpowers/plans/2026-07-28-parent-death-process-guardian.md`

- [x] **Step 1: Execute twenty independent `SIGTERM` and twenty Linux `SIGKILL` parent-death rounds and save per-round receipts.**
- [x] **Step 2: Execute twenty dynamic-descendant cleanup rounds and twenty guardian-crash fallback rounds.**
- [x] **Step 3: After every round, verify no active ownership-marked process remains and record any inert unreaped identities separately.**
- [x] **Step 4: Run the complete repository suite in stable, reverse, and seeded-shuffle order on one immutable commit.**

### Task 6: Integrate architecture and release contracts

**Files:**
- Modify: `release-manifest.json`
- Modify: `docs/superpowers/plans/2026-07-28-parent-death-process-guardian.md`

- [x] **Step 1: Add guardian/process-tree/spec/plan/test files to the source-release inventory.**
- [x] **Step 2: Run test-quality, architecture, security, archive, assurance, and release dry-run gates without changing baselines.**
- [x] **Step 3: Mark this plan complete only after fresh final verification and commit atomically.**

## Completion Receipt

Implementation commit verified before this receipt: `b2ade412a70b85bdd8c35b03ab551e0711cb21f3`.

Fresh verification on that immutable commit established:

- focused process-lifecycle suite: 42 tests passed, 0 failed, 0 skipped, 0 todo;
- stress matrix: 60 independent runs, including 40 parent-death signals, with 0 failures and 0 active managed-process leaks;
- complete Node suite: 108/108 files in stable order, 108/108 in reverse order, and 108/108 in seeded-shuffle order (`20260728`);
- quality, architecture, security, packaging, readiness, and release matrix: 40/40 outcomes matched their declared policy;
- 34 mandatory gates exited 0;
- release-readiness, Rust-live, endgame, and publish enforcing gates exited 1 as designed because the Rust toolchain/native release packages are absent;
- no test-quality, architecture, security, persistence, or release allowlist was widened.

The completion commit containing this receipt must itself be rechecked with the same three Node orders and gate policy before integration or artifact publication.
