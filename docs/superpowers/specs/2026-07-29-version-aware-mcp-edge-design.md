# Version-Aware MCP Edge Design

## Objective

Add a deterministic, fail-closed Nginx edge generator and executable proof for remote MCPace deployments. The edge owns TLS, optional required mTLS, network-topology normalization, request admission, streaming-safe proxy behavior, and spoofable-header removal. MCPace remains the owner of application authentication, authorization, protocol validation, scheduling, and tool execution.

## Selected design

Use Nginx as a thin network edge and generate its configuration from a strict immutable profile. Keep two explicit MCP protocol eras instead of inferring behavior from arbitrary headers:

```text
stable-2025-11-25
preview-2026-07-28
```

The stable profile preserves stateful Streamable HTTP semantics, including session and resumability headers. The preview profile is POST-only, removes session-specific behavior, requires an exact `MCP-Protocol-Version`, requires `Mcp-Method` on every POST, and requires `Mcp-Name` only for methods whose protocol fields define it. Preview support is opt-in and is described as an edge contract, not proof that every MCPace runtime path already implements the preview protocol.

## Trust boundaries

```text
untrusted client
    ↓ TLS / optional mTLS / request admission
Nginx edge
    ↓ loopback TCP or Unix socket; no client identity headers
MCPace HTTP boundary
    ↓ application authentication and SecurityContext
application/domain/runtime
```

mTLS is network admission only. Certificate subject, SAN, serial, fingerprint, verification result, and caller-supplied certificate identity headers never become an MCPace principal.

## Profile model

The strict profile contains:

- `publicUrl`: HTTPS origin exposed to clients.
- `upstreamUrl` or `upstreamSocketPath`: one local upstream transport.
- `certificatePath` and `certificateKeyPath`: absolute paths referenced by Nginx.
- `protocolEra`: stable or preview.
- `deploymentMode`: `direct-edge`, `trusted-l4`, or `trusted-l7`.
- `trustedProxyCidrs`: required for trusted intermediary modes.
- `realIpHeader`: bounded allowlist for trusted L7 mode.
- `clientCaPath`, `clientVerifyDepth`, and optional `clientCrlPath`.
- bounded body and timeout policies.
- optional connection and request-rate admission policies, initially dry-run unless explicitly enforced.
- optional `/healthz` exposure;
- optional OAuth Protected Resource Metadata;
- optional client-certificate CRL and OCSP checks;
- optional allowed Origin and client CIDR admission;
- bounded non-secret observability paths.

All configuration objects are plain data objects. Unknown keys, symbols, accessors, invalid numbers, ambiguous combinations, credentials in URLs, relative filesystem paths, unsafe CIDRs, and mutable aliases are rejected.

## Protocol-era behavior

### Stable 2025-11-25

- Exact MCP location accepts `GET`, `POST`, and `DELETE`.
- POST requires `Content-Type: application/json` and an `Accept` value containing both `application/json` and `text/event-stream`.
- `MCP-Protocol-Version`, `Mcp-Session-Id`, and `Last-Event-ID` pass through.
- Proxy buffering, request buffering, caching, gzip, redirects, and upstream retry are disabled.

### Preview 2026-07-28

- Exact MCP location accepts only `POST`; `GET`, `DELETE`, and all other methods are rejected.
- POST requires `Content-Type: application/json`, a compatible `Accept` value, the exact `MCP-Protocol-Version: 2026-07-28`, and `Mcp-Method`; `Mcp-Name` is required for `tools/call`, `resources/read`, and `prompts/get`.
- Session and resumability headers are cleared.
- `Mcp-Param-*` headers remain available for the backend to validate against the body.
- Nginx enforces presence and transport shape only; MCPace must validate header/body agreement.

## Deployment modes

### Direct edge

Nginx is the immediate client peer. Caller-supplied `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, remote-user, proxy-auth, cookie, and client-certificate identity headers are cleared. Optional CIDR allowlists may use the actual peer address.

### Trusted L4

The listener requires PROXY protocol and trusts only configured intermediary CIDRs. Client address is derived from PROXY protocol, never from HTTP headers. Direct bypass must be prevented operationally.

### Trusted L7

Nginx trusts only configured intermediary CIDRs and exactly one allowed real-IP header. All forwarded headers are overwritten from normalized Nginx variables. The profile receipt warns that a firewall or equivalent network rule must prevent direct bypass.

## TLS and mTLS

- TLS 1.2 and 1.3 only.
- TLS 1.3 early data explicitly disabled.
- Unknown SNI is rejected by a default server.
- Client verification is either disabled or required; optional verification is unsupported.
- Optional CRL is accepted only with a client CA.
- `/healthz`, when exposed under required mTLS, requires the client certificate but never forwards the application Bearer credential.
- Private keys, certificates, CA bytes, CRL bytes, and Bearer values never appear in receipts.

## Header policy

The edge overwrites `Host`, generates its own request ID, and clears:

- `Forwarded` and all common `X-Forwarded-*` variants before rebuilding the supported set;
- proxy authorization and cookies;
- caller-supplied request IDs;
- remote-user headers;
- common client-certificate identity and verification headers;
- `Early-Data`;
- hop-by-hop headers.

The edge does not manufacture an authenticated principal from any of these headers.

## Admission and streaming

- Exact method allowlists return `405` with an era-specific `Allow` header.
- Oversized bodies return `413` before reaching the backend when size is known.
- Malformed or missing Bearer syntax returns `401`; MCPace still validates the token value.
- Stable and preview POST header requirements return `406`, `415`, or `400` before backend work.
- Connection and request-rate limits are opt-in, bounded, and can run in dry-run mode.
- Streaming and SSE use `proxy_buffering off`, `proxy_request_buffering off`, and `gzip off`.
- `proxy_next_upstream off` prevents automatic replay of MCP mutations.
- Client disconnect propagation remains enabled; the edge does not claim application cancellation without MCPace runtime evidence.

## Deployment bundle

The generator writes atomically:

```text
nginx.conf
receipt.json
verify.sh
```

The receipt contains the normalized non-secret policy, config SHA-256, generator schema, expected Nginx features, and explicit operational assumptions. `verify.sh` performs `nginx -t` against the generated configuration. A separate command can validate an existing bundle without rewriting it.

## Runtime proof

The executable proof uses real Nginx and OpenSSL with a mock backend. It covers:

- Bearer syntax filtering and backend token validation boundary;
- spoofed forwarded, remote-user, request-ID, and certificate headers;
- stable and preview method/header policies;
- streaming response delivery and disabled upstream replay;
- missing, trusted, untrusted, wrong-EKU, and revoked client certificates;
- health behavior;
- direct-edge and Unix-socket upstreams;
- deterministic config and receipt generation;
- cleanup of Nginx, backend, sockets, and temporary key material.

## Error handling

Configuration errors are typed with stable codes. Runtime proof receipts distinguish unsupported tools, configuration failure, Nginx start failure, TLS failure, policy rejection, backend mismatch, and cleanup failure. Proof failure is fail closed and never weakens the generated policy.

## Non-goals

- Implementing OAuth token validation inside Nginx.
- Treating mTLS identity as an MCPace principal.
- Claiming preview MCP runtime compliance from proxy behavior alone.
- Building a multi-tenant routing gateway or service mesh.
- Replacing MCPace application authorization, SSRF validation, approval receipts, or persistent-state migration.
- Signing native platform packages without platform signing infrastructure.
