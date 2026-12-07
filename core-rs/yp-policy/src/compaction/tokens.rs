//! Token estimates and when to compact.

use serde_json::Value;
use yp_protocol::{Message, SessionEntry, Usage};

use super::CompactionSettings;
use crate::js;

const ESTIMATED_IMAGE_CHARS: usize = 4800;

/// The total of a usage record, from its components when the total is unusable.
pub fn calculate_context_tokens(usage: &Usage<'_>) -> f64 {
    if let Some(total) = usage.total_tokens().filter(|total| *total > 0.0) {
        return total;
    }
    [
        usage.input(),
        usage.output(),
        usage.cache_read(),
        usage.cache_write(),
    ]
    .into_iter()
    .flatten()
    .filter(|count| *count >= 0.0)
    // `sum` of nothing is `-0.0` for floats.
    .fold(0.0, |total, count| total + count)
}

/// Usage of an assistant message that finished and counted something.
fn assistant_usage<'a>(message: &'a Message<'_>) -> Option<Usage<'a>> {
    let finished = !matches!(message.stop_reason(), Some("aborted" | "error"));
    if message.fields().get("role")? != "assistant" || !finished {
        return None;
    }
    message
        .usage()
        .filter(|usage| calculate_context_tokens(usage) > 0.0)
}

pub fn last_assistant_usage(entries: &[SessionEntry]) -> Option<Usage<'static>> {
    entries.iter().rev().find_map(|entry| {
        let message = entry.message()?;
        let usage = assistant_usage(&message)?;
        Some(Usage::new(usage.into_fields()))
    })
}

#[derive(Debug, PartialEq)]
pub struct ContextEstimate {
    pub tokens: f64,
    pub usage_tokens: f64,
    pub trailing_tokens: f64,
    pub last_usage_index: Option<usize>,
}

/// The last reported usage plus an estimate of what came after it.
pub fn estimate_context_tokens(messages: &[Message<'_>]) -> ContextEstimate {
    // Usage from before a compaction describes a context that no longer exists.
    let boundary = messages
        .iter()
        .filter(|m| m.fields().get("role").and_then(Value::as_str) == Some("compactionSummary"))
        .map(|m| m.timestamp().unwrap_or(f64::INFINITY))
        .reduce(f64::max);
    let last = messages.iter().enumerate().rev().find_map(|(index, m)| {
        if let Some(boundary) = boundary
            && m.timestamp().is_none_or(|at| at <= boundary)
        {
            return None;
        }
        Some((index, calculate_context_tokens(&assistant_usage(m)?)))
    });
    let from = last.map_or(0, |(index, _)| index + 1);
    let usage_tokens = last.map_or(0.0, |(_, tokens)| tokens);
    let trailing_tokens = messages[from..]
        .iter()
        .fold(0.0, |total, message| total + estimate_tokens(message));
    ContextEstimate {
        tokens: usage_tokens + trailing_tokens,
        usage_tokens,
        trailing_tokens,
        last_usage_index: last.map(|(index, _)| index),
    }
}

/// Automatic compaction starts at 80% of the context window.
pub fn should_compact(
    context_tokens: f64,
    context_window: f64,
    settings: &CompactionSettings,
) -> bool {
    settings.enabled
        && context_window.is_finite()
        && context_window > 0.0
        && context_tokens.is_finite()
        && context_tokens >= (context_window * 0.8).ceil()
}

fn length_of(value: Option<&Value>) -> usize {
    value.and_then(Value::as_str).map_or(0, js::length)
}

fn content_chars(content: Option<&Value>) -> usize {
    match content {
        Some(Value::String(text)) => js::length(text),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|block| match block["type"].as_str() {
                Some("text") => length_of(block.get("text")),
                Some("image") => ESTIMATED_IMAGE_CHARS,
                _ => 0,
            })
            .sum(),
        _ => 0,
    }
}

fn assistant_chars(content: Option<&Value>) -> usize {
    let blocks = content.and_then(Value::as_array);
    blocks
        .into_iter()
        .flatten()
        .map(|block| match block["type"].as_str() {
            Some("text") => length_of(block.get("text")),
            Some("thinking") => length_of(block.get("thinking")),
            Some("toolCall") => {
                let arguments = block.get("arguments").map(js::stringify);
                length_of(block.get("name"))
                    + arguments.map_or("undefined".len(), |text| js::length(&text))
            }
            _ => 0,
        })
        .sum()
}

/// Characters over four, which overestimates tokens.
pub fn estimate_tokens(message: &Message<'_>) -> f64 {
    let fields = message.fields();
    let role = fields
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let excluded = fields.get("excludeFromContext") == Some(&Value::Bool(true));
    let chars = match role {
        "bashExecution" | "custom" if excluded => 0,
        "user" | "custom" | "toolResult" => content_chars(fields.get("content")),
        "assistant" => assistant_chars(fields.get("content")),
        "bashExecution" => length_of(fields.get("command")) + length_of(fields.get("output")),
        "branchSummary" | "compactionSummary" => length_of(fields.get("summary")),
        _ => 0,
    };
    chars.div_ceil(4) as f64
}
