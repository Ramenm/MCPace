use super::{parse_str, JsonValue};

#[test]
fn parses_and_round_trips_basic_json() {
    let value = parse_str(
        r#"{
  "name": "mcpace", "ok": true, "items": [1, "two", null]
}"#,
    )
    .expect("parse basic json");
    let pretty = value.to_pretty_string();
    assert!(pretty.contains("\"name\": \"mcpace\""));
    assert!(matches!(value.get("ok"), Some(JsonValue::Bool(true))));
}

#[test]
fn delegates_escape_and_unicode_handling_to_serde_json() {
    let value = parse_str(r#"{"text":"line\nsnowman \u2603 and emoji \uD83D\uDE80"}"#)
        .expect("parse escaped json");
    assert_eq!(
        value.get("text").and_then(JsonValue::as_str),
        Some("line\nsnowman ☃ and emoji 🚀")
    );
    assert!(value.to_compact_string().contains("emoji"));
}

#[test]
fn preserves_non_ascii_keys_and_values() {
    let value = parse_str(r#"{"ключ":"значение","city":"München","arabic":"مرحبا"}"#)
        .expect("parse non-ascii json");
    assert_eq!(
        value.get("ключ").and_then(JsonValue::as_str),
        Some("значение")
    );
    assert_eq!(
        value.get("city").and_then(JsonValue::as_str),
        Some("München")
    );
    assert_eq!(
        value.get("arabic").and_then(JsonValue::as_str),
        Some("مرحبا")
    );
}

#[test]
fn rejects_malformed_numbers_and_escapes() {
    for input in [
        r#"{"n": 01}"#,
        r#"{"n": 1.}"#,
        r#"{"n": 1e}"#,
        r#"{"text": "\x"}"#,
        r#"{"text": "\uD83D"}"#,
    ] {
        assert!(
            parse_str(input).is_err(),
            "accepted malformed JSON: {input}"
        );
    }
}

#[test]
fn keeps_large_and_decimal_numbers_as_json_number_text() {
    let value = parse_str(r#"{"integer":9007199254740993,"decimal":-12.50,"exp":6.022e23}"#)
        .expect("parse number forms");
    assert_eq!(
        value.get("integer").and_then(JsonValue::as_number_text),
        Some("9007199254740993")
    );
    assert_eq!(
        value.get("decimal").and_then(JsonValue::as_number_text),
        Some("-12.50")
    );
    // serde_json may normalize the spelling of a positive exponent by adding
    // '+'. JSON numbers are equivalent regardless of that optional sign.
    let exponent_text = value
        .get("exp")
        .and_then(JsonValue::as_number_text)
        .expect("exponent must remain a JSON number");
    assert_eq!(
        exponent_text.parse::<f64>().expect("valid exponent"),
        6.022e23
    );
}

#[test]
fn rejects_invalid_number_text_without_string_coercion() {
    for input in ["NaN", "Infinity", "01", "1.", "--1"] {
        let error = JsonValue::try_number(input).expect_err("invalid number must fail");
        assert!(error.contains("invalid JSON number"));
    }
}

#[test]
fn preserves_numeric_type_across_round_trip() {
    let original = JsonValue::object([
        (
            "integer",
            JsonValue::try_number("340282366920938463463374607431768211455")
                .expect("u128-sized JSON number"),
        ),
        (
            "decimal",
            JsonValue::try_number("-12.5000").expect("decimal JSON number"),
        ),
    ]);
    let reparsed = parse_str(&original.to_compact_string()).expect("round-trip JSON number");

    assert!(matches!(
        reparsed.get("integer"),
        Some(JsonValue::Number(_))
    ));
    assert!(matches!(
        reparsed.get("decimal"),
        Some(JsonValue::Number(_))
    ));
    assert_eq!(
        reparsed.get("integer").and_then(JsonValue::as_number_text),
        Some("340282366920938463463374607431768211455")
    );
    assert_eq!(
        reparsed.get("decimal").and_then(JsonValue::as_number_text),
        Some("-12.5000")
    );
}
