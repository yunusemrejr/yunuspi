//! File lists and the plain-text form of a conversation.

use std::collections::BTreeSet;

use serde_json::Value;
use yp_protocol::{Message, SessionEntry};

use super::context::convert_to_llm;
use crate::js;

/// Longest tool result quoted to the summarizer, in UTF-16 units.
const TOOL_RESULT_MAX_CHARS: usize = 2000;

/// Files the summarized messages read, wrote and edited.
#[derive(Debug, Default)]
pub struct FileOps {
    read: BTreeSet<String>,
    modified: BTreeSet<String>,
}

pub(super) fn from_hook(entry: &SessionEntry) -> bool {
    entry.fields().get("fromHook").and_then(Value::as_bool) == Some(true)
}

impl FileOps {
    /// Carries the lists of an earlier summary forward.
    pub(super) fn add_details(&mut self, details: Option<&Value>) {
        let list = |key: &str| {
            details
                .and_then(|details| details.get(key))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
        };
        self.read.extend(list("readFiles"));
        self.modified.extend(list("modifiedFiles"));
    }

    pub(super) fn add_message(&mut self, message: &Message<'_>) {
        if message.fields().get("role").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        let blocks = message.fields().get("content").and_then(Value::as_array);
        for block in blocks.into_iter().flatten() {
            if block["type"] != "toolCall" {
                continue;
            }
            let Some(path) = block["arguments"]["path"]
                .as_str()
                .filter(|p| !p.is_empty())
            else {
                continue;
            };
            match block["name"].as_str() {
                Some("read") => self.read.insert(path.to_owned()),
                Some("write" | "edit") => self.modified.insert(path.to_owned()),
                _ => false,
            };
        }
    }

    /// Files only read, and files modified, in JavaScript sort order.
    pub fn lists(&self) -> (Vec<String>, Vec<String>) {
        let sorted = |mut files: Vec<String>| {
            files.sort_by_cached_key(|file| file.encode_utf16().collect::<Vec<_>>());
            files
        };
        (
            sorted(self.read.difference(&self.modified).cloned().collect()),
            sorted(self.modified.iter().cloned().collect()),
        )
    }
}

pub(super) fn format_lists(read: &[String], modified: &[String]) -> String {
    [("read-files", read), ("modified-files", modified)]
        .into_iter()
        .filter(|(_, files)| !files.is_empty())
        .map(|(tag, files)| format!("\n\n<{tag}>\n{}\n</{tag}>", files.join("\n")))
        .collect()
}

/// The text blocks of a message, or its string content.
pub(super) fn content_text(message: &Message<'_>, separator: &str) -> String {
    match message.fields().get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .map(|block| block["text"].as_str().unwrap_or_default())
            .collect::<Vec<_>>()
            .join(separator),
        _ => String::new(),
    }
}

fn truncate(text: String) -> String {
    let units = js::length(&text);
    if units <= TOOL_RESULT_MAX_CHARS {
        return text;
    }
    // Match compaction/utils.js without allocating a UTF-16 copy of a long log.
    fn edge(chars: impl Iterator<Item = char>, budget: usize) -> (usize, usize) {
        let mut bytes = 0;
        let mut used = 0;
        for ch in chars {
            if used + ch.len_utf16() > budget {
                break;
            }
            bytes += ch.len_utf8();
            used += ch.len_utf16();
        }
        (bytes, used)
    }
    let (head, first) = edge(text.chars(), 1400);
    let (tail, last) = edge(text.chars().rev(), 560);
    format!(
        "{}\n[… {} UTF-16 units omitted …]\n{}",
        &text[..head],
        units - first - last,
        &text[text.len() - tail..]
    )
}

fn assistant_parts(message: &Message<'_>, parts: &mut Vec<String>) {
    let blocks = message.fields().get("content").and_then(Value::as_array);
    let blocks = blocks.map_or(&[][..], Vec::as_slice);
    let of = |kind: &'static str| blocks.iter().filter(move |block| block["type"] == kind);
    let thinking: Vec<_> = of("thinking")
        .map(|block| block["thinking"].as_str().unwrap_or_default())
        .collect();
    if !thinking.is_empty() {
        parts.push(format!("[Assistant thinking]: {}", thinking.join("\n")));
    }
    if of("text").next().is_some() {
        parts.push(format!("[Assistant]: {}", content_text(message, "\n")));
    }
    let calls: Vec<_> = of("toolCall")
        .map(|block| {
            let arguments = block["arguments"].as_object().map(|fields| {
                js::entries(fields)
                    .into_iter()
                    .map(|(key, value)| format!("{key}={}", js::stringify(value)))
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            let name = block["name"].as_str().unwrap_or_default();
            format!("{name}({})", arguments.unwrap_or_default())
        })
        .collect();
    if !calls.is_empty() {
        parts.push(format!("[Assistant tool calls]: {}", calls.join("; ")));
    }
}

/// Model messages as text, so the summarizer does not continue the conversation.
pub fn serialize_conversation(messages: &[Message<'_>]) -> String {
    let mut parts = Vec::new();
    for message in messages {
        match message.fields().get("role").and_then(Value::as_str) {
            Some("user") => {
                let text = content_text(message, "");
                if !text.is_empty() {
                    parts.push(format!("[User]: {text}"));
                }
            }
            Some("assistant") => assistant_parts(message, &mut parts),
            Some("toolResult") => {
                let text = content_text(message, "");
                if !text.is_empty() {
                    parts.push(format!("[Tool result]: {}", truncate(text)));
                }
            }
            _ => {}
        }
    }
    parts.join("\n\n")
}

/// The opening of every summarization prompt.
pub(super) fn conversation(messages: &[Message<'static>]) -> String {
    let text = serialize_conversation(&convert_to_llm(messages));
    format!("<conversation>\n{text}\n</conversation>\n\n")
}
