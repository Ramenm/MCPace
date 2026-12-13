# Test hardening and source-archive release design

Date: 2026-07-27

## Goal

Increase confidence in MCPace changes without inflating the suite with brittle source-text assertions or duplicated magic values. The first implementation slice targets executable Node/release logic because the supplied handoff has no Git metadata and the current environment has no Rust toolchain.

## Observed problems

1. The supplied handoff contains generated logs, runtime state, browser logs, and agent transcripts. Existing hygiene gates correctly reject these files before product logic is exercised.
2. `scripts/build-release-artifacts.mjs` requires a readable Git index even though the release-readiness notes explicitly require verification from a source ZIP without `.git`.
3. Many Node contracts assert literal source fragments or fixed counts. These tests are useful as migration guards, but adding more of the same would hard-code implementation details rather than behavior.
4. The no-Git fallback in `scripts/lib/repo-files.mjs` walks every regular file and cannot distinguish ignored local secrets from legitimate source files.

## Chosen design

### Source inventory modes

Introduce an explicit source inventory result with one of three modes:

- `git-index`: tracked and non-ignored working-tree files from the real repository.
- `source-archive`: non-ignored files obtained with an ephemeral Git directory whose work tree points at the unpacked source archive. This evaluates the archive's real `.gitignore` rules without modifying the source tree.
- `filesystem-fallback`: deterministic directory walk used only by non-release inspection helpers when Git is unavailable.

Release packaging may use `git-index` or `source-archive`. It must fail closed for `filesystem-fallback` because ignored-file policy cannot be proven there.

### Release source policy

In `git-index` mode, non-dry-run packaging keeps the current tracked-file requirement. In `source-archive` mode, every copied file must:

- be selected by `release-manifest.json`;
- be non-ignored according to the archive's `.gitignore` semantics;
- be a stable regular file, never a symlink or special file;
- satisfy source-archive and portable-path policy;
- stay within per-file and total size limits.

The artifact manifest records the source inventory mode so a source-archive proof cannot be mistaken for a Git-index proof.

### Test style

New tests exercise public behavior and invariants:

- table-driven ignored/non-ignored path cases;
- real Git checkout versus no-Git source archive equivalence;
- `.gitignore` negation and nested ignore files;
- tracked, untracked, ignored, symlink, missing, and special-path cases;
- deterministic ordering and normalized paths;
- release ZIP single-root, exact-entry, executable-bit, checksum, and manifest-binding invariants;
- generated combinations for path separators, case, prefixes, and extensions.

Expected values are derived from fixture contents, manifests, or exported policy collections. Literal numbers are retained only when they are the business rule itself, not when they duplicate the current repository shape.

### Scope

This slice changes Node release/test infrastructure and corresponding tests. It does not modify Rust product behavior because Rust cannot be compiled or tested in the supplied environment. It also removes generated artifacts from the deliverable so existing hygiene tests can reach the real suite.

## Alternatives considered

1. Add more regex assertions over Rust and frontend source. Rejected: fast but brittle, implementation-coupled, and contrary to the request.
2. Add broad Rust property tests immediately. Deferred: high domain value, but unverified changes would be irresponsible without `cargo`, `rustc`, and the locked dependencies.
3. Parse `.gitignore` with a custom glob implementation. Rejected: Git ignore semantics are subtle; an ephemeral Git directory reuses the canonical implementation and avoids a second, incomplete parser.

## Success criteria

- `npm test` passes from the unpacked no-Git handoff after generated artifacts are removed.
- Release artifact and dry-run tests pass without creating `.git` inside the project.
- Ignored files inside included manifest directories are rejected in both Git and source-archive modes.
- Existing Git-checkout fail-closed behavior for untracked release files remains covered.
- New tests are deterministic and do not depend on network, wall-clock timing, machine-local paths, or test ordering.
