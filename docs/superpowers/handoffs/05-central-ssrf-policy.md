# Central Post-Resolution SSRF Policy Acceptance Contract

## Purpose

Ensure every HTTP and HTTPS upstream connection uses one explicit `OutboundPolicy` and a post-resolution `ValidatedOutboundTarget`. Hostname syntax or TLS alone must not grant network authority.

## Observed boundary

- URL syntax and authority are parsed in `src/upstream/http_runtime.rs:707-855`.
- Plain HTTP permits textual/numeric loopback hosts; HTTPS accepts remote hostnames and delegates resolution/connection to a generic `ureq` agent.
- Redirects are disabled in `src/http_client.rs`, which is valuable defense in depth.
- The code does not centrally inspect all resolved HTTPS socket addresses before connection.
- Config-writing helpers duplicate portions of URL/loopback policy, so admission-time and connection-time decisions can drift.
- DNS answers, mapped IPv6 forms and cloud metadata destinations are untrusted.

Every decision receives `AuthenticatedPrincipal` and `AuditContext` for attribution, but caller identity does not alter policy unless an explicit trusted grant selects a profile.

## Required invariant

A raw URL cannot reach a connector. The central resolver normalizes every DNS answer, evaluates it under one `OutboundPolicy`, and returns `ValidatedOutboundTarget` containing only permitted socket addresses. The connector uses those addresses without independent re-resolution while preserving the original TLS server name and Host header.

```rust
struct ValidatedOutboundTarget {
    scheme: Scheme,
    server_name: ServerName,
    host_header: HostHeader,
    socket_addresses: NonEmpty<SocketAddr>,
    policy_version: PolicyVersion,
}
```

Local loopback and remote public access are different named profiles. HTTPS never implies “public and safe”.

## Interfaces and ownership

- `parse_outbound_request(raw_url) -> ParsedOutboundRequest` owns syntax only.
- `resolve_and_validate(parsed, policy, resolver, audit) -> ValidatedOutboundTarget` owns DNS and address classification.
- `connect_validated(target, tls, timeout) -> Connection` owns socket/TLS connection and cannot accept raw hostnames.
- `OutboundPolicy` explicitly defines loopback/private/link-local/multicast/unspecified/metadata behavior and ports.
- Config validation calls the same policy model for early feedback, but final connection always revalidates actual answers.
- Redirects remain disabled; any future redirect handler must repeat the entire validation and strip credentials across authority changes.

## Forbidden transitions

- raw URL/hostname -> TCP/TLS connect;
- hostname text accepted -> unchecked DNS answer connected;
- one permitted DNS answer hides another forbidden answer without explicit selection policy;
- IPv4-mapped IPv6 bypasses IPv4 classification;
- HTTPS scheme bypasses private/metadata restrictions;
- DNS re-resolution occurs after validation inside another client layer;
- redirect forwards credentials to a new authority;
- caller-supplied `allowPrivate`/identity header changes policy;
- unknown address family/classification defaults to allow.

## Failing tests to add

1. IPv4 loopback, RFC1918, link-local, multicast, unspecified and metadata addresses are classified for every policy profile.
2. IPv6 loopback, unique-local, link-local, multicast, unspecified and IPv4-mapped forms are classified identically.
3. Hostname resolving only to a denied address is rejected before socket connection.
4. Mixed DNS answer set containing denied addresses follows an explicit deterministic rule and never silently falls through.
5. Resolver returns one set while a generic connector would re-resolve another; validated connector uses only the captured set.
6. TLS verifies the original server name while connecting to the selected validated address.
7. Redirect response is not followed and configured authorization headers are never sent to another authority.
8. Metadata hostnames and well-known metadata IPs are denied even when encoded/mapped.
9. Plain HTTP local-loopback profile continues to support intended local MCP endpoints.
10. DNS timeout, empty answer, excessive answer count and malformed address produce bounded typed errors and `AuditContext` events.

Use an injectable resolver and local test servers; do not depend on public DNS.

## Implementation sequence

1. Define address classes, `OutboundPolicy`, typed errors and pure classification tests.
2. Separate URL syntax parsing from policy evaluation.
3. Introduce an injectable resolver with answer-count and deadline bounds.
4. Implement `ValidatedOutboundTarget` and a connector that accepts concrete addresses.
5. Route plain HTTP through the new connector.
6. Route HTTPS through a connector that preserves SNI/certificate host while using validated addresses.
7. Reuse the policy in config admission and remove duplicate loopback helpers after parity tests.
8. Keep redirects disabled and add explicit credential tests.

## Rollout

- Existing loopback HTTP servers use `LocalLoopbackOnly`.
- Existing remote HTTPS servers use `RemotePublicOnly`; configurations resolving to private/metadata addresses become blocked with actionable diagnostics.
- A narrowly scoped private-network profile requires trusted local configuration, never request arguments.
- Emit policy version and classified destination category, not raw credentials, in audit records.

## Rollback

Rollback can disable remote HTTP(S) upstreams or require a local gateway. It must not return to generic unchecked HTTPS resolution. Preserve the `ValidatedOutboundTarget` connector boundary even if policy profiles are temporarily reduced.

## Verification

```bash
cargo test --locked upstream::http_runtime -- --test-threads=1
cargo test --locked http_client -- --test-threads=1
cargo test --locked -- --test-threads=1
cargo test --locked
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo build --release --locked
```

Run deterministic resolver/socket/TLS integration tests on IPv4 and IPv6-capable Linux, macOS and Windows runners.

## Closure evidence

Closure requires proof that both HTTP and HTTPS sockets consume `ValidatedOutboundTarget`, plus executable DNS/rebinding/mapped-address tests and full native gates. Source regex assertions do not close this task.
