# MCPace security hardening checkpoint — 2026-10-15

This is a **partial hardening checkpoint**, not an approval for public deployment.
It was performed on an existing dirty working tree. Do not discard uncommitted
work. An independent copy of all existing modified and untracked files was
saved on the local workstation before these edits.

## Changed in this checkpoint

1. **Public client risk grants fail closed.** MCP stdio and dashboard HTTP
   adapters refuse nonempty caller-provided `allow*` grants, including
   `allowArguments`, `allowToolRiskClasses`, and `allowUnknownTool`.
   The relevant public tool schemas no longer advertise these fields.
   **High-risk operations now require a separate trusted operator mechanism.**
   One-time native approval receipts have **not** been implemented.
2. **Unreviewed installation cannot be self-approved over dashboard HTTP.**
   Discovery requests containing `allowReview` or `allowReviewInstall` are
   refused; the dashboard checkbox was removed. Operator CLI flow remains
   the route for explicit trust decisions.
3. **Windows supervisor state handling improved.** Stop-marker acknowledgement
   propagates failure and logs the error rather than silently ignoring it.
   The supervisor PID file is written as an exclusive same-directory
   temporary file, synced, then published by rename. Deletion of an owned
   registration logs unexpected failures.
4. Added negative Rust tests for caller-granted risk and stop-marker failure.
   The JSON number test now accepts equivalent positive-exponent spellings
   instead of depending on serde_json's exact formatting.
5. Updated the exact approval and durability audit baselines **only for
   changed findings**; unresolved findings retain their explicit debt status.
6. **Outbound network boundary phase 1:** the shared HTTPS agent now uses an
   actual ureq 3.3 `Resolver` that validates every DNS `SocketAddr` handed to
   the connector. Public HTTPS targets reject private, loopback, metadata,
   reserved, translated and mixed answers. Explicit localhost/loopback
   targets accept only loopback addresses. Automatic environment proxies
   and redirects are disabled; TLS platform roots and response budgets remain.
   Raw HTTP probes now validate the complete answer set before connecting.
   Native tests cover the shared address corpus, rebinding combinations and
   actual HTTPS / HTTP cloud-metadata denials.
7. **Outbound HTTP boundary phase 2:** HTTPS JSON-RPC POST and MCP session
   DELETE are exercised through their actual ureq calls against private,
   cloud metadata and IPv4-embedded NAT64 targets. Requests return DNS policy
   denials before any connection. DELETE was extracted into a result-returning
   helper to test the otherwise best-effort cleanup path. All 11 audited
   network boundary sites now have an owned implementation, and the exact
   network audit reports **0 runtime-debt findings** (closure: closed).
   This is a source/test evidence claim, not a full production certification.

## Remaining release blockers

- Approval receipts: authenticate a principal, issue a trusted, action-bound
  and expiring approval, consume it exactly once before privileged dispatch.
  Public MCP/HTTP risk grants must remain denied until this is complete.
  The current baseline still records **72** approval-authority runtime-debt
  findings; passing the baseline means *no drift*, not security closure.
- Outbound policy follow-ups: maintain native tests for HTTPS POST, DELETE
  and raw HTTP probe paths; add a positive TLS-integrated local transport
  fixture, mock DNS / concurrent pooled-connection tests and penetration
  tests for hostile upstream responses. The audited network source sites
  have **0 runtime debt**. This does not cover OS-level sandboxing or every
  possible untracked external network path. The direct connection policy
  intentionally disables implicit enterprise proxy variables; supporting
  explicitly trusted proxies requires its own validation.
- MCP 2026-07-28: implement the new stateless per-request protocol as a real
  parallel transport to the older session-based protocol. Do **not** simply
  append the version string to the list of supported versions.
- Persistent state: **0** registered source-audit runtime-debt findings remain.
  The informational endpoint resolver now reports parse failures explicitly;
  privileged entrypoints reject invalid primary configuration. The audit is
  closed, but token comparison followed by unlink is not an atomic lock
  transition and crash/fencing acceptance tests remain release blockers.
- Architectural CLI bridges / dependency cycles, multi-agent load tests,
  crash/fault injection, full cross-platform native proof and signing,
  exact source-bound E2E/provenance verification.

## Repeatable checks

```powershell
node scripts/approval-authority-audit.mjs --enforce
node scripts/state-durability-audit.mjs --enforce
node scripts/network-boundary-audit.mjs --enforce --require-closure
node --test tests/node/dashboard-contract.test.mjs tests/node/approval-authority-audit.test.mjs tests/node/state-durability-audit.test.mjs tests/node/mcp-surface-connectivity.test.mjs
cargo test --locked --bin mcpace-agent-launcher
cargo test --locked --lib -- --test-threads=1
cargo check --all-targets --locked
git diff --check
```

Do not assume the whole `npm run check` / release-proof suite is green until
it finishes on an unchanged source tree. Existing proof reports embed binary
hashes and source fingerprints; changing Rust files invalidates those reports.
Do not automatically regenerate evidence as a substitute for running the
underlying live native and multi-platform tests.

## Validation after the outbound policy change

- Rust library suite: **326 passed, 0 failed** (`cargo test --locked --lib -- --test-threads=1 --quiet`) after the additional October hardening edits.
- Windows launcher suite: **5 passed, 0 failed**.
- Native `cargo check --all-targets --locked`: passed.
- HTTPS resolver: **5 focused native tests passed**. Concrete cloud-metadata
  and private destinations were denied before connection. Raw HTTP probe
  cloud-metadata denial test also passed.
- Upstream HTTPS POST and DELETE native negative test: both actual dispatch
  paths return a resolver denial for forbidden IPv4 and NAT64 destinations.
  The network exact-baseline closure check reports 0 remaining runtime debt.
- Restart guard deletion now propagates failures rather than masking a blocked
  restart. Hub start checks stale stop-marker deletion before publishing live
  status; Hub stop records stopped state and reports cleanup failure for both
  stop marker and health document. Native negative tests cover inaccessible
  lifecycle file paths. State-durability runtime debt dropped from 22 to 17.
- Node integration groups: network policy, network audit, approval authority
  and architecture inventory tests returned success; dashboard and prior
  authority/durability tests also passed in the earlier hardening phase.
- Network/approval/durability exact-baseline guards, architecture boundary
  guard, Rust static guard, Node syntax check, source archive check and
  `git diff --check`: passed.
- Generated `reports/internal-inventory.json` and `reports/internal-inventory.md`
  refreshed using the repository generator; subsequent freshness check passed.
- Platform proof: 8 pass, 0 warn, 0 fail.
- Assurance: 13 pass, 5 warn, 0 fail; still requires live source-bound Rust
  proof. No report here substitutes for that proof.
- Whole `npm run check` / all-platform publish gates: **not certified**.
  A comprehensive npm check was started and progressed through numerous
  source, integration, dashboard, auto-classification and compatibility tests,
  but the single-threaded 125-file Node run was deliberately stopped after
  a prolonged execution. Its partial log was retained outside the repository
  at `C:\Users\rmatv\Projects\mcpace-safety-20261015\npm-check-after-hardening.log`.
  A partial log is not a passing exit code. Focused Node integration tests,
  Rust checks and all exact-baseline audits were separately successful.
  The interrupted command session was killed and its Node child runner
  was checked for remaining processes.
  Whole-repository `cargo fmt --all -- --check` still finds unrelated
  pre-existing formatting drift; all Rust files changed in this phase passed
  their dedicated rustfmt check.

## Hardening phase 3 — filesystem ownership and corrupt-config refusal

- Hub runtime, lease store and exclusive file locks now mint cryptographic
  owner tokens, write and sync the lock record, inspect ownership before
  removal, and report unexpected unlink failures. A timed-out lease lock is
  **not** taken over while its PID still identifies a live process. Rust
  replacement-owner regression tests were added for all three guards.
- This is **not a linearizable lock protocol**. Token comparison and path
  deletion remain separate filesystem operations, and process identities
  can be reused. Cross-process lock torture tests and an OS-level atomic
  synchronization strategy remain necessary before production claims.
- Serve start-lock and supervisor-stop marker cleanup failures now propagate
  to callers. The program refuses a launch whose lifecycle state cleanup
  fails, and attempts to report both primary and cleanup failures.
- Client install/export/removal/list operations reject malformed existing
  primary config rather than replacing unreadable values with defaults.
  The dashboard refuses to show derived automation/discovery settings from
  a corrupt config. Doctor marks such config not ready and records the error.
- Unified HTTP serve, the managed runtime, restart, service controls, and
  status collection run a strict primary-config preflight. Informational
  endpoint fallback emits diagnostics rather than silently hiding corruption;
  exact state-durability audit now reports zero source-debt findings.
- Exact source-audit state durability ceiling was reduced **17 → 0** using
  reviewed changes only; approval remains **72 open**, network stays
  **0 open**. Audits are lexical regression guards, not penetration or
  platform proof.
- Rust library verification after these edits: **326/326 passed**. A full
  cross-platform isolated login/reboot release matrix, immutable source-bound
  live runtime proof, independent malicious-client auth testing and full
  npm check remain undone.

## Hardening phase 4 — cross-platform test reality and protocol-era correctness

- Fixed whole-suite timeout accounting for 125 serial Node test files. The
  per-test timeout remains unchanged; the parent process no longer mistakes
  the budget for one file for the budget for the entire suite.
- Corrected portable path assertions for actionlint/gitleaks on Windows, the
  POSIX-only executable-mode and invalid-filename ZIP fixtures, and Linux
  process-state/termination cases. Linux signal/tree recovery tests continue
  to run on Linux; explicit Windows guardian tests remain in place.
- Updated architectural and lifecycle source assertions to verify the current
  fail-closed cleanup logic instead of matching deleted best-effort deletion
  statements. Modernization and internal-compatibility guards pass again.
- **MCP-era detection correction:** 2026-07-28 reserves JSON-RPC -32022 for
  servers that implement the modern protocol behavior. MCPace does **not**
  yet implement modern stateless per-request semantics, so its handshake-era
  HTTP endpoint returns 400/-32600 on unknown versions, allowing dual-era
  clients to recognize and fall back to the older session-based protocol.
  A live HTTP negative regression test validates this behavior. Do not
  advertise 2026-07-28 or -32022 until the stateless route exists.
- First complete Node run using the corrected suite timeout: **1061 tests,
  1036 passed, 22 failed, 3 skipped**. The full log is retained at
  `C:\Users\rmatv\Projects\mcpace-safety-20261015\node-full-after-runner-fix.log`.
  A subset of source-contract, Unix-only and platform expectation failures
  was then fixed and successfully re-tested in focused groups. No later
  all-125-file successful exit code exists yet.
- Full Rust library run immediately before the final modern-era HTTP negative
  test: **327/327 passed**. The new negative HTTP test passed separately.
  Final all-target checks and report freshness must be rerun on the frozen
  source tree.
- Unresolved failures from the first Node run include release proof hashes
  bound to earlier source, tests requiring a clean committed Git tree,
  executable policy on still-untracked scripts, and missing native platform
  and independent trust-boundary evidence. Do not waive these to force green.
- Standalone `endgame-readiness` verification was stopped after an extended
  native rebuild without a result. This is **not** evidence of a successful
  release gate.

## Operational safety

No MCPace service, Windows startup entry, Main Hub registry record or
AgentDock/NexusDock configuration was enabled or changed in this checkpoint.
Existing MCP connections must not be switched to the candidate build until
security and protocol acceptance criteria are met.
