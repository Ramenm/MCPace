# Standard Tool Adoption Design

## Goal

Reduce MCPace's maintenance burden by replacing three generic, hand-written infrastructure mechanisms with maintained standard tools while preserving MCPace-specific guarantees:

1. GitHub Actions and secret scanning are owned by `actionlint`, `zizmor`, and `gitleaks`, provisioned declaratively by `aqua`.
2. The default Node test path is owned by Node's built-in `node:test` runner; MCPace's process guardian remains a separate stress/fault harness.
3. ZIP encoding is owned by Python's standard-library `zipfile`; MCPace retains path policy, source selection, and an independent JavaScript ZIP verifier.

The scheduler, affinity/isolation model, security capabilities, release contents, and independent verification remain MCPace-owned.

## Non-goals

- No Rust transport, storage, or workspace migration without a working Rust toolchain.
- No removal of the guardian: it remains necessary for parent-death and escaped-descendant fault tests.
- No removal of the independent ZIP parser/verifier.
- No weakening of action SHA pinning, publishing policy, archive path policy, or test-quality ratchets.
- No network-dependent local test requirement.

## Architecture

### Standard tool manager

A checked-in `aqua.yaml` pins the standard registry and exact versions of:

- `rhysd/actionlint`;
- `zizmorcore/zizmor`;
- `gitleaks/gitleaks`.

GitHub Actions installs aqua through a full-SHA-pinned `aquaproj/aqua-installer` action. The security workflow runs the three tools directly. Local execution uses the same versions when aqua is available; the preflight reports an explicit unavailable state instead of pretending a scan ran.

The custom workflow policy checker is narrowed to MCPace-only invariants:

- explicit permissions;
- lifecycle-script-free `npm ci` flags;
- trusted publishing topology;
- release readiness, attestations, and native package gates.

Generic workflow syntax, expression semantics, template-injection checks, unpinned action checks, and secret detection belong to the standard tools.

### Node test execution

`npm test` invokes a thin standard runner that:

1. uses the existing strict recursive discovery function;
2. passes the explicit file list to `node --test`;
3. sets bounded timeout and concurrency through Node flags;
4. does not implement its own child-process protocol.

The existing `run-node-tests.mjs` and guardian become `test:npm:stress`. Reverse, seeded shuffle, repetition, parent-death, output-limit, and escaped-descendant tests continue to use the stress harness. CI runs the standard suite on every lane and the stress harness in a dedicated Linux job.

### ZIP backend

MCPace continues to validate source paths, modes, symlinks, size limits, and profile selection in JavaScript. The encoder receives a canonical JSON request over stdin and writes the archive with Python `zipfile` using:

- sorted file entries;
- a fixed UTC-derived DOS timestamp;
- explicit Unix regular-file type and permission bits;
- raw-deflate compression at level 9;
- no directory entries;
- no symlink following;
- atomic output replacement.

The existing JavaScript parser independently verifies the resulting archive's central directory, local headers, CRC, payload hashes, modes, duplicates, and size limits. The encoder and verifier are intentionally implemented in different languages to reduce common-mode failure.

## Data flow

### External tools

```text
aqua.yaml -> aqua-installer -> actionlint/zizmor/gitleaks -> CI findings
                                  |
                                  +-> tooling-preflight receipts
```

### Tests

```text
strict discovery -> standard Node runner -> node --test
strict discovery -> stress run plan -> guardian -> node --test chunks
```

### Release archive

```text
MCPace source policy -> canonical encoder request -> Python zipfile
                                              -> archive
archive -> independent JS ZIP verifier -> release receipt
```

## Error handling

- Missing aqua or a standard tool is a hard failure in the dedicated CI job and an explicit `skipped`/`blocked` local preflight result.
- Standard tool versions must match `aqua.yaml`; no `latest` references are allowed.
- The standard test runner fails when discovery is empty, a test exits non-zero, or Node times out.
- The ZIP encoder rejects malformed JSON, unknown fields, duplicate paths, stale mode overrides, unsafe paths, non-regular files, oversize inputs, and unsupported timestamps.
- Python failure output is propagated without exposing file contents.
- The JavaScript verifier remains the release authority; a Python-produced archive is not accepted merely because creation succeeded.

## Testing strategy

- Unit tests for aqua manifest parsing and exact tool command planning.
- Contract tests that prove generic workflow checks were removed from the custom scanner while MCPace-specific checks remain.
- Standard Node runner tests for exact discovery, empty selection rejection, failure propagation, and timeout.
- Regression tests proving `npm test` uses the standard runner and stress commands retain guardian behavior.
- ZIP encoder red/green tests for determinism, modes, unsafe paths, duplicate names, stale overrides, timestamps, size limits, and independent JS verification.
- Full stable standard suite plus reverse/shuffle stress suite.
- Release build twice with the same timestamp and byte comparison.
- Archive, assurance, workflow, security, architecture, and test-quality gates.

## Rollback

Each replacement preserves a compatibility entry point:

- `scripts/run-node-tests.mjs` remains available as the stress runner.
- `scripts/lib/zip-writer.mjs` keeps its public functions while delegating encoding.
- the MCPace-specific workflow checker remains callable.

Rollback is a package-script/config change rather than a product-code rewrite.
