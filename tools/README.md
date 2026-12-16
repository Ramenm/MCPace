# MCPace developer tools

This directory is the ownership boundary for engineering-only capabilities. These tools are **not part of the runtime product** and are shipped by the `developer` release profile rather than the default `core` profile.

The developer-tool surface includes:

- the parent-death **test guardian**, process identity probes, and fault fixtures;
- architecture scanners for dependency cycles, outbound boundaries, approval authority, and persistent-state debt;
- test discovery/order runners and CI orchestration;
- evidence, coverage, mutation, fuzzing, release-verification, and package-policy helpers.

Existing `scripts/*.mjs` paths remain compatibility wrappers during migration. New implementation modules should live below `tools/` when they are not needed by an installed MCPace runtime. Wrappers must preserve arguments, stdout/stderr format, exit status, and cleanup semantics.

Standard tools should replace custom infrastructure where they provide the same guarantee:

- `cargo-nextest` for Rust test execution;
- `cargo-llvm-cov` for Rust coverage;
- `cargo-deny` and `cargo-audit` for dependency policy;
- `cargo-mutants` and `cargo-fuzz` for scheduled resilience testing;
- CodeQL for cross-file data-flow analysis.

MCPace-specific checks remain appropriate only for product invariants that generic tools cannot express, such as requiring a `SecurityContext` at privileged sinks or a `ValidatedOutboundTarget` at every connector.
## Node test execution

The default `npm test` and `npm run test:npm` commands delegate ordinary execution to Node's built-in `node:test` runner through `scripts/run-node-tests-standard.mjs`. Test discovery remains MCPace-owned so the executed inventory is exact and shared with the quality audit.

The custom process guardian is retained only for fault and containment evidence:

- `npm run test:npm:stress` runs the existing guardian-backed suite;
- `npm run test:npm:reverse` checks order dependence in reverse order;
- `npm run test:npm:shuffle -- --seed <seed>` checks a reproducible shuffled order.

CI runs the standard suite in the ordinary Node matrix and the guardian-backed reverse/shuffle lanes in a dedicated Linux stress job. This keeps routine execution on a maintained standard tool while preserving MCPace-specific parent-death and descendant-cleanup guarantees where they add unique value.

## Deterministic ZIP encoding

Release policy, source inventory, path validation, mode selection, and independent ZIP verification remain MCPace-owned. The universal ZIP byte encoding step is delegated to Python 3.13.5's standard-library `zipfile` implementation through `scripts/lib/zip-encoder.mjs` and `tools/release/deterministic_zip.py`.

The boundary is deliberately narrow and fail-closed:

- JavaScript snapshots every source file from a stable descriptor and supplies its size, SHA-256, archive path, and Unix mode;
- Python reopens each relative path without following symbolic links, verifies the supplied snapshot, writes a classic non-ZIP64 archive atomically, and returns a bounded JSON receipt;
- JavaScript independently parses the resulting ZIP, recomputes CRC and payload SHA-256 values, and enforces entry and aggregate expansion limits.

CI pins the interpreter through `.python-version` and `actions/setup-python`. The Python encoder is a mechanical backend; release selection and security policy are not delegated to it.
