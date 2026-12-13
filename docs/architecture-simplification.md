# Architecture simplification guardrails

This pass keeps the hardening behavior from the previous releases, but moves repeated proof/preflight mechanics into one small shared layer.

## Shared command execution

`local-proof` and `tooling-preflight` both need the same answers:

- whether a tool name is a safe executable token;
- whether the tool exists on `PATH` without invoking a shell probe;
- how to use the local `node_modules/.bin` command when that is intended;
- how to spawn the command with the same cleaned child environment.

Those rules now live in `scripts/lib/command-runner.mjs`. Callers can still decide policy (`required`, `optional`, `warn`), but they do not reimplement path probing or Windows shim handling.

## Atomic report output

Generated proof reports should not have a separate write policy per report script. `project-assurance`, `platform-proof`, and `project-inventory` now use the same atomic writer as the release builder and local proof reports.

## Release invariant

Any Node script imported by release-time automation must either be included as a specific `release-manifest.json` entry or live under an included directory. This prevents a source ZIP that passes locally but lacks a shared helper after extraction.

## Development quality loop (October 2026)

Quality is measured by **observable scheduling behavior**, not by the number
of source-code regexes, generated assurance reports, or checklist ticks.

### Three verification lanes

1. **Focused acceptance (every small change):**
   `npm run test:core` exercises a real child-process MCP server under
   `project-isolated` scheduling. It requires Node to be installed and
   **fails**, rather than silently skipping, if Node is missing. It asserts
   distinct project processes, no cross-project retained memory, same-project
   reuse across clients, concurrent blocked calls in different projects, and
   refusal to route without project affinity.
2. **Developer gate (before marking a task done):** `npm run check:dev`
   runs Node syntax/static checks, the Rust boundary contract, all-target
   Rust compilation and the focused process-level acceptance. It does not
   modify generated reports, deploy services or require a clean Git tree.
3. **Release gate (only on an immutable candidate):** `npm run check`,
   complete Rust tests, cross-platform process/crash/live MCP evidence,
   source-bound release proof and signed package checks. Reports must be
   generated and verified from the **same fixed source and binary**.
   Passing the developer gate is never described as release readiness.

### Definition of done for one engineering change

- One bounded problem and explicit success/failure observation; prefer a
  behavioral regression test that fails before the correction.
- No unrelated refactoring, feature or baseline modification in the same
  change. Preserve unrelated dirty work and record an exact diff.
- Focused acceptance passes **twice** on the same source tree, then the
  developer gate passes; report measured elapsed time and any flakiness.
- A test asserting textual syntax does not replace an execution test.
  If the implementation changes but behavior improves, replace the brittle
  expectation with behavioral evidence instead of weakening security.
- Do not check off trusted authorization, atomic cross-process recovery or
  2026-07-28 stateless transport until independent negative/concurrency/
  compatibility tests exist. Lexical audit closure is a separate metric.
- Keep one active workstream, commit reviewable slices after the existing
  dirty tree is deliberately partitioned, and never regenerate stale
  binary-bound proofs merely to make a report appear green.

### Current proof boundaries

The acceptance above proves one **single-MCPace-instance** stateful MCP path
with isolated temporary config and real Node workers. It does **not** prove
client identity, unforgeable project context, durability across process death,
cross-process fairness, resource exhaustion, or OS login/reboot recovery.
Those require independent fixtures and release-stage evidence.

## What this deliberately does not do

This is not a behavior rewrite. The goal is to reduce duplicated automation mechanics while preserving existing CLI, release, package, and MCP runtime behavior.
