//! The few JavaScript behaviours the wire format depends on.

use serde_json::Value;

/// A number as JavaScript would write it: whole values carry no fraction.
pub(crate) fn num(value: f64) -> Value {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    if value.fract() == 0.0 && value.abs() <= SAFE {
        Value::from(value as i64)
    } else {
        Value::from(value)
    }
}

fn normalized(value: &Value) -> Value {
    match value {
        Value::Number(number) => number.as_f64().map_or_else(|| value.clone(), num),
        Value::Array(items) => items.iter().map(normalized).collect(),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, item)| (key.clone(), normalized(item)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// `JSON.stringify`.
pub(crate) fn stringify(value: &Value) -> String {
    normalized(value).to_string()
}

/// `JSON.parse`.
pub(crate) fn parse(text: &str) -> Option<Value> {
    yp_protocol::parse_line(text).ok().map(|line| line.value)
}

/// `String.length`, in UTF-16 units.
pub(crate) fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(crate) fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub(crate) fn non_empty<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

pub(crate) fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

/// A finite, non-negative whole number, as `Number.isSafeInteger(x) && x >= 0`.
pub(crate) fn count(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= 9_007_199_254_740_991.0)
}

pub(crate) fn blocks(message: &Value) -> &[Value] {
    message
        .get("content")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Sets a key on a JSON object; anything else is left alone.
pub(crate) fn set(target: &mut Value, key: &str, value: impl Into<Value>) {
    if let Some(fields) = target.as_object_mut() {
        fields.insert(key.to_owned(), value.into());
    }
}

/// Appends to a string field, creating it when absent.
pub(crate) fn append(target: &mut Value, key: &str, suffix: &str) {
    match target.get_mut(key) {
        Some(Value::String(existing)) => existing.push_str(suffix),
        _ => set(target, key, suffix),
    }
}

/// `utils/hash.js`.
pub(crate) fn short_hash(text: &str) -> String {
    let (mut first, mut second) = (0xdead_beef_u32, 0x41c6_ce57_u32);
    for unit in text.encode_utf16() {
        first = (first ^ u32::from(unit)).wrapping_mul(2_654_435_761);
        second = (second ^ u32::from(unit)).wrapping_mul(1_597_334_677);
    }
    let mix = |a: u32, b: u32| {
        (a ^ (a >> 16)).wrapping_mul(2_246_822_507) ^ (b ^ (b >> 13)).wrapping_mul(3_266_489_909)
    };
    first = mix(first, second);
    second = mix(second, first);
    format!("{}{}", base36(second), base36(first))
}

fn base36(mut value: u32) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(value % 36, 36).unwrap_or('0'));
        value /= 36;
        if value == 0 {
            return digits.iter().rev().collect();
        }
    }
}

pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}
