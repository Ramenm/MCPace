# Application Boundary Ratchet Design

## Decision

MCPace remains a modular monolith. We will not split processes or move Rust modules merely to improve a diagram. We will first make the two architectural problems measurable and fail-closed:

1. interface code invoking the CLI dispatcher through `app::run_internal`;
2. strongly connected dependency components among top-level Rust library modules.

The audit is a migration ratchet, not a claim that the current dependency graph is clean. Existing occurrences receive exact, reasoned baseline entries. New occurrences and stale entries both fail CI. Stale entries fail so deleted debt cannot become hidden allowance for unrelated future debt.

## Scope

The scanner covers production Rust library source under `src/`, excluding `src/bin/`, standalone test files, test directories, and `#[cfg(test)]` items. It strips comments and string/character literals before analysis.

A top-level owner is the first module segment after `src/`: `src/dashboard.rs` and `src/dashboard/*` both belong to `dashboard`. `src/lib.rs` and `src/main.rs` are roots, not graph vertices. An edge `A -> B` exists when production code owned by `A` references `crate::B`, including grouped `use crate::{...}` imports. Self-edges are discarded.

A CLI bridge finding is an executable call to `app::run_internal`, whether written directly, through `crate::app::run_internal`, or through a direct import alias.

## Output

The audit emits deterministic JSON containing:

- sorted module vertices and edges;
- strongly connected components with more than one member;
- exact CLI bridge findings with file, function, line, normalized anchor, and stable ID;
- exact baseline comparison: unexpected, stale, malformed entries;
- separate remaining debt counts for CLI bridges and dependency cycles.

## Invariants

- Renaming a local import alias must not evade CLI bridge detection.
- Grouped imports must contribute all top-level module dependencies.
- Comments, strings, tests, and `#[cfg(test)]` items must not create findings.
- File ordering and object-key ordering must not affect output.
- Baselines contain no count-only allowance and no wildcard path.
- A removed bridge or cycle makes its baseline entry stale until explicitly deleted.
- The gate does not claim that a cycle is exploitable or that removing it alone improves behavior; it proves dependency direction does not silently degrade.

## Integration

The gate runs before the broad Node test suite, appears in endgame and assurance as open architectural debt, and feeds the existing architecture inventory/guard. The source release includes scanner, baseline, tests, and documentation.
