use super::process_config::manager_data_path;
#[cfg(unix)]
use super::stdio_runtime::spawn_stdio_server;
use super::*;
use std::fs;
use std::io::{Read, Write};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct ScopedEnvRemoval {
    _lock: std::sync::MutexGuard<'static, ()>,
    values: Vec<(&'static str, Option<std::ffi::OsString>)>,
}

impl ScopedEnvRemoval {
    fn new(names: &[&'static str]) -> Self {
        let lock = crate::resources::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let values = names
            .iter()
            .map(|name| {
                let value = std::env::var_os(name);
                std::env::remove_var(name);
                (*name, value)
            })
            .collect();
        Self {
            _lock: lock,
            values,
        }
    }
}

impl Drop for ScopedEnvRemoval {
    fn drop(&mut self) {
        for (name, value) in self.values.drain(..) {
            if let Some(value) = value {
                std::env::set_var(name, value);
            } else {
                std::env::remove_var(name);
            }
        }
    }
}

fn temp_root() -> PathBuf {
    let unique = format!(
        "mcpace-upstream-test-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let path = env::temp_dir().join(unique);
    fs::create_dir_all(&path).unwrap();
    path
}

fn write_pool_concurrency_server_config(root: &std::path::Path) -> PathBuf {
    let script = root.join("upstream-pool-concurrency.js");
    fs::write(
        &script,
        r#"
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const root = process.argv[2];
const startedPath = path.join(root, 'started-pids.txt');
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const rl = readline.createInterface({ input: process.stdin });
let remembered = null;

function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send(message.id, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'pool-probe', version: '0.1.0' } });
  } else if (message.method === 'tools/list') {
    send(message.id, { tools: [
      { name: 'block', inputSchema: { type: 'object', properties: { gate: { type: 'string' } }, required: ['gate'] } },
      { name: 'remember', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } },
      { name: 'recall', inputSchema: { type: 'object' } }
    ] });
  } else if (message.method === 'tools/call') {
    if (message.params.name === 'remember') {
      remembered = message.params.arguments.value;
      send(message.id, { content: [{ type: 'text', text: remembered }], isError: false, pid: process.pid });
      return;
    }
    if (message.params.name === 'recall') {
      send(message.id, { content: [{ type: 'text', text: remembered === null ? '<empty>' : remembered }], isError: false, pid: process.pid });
      return;
    }
    fs.appendFileSync(startedPath, `${process.pid}\n`);
    const gatePath = path.join(root, String(message.params.arguments.gate));
    while (!fs.existsSync(gatePath)) Atomics.wait(sleeper, 0, 0, 20);
    send(message.id, { content: [{ type: 'text', text: 'ok' }], isError: false, pid: process.pid });
  }
});
"#,
    )
    .unwrap();
    let escaped_script = script
        .display()
        .to_string()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    let escaped_root = root
        .display()
        .to_string()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    fs::write(
        root.join("mcp_settings.json"),
        format!(
            r#"{{
  "mcpServers": {{
    "pool-probe": {{
      "enabled": true,
      "type": "stdio",
      "command": "node",
      "args": ["{escaped_script}", "{escaped_root}"],
      "execution": {{
        "mode": "pool",
        "affinity": [],
        "maxWorkers": 2,
        "maxInFlightPerWorker": 1,
        "queueTimeoutMs": 5000
      }}
    }},
    "isolated-probe": {{
      "enabled": true,
      "type": "stdio",
      "command": "node",
      "args": ["{escaped_script}", "{escaped_root}"],
      "execution": {{
        "mode": "session-isolated",
        "affinity": ["client", "chat"],
        "maxWorkers": 1,
        "maxInFlightPerWorker": 1,
        "queueTimeoutMs": 5000
      }}
    }},
    "project-probe": {{
      "enabled": true,
      "type": "stdio",
      "command": "node",
      "args": ["{escaped_script}", "{escaped_root}"],
      "execution": {{
        "mode": "project-isolated",
        "affinity": ["project"],
        "maxWorkers": 1,
        "maxInFlightPerWorker": 1,
        "queueTimeoutMs": 5000
      }}
    }}
  }}
}}"#,
        ),
    )
    .unwrap();
    fs::write(
        root.join("mcpace.config.json"),
        r#"{
  "version": "0.3.5",
  "client": { "keyName": "MCPace" },
  "profiles": {
    "runtime": {
      "default": "safe",
      "profiles": { "safe": { "description": "Safe", "serverOverrides": { "pool-probe": true, "isolated-probe": true, "project-probe": true } } }
    }
  },
  "servers": {
    "pool-probe": {
      "execution": {
        "mode": "pool",
        "affinity": [],
        "maxWorkers": 2,
        "maxInFlightPerWorker": 1,
        "queueTimeoutMs": 5000
      }
    },
    "isolated-probe": {
      "execution": {
        "mode": "session-isolated",
        "affinity": ["client", "chat"],
        "maxWorkers": 1,
        "maxInFlightPerWorker": 1,
        "queueTimeoutMs": 5000
      }
    },
    "project-probe": {
      "execution": {
        "mode": "project-isolated",
        "affinity": ["project"],
        "maxWorkers": 1,
        "maxInFlightPerWorker": 1,
        "queueTimeoutMs": 5000
      }
    }
  }
}"#,
    )
    .unwrap();
    script
}

fn wait_for_started_pids(path: &std::path::Path, count: usize, timeout: Duration) -> Vec<u32> {
    let deadline = Instant::now() + timeout;
    loop {
        let pids = fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.trim().parse::<u32>().ok())
            .collect::<Vec<_>>();
        if pids.len() >= count || Instant::now() >= deadline {
            return pids;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn write_exiting_upstream_server_config(root: &std::path::Path) -> PathBuf {
    let script = root.join("upstream-exit-probe.js");
    fs::write(
        &script,
        r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });

function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send(message.id, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'exit-probe', version: '0.1.0' } });
  } else if (message.method === 'tools/list') {
    if (message.params && message.params.cursor === 'page-two') {
      send(message.id, {
        tools: [{ name: 'second', inputSchema: { type: 'object' } }],
      });
    } else {
      send(message.id, {
        tools: [
          { name: 'ping', inputSchema: { type: 'object' } },
          { name: 'invalid', inputSchema: { type: 'object' } },
        ],
        nextCursor: 'page-two',
      });
    }
  } else if (message.method === 'tools/call') {
    if (message.params && message.params.name === 'invalid') {
      send(message.id, {});
    } else {
      send(message.id, { content: [{ type: 'text', text: 'ok' }], isError: false });
    }
  }
});
"#,
    )
    .unwrap();
    fs::write(
        root.join("mcp_settings.json"),
        format!(
            r#"{{
  "mcpServers": {{
    "exit-probe": {{
      "enabled": true,
      "type": "stdio",
      "command": "node",
      "args": ["{}"],
      "execution": {{
        "mode": "session-isolated",
        "affinity": ["client", "chat"],
        "maxWorkers": 1,
        "idleTtlMs": 1000
      }}
    }}
  }}
}}"#,
            script
                .display()
                .to_string()
                .replace('\\', "\\\\")
                .replace('\"', "\\\"")
        ),
    )
    .unwrap();
    fs::write(
        root.join("mcpace.config.json"),
        r#"{
  "version": "0.3.5",
  "client": {
    "keyName": "MCPace"
  },
  "profiles": {
    "runtime": {
      "default": "safe",
      "profiles": {
        "safe": { "description": "Safe", "serverOverrides": { "exit-probe": true } }
      }
    }
  },
  "servers": {
    "exit-probe": {
      "execution": {
        "mode": "session-isolated",
        "affinity": ["client", "chat"],
        "maxWorkers": 1,
        "idleTtlMs": 1000
      }
    }
  }
}"#,
    )
    .unwrap();
    script
}

#[test]
fn config_declared_sensitive_tools_require_explicit_policy_flags() {
    let server = UpstreamServerConfig {
        name: "custom-desktop".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("tool".to_string()),
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: None,
        url: None,
        timeout_ms: DEFAULT_TIMEOUT_MS,
        execution: ExecutionPolicy::default(),
        tool_policies: vec![
            ToolRiskPolicy {
                tools: vec!["Screenshot".to_string(), "Snapshot".to_string()],
                risk_class: Some("desktop-observation".to_string()),
                allow_argument: Some("allowDesktopObservation".to_string()),
                description: None,
            },
            ToolRiskPolicy {
                tools: vec!["Type".to_string(), "Shortcut".to_string()],
                risk_class: Some("desktop-control".to_string()),
                allow_argument: Some("allowDesktopControl".to_string()),
                description: None,
            },
            ToolRiskPolicy {
                tools: vec!["Power*".to_string()],
                risk_class: Some("system-control".to_string()),
                allow_argument: Some("allowSystemControl".to_string()),
                description: None,
            },
        ],
    };
    let ungated_server = UpstreamServerConfig {
        name: "ungated".to_string(),
        tool_policies: Vec::new(),
        ..server.clone()
    };

    assert!(validate_upstream_tool_policy(&server, "Wait", None).is_ok());
    assert!(validate_upstream_tool_policy(&ungated_server, "Type", None).is_ok());

    let blocked_screenshot = validate_upstream_tool_policy(&server, "Screenshot", None)
        .expect_err("screenshot should require observation opt-in");
    assert!(blocked_screenshot.contains("allowDesktopObservation=true"));
    assert!(blocked_screenshot.contains("desktop-observation"));

    let blocked_type = validate_upstream_tool_policy(&server, "Type", None)
        .expect_err("type should require desktop-control opt-in");
    assert!(blocked_type.contains("allowDesktopControl=true"));

    let blocked_powershell = validate_upstream_tool_policy(&server, "PowerShell", None)
        .expect_err("powershell should require system-control opt-in");
    assert!(blocked_powershell.contains("allowSystemControl=true"));

    let mut observation_args = BTreeSet::new();
    observation_args.insert("allowDesktopObservation".to_string());
    let observation = UpstreamLeaseContext {
        allow_arguments: observation_args,
        ..Default::default()
    };
    assert!(validate_upstream_tool_policy(&server, "Snapshot", Some(&observation)).is_ok());
    assert!(validate_upstream_tool_policy(&server, "Screenshot", Some(&observation)).is_ok());

    let mut desktop_risks = BTreeSet::new();
    desktop_risks.insert("desktop-control".to_string());
    let desktop_control = UpstreamLeaseContext {
        allowed_tool_risk_classes: desktop_risks,
        ..Default::default()
    };
    assert!(validate_upstream_tool_policy(&server, "Type", Some(&desktop_control)).is_ok());
    assert!(validate_upstream_tool_policy(&server, "Shortcut", Some(&desktop_control)).is_ok());

    let mut system_args = BTreeSet::new();
    system_args.insert("allowSystemControl".to_string());
    let system_control = UpstreamLeaseContext {
        allow_arguments: system_args,
        ..Default::default()
    };
    assert!(validate_upstream_tool_policy(&server, "PowerShell", Some(&system_control)).is_ok());

    let batch = [UpstreamToolCall {
        tool: "Type".to_string(),
        arguments: mcp::empty_object(),
    }];
    assert!(validate_upstream_batch_tool_policy(&server, &batch, None).is_err());
    assert!(validate_upstream_batch_tool_policy(&server, &batch, Some(&desktop_control)).is_ok());
}

#[test]
fn allow_policy_argument_collectors_normalize_shared_bridge_inputs() {
    let args = parse_str(
        r#"{
              "allowDesktopObservation": true,
              "allowDesktopControl": false,
              "allowSystemControl": null,
              "allowArguments": [" allowCustomRisk ", "", "allowFilesystemMutation"],
              "allowToolRiskClasses": ["Desktop-Control", " filesystem-mutation ", ""]
            }"#,
    )
    .unwrap();

    let allow_arguments = collect_allow_arguments(&args).unwrap();
    assert!(allow_arguments.contains("allowDesktopObservation"));
    assert!(allow_arguments.contains("allowCustomRisk"));
    assert!(allow_arguments.contains("allowFilesystemMutation"));
    assert!(!allow_arguments.contains("allowDesktopControl"));
    assert!(!allow_arguments.contains("allowSystemControl"));
    assert!(!allow_arguments.contains("allowToolRiskClasses"));

    let risk_classes = collect_allowed_tool_risk_classes(&args).unwrap();
    assert_eq!(
        risk_classes,
        BTreeSet::from([
            "desktop-control".to_string(),
            "filesystem-mutation".to_string()
        ])
    );

    let bad_allow = parse_str(r#"{"allowArguments":[true]}"#).unwrap();
    assert_eq!(
        collect_allow_arguments(&bad_allow).unwrap_err(),
        "allowArguments must be an array of strings"
    );

    let bad_risk = parse_str(r#"{"allowToolRiskClasses":["ok", 1]}"#).unwrap();
    assert_eq!(
        collect_allowed_tool_risk_classes(&bad_risk).unwrap_err(),
        "allowToolRiskClasses must be an array of strings"
    );
}

#[test]
fn stdio_request_write_obeys_deadline_when_child_stops_reading() {
    if std::process::Command::new("node")
        .arg("-v")
        .output()
        .is_err()
    {
        eprintln!("skipping blocked stdin regression because node is unavailable");
        return;
    }

    let root = temp_root();
    let script = root.join("blocked-stdin-server.js");
    fs::write(
        &script,
        r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'blocked-stdin', version: '0.1.0' }
      }
    }) + '\n');
    rl.close();
    process.stdin.pause();
  }
});
setInterval(() => {}, 1000);
"#,
    )
    .unwrap();
    let server = UpstreamServerConfig {
        name: "blocked-stdin".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("node".to_string()),
        args: vec![script.display().to_string()],
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: Some(root.clone()),
        url: None,
        timeout_ms: 2_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };
    let params = JsonValue::object([("blob", JsonValue::string("x".repeat(16 * 1024 * 1024)))]);
    let started = Instant::now();
    let error = run_stdio_request(
        &root,
        &server,
        "tools/call",
        Some(params),
        Duration::from_secs(2),
        None,
    )
    .expect_err("a child that stops reading stdin must time out");
    let elapsed = started.elapsed();

    assert!(
        error.to_string().contains("timed out writing"),
        "unexpected blocked-write error: {error}"
    );
    assert!(
        elapsed < Duration::from_secs(6),
        "blocked stdin exceeded its bounded deadline and cleanup window: {elapsed:?}"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn server_fingerprint_does_not_embed_secret_env_or_header_values() {
    let mut env = BTreeMap::new();
    env.insert("API_TOKEN".to_string(), "secret-value".to_string());
    let mut headers = BTreeMap::new();
    headers.insert(
        "Authorization".to_string(),
        "Bearer header-secret".to_string(),
    );
    let server = UpstreamServerConfig {
        name: "secret-probe".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("node".to_string()),
        args: Vec::new(),
        env,
        headers,
        cwd: None,
        url: None,
        timeout_ms: 1_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };

    let fingerprint = server_fingerprint(&server);

    assert!(fingerprint.contains("API_TOKEN:"));
    assert!(!fingerprint.contains("secret-value"));
    assert!(fingerprint.contains("len12-hash"));
    assert!(fingerprint.contains("Authorization:"));
    assert!(!fingerprint.contains("header-secret"));
}

#[test]
fn env_var_names_accept_codex_local_object_entries_and_skip_remote_entries() {
    let value = parse_str(
        r#"[
              "PLAIN_TOKEN",
              { "name": "LOCAL_OBJECT_TOKEN", "source": "local" },
              { "name": "DEFAULT_LOCAL_TOKEN" },
              { "name": "REMOTE_ONLY_TOKEN", "source": "remote" },
              { "source": "local" },
              ""
            ]"#,
    )
    .unwrap();
    let names = env_var_names_from_array(value.as_array());

    assert_eq!(
        names,
        vec![
            "PLAIN_TOKEN".to_string(),
            "LOCAL_OBJECT_TOKEN".to_string(),
            "DEFAULT_LOCAL_TOKEN".to_string(),
        ]
    );
}

#[test]
fn project_isolated_upstream_keeps_state_within_project_and_never_crosses_projects() {
    let _environment = ScopedEnvRemoval::new(&[
        "MCPACE_MCP_SETTINGS",
        "MCPACE_MCP_SETTINGS_DIRS",
        "MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS",
    ]);
    assert!(
        std::process::Command::new("node")
            .arg("-v")
            .output()
            .is_ok_and(|output| output.status.success()),
        "Node is required for the live project-isolation acceptance test"
    );

    let root = temp_root();
    write_pool_concurrency_server_config(&root);
    let pool = UpstreamSessionPool::with_max_sessions(4);
    let context = |project: Option<&str>, client: &str, session: &str| UpstreamLeaseContext {
        client_id: Some(client.to_string()),
        session_id: Some(session.to_string()),
        project_root: project.map(str::to_string),
        ..Default::default()
    };
    let run = |tool: &str, args: JsonValue, ctx: &UpstreamLeaseContext| {
        call_tool_with_pooled_context(
            &root,
            "project-probe",
            tool,
            &args,
            Some(10_000),
            Some(ctx),
            &pool,
        )
        .unwrap_or_else(|error| panic!("project-probe {tool} failed: {error}"))
    };
    let result_text = |value: &JsonValue| {
        json_helpers::array_at_path(value, &["upstreamResult", "content"])
            .and_then(|items| items.first())
            .and_then(|item| item.get("text"))
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string()
    };
    let pid = |value: &JsonValue| {
        json_helpers::value_at_path(value, &["upstreamResult", "pid"])
            .and_then(JsonValue::as_i64)
            .expect("real upstream PID")
    };

    let missing = call_tool_with_pooled_context(
        &root,
        "project-probe",
        "recall",
        &empty_object(),
        Some(10_000),
        Some(&context(None, "cursor", "chat-a")),
        &pool,
    )
    .expect_err("project-isolated tool must deny requests without project affinity");
    assert!(
        missing.contains("project"),
        "unexpected missing-affinity rejection: {missing}"
    );

    let project_a = context(Some("project-a"), "cursor", "chat-1");
    let project_b = context(Some("project-b"), "cursor", "chat-2");
    let other_client_same_project = context(Some("project-a"), "codex", "chat-3");

    let a_write = run(
        "remember",
        JsonValue::object([("value", JsonValue::string("secret-A"))]),
        &project_a,
    );
    let b_empty = run("recall", empty_object(), &project_b);
    assert_eq!(
        result_text(&b_empty),
        "<empty>",
        "state from A leaked into B"
    );
    assert_ne!(
        pid(&a_write),
        pid(&b_empty),
        "distinct projects must own separate OS worker processes"
    );

    let b_write = run(
        "remember",
        JsonValue::object([("value", JsonValue::string("secret-B"))]),
        &project_b,
    );
    let a_read = run("recall", empty_object(), &other_client_same_project);
    assert_eq!(
        result_text(&a_read),
        "secret-A",
        "same project must reuse its own stateful worker"
    );
    assert_eq!(
        pid(&a_write),
        pid(&a_read),
        "same project unexpectedly received a fresh worker"
    );
    assert_eq!(
        json_helpers::bool_at_path(&a_read, &["sessionPoolHit"]),
        Some(true)
    );
    let b_read = run("recall", empty_object(), &project_b);
    assert_eq!(
        result_text(&b_read),
        "secret-B",
        "state from A replaced B's state"
    );
    assert_eq!(pid(&b_write), pid(&b_read));
    assert_eq!(
        pool.session_count(),
        2,
        "two projects must have exactly two worker sessions"
    );

    // Hold both stateful workers inside actual MCP tools simultaneously.
    // A global scheduler mutex would prevent the second tool from starting.
    // Release the gate even on timeout, before making any assertion, so an
    // unsuccessful test never strands an owned child process.
    let (started, a_block, b_block) = thread::scope(|scope| {
        let a = scope.spawn(|| {
            run(
                "block",
                JsonValue::object([("gate", JsonValue::string("release-project-both"))]),
                &project_a,
            )
        });
        let b = scope.spawn(|| {
            run(
                "block",
                JsonValue::object([("gate", JsonValue::string("release-project-both"))]),
                &project_b,
            )
        });
        let started =
            wait_for_started_pids(&root.join("started-pids.txt"), 2, Duration::from_secs(6));
        fs::write(root.join("release-project-both"), "release").unwrap();
        (started, a.join().unwrap(), b.join().unwrap())
    });
    assert_eq!(
        started.len(),
        2,
        "different projects must enter blocked tools concurrently"
    );
    assert_ne!(started[0], started[1]);
    assert_eq!(pid(&a_block), pid(&a_write));
    assert_eq!(pid(&b_block), pid(&b_write));

    drop(pool);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn pooled_upstream_session_runs_max_workers_without_fragmenting_global_affinity() {
    let _environment = ScopedEnvRemoval::new(&[
        "MCPACE_MCP_SETTINGS",
        "MCPACE_MCP_SETTINGS_DIRS",
        "MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS",
    ]);
    if std::process::Command::new("node")
        .arg("-v")
        .output()
        .is_err()
    {
        eprintln!("skipping pool concurrency smoke test because node is unavailable");
        return;
    }

    let root = temp_root();
    write_pool_concurrency_server_config(&root);
    let pool = std::sync::Arc::new(UpstreamSessionPool::with_max_sessions(4));
    let started_path = root.join("started-pids.txt");

    let spawn_call = |client: &str, session: &str, gate: &str| {
        let root = root.clone();
        let pool = std::sync::Arc::clone(&pool);
        let client = client.to_string();
        let session = session.to_string();
        let gate = gate.to_string();
        thread::spawn(move || {
            let context = UpstreamLeaseContext {
                client_id: Some(client),
                session_id: Some(session),
                ..Default::default()
            };
            call_tool_with_pooled_context(
                &root,
                "pool-probe",
                "block",
                &JsonValue::object([("gate", JsonValue::string(gate))]),
                Some(10_000),
                Some(&context),
                &pool,
            )
            .expect("pooled blocking call")
        })
    };

    let first = spawn_call("client-a", "session-a", "release-first-two");
    let second = spawn_call("client-b", "session-b", "release-first-two");
    let started = wait_for_started_pids(&started_path, 2, Duration::from_secs(8));
    assert_eq!(
        started.len(),
        2,
        "two pool workers should enter concurrently"
    );
    assert_ne!(
        started[0], started[1],
        "concurrent stdio work needs distinct child processes"
    );

    let third = spawn_call("client-c", "session-c", "release-third");
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        wait_for_started_pids(&started_path, 2, Duration::from_millis(20)).len(),
        2,
        "a third same-affinity call must wait for the configured two-worker limit"
    );

    fs::write(root.join("release-first-two"), "release").unwrap();
    let first_result = first.join().expect("first call thread");
    let second_result = second.join().expect("second call thread");
    let started = wait_for_started_pids(&started_path, 3, Duration::from_secs(5));
    assert_eq!(
        started.len(),
        3,
        "queued call should start after one worker is released"
    );
    fs::write(root.join("release-third"), "release").unwrap();
    let third_result = third.join().expect("third call thread");

    let result_pid = |value: &JsonValue| {
        json_helpers::value_at_path(value, &["upstreamResult", "pid"])
            .and_then(JsonValue::as_i64)
            .expect("upstream pid") as u32
    };
    let first_pid = result_pid(&first_result);
    let second_pid = result_pid(&second_result);
    let third_pid = result_pid(&third_result);
    assert_ne!(first_pid, second_pid);
    assert!(
        [first_pid, second_pid].contains(&third_pid),
        "queued call should reuse one of the two initialized workers"
    );
    assert_eq!(
        json_helpers::bool_at_path(&first_result, &["sessionPoolHit"]),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(&second_result, &["sessionPoolHit"]),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(&third_result, &["sessionPoolHit"]),
        Some(true)
    );
    assert_eq!(pool.session_count(), 2);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn pooled_upstream_manager_does_not_block_unrelated_affinity_groups() {
    let _environment = ScopedEnvRemoval::new(&[
        "MCPACE_MCP_SETTINGS",
        "MCPACE_MCP_SETTINGS_DIRS",
        "MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS",
    ]);
    if std::process::Command::new("node")
        .arg("-v")
        .output()
        .is_err()
    {
        eprintln!("skipping affinity concurrency smoke test because node is unavailable");
        return;
    }

    let root = temp_root();
    write_pool_concurrency_server_config(&root);
    let pool = std::sync::Arc::new(UpstreamSessionPool::with_max_sessions(4));
    let started_path = root.join("started-pids.txt");

    let spawn_call = |client: &str, session: &str| {
        let root = root.clone();
        let pool = std::sync::Arc::clone(&pool);
        let client = client.to_string();
        let session = session.to_string();
        thread::spawn(move || {
            let context = UpstreamLeaseContext {
                client_id: Some(client),
                session_id: Some(session),
                ..Default::default()
            };
            call_tool_with_pooled_context(
                &root,
                "isolated-probe",
                "block",
                &JsonValue::object([("gate", JsonValue::string("release-isolated"))]),
                Some(10_000),
                Some(&context),
                &pool,
            )
            .expect("isolated blocking call")
        })
    };

    let first = spawn_call("client-a", "session-a");
    let second = spawn_call("client-b", "session-b");
    let started = wait_for_started_pids(&started_path, 2, Duration::from_secs(8));
    assert_eq!(
        started.len(),
        2,
        "distinct canonical affinity groups must not wait behind one manager lock"
    );
    assert_ne!(started[0], started[1]);

    fs::write(root.join("release-isolated"), "release").unwrap();
    let first_result = first.join().expect("first isolated thread");
    let second_result = second.join().expect("second isolated thread");
    assert_eq!(
        json_helpers::bool_at_path(&first_result, &["sessionPoolHit"]),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(&second_result, &["sessionPoolHit"]),
        Some(false)
    );
    assert_eq!(pool.session_count(), 2);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn pooled_upstream_session_recycles_oldest_session_when_capacity_is_reached() {
    let _environment = ScopedEnvRemoval::new(&["MCPACE_MCP_SETTINGS", "MCPACE_MCP_SETTINGS_DIRS"]);

    if std::process::Command::new("node")
        .arg("-v")
        .output()
        .is_err()
    {
        eprintln!("skipping upstream session exit reaping smoke test because node is unavailable");
        return;
    }

    let root = temp_root();
    write_exiting_upstream_server_config(&root);
    let servers = load_servers(&root).expect("load exit-probe server");
    assert_eq!(servers.len(), 1);
    let pool = UpstreamSessionPool::with_max_sessions(1);
    let arguments = JsonValue::object([("payload", JsonValue::string("test"))]);
    let shared_context = UpstreamLeaseContext {
        session_id: Some("shared-session".to_string()),
        ..Default::default()
    };
    let another_context = UpstreamLeaseContext {
        session_id: Some("alternate-session".to_string()),
        ..Default::default()
    };

    let first = call_tool_with_pooled_context(
        &root,
        "exit-probe",
        "ping",
        &arguments,
        Some(10_000),
        Some(&shared_context),
        &pool,
    )
    .expect("first pooled tool call");
    assert_eq!(
        json_helpers::bool_at_path(&first, &["sessionPoolHit"]),
        Some(false),
        "first pooled invocation should create a fresh session"
    );
    assert_eq!(
        json_helpers::value_at_path(&first, &["sessionPoolSessionCallCount"])
            .and_then(JsonValue::as_i64),
        Some(1),
        "fresh session should have a single call in its history"
    );
    assert_eq!(
        json_helpers::value_at_path(&first, &["sessionPoolSize"]).and_then(JsonValue::as_i64),
        Some(1),
        "one upstream session should be pooled after first call"
    );

    let second = call_tool_with_pooled_context(
        &root,
        "exit-probe",
        "ping",
        &arguments,
        Some(10_000),
        Some(&another_context),
        &pool,
    )
    .expect("second pooled tool call");
    assert_eq!(
        json_helpers::bool_at_path(&second, &["sessionPoolHit"]),
        Some(false),
        "second pooled invocation with a different context should evict the first shard session"
    );
    assert_eq!(
        json_helpers::value_at_path(&second, &["sessionPoolSessionCallCount"])
            .and_then(JsonValue::as_i64),
        Some(1),
        "freshly evicted/replaced session should start call history at one"
    );
    assert_eq!(
        json_helpers::value_at_path(&second, &["sessionPoolSize"]).and_then(JsonValue::as_i64),
        Some(1),
        "pool should remain within max size after eviction"
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn pooled_upstream_session_honors_configured_idle_ttl() {
    let _environment = ScopedEnvRemoval::new(&["MCPACE_MCP_SETTINGS", "MCPACE_MCP_SETTINGS_DIRS"]);
    if std::process::Command::new("node")
        .arg("-v")
        .output()
        .is_err()
    {
        eprintln!("skipping upstream idle TTL smoke test because node is unavailable");
        return;
    }

    let root = temp_root();
    write_exiting_upstream_server_config(&root);
    let pool = UpstreamSessionPool::with_max_sessions(1);
    let result = call_tool_with_pooled_context(
        &root,
        "exit-probe",
        "ping",
        &JsonValue::object([("payload", JsonValue::string("ttl"))]),
        Some(10_000),
        Some(&UpstreamLeaseContext {
            session_id: Some("ttl-session".to_string()),
            ..Default::default()
        }),
        &pool,
    )
    .expect("pooled tool call");
    assert_eq!(
        json_helpers::value_at_path(&result, &["sessionPoolIdleTtlMs"]).and_then(JsonValue::as_i64),
        Some(1_000)
    );
    assert_eq!(pool.idle_ttl_ms(), 1_000);
    assert_eq!(pool.session_count(), 1);

    thread::sleep(Duration::from_millis(1_200));
    assert_eq!(pool.purge_idle_and_exited(), 1);
    assert_eq!(pool.session_count(), 0);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn pooled_single_call_invalid_result_evicts_worker_before_reuse() {
    let _environment = ScopedEnvRemoval::new(&[
        "MCPACE_MCP_SETTINGS",
        "MCPACE_MCP_SETTINGS_DIRS",
        "MCPACE_ALLOW_UNKNOWN_UPSTREAM_TOOLS",
    ]);
    if std::process::Command::new("node")
        .arg("-v")
        .output()
        .is_err()
    {
        eprintln!("skipping invalid pooled result smoke test because node is unavailable");
        return;
    }

    let root = temp_root();
    write_exiting_upstream_server_config(&root);
    let pool = UpstreamSessionPool::with_max_sessions(1);
    let context = UpstreamLeaseContext {
        session_id: Some("invalid-result-session".to_string()),
        ..Default::default()
    };
    let invalid = call_tool_with_pooled_context(
        &root,
        "exit-probe",
        "invalid",
        &empty_object(),
        Some(10_000),
        Some(&context),
        &pool,
    )
    .expect_err("structurally invalid pooled result must fail");
    assert!(invalid.contains("content"), "unexpected error: {invalid}");
    assert_eq!(
        pool.session_count(),
        0,
        "invalid result must evict the checked-out worker"
    );

    let valid = call_tool_with_pooled_context(
        &root,
        "exit-probe",
        "ping",
        &empty_object(),
        Some(10_000),
        Some(&context),
        &pool,
    )
    .expect("fresh worker should handle the next valid call");
    assert_eq!(
        json_helpers::bool_at_path(&valid, &["sessionPoolHit"]),
        Some(false),
        "the valid retry must not reuse the invalid worker"
    );
    assert_eq!(pool.session_count(), 1);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn stderr_suffix_redacts_sensitive_diagnostics_without_removing_context() {
    let (tx, rx) = mpsc::channel();
    tx.send(
        "startup failed TOKEN = abc123 Authorization: Bearer bearer-secret workspace=/tmp/work"
            .to_string(),
    )
    .unwrap();
    drop(tx);

    let suffix = stderr_suffix(&rx);

    assert!(suffix.contains("startup failed"));
    assert!(suffix.contains("workspace=/tmp/work"));
    assert!(suffix.contains(DIAGNOSTIC_REDACTION));
    assert!(!suffix.contains("abc123"));
    assert!(!suffix.contains("bearer-secret"));
}

#[test]
fn stderr_suffix_bounds_diagnostic_line_count_and_length() {
    let (tx, rx) = mpsc::channel();
    for index in 0..8 {
        tx.send(format!("line-{index}: {}", "x".repeat(512)))
            .unwrap();
    }
    drop(tx);

    let suffix = stderr_suffix(&rx);

    assert!(suffix.contains("line-0"));
    assert!(suffix.contains("line-5"));
    assert!(!suffix.contains("line-6"));
    assert!(suffix.contains("<truncated>"));
    assert!(suffix.len() < 2_400);
}

#[cfg(unix)]
#[test]
fn spawn_stdio_server_does_not_forward_unspecified_parent_environment() {
    let _environment = ScopedEnvRemoval::new(&[
        "MCPACE_PARENT_SECRET_DO_NOT_FORWARD",
        "MCPACE_ALLOWED_TOKEN_TEST",
    ]);
    let root = temp_root();
    env::set_var("MCPACE_PARENT_SECRET_DO_NOT_FORWARD", "secret-value");
    env::set_var("MCPACE_ALLOWED_TOKEN_TEST", "allowed-value");
    let mut explicit_env = BTreeMap::new();
    explicit_env.insert("EXPLICIT_TOKEN".to_string(), "explicit-value".to_string());
    explicit_env.insert(
        "MCPACE_ALLOWED_TOKEN_TEST".to_string(),
        env::var("MCPACE_ALLOWED_TOKEN_TEST").unwrap(),
    );
    let server = UpstreamServerConfig {
            name: "env-probe".to_string(),
            enabled: true,
            disabled_reason: None,
            source_type: "stdio".to_string(),
            command: Some("sh".to_string()),
            args: vec![
                "-c".to_string(),
                r#"printf '%s|%s|%s|%s\n' "$MCPACE_PARENT_SECRET_DO_NOT_FORWARD" "$MCPACE_ALLOWED_TOKEN_TEST" "$EXPLICIT_TOKEN" "$MCPACE_PRIMARY_WORKSPACE""#.to_string(),
            ],
            env: explicit_env,
            headers: BTreeMap::new(),
            cwd: None,
            url: None,
            timeout_ms: 1_000,
            execution: ExecutionPolicy::default(),
            tool_policies: Vec::new(),
        };

    let running = spawn_stdio_server(&root, &server).expect("spawn env probe");
    let line = match running
        .stdout_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("env probe output")
    {
        super::stdio_runtime::StdioOutput::Line(line) => line,
        super::stdio_runtime::StdioOutput::Error(error) => {
            panic!("env probe output error: {error}")
        }
    };
    let fields = line.split('|').collect::<Vec<_>>();

    assert_eq!(fields[0], "");
    assert_eq!(fields[1], "allowed-value");
    assert_eq!(fields[2], "explicit-value");
    assert!(fields[3].contains(&root.display().to_string()));

    env::remove_var("MCPACE_PARENT_SECRET_DO_NOT_FORWARD");
    env::remove_var("MCPACE_ALLOWED_TOKEN_TEST");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn load_servers_attaches_declarative_tool_policies_from_project_config() {
    let root = temp_root();
    fs::write(
        root.join("mcp_settings.json"),
        r#"{
  "mcpServers": {
    "custom": { "enabled": true, "type": "stdio", "command": "node", "args": ["server.js"] }
  }
}"#,
    )
    .unwrap();
    fs::write(
        root.join("mcpace.config.json"),
        r#"{
  "servers": {
    "custom": {
      "toolPolicies": [
        {
          "riskClass": "custom-risk",
          "allowArgument": "allowCustomRisk",
          "tools": ["danger_*"]
        }
      ]
    }
  }
}"#,
    )
    .unwrap();

    let servers = load_servers(&root).expect("servers");
    let server = servers.get("custom").expect("custom server");

    let blocked = validate_upstream_tool_policy(server, "danger_write", None)
        .expect_err("config policy should block matching tool");
    assert!(blocked.contains("custom-risk"));
    assert!(blocked.contains("allowCustomRisk=true"));

    let mut allowed_risks = BTreeSet::new();
    allowed_risks.insert("custom-risk".to_string());
    let context = UpstreamLeaseContext {
        allowed_tool_risk_classes: allowed_risks,
        ..Default::default()
    };
    assert!(validate_upstream_tool_policy(server, "danger_write", Some(&context)).is_ok());
    assert!(validate_upstream_tool_policy(server, "safe_read", None).is_ok());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn load_servers_applies_profile_and_platform_policy_from_project_config() {
    let root = temp_root();
    let unsupported_platform = if current_platform_alias() == "windows" {
        "linux"
    } else {
        "windows"
    };
    fs::write(
            root.join("mcp_settings.json"),
            r#"{
  "mcpServers": {
    "profile-blocked": { "enabled": true, "type": "stdio", "command": "node", "args": ["server.js"] },
    "platform-blocked": { "enabled": true, "type": "stdio", "command": "node", "args": ["server.js"] }
  }
}"#,
        )
        .unwrap();
    fs::write(
        root.join("mcpace.config.json"),
        format!(
            r#"{{
  "profiles": {{
    "runtime": {{
      "default": "safe",
      "profiles": {{
        "safe": {{ "serverOverrides": {{}} }}
      }}
    }}
  }},
  "servers": {{
    "profile-blocked": {{ "required": false, "defaultEnabled": false }},
    "platform-blocked": {{ "required": false, "defaultEnabled": true, "platforms": ["{}"] }}
  }}
}}"#,
            unsupported_platform
        ),
    )
    .unwrap();

    let servers = load_servers(&root).expect("servers");
    let profile_blocked = servers.get("profile-blocked").expect("profile-blocked");
    assert!(!profile_blocked.enabled);
    assert!(profile_blocked
        .disabled_reason
        .as_deref()
        .unwrap_or_default()
        .contains("runtime profile"));

    let platform_blocked = servers.get("platform-blocked").expect("platform-blocked");
    assert!(!platform_blocked.enabled);
    assert!(platform_blocked
        .disabled_reason
        .as_deref()
        .unwrap_or_default()
        .contains("current platform"));

    let error = ensure_callable_stdio(&root, platform_blocked).expect_err("platform disabled");
    assert!(error.contains("disabled"));
    assert!(error.contains("current platform"));

    let _ = fs::remove_dir_all(root);
}

#[test]
fn server_runtime_callable_blocks_missing_cwd_before_spawn() {
    let root = temp_root();
    let missing_cwd = root.join("missing-workspace");
    let server = UpstreamServerConfig {
        name: "missing-cwd-probe".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("node".to_string()),
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: Some(missing_cwd.clone()),
        url: None,
        timeout_ms: 1_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };

    let (callable, resolved, error) = server_runtime_callable(&root, &server);

    assert!(!callable);
    assert!(resolved.is_none());
    let error = error.expect("missing cwd error");
    assert!(error.contains("configured cwd"));
    assert!(error.contains(&missing_cwd.display().to_string()));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn relative_stdio_command_paths_resolve_against_configured_cwd() {
    let root = temp_root();
    let workspace = root.join("workspace");
    let bin_dir = workspace.join("bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let executable = bin_dir.join("server-probe");
    fs::write(&executable, "#!/bin/sh\n").unwrap();

    let resolved = resolve_command_for_cwd("./bin/server-probe", &workspace)
        .expect("resolve relative command from cwd");

    assert_eq!(resolved, executable.canonicalize().unwrap());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn bare_launch_manager_commands_spawn_by_basename() {
    let resolved = if cfg!(windows) {
        PathBuf::from(r"C:\tools\bunx.exe")
    } else {
        PathBuf::from("/usr/local/bin/bunx")
    };
    assert_eq!(
        spawn_program_for_command("bunx", &resolved),
        PathBuf::from(resolved.file_name().unwrap())
    );
    #[cfg(windows)]
    assert_eq!(
        spawn_program_for_command("bunx", &PathBuf::from(r"C:\tools\bunx.EXE")),
        PathBuf::from("bunx.exe")
    );
    assert_eq!(
        spawn_program_for_command("./bin/server", &resolved),
        resolved
    );
}

#[test]
fn load_servers_accepts_source_only_standard_mcp_shape() {
    let _environment = ScopedEnvRemoval::new(&["MCPACE_TEST_FORWARDED_ENV"]);
    let root = temp_root();
    fs::create_dir_all(root.join("workspace")).unwrap();
    env::set_var("MCPACE_TEST_FORWARDED_ENV", "forwarded-value");
    fs::write(
        root.join("mcp_settings.json"),
        r#"{
  "mcpServers": {
    "Server From Settings": {
      "command": "node",
      "args": ["${MCPACE_TEST_ARG:-fallback-arg}"],
      "cwd": "${MCPACE_PRIMARY_WORKSPACE}/workspace",
      "env": { "STATIC_ROOT": "${MCPACE_PRIMARY_WORKSPACE}" },
      "env_vars": ["MCPACE_TEST_FORWARDED_ENV"]
    }
  }
}"#,
    )
    .unwrap();

    let servers = load_servers(&root).expect("source-only server config");
    let server = servers
        .get("Server From Settings")
        .expect("server from settings");
    assert!(server.enabled);
    assert_eq!(server.source_type, "stdio");
    assert_eq!(server.command.as_deref(), Some("node"));
    assert_eq!(server.args, vec!["fallback-arg".to_string()]);
    assert_eq!(
        server
            .env
            .get("MCPACE_TEST_FORWARDED_ENV")
            .map(String::as_str),
        Some("forwarded-value")
    );
    assert!(server
        .env
        .get("STATIC_ROOT")
        .map(|value| value.contains(&root.display().to_string()))
        .unwrap_or(false));
    assert!(server.cwd.as_ref().unwrap().ends_with("workspace"));

    env::remove_var("MCPACE_TEST_FORWARDED_ENV");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn load_servers_normalizes_public_sse_legacy_type_to_internal_runtime_type() {
    let root = temp_root();
    fs::write(
        root.join("mcp_settings.json"),
        r#"{
  "mcpServers": {
    "Remote SSE": {
      "enabled": true,
      "type": "sse-legacy",
      "url": "http://127.0.0.1:39023/sse"
    }
  }
}"#,
    )
    .unwrap();

    let servers = load_servers(&root).expect("sse legacy source config");
    let server = servers.get("Remote SSE").expect("remote SSE server");
    assert_eq!(server.source_type, "legacy-sse");

    let _ = fs::remove_dir_all(root);
}

#[test]
fn expands_workspace_and_fallback_placeholders() {
    let root = PathBuf::from(r"C:\workspace\project");
    let expanded = expand_template(
        "${MCPACE_PRIMARY_WORKSPACE}|${MCPACE_MANAGER_DATA}|${MISSING_TEST_ENV:-fallback}",
        &root,
    );
    assert!(expanded.contains(r"C:\workspace\project"));
    assert!(expanded.contains(&manager_data_path(&root).display().to_string()));
    assert!(expanded.ends_with("fallback"));
}

#[test]
fn child_process_paths_strip_windows_extended_prefixes() {
    let drive_root = PathBuf::from(r"\\?\C:\workspace\project");
    assert_eq!(
        expand_template("${MCPACE_PRIMARY_WORKSPACE}", &drive_root),
        r"C:\workspace\project"
    );

    let unc_root = PathBuf::from(r"\\?\UNC\server\share\project");
    assert_eq!(
        expand_template("${MCPACE_PRIMARY_WORKSPACE}", &unc_root),
        r"\\server\share\project"
    );
}

#[test]
fn inventory_marks_stdio_and_plain_http_callable() {
    let root = temp_root();
    let command = std::env::current_exe()
        .unwrap()
        .display()
        .to_string()
        .replace('\\', "\\\\");
    fs::write(
            root.join("mcp_settings.json"),
            r#"{
  "mcpServers": {
    "local-memory": { "enabled": true, "type": "stdio", "command": "__COMMAND__", "args": ["-y", "server"] },
    "remote-demo": { "enabled": true, "type": "http", "url": "http://127.0.0.1:39022/mcp" },
    "off": { "enabled": false, "type": "stdio", "command": "uvx", "args": [] }
  }
}"#
            .replace("__COMMAND__", &command),
        )
        .unwrap();

    let inventory = configured_inventory(&root).expect("inventory");
    let servers = json_helpers::array_at_path(&inventory, &["servers"]).unwrap();
    let memory = servers
        .iter()
        .find(|item| json_helpers::string_at_path(item, &["name"]) == Some("local-memory"))
        .unwrap();
    let remote = servers
        .iter()
        .find(|item| json_helpers::string_at_path(item, &["name"]) == Some("remote-demo"))
        .unwrap();
    let memory_status = json_helpers::string_at_path(memory, &["status"]).unwrap_or("<none>");
    let memory_reason = json_helpers::string_at_path(memory, &["reason"]).unwrap_or("<none>");
    assert_eq!(
        memory_status, "callable-stdio",
        "status={}, reason={}",
        memory_status, memory_reason
    );
    assert_eq!(
        json_helpers::string_at_path(remote, &["status"]),
        Some("callable-http")
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn plain_http_upstream_lists_and_calls_tools() {
    let _local_server_guard = crate::LOCAL_SERVER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = temp_root();
    let listener = crate::bind_loopback_test_listener();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let server_stop = std::sync::Arc::clone(&stop);
    let handle = thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        let mut handled = 0usize;
        while handled < 14
            && std::time::Instant::now() < deadline
            && !server_stop.load(std::sync::atomic::Ordering::Acquire)
        {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    handled += 1;
                    serve_mock_http_mcp_request(&mut stream);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        handled
    });

    fs::write(
        root.join("mcp_settings.json"),
        format!(
            r#"{{
  "mcpServers": {{
    "remote": {{ "enabled": true, "type": "http", "url": "http://127.0.0.1:{}/mcp", "headers": {{ "Authorization": "Bearer test-token" }} }}
  }}
}}"#,
            port
        ),
    )
    .unwrap();
    fs::write(root.join("mcpace.config.json"), r#"{ "version": "0.5.9" }"#).unwrap();

    let listed = list_tools(&root, Some("remote"), Some(5_000), true).expect("list HTTP tools");
    assert_eq!(
        json_helpers::value_at_path(&listed, &["toolCount"]).and_then(JsonValue::as_i64),
        Some(2)
    );
    let called =
        call_tool(&root, "remote", "ok", &empty_object(), Some(5_000)).expect("call HTTP tool");
    assert_eq!(json_helpers::bool_at_path(&called, &["ok"]), Some(true));
    let batch = call_tools(
        &root,
        "remote",
        &[
            UpstreamToolCall {
                tool: "ok".to_string(),
                arguments: empty_object(),
            },
            UpstreamToolCall {
                tool: "ok".to_string(),
                arguments: empty_object(),
            },
        ],
        Some(5_000),
    )
    .expect("batch HTTP tools in one MCP session");
    assert_eq!(
        json_helpers::value_at_path(&batch, &["callCount"]).and_then(JsonValue::as_i64),
        Some(2)
    );
    stop.store(true, std::sync::atomic::Ordering::Release);
    let handled = handle.join().unwrap();
    assert!(
        (11..=14).contains(&handled),
        "core HTTP lifecycle requests must complete; session DELETE cleanup remains best-effort: handled {handled}"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn non_pooled_call_uses_one_timeout_budget_for_verification_and_call() {
    let _local_server_guard = crate::LOCAL_SERVER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = temp_root();
    let listener = crate::bind_loopback_test_listener();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let server_stop = std::sync::Arc::clone(&stop);
    let handle = thread::spawn(move || {
        while !server_stop.load(std::sync::atomic::Ordering::Acquire) {
            match listener.accept() {
                Ok((mut stream, _)) => serve_mock_http_mcp_request_with_delays(
                    &mut stream,
                    Duration::from_millis(600),
                    Duration::from_millis(600),
                ),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });

    fs::write(
        root.join("mcp_settings.json"),
        format!(
            r#"{{
  "mcpServers": {{
    "delayed": {{ "enabled": true, "type": "http", "url": "http://127.0.0.1:{}/mcp", "headers": {{ "Authorization": "Bearer test-token" }} }}
  }}
}}"#,
            port
        ),
    )
    .unwrap();
    fs::write(root.join("mcpace.config.json"), r#"{ "version": "0.8.0" }"#).unwrap();

    let started = Instant::now();
    let result = call_tool(&root, "delayed", "ok", &empty_object(), Some(1_000));
    let elapsed = started.elapsed();
    stop.store(true, std::sync::atomic::Ordering::Release);
    let _ = handle.join();

    let error = match result {
        Ok(_) => panic!("verification and tools/call must share one timeout budget"),
        Err(error) => error,
    };
    assert!(
        error.to_ascii_lowercase().contains("timed out")
            || error.to_ascii_lowercase().contains("timeout")
            || error
                .to_ascii_lowercase()
                .contains("connection deadline expired"),
        "unexpected timeout error: {error}"
    );
    assert!(
        elapsed < Duration::from_millis(2_500),
        "one-second upstream budget took {elapsed:?}"
    );
    let _ = fs::remove_dir_all(root);
}

fn serve_mock_http_mcp_request(stream: &mut std::net::TcpStream) {
    serve_mock_http_mcp_request_with_delays(stream, Duration::ZERO, Duration::ZERO);
}

fn serve_mock_http_mcp_request_with_delays(
    stream: &mut std::net::TcpStream,
    tools_list_delay: Duration,
    tools_call_delay: Duration,
) {
    stream
        .set_nonblocking(false)
        .expect("make accepted HTTP fixture stream blocking");
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut raw = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        let Ok(read) = stream.read(&mut buffer) else {
            return;
        };
        if read == 0 {
            return;
        }
        raw.extend_from_slice(&buffer[..read]);
        let text = String::from_utf8_lossy(&raw);
        let Some((headers, body)) = text.split_once("\r\n\r\n") else {
            continue;
        };
        assert!(
            headers
                .lines()
                .any(|line| line.eq_ignore_ascii_case("Authorization: Bearer test-token")),
            "configured HTTP authorization header was not forwarded"
        );
        if headers.starts_with("DELETE ") {
            assert!(
                headers
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case("MCP-Protocol-Version: 2025-03-26")),
                "session cleanup must use the negotiated protocol version"
            );
            let response =
                "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(response.as_bytes());
            return;
        }
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        if body.len() < content_length {
            continue;
        }
        let request = parse_str(&body[..content_length]).unwrap();
        let method = json_helpers::string_at_path(&request, &["method"]).unwrap_or_default();
        let expected_protocol = if method == "initialize" {
            mcp::CURRENT_PROTOCOL_VERSION
        } else {
            "2025-03-26"
        };
        assert!(
            headers.lines().any(|line| line
                .eq_ignore_ascii_case(&format!("MCP-Protocol-Version: {}", expected_protocol))),
            "request for {method} did not use expected protocol version {expected_protocol}"
        );
        let id = json_helpers::value_at_path(&request, &["id"])
            .cloned()
            .unwrap_or(JsonValue::Null);
        let (status, body, extra_header) = match method {
            "initialize" => (
                "200 OK",
                mcp::result(
                    id,
                    JsonValue::object([
                        ("protocolVersion", JsonValue::string("2025-03-26")),
                        (
                            "capabilities",
                            JsonValue::object([("tools", empty_object())]),
                        ),
                        (
                            "serverInfo",
                            JsonValue::object([
                                ("name", JsonValue::string("mock-http")),
                                ("version", JsonValue::string("0.0.0")),
                            ]),
                        ),
                    ]),
                )
                .to_compact_string(),
                "Mcp-Session-Id: sess-test\r\n",
            ),
            "notifications/initialized" => ("202 Accepted", String::new(), ""),
            "tools/list" => {
                thread::sleep(tools_list_delay);
                let cursor = json_helpers::string_at_path(&request, &["params", "cursor"]);
                let tool_name = if cursor == Some("page-two") {
                    "second"
                } else {
                    "ok"
                };
                let mut result = BTreeMap::from([(
                    "tools".to_string(),
                    JsonValue::array([JsonValue::object([
                        ("name", JsonValue::string(tool_name)),
                        ("description", JsonValue::string(tool_name)),
                        (
                            "inputSchema",
                            JsonValue::object([
                                ("type", JsonValue::string("object")),
                                ("properties", empty_object()),
                            ]),
                        ),
                    ])]),
                )]);
                if cursor.is_none() {
                    result.insert("nextCursor".to_string(), JsonValue::string("page-two"));
                }
                (
                    "200 OK",
                    mcp::result(id, JsonValue::Object(result)).to_compact_string(),
                    "",
                )
            }
            "tools/call" => {
                thread::sleep(tools_call_delay);
                (
                    "200 OK",
                    mcp::result(
                        id,
                        JsonValue::object([(
                            "content",
                            JsonValue::array([JsonValue::object([
                                ("type", JsonValue::string("text")),
                                ("text", JsonValue::string("called")),
                            ])]),
                        )]),
                    )
                    .to_compact_string(),
                    "",
                )
            }
            _ => (
                "404 Not Found",
                mcp::error(id, -32601, "not found", None).to_compact_string(),
                "",
            ),
        };
        let response = format!(
            "HTTP/1.1 {}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
            status,
            extra_header,
            body.len(),
            body
        );
        let _ = stream.write_all(response.as_bytes());
        return;
    }
}

#[test]
fn surface_manifest_is_explicit_about_wrapper_projection() {
    let root = temp_root();
    let command = std::env::current_exe()
        .unwrap()
        .display()
        .to_string()
        .replace('\\', "\\\\");
    fs::write(
            root.join("mcp_settings.json"),
            r#"{
  "mcpServers": {
    "local-memory": { "enabled": true, "type": "stdio", "command": "__COMMAND__", "args": ["-y", "server"] }
  }
}"#
            .replace("__COMMAND__", &command),
        )
        .unwrap();

    let manifest = surface_manifest(
        &root,
        "streamable-http",
        vec!["surface_manifest".to_string(), "upstream_call".to_string()],
        false,
        None,
        false,
    )
    .expect("surface manifest");
    assert_eq!(json_helpers::bool_at_path(&manifest, &["ok"]), Some(true));
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &["upstreamTools", "directTopLevelProjection", "enabled"]
        ),
        Some(true)
    );
    assert_eq!(
        json_helpers::value_at_path(&manifest, &["topLevelTools", "count"])
            .and_then(JsonValue::as_i64),
        Some(2)
    );
    assert_eq!(
        json_helpers::bool_at_path(&manifest, &["upstreamTools", "liveCatalogIncluded"]),
        Some(false)
    );
    assert_eq!(
        json_helpers::string_at_path(&manifest, &["configurationModel", "name"]),
        Some("bring-your-own-mcp-servers")
    );
    assert_eq!(
        json_helpers::string_at_path(&manifest, &["configurationModel", "serverSourceOfTruth"]),
        Some("mcp_settings.json.mcpServers")
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &[
                "configurationModel",
                "packagedDefaults",
                "upstreamServersEnabled"
            ]
        ),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &[
                "configurationModel",
                "packagedDefaults",
                "candidateRecommendations"
            ]
        ),
        Some(true)
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &[
                "configurationModel",
                "packagedDefaults",
                "requiresHardcodedServerNames"
            ]
        ),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(&manifest, &["configurationModel", "arbitraryServerNames"]),
        Some(true)
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &["configurationModel", "requiresRecompileForNewServers"]
        ),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &["configurationModel", "installsUpstreamPackages"]
        ),
        Some(false)
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &["configurationModel", "httpUpstreamForwardingImplemented"]
        ),
        Some(true)
    );
    assert_eq!(
        json_helpers::bool_at_path(
            &manifest,
            &["configurationModel", "httpsUpstreamForwardingImplemented"]
        ),
        Some(true)
    );
    assert!(json_helpers::string_at_path(&manifest, &["summary"])
        .unwrap_or_default()
        .contains("disguised as native MCPace tools"));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn inventory_and_probe_report_missing_future_server_commands() {
    let root = temp_root();
    fs::write(
        root.join("mcp_settings.json"),
        r#"{
  "mcpServers": {
    "future-tool": {
      "enabled": true,
      "type": "stdio",
      "command": "definitely-missing-mcpace-test-binary",
      "args": []
    }
  }
}"#,
    )
    .unwrap();

    let inventory = configured_inventory(&root).expect("inventory");
    let servers = json_helpers::array_at_path(&inventory, &["servers"]).unwrap();
    let future = servers
        .iter()
        .find(|item| json_helpers::string_at_path(item, &["name"]) == Some("future-tool"))
        .unwrap();
    assert_eq!(
        json_helpers::bool_at_path(future, &["runtimeCallable"]),
        Some(false)
    );
    assert_eq!(
        json_helpers::string_at_path(future, &["status"]),
        Some("blocked-command-not-found")
    );

    let probe = probe_servers(&root, Some("future-tool"), Some(1_000), false).expect("probe");
    assert_eq!(json_helpers::bool_at_path(&probe, &["ok"]), Some(false));
    assert_eq!(
        json_helpers::value_at_path(&probe, &["failedCount"]).and_then(JsonValue::as_i64),
        Some(1)
    );
    assert_eq!(
        json_helpers::value_at_path(&probe, &["cacheHitCount"]).and_then(JsonValue::as_i64),
        Some(0)
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn buggy_stdio_servers_fail_bounded_without_hiding_a_healthy_peer() {
    let _environment_lock = crate::LOCAL_SERVER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _environment = ScopedEnvRemoval::new(&["MCPACE_MCP_SETTINGS", "MCPACE_MCP_SETTINGS_DIRS"]);
    if std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }
    let root = temp_root();
    let script = root.join("buggy-mcp.js");
    fs::write(
        &script,
        r#"
const readline = require('readline');
const mode = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (mode === 'hang') return;
    if (mode === 'crash') {
      process.stderr.write('startup TOKEN=super-secret\n');
      process.exit(3);
    }
    if (mode === 'malformed-json') {
      process.stdout.write('{not-json\n');
      process.exit(4);
    }
    if (mode === 'wrong-version') {
      send({ jsonrpc: '1.0', id: message.id, result: { protocolVersion: '2025-11-25' } });
      return;
    }
    const protocolVersion = mode === 'unsupported-protocol' ? '2099-01-01' : '2025-11-25';
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: mode, version: '1.0.0' } } });
    return;
  }
  if (message.method === 'tools/list') {
    if (mode === 'missing-tools') {
      send({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (mode === 'duplicate-tools') {
      const tool = { name: 'same', inputSchema: { type: 'object' } };
      send({ jsonrpc: '2.0', id: message.id, result: { tools: [tool, tool] } });
    } else {
      send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'ok', inputSchema: { type: 'object' } }] } });
    }
  }
});
"#,
    )
    .unwrap();
    let script = script
        .display()
        .to_string()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    let modes = [
        "healthy",
        "hang",
        "crash",
        "malformed-json",
        "wrong-version",
        "unsupported-protocol",
        "missing-tools",
        "duplicate-tools",
    ];
    let servers = modes
        .iter()
        .map(|mode| {
            format!(
                r#""{}":{{"enabled":true,"type":"stdio","command":"node","args":["{}","{}"]}}"#,
                mode, script, mode
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    fs::write(
        root.join("mcp_settings.json"),
        format!(r#"{{"mcpServers":{{{servers}}}}}"#),
    )
    .unwrap();

    let started = Instant::now();
    let report = probe_servers(&root, None, Some(5_000), true).expect("bounded buggy probe");
    assert!(
        started.elapsed() < Duration::from_secs(30),
        "buggy probes must remain bounded even on low-core Windows hosts"
    );
    assert_eq!(json_helpers::bool_at_path(&report, &["ok"]), Some(false));
    assert_eq!(
        json_helpers::value_at_path(&report, &["okCount"]).and_then(JsonValue::as_i64),
        Some(1)
    );
    assert_eq!(
        json_helpers::value_at_path(&report, &["failedCount"]).and_then(JsonValue::as_i64),
        Some(7)
    );
    let results = json_helpers::array_at_path(&report, &["results"]).unwrap();
    let healthy = results
        .iter()
        .find(|result| json_helpers::string_at_path(result, &["name"]) == Some("healthy"))
        .unwrap();
    assert_eq!(json_helpers::bool_at_path(healthy, &["ok"]), Some(true));
    let crash = results
        .iter()
        .find(|result| json_helpers::string_at_path(result, &["name"]) == Some("crash"))
        .unwrap();
    let crash_error = json_helpers::string_at_path(crash, &["error"]).unwrap_or_default();
    assert!(crash_error.contains(DIAGNOSTIC_REDACTION));
    assert!(!crash_error.contains("super-secret"));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn probe_reuses_successful_tool_list_cache_for_callable_stdio_servers() {
    let root = temp_root();
    let command = std::env::current_exe()
        .unwrap()
        .display()
        .to_string()
        .replace('\\', "\\\\");
    fs::write(
        root.join("mcp_settings.json"),
        r#"{
  "mcpServers": {
    "cached-probe": { "enabled": true, "type": "stdio", "command": "__COMMAND__", "args": [] }
  }
}"#
        .replace("__COMMAND__", &command),
    )
    .unwrap();
    let servers = load_servers(&root).expect("servers");
    let server = servers.get("cached-probe").unwrap();
    write_cached_tools(
        tool_list_cache_key(&root, server),
        JsonValue::array([JsonValue::object([(
            "name",
            JsonValue::string("cached_probe_tool"),
        )])]),
    );

    let probe =
        probe_servers(&root, Some("cached-probe"), Some(1_000), false).expect("cached probe");

    assert_eq!(json_helpers::bool_at_path(&probe, &["ok"]), Some(true));
    assert_eq!(
        json_helpers::value_at_path(&probe, &["cacheHitCount"]).and_then(JsonValue::as_i64),
        Some(1)
    );
    let results = json_helpers::array_at_path(&probe, &["results"]).unwrap();
    assert_eq!(
        json_helpers::bool_at_path(&results[0], &["cacheHit"]),
        Some(true)
    );
    let tool_names = json_helpers::array_at_path(&results[0], &["toolNames"]).unwrap();
    assert_eq!(tool_names[0].as_str(), Some("cached_probe_tool"));
    let _ = fs::remove_dir_all(root);
}

#[cfg(windows)]
#[test]
fn stdio_request_cleanup_terminates_windows_descendant_processes() {
    if std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }

    let root = temp_root();
    let child_path = root.join("child-mcp.js");
    let launcher_path = root.join("launcher.js");
    let pid_path = root.join("child.pid");

    fs::write(
        &child_path,
        r#"
const fs = require('fs');
const readline = require('readline');
fs.writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'child', version: '0.0.0' } } }));
  } else if (msg.method === 'tools/list') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } }));
  }
});
"#,
    )
    .unwrap();
    fs::write(
        &launcher_path,
        r#"
const { spawn } = require('child_process');
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'inherit', windowsHide: true });
setInterval(() => {}, 1000);
"#,
    )
    .unwrap();

    let server = UpstreamServerConfig {
        name: "windows-tree".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("node".to_string()),
        args: vec![
            launcher_path.display().to_string(),
            child_path.display().to_string(),
            pid_path.display().to_string(),
        ],
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: Some(root.clone()),
        url: None,
        timeout_ms: 5_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };

    let result = run_stdio_request(
        &root,
        &server,
        "tools/list",
        None,
        Duration::from_secs(5),
        None,
    )
    .expect("tools/list through descendant process");
    let tools = json_helpers::array_at_path(&result, &["tools"]).expect("tools");
    assert_eq!(tools.len(), 1);

    let pid = fs::read_to_string(&pid_path)
        .expect("child pid")
        .trim()
        .parse::<u32>()
        .expect("numeric child pid");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while windows_pid_exists(pid) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(
        !windows_pid_exists(pid),
        "descendant node process {} should be killed with the upstream tree",
        pid
    );
    let _ = fs::remove_dir_all(root);
}

#[cfg(windows)]
fn windows_pid_exists(pid: u32) -> bool {
    let output = match std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"])
        .output()
    {
        Ok(value) => value,
        Err(_) => return false,
    };
    String::from_utf8_lossy(&output.stdout).contains(&format!("\"{}\"", pid))
}

#[cfg(unix)]
#[test]
fn stdio_request_cleanup_terminates_unix_descendant_processes() {
    if std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }

    let root = temp_root();
    let child_path = root.join("child-mcp.js");
    let launcher_path = root.join("launcher.js");
    let pid_path = root.join("child.pid");

    fs::write(
        &child_path,
        r#"
const fs = require('fs');
const readline = require('readline');
fs.writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'child', version: '0.0.0' } } }));
  } else if (msg.method === 'tools/list') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } }));
  }
});
"#,
    )
    .unwrap();
    fs::write(
        &launcher_path,
        r#"
const { spawn } = require('child_process');
spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'inherit' });
setInterval(() => {}, 1000);
"#,
    )
    .unwrap();

    let server = UpstreamServerConfig {
        name: "unix-tree".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("node".to_string()),
        args: vec![
            launcher_path.display().to_string(),
            child_path.display().to_string(),
            pid_path.display().to_string(),
        ],
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: Some(root.clone()),
        url: None,
        timeout_ms: 5_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };

    let result = run_stdio_request(
        &root,
        &server,
        "tools/list",
        None,
        Duration::from_secs(5),
        None,
    )
    .expect("tools/list through descendant process");
    let tools = json_helpers::array_at_path(&result, &["tools"]).expect("tools");
    assert_eq!(tools.len(), 1);

    let pid = fs::read_to_string(&pid_path)
        .expect("child pid")
        .trim()
        .parse::<u32>()
        .expect("numeric child pid");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while unix_pid_exists(pid) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(
        !unix_pid_exists(pid),
        "descendant node process {} should be killed with the upstream process group",
        pid
    );
    let _ = fs::remove_dir_all(root);
}

#[cfg(unix)]
fn unix_pid_exists(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    unsafe { kill(pid, 0) == 0 }
}

#[test]
fn catalog_reports_arbitrary_configured_server_names_without_whitelist() {
    let root = temp_root();
    fs::write(
        root.join("mcp_settings.json"),
        r#"{
  "mcpServers": {
    "alpha-telemetry": {
      "enabled": true,
      "type": "stdio",
      "command": "definitely-missing-mcpace-test-binary",
      "args": []
    },
    "zeta-ops": {
      "enabled": false,
      "type": "stdio",
      "command": "also-missing-mcpace-test-binary",
      "args": []
    }
  }
}"#,
    )
    .unwrap();

    let catalog = catalog_tools(&root, None, Some(1_000), false).expect("catalog");
    assert_eq!(
        json_helpers::string_at_path(&catalog, &["mode"]),
        Some("catalog")
    );
    let servers = json_helpers::array_at_path(&catalog, &["servers"]).unwrap();
    assert!(servers
        .iter()
        .any(|item| json_helpers::string_at_path(item, &["name"]) == Some("alpha-telemetry")));
    assert!(servers
        .iter()
        .any(|item| json_helpers::string_at_path(item, &["name"]) == Some("zeta-ops")));

    let selected = catalog_tools(&root, Some("ALPHA-TELEMETRY"), Some(1_000), false)
        .expect("selected catalog");
    let selected_servers = json_helpers::array_at_path(&selected, &["servers"]).unwrap();
    assert_eq!(selected_servers.len(), 1);
    assert_eq!(
        json_helpers::string_at_path(&selected_servers[0], &["name"]),
        Some("alpha-telemetry")
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn bounded_server_task_runner_preserves_input_order() {
    fn server(name: &str) -> UpstreamServerConfig {
        UpstreamServerConfig {
            name: name.to_string(),
            enabled: true,
            disabled_reason: None,
            source_type: "stdio".to_string(),
            command: Some("tool".to_string()),
            args: Vec::new(),
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
            cwd: None,
            url: None,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            execution: ExecutionPolicy::default(),
            tool_policies: Vec::new(),
        }
    }

    let root = temp_root();
    let results = run_server_tasks(
        &root,
        vec![server("zeta"), server("alpha"), server("middle")],
        None,
        |_root, server, _timeout| JsonValue::object([("name", JsonValue::string(&server.name))]),
    );

    let names = results
        .iter()
        .filter_map(|item| json_helpers::string_at_path(item, &["name"]))
        .collect::<Vec<_>>();
    assert_eq!(names, vec!["zeta", "alpha", "middle"]);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn bounded_server_task_runner_reports_worker_panics() {
    fn server(name: &str) -> UpstreamServerConfig {
        UpstreamServerConfig {
            name: name.to_string(),
            enabled: true,
            disabled_reason: None,
            source_type: "stdio".to_string(),
            command: Some("tool".to_string()),
            args: Vec::new(),
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
            cwd: None,
            url: None,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            execution: ExecutionPolicy::default(),
            tool_policies: Vec::new(),
        }
    }

    let root = temp_root();
    let results = run_server_tasks(
        &root,
        vec![server("ok"), server("panic")],
        None,
        |_root, server, _timeout| {
            if server.name == "panic" {
                panic!("intentional task panic");
            }
            JsonValue::object([
                ("name", JsonValue::string(&server.name)),
                ("ok", JsonValue::bool(true)),
            ])
        },
    );

    assert_eq!(json_helpers::bool_at_path(&results[0], &["ok"]), Some(true));
    assert_eq!(
        json_helpers::string_at_path(&results[1], &["name"]),
        Some("panic")
    );
    assert_eq!(
        json_helpers::string_at_path(&results[1], &["status"]),
        Some("worker-panicked")
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn tools_list_pagination_merges_pages_and_rejects_repeated_cursors() {
    let mut pagination = ToolListPagination::new();
    let first = JsonValue::object([
        (
            "tools",
            JsonValue::array([JsonValue::object([
                ("name", JsonValue::string("one")),
                ("inputSchema", empty_object()),
            ])]),
        ),
        ("nextCursor", JsonValue::string("next")),
    ]);
    assert_eq!(
        pagination.add_page("paged", &first).unwrap().as_deref(),
        Some("next")
    );
    let second = JsonValue::object([(
        "tools",
        JsonValue::array([JsonValue::object([
            ("name", JsonValue::string("two")),
            ("inputSchema", empty_object()),
        ])]),
    )]);
    assert_eq!(pagination.add_page("paged", &second).unwrap(), None);
    assert_eq!(
        json_helpers::array_at_path(&pagination.finish(), &["tools"])
            .unwrap()
            .len(),
        2
    );

    let mut repeated = ToolListPagination::new();
    assert!(repeated.add_page("buggy", &first).is_ok());
    assert!(repeated.add_page("buggy", &first).is_err());
}

#[test]
fn buggy_tools_list_shapes_are_rejected_before_caching_or_projection() {
    let server = UpstreamServerConfig {
        name: "buggy-tools".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("node".to_string()),
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: None,
        url: None,
        timeout_ms: 1_000,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };
    let invalid = [
        empty_object(),
        JsonValue::object([("tools", JsonValue::string("not-an-array"))]),
        JsonValue::object([("tools", JsonValue::array([empty_object()]))]),
        JsonValue::object([(
            "tools",
            JsonValue::array([JsonValue::object([(
                "name",
                JsonValue::string("missing-schema"),
            )])]),
        )]),
        JsonValue::object([(
            "tools",
            JsonValue::array([
                JsonValue::object([
                    ("name", JsonValue::string("duplicate")),
                    ("inputSchema", empty_object()),
                ]),
                JsonValue::object([
                    ("name", JsonValue::string("duplicate")),
                    ("inputSchema", empty_object()),
                ]),
            ]),
        )]),
    ];
    for result in invalid {
        assert!(
            super::tool_cache::validate_tools_list_result(&server, &result).is_err(),
            "invalid tools/list result should fail: {}",
            result.to_compact_string()
        );
    }

    let valid = JsonValue::object([(
        "tools",
        JsonValue::array([JsonValue::object([
            ("name", JsonValue::string("ok")),
            ("inputSchema", empty_object()),
        ])]),
    )]);
    assert!(super::tool_cache::validate_tools_list_result(&server, &valid).is_ok());
}

#[test]
fn stdio_output_reader_bounds_lines_and_rejects_non_utf8() {
    let mut valid = std::io::Cursor::new(b"one\r\ntwo\n".to_vec());
    assert_eq!(
        super::stdio_runtime::read_bounded_line(&mut valid, 8).unwrap(),
        Some("one".to_string())
    );
    assert_eq!(
        super::stdio_runtime::read_bounded_line(&mut valid, 8).unwrap(),
        Some("two".to_string())
    );

    let mut oversized = std::io::Cursor::new(b"123456789\n".to_vec());
    assert!(super::stdio_runtime::read_bounded_line(&mut oversized, 8).is_err());
    let mut non_utf8 = std::io::Cursor::new(vec![0xff, b'\n']);
    assert!(super::stdio_runtime::read_bounded_line(&mut non_utf8, 8).is_err());
}

#[test]
fn buggy_tool_call_results_are_not_reported_as_success() {
    assert!(validate_tool_call_result("buggy", "tool", &JsonValue::Null).is_err());
    assert!(validate_tool_call_result("buggy", "tool", &empty_object()).is_err());
    assert!(validate_tool_call_result(
        "buggy",
        "tool",
        &JsonValue::object([
            ("content", JsonValue::array([])),
            ("isError", JsonValue::string("false")),
        ]),
    )
    .is_err());
    assert!(validate_tool_call_result(
        "valid",
        "tool",
        &JsonValue::object([
            ("content", JsonValue::array([])),
            ("isError", JsonValue::bool(true)),
        ]),
    )
    .unwrap());
}

#[test]
fn initialize_protocol_version_is_required_and_supported() {
    assert_eq!(
        negotiated_protocol_version(
            "compatible",
            &JsonValue::object([
                ("protocolVersion", JsonValue::string("2025-03-26")),
                ("capabilities", empty_object()),
                (
                    "serverInfo",
                    JsonValue::object([
                        ("name", JsonValue::string("compatible")),
                        ("version", JsonValue::string("1.0.0")),
                    ]),
                ),
            ]),
        )
        .unwrap(),
        "2025-03-26"
    );
    assert!(negotiated_protocol_version("missing", &empty_object()).is_err());
    assert!(negotiated_protocol_version(
        "missing-capabilities",
        &JsonValue::object([(
            "protocolVersion",
            JsonValue::string(mcp::CURRENT_PROTOCOL_VERSION),
        )]),
    )
    .is_err());
    assert!(negotiated_protocol_version(
        "future",
        &JsonValue::object([("protocolVersion", JsonValue::string("2099-01-01"))]),
    )
    .is_err());
}

#[test]
fn tool_list_cache_key_tracks_settings_metadata() {
    let root = temp_root();
    let settings_path = root.join("mcp_settings.json");
    fs::write(
        &settings_path,
        r#"{
  "mcpServers": {
    "alpha": { "enabled": true, "type": "stdio", "command": "node", "args": ["a"] }
  }
}"#,
    )
    .unwrap();
    let servers = load_servers(&root).expect("servers");
    let key_before = tool_list_cache_key(&root, servers.get("alpha").unwrap());

    fs::write(
        &settings_path,
        r#"{
  "mcpServers": {
    "alpha": { "enabled": true, "type": "stdio", "command": "node", "args": ["a", "b"] }
  }
}"#,
    )
    .unwrap();
    let servers = load_servers(&root).expect("updated servers");
    let key_after = tool_list_cache_key(&root, servers.get("alpha").unwrap());

    assert_ne!(key_before, key_after);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn tool_list_cache_returns_fresh_entries_and_drops_stale_entries() {
    let root = temp_root();
    let key = ToolListCacheKey {
        root_path: root.display().to_string(),
        server_name: "alpha-cache".to_string(),
        settings_modified_ms: 1,
        settings_len: 2,
        server_fingerprint: "fingerprint".to_string(),
    };
    let tools = JsonValue::array([JsonValue::object([(
        "name",
        JsonValue::string("cached_tool"),
    )])]);

    let cache = TOOL_LIST_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    cache.lock().unwrap().insert(
        key.clone(),
        CachedToolList {
            stored_at: Instant::now(),
            tools: tools.clone(),
        },
    );
    assert_eq!(read_cached_tools(&key), Some(tools));

    cache.lock().unwrap().insert(
        key.clone(),
        CachedToolList {
            stored_at: Instant::now() - TOOL_LIST_CACHE_TTL - Duration::from_millis(1),
            tools: JsonValue::array([JsonValue::string("stale")]),
        },
    );
    assert_eq!(read_cached_tools(&key), None);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn tool_list_cache_persists_to_disk_and_invalidates_when_settings_change() {
    let root = temp_root();
    let settings_path = root.join("mcp_settings.json");
    fs::write(
        &settings_path,
        r#"{
  "mcpServers": {
    "alpha": { "enabled": true, "type": "stdio", "command": "node", "args": ["a"] }
  }
}"#,
    )
    .unwrap();
    let servers = load_servers(&root).expect("servers");
    let key_before = tool_list_cache_key(&root, servers.get("alpha").unwrap());
    let tools = JsonValue::array([JsonValue::object([(
        "name",
        JsonValue::string("persisted_tool"),
    )])]);

    write_cached_tools(key_before.clone(), tools.clone());
    let cache = TOOL_LIST_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    cache.lock().unwrap().remove(&key_before);

    assert_eq!(read_cached_tools(&key_before), Some(tools));

    fs::write(
        &settings_path,
        r#"{
  "mcpServers": {
    "alpha": { "enabled": true, "type": "stdio", "command": "node", "args": ["a", "changed"] }
  }
}"#,
    )
    .unwrap();
    let servers = load_servers(&root).expect("updated servers");
    let key_after = tool_list_cache_key(&root, servers.get("alpha").unwrap());
    cache.lock().unwrap().remove(&key_before);

    assert_ne!(key_before, key_after);
    assert_eq!(read_cached_tools(&key_after), None);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn tool_list_cache_prunes_oldest_entries_to_bound_memory() {
    let mut cache = BTreeMap::new();
    let now = Instant::now();
    for index in 0..(TOOL_LIST_CACHE_MAX_ENTRIES + 5) {
        cache.insert(
            ToolListCacheKey {
                root_path: format!("test-prune-root-{}", std::process::id()),
                server_name: format!("server-{index:03}"),
                settings_modified_ms: index as u128,
                settings_len: index as u64,
                server_fingerprint: format!("fingerprint-{index:03}"),
            },
            CachedToolList {
                stored_at: now + Duration::from_millis(index as u64),
                tools: JsonValue::array([JsonValue::string(format!("tool-{index}"))]),
            },
        );
    }

    prune_tool_list_cache(&mut cache);

    assert_eq!(cache.len(), TOOL_LIST_CACHE_MAX_ENTRIES);
    assert!(cache
        .keys()
        .all(|key| key.server_name.as_str() >= "server-005"));
}

#[test]
fn flat_catalog_tools_include_server_and_upstream_call_arguments() {
    let results = vec![JsonValue::object([
        ("name", JsonValue::string("alpha")),
        ("ok", JsonValue::bool(true)),
        ("cacheHit", JsonValue::bool(true)),
        (
            "tools",
            JsonValue::array([JsonValue::object([
                ("name", JsonValue::string("read_item")),
                ("title", JsonValue::string("Read item")),
                ("description", JsonValue::string("Read one item.")),
            ])]),
        ),
    ])];

    let tools = flatten_catalog_tools(&results);

    assert_eq!(tools.len(), 1);
    let tool = &tools[0];
    assert_eq!(
        json_helpers::string_at_path(tool, &["server"]),
        Some("alpha")
    );
    assert_eq!(
        json_helpers::string_at_path(tool, &["qualifiedName"]),
        Some("alpha.read_item")
    );
    assert_eq!(
        json_helpers::string_at_path(tool, &["call", "tool"]),
        Some("upstream_call")
    );
    assert_eq!(
        json_helpers::string_at_path(tool, &["call", "arguments", "server"]),
        Some("alpha")
    );
    assert_eq!(
        json_helpers::string_at_path(tool, &["call", "arguments", "tool"]),
        Some("read_item")
    );
}

#[test]
fn catalog_cache_counts_ignore_failed_servers() {
    let results = vec![
        JsonValue::object([
            ("name", JsonValue::string("hit")),
            ("ok", JsonValue::bool(true)),
            ("cacheHit", JsonValue::bool(true)),
        ]),
        JsonValue::object([
            ("name", JsonValue::string("miss")),
            ("ok", JsonValue::bool(true)),
            ("cacheHit", JsonValue::bool(false)),
        ]),
        JsonValue::object([
            ("name", JsonValue::string("failed")),
            ("ok", JsonValue::bool(false)),
            ("cacheHit", JsonValue::bool(false)),
        ]),
    ];

    assert_eq!(catalog_cache_counts(&results), (1, 1));
}

#[test]
fn tool_policy_audit_flags_unprotected_mutating_tools_without_enforcing_heuristics() {
    let server = UpstreamServerConfig {
        name: "audit-fixture".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("tool".to_string()),
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: None,
        url: None,
        timeout_ms: DEFAULT_TIMEOUT_MS,
        execution: ExecutionPolicy::default(),
        tool_policies: Vec::new(),
    };
    let audit = audit_tool(
        &server,
        &JsonValue::object([
            ("name", JsonValue::string("delete_file")),
            (
                "annotations",
                JsonValue::object([
                    ("destructiveHint", JsonValue::bool(true)),
                    ("readOnlyHint", JsonValue::bool(false)),
                ]),
            ),
        ]),
    );

    assert!(audit.has_annotations);
    assert!(audit.has_advisory_risk);
    assert!(audit.guard_recommended);
    assert!(!audit.policy_covered);
    assert_eq!(
        json_helpers::string_at_path(&audit.value, &["policyStatus"]),
        Some("unprotected-guard-recommended")
    );
    assert!(
        json_helpers::array_at_path(&audit.value, &["advisoryRiskClasses"])
            .unwrap()
            .iter()
            .any(|value| value.as_str() == Some("mutation"))
    );
}

#[test]
fn tool_policy_audit_reports_declarative_policy_coverage() {
    let server = UpstreamServerConfig {
        name: "audit-fixture".to_string(),
        enabled: true,
        disabled_reason: None,
        source_type: "stdio".to_string(),
        command: Some("tool".to_string()),
        args: Vec::new(),
        env: BTreeMap::new(),
        headers: BTreeMap::new(),
        cwd: None,
        url: None,
        timeout_ms: DEFAULT_TIMEOUT_MS,
        execution: ExecutionPolicy::default(),
        tool_policies: vec![ToolRiskPolicy {
            tools: vec!["write_*".to_string()],
            risk_class: Some("filesystem-mutation".to_string()),
            allow_argument: Some("allowFilesystemMutation".to_string()),
            description: Some("writes project files".to_string()),
        }],
    };
    let audit = audit_tool(
        &server,
        &JsonValue::object([("name", JsonValue::string("write_file"))]),
    );

    assert!(audit.has_advisory_risk);
    assert!(audit.guard_recommended);
    assert!(audit.policy_covered);
    assert!(!audit.review_recommended);
    assert_eq!(
        json_helpers::string_at_path(&audit.value, &["policyStatus"]),
        Some("covered-advisory-risk")
    );
    let policies = json_helpers::array_at_path(&audit.value, &["matchingPolicies"]).unwrap();
    assert_eq!(policies.len(), 1);
    assert_eq!(
        json_helpers::string_at_path(&policies[0], &["allowArgument"]),
        Some("allowFilesystemMutation")
    );
}

#[test]
fn policy_suggestions_group_unprotected_guarded_tools_by_generated_risk_class() {
    let audit = JsonValue::object([(
        "servers",
        JsonValue::array([JsonValue::object([
            ("name", JsonValue::string("alpha-tools")),
            ("ok", JsonValue::bool(true)),
            (
                "tools",
                JsonValue::array([
                    JsonValue::object([
                        ("name", JsonValue::string("delete_item")),
                        ("guardRecommended", JsonValue::bool(true)),
                        ("policyCovered", JsonValue::bool(false)),
                        (
                            "policyStatus",
                            JsonValue::string("unprotected-guard-recommended"),
                        ),
                        (
                            "advisoryRiskClasses",
                            JsonValue::array([JsonValue::string("mutation")]),
                        ),
                        (
                            "advisorySignals",
                            JsonValue::array([JsonValue::string("name-token:delete")]),
                        ),
                    ]),
                    JsonValue::object([
                        ("name", JsonValue::string("write_item")),
                        ("guardRecommended", JsonValue::bool(true)),
                        ("policyCovered", JsonValue::bool(false)),
                        (
                            "policyStatus",
                            JsonValue::string("unprotected-guard-recommended"),
                        ),
                        (
                            "advisoryRiskClasses",
                            JsonValue::array([JsonValue::string("not-readonly")]),
                        ),
                        (
                            "advisorySignals",
                            JsonValue::array([JsonValue::string("mcp.readOnlyHint=false")]),
                        ),
                    ]),
                ]),
            ),
        ])]),
    )]);

    let report = policy_suggestion_report(&audit);
    assert_eq!(
        json_helpers::value_at_path(&report, &["suggestedPolicyCount"]).and_then(JsonValue::as_i64),
        Some(1)
    );
    assert_eq!(
        json_helpers::value_at_path(&report, &["suggestedToolCount"]).and_then(JsonValue::as_i64),
        Some(2)
    );
    let suggestions = json_helpers::array_at_path(&report, &["suggestions"]).unwrap();
    let suggestion = &suggestions[0];
    assert_eq!(
        json_helpers::string_at_path(suggestion, &["server"]),
        Some("alpha-tools")
    );
    assert_eq!(
        json_helpers::string_at_path(suggestion, &["policy", "riskClass"]),
        Some("alpha-tools-mutation")
    );
    assert_eq!(
        json_helpers::string_at_path(suggestion, &["policy", "allowArgument"]),
        Some("allowAlphaToolsMutation")
    );
    assert_eq!(
        json_helpers::string_at_path(suggestion, &["confidence"]),
        Some("high")
    );
    let tools = json_helpers::array_at_path(suggestion, &["policy", "tools"]).unwrap();
    assert_eq!(tools.len(), 2);
}

#[test]
fn policy_suggestions_keep_interaction_control_as_stable_cross_server_risk_class() {
    let audit = JsonValue::object([(
        "servers",
        JsonValue::array([JsonValue::object([
            ("name", JsonValue::string("interactive")),
            ("ok", JsonValue::bool(true)),
            (
                "tools",
                JsonValue::array([JsonValue::object([
                    ("name", JsonValue::string("page_navigate")),
                    ("guardRecommended", JsonValue::bool(true)),
                    ("policyCovered", JsonValue::bool(false)),
                    (
                        "policyStatus",
                        JsonValue::string("unprotected-guard-recommended"),
                    ),
                    (
                        "advisoryRiskClasses",
                        JsonValue::array([JsonValue::string("interaction-control")]),
                    ),
                    (
                        "advisorySignals",
                        JsonValue::array([JsonValue::string("name-token:navigate")]),
                    ),
                ])]),
            ),
        ])]),
    )]);

    let report = policy_suggestion_report(&audit);
    let suggestions = json_helpers::array_at_path(&report, &["suggestions"]).unwrap();
    assert_eq!(
        json_helpers::string_at_path(&suggestions[0], &["policy", "riskClass"]),
        Some("interaction-control")
    );
    assert_eq!(
        json_helpers::string_at_path(&suggestions[0], &["policy", "allowArgument"]),
        Some("allowInteractionControl")
    );
}

#[test]
fn tool_summary_uses_upstream_name_title_and_description() {
    let summary = tool_summary(&JsonValue::object([
        ("name", JsonValue::string("alpha_tool")),
        ("title", JsonValue::string("Alpha tool")),
        ("description", JsonValue::string("Short alpha description")),
        (
            "inputSchema",
            JsonValue::object([("type", JsonValue::string("object"))]),
        ),
    ]));

    assert_eq!(
        json_helpers::string_at_path(&summary, &["name"]),
        Some("alpha_tool")
    );
    assert_eq!(
        json_helpers::string_at_path(&summary, &["title"]),
        Some("Alpha tool")
    );
    assert_eq!(
        json_helpers::string_at_path(&summary, &["description"]),
        Some("Short alpha description")
    );
    assert!(json_helpers::value_at_path(&summary, &["inputSchema"]).is_none());
}
