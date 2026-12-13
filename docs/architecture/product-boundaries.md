# MCPace product boundaries

MCPace is a **local-first MCP process scheduler**. Its core value is deciding whether an upstream server may be shared, must be serialized, needs session/project isolation, belongs in a bounded pool, or must remain disabled. The repository also contains optional deployment assets, research data, and engineering tools; those surfaces have different users and release lifecycles and are not runtime dependencies of the scheduler.

## Dependency direction

The intended direction is:

```text
interfaces → application → domain
                       ↓
                      ports
                       ↑
                    adapters
```

Interfaces include the CLI, local dashboard, and MCP transports. The application layer owns typed commands and queries. The domain owns scheduling, affinity, isolation, leases, and policy. Filesystem, process, network, storage, and operating-system integrations implement ports and must not become ambient authority inside the domain.

## Core product

The Core product contains:

- execution modes, scheduler decisions, affinity, queues, and worker/session lifecycle;
- local MCP client configuration integration;
- application security types and authorization decisions;
- the CLI and optional loopback dashboard;
- the npm launcher and the minimum source/build/release entry points.

It deliberately excludes the extended research corpus, remote-edge proofs, completed agent plans, generated assurance reports, architecture scanners, and the process-fault test harness. The default `core` release profile builds this artifact.

## Developer tooling

Developer tooling contains the test guardian, architecture scanners, evidence generators, generated reports, CI workflows, and full test suite. It is **not part of the runtime product**. These tools may inspect or exercise the core, but production code must not import them. The `developer` release profile contains the full repository source required for development and verification.

Compatibility wrappers preserve existing script paths while implementations are gradually moved under `tools/`. A wrapper may delegate, but it may not duplicate policy or quietly change an exit-code/JSON contract.

## Remote edge

The Remote edge is an optional deployment product for TLS, mTLS, version-aware proxy policy, and live Nginx proof. It does not own scheduler policy or application identity. A certificate or forwarded header cannot create an MCPace principal. The `edge` release profile contains this surface.

A local installation does not need the edge artifact. Operators who need ordinary HTTPS may use a maintained reverse proxy such as Caddy. Identity-aware enterprise deployments may use Pomerium or another policy proxy, while MCPace remains the owner of its application authorization decisions.

## Lab dataset

The Lab dataset is the extended classification corpus, held-out sweeps, review records, and research documentation. It is not required to run MCPace. The core source keeps only runtime code and stable schemas; the `lab` profile packages the larger evidence corpus.

The long-term layout keeps a small golden corpus in the main development path and treats the extended corpus as versioned data with a checksum and schema.

## Release profiles

| Profile | Intended consumer | Includes |
| --- | --- | --- |
| `core` | Users and packagers | Scheduler/runtime source, CLI/dashboard, user docs, npm wrapper, minimum build/release entry points |
| `developer` | Contributors and CI | Core plus all tests, scanners, reports, workflows, edge and lab source |
| `edge` | Remote deployment operators | Core plus proxy generator, portable contracts, Nginx/OpenSSL proof, and edge operations docs |
| `lab` | Classification research | Core plus extended corpus, lab docs, and corpus verification tests |

Build a profile explicitly:

```bash
node scripts/build-release-artifacts.mjs \
  --profile core \
  --out-dir dist \
  --timestamp 290726-140000
```

The selected profile is recorded in the artifact manifest and archive name. `release-manifest.json` remains the full legacy/developer manifest for compatibility; the default product archive resolves `release-manifest.core.json` through `release-profiles/core.json`.

## Boundary rules

1. Core runtime code never imports `tests/`, `tools/`, `deploy/`, `datasets/`, `reports/`, or `docs/superpowers/`.
2. Developer tools may depend on the core, but the dependency is one-way.
3. Remote-edge authentication is network admission, not application authority.
4. Lab data may influence reviewed classification rules only through explicit, versioned inputs; generated reports are never runtime configuration.
5. Existing commands remain available through compatibility wrappers until a documented removal release.
6. Each profile must be deterministic, independently verifiable, and free of files owned by a different profile unless inherited intentionally.
