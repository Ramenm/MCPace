# Parent-Death Process Guardian Design

## Problem

`runTestProcess` owns a detached command tree only while its caller remains alive. If the Node orchestrator receives `SIGTERM` or `SIGKILL`, the detached command becomes orphaned and continues under PID 1. A controlled reproduction on the current implementation leaves the child alive after both parent signals.

This violates the process-capability invariant: every spawned command must have exactly one live owner, and loss of that owner must revoke the command tree rather than transfer ambient lifetime to the operating system.

## Goals

- A target command cannot outlive an abruptly terminated `runTestProcess` caller.
- Both graceful parent termination and uncatchable parent death are covered.
- Normal exit, non-zero exit, signal exit, timeout, output limit, spawn error, descendant leak, guardian failure, and parent disconnect remain distinguishable.
- The target's stdout and stderr contracts remain unchanged.
- Cleanup remains bounded and reports remaining identities rather than claiming success from a sent signal.
- No global process signal handler is installed by importing a library.

## Non-goals

- Surviving kernel panic, power loss, or machine reboot.
- Sandboxing a malicious target that deliberately escapes all inherited process and environment identity.
- Replacing OS-native Windows Job Objects in this slice.

## Architecture

`runTestProcess` will fork a small guardian process before any target exists. The guardian receives the immutable launch request over a private IPC channel, spawns the target as its own detached process group, forwards output, and owns descendant tracking and cleanup.

```text
caller
  │ private IPC
  ▼
guardian ───────► target process group ───────► descendants
  │
  ├─ normal final receipt ──► caller
  └─ IPC disconnect ────────► bounded cleanup, then exit
```

The ordering removes the current spawn-to-guardian race:

1. caller forks guardian;
2. caller sends a validated immutable launch request;
3. guardian spawns target;
4. guardian returns target identity;
5. only then is the command considered active.

If the caller dies before step 3, no target exists. If it dies after step 3, the guardian observes IPC disconnect and revokes the target tree.

## Components

### `scripts/lib/process-tree.mjs`

Owns bounded process-table parsing, target identity, descendant observation, signalling, disappearance verification, and Windows tree termination. Linux identities contain PID and `/proc/<pid>/stat` start-time ticks so PID reuse cannot authorize a signal to a different process.

### `scripts/lib/test-process-guardian.mjs`

A standalone, import-safe guardian entrypoint. It accepts one `start` message, emits `spawned` and one terminal receipt, handles one idempotent stop request, and treats IPC disconnect as `parent-disconnect`. It writes no diagnostic text to stdout/stderr; those streams are reserved for the target.

### `scripts/lib/test-process-runner.mjs`

Retains policy validation, timeout/output accounting, output capture, mirroring, immutable result construction, and fallback cleanup if the guardian itself fails. It no longer directly spawns the target command.

## State machine

```text
created
  → waiting-for-start
  → spawning
  → running
  → stopping(timeout|output-limit|parent-disconnect)
  → cleaned
  → exited

running → target-terminal → leak-check → final-receipt → exited
spawning → spawn-error → final-receipt → exited
any nonterminal state → IPC disconnect → cleanup-if-needed → exited
```

Only the first stop reason wins. Repeated stop messages and repeated disconnect notifications are idempotent.

## Failure semantics

- Guardian spawn failure: `spawn-error`, no target exists.
- Target spawn failure: guardian returns `spawn-error`.
- Guardian exits before a terminal receipt: caller performs fallback cleanup using the last reported target identity and returns `guardian-error`.
- Parent disconnect: guardian cleans without waiting for a caller acknowledgement.
- Cleanup signal delivery is not proof. `verified` requires every tracked identity to disappear or no longer match its start token.
- A PID whose start token changed is considered a different process and is never signalled.

## Tests

Runtime tests must prove:

1. Killing the orchestrator with `SIGTERM` removes the target.
2. Killing it with `SIGKILL` removes the target.
3. A target that creates a detached descendant is fully removed after parent death.
4. Normal successful output and exit semantics are unchanged.
5. Non-zero and signal exits remain distinct from timeout.
6. Parent death before the guardian receives `start` creates no target.
7. An intentionally crashed guardian triggers caller fallback cleanup.
8. A mismatched Linux start token is never signalled.
9. Twenty repeated parent-death runs leave no matching process or guardian.

## Rollout

The guardian is used first by `runTestProcess`, which already fronts `run-node-tests` and `check-ci`. No call-site API changes are required. Existing test-quality and architecture ratchets must remain unchanged. The guardian, process-tree module, tests, specification, and plan must be present in the source-release manifest.
