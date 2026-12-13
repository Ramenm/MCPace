# Persistent State Durability Fitness Design

## Purpose

MCPace owns durable and semi-durable JSON state across hub metadata, leases, project registry, serve lifecycle state, caches, configuration projections, and operator evidence. The codebase already has bounded reads, atomic-write helpers, corruption diagnostics, and repair paths, but those guarantees are not expressed as one reusable contract. Several production call sites still discard JSON read failures or treat malformed state as absence.

This design creates an executable durability oracle and an exact no-growth audit. It does not claim that the Rust runtime has adopted the oracle until native types and tests replace every debt entry.

## Invariants

1. A missing state file and a corrupt state file are distinct states.
2. Corrupt, truncated, oversized, unsupported-version, or checksum-mismatched state never silently becomes an empty/default payload.
3. Every durable document is bound to a schema id, format version, opaque 256-bit epoch, monotonically increasing generation, canonical payload bytes, and a checksum over all protected fields.
4. Commit uses compare-and-swap revision semantics over `{ epoch, generation }`. A stale writer cannot overwrite a newer state, including after repair resets the generation counter.
5. Failure before atomic replacement preserves the previous committed state.
6. Once replacement succeeds, later audit failure cannot roll back or make the operation safely retryable as though no commit occurred.
7. Repair is explicit. It quarantines the exact corrupt bytes with a digest, binds the quarantine record to the intended replacement payload and audit reason, rotates the epoch, and records the replacement; ordinary reads never repair automatically.
8. Bounds apply before unbounded allocation: input bytes, depth, nodes, strings, and canonical output.
9. Caller-controlled timestamps, generations, schema ids, or checksums do not become trusted state metadata.
10. Exact source baselines reject both new risky occurrences and stale allowances.

## Architecture

### Shared canonical JSON

A dependency-free `canonical-json.mjs` module owns deterministic JSON encoding for plain data. Approval receipts and state envelopes use the same primitive rather than maintaining subtly different sort, number, cycle, accessor, and resource-limit rules.

The primitive accepts a caller-provided error factory so domain modules preserve typed error classes and public error codes without duplicating traversal logic. A reusable policy snapshots and freezes validated resource limits. Unknown option names, accessors, symbols, hidden object properties, sparse arrays, and named array properties are rejected without invoking caller code.

### State envelope

```text
{
  schema: "mcpace.<state>.v1",
  version: 1,
  epoch: "epoch:<64 lowercase hex characters>",
  generation: 7,
  payload: <plain JSON>,
  stateSha256: "sha256:<hex>"
}
```

The domain-separated digest covers `schema`, `version`, `epoch`, `generation`, and the canonical payload. Envelope bytes are canonical. Decode rejects unknown or extra metadata, duplicate-key/non-canonical encodings, malformed UTF-8, unsupported versions, and any metadata or payload tampering.

### Reference store

The public `versioned-state-model.mjs` file is a narrow façade. Validation, canonical digest construction, envelope encoding/decoding, error types, and store transitions live in focused modules under `scripts/lib/versioned-state/`, so each responsibility can be reviewed and tested independently.

An in-memory deterministic store models persistence phases:

```text
missing | committed | corrupt

commit:
  validate expected { epoch, generation }
  encode staged envelope
  failpoint before replace -> old committed bytes remain
  replace -> new revision becomes visible
  required success audit
```

If audit fails after replacement, the result reports `COMMITTED_AUDIT_FAILED` with the committed revision and `retrySafe: false`. It never restores the old state or permits a blind retry. Async audit acknowledgements are rejected and their promise rejection is absorbed so a synchronous transition cannot emit a later unhandled rejection. Audit callbacks cannot re-enter another durable transition.

Repair is a separate operation:

```text
corrupt bytes
  -> compare observed corrupt-bytes digest
  -> quarantine exact bytes + repair-intent digest + reason
  -> rotate to a new random epoch at generation 1
  -> explicit replacement commit
```

The repair-intent digest excludes the newly generated epoch, so an interrupted repair can retry with a new epoch but cannot silently change the replacement payload or audit reason. A failpoint between quarantine and replacement proves that quarantine is idempotent and that the corrupt state remains visible until replacement.

### Rust source audit

The audit is intentionally narrower than a generic filesystem grep. It tracks production patterns that erase or weaken persistence failure semantics:

- `read_json_file(...).ok()` / `.ok()?`;
- `let Ok(...) = read_json_file(...) else ...` when the error is discarded;
- parse fallbacks that replace malformed structured state with another value;
- ignored removal of durable state or ownership-bearing lock files;
- ownerless `Drop` lock cleanup where removal is not conditioned on a stored token;
- direct durable-state writes that bypass an owned atomic repository boundary.

Each occurrence has a stable semantic id, exact metadata, disposition, and migration reason. Reviewed optional discovery reads may be classified separately from runtime debt; the comparison still rejects metadata drift and stale entries.

## Integration

The state durability audit runs before broad Node tests. Endgame and assurance report `warn` while runtime debt exists, not `pass`. Architecture inventory exposes occurrence and runtime-debt counts. Release source includes the oracle, scanner, corpus/baseline, tests, spec, and plan.

## Non-goals

- No Rust production behavior changes without `cargo check/test/fmt/clippy/build` evidence.
- No database or event-sourcing rewrite.
- No claim that every cache deletion must be durable.
- No global requirement that every JSON file use the new envelope; adoption is risk-ordered.
- No suppression of existing native release blockers.

## Migration order

1. Extract and prove shared canonical JSON.
2. Prove envelope, commit, audit, corruption, and repair semantics.
3. Inventory current Rust persistence failure semantics exactly.
4. Integrate the exact audit into quality/release ownership.
5. On a Rust-capable host, implement typed repositories for leases and lifecycle state, then remove baseline entries one by one.
