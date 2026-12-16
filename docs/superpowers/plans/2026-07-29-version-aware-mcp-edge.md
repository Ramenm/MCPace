# Version-Aware MCP Edge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and verify a deterministic Nginx edge generator with explicit MCP protocol eras, optional required mTLS/CRL, deployment profiles, streaming-safe proxy behavior, and reproducible release integration.

**Architecture:** A strict profile normalizes all untrusted configuration. A pure renderer converts the profile into Nginx configuration and a non-secret receipt. A CLI writes an atomic deployment bundle, while a real Nginx/OpenSSL proof validates the highest-risk runtime behavior.

**Tech Stack:** Node.js 22 ESM, `node:test`, Nginx 1.26+, OpenSSL 3.5+, POSIX shell for generated verification scripts.

## Global Constraints

- Default protocol era is `stable-2025-11-25`; preview behavior is explicit and opt-in.
- Bearer syntax filtering at Nginx never replaces MCPace token validation.
- mTLS is disabled or required; optional client verification is unsupported.
- Certificate identity is never forwarded or converted into application identity.
- Automatic upstream retry, response buffering, request buffering, caching, gzip, and TLS early data remain disabled.
- Unknown profile keys, accessors, symbols, relative credential paths, unsafe combinations, and unbounded numeric values fail closed.
- No quality, security, architecture, or release baseline may be widened merely to accept the change.

---

### Task 1: Strict edge profile and protocol-era model

**Files:**
- Create: `scripts/lib/reverse-proxy-profile.mjs`
- Create: `tests/node/reverse-proxy-profile.test.mjs`

**Interfaces:**
- Produces: `normalizeReverseProxyProfile(input): Readonly<NormalizedReverseProxyProfile>`
- Produces: `ReverseProxyProfileError` with stable `code` and optional `details`

- [x] Write failing tests for exact stable and preview defaults, deep immutability, descriptors, unknown keys, URL/path constraints, deployment modes, CIDRs, mTLS/CRL combinations, limits, and Unix-socket upstreams.
- [x] Run the focused test and confirm failures are caused by the missing module.
- [x] Implement the minimal strict normalizer.
- [x] Run focused tests and refactor without weakening assertions.
- [x] Commit the profile slice.

### Task 2: Deterministic Nginx renderer and deployment bundle

**Files:**
- Create: `scripts/lib/nginx-mcpace-renderer.mjs`
- Create: `scripts/generate-reverse-proxy-config.mjs`
- Create: `scripts/check-nginx-proxy-contract.mjs`
- Create: `tests/node/nginx-mcpace-renderer.test.mjs`
- Create: `tests/node/reverse-proxy-cli.test.mjs`

**Interfaces:**
- Consumes: normalized profile from Task 1
- Produces: `renderNginxMcpEdge(profile): { config, receipt }`
- Produces: deployment bundle files `nginx.conf`, `receipt.json`, `verify.sh`

- [x] Write failing tests for exact TLS, header, method, protocol-era, deployment-mode, mTLS/CRL, admission, streaming, retry, Unix-socket, and receipt behavior.
- [x] Run the focused tests and verify the renderer/CLI are absent.
- [x] Implement deterministic rendering and atomic bundle writes.
- [x] Add bundle validation, SHA-256 binding, and `nginx -t` support.
- [x] Run focused tests twice and prove byte-for-byte determinism.
- [x] Commit the renderer/bundle slice.

### Task 3: Real Nginx/OpenSSL proof

**Files:**
- Create: `scripts/lib/nginx-proof-backend.mjs`
- Create: `scripts/lib/nginx-proof-client.mjs`
- Create: `scripts/lib/nginx-reverse-proxy-proof.mjs`
- Create: `scripts/nginx-reverse-proxy-proof.mjs`
- Create: `tests/node/nginx-reverse-proxy-proof-contract.test.mjs`

**Interfaces:**
- Consumes: renderer and profile from Tasks 1–2
- Produces: `mcpace.nginxEdgeProof.v1` JSON receipt

- [x] Write failing receipt-contract tests for stable, preview, header spoofing, streaming, mTLS, wrong EKU, untrusted CA, revocation, health, Unix socket, and cleanup.
- [x] Run the contract test and confirm the proof module is absent.
- [x] Implement mock backend, certificate/CRL generation, Nginx lifecycle, HTTPS client, and bounded cleanup.
- [x] Run the real proof once, then repeat it at least five times.
- [x] Commit the executable proof slice.

### Task 4: CI, documentation, and source-release integration

**Files:**
- Modify: `package.json`
- Modify: `scripts/check-ci.mjs`
- Modify: `release-manifest.json`
- Create: `docs/reverse-proxy.md`
- Create: `tests/node/reverse-proxy-release-contract.test.mjs`
- Modify: `docs/superpowers/plans/2026-07-29-version-aware-mcp-edge.md`

**Interfaces:**
- Produces executable CLIs: `generate-reverse-proxy-config.mjs`, `check-nginx-proxy-contract.mjs`, and `nginx-reverse-proxy-proof.mjs`.
- Keeps `package.json` byte-identical to the source-bound live MCP proof until that proof can be rerun on a matching native binary.

- [x] Write failing release/CI/docs contract tests.
- [x] Add commands, CI step, documentation, manifest entries, and operational cautions.
- [x] Run test-quality and architecture/security gates; fix new debt rather than widening baselines.
- [x] Commit integration and completion receipt.

### Task 5: Final verification and artifacts

**Files:**
- Create under `/mnt/data`: evidence logs, source release, project ZIP, patch, bundle, checksums, and final report.

- [x] Run focused proxy tests and portable contract.
- [x] Run real Nginx proof repeatedly with verified cleanup.
- [x] Run the full Node suite in stable, reverse, and seeded-shuffle order.
- [x] Run syntax, quality, security, architecture, archive, assurance, packaging, and readiness gates.
- [x] Run all available Rust/native checks; record exact blockers for unavailable tools without weakening gates.
- [x] Build the source release twice with the same timestamp and compare bytes.
- [x] Build and independently verify a deterministic full-project ZIP.
- [x] Create and verify a Git bundle and patch.
- [x] Create one evidence archive and checksum manifest.

#### Completion receipt for the implementation tree

The implementation tree at `2fcaa15134c5947b490f23cc35fbfd37c854f0f0` was verified with:

- 42/42 focused proxy and portable-contract tests;
- 20 real Nginx/OpenSSL runs covering 620/620 required scenarios with verified cleanup;
- 115/115 stable, 115/115 reverse, and 115/115 seeded-shuffle Node test files;
- all available syntax, policy, architecture, archive, assurance, packaging, and supply-chain gates;
- fail-closed readiness checks for unavailable Rust/native and platform-package evidence;
- two byte-identical source releases built with the same timestamp and independently checked file-by-file;
- a deterministic 647-file Git-tree ZIP with independently verified contents and modes;
- an actually cloned Git bundle and an actually applied binary patch whose trees match the implementation tree;
- a deterministic evidence archive plus a SHA-256 manifest.

The environment did not provide `rustc`, `cargo`, `rustfmt`, `clippy-driver`, `rustup`, or `publint`. Offline and configured-registry installation attempts failed without modifying repository or lockfile bytes. The enforcing gates remain blocked rather than being weakened.
