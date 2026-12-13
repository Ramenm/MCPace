# One-Time Approval Receipt Acceptance Contract

## Purpose

Make destructive or sensitive upstream tool calls require authority issued by a trusted operator flow. Replace caller-controlled `allow*` values with `ApprovalReceiptId` and an atomically produced `ConsumedApprovalReceipt` bound to `AuthenticatedPrincipal` and `AuditContext`.

## Observed boundary

- MCP `ForwardedContext` collects allow arguments and risk classes directly from tool arguments (`src/mcp_server.rs:1101-1153`).
- `collect_allow_arguments` accepts any true `allow*` boolean and `allowArguments`; `collect_allowed_tool_risk_classes` accepts caller arrays (`src/upstream/lease_runtime.rs:1562-1607`).
- `ToolRiskPolicy::is_allowed` treats those sets as authorization (`src/upstream/lease_runtime.rs:1639-1652`).
- Unknown-tool validation is bypassed by caller allow names and can also be disabled by an environment variable (`src/upstream/lease_runtime.rs:1503-1526`).
- The model/caller therefore participates in minting the authority meant to constrain it.

## Required invariant

Only a trusted server/operator component can issue a receipt. Presentation of a receipt validates exact principal, server/tool identity, canonical argument digest, risk class, policy version, expiry and nonce. The store atomically performs **consume before dispatch** and returns `ConsumedApprovalReceipt`.

```rust
struct ConsumedApprovalReceipt {
    receipt_id: ApprovalReceiptId,
    principal: PrincipalId,
    tool: ToolIdentity,
    argument_digest: CanonicalArgumentDigest,
    risk_class: RiskClass,
    policy_version: PolicyVersion,
    audit: AuditContext,
}
```

Caller booleans, class arrays, descriptions and model output are request data only and never authority.

## Interfaces and ownership

- `request_approval_challenge(context, action) -> ApprovalChallenge` returns a safe canonical summary.
- Trusted UI/operator flow calls `issue_receipt(authenticated_operator, challenge)`.
- `consume_receipt(principal, receipt_id, exact_action, audit) -> ConsumedApprovalReceipt` owns validation and atomic state transition.
- High-risk dispatch requires `ConsumedApprovalReceipt`; low-risk policy remains explicit.
- `ApprovalReceiptId` is an opaque OS-random secret token; store records a one-way token digest where feasible.
- Canonical argument digest is domain-separated by server, tool, risk class and policy version and uses deterministic parsed JSON encoding.
- Audit records receipt id fingerprint/digest and decision, never raw receipt or sensitive arguments.

## Forbidden transitions

- tool arguments -> approved authority;
- `allowUnknownTool`, generic `allow*` or risk-class array -> policy bypass;
- receipt for principal A -> call by principal B;
- receipt for tool/arguments X -> tool/arguments Y;
- expired/revoked/consumed receipt -> dispatch;
- two concurrent consumers both succeed;
- failed post-consumption call restores receipt to issued;
- policy-version change leaves old receipt valid;
- environment variable silently disables high-risk authorization in production;
- raw receipt appears in logs, diagnostics or model-visible errors.

## Failing tests to add

1. Caller-supplied `allowUnknownTool`, `allowArguments` and `allowToolRiskClasses` do not authorize the selected migrated risk path.
2. Valid receipt permits exactly one matching call.
3. Replay, concurrent double-consume and retry after upstream failure are denied.
4. Principal, server, tool, argument, risk-class and policy-version mismatches are denied independently.
5. Exact expiry boundary, clock skew policy, revocation and store restart are tested with an injected clock.
6. Canonical digest is invariant to object key order but changes for every semantically different value/type/array order.
7. Receipt identifiers use injectable OS randomness and collision handling.
8. Challenge and audit output redact secrets and large/sensitive arguments.
9. Store write interruption preserves either issued or consumed state, never both.
10. Legacy fields produce explicit deprecation/denial behavior rather than silent success.

## Implementation sequence

1. Select one high-risk policy path and add denial tests for caller-issued grants.
2. Implement canonical action representation and digest with property-style tests.
3. Add versioned receipt store, injected clock/RNG and typed `ApprovalError`.
4. Implement issue/revoke/expire/consume state machine and concurrency tests.
5. Add trusted dashboard/operator issuance endpoint protected by `AuthorizedMutation`.
6. Require `ConsumedApprovalReceipt` at the selected dispatch sink.
7. Remove that path from caller allow-field schemas and tool descriptions.
8. Expand migration risk class by risk class only after telemetry and rollback review.

## Rollout

- Start with one destructive/high-risk path.
- Clients without receipt retain current denial, not caller-flag compatibility.
- Tool schema may temporarily report legacy fields as unsupported/deprecated, but must not honor them for migrated paths.
- Receipt TTL and policy version are server policy, not caller options.
- Track challenge, issued, consumed, expired, revoked and denied counts without exposing receipt values.

## Rollback

Rollback disables the migrated high-risk action or requires direct local operator execution. It must not re-enable caller-supplied allow flags. Preserve receipt store state for audit and prevent old receipts from becoming valid after downgrade.

## Verification

```bash
cargo test --locked upstream::tests -- --test-threads=1
cargo test --locked mcp_server -- --test-threads=1
cargo test --locked -- --test-threads=1
cargo test --locked
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo build --release --locked
```

Run replay/concurrency tests repeatedly and verify dashboard issuance uses `AuthenticatedPrincipal`, `AuthorizedMutation` and `AuditContext`.

## Closure evidence

Closure requires a runtime test proving caller flags fail, a one-time matching receipt succeeds, replay fails, and full native gates pass. Source regex assertions do not close this task.
