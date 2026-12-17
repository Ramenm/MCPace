//! Trusted principal and server-generated audit context primitives.
//!
//! Authority-bearing constructors are restricted to trusted authentication
//! boundaries. Caller headers, tool arguments, and request bodies never
//! construct an `AuthenticatedPrincipal` directly.

pub(crate) mod sha256;
pub(crate) use sha256::{constant_time_eq, sha256_bytes, sha256_hex};

use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};

static FALLBACK_AUDIT_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SecurityError {
    RandomnessUnavailable { detail: String },
    InvalidPrincipalId { detail: String },
}

impl fmt::Display for SecurityError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SecurityError::RandomnessUnavailable { detail } => {
                write!(formatter, "OS randomness unavailable: {}", detail)
            }
            SecurityError::InvalidPrincipalId { detail } => {
                write!(formatter, "invalid principal id: {}", detail)
            }
        }
    }
}

impl std::error::Error for SecurityError {}

impl From<SecurityError> for String {
    fn from(error: SecurityError) -> Self {
        error.to_string()
    }
}

#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct PrincipalId(String);

impl PrincipalId {
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn parse(raw: &str) -> Result<Self, SecurityError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(SecurityError::InvalidPrincipalId {
                detail: "principal id must be 1..=128 characters".to_string(),
            });
        }
        if !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '-' | '_' | '.'))
        {
            return Err(SecurityError::InvalidPrincipalId {
                detail: "principal id contains forbidden characters".to_string(),
            });
        }
        Ok(Self(trimmed.to_string()))
    }

    pub(crate) fn from_trusted_storage(value: impl Into<String>) -> Self {
        Self(value.into())
    }
}

impl fmt::Display for PrincipalId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl fmt::Debug for PrincipalId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_tuple("PrincipalId").field(&self.0).finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PrincipalKind {
    BearerOperator,
    LocalProcess,
    LocalLoopbackReadOnly,
    LocalLoopbackMcp,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum AuthenticationMethod {
    BearerToken { token_fingerprint: String },
    LocalProcessBoundary { pid: u32 },
    LocalLoopback,
}

impl fmt::Debug for AuthenticationMethod {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuthenticationMethod::BearerToken { token_fingerprint } => formatter
                .debug_struct("BearerToken")
                .field("token_fingerprint", token_fingerprint)
                .finish(),
            AuthenticationMethod::LocalProcessBoundary { pid } => formatter
                .debug_struct("LocalProcessBoundary")
                .field("pid", pid)
                .finish(),
            AuthenticationMethod::LocalLoopback => formatter.write_str("LocalLoopback"),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct AuthenticatedPrincipal {
    id: PrincipalId,
    kind: PrincipalKind,
    authentication: AuthenticationMethod,
}

impl AuthenticatedPrincipal {
    /// Constructs a principal after a trusted HTTP boundary verified a
    /// configured bearer credential. Never stores the raw bearer token.
    pub(crate) fn from_verified_bearer_token(verified_token: &str) -> Self {
        let digest = sha256::sha256_hex(
            format!("mcpace.principal.bearer.v1:{}", verified_token).as_bytes(),
        );
        let fingerprint = digest[..16].to_string();
        Self {
            id: PrincipalId(format!("bearer:{}", fingerprint)),
            kind: PrincipalKind::BearerOperator,
            authentication: AuthenticationMethod::BearerToken {
                token_fingerprint: fingerprint,
            },
        }
    }

    /// Constructs a principal from the accepted local process boundary (stdio/CLI).
    #[allow(dead_code)]
    pub(crate) fn from_local_process(pid: u32, surface: &str) -> Self {
        let normalized = surface
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
            .take(32)
            .collect::<String>();
        let label = if normalized.is_empty() {
            "local".to_string()
        } else {
            normalized
        };
        Self {
            id: PrincipalId(format!("local:{}:pid:{}", label, pid)),
            kind: PrincipalKind::LocalProcess,
            authentication: AuthenticationMethod::LocalProcessBoundary { pid },
        }
    }

    pub(crate) fn legacy_local_id() -> PrincipalId {
        PrincipalId("local:legacy".to_string())
    }

    pub(crate) fn local_loopback_read_only() -> Self {
        Self {
            id: PrincipalId("local:loopback:readonly".to_string()),
            kind: PrincipalKind::LocalLoopbackReadOnly,
            authentication: AuthenticationMethod::LocalLoopback,
        }
    }

    pub(crate) fn local_loopback_mcp() -> Self {
        Self {
            id: PrincipalId("local:loopback:mcp".to_string()),
            kind: PrincipalKind::LocalLoopbackMcp,
            authentication: AuthenticationMethod::LocalLoopback,
        }
    }

    pub(crate) fn id(&self) -> &PrincipalId {
        &self.id
    }

    #[allow(dead_code)]
    pub(crate) fn kind(&self) -> PrincipalKind {
        self.kind
    }

    #[allow(dead_code)]
    pub(crate) fn authentication(&self) -> &AuthenticationMethod {
        &self.authentication
    }
}

impl fmt::Debug for AuthenticatedPrincipal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AuthenticatedPrincipal")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("authentication", &self.authentication)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AuditContext {
    correlation_id: String,
    principal_id: Option<PrincipalId>,
    operation: String,
}

impl AuditContext {
    pub(crate) fn generate(principal_id: &PrincipalId, operation: impl Into<String>) -> Self {
        let correlation_id = match os_random_hex(12) {
            Ok(random_hex) => format!("aud-{}", random_hex),
            Err(_) => format!(
                "aud-seq-{:016x}",
                FALLBACK_AUDIT_SEQ.fetch_add(1, Ordering::Relaxed)
            ),
        };
        Self {
            correlation_id,
            principal_id: Some(principal_id.clone()),
            operation: operation.into(),
        }
    }

    pub(crate) fn correlation_id(&self) -> &str {
        &self.correlation_id
    }

    pub(crate) fn principal_id(&self) -> Option<&PrincipalId> {
        self.principal_id.as_ref()
    }

    pub(crate) fn operation(&self) -> &str {
        &self.operation
    }

    pub(crate) fn safe_log_fields(&self) -> Vec<(String, String)> {
        let mut fields = vec![
            ("correlationId".to_string(), self.correlation_id.clone()),
            ("operation".to_string(), self.operation.clone()),
        ];
        if let Some(principal) = &self.principal_id {
            fields.push(("principalId".to_string(), principal.as_str().to_string()));
        }
        fields
    }
}

pub(crate) fn os_random_hex(byte_count: usize) -> Result<String, SecurityError> {
    let mut bytes = vec![0u8; byte_count];
    getrandom::fill(&mut bytes).map_err(|error| SecurityError::RandomnessUnavailable {
        detail: error.to_string(),
    })?;
    Ok(sha256::hex_encode(&bytes))
}

#[cfg(test)]
mod tests;
