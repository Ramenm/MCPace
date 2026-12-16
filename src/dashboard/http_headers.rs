use super::http_boundary::request_header_string_unique;
use super::HttpRequest;
use crate::json::JsonValue;
use crate::json_helpers;
use crate::mcp_protocol as mcp;
use std::collections::BTreeSet;
use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum McpHeaderValidationError {
    Boundary {
        source: String,
    },
    MissingRequiredHeader {
        header: &'static str,
    },
    InvalidBase64Sentinel {
        header: String,
        detail: &'static str,
    },
    ProtocolVersionMismatch {
        header_version: String,
        body_version: String,
    },
    MethodMismatch {
        header_method: String,
        method: String,
    },
    NameMismatch {
        actual: String,
        expected: String,
    },
    NameNotValidForMethod {
        actual: String,
        method: String,
    },
    ParamMismatch {
        header: String,
        actual: String,
        expected: Option<String>,
    },
}

impl McpHeaderValidationError {
    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn contains(&self, needle: &str) -> bool {
        self.to_string().contains(needle)
    }
}

impl fmt::Display for McpHeaderValidationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            McpHeaderValidationError::Boundary { source } => formatter.write_str(source),
            McpHeaderValidationError::MissingRequiredHeader { header } => {
                write!(formatter, "Header mismatch: missing required {} header", header)
            }
            McpHeaderValidationError::InvalidBase64Sentinel { header, detail } => write!(
                formatter,
                "Header mismatch: {} header has invalid Base64 sentinel encoding ({})",
                header, detail
            ),
            McpHeaderValidationError::ProtocolVersionMismatch {
                header_version,
                body_version,
            } => write!(
                formatter,
                "Header mismatch: MCP-Protocol-Version header '{}' does not match body _meta protocolVersion '{}'",
                header_version, body_version
            ),
            McpHeaderValidationError::MethodMismatch {
                header_method,
                method,
            } => write!(
                formatter,
                "Mcp-Method header '{}' does not match JSON-RPC method '{}'",
                header_method, method
            ),
            McpHeaderValidationError::NameMismatch { actual, expected } => write!(
                formatter,
                "Mcp-Name header '{}' does not match JSON-RPC body value '{}'",
                actual, expected
            ),
            McpHeaderValidationError::NameNotValidForMethod { actual, method } => write!(
                formatter,
                "Mcp-Name header '{}' is not valid for JSON-RPC method '{}'",
                actual, method
            ),
            McpHeaderValidationError::ParamMismatch {
                header,
                actual,
                expected,
            } => match expected {
                Some(expected) => write!(
                    formatter,
                    "Header mismatch: {} header '{}' does not match body parameter '{}'",
                    header, actual, expected
                ),
                None => write!(
                    formatter,
                    "Header mismatch: {} header '{}' has no matching scalar parameter in request body",
                    header, actual
                ),
            },
        }
    }
}

impl std::error::Error for McpHeaderValidationError {}

impl From<super::http_boundary::HttpBoundaryError> for McpHeaderValidationError {
    fn from(error: super::http_boundary::HttpBoundaryError) -> Self {
        McpHeaderValidationError::Boundary {
            source: error.to_string(),
        }
    }
}

impl From<McpHeaderValidationError> for String {
    fn from(error: McpHeaderValidationError) -> Self {
        error.to_string()
    }
}

pub(super) fn validate_mcp_standard_headers(
    request: &HttpRequest,
    message: &JsonValue,
    method: &str,
) -> Result<(), McpHeaderValidationError> {
    if let Some(header_method) = request_header_string_unique(Some(request), "mcp-method")? {
        if header_method != method {
            return Err(McpHeaderValidationError::MethodMismatch {
                header_method,
                method: method.to_string(),
            });
        }
    }

    let header_name = decode_optional_header(request, "mcp-name", "Mcp-Name")?;
    let expected_name = mcp_standard_header_name(message, method);
    match (header_name, expected_name) {
        (Some(actual), Some(expected)) if actual != expected => {
            Err(McpHeaderValidationError::NameMismatch {
                actual,
                expected: expected.to_string(),
            })
        }
        (Some(actual), None) => Err(McpHeaderValidationError::NameNotValidForMethod {
            actual,
            method: method.to_string(),
        }),
        _ => Ok(()),
    }
}

pub(super) fn validate_stateless_standard_headers(
    request: &HttpRequest,
    message: &JsonValue,
    method: &str,
    protocol_header: &str,
) -> Result<(), McpHeaderValidationError> {
    let Some(header_method) = request_header_string_unique(Some(request), "mcp-method")? else {
        return Err(McpHeaderValidationError::MissingRequiredHeader {
            header: "Mcp-Method",
        });
    };
    if header_method != method {
        return Err(McpHeaderValidationError::MethodMismatch {
            header_method,
            method: method.to_string(),
        });
    }

    let header_name = decode_optional_header(request, "mcp-name", "Mcp-Name")?;
    let expected_name = mcp_standard_header_name(message, method);
    if method_requires_mcp_name(method) {
        let Some(actual) = header_name else {
            return Err(McpHeaderValidationError::MissingRequiredHeader { header: "Mcp-Name" });
        };
        if let Some(expected) = expected_name {
            if actual != expected {
                return Err(McpHeaderValidationError::NameMismatch {
                    actual,
                    expected: expected.to_string(),
                });
            }
        }
    } else if let Some(actual) = header_name {
        return Err(McpHeaderValidationError::NameNotValidForMethod {
            actual,
            method: method.to_string(),
        });
    }

    if let Some(body_version) = json_helpers::string_at_path(
        message,
        &["params", "_meta", mcp::META_PROTOCOL_VERSION_KEY],
    ) {
        if body_version != protocol_header {
            return Err(McpHeaderValidationError::ProtocolVersionMismatch {
                header_version: protocol_header.to_string(),
                body_version: body_version.to_string(),
            });
        }
    }

    validate_mcp_param_headers(request, message)?;
    Ok(())
}

pub(super) fn method_requires_mcp_name(method: &str) -> bool {
    matches!(method, "tools/call" | "resources/read" | "prompts/get")
}

fn decode_optional_header(
    request: &HttpRequest,
    header_lower: &str,
    display_name: &str,
) -> Result<Option<String>, McpHeaderValidationError> {
    let Some(raw) = request_header_string_unique(Some(request), header_lower)? else {
        return Ok(None);
    };
    mcp::decode_mcp_header_value(&raw)
        .map(Some)
        .map_err(|detail| McpHeaderValidationError::InvalidBase64Sentinel {
            header: display_name.to_string(),
            detail,
        })
}

fn validate_mcp_param_headers(
    request: &HttpRequest,
    message: &JsonValue,
) -> Result<(), McpHeaderValidationError> {
    let mut seen_keys = BTreeSet::new();
    let arguments = json_helpers::value_at_path(message, &["params", "arguments"])
        .and_then(JsonValue::as_object);
    for (key, raw_value) in &request.headers {
        let Some(param_name) = key.strip_prefix("mcp-param-") else {
            continue;
        };
        if param_name.is_empty() || !seen_keys.insert(param_name.to_string()) {
            return Err(McpHeaderValidationError::Boundary {
                source: format!("duplicate or empty {} header", key),
            });
        }
        let decoded = mcp::decode_mcp_header_value(raw_value.trim()).map_err(|detail| {
            McpHeaderValidationError::InvalidBase64Sentinel {
                header: key.clone(),
                detail,
            }
        })?;
        let matched = arguments.and_then(|object| {
            object.iter().find_map(|(arg_key, arg_value)| {
                if arg_key.eq_ignore_ascii_case(param_name) {
                    scalar_param_string(arg_value)
                } else {
                    None
                }
            })
        });
        match matched {
            Some(expected) if expected == decoded => {}
            expected => {
                return Err(McpHeaderValidationError::ParamMismatch {
                    header: key.clone(),
                    actual: decoded,
                    expected,
                });
            }
        }
    }
    Ok(())
}

fn scalar_param_string(value: &JsonValue) -> Option<String> {
    match value {
        JsonValue::String(text) => Some(text.clone()),
        JsonValue::Bool(flag) => Some(flag.to_string()),
        JsonValue::Number(number) => Some(number.as_str().to_string()),
        _ => None,
    }
}

fn mcp_standard_header_name<'a>(message: &'a JsonValue, method: &str) -> Option<&'a str> {
    match method {
        "tools/call" | "prompts/get" => json_helpers::string_at_path(message, &["params", "name"]),
        "resources/read" => json_helpers::string_at_path(message, &["params", "uri"]),
        _ => None,
    }
}
