# MCPace Core Product Simplification Design

## Decision

MCPace remains a local-first MCP process scheduler. The repository may contain developer tools and optional deployment assets, but the default product source archive must not present them as part of the runtime product.

The migration is incremental and compatibility-preserving. Existing commands remain available while their implementation moves behind explicit product boundaries.

## Product boundaries

### Core product

The core product owns:

- execution modes and scheduling;
- affinity and isolation policy;
- local process/session lifecycle;
- MCP client configuration integration;
- application security context and authorization policy;
- CLI and optional local dashboard;
- a small set of release/install entry points.

### Lab dataset

The classification corpus is research data, not runtime code. The default core archive contains a compact golden corpus and a manifest describing the extended corpus. Full sweeps are packaged as a separate `lab` artifact.

### Remote edge

Nginx/mTLS/version-aware proxy material is an optional deployment product. It remains in the repository under `deploy/edge`, but is excluded from the default core source archive and included in an `edge` artifact.

### Developer tooling

The parent-death guardian, architecture scanners, evidence generators, and release verification utilities are developer tools. They live under `tools/` and are included only in the `developer` source profile.

## Release profiles

The source builder accepts four named profiles:

- `core` — runtime product, user documentation, examples, npm wrapper, and minimum verification metadata;
- `developer` — full repository source required to develop and verify MCPace;
- `edge` — proxy/deployment assets and their portable contracts;
- `lab` — extended classification corpus and lab documentation.

The profile is explicit in the generated manifest and output filename. The default is `core`.

A profile is defined by a dedicated manifest. Manifests may extend another profile, but the final resolved set is deterministic, duplicate-free, and validated before reading any source file.

## Compatibility

Existing script paths remain as thin wrappers during migration. The implementation may move to `tools/` or `deploy/`, but external automation using the old entry point must continue to work until a documented removal version.

## Rust architecture

The crate is an application, not a general-purpose SDK. Only these library functions remain public:

- `run`;
- `write_startup_diagnostic`;
- `enable_kill_on_exit_process_tree` and its public error type.

All feature modules become crate-private. This turns accidental public modules into compile-time internal boundaries.

The custom JSON wrapper is retained temporarily for compatibility, but its number representation becomes `serde_json::Number`; invalid numeric text is rejected at construction and can never silently serialize as a JSON string.

Error types touched by this migration use `thiserror`. New stringly `Result<T, String>` interfaces are forbidden.

## Standard tools

The repository provides standard configurations for:

- cargo-nextest for Rust test execution;
- cargo-deny and cargo-audit for dependency policy;
- cargo-llvm-cov for coverage;
- cargo-mutants for scheduled mutation testing;
- cargo-fuzz for parser fuzzing;
- CodeQL for data-flow analysis;
- cargo-dist/dist for release packaging evaluation.

These tools supplement product-specific invariants. They do not replace MCPace-specific checks for authority, affinity, leases, outbound targets, and release content.

## CI tiers

### Pull request

- formatting and syntax;
- clippy/check when Rust is available;
- fast Node and Rust tests;
- dependency/security policy;
- small architecture fitness set;
- one critical integration path.

### Nightly

- stable/reverse/shuffle Node runs;
- full nextest;
- coverage;
- mutation testing;
- fuzzing smoke;
- guardian stress;
- proxy proof;
- extended lab corpus.

### Release

- full native platform matrix;
- signed packages;
- installation/upgrade/uninstall/rollback;
- SBOM and provenance;
- live MCP proof.

## Non-goals for this migration

This migration does not replace the entire MCP transport, dashboard HTTP server, runtime storage, or service manager in one change. Those substitutions require a working Rust toolchain and independent vertical-slice plans. The repository will record exact adapter seams and migration gates, but will not claim uncompiled rewrites are complete.

## Acceptance criteria

1. The default source release excludes extended lab data, proxy edge proofs, completed agent plans, and developer-only scanners.
2. Separate deterministic `developer`, `edge`, and `lab` archives can be built.
3. Existing script entry points continue to work.
4. Public Rust root modules are eliminated.
5. JSON numbers cannot silently change type during serialization.
6. Standard-tool CI configurations exist and are fail-closed when explicitly invoked.
7. All Node tests and static Rust gates pass in stable, reverse, and seeded-shuffle order.
8. All release profiles are independently verified for missing, extra, duplicate, content, and mode mismatches.
