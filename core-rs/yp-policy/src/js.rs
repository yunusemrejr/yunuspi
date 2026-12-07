//! The JavaScript behaviours these rules depend on.

use regex::Regex;
use serde_json::{Map, Value};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A case-insensitive JavaScript pattern without the `u` flag, which folds only ASCII
/// letters: the pattern is lowercased here and the text by [`Pattern::is_match`].
pub(crate) struct Pattern(Regex);

impl Pattern {
    pub(crate) fn any(sources: &[&str]) -> Self {
        let joined = sources.join("|").to_ascii_lowercase();
        Self(Regex::new(&joined).expect("the built-in patterns compile"))
    }

    pub(crate) fn is_match(&self, text: &str) -> bool {
        self.0.is_match(&text.to_ascii_lowercase())
    }
}

/// A number as JavaScript writes it: whole values carry no fraction, `NaN` is `null`.
pub(crate) fn num(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        Value::from(value as i64)
    } else {
        Value::from(value)
    }
}

/// The entries of an object in JavaScript order: array indices first, ascending.
pub(crate) fn entries(fields: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|n| *n < u32::MAX && n.to_string() == key)
    };
    let mut entries: Vec<_> = fields.iter().collect();
    entries.sort_by_key(|(key, _)| index(key).map_or((1, 0), |n| (0, n)));
    entries
}

/// `JSON.stringify`.
pub(crate) fn stringify(value: &Value) -> String {
    match value {
        Value::Number(number) => number
            .as_f64()
            .map_or_else(|| value.to_string(), number_text),
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(stringify).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(fields) => {
            let fields: Vec<_> = entries(fields)
                .into_iter()
                .map(|(key, item)| format!("{}:{}", Value::from(key.as_str()), stringify(item)))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

/// `String(number)` for a finite number.
fn number_text(value: f64) -> String {
    if value == 0.0 {
        return "0".to_owned();
    }
    if (1e-6..1e21).contains(&value.abs()) {
        return value.to_string();
    }
    let exponential = format!("{value:e}");
    if exponential.contains("e-") {
        exponential
    } else {
        exponential.replace('e', "e+")
    }
}

/// `String.length`, in UTF-16 units.
pub(crate) fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Whether `String.prototype.trim` would leave nothing.
pub(crate) fn is_blank(text: &str) -> bool {
    text.chars()
        .all(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}
