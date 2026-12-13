use super::clear_optional_file;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(0);

#[test]
fn lifecycle_marker_cleanup_is_idempotent_and_surfaces_disk_errors() {
    let path = std::env::temp_dir().join(format!(
        "mcpace-hub-lifecycle-clear-{}-{}-{}",
        std::process::id(),
        crate::runtimepaths::unix_time_ms(),
        NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed),
    ));
    assert!(
        clear_optional_file(&path).is_ok(),
        "absent marker is already cleared"
    );
    std::fs::write(&path, "stop").unwrap();
    clear_optional_file(&path).expect("normal marker is deleted");
    assert!(!path.exists());
    std::fs::create_dir(&path).unwrap();
    let failure = clear_optional_file(&path).expect_err("cannot remove directory as marker file");
    assert_ne!(failure.kind(), std::io::ErrorKind::NotFound);
    assert!(
        path.is_dir(),
        "cleanup failure must not remove unrelated directory"
    );
    std::fs::remove_dir(&path).unwrap();
    assert!(clear_optional_file(&path).is_ok());
}
