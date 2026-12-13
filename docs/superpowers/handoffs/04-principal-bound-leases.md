# Principal-Bound Lease Acceptance Contract

## Purpose

Prevent one client from acquiring authority over another client’s upstream lease and eliminate stale-owner/lock ambiguity. Lease operations use `AuthenticatedPrincipal`, `LeaseEpoch`, `OwnedLease` and `AuditContext` rather than caller-selected identity strings.

## Observed boundary

- `RuntimeLeaseRequest` accepts `client_id`, `session_id`, project and transport routing hints (`src/hub/leases.rs:172-181`).
- MCP and dashboard callers populate these fields from arguments, metadata and headers (`src/mcp_server.rs:1101-1153`, `src/dashboard/tool_runtime.rs`).
- Renew and release accept only `lease_id` (`src/hub/leases.rs:536-680`).
- Takeover checks a caller-derived `sessionLeaseId`, not a trusted owner principal (`src/hub/leases.rs:1079-1084`).
- `generate_lease_id` embeds server token, wall-clock milliseconds, PID and nanoseconds (`src/hub/leases.rs:1293-1304`).
- The file lock is considered stale by age; `LeaseStoreGuard::drop` removes the path without proving it still owns the current lock (`src/hub/leases.rs:717-810`). This creates an ABA risk after stale recovery.

## Required invariant

Every active lease stores owner `PrincipalId`, unpredictable `LeaseId`, current `LeaseEpoch`, expiry and audit metadata. Acquire, renew, release, private listing and takeover validate the authenticated owner and expected epoch atomically under a lock with an owner token.

```rust
struct OwnedLease {
    id: LeaseId,
    owner: PrincipalId,
    epoch: LeaseEpoch,
    expires_at: SystemTime,
}
```

`clientId`, `sessionId`, project root and transport remain routing affinity only. They never establish `AuthenticatedPrincipal`.

## Interfaces and ownership

- `acquire_lease(context: &SecurityContext, request: LeaseRequest) -> Result<OwnedLease, LeaseAccessError>`.
- `renew_lease(principal, lease_id, expected_epoch, ttl, audit)` returns a new epoch.
- `release_lease(principal, lease_id, expected_epoch, audit)` is idempotent only for the same completed operation token; foreign/stale access is denied distinctly.
- `takeover_lease` requires explicit policy authority and expected conflicting epoch.
- Lease ids and lock owner tokens use the project’s OS CSPRNG helper.
- Store schema version migration records owner, epoch and lock token; migration is atomic and backed up.
- `AuditContext` records owner, operation, previous/new epoch and decision without logging secrets.

## Forbidden transitions

- principal A renews/releases/lists principal B’s private lease;
- lease id alone authorizes mutation;
- caller `clientId` or `sessionId` becomes owner identity;
- stale `LeaseEpoch` renews, releases or takes over;
- expired lease is revived by heartbeat;
- two concurrent takeovers both succeed;
- old lock owner removes a replacement lock;
- age-only stale recovery deletes a live lock;
- release followed by heartbeat renewal recreates the lease;
- predictable timestamp/PID lease identifiers are emitted.

## Failing tests to add

1. Cross-principal renew, release, list-private and takeover are denied with stable typed codes.
2. Same routing metadata under two authenticated principals does not merge ownership.
3. Changed caller `clientId` cannot impersonate another principal.
4. Stale epoch is denied after renew, release, expiry and takeover.
5. Exactly one winner exists across barrier-synchronized concurrent takeover attempts.
6. Heartbeat observing lost ownership stops and cannot revive the lease.
7. OS-random ids are fixed-format opaque tokens with collision retry; deterministic tests inject a fake RNG.
8. Lock ABA regression: owner A stalls, B performs approved stale recovery/acquires token B, A drops, token B lock remains.
9. Corrupt/partial store and migration interruption recover from the documented backup or enter safe read-only mode.
10. Serial and parallel tests produce identical state-machine outcomes.

## Implementation sequence

1. Introduce `AuthenticatedPrincipal`, `LeaseEpoch` and typed errors without changing storage.
2. Add principal/epoch fields to a versioned store reader/writer and migration fixtures.
3. Replace lease-id generation with injectable OS randomness.
4. Change renew/release/takeover signatures and all call sites.
5. Bind heartbeat guard to owner and epoch; a failed check marks the result stale.
6. Replace path-only lock guard with cryptographic owner token and compare-before-delete.
7. Add private/public listing policy and audit events.
8. Remove legacy owner inference only after migration and compatibility tests pass.

## Rollout

- Read version 2 and new version during one compatibility window; write only the new schema after backup.
- Existing unowned leases are treated as legacy-local and cannot be remotely renewed/taken over; they expire naturally or require explicit local adoption.
- Expose ownership migration counts and denial metrics without principal secrets.
- Keep lease duration and scheduler semantics unchanged unless tests prove a required correction.

## Rollback

Rollback restores the pre-migration store backup only while no new-schema lease has been consumed. Otherwise enter read-only/single-owner mode and let leases expire. Never fall back to lease-id-only authority or caller-provided identity.

## Verification

```bash
cargo test --locked hub::leases -- --test-threads=1
cargo test --locked upstream::lease -- --test-threads=1
cargo test --locked -- --test-threads=1
cargo test --locked
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo build --release --locked
```

Repeat the concurrency suite with multiple schedules and verify process/lock cleanup on Linux and Windows.

## Closure evidence

Closure requires executable ownership, epoch, heartbeat and lock-ABA tests plus full native gates. Source regex assertions do not close this task.
