//! The JavaScript number and string rules the validator depends on.

use serde_json::Value;

/// A number as JavaScript holds it: whole values carry no fraction.
pub(super) fn number(value: f64) -> Value {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    if value.fract() == 0.0 && value.abs() <= SAFE {
        Value::from(value as i64)
    } else {
        Value::from(value)
    }
}

pub(super) fn normalized(value: &Value) -> Value {
    match value {
        Value::Number(n) => n.as_f64().map_or_else(|| value.clone(), number),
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

/// `String(value)` for a scalar.
pub(super) fn string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => normalized(other).to_string(),
    }
}

/// `Number(text)`, when it is finite.
pub(super) fn parse_number(text: &str) -> Option<f64> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0.0);
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = text
            .strip_prefix(prefix)
            .or_else(|| text.strip_prefix(&prefix.to_uppercase()))
        {
            return u64::from_str_radix(digits, radix).ok().map(|n| n as f64);
        }
    }
    // Rust also reads `inf` and `nan`, which JavaScript does not.
    let decimal = text
        .chars()
        .all(|c| c.is_ascii_digit() || "+-.eE".contains(c));
    text.parse::<f64>()
        .ok()
        .filter(|n| decimal && n.is_finite())
}

/// `text.slice(0, units)`, counted in UTF-16 units and never splitting a character.
pub(super) fn head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

pub(super) fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// TypeBox's string length: marks, selectors and joined sequences count with their base.
pub(super) fn graphemes(text: &str) -> usize {
    let mark = |c: char| {
        matches!(c, '\u{300}'..='\u{36f}' | '\u{1ab0}'..='\u{1aff}' | '\u{1dc0}'..='\u{1dff}'
            | '\u{fe20}'..='\u{fe2f}' | '\u{fe00}'..='\u{fe0f}')
    };
    let flag = |c: char| ('\u{1f1e6}'..='\u{1f1ff}').contains(&c);
    let mut chars = text.chars().peekable();
    let mut count = 0;
    while let Some(first) = chars.next() {
        count += 1;
        while chars.next_if(|c| mark(*c)).is_some() {}
        while chars.next_if_eq(&'\u{200d}').is_some() {
            chars.next();
            while chars.next_if(|c| mark(*c)).is_some() {}
        }
        if flag(first) {
            chars.next_if(|c| flag(*c));
        }
    }
    count
}
