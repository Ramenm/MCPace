# MCPace — remaining release blockers (2026-10-15)

**Decision: NO-GO for untrusted clients or public distribution.**
This checklist tracks only independently verifiable completion. A zero-debt
static audit does not imply runtime production security.

## P0: trusted authority and privilege boundaries — OPEN

- [ ] Define and authenticate a principal for every HTTP/stdio caller and
      prohibit client-provided identifiers from acting as authorization.
- [ ] Bind a requested privileged action to verified principal, tool, resource,
      project, exact arguments/risk class and expiry.
- [ ] Issue an operator-approved one-time receipt outside the untrusted tool
      surface; store its hash in a crash-safe transactional store.
- [ ] Atomically consume the receipt immediately before execution, with
      replay/multiple workers/clock skew tests.
- [ ] Deny unauthenticated/replayed/cross-project/out-of-scope requests and
      prove each denial via native/live negative tests.
- [ ] Recheck untrusted environment approval bypasses and complete the
      72-item authority baseline. Preserve current fail-closed denial until
      grants are trustworthy.

**Acceptance:** audit closureStatus=closed AND adversarial runtime
concurrency proof. Do not restore self-grant flags as a workaround.

## P0: MCP 2026-07-28 compatibility — OPEN

- [ ] Implement **separate stateless per-request** HTTP route dispatch for
      protocolVersion 2026-07-28; do not mint or require Mcp-Session-Id.
- [ ] Validate per-request `params._meta.io.modelcontextprotocol/protocolVersion`,
      client capabilities and required standard HTTP headers, including
      Mcp-Method and Mcp-Name with Base64 sentinel decoding.
- [ ] Reject mismatched/omitted mirrored headers with 400/-32020, unsupported
      versions with their supported list, and unsupported methods with 404.
- [ ] Add `server/discover`, `resultType` for successful results, and appropriate
      method/capability discovery using the actual 2026-07-28 schema.
- [ ] Support request-scoped cancellation, MRTR, subscriptions/listen and
      requested transport semantics, without unsupported legacy notifications.
- [ ] Preserve legacy 2025-11-25 initialize/initialized/session/DELETE behavior
      in a **separate** compatibility path; run both-era conformance suites.
- [ ] Rework upstream HTTP transport to detect/handle modern stateless
      servers rather than always issuing legacy initialize/DELETE.

**Acceptance:** official schema/compatibility test vectors + live modern and
legacy client/server bidirectional interop.

## P0: leases and crash durability — INCOMPLETE

- [x] Cryptographic owner tokens on three lock families; check before unlink.
- [x] Prevent TTL-only takeover of a lease while owner PID is still alive.
- [x] Explicit write/sync/cleanup errors and stale-state/stop-marker failures.
- [x] Fail closed on corrupt config in client mutations/dashboard/doctor and
      on runtime and service entrypoints.
- [ ] Replace path-based compare-then-unlink with a single OS-coordinated,
      linearizable release/recovery protocol. Include PID-reuse and process
      identity checks, malicious lock recreation and forced kill at each write.
- [ ] Exercise 50–100 concurrent invocations across separate MCPace processes,
      random kill/restart, stale locks and filesystem failures.
- [x] Close the exact static state-durability baseline (0 remaining), while
      preserving fail-closed behavior on invalid primary configuration.

**Acceptance:** exclusive resource is never held by two owners; recovery
never destroys a newer owner's lock; durability audit closed.

## P1: release and packaging — OPEN

- [ ] Clean and freeze an exact commit/fingerprint while protecting current
      200+ changed/untracked working-tree entries.
- [ ] Finish all 125 Node test files (serial npm run check) with an actual
      successful exit, not a partial log.
- [ ] Run Rust tests, integration E2E and isolated login/logout/reboot proof
      for signed Windows, Linux and macOS packages.
- [ ] Verify source-bound live binary hash, provenance, install/uninstall,
      secret hygiene, threat model, supply chain and crash recovery.
- [ ] Compare head-to-head scheduler benchmarks against mcpproxy-go/1MCP/
      MCP Hub for project isolation, concurrent SQLite calls and memory.
- [ ] Remove 2 typed-API/CLI bridges, 4 module dependency cycles, and retire
      internal legacy compatibility subsystems as separately planned.

## Verified checkpoint

- Network policy audit: 11 owned sites, 0 open source debt; IPv4/NAT64
  private/metadata actual HTTPS GET/POST/DELETE negative tests.
- State durability audit: **0 remaining runtime-debt sites; static closure closed**.
  This does not prove linearizable cross-process lock ownership.
- Approval authority audit: 72 remaining runtime-debt sites; **not closed**.
- Rust library suite: **327 passed** before the final protocol-era regression update;
  the new focused HTTP compatibility test passed independently.
- MCP 2026-07-28: **not supported yet**. As a handshake-era-only server,
  the HTTP endpoint deliberately returns an unrecognized modern error on
  2026-07-28 requests so dual-era clients can fall back. It must not return
  the modern `-32022` fingerprint before implementing stateless semantics.
- Service and autostart remain disabled; no client cutover, commit or publish.

Evidence: `docs/security-hardening-2026-10-15.md` and local logs under
`C:\Users\rmatv\Projects\mcpace-safety-20261015`.
