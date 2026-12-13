use super::{collect_runtime_prerequisites, load_project_status};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn doctor_marks_corrupt_primary_configuration_not_ready_and_explains_why() {
    let root = std::env::temp_dir().join(format!(
        "mcpace-doctor-corruption-test-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    fs::create_dir_all(&root).unwrap();
    assert!(collect_runtime_prerequisites(Some(&root)).is_ok());
    fs::write(root.join("mcpace.config.json"), "{ bad").unwrap();
    assert!(collect_runtime_prerequisites(Some(&root)).is_err());
    let status = load_project_status(Some(&root), &[]);
    assert!(!status.runtime_prerequisites_ready);
    assert!(status
        .client_config_warnings
        .iter()
        .any(|value| value.contains("primary MCPace configuration")));
    fs::remove_dir_all(root).unwrap();
}
