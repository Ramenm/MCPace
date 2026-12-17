pub(crate) mod adapter;
pub(crate) mod agent;
pub(crate) mod app;
pub(crate) mod autostart;
pub(crate) mod candidates;
pub(crate) mod catalog;
pub(crate) mod cleanup;
pub(crate) mod client;
pub(crate) mod client_catalog;
pub(crate) mod codex_config;
pub(crate) mod config_edit;
pub(crate) mod dashboard;
pub(crate) mod diagnostics;
pub(crate) mod doctor;
mod execution;
pub(crate) mod http_client;
pub(crate) mod http_probe;
pub(crate) mod hub;
pub(crate) mod init;
pub(crate) mod json;
pub(crate) mod json_helpers;
pub(crate) mod lab;
#[cfg(target_os = "macos")]
pub(crate) mod macos_launch_agent;
pub(crate) mod mcp_autoinstall;
pub(crate) mod mcp_protocol;
pub(crate) mod mcp_server;
pub(crate) mod mcp_sources;
pub(crate) mod persistent_env;
pub(crate) mod platform_utils;
pub(crate) mod process_detach;
pub(crate) mod process_identity;
pub(crate) mod profile;
pub(crate) mod projects;
pub(crate) mod release;
pub(crate) mod reporoot;
pub(crate) mod resources;
pub(crate) mod restart_guard;
pub(crate) mod runtimepaths;
pub(crate) mod security;
pub(crate) mod serve;
pub(crate) mod server;
pub(crate) mod service;
pub(crate) mod setup;
pub(crate) mod source_type;
pub(crate) mod status;
pub(crate) mod stdio_shim;
pub(crate) mod text_utils;
pub(crate) mod tool_result;
pub(crate) mod tool_schemas;
pub(crate) mod uninstall;
pub(crate) mod update;
pub(crate) mod upstream;
pub(crate) mod verify;
#[cfg(windows)]
pub(crate) mod windows_process;

pub use app::run;

#[doc(hidden)]
pub fn write_startup_diagnostic(stderr: &mut dyn std::io::Write, message: &str) {
    diagnostics::stderr_line(stderr, format_args!("{}", message));
}

#[doc(hidden)]
#[derive(Debug)]
pub struct ProcessContainmentError(String);

impl std::fmt::Display for ProcessContainmentError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for ProcessContainmentError {}

#[doc(hidden)]
pub fn enable_kill_on_exit_process_tree() -> Result<(), ProcessContainmentError> {
    #[cfg(windows)]
    {
        windows_process::enable_kill_on_exit_job()
            .map_err(|error| ProcessContainmentError(error.to_string()))
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

#[cfg(test)]
pub(crate) static LOCAL_SERVER_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod test_support_tests;
#[cfg(test)]
pub(crate) use test_support_tests::bind_loopback_test_listener;
