use super::HttpRequest;
use crate::security::{constant_time_eq, AuditContext, AuthenticatedPrincipal, PrincipalId};
use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum RouteId {
    Health,
    Mcp,
    DashboardIndex,
    DashboardCss,
    DashboardProductCss,
    DashboardJs,
    DashboardRuntimeJs,
    DashboardModelJs,
    DashboardRenderJs,
    DashboardRenderDetailsJs,
    DashboardActionsJs,
    DashboardBootJs,
    DashboardProductJs,
    DashboardFavicon,
    Status,
    ApiOverview,
    ApiResources,
    ApiLogs,
    ApiOperations,
    ActionHubUp,
    ActionHubDown,
    ActionRepair,
    ActionUpdateCheck,
    ActionPing,
    ActionServerEnable,
    ActionServerDisable,
    ActionServerPolicy,
    ActionServerAutotune,
    ActionServerTest,
    ActionServerRemove,
    ActionServerDiscover,
    ActionServerImportConfig,
    ActionServerInstallCommand,
    ActionClientInstall,
    ActionClientRestore,
}

impl RouteId {
    pub(crate) const ALL_STATIC: &'static [RouteId] = &[
        RouteId::DashboardIndex,
        RouteId::DashboardCss,
        RouteId::DashboardProductCss,
        RouteId::DashboardJs,
        RouteId::DashboardRuntimeJs,
        RouteId::DashboardModelJs,
        RouteId::DashboardRenderJs,
        RouteId::DashboardRenderDetailsJs,
        RouteId::DashboardActionsJs,
        RouteId::DashboardBootJs,
        RouteId::DashboardProductJs,
        RouteId::DashboardFavicon,
        RouteId::Status,
        RouteId::ApiOverview,
        RouteId::ApiResources,
        RouteId::ApiLogs,
        RouteId::ApiOperations,
        RouteId::ActionHubUp,
        RouteId::ActionHubDown,
        RouteId::ActionRepair,
        RouteId::ActionUpdateCheck,
        RouteId::ActionPing,
        RouteId::ActionServerEnable,
        RouteId::ActionServerDisable,
        RouteId::ActionServerPolicy,
        RouteId::ActionServerAutotune,
        RouteId::ActionServerTest,
        RouteId::ActionServerRemove,
        RouteId::ActionServerDiscover,
        RouteId::ActionServerImportConfig,
        RouteId::ActionServerInstallCommand,
        RouteId::ActionClientInstall,
        RouteId::ActionClientRestore,
    ];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            RouteId::Health => "health",
            RouteId::Mcp => "mcp",
            RouteId::DashboardIndex => "dashboard.index",
            RouteId::DashboardCss => "dashboard.css",
            RouteId::DashboardProductCss => "dashboard.product.css",
            RouteId::DashboardJs => "dashboard.js",
            RouteId::DashboardRuntimeJs => "dashboard.runtime.js",
            RouteId::DashboardModelJs => "dashboard.model.js",
            RouteId::DashboardRenderJs => "dashboard.render.js",
            RouteId::DashboardRenderDetailsJs => "dashboard.render.details.js",
            RouteId::DashboardActionsJs => "dashboard.actions.js",
            RouteId::DashboardBootJs => "dashboard.boot.js",
            RouteId::DashboardProductJs => "dashboard.product.js",
            RouteId::DashboardFavicon => "dashboard.favicon",
            RouteId::Status => "status",
            RouteId::ApiOverview => "api.overview",
            RouteId::ApiResources => "api.resources",
            RouteId::ApiLogs => "api.logs",
            RouteId::ApiOperations => "api.operations",
            RouteId::ActionHubUp => "api.actions.hub_up",
            RouteId::ActionHubDown => "api.actions.hub_down",
            RouteId::ActionRepair => "api.actions.repair",
            RouteId::ActionUpdateCheck => "api.actions.update_check",
            RouteId::ActionPing => "api.actions.ping",
            RouteId::ActionServerEnable => "api.actions.server_enable",
            RouteId::ActionServerDisable => "api.actions.server_disable",
            RouteId::ActionServerPolicy => "api.actions.server_policy",
            RouteId::ActionServerAutotune => "api.actions.server_autotune",
            RouteId::ActionServerTest => "api.actions.server_test",
            RouteId::ActionServerRemove => "api.actions.server_remove",
            RouteId::ActionServerDiscover => "api.actions.server_discover",
            RouteId::ActionServerImportConfig => "api.actions.server_import_config",
            RouteId::ActionServerInstallCommand => "api.actions.server_install_command",
            RouteId::ActionClientInstall => "api.actions.client_install",
            RouteId::ActionClientRestore => "api.actions.client_restore",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RouteAuthority {
    PublicReadOnly,
    AuthenticatedRead,
    AuthenticatedMutation,
    McpSession,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BodyPolicy {
    EmptyOnly,
    OptionalJson,
    RequiredJson,
    McpStreamable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RouteSpec {
    pub(crate) id: RouteId,
    pub(crate) method: &'static str,
    pub(crate) path: &'static str,
    pub(crate) authority: RouteAuthority,
    pub(crate) body_policy: BodyPolicy,
    pub(crate) latency_label: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ResolvedRoute {
    Matched(RouteSpec),
    UnknownRead { method: String, path: String },
    UnknownMutation { method: String, path: String },
}

/// Capability token proving the HTTP authorization boundary admitted a mutation
/// route before request body admission. Fields are private so handlers cannot
/// fabricate `AuthorizedMutation`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AuthorizedMutation {
    route: RouteId,
    principal: AuthenticatedPrincipal,
    audit: AuditContext,
}

impl AuthorizedMutation {
    pub(crate) fn route(&self) -> RouteId {
        self.route
    }

    pub(crate) fn principal(&self) -> &AuthenticatedPrincipal {
        &self.principal
    }

    pub(crate) fn audit(&self) -> &AuditContext {
        &self.audit
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RouteAccess {
    PublicReadOnly {
        route: RouteId,
        body_policy: BodyPolicy,
        audit: AuditContext,
    },
    AuthenticatedRead {
        route: RouteId,
        body_policy: BodyPolicy,
        principal: AuthenticatedPrincipal,
        audit: AuditContext,
    },
    Mutation {
        body_policy: BodyPolicy,
        authorized: AuthorizedMutation,
    },
    McpSession {
        route: RouteId,
        body_policy: BodyPolicy,
        principal: AuthenticatedPrincipal,
        audit: AuditContext,
    },
}

impl RouteAccess {
    pub(crate) fn route(&self) -> RouteId {
        match self {
            RouteAccess::PublicReadOnly { route, .. }
            | RouteAccess::AuthenticatedRead { route, .. }
            | RouteAccess::McpSession { route, .. } => *route,
            RouteAccess::Mutation { authorized, .. } => authorized.route(),
        }
    }

    pub(crate) fn body_policy(&self) -> BodyPolicy {
        match self {
            RouteAccess::PublicReadOnly { body_policy, .. }
            | RouteAccess::AuthenticatedRead { body_policy, .. }
            | RouteAccess::Mutation { body_policy, .. }
            | RouteAccess::McpSession { body_policy, .. } => *body_policy,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn audit(&self) -> &AuditContext {
        match self {
            RouteAccess::PublicReadOnly { audit, .. }
            | RouteAccess::AuthenticatedRead { audit, .. }
            | RouteAccess::McpSession { audit, .. } => audit,
            RouteAccess::Mutation { authorized, .. } => authorized.audit(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AuthorizationError {
    MutationAuthUnconfigured { route: RouteId },
    MissingCredentials { route: RouteId },
    DuplicateAuthorizationHeader { route: RouteId },
    MalformedBearerSyntax { route: RouteId },
    InvalidCredentials { route: RouteId },
    UnknownMutationRoute { method: String, path: String },
    UnknownReadRoute { method: String, path: String },
}

impl AuthorizationError {
    pub(crate) fn http_status(&self) -> &'static str {
        match self {
            AuthorizationError::MutationAuthUnconfigured { .. }
            | AuthorizationError::UnknownMutationRoute { .. } => "403 Forbidden",
            AuthorizationError::MissingCredentials { .. }
            | AuthorizationError::DuplicateAuthorizationHeader { .. }
            | AuthorizationError::MalformedBearerSyntax { .. }
            | AuthorizationError::InvalidCredentials { .. } => "401 Unauthorized",
            AuthorizationError::UnknownReadRoute { .. } => "404 Not Found",
        }
    }

    pub(crate) fn error_code(&self) -> &'static str {
        match self {
            AuthorizationError::MutationAuthUnconfigured { .. } => "mutation_auth_unconfigured",
            AuthorizationError::MissingCredentials { .. } => "missing_credentials",
            AuthorizationError::DuplicateAuthorizationHeader { .. } => {
                "duplicate_authorization_header"
            }
            AuthorizationError::MalformedBearerSyntax { .. } => "malformed_bearer_syntax",
            AuthorizationError::InvalidCredentials { .. } => "invalid_credentials",
            AuthorizationError::UnknownMutationRoute { .. } => "unknown_mutation_route",
            AuthorizationError::UnknownReadRoute { .. } => "not_found",
        }
    }

    pub(crate) fn www_authenticate(&self) -> Option<&'static str> {
        match self {
            AuthorizationError::MissingCredentials { .. }
            | AuthorizationError::DuplicateAuthorizationHeader { .. }
            | AuthorizationError::MalformedBearerSyntax { .. }
            | AuthorizationError::InvalidCredentials { .. } => Some("Bearer realm=\"mcpace\""),
            AuthorizationError::MutationAuthUnconfigured { .. }
            | AuthorizationError::UnknownMutationRoute { .. }
            | AuthorizationError::UnknownReadRoute { .. } => None,
        }
    }

    pub(crate) fn latency_route_tag(&self) -> &'static str {
        match self {
            AuthorizationError::MutationAuthUnconfigured { .. } => "http.mutation_auth_unconfigured",
            AuthorizationError::UnknownMutationRoute { .. } => "http.unknown_mutation_route",
            AuthorizationError::UnknownReadRoute { .. } => "http.not_found",
            AuthorizationError::MissingCredentials { .. }
            | AuthorizationError::DuplicateAuthorizationHeader { .. }
            | AuthorizationError::MalformedBearerSyntax { .. }
            | AuthorizationError::InvalidCredentials { .. } => "http.unauthorized",
        }
    }
}

impl fmt::Display for AuthorizationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuthorizationError::MutationAuthUnconfigured { route } => write!(
                formatter,
                "mutation route '{}' requires configured operator authentication (set MCPACE_HTTP_AUTH_TOKEN or --auth-token-env)",
                route.as_str()
            ),
            AuthorizationError::MissingCredentials { route } => write!(
                formatter,
                "route '{}' requires Bearer authentication",
                route.as_str()
            ),
            AuthorizationError::DuplicateAuthorizationHeader { .. } => {
                formatter.write_str("duplicate Authorization headers are not allowed")
            }
            AuthorizationError::MalformedBearerSyntax { .. } => {
                formatter.write_str("Authorization header must use strict 'Bearer <token>' syntax")
            }
            AuthorizationError::InvalidCredentials { .. } => {
                formatter.write_str("invalid Bearer credentials")
            }
            AuthorizationError::UnknownMutationRoute { method, path } => write!(
                formatter,
                "unclassified non-read-only route '{} {}' denied fail-closed",
                method, path
            ),
            AuthorizationError::UnknownReadRoute { .. } => formatter.write_str("Not found"),
        }
    }
}

impl std::error::Error for AuthorizationError {}

pub(crate) fn is_read_only_method(method: &str) -> bool {
    matches!(method, "GET" | "HEAD")
}

pub(crate) fn authorize_route(
    header_request: &HttpRequest,
    resolved: ResolvedRoute,
    configured_token: Option<&str>,
) -> Result<RouteAccess, AuthorizationError> {
    let spec = match resolved {
        ResolvedRoute::Matched(spec) => spec,
        ResolvedRoute::UnknownMutation { method, path } => {
            return Err(AuthorizationError::UnknownMutationRoute { method, path });
        }
        ResolvedRoute::UnknownRead { method, path } => {
            // Even for unknown GET/HEAD routes, if operator auth is configured
            // and the caller sent duplicate/malformed credentials, fail closed.
            if let Some(expected) = configured_token {
                validate_bearer_header(&header_request.headers, expected, RouteId::Status)?;
            }
            return Err(AuthorizationError::UnknownReadRoute { method, path });
        }
    };

    match spec.authority {
        RouteAuthority::PublicReadOnly => {
            let principal_id = PrincipalId::parse("public:readonly")
                .unwrap_or_else(|_| AuthenticatedPrincipal::legacy_local_id());
            let audit = AuditContext::generate(&principal_id, spec.id.as_str());
            Ok(RouteAccess::PublicReadOnly {
                route: spec.id,
                body_policy: spec.body_policy,
                audit,
            })
        }
        RouteAuthority::AuthenticatedRead => {
            let principal = match configured_token {
                Some(expected) => {
                    validate_bearer_header(&header_request.headers, expected, spec.id)?
                }
                None => {
                    // Reject duplicate/malformed Authorization headers even when read-only
                    // loopback access is allowed without a configured token.
                    reject_malformed_unconfigured_auth(&header_request.headers, spec.id)?;
                    AuthenticatedPrincipal::local_loopback_read_only()
                }
            };
            let audit = AuditContext::generate(principal.id(), spec.id.as_str());
            Ok(RouteAccess::AuthenticatedRead {
                route: spec.id,
                body_policy: spec.body_policy,
                principal,
                audit,
            })
        }
        RouteAuthority::AuthenticatedMutation => {
            let Some(expected) = configured_token else {
                return Err(AuthorizationError::MutationAuthUnconfigured { route: spec.id });
            };
            let principal = validate_bearer_header(&header_request.headers, expected, spec.id)?;
            if !principal.can_mutate_http() {
                return Err(AuthorizationError::InvalidCredentials { route: spec.id });
            }
            let audit = AuditContext::generate(principal.id(), spec.id.as_str());
            Ok(RouteAccess::Mutation {
                body_policy: spec.body_policy,
                authorized: AuthorizedMutation {
                    route: spec.id,
                    principal,
                    audit,
                },
            })
        }
        RouteAuthority::McpSession => {
            let principal = match configured_token {
                Some(expected) => {
                    validate_bearer_header(&header_request.headers, expected, spec.id)?
                }
                None => {
                    reject_malformed_unconfigured_auth(&header_request.headers, spec.id)?;
                    AuthenticatedPrincipal::local_loopback_mcp()
                }
            };
            let audit = AuditContext::generate(principal.id(), spec.id.as_str());
            Ok(RouteAccess::McpSession {
                route: spec.id,
                body_policy: spec.body_policy,
                principal,
                audit,
            })
        }
    }
}

fn reject_malformed_unconfigured_auth(
    headers: &[(String, String)],
    route: RouteId,
) -> Result<(), AuthorizationError> {
    let mut authorization_headers = headers
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("authorization"));
    if let Some((_, value)) = authorization_headers.next() {
        if authorization_headers.next().is_some() {
            return Err(AuthorizationError::DuplicateAuthorizationHeader { route });
        }
        if authorization_bearer_token(value).is_none() {
            return Err(AuthorizationError::MalformedBearerSyntax { route });
        }
    }
    Ok(())
}

fn validate_bearer_header(
    headers: &[(String, String)],
    expected: &str,
    route: RouteId,
) -> Result<AuthenticatedPrincipal, AuthorizationError> {
    let mut authorization_headers = headers
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("authorization"));
    let Some((_, value)) = authorization_headers.next() else {
        return Err(AuthorizationError::MissingCredentials { route });
    };
    if authorization_headers.next().is_some() {
        return Err(AuthorizationError::DuplicateAuthorizationHeader { route });
    }
    let Some(token) = authorization_bearer_token(value) else {
        return Err(AuthorizationError::MalformedBearerSyntax { route });
    };
    if !constant_time_eq(token.as_bytes(), expected.as_bytes()) {
        return Err(AuthorizationError::InvalidCredentials { route });
    }
    Ok(AuthenticatedPrincipal::from_verified_bearer_token(token))
}

fn authorization_bearer_token(value: &str) -> Option<&str> {
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if parts.next().is_some() || token.is_empty() || !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    Some(token)
}
