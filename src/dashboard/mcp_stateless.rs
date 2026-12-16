use super::{
    http_headers, http_tool_definitions, http_tool_definitions_for_protocol, http_tool_names,
    run_http_tool, DashboardConfig, HttpRequest, McpHttpResponse,
};
use crate::adapter;
use crate::json::JsonValue;
use crate::json_helpers;
use crate::mcp_protocol as mcp;
use crate::tool_result::{self, ToolResultOptions};

const DISCOVER_TTL_MS: u64 = 3_600_000;
const LIST_READ_TTL_MS: u64 = 30_000;

pub(super) fn handle_stateless_post(
    request: &HttpRequest,
    message: &JsonValue,
    method: &str,
    request_id: Option<&JsonValue>,
    protocol_version: &str,
    config: &DashboardConfig,
) -> McpHttpResponse {
    let id = request_id.cloned().unwrap_or(JsonValue::Null);

    if let Err(error) = http_headers::validate_stateless_standard_headers(
        request,
        message,
        method,
        protocol_version,
    ) {
        return McpHttpResponse::JsonStatus(
            "400 Bad Request",
            mcp::error(
                id,
                mcp::ERROR_STATELESS_HEADER_MISMATCH,
                &error.to_string(),
                None,
            ),
        );
    }

    if let Some(error_message) = validate_stateless_meta(message, protocol_version) {
        return McpHttpResponse::JsonStatus(
            "400 Bad Request",
            mcp::error(id, mcp::ERROR_INVALID_PARAMS, &error_message, None),
        );
    }

    if request_id.is_none() {
        return match method {
            "notifications/cancelled" => McpHttpResponse::Accepted,
            _ if mcp::method_is_notification(method) => McpHttpResponse::JsonStatus(
                "404 Not Found",
                mcp::error(
                    JsonValue::Null,
                    mcp::ERROR_METHOD_NOT_FOUND,
                    &format!("unsupported stateless MCP notification '{method}'"),
                    None,
                ),
            ),
            _ => McpHttpResponse::JsonStatus(
                "400 Bad Request",
                mcp::error(
                    JsonValue::Null,
                    mcp::ERROR_INVALID_REQUEST,
                    "stateless MCP RPC request requires a non-null JSON-RPC id",
                    None,
                ),
            ),
        };
    }

    match method {
        "server/discover" => {
            let result = JsonValue::object([
                ("resultType", JsonValue::string("complete")),
                (
                    "supportedVersions",
                    JsonValue::array(
                        mcp::DUAL_ERA_SUPPORTED_PROTOCOL_VERSIONS
                            .iter()
                            .copied()
                            .map(JsonValue::string),
                    ),
                ),
                ("capabilities", adapter::adapter_capabilities()),
                (
                    "_meta",
                    JsonValue::object([(
                        mcp::META_SERVER_INFO_KEY,
                        JsonValue::object([
                            ("name", JsonValue::string(mcp::SERVER_NAME)),
                            ("version", JsonValue::string(env!("CARGO_PKG_VERSION"))),
                        ]),
                    )]),
                ),
                (
                    "instructions",
                    JsonValue::string(adapter::adapter_instructions()),
                ),
                ("ttlMs", JsonValue::number(DISCOVER_TTL_MS)),
                ("cacheScope", JsonValue::string("public")),
            ]);
            stateless_ok(id, protocol_version, result)
        }
        "ping" => stateless_ok(
            id,
            protocol_version,
            JsonValue::object([("resultType", JsonValue::string("complete"))]),
        ),
        "tools/list" => {
            let cursor = json_helpers::string_at_path(message, &["params", "cursor"]);
            let protocol_params =
                JsonValue::object([("protocolVersion", JsonValue::string(protocol_version))]);
            let result = with_stateless_result_fields(
                adapter::tool_list_result(
                    &config.root_path,
                    http_tool_definitions_for_protocol(Some(protocol_version)),
                    Some(&protocol_params),
                    cursor,
                ),
                Some((LIST_READ_TTL_MS, "private")),
            );
            stateless_ok(id, protocol_version, result)
        }
        "prompts/list" => {
            let cursor = json_helpers::string_at_path(message, &["params", "cursor"]);
            let result = with_stateless_result_fields(
                adapter::list_prompts(&config.root_path, None, cursor),
                Some((LIST_READ_TTL_MS, "private")),
            );
            stateless_ok(id, protocol_version, result)
        }
        "prompts/get" => {
            let name = json_helpers::string_at_path(message, &["params", "name"]);
            let args = match mcp::params_arguments_object_or_empty(message, "prompts/get") {
                Ok(value) => value,
                Err(error) => {
                    return McpHttpResponse::JsonStatus(
                        "400 Bad Request",
                        mcp::error(id, mcp::ERROR_INVALID_PARAMS, &error.to_string(), None),
                    );
                }
            };
            match name {
                Some(name) => match adapter::get_prompt(&config.root_path, name, args, None) {
                    Ok(value) => stateless_ok(
                        id,
                        protocol_version,
                        with_stateless_result_fields(value, Some((LIST_READ_TTL_MS, "private"))),
                    ),
                    Err(error) => McpHttpResponse::Json(mcp::error(
                        id,
                        mcp::ERROR_INVALID_PARAMS,
                        &error,
                        None,
                    )),
                },
                None => McpHttpResponse::JsonStatus(
                    "400 Bad Request",
                    mcp::error(
                        id,
                        mcp::ERROR_INVALID_PARAMS,
                        "prompts/get requires a prompt name",
                        None,
                    ),
                ),
            }
        }
        "resources/list" => {
            let cursor = json_helpers::string_at_path(message, &["params", "cursor"]);
            let result = with_stateless_result_fields(
                adapter::list_resources(&config.root_path, None, cursor),
                Some((LIST_READ_TTL_MS, "private")),
            );
            stateless_ok(id, protocol_version, result)
        }
        "resources/templates/list" => {
            let cursor = json_helpers::string_at_path(message, &["params", "cursor"]);
            let result = with_stateless_result_fields(
                adapter::list_resource_templates(&config.root_path, None, cursor),
                Some((LIST_READ_TTL_MS, "private")),
            );
            stateless_ok(id, protocol_version, result)
        }
        "resources/read" => {
            let uri = json_helpers::string_at_path(message, &["params", "uri"]);
            match uri {
                Some(uri) => match adapter::read_resource(&config.root_path, uri, None) {
                    Ok(value) => stateless_ok(
                        id,
                        protocol_version,
                        with_stateless_result_fields(value, Some((LIST_READ_TTL_MS, "private"))),
                    ),
                    Err(error) => McpHttpResponse::Json(mcp::error(
                        id,
                        mcp::ERROR_INVALID_PARAMS,
                        &error,
                        None,
                    )),
                },
                None => McpHttpResponse::JsonStatus(
                    "400 Bad Request",
                    mcp::error(
                        id,
                        mcp::ERROR_INVALID_PARAMS,
                        "resources/read requires a uri",
                        None,
                    ),
                ),
            }
        }
        "tools/call" => handle_stateless_tool_call(request, message, id, protocol_version, config),
        _ => McpHttpResponse::JsonStatus(
            "404 Not Found",
            mcp::error(
                id,
                mcp::ERROR_METHOD_NOT_FOUND,
                &format!(
                    "unsupported MCP method '{method}' for stateless protocol {protocol_version}"
                ),
                None,
            ),
        ),
    }
}

fn handle_stateless_tool_call(
    request: &HttpRequest,
    message: &JsonValue,
    id: JsonValue,
    protocol_version: &str,
    config: &DashboardConfig,
) -> McpHttpResponse {
    let Some(tool_name) = json_helpers::string_at_path(message, &["params", "name"]) else {
        return McpHttpResponse::JsonStatus(
            "400 Bad Request",
            mcp::error(
                id,
                mcp::ERROR_INVALID_PARAMS,
                "tools/call requires a tool name",
                None,
            ),
        );
    };
    let args = match mcp::tool_call_arguments_or_empty(message) {
        Ok(value) => value,
        Err(error) => {
            return McpHttpResponse::JsonStatus(
                "400 Bad Request",
                mcp::error(id, mcp::ERROR_INVALID_PARAMS, &error.to_string(), None),
            );
        }
    };
    let projected_call = tool_name.starts_with("u_");
    if !projected_call
        && !http_tool_names()
            .iter()
            .any(|name| name.as_str() == tool_name)
    {
        return McpHttpResponse::Json(mcp::error(
            id,
            mcp::ERROR_INVALID_PARAMS,
            &format!("Unknown tool: {}", tool_name),
            None,
        ));
    }
    let option_arguments = if projected_call {
        adapter::projected_adapter_control_arguments(&args)
    } else {
        args.clone()
    };
    let result_options = match tool_result::options_from_arguments(&option_arguments) {
        Ok(options) => options,
        Err(error) => {
            let payload = tool_result::tool_result_payload(
                JsonValue::object([
                    ("ok", JsonValue::bool(false)),
                    ("tool", JsonValue::string(tool_name)),
                    ("error", JsonValue::string(error.to_string())),
                ]),
                true,
                ToolResultOptions::default(),
            );
            return stateless_ok(
                id,
                protocol_version,
                with_stateless_result_fields(payload, None),
            );
        }
    };
    let (structured, is_error) = match run_http_tool(config, tool_name, &args, Some(request)) {
        Ok(value) => (value, false),
        Err(error) => (
            JsonValue::object([
                ("ok", JsonValue::bool(false)),
                ("tool", JsonValue::string(tool_name)),
                ("error", JsonValue::string(error.to_string())),
                (
                    "supportedTools",
                    JsonValue::array(http_tool_definitions().into_iter().filter_map(|tool| {
                        tool.get("name")
                            .and_then(JsonValue::as_str)
                            .map(JsonValue::string)
                    })),
                ),
            ]),
            true,
        ),
    };
    let payload = if !is_error
        && (matches!(tool_name, "upstream_call" | "upstream_batch") || projected_call)
    {
        tool_result::upstream_tool_result_payload(structured, false, result_options)
    } else {
        tool_result::tool_result_payload(structured, is_error, result_options)
    };
    stateless_ok(
        id,
        protocol_version,
        with_stateless_result_fields(payload, None),
    )
}

fn validate_stateless_meta(message: &JsonValue, protocol_version: &str) -> Option<String> {
    let Some(meta) =
        json_helpers::value_at_path(message, &["params", "_meta"]).and_then(JsonValue::as_object)
    else {
        return Some("stateless MCP 2026-07-28 requests require a params._meta object".to_string());
    };
    let Some(body_version) = meta
        .get(mcp::META_PROTOCOL_VERSION_KEY)
        .and_then(JsonValue::as_str)
    else {
        return Some(format!(
            "params._meta missing required string '{}'",
            mcp::META_PROTOCOL_VERSION_KEY
        ));
    };
    if body_version != protocol_version {
        return Some(format!(
            "params._meta '{}' value '{}' does not match MCP-Protocol-Version '{}'",
            mcp::META_PROTOCOL_VERSION_KEY,
            body_version,
            protocol_version
        ));
    }
    match meta.get(mcp::META_CLIENT_CAPABILITIES_KEY) {
        Some(JsonValue::Object(_)) => {}
        _ => {
            return Some(format!(
                "params._meta missing required object '{}'",
                mcp::META_CLIENT_CAPABILITIES_KEY
            ));
        }
    }
    if let Some(client_info) = meta.get(mcp::META_CLIENT_INFO_KEY) {
        if !matches!(client_info, JsonValue::Object(_)) {
            return Some(format!(
                "params._meta '{}' must be a JSON object when present",
                mcp::META_CLIENT_INFO_KEY
            ));
        }
    }
    None
}

fn with_stateless_result_fields(
    result: JsonValue,
    cache_hints: Option<(u64, &'static str)>,
) -> JsonValue {
    match result {
        JsonValue::Object(mut map) => {
            map.insert("resultType".to_string(), JsonValue::string("complete"));
            if let Some((ttl_ms, cache_scope)) = cache_hints {
                map.entry("ttlMs".to_string())
                    .or_insert_with(|| JsonValue::number(ttl_ms));
                map.entry("cacheScope".to_string())
                    .or_insert_with(|| JsonValue::string(cache_scope));
            }
            JsonValue::Object(map)
        }
        other => other,
    }
}

fn stateless_ok(id: JsonValue, protocol_version: &str, result: JsonValue) -> McpHttpResponse {
    McpHttpResponse::JsonWithHeaders(
        mcp::result(id, result),
        vec![(
            "MCP-Protocol-Version".to_string(),
            protocol_version.to_string(),
        )],
    )
}
