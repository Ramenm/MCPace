# HTTP Mutation Authentication Acceptance Contract

## Purpose

Make local HTTP administration fail closed while retaining only explicitly classified public/read-only behavior. This task introduces `RouteAuthority` and requires `AuthorizedMutation` before any state-changing dashboard action.

## Observed boundary

- `handle_connection` parses bounded headers and can authenticate before body read (`src/dashboard.rs:1430-1515`).
- `is_authorized_http_request` treats the absence of `auth_token` as authorized (`src/dashboard.rs`, authorization helper near lines 2710-2728).
- The real dispatch table is an explicit method/path match (`src/dashboard.rs:1596-1804`) containing read routes and POST actions that start/stop the hub, repair, change server policy, install/remove/import servers and install/restore clients.
- Route labeling is maintained separately from dispatch, creating policy drift risk.
- Caller headers and bodies are untrusted. `AuthenticatedPrincipal` must come from the actual accepted transport/authentication boundary and every decision carries `AuditContext`.

## Required invariant

Every route is declared once with method, normalized path, `RouteAuthority`, body policy and handler. `AuthenticatedMutation` routes require a valid `AuthenticatedPrincipal`; authorization occurs before request-body admission. Unknown non-read-only routes fail closed.

A successful policy decision produces:

```rust
struct AuthorizedMutation {
    route: RouteId,
    principal: AuthenticatedPrincipal,
    audit: AuditContext,
}
```

No handler can construct `AuthorizedMutation` itself.

## Interfaces and ownership

- Introduce a route catalog owned beside HTTP dispatch, not a second manual list in tests.
- `RouteAuthority` values: `PublicReadOnly`, `AuthenticatedRead`, `AuthenticatedMutation`, `McpSession`.
- `authorize_route(header_request, route, config) -> Result<RouteAccess, AuthorizationError>` owns authentication and route policy.
- Mutation handlers consume `&AuthorizedMutation` plus a validated body.
- Identity-like headers remain metadata unless a configured authentication provider validates them.
- `AuditContext` is server-generated and includes correlation id, principal and route id.

## Forbidden transitions

- unauthenticated -> mutation dispatch;
- missing token/provider -> implicit mutation authorization;
- unknown POST/PUT/PATCH/DELETE route -> body read or handler call;
- duplicate/malformed credential -> authenticated principal;
- caller `clientId`/session header -> `AuthenticatedPrincipal`;
- route catalog entry without a handler or handler without a catalog entry;
- authorization after command execution or after an unbounded body read.

## Failing tests to add

1. Every mutation route returns 401/403 with no configured credential and its handler spy remains untouched.
2. A request declaring a large/slow body is rejected before the server reads that body.
3. Every actual dispatch route appears exactly once in the route catalog with the expected `RouteAuthority`.
4. A newly added POST route without explicit authority classification fails the catalog test and is denied at runtime.
5. Public static assets and explicitly selected health/read-only routes retain documented behavior without mutation authority.
6. Duplicate `Authorization` headers, malformed bearer syntax and wrong tokens are denied.
7. Valid credential produces one `AuthenticatedPrincipal` and one `AuditContext`; raw token is absent from logs.
8. MCP route authority is tested independently from dashboard actions.

Use real loopback socket tests for the pre-body-read assertion; source matching is insufficient.

## Implementation sequence

1. Extract current method/path dispatch into a typed catalog without changing behavior.
2. Add catalog parity tests and explicit body policies.
3. Introduce trusted principal construction and `RouteAccess`.
4. Make `AuthenticatedMutation` deny when no provider/token is configured.
5. Move body reading after route lookup and mutation authorization.
6. Pass `AuthorizedMutation` into mutation handlers and record stable denial codes.
7. Remove duplicate authorization calls only after runtime parity tests are green.

## Rollout

- Phase 1 logs would-be denials for locally configured deployments while requiring explicit opt-in only in development builds.
- Phase 2 enables fail-closed mutation policy by default and documents token provisioning.
- Read-only/public behavior is an explicit catalog choice, not “no token means allow”.
- Reverse-proxy deployments must authenticate at MCPace or use a verified trusted-proxy authentication adapter; forwarded headers alone are not identity.

## Rollback

Rollback disables mutation routes or returns the dashboard to read-only mode. It must not restore the current “missing token authorizes mutation” behavior. Preserve the catalog and `AuthorizedMutation` API even if a provider is temporarily disabled.

## Verification

Run focused route/auth tests first, then the complete native gates:

```bash
cargo test --locked dashboard::tests -- --test-threads=1
cargo test --locked -- --test-threads=1
cargo test --locked
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo build --release --locked
```

Also run loopback integration tests for slow bodies, duplicate headers, every catalog route and real handler non-execution.

## Closure evidence

Closure requires red/green runtime tests, route-catalog parity, full Rust gates and an updated threat-model evidence row. Source regex assertions do not close this task.
