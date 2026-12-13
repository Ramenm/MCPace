# Hidden boundary hardening design

Date: 2026-07-28

## Goal

Remove the next class of false-green states from the Node test runner and release pipeline. A discovered test must be runnable, a required release path must be satisfied only by the required path or one of its descendants, manifest/output paths must be resolved without symlink escapes, and ZIP verification must validate the bytes that will be shipped rather than trusting metadata alone.

## Current evidence

The previous hardening phase produced a clean Git revision with 80 Node test files passing in stable, reverse, and deterministic shuffled order. The follow-up review found five boundary defects that are not detected by that suite:

1. The test runner discovers only direct children of its two test roots, while the quality audit walks recursively. A nested `*.test.mjs` can therefore be audited but never executed.
2. Release required-path checks use a symmetric overlap predicate. A selected file named `README.md` can incorrectly satisfy a hypothetical required descendant `README.md/child`.
3. Manifest and output containment checks are lexical. `readFileSync` and later writes can follow a symlinked manifest or output ancestor outside the inspected boundary.
4. ZIP verification checks central-directory structure and local names but not central/local method, flags, CRC, sizes, compressed-data bounds, decompression result, or payload CRC. Corrupted bytes can retain apparently valid metadata.
5. Test-quality allowlist entries may reserve unused capacity because `maxCount` may exceed current findings. The baseline can therefore hide future debt without changing.

The Rust toolchain is still unavailable and the environment cannot resolve the Rust distribution host. This phase changes only executable Node/release behavior and documentation. Rust security behavior remains an explicit unclosed boundary.

## Chosen architecture

### 1. One recursive test discovery boundary

Create `scripts/lib/test-discovery.mjs`. It recursively walks configured roots using `lstat`, sorts every directory and final path list deterministically, and accepts only regular `*.test.mjs` files. Symlinks and special entries fail closed instead of being followed or silently ignored. Missing roots are errors because a missing configured test root must not produce a smaller green suite.

Both `scripts/run-node-tests.mjs` and `scripts/test-quality-audit.mjs` consume this module. Discovery returns repository-relative POSIX paths and rejects any path that escapes the repository root. This makes “audited tests” and “executed tests” the same inventory by construction.

### 2. Directional release-path semantics

Use two distinct operations instead of one symmetric `pathsOverlap` helper:

- `pathContains(root, candidate)`: `candidate === root` or `candidate` is below `root`;
- `pathsOverlap(left, right)`: only for decisions where either direction is intentionally unsafe, such as source/output overlap.

A required path is satisfied only when a selected file is exactly that path or below it. A query asking whether a selection includes a path follows the same directional rule. A selected ancestor directory is not represented as a file and therefore cannot manufacture a required descendant.

### 3. Physical path identity, not lexical identity

Add a small path-boundary module that resolves existing components with `lstat`/`realpath` and handles a not-yet-created tail without following symlinks. It returns both lexical and effective paths.

Manifest reads require the manifest itself and every existing ancestor below the repository root to be non-symlink regular/directory entries. Output checks reject:

- an existing symlink at any output component;
- an effective output path equal to, above, or inside a selected source path except a real manifest-declared output directory;
- an output whose nearest existing ancestor resolves into a selected source path through an alias;
- a path whose lexical root is outside the repository while its effective ancestor points inside the selected source tree.

External ordinary output directories remain allowed when their existing ancestors contain no symlink component introduced by the requested path.

### 4. ZIP verification owns payload integrity

The ZIP reader treats central and local headers as two claims that must agree. For every entry it verifies:

- UTF-8 flag policy, no encryption, no data descriptor, supported compression method only;
- local and central flags, method, CRC, compressed size, and uncompressed size agree;
- local-header end and compressed-data extent are before the central directory;
- entry byte ranges do not overlap;
- stored or deflated payload decompresses to the claimed size;
- the recomputed CRC equals the claimed CRC;
- explicit directory entries are accepted only with a safe trailing-slash name, stored zero-sized payload, and non-conflicting platform attributes;
- Unix symbolic-link/special-file entries and file/directory name or attribute ambiguity are rejected;
- directory metadata is excluded from the returned file inventory after it has passed structural validation.

The writer already emits classic single-disk deflate entries without extras. The verifier rejects unsupported variants instead of partially interpreting them. Verification has configurable per-entry and aggregate uncompressed limits to avoid turning archive inspection into an allocation bomb.

### 5. Allowlist is a ratchet, not capacity

Every test-quality allowlist row must have `actual === maxCount`. `actual > maxCount` is a regression; `actual < maxCount` is stale debt and also fails the check with a distinct `allowlistDebt` result. Reducing findings therefore requires reducing the baseline in the same reviewed change. Zero-use entries must be deleted.

### 6. Evidence and rollout

Each defect begins with a failing behavioral test. Changes are split by boundary and committed separately. The full 80-file suite, reverse order, deterministic shuffle, syntax check, quality audit, release dry run, real release build, source archive verification, and non-native architecture gates run after the final task.

No `package.json` script is added in this phase because that file participates in existing live-proof provenance. New capabilities remain accessible through the existing runner CLI and are documented in the implementation plan.

## Error handling

- Discovery errors name the configured root and offending filesystem entry.
- Release path errors report both requested lexical path and effective existing ancestor when they differ.
- ZIP errors name the entry and violated header/payload invariant.
- Quality-audit output distinguishes metric growth from stale allowlist capacity.
- All outputs remain fail-closed; no rejected archive or release is published.

## Alternatives rejected

### Patch each caller locally

Rejected because the audit and runner would continue to own different traversal rules, and lexical path checks would continue to be reimplemented at every caller.

### Trust ZIP central metadata because MCPace created the archive

Rejected because verification is also used as release evidence. A verifier that repeats the writer's metadata without checking payload bytes cannot detect storage corruption, tampering, or a future writer regression.

### Permit allowlist headroom for convenience

Rejected because unused headroom is hidden policy debt. The ratchet must represent current justified exceptions exactly.

## Acceptance criteria

1. A nested test fixture appears in both discovery and audit inventories and executes through the normal runner.
2. Symlink or special entries under a test root fail discovery.
3. A selected file cannot satisfy a required descendant.
4. Symlinked manifest/output components are rejected before read or write.
5. Local/central ZIP mismatches, compressed-byte corruption, CRC corruption, overlapping ranges, encryption, data descriptors, unsupported methods, symbolic/special entries, and unsafe directory metadata are rejected; safe standard directory entries remain interoperable.
6. Stale quality allowlist capacity fails `--check`.
7. Stable, reverse, and seed `20260728` shuffled Node runs pass the same inventory.
8. A real release built from the final clean commit verifies exact inventory, modes, payloads, source revision, and checksum.
