# Standard Rust quality toolchain

MCPace keeps product-specific invariants for scheduling, authority, affinity, leases, outbound targets, and release contents. Standard Rust tools own generic testing, dependency, coverage, mutation, fuzzing, and data-flow checks.

## Pull requests

The `rust-quality` workflow uses Rust `1.95.0` and runs, without retries:

- `cargo fmt --check`;
- `cargo clippy --all-targets --locked -- -D warnings`;
- `cargo deny check`;
- `cargo audit --deny warnings`;
- `cargo nextest run --locked --profile ci`.

Retries are disabled in both nextest profiles. A failing test must remain visible rather than being converted into a flaky success.

## Nightly

The scheduled workflow owns checks that are too expensive for every pull request:

- the full cargo-nextest suite;
- LCOV generation through cargo-llvm-cov;
- workspace mutation testing through cargo-mutants;
- a bounded cargo-fuzz smoke campaign for JSON parsing and round trips.

Coverage, mutation, and fuzz output are evidence. They do not replace exact behavior tests or MCPace-specific architecture rules.

## Release

Release workflows still require the pinned native platform matrix, signed packages, install and rollback smoke tests, SBOM/provenance, and the live MCP proof. Standard tool success alone does not authorize publication.

## Local commands

```bash
npm run check:rust:standard
npm run test:rust:nextest
npm run deny:rust
npm run audit:rust
npm run coverage:rust
npm run mutants:rust
npm run fuzz:rust
```

The commands fail when the corresponding binary or Rust toolchain is unavailable. This document does not claim that these Rust commands were executed locally in an environment where `cargo`, `rustc`, `rustfmt`, or `clippy` is absent.

## Pinned tool versions

| Tool | Version | CI tier |
|---|---:|---|
| cargo-nextest | 0.9.137 | pull request and nightly |
| cargo-audit | 0.22.1 | pull request |
| cargo-deny | 0.19.7 | pull request |
| cargo-llvm-cov | 0.8.6 | nightly |
| cargo-mutants | 27.0.0 | nightly |
| cargo-fuzz | 0.13.1 | nightly with a dated nightly Rust toolchain |
| CodeQL | full-SHA-pinned GitHub action | scheduled and pull request security analysis |

Versions are explicit so a new upstream release cannot silently change the quality gate. Updates are reviewed as ordinary dependency changes.

## Standard workflow and secret tools

The repository uses `aqua.yaml` as the single version source for three generic security tools:

| Tool | Version | Ownership |
|---|---:|---|
| actionlint | 1.7.12 | GitHub Actions syntax and expression semantics |
| zizmor | 1.28.0 | GitHub Actions security audits, action pinning, and template injection |
| gitleaks | 8.30.1 | Secret detection in the projected release tree |

The security workflow installs them with the full-SHA-pinned `aqua-installer` action and runs:

```bash
npm run check:standard-tools:enforce
```

Local developers may run:

```bash
npm run check:standard-tools
```

When the binaries are absent, the local command reports them as skipped. The enforcing command fails. The custom workflow policy checker now owns only MCPace-specific release, publishing, permission, and locked-install invariants; it does not duplicate actionlint or zizmor.
