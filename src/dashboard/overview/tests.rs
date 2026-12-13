use super::dashboard_config_json;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn dashboard_never_displays_default_configuration_over_corrupt_source() {
    let root = std::env::temp_dir().join(format!(
        "mcpace-dashboard-config-test-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    fs::create_dir_all(&root).unwrap();
    assert!(dashboard_config_json(&root).unwrap().is_none());
    fs::write(root.join("mcpace.config.json"), "{ bad").unwrap();
    let error = dashboard_config_json(&root).expect_err("corrupt primary config must be surfaced");
    assert!(error.contains("cannot build dashboard from corrupt primary config"));
    fs::write(root.join("mcpace.config.json"), r#"{"version":"0.8.2"}"#).unwrap();
    assert!(dashboard_config_json(&root).unwrap().is_some());
    fs::remove_dir_all(root).unwrap();
}
