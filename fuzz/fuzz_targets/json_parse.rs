#![no_main]

use libfuzzer_sys::fuzz_target;

#[path = "../../src/json.rs"]
mod json;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else {
        return;
    };
    let Ok(value) = json::parse_str(text) else {
        return;
    };

    let compact = value.to_compact_string();
    let reparsed = json::parse_str(&compact)
        .expect("serializing a parsed JSON value must produce valid JSON");
    assert_eq!(value, reparsed);
});
