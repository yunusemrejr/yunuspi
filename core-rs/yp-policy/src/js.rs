//! The JavaScript behaviours these rules depend on.

use regex::Regex;
use serde_json::{Map, Value};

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
    yp_protocol::js::num(value)
}

/// The entries of an object in JavaScript order: array indices first, ascending.
pub(crate) fn entries(fields: &Map<String, Value>) -> Vec<(&String, &Value)> {
    yp_protocol::js::js_ordered_entries(fields)
}

/// `JSON.stringify`.
pub(crate) fn stringify(value: &Value) -> String {
    yp_protocol::js::js_stringify(value)
}

/// `String.length`, in UTF-16 units.
pub(crate) fn length(text: &str) -> usize {
    yp_protocol::js::utf16_len(text)
}

/// Whether `String.prototype.trim` would leave nothing.
pub(crate) fn is_blank(text: &str) -> bool {
    text.chars()
        .all(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}
