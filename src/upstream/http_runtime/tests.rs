use super::{
    jsonrpc_result, parse_http_url, run_http_request, validate_configured_headers, HttpResponse,
    UpstreamServerConfig,
};
use crate::execution::ExecutionPolicy;
use crate::json::{parse_str, JsonValue};
use crate::{json_helpers, mcp_protocol as mcp, text_utils};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;
use std::time::{Duration, Instant};

#[test]
fn https_post_and_delete_reject_private_and_metadata_targets_before_connection() {
    let headers = BTreeMap::new();
    for url in [
        "https://169.254.169.254/mcp",
        "https://10.0.0.1/mcp",
        "https://[64:ff9b::a9fe:a9fe]/mcp",
    ] {
        let target = parse_http_url(url).expect("valid HTTPS URL syntax");
        let agent = crate::http_client::bounded_agent(Duration::from_secs(1));
        let result = super::post_json_https(
            &target,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
            super::HttpsPostOptions {
                session_id: Some("test-session"),
                protocol_version: mcp::CURRENT_PROTOCOL_VERSION,
                mcp_method: None,
                mcp_name: None,
                expected_id: Some(1),
                timeout: Duration::from_secs(1),
                headers: &headers,
            },
            &agent,
        );
        match result {
            Err(error) => assert!(
                error.to_string().to_lowercase().contains("host not found"),
                "HTTPS POST to {url} must fail at address policy, got: {error}"
            ),
            Ok(_) => panic!("HTTPS POST to forbidden target succeeded: {url}"),
        }
        let delete = super::send_https_session_delete(
            &target,
            "test-session",
            mcp::CURRENT_PROTOCOL_VERSION,
            Duration::from_secs(1),
            &headers,
        );
        assert!(
            matches!(delete, Err(ureq::Error::HostNotFound)),
            "HTTPS DELETE to forbidden target must fail at resolver: {url}: {delete:?}"
        );
    }
}

#[test]
fn parse_http_url_preserves_explicit_host_port_for_host_header() {
    let parsed = parse_http_url("http://127.0.0.1:39022/mcp").expect("parse localhost URL");
    assert_eq!(parsed.host, "127.0.0.1");
    assert_eq!(parsed.port, 39022);
    assert_eq!(parsed.path, "/mcp");
    assert_eq!(parsed.host_header, "127.0.0.1:39022");
}

#[test]
fn parse_http_url_brackets_ipv6_host_header_and_keeps_query_path() {
    let parsed = parse_http_url("http://[::1]:39022/mcp?x=1").expect("parse IPv6 URL");
    assert_eq!(parsed.host, "::1");
    assert_eq!(parsed.port, 39022);
    assert_eq!(parsed.path, "/mcp?x=1");
    assert_eq!(parsed.host_header, "[::1]:39022");
}

#[test]
fn parse_http_url_accepts_ipv4_mapped_loopback_ipv6() {
    let parsed = parse_http_url("http://[::ffff:127.0.0.1]:39022/mcp")
        .expect("parse IPv4-mapped loopback URL");
    assert_eq!(parsed.host, "::ffff:127.0.0.1");
    assert_eq!(parsed.port, 39022);
}

#[test]
fn parse_http_url_turns_query_only_suffix_into_root_query_path() {
    let parsed = parse_http_url("http://127.0.0.1?x=1").expect("parse query-only URL");
    assert_eq!(parsed.host, "127.0.0.1");
    assert_eq!(parsed.port, 80);
    assert_eq!(parsed.path, "/?x=1");
    assert_eq!(parsed.host_header, "127.0.0.1");
}

#[test]
fn parse_http_url_accepts_remote_https_with_tls_defaults() {
    let parsed =
        parse_http_url("HTTPS://mcp.example.com/mcp?tenant=one").expect("parse remote HTTPS URL");
    assert!(parsed.secure);
    assert_eq!(parsed.host, "mcp.example.com");
    assert_eq!(parsed.port, 443);
    assert_eq!(parsed.path, "/mcp?tenant=one");
}

#[test]
fn parse_http_url_rejects_non_loopback_plain_http_upstreams() {
    for url in [
        "http://example.com/mcp",
        "http://127.example.com/mcp",
        "http://10.0.0.10/mcp",
        "http://172.16.0.10/mcp",
        "http://192.168.1.10/mcp",
    ] {
        assert!(
            parse_http_url(url).is_err(),
            "plain HTTP upstream should be loopback-only: {url:?}"
        );
    }
}

#[test]
fn parse_http_url_rejects_header_injection_and_ambiguous_authorities() {
    let rejected = [
        " http://127.0.0.1:39022/mcp",
        "http://127.0.0.1:39022/mcp ",
        "http://127.0.0.1\r\nInjected: bad/mcp",
        "http://[::1]:not-a-port/mcp",
        "http://::1:39022/mcp",
        "http://user@127.0.0.1/mcp",
        "http://127.0.0.1:0/mcp",
        "http://127.0.0.1:65536/mcp",
        "https://mcp.example.com/path#fragment",
        "https://mcp.example.com\\evil/mcp",
    ];
    for url in rejected {
        assert!(
            parse_http_url(url).is_err(),
            "URL should be rejected: {url:?}"
        );
    }
}

fn test_http_server(port: u16) -> UpstreamServerConfig {
    UpstreamServerConfig {
        name: "fault-http".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "http".to_string(),
        command: None,
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: None,
        url: Some(format!("http://127.0.0.1:{port}/mcp")),
        timeout_ms: 1_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    }
}

fn read_test_request(stream: &mut TcpStream) -> String {
    stream.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut raw = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let count = match stream.read(&mut buffer) {
            Ok(count) => count,
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                panic!("test HTTP request read exceeded its total deadline")
            }
            Err(error) => panic!("test HTTP request read failed: {error}"),
        };
        if count == 0 {
            break;
        }
        raw.extend_from_slice(&buffer[..count]);
        assert!(raw.len() <= 1024 * 1024, "test HTTP request was unbounded");

        let Some(header_end) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
            continue;
        };
        let headers = std::str::from_utf8(&raw[..header_end]).unwrap();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().unwrap())
            })
            .unwrap_or(0);
        if raw.len() >= header_end + 4 + content_length {
            break;
        }
    }
    String::from_utf8(raw).unwrap()
}

fn write_test_bytes(stream: &mut TcpStream, bytes: &[u8]) -> std::io::Result<()> {
    stream.set_nonblocking(true)?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut written = 0;
    while written < bytes.len() {
        match stream.write(&bytes[written..]) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "test HTTP response write returned zero bytes",
                ));
            }
            Ok(count) => written += count,
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn try_write_test_response(
    stream: &mut TcpStream,
    status: &str,
    body: &str,
    session: bool,
) -> std::io::Result<()> {
    let session = if session {
        "Mcp-Session-Id: fault-session\r\n"
    } else {
        ""
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{session}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    write_test_bytes(stream, response.as_bytes())
}

fn write_test_response(stream: &mut TcpStream, status: &str, body: &str, session: bool) {
    try_write_test_response(stream, status, body, session).unwrap();
}

fn initialize_response_body() -> String {
    mcp::result(
        JsonValue::number(1),
        JsonValue::object([
            (
                "protocolVersion",
                JsonValue::string(mcp::CURRENT_PROTOCOL_VERSION),
            ),
            ("capabilities", mcp::empty_object()),
            (
                "serverInfo",
                JsonValue::object([
                    ("name", JsonValue::string("fault-http")),
                    ("version", JsonValue::string("1.0.0")),
                ]),
            ),
        ]),
    )
    .to_compact_string()
}

#[test]
fn initialized_notification_failure_is_not_reported_as_a_live_session() {
    let _local_server_guard = crate::LOCAL_SERVER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let listener = crate::bind_loopback_test_listener();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut handled = 0usize;
        while handled < 3 && Instant::now() < deadline {
            let (mut stream, _) = match listener.accept() {
                Ok(connection) => connection,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(error) => panic!("test listener accept failed: {error}"),
            };
            let request = read_test_request(&mut stream);
            match handled {
                0 => write_test_response(&mut stream, "200 OK", &initialize_response_body(), true),
                1 => write_test_response(
                    &mut stream,
                    "500 Internal Server Error",
                    "{\"error\":\"broken notification\"}",
                    false,
                ),
                _ => {
                    assert!(request.starts_with("DELETE "));
                    write_test_response(&mut stream, "204 No Content", "", false);
                }
            }
            handled += 1;
        }
        handled
    });

    let error = run_http_request(
        &test_http_server(port),
        "tools/list",
        None,
        Duration::from_secs(2),
    )
    .expect_err("failed initialized notification must fail")
    .to_string();
    assert!(error.contains("status 500 for notifications/initialized"));
    assert_eq!(
        handle.join().unwrap(),
        3,
        "initialize, failed notification, and session cleanup must stay bounded"
    );
}

#[test]
fn http_timeout_is_a_total_lifecycle_budget_not_a_per_step_multiplier() {
    let _local_server_guard = crate::LOCAL_SERVER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let listener = crate::bind_loopback_test_listener();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let handle = thread::spawn(move || {
        let server_deadline = Instant::now() + Duration::from_secs(3);
        for step in 0..3 {
            let (mut stream, _) = loop {
                if server_stop.load(Ordering::Relaxed) || Instant::now() >= server_deadline {
                    return;
                }
                match listener.accept() {
                    Ok(connection) => break connection,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("test listener accept failed: {error}"),
                }
            };
            let request = read_test_request(&mut stream);
            if step == 0 {
                write_test_response(&mut stream, "200 OK", &initialize_response_body(), true);
                continue;
            }
            thread::sleep(Duration::from_millis(600));
            if step == 1 {
                // The global client deadline can close this delayed connection first.
                let _ = try_write_test_response(&mut stream, "202 Accepted", "", false);
            } else {
                let body = request
                    .split_once("\r\n\r\n")
                    .and_then(|(_, body)| parse_str(body).ok())
                    .and_then(|value| json_helpers::value_at_path(&value, &["id"]).cloned())
                    .map(|id| {
                        mcp::result(id, JsonValue::object([("tools", JsonValue::array([]))]))
                            .to_compact_string()
                    })
                    .unwrap_or_default();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(), body
                );
                let _ = write_test_bytes(&mut stream, response.as_bytes());
            }
        }
    });

    let started = Instant::now();
    let result = run_http_request(
        &test_http_server(port),
        "tools/list",
        None,
        Duration::from_secs(1),
    );
    let elapsed = started.elapsed();
    stop.store(true, Ordering::Relaxed);
    handle.join().unwrap();
    assert!(result.is_err());
    assert!(
        elapsed < Duration::from_millis(1_500),
        "global timeout was multiplied across lifecycle steps: {elapsed:?}"
    );
}

#[test]
fn jsonrpc_requests_reject_accepted_without_response_and_wrong_protocol_envelopes() {
    let accepted = HttpResponse {
        status: 202,
        content_type: "application/json".to_string(),
        session_id: None,
        body: String::new(),
    };
    assert!(jsonrpc_result("buggy", "tools/list", 2, &accepted).is_err());

    let wrong_version = HttpResponse {
        status: 200,
        content_type: "application/json".to_string(),
        session_id: None,
        body: JsonValue::object([
            ("jsonrpc", JsonValue::string("1.0")),
            ("id", JsonValue::number(2)),
            (
                "result",
                JsonValue::object([("tools", JsonValue::array([]))]),
            ),
        ])
        .to_compact_string(),
    };
    let error = jsonrpc_result("buggy", "tools/list", 2, &wrong_version)
        .expect_err("wrong JSON-RPC version must fail")
        .to_string();
    assert!(error.contains("jsonrpc \"2.0\""));
}

#[test]
fn configured_headers_reject_case_insensitive_duplicates() {
    let headers = BTreeMap::from([
        ("Authorization".to_string(), "Bearer one".to_string()),
        ("authorization".to_string(), "Bearer two".to_string()),
    ]);
    assert!(validate_configured_headers(&headers)
        .expect_err("ambiguous duplicate header must fail")
        .to_string()
        .contains("duplicate header"));
}

#[test]
fn mcp_session_id_forwarding_rejects_control_characters() {
    assert!(text_utils::valid_http_header_value("session-123"));
    assert!(!text_utils::valid_http_header_value(""));
    assert!(!text_utils::valid_http_header_value(
        "session\r\nInjected: bad"
    ));
    assert!(!text_utils::valid_http_header_value("session with spaces"));
}

#[test]
fn stateless_2026_upstream_is_auto_detected_without_initialized_or_delete() {
    let _local_server_guard = crate::LOCAL_SERVER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let listener = crate::bind_loopback_test_listener();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut seen_methods = Vec::new();
        let mut seen_delete = false;
        // Expect exactly 3 requests per run: initialize (rejected 404) -> server/discover -> tools/call.
        while seen_methods.len() < 3 && Instant::now() < deadline {
            let (mut stream, _) = match listener.accept() {
                Ok(connection) => connection,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(error) => panic!("test listener accept failed: {error}"),
            };
            let request = read_test_request(&mut stream);
            if request.starts_with("DELETE ") {
                seen_delete = true;
                write_test_response(&mut stream, "405 Method Not Allowed", "", false);
                continue;
            }
            let (head, body) = request.split_once("\r\n\r\n").unwrap();
            let parsed = parse_str(body.trim()).unwrap();
            let method = json_helpers::string_at_path(&parsed, &["method"])
                .unwrap()
                .to_string();
            let id = json_helpers::value_at_path(&parsed, &["id"])
                .cloned()
                .unwrap_or(JsonValue::Null);
            seen_methods.push(method.clone());

            match method.as_str() {
                "initialize" => {
                    let err = mcp::error(
                        id,
                        mcp::ERROR_METHOD_NOT_FOUND,
                        "initialize is not supported in 2026-07-28",
                        None,
                    )
                    .to_compact_string();
                    write_test_response(&mut stream, "404 Not Found", &err, false);
                }
                "server/discover" => {
                    assert!(
                        head.contains("MCP-Protocol-Version: 2026-07-28"),
                        "missing 2026 version header: {head}"
                    );
                    assert!(
                        head.contains("Mcp-Method: server/discover"),
                        "missing Mcp-Method header: {head}"
                    );
                    assert!(
                        !head.to_ascii_lowercase().contains("mcp-session-id:"),
                        "stateless request must not send Mcp-Session-Id: {head}"
                    );
                    assert_eq!(
                        json_helpers::string_at_path(
                            &parsed,
                            &["params", "_meta", mcp::META_PROTOCOL_VERSION_KEY]
                        ),
                        Some("2026-07-28")
                    );
                    let resp = mcp::result(
                        id,
                        JsonValue::object([
                            ("resultType", JsonValue::string("complete")),
                            (
                                "supportedVersions",
                                JsonValue::array([JsonValue::string("2026-07-28")]),
                            ),
                            (
                                "capabilities",
                                JsonValue::object([("tools", mcp::empty_object())]),
                            ),
                        ]),
                    )
                    .to_compact_string();
                    write_test_response(&mut stream, "200 OK", &resp, false);
                }
                "tools/call" => {
                    assert!(head.contains("MCP-Protocol-Version: 2026-07-28"), "{head}");
                    assert!(head.contains("Mcp-Method: tools/call"), "{head}");
                    let raw_name_header = head
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.eq_ignore_ascii_case("mcp-name").then(|| v.trim())
                        })
                        .expect("Mcp-Name header must be present for tools/call");
                    assert!(
                        raw_name_header.starts_with(mcp::BASE64_SENTINEL_PREFIX),
                        "non-ASCII tool name must use Base64 sentinel: {raw_name_header}"
                    );
                    assert_eq!(
                        mcp::decode_mcp_header_value(raw_name_header).unwrap(),
                        "café_tool"
                    );
                    let resp = mcp::result(
                        id,
                        JsonValue::object([
                            ("resultType", JsonValue::string("complete")),
                            (
                                "content",
                                JsonValue::array([JsonValue::object([
                                    ("type", JsonValue::string("text")),
                                    ("text", JsonValue::string("stateless-ok")),
                                ])]),
                            ),
                            ("isError", JsonValue::bool(false)),
                        ]),
                    )
                    .to_compact_string();
                    write_test_response(&mut stream, "200 OK", &resp, false);
                }
                other => panic!("unexpected stateless upstream method: {other}"),
            }
        }
        (seen_methods, seen_delete)
    });

    let calls = [super::UpstreamToolCall {
        tool: "café_tool".to_string(),
        arguments: mcp::empty_object(),
    }];
    let results =
        super::run_http_tool_calls(&test_http_server(port), &calls, Duration::from_secs(3))
            .expect("stateless 2026-07-28 upstream call should succeed");
    assert_eq!(results.len(), 1);
    let content = json_helpers::value_at_path(&results[0], &["upstreamResult", "content"])
        .and_then(JsonValue::as_array)
        .expect("upstreamResult.content array");
    assert_eq!(
        json_helpers::string_at_path(&content[0], &["text"]),
        Some("stateless-ok")
    );
    let (seen_methods, seen_delete) = handle.join().unwrap();
    assert_eq!(
        seen_methods,
        vec![
            "initialize".to_string(),
            "server/discover".to_string(),
            "tools/call".to_string()
        ]
    );
    assert!(
        !seen_delete,
        "stateless 2026-07-28 upstream client must never issue DELETE"
    );
}
