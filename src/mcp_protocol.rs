use crate::json::JsonValue;
use crate::json_helpers;
use std::fmt;

pub const CURRENT_PROTOCOL_VERSION: &str = "2025-11-25";
pub const STATELESS_PROTOCOL_VERSION: &str = "2026-07-28";
pub const STREAMABLE_HTTP_DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] =
    &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
pub const SUPPORTED_STATELESS_PROTOCOL_VERSIONS: &[&str] = &[STATELESS_PROTOCOL_VERSION];
pub const DUAL_ERA_SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &[
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
];
pub const SERVER_NAME: &str = "mcpace";

pub const META_PROTOCOL_VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";
pub const META_CLIENT_INFO_KEY: &str = "io.modelcontextprotocol/clientInfo";
pub const META_CLIENT_CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
pub const META_SERVER_INFO_KEY: &str = "io.modelcontextprotocol/serverInfo";

pub const BASE64_SENTINEL_PREFIX: &str = "=?base64?";
pub const BASE64_SENTINEL_SUFFIX: &str = "?=";

pub const JSONRPC_VERSION: &str = "2.0";
pub const ERROR_PARSE: i64 = -32700;
pub const ERROR_INVALID_REQUEST: i64 = -32600;
pub const ERROR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERROR_INVALID_PARAMS: i64 = -32602;
pub const ERROR_INTERNAL: i64 = -32603;
pub const ERROR_HEADER_MISMATCH: i64 = -32001;
pub const ERROR_NOT_INITIALIZED: i64 = -32002;
pub const ERROR_STATELESS_HEADER_MISMATCH: i64 = -32020;
pub const ERROR_UNSUPPORTED_PROTOCOL_VERSION: i64 = -32022;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum McpProtocolError {
    MessageNotObject,
    JsonRpcVersionMismatch { actual: Option<String> },
    MethodMissing,
    MethodNotString,
    MethodEmpty,
    ParamsNotObject,
    IdMustBeIntegerNumber,
    IdMustNotBeNull,
    IdMustBeStringOrInteger,
    ArgumentsNotObject { method_label: String },
    ResponseJsonRpcVersionMismatch { actual: Option<String> },
    ResponseIdMismatch { expected: i64 },
    ResponseHasBothResultAndError,
    ResponseMissingResultOrError,
    ResponseErrorNotObject,
}

impl McpProtocolError {
    #[cfg(test)]
    pub fn contains(&self, needle: &str) -> bool {
        self.to_string().contains(needle)
    }
}

impl fmt::Display for McpProtocolError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            McpProtocolError::MessageNotObject => {
                formatter.write_str("JSON-RPC message must be an object")
            }
            McpProtocolError::JsonRpcVersionMismatch {
                actual: Some(actual),
            } => write!(
                formatter,
                "JSON-RPC request must declare jsonrpc \"2.0\"; got '{}'",
                actual
            ),
            McpProtocolError::JsonRpcVersionMismatch { actual: None } => {
                formatter.write_str("JSON-RPC request must declare jsonrpc \"2.0\"")
            }
            McpProtocolError::MethodMissing => {
                formatter.write_str("JSON-RPC request requires a method")
            }
            McpProtocolError::MethodNotString => {
                formatter.write_str("JSON-RPC method must be a string")
            }
            McpProtocolError::MethodEmpty => {
                formatter.write_str("JSON-RPC method must be non-empty")
            }
            McpProtocolError::ParamsNotObject => {
                formatter.write_str("MCP params must be a JSON object when present")
            }
            McpProtocolError::IdMustBeIntegerNumber => {
                formatter.write_str("JSON-RPC request id must be an integer number when numeric")
            }
            McpProtocolError::IdMustNotBeNull => {
                formatter.write_str("JSON-RPC request id must not be null")
            }
            McpProtocolError::IdMustBeStringOrInteger => {
                formatter.write_str("JSON-RPC id must be a string or integer number when present")
            }
            McpProtocolError::ArgumentsNotObject { method_label } => write!(
                formatter,
                "{} arguments must be a JSON object when present",
                method_label
            ),
            McpProtocolError::ResponseJsonRpcVersionMismatch {
                actual: Some(actual),
            } => write!(
                formatter,
                "JSON-RPC response must declare jsonrpc \"2.0\"; got '{}'",
                actual
            ),
            McpProtocolError::ResponseJsonRpcVersionMismatch { actual: None } => {
                formatter.write_str("JSON-RPC response must declare jsonrpc \"2.0\"")
            }
            McpProtocolError::ResponseIdMismatch { expected } => write!(
                formatter,
                "JSON-RPC response id does not match request id {}",
                expected
            ),
            McpProtocolError::ResponseHasBothResultAndError => {
                formatter.write_str("JSON-RPC response cannot contain both result and error")
            }
            McpProtocolError::ResponseMissingResultOrError => {
                formatter.write_str("JSON-RPC response must contain exactly one of result or error")
            }
            McpProtocolError::ResponseErrorNotObject => {
                formatter.write_str("JSON-RPC response error must be an object")
            }
        }
    }
}

impl std::error::Error for McpProtocolError {}

impl From<McpProtocolError> for String {
    fn from(error: McpProtocolError) -> Self {
        error.to_string()
    }
}

pub fn is_supported_protocol_version(requested: &str) -> bool {
    SUPPORTED_PROTOCOL_VERSIONS.contains(&requested)
}

pub fn is_stateless_protocol_version(requested: &str) -> bool {
    SUPPORTED_STATELESS_PROTOCOL_VERSIONS.contains(&requested)
}

pub fn is_dual_era_supported_protocol_version(requested: &str) -> bool {
    DUAL_ERA_SUPPORTED_PROTOCOL_VERSIONS.contains(&requested)
}

pub fn unsupported_protocol_version_error_data(requested: &str) -> JsonValue {
    JsonValue::object([
        (
            "supported",
            JsonValue::array(
                DUAL_ERA_SUPPORTED_PROTOCOL_VERSIONS
                    .iter()
                    .copied()
                    .map(JsonValue::string),
            ),
        ),
        ("requested", JsonValue::string(requested)),
    ])
}

pub fn encode_mcp_header_value(value: &str) -> String {
    let is_plain_header_safe = !value.is_empty()
        && !value.starts_with(' ')
        && !value.ends_with(' ')
        && !value.starts_with(BASE64_SENTINEL_PREFIX)
        && value
            .bytes()
            .all(|byte| byte == b' ' || (0x21..=0x7e).contains(&byte));
    if is_plain_header_safe {
        value.to_string()
    } else {
        format!(
            "{}{}{}",
            BASE64_SENTINEL_PREFIX,
            base64_encode_standard(value.as_bytes()),
            BASE64_SENTINEL_SUFFIX
        )
    }
}

pub fn decode_mcp_header_value(raw: &str) -> Result<String, &'static str> {
    if let Some(rest) = raw.strip_prefix(BASE64_SENTINEL_PREFIX) {
        let Some(encoded) = rest.strip_suffix(BASE64_SENTINEL_SUFFIX) else {
            return Err("unterminated Base64 sentinel header value");
        };
        let bytes = base64_decode_standard(encoded)?;
        return String::from_utf8(bytes)
            .map_err(|_| "Base64 sentinel header value is not valid UTF-8");
    }
    Ok(raw.to_string())
}

pub fn base64_encode_standard(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        output.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            output.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

pub fn base64_decode_standard(input: &str) -> Result<Vec<u8>, &'static str> {
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err("invalid Base64 length");
    }
    let mut output = Vec::with_capacity((bytes.len() / 4) * 3);
    let total_chunks = bytes.len() / 4;
    for (chunk_idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = chunk_idx + 1 == total_chunks;
        let v0 = base64_val(chunk[0]).ok_or("invalid Base64 character")?;
        let v1 = base64_val(chunk[1]).ok_or("invalid Base64 character")?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 || pad3) && !is_last {
            return Err("unexpected Base64 padding before final quantum");
        }
        if pad2 && !pad3 {
            return Err("malformed Base64 padding");
        }
        output.push((v0 << 2) | (v1 >> 4));
        if pad2 {
            if (v1 & 0x0f) != 0 {
                return Err("non-canonical Base64 trailing bits");
            }
            break;
        }
        let v2 = base64_val(chunk[2]).ok_or("invalid Base64 character")?;
        output.push((v1 << 4) | (v2 >> 2));
        if pad3 {
            if (v2 & 0x03) != 0 {
                return Err("non-canonical Base64 trailing bits");
            }
            break;
        }
        let v3 = base64_val(chunk[3]).ok_or("invalid Base64 character")?;
        output.push((v2 << 6) | v3);
    }
    Ok(output)
}

fn base64_val(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

pub fn method_is_notification(method: &str) -> bool {
    method.starts_with("notifications/")
}

pub fn negotiate_protocol_version(requested: &str) -> &'static str {
    SUPPORTED_PROTOCOL_VERSIONS
        .iter()
        .copied()
        .find(|candidate| *candidate == requested)
        .unwrap_or(CURRENT_PROTOCOL_VERSION)
}

pub const MAX_REQUEST_ID_BYTES: usize = 256;

pub fn request_id(message: &JsonValue) -> Option<JsonValue> {
    json_helpers::value_at_path(message, &["id"]).cloned()
}

pub fn request_id_key(id: &JsonValue) -> Option<String> {
    match id {
        JsonValue::String(value) => Some(format!("s:{}", value)),
        JsonValue::Number(value) if is_integer_number(value) => Some(format!("n:{}", value)),
        _ => None,
    }
}

pub fn request_id_byte_len(id: &JsonValue) -> Option<usize> {
    match id {
        JsonValue::String(value) => Some(value.len()),
        JsonValue::Number(value) if is_integer_number(value) => Some(value.as_str().len()),
        _ => None,
    }
}

pub fn request_id_is_within_limit(id: &JsonValue) -> bool {
    request_id_byte_len(id).is_some_and(|length| length <= MAX_REQUEST_ID_BYTES)
}

pub fn is_request_id_value(id: &JsonValue) -> bool {
    match id {
        JsonValue::String(_) => true,
        JsonValue::Number(value) => is_integer_number(value),
        _ => false,
    }
}

fn is_integer_number(value: &serde_json::Number) -> bool {
    is_integer_number_text(value.as_str())
}

fn is_integer_number_text(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
}

pub fn request_id_or_null(message: &JsonValue) -> JsonValue {
    request_id(message).unwrap_or(JsonValue::Null)
}

pub fn result(id: JsonValue, result: JsonValue) -> JsonValue {
    JsonValue::object([
        ("jsonrpc", JsonValue::string(JSONRPC_VERSION)),
        ("id", id),
        ("result", result),
    ])
}

pub fn error(id: JsonValue, code: i64, message: &str, data: Option<JsonValue>) -> JsonValue {
    let error_value = match data {
        Some(value) => JsonValue::object([
            ("code", JsonValue::number(code)),
            ("message", JsonValue::string(message)),
            ("data", value),
        ]),
        None => JsonValue::object([
            ("code", JsonValue::number(code)),
            ("message", JsonValue::string(message)),
        ]),
    };

    JsonValue::object([
        ("jsonrpc", JsonValue::string(JSONRPC_VERSION)),
        ("id", id),
        ("error", error_value),
    ])
}

pub fn empty_object() -> JsonValue {
    json_helpers::empty_object()
}

pub fn validate_request_envelope(message: &JsonValue) -> Result<(), McpProtocolError> {
    let object = message
        .as_object()
        .ok_or(McpProtocolError::MessageNotObject)?;

    match object.get("jsonrpc").and_then(JsonValue::as_str) {
        Some(JSONRPC_VERSION) => {}
        Some(value) => {
            return Err(McpProtocolError::JsonRpcVersionMismatch {
                actual: Some(value.to_string()),
            });
        }
        None => {
            return Err(McpProtocolError::JsonRpcVersionMismatch { actual: None });
        }
    }

    match object.get("method") {
        Some(JsonValue::String(value)) if !value.trim().is_empty() => {}
        Some(JsonValue::String(_)) => return Err(McpProtocolError::MethodEmpty),
        Some(_) => return Err(McpProtocolError::MethodNotString),
        None => return Err(McpProtocolError::MethodMissing),
    }

    if let Some(params) = object.get("params") {
        if !matches!(params, JsonValue::Object(_)) {
            return Err(McpProtocolError::ParamsNotObject);
        }
    }

    if let Some(id) = object.get("id") {
        match id {
            JsonValue::String(_) => {}
            JsonValue::Number(value) if is_integer_number(value) => {}
            JsonValue::Number(_) => return Err(McpProtocolError::IdMustBeIntegerNumber),
            JsonValue::Null => return Err(McpProtocolError::IdMustNotBeNull),
            _ => return Err(McpProtocolError::IdMustBeStringOrInteger),
        }
    }

    Ok(())
}

pub fn validate_response_envelope(
    message: &JsonValue,
    expected_id: i64,
) -> Result<(), McpProtocolError> {
    let object = message
        .as_object()
        .ok_or(McpProtocolError::MessageNotObject)?;

    match object.get("jsonrpc").and_then(JsonValue::as_str) {
        Some(JSONRPC_VERSION) => {}
        Some(value) => {
            return Err(McpProtocolError::ResponseJsonRpcVersionMismatch {
                actual: Some(value.to_string()),
            });
        }
        None => {
            return Err(McpProtocolError::ResponseJsonRpcVersionMismatch { actual: None });
        }
    }

    let id_matches = object
        .get("id")
        .and_then(JsonValue::as_i64)
        .map(|id| id == expected_id)
        .unwrap_or(false);
    if !id_matches {
        return Err(McpProtocolError::ResponseIdMismatch {
            expected: expected_id,
        });
    }

    match (object.contains_key("result"), object.get("error")) {
        (true, Some(_)) => Err(McpProtocolError::ResponseHasBothResultAndError),
        (false, None) => Err(McpProtocolError::ResponseMissingResultOrError),
        (false, Some(JsonValue::Object(_))) | (true, None) => Ok(()),
        (false, Some(_)) => Err(McpProtocolError::ResponseErrorNotObject),
    }
}

pub fn params_arguments_object_or_empty(
    message: &JsonValue,
    method_label: &str,
) -> Result<JsonValue, McpProtocolError> {
    match json_helpers::value_at_path(message, &["params", "arguments"]) {
        Some(value @ JsonValue::Object(_)) => Ok(value.clone()),
        Some(JsonValue::Null) | None => Ok(empty_object()),
        Some(_) => Err(McpProtocolError::ArgumentsNotObject {
            method_label: method_label.to_string(),
        }),
    }
}

pub fn tool_call_arguments_or_empty(message: &JsonValue) -> Result<JsonValue, McpProtocolError> {
    params_arguments_object_or_empty(message, "tools/call")
}

#[cfg(test)]
mod tests;
