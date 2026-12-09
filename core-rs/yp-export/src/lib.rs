//! A session as one HTML page that opens in any browser.
//!
//! The page is the template of the JavaScript core (`core/coding-agent/src/core/export-html/`)
//! with the session's messages, reduced by [`redact`], embedded as base64 JSON. The template and
//! the two scripts it bundles are compiled in from that folder, so there is one copy of them and
//! an installed binary needs no files besides the ones it was built from.

mod json;
mod redact;
mod theme;
mod write;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value};

pub use theme::Theme;
pub use write::{Error, write};

const TEMPLATE: &str =
    include_str!("../../../core/coding-agent/src/core/export-html/template.html");
const STYLES: &str = include_str!("../../../core/coding-agent/src/core/export-html/template.css");
const SCRIPT: &str = include_str!("../../../core/coding-agent/src/core/export-html/template.js");
const MARKED: &str =
    include_str!("../../../core/coding-agent/src/core/export-html/vendor/marked.min.js");
const HIGHLIGHT: &str =
    include_str!("../../../core/coding-agent/src/core/export-html/vendor/highlight.min.js");

/// The page for a session: its header, the entries without the header, and the entry the
/// conversation currently ends at.
///
/// Only what [`redact`] lets through is written. Each placeholder is replaced once, in the
/// order the JavaScript core replaces them.
pub fn render<'a>(
    header: &Map<String, Value>,
    entries: impl Iterator<Item = &'a Map<String, Value>>,
    leaf_id: Option<&str>,
    theme: &Theme,
) -> String {
    let mut data = redact::export_data(header, entries, leaf_id);
    json::reorder(&mut data);
    let encoded = STANDARD.encode(json::stringify(&data));
    let styles = STYLES
        .replacen("{{THEME_VARS}}", &theme.vars, 1)
        .replacen("{{BODY_BG}}", &theme.page_bg, 1)
        .replacen("{{CONTAINER_BG}}", &theme.card_bg, 1)
        .replacen("{{INFO_BG}}", &theme.info_bg, 1);
    TEMPLATE
        .replacen("{{CSS}}", &styles, 1)
        .replacen("{{JS}}", SCRIPT, 1)
        .replacen("{{SESSION_DATA}}", &encoded, 1)
        .replacen("{{MARKED_JS}}", MARKED, 1)
        .replacen("{{HIGHLIGHT_JS}}", HIGHLIGHT, 1)
}
