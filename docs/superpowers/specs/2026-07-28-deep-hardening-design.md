# Deep hardening and release architecture design

Date: 2026-07-28

## Goal

Turn the verified hardened snapshot into a reproducible Git revision and remove the next layer of hidden failure modes in test orchestration, source selection, ZIP verification, and release policy. The design favors one authoritative policy owner per concern, data-derived invariants, and behavior tests that fail on semantic regressions rather than source-layout changes.

## Current evidence

The imported hardened snapshot is now recorded on `feature/deep-hardening` as commit `fb31951`. The complete Node suite passes from that revision, and the non-native policy, inventory, archive, assurance, and modernization gates pass. The environment does not contain `rustc`, `cargo`, `rustfmt`, or `clippy`, and outbound DNS is unavailable, so Rust production changes cannot be compiled or tested here.

The audit identified several independently actionable defects:

1. `scripts/run-node-tests.mjs --chunk-size 0` can loop forever because zero is accepted and used as the loop increment.
2. Empty or reversed worker ranges can return success without running a test, and missing option values silently fall back.
3. Release-manifest parsing and release-source selection were inlined into a large builder, reintroducing hard-coded required paths and duplicated policy.
4. ZIP executable mode is inferred from the first two bytes `#!`, which misclassifies Rust crate attributes and broadens permissions instead of preserving declared source mode.
5. ZIP verification does not reject duplicate entry names and does not fully validate central-directory boundaries.
6. Portable release-path analysis omits Windows-invalid characters.
7. Source-archive policy normalizes path separators but does not fail closed on `.` and `..` segments.
8. Local runtime/tool directories such as `.mainhub` and `.playwright-mcp` are not all represented in one archive policy, and `.gitignore` drift can let generated state reappear.
9. The builder can write output into the source tree without a policy-level overlap decision.
10. Four Rust security boundaries remain open: fail-closed mutation authentication, principal-bound leases, post-resolution SSRF validation, and server-issued one-time approval receipts.

## Chosen architecture

### 1. Release manifest owns release intent

Restore `scripts/lib/release-manifest.mjs` as the only parser and normalizer for `release-manifest.json`. The manifest declares:

- schema version;
- source-selection mode;
- required include roots;
- optional include roots;
- required paths;
- runtime directories;
- executable paths;
- permitted output directories.

All paths are repository-relative, normalized once, free of NUL, empty, `.` and `..` segments, and canonicalized so redundant descendants do not create duplicate traversal. Required and executable paths must be covered by the selected roots. Optional roots must not overlap required roots. Unknown schema or selection values fail closed.

The release builder consumes the parsed model and contains no duplicated required-file or executable-path arrays.

### 2. Release source selection owns inventory provenance

Restore `scripts/lib/release-source.mjs` as the boundary between manifest intent and physical files. It combines:

- Git-index or no-Git source-archive inventory provenance;
- manifest root selection;
- runtime-directory exclusion;
- source-archive policy;
- required-path presence;
- output-directory separation.

The result is an immutable, sorted selection object. The builder stages exactly this selection rather than recursively rediscovering policy while copying.

Output is rejected when it is the repository root, an ancestor of the repository, or inside a selected include root. Output under a manifest-declared ignored output directory is allowed.

### 3. ZIP layer preserves metadata and verifies structure

`scripts/lib/zip-writer.mjs` preserves the actual source mode; it never turns data executable by inspecting content. Executability is a release-manifest property checked before and after ZIP creation.

ZIP parsing validates:

- exactly one usable end-of-central-directory record whose comment length reaches EOF;
- single-disk classic ZIP fields;
- central-directory offset and size bounds;
- each central entry boundary and local-header offset;
- safe normalized entry names;
- no duplicate names;
- no ZIP64 sentinel values unless ZIP64 is explicitly implemented.

Portable path analysis also rejects Windows-invalid characters and reserved names. Verification compares multisets by enforcing uniqueness before set comparison.

### 4. Test runner separates planning from execution

Create `scripts/lib/test-run-plan.mjs` as a pure planner. It owns strict option parsing and produces an explicit list of rounds and chunks. Invariants:

- chunk size and repeat count are positive integers;
- ranges are complete pairs, ordered, non-empty, and within the discovered file count;
- no plan can succeed with zero selected tests unless an explicit list-only mode requested it;
- a deterministic seed produces a reproducible shuffle;
- reverse, shuffle, repeat, and chunking are composed in one defined order;
- every selected test appears exactly once per round.

`scripts/run-node-tests.mjs` becomes a thin execution adapter. Worker invocation receives an explicit generated plan slice rather than accepting arbitrary empty ranges as success.

### 5. Source archive paths fail closed

`sourceArchivePolicyIssue` distinguishes path syntax errors from generated/runtime policy violations. Any absolute path, control character, empty segment, `.` segment, or `..` segment is rejected before prefix matching. Runtime/tool roots live in one exported policy collection and are mirrored by `.gitignore` where local generation is expected.

### 6. Quality gates use ratchets, not arbitrary counts

A lightweight test-quality audit records implementation-coupled source-text assertions, skipped/todo tests, fixed sleeps, and runner-policy violations. The initial baseline is descriptive. CI blocks increases unless an allowlisted architecture-contract test carries a reason. This does not ban source contracts; it prevents silent growth and directs new behavior checks toward runtime interfaces.

### 7. Rust security work remains explicit and unclaimed

No Rust production behavior is changed in this phase because the locked toolchain is unavailable. Instead, the four existing handoffs are consolidated into an architecture contract describing the intended types and state machines:

- `AuthenticatedPrincipal` and route classification for mutation authorization;
- `OwnedLease` with principal and epoch checks;
- `ValidatedOutboundTarget` created only after DNS/IP policy evaluation;
- `ConsumedApprovalReceipt` for one-time risk authorization.

Each later Rust task must begin with a failing executable test, then run serial and parallel Rust suites, formatting, Clippy, and a release build. Static source assertions are not accepted as closure evidence.

## Data flow

```text
release-manifest.json
        |
        v
release-manifest parser ----> normalized policy model
        |                              |
        |                              v
        +--------------------> release-source selector
                                       |
Git/source-archive inventory ----------+
                                       |
                                       v
                         immutable selected file set
                                       |
                                       v
                             staging/copy boundary
                                       |
                                       v
                            ZIP writer + verifier
                                       |
                                       v
                         artifact manifest + checksum
```

The test runner follows an analogous separation:

```text
CLI arguments + discovered tests
              |
              v
       pure test-run planner
              |
              v
 rounds -> chunks -> exact test files
              |
              v
        process execution adapter
```

## Error handling

- Parsing and planning errors are typed by stable machine-readable `code` fields where scripts expose JSON output; human messages include the invalid field and value.
- Policy failures report every deterministic violation in sorted order when safe, but resource and path-containment violations stop before copying.
- Release output is written atomically only after source proof and ZIP verification pass.
- No failed build leaves a partial final archive, manifest, lock, or generated file inside the source tree.
- Test-runner child termination by signal is reported distinctly from numeric exit status.

## Testing strategy

Every production change follows red-green-refactor.

1. Unit tests cover path normalization, manifest validation, run-plan generation, deterministic shuffle, ZIP metadata validation, and output overlap.
2. Integration tests build temporary Git and no-Git source trees, create real ZIP files, and compare exact inventory and modes.
3. Regression tests reproduce the concrete hidden defects: zero chunk size, empty range success, Rust `#![...]` executable misclassification, duplicate ZIP entry acceptance, dot-segment archive bypass, and output-inside-source pollution.
4. Property-style generated cases cover path separators, case, root wrapping, equivalent include-root orderings, seeds, chunk sizes, and repeated runs.
5. The full suite and all non-native quality gates run after each coherent task.

## Alternatives rejected

### Add more source regex tests

Rejected for behavior. They remain useful only for architecture and workflow contracts. A string proving a validator is mentioned does not prove the validator controls the final operation.

### Rewrite the release builder wholesale

Rejected. The existing stable-copy, atomic-write, resource-limit, and no-symlink logic is valuable. The design extracts policy boundaries while preserving working mechanisms.

### Infer executable files from shebang content

Rejected. Content is not authority. Source mode and explicit manifest policy are auditable and do not confuse Rust inner attributes with shell shebangs.

### Modify Rust security code without a compiler

Rejected. Static confidence is insufficient for authentication, authorization, networking, and concurrency state machines.

## Success criteria

- The working tree is one reproducible Git branch with the hardened baseline and subsequent commits.
- Zero or malformed chunk/range/repeat options fail immediately; deterministic shuffle is reproducible; no successful run selects zero tests accidentally.
- Release policy has one parser and one source-selection boundary; the builder has no hard-coded required file list.
- The ZIP layer preserves declared modes, rejects duplicate/unsafe entries, and validates central-directory bounds.
- Source archive policy rejects dot segments and all known local runtime/tool roots.
- Output cannot overlap the source selection.
- Focused regression tests demonstrate red then green for every fixed defect.
- `npm test`, syntax/static checks, archive checks, release dry-run, and an external real release build pass.
- Rust gates remain explicitly blocked rather than reported green.
