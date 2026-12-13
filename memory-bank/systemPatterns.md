# System Patterns

- Reuse existing Rust modules and Node release/test scripts before adding dependencies.
- Security boundaries must derive identity and authorization from trusted transport context, never caller-supplied metadata.
- Use test-first, fail-closed changes and retain backward compatibility only when it does not weaken the boundary.
- Source archives are filesystem snapshots: they must not depend on `.git` and must exclude generated state, caches, agent transcripts, and build outputs.
- Evidence is valid only when bound to the current generator/source hashes.
