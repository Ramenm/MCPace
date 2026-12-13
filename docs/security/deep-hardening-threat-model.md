# MCPace Deep Hardening Threat Model

## Scope and evidence status

This threat model describes the repository-wide runtime and release surfaces inspected at analysis revision `8446a373d0b3711a51dc037bf3c74e7d7c38ecbf`. It covers the dashboard HTTP server, MCP request forwarding, upstream stdio and HTTP transports, lease persistence, approval policy, child-process execution, configuration and release construction.

Claims use three explicit evidence labels:

- **Observed** — directly present in the inspected source or verified Node/release behavior.
- **Inferred** — a security consequence derived from observed data flow or authority.
- **Proposed** — a target design or invariant that is not yet implemented.

The locked Rust toolchain could not be installed because this environment had no working DNS. Rust production changes, Rust tests, formatting, Clippy and native builds are therefore **deferred verification**, not silently green. Node/release changes are separately testable and do not close the Rust findings.

## System and assets

MCPace is a local MCP orchestration and administration runtime. It discovers/configures MCP servers, launches stdio children, forwards MCP JSON-RPC over stdio or HTTP(S), exposes a dashboard and MCP HTTP surface, coordinates upstream leases, retains local runtime state and builds distributable source artifacts.

| Asset | Why it matters | Primary owners |
| --- | --- | --- |
| User configuration and MCP server registry | Controls executable paths, arguments, environment, URLs and policy | config, source import/write, dashboard actions |
| Secrets and credentials | May be present in configured environment variables, HTTP headers, files or OS stores | upstream config, process launch, HTTP client |
| User filesystem authority | Child processes and administrative actions execute with the current user’s rights | stdio runtime, dashboard CLI actions |
| Network authority | HTTP(S) upstreams can reach destinations available to the host | HTTP runtime and resolver/client stack |
| Process lifecycle | MCPace starts, monitors and terminates long-lived child processes | stdio runtime, hub/service launchers |
| Lease/session state | Determines who may use or take over shared upstream capacity | hub lease store, upstream heartbeat and queue |
| Human approval authority | Separates a model’s request from an operator-authorized dangerous action | tool-risk policy and future receipt store |
| Audit and diagnostics | Needed to attribute privileged operations without leaking secrets | runtime logs, operation traces, reports |
| Release identity and artifacts | Must correspond to one committed source snapshot with safe paths and modes | release manifest/source selector/ZIP builder |

## Attacker-controlled entry points

### HTTP and browser boundary

**Observed:** `src/dashboard.rs` parses request lines, request targets, headers and bodies before dispatch. The dashboard exposes read-only GET routes and multiple POST `/api/actions/*` routes that execute CLI operations (`src/dashboard.rs:1430-1515`, `src/dashboard.rs:1596-1804`).

Attacker-controlled values include:

- method, target path and query;
- `Host`, `Origin`, `Authorization`, MCP metadata and custom identity headers;
- declared content length and request body;
- action fields such as server names, paths, commands and booleans;
- MCP JSON-RPC payloads on the configured MCP route.

### MCP client boundary

**Observed:** forwarded context accepts `clientId`, `sessionId`, `projectRoot`, `transport`, metadata and allow fields from tool arguments (`src/mcp_server.rs:1101-1153`). Dashboard HTTP context also accepts identity-like values from arguments, metadata and request headers (`src/dashboard/tool_runtime.rs`).

**Inferred:** these values are useful routing hints but cannot establish an authenticated principal because the caller chooses them.

### Configuration and filesystem boundary

Untrusted or stale data can enter through:

- `mcpace.config.json` and imported third-party MCP settings;
- local paths, executable names, working directories and server arguments;
- source archives, Git/index state and release-manifest paths;
- runtime JSON state, lock files and partially written or externally modified files;
- package metadata and externally installed MCP server packages.

### Upstream process and protocol boundary

External MCP servers control:

- stdout/stderr bytes and timing;
- JSON-RPC envelopes, tool descriptions and tool results;
- HTTP status, headers, session identifiers, content type and response body;
- SSE framing and pagination cursors;
- process exit behavior, child-process spawning and resource use.

### Network and DNS boundary

Configured URLs, hostnames, DNS answers, TLS peers and response metadata are untrusted. A hostname’s final socket addresses can differ from its textual form and can change between resolutions.

## Trust boundaries

| Boundary | Less trusted side | More privileged side | Required control owner |
| --- | --- | --- | --- |
| Browser/reverse proxy → dashboard listener | HTTP peer and headers | administrative command dispatch | route catalog + authentication boundary |
| MCP client → MCP tool handlers | model/tool arguments | server, lease and filesystem operations | authenticated session principal |
| MCPace → upstream HTTP(S) | configured URL, DNS, remote peer | host network authority and credentials | outbound target validator + connector |
| MCPace → stdio child | third-party executable/package | current user filesystem, network and process authority | execution profile/broker |
| Caller → lease store | caller-supplied ids and routing hints | shared process/session ownership | principal-aware lease state machine |
| Caller → risk policy | caller-provided allow booleans/classes | destructive or sensitive tool invocation | server-issued approval receipt authority |
| Filesystem/Git → release builder | mutable paths and metadata | published source artifact | manifest/source/ZIP boundaries |
| CI/build host → signing/publishing | build output and secrets | public release identity | isolated signing and provenance pipeline |

## Ambient authority and privileged sinks

### Child processes

**Observed:** `spawn_stdio_server` calls `env_clear()` and rebuilds a bounded environment before `Command::spawn` (`src/upstream/stdio_runtime.rs:363-411`). This reduces accidental environment leakage.

**Inferred:** the child still runs as the current OS user and retains ambient access to files, network, IPC and further process creation unless the operating system or a future broker restricts it. Environment minimization is not a sandbox.

### Privileged sinks

The highest-impact sinks are:

- `Command::spawn`, service management and process termination;
- dashboard actions that run `hub`, `server`, `client`, `repair` or install commands;
- lease acquire, renew, release and takeover mutations;
- TCP/TLS connection establishment and credential-bearing HTTP requests;
- config import/write/remove and runtime state writes;
- human-approval decisions and high-risk upstream tool calls;
- archive creation, immutable publication, signing and package upload.

## Security invariants

1. **Authenticated mutation:** every state-changing HTTP operation is classified by the same route catalog that dispatches it and receives a valid `AuthorizedMutation` before request-body admission or command execution.
2. **No caller identity:** `clientId`, `sessionId`, project metadata and custom headers are routing attributes only; they never construct `AuthenticatedPrincipal`.
3. **Principal-bound lease:** acquire, renew, release, list-private and takeover verify owner principal plus `LeaseEpoch`; knowledge of a lease id is insufficient.
4. **Unpredictable identifiers:** externally presented lease and approval identifiers come from the OS cryptographic RNG and contain no timestamp/PID structure.
5. **Lock ownership:** a lease-store lock can be removed only by its current owner token; stale recovery cannot delete a replacement owner’s lock.
6. **Post-resolution network policy:** every actual socket address is evaluated under one `OutboundPolicy`; the connector uses only the validated addresses represented by `ValidatedOutboundTarget`.
7. **Redirect containment:** redirects remain disabled or each redirect target is fully revalidated before credentials or a connection are used.
8. **One-time approval:** dangerous authority is represented by a server-issued receipt bound to principal, tool, canonical argument digest, risk class, policy version and expiry; the receipt is atomically consumed before dispatch.
9. **No ambient approval:** caller booleans, class lists, tool descriptions and model output cannot mint or widen authority.
10. **Bounded untrusted I/O:** request lines, headers, bodies, protocol messages, stderr/stdout and responses remain size/time bounded.
11. **Auditable privilege:** every privileged decision carries an `AuditContext` and stable denial code; raw credentials and sensitive arguments are redacted.
12. **Capability-scoped execution:** an untrusted MCP child receives an explicit `ExecutionProfile`; unknown packages are never implicitly trusted because discovery succeeded.
13. **Release identity:** a non-dry-run release is built from a clean committed revision, records exact source inventory and modes, rejects symlink/ambiguous paths and is fully verified before publication.
14. **Fail closed:** an unknown mutation route, unknown authority state, unresolved principal, ambiguous target or invalid receipt is denied rather than downgraded to a permissive fallback.

## Failure containment and recovery

### Existing containment

**Observed:** HTTP parsing is bounded by request/header/body limits and deadlines; authorization is performed after bounded headers and before body reads when a token exists (`src/dashboard.rs:1430-1515`). Upstream responses and stdio lines are bounded. Child processes use piped channels and process-group handling. Release construction stages, verifies and immutably publishes candidate artifacts.

### Required containment

- Authentication failures must not read a declared large body or invoke a command.
- Lease loss must cancel or discard stale upstream results; no renewal can revive an expired/foreign epoch.
- Receipt consumption must be durable before dispatch, so retry requires a new approval.
- DNS validation and connection must be one logical operation; re-resolution cannot bypass the checked address set.
- Store lock recovery must use owner tokens and compare-before-delete semantics, not age alone.
- A child-process timeout must terminate the process tree and record a bounded diagnostic.
- Security stores must use atomic writes, versioned schemas and explicit corrupt-state recovery.
- Rollback must preserve fail-closed behavior; it may disable a feature but may not restore caller-issued authority.

## Release and supply-chain assumptions

**Observed:** the hardened Node release path separates manifest intent, source selection, canonical source snapshots, staging and ZIP payload verification. A real release proof was generated from clean production-code revision `4306c426ac79c8d14a8fce1bac8a6b18683d4761` with an exact 542-file inventory; later evidence-only documentation commits must regenerate the release proof before publication.

The production release assumptions are:

- one immutable Git commit/tag is the source identity;
- dependencies are locked and installed without unreviewed script execution where practical;
- Rust `check`, serial/parallel tests, formatting, Clippy and release build pass on the pinned toolchain;
- native artifacts are built on controlled platform runners and signed/notarized before final checksums and attestations;
- source and native archives are scanned for duplicate/unsafe paths, unexpected executable modes and secret/runtime residue;
- installer, upgrade, rollback and post-install smoke tests run against the final signed bytes;
- signing credentials are not exposed to repository code or untrusted child processes.

## Observed gaps and deferred verification

| Gap | Evidence | Consequence | Planned owner |
| --- | --- | --- | --- |
| Token absence authorizes all HTTP requests | `is_authorized_http_request` returns true when no token is configured in `src/dashboard.rs` | mutation routes do not fail closed | HTTP mutation handoff |
| Route authority and dispatch are not one catalog | explicit match arms in `src/dashboard.rs:1596-1804` | a new route can miss policy classification | HTTP mutation handoff |
| Caller-controlled values populate lease identity context | `src/mcp_server.rs:1118-1153`, dashboard metadata/header fallbacks | cross-client ownership cannot be trusted | principal lease handoff |
| Renew/release accept only lease id | `src/hub/leases.rs:536-680` | possession of id acts as authority | principal lease handoff |
| Lease id embeds server/time/PID/nanoseconds | `src/hub/leases.rs:1293-1304` | identifiers are predictable and reveal structure | principal lease handoff |
| Stale lock removal is age-based and guard drop unconditionally removes the path | `src/hub/leases.rs:717-810` | suspended owner can cause ABA deletion of a replacement lock | principal lease handoff |
| Plain HTTP loopback is checked textually; HTTPS relies on generic agent resolution | `src/upstream/http_runtime.rs:707-855`, `src/http_client.rs` | DNS/private/metadata destinations are not centrally enforced after resolution | SSRF handoff |
| Caller arguments mint allow grants | `src/upstream/lease_runtime.rs:1503-1667` | a model can self-authorize configured risk classes | approval handoff |
| Unknown-tool validation can be disabled by caller flags or environment | `src/upstream/lease_runtime.rs:1503-1526` | safety depends on ambient/caller authority | approval handoff |
| Stdio child retains OS-user ambient authority | `src/upstream/stdio_runtime.rs:363-411` | malicious package can access user resources | execution-profile phase |
| Rust behavior is not freshly compiled or executed in this environment | toolchain/DNS limitation | source review cannot establish closure | all Rust handoffs |

These are architecture and implementation inputs, not claims that exploitation has been reproduced. Each handoff requires executable red/green tests and full native verification before closure.

## Repository identity

Repository: mcpace

Version: 4306c426ac79c8d14a8fce1bac8a6b18683d4761 (production-code revision reviewed)
