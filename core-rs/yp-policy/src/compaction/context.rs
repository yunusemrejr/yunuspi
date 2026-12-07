//! Session entries as messages: `sessionEntryToContextMessages` and `buildSessionContext`
//! of `session-manager.js`, and `convertToLlm` of `messages.js`.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};
use yp_protocol::{EntryKind, Message, SessionEntry};

use crate::js::num;

const COMPACTION_PREFIX: &str = include_str!("prompts/compaction-context-prefix.txt");
const BRANCH_PREFIX: &str = include_str!("prompts/branch-context-prefix.txt");

const STARTED: &str = "This call started and the session stopped before its result was saved. It may have taken effect. Check the real state (the file, the process, the remote side) before you run it again.";
const NOT_STARTED: &str = "The session stopped before this call started. Nothing was run. Call it again if it is still needed.";
const UNKNOWN: &str =
    "Interrupted before a tool result was saved. The outcome is unknown; check before retrying.";

/// Milliseconds of the `YYYY-MM-DDTHH:MM:SS.sssZ` timestamps entries carry, else `NaN`.
fn epoch_ms(timestamp: Option<&str>) -> f64 {
    let parsed = || {
        let (date, time) = timestamp?.strip_suffix('Z')?.split_once('T')?;
        let mut date = date.splitn(3, '-').map(str::parse::<i64>);
        let (year, month, day) = (date.next()?.ok()?, date.next()?.ok()?, date.next()?.ok()?);
        let mut time = time.splitn(3, ':');
        let hour: i64 = time.next()?.parse().ok()?;
        let minute: i64 = time.next()?.parse().ok()?;
        let second: f64 = time.next()?.parse().ok()?;
        // A session file is outside input: bound the parts before doing arithmetic.
        let valid = (0..=9999).contains(&year)
            && (1..=12).contains(&month)
            && (1..=31).contains(&day)
            && (0..=23).contains(&hour)
            && (0..=59).contains(&minute)
            && (0.0..60.0).contains(&second);
        if !valid {
            return None;
        }
        // Days since 1970-01-01 of a proleptic Gregorian date.
        let year = year - i64::from(month <= 2);
        let (era, of_era) = (year.div_euclid(400), year.rem_euclid(400));
        let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
        let days = era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468;
        let minutes = (days * 24 + hour) * 60 + minute;
        Some((minutes * 60_000) as f64 + (second * 1000.0).round())
    };
    parsed().unwrap_or(f64::NAN)
}

/// A message of a runtime role, made from an entry.
fn made(entry: &SessionEntry, role: &str, copied: &[&str]) -> Message<'static> {
    let mut fields = Map::new();
    fields.insert("role".into(), role.into());
    for key in copied {
        if let Some(value) = entry.fields().get(*key) {
            fields.insert((*key).into(), value.clone());
        }
    }
    fields.insert("timestamp".into(), num(epoch_ms(entry.timestamp())));
    Message::new(fields)
}

/// The messages an entry contributes to the context.
pub fn entry_messages(entry: &SessionEntry) -> Vec<Message<'static>> {
    match entry.kind() {
        EntryKind::Message => {
            let Some(message) = entry.message() else {
                return Vec::new();
            };
            let mut fields = message.into_fields();
            let role = fields.get("role").and_then(Value::as_str);
            // Old and hand-edited files can hold `null` or no content.
            if matches!(role, Some("user" | "assistant" | "toolResult"))
                && fields.get("content").is_none_or(Value::is_null)
            {
                fields.insert("content".into(), json!([]));
            }
            vec![Message::new(fields)]
        }
        EntryKind::CustomMessage => {
            if entry.fields().get("excludeFromContext") == Some(&Value::Bool(true)) {
                return Vec::new();
            }
            let copied = ["customType", "content", "display", "details"];
            let mut fields = made(entry, "custom", &copied).into_fields();
            if fields.get("content").is_none_or(Value::is_null) {
                fields.insert("content".into(), json!([]));
            }
            vec![Message::new(fields)]
        }
        EntryKind::BranchSummary => {
            let summary = entry.fields().get("summary").and_then(Value::as_str);
            if summary.is_none_or(str::is_empty) {
                return Vec::new();
            }
            vec![branch_summary_message(entry)]
        }
        EntryKind::Compaction => vec![compaction_message(entry)],
        _ => Vec::new(),
    }
}

pub(super) fn branch_summary_message(entry: &SessionEntry) -> Message<'static> {
    made(entry, "branchSummary", &["summary", "fromId"])
}

pub(super) fn compaction_message(entry: &SessionEntry) -> Message<'static> {
    made(entry, "compactionSummary", &["summary", "tokensBefore"])
}

pub(super) fn custom_message(entry: &SessionEntry) -> Message<'static> {
    made(
        entry,
        "custom",
        &["customType", "content", "display", "details"],
    )
}

#[derive(Debug, thiserror::Error)]
#[error("Cannot read session branch: cyclic parent links")]
pub struct CyclicPath;

/// The root-first path ending at `leaf`.
pub(super) fn walk<'a>(
    index: &HashMap<&str, &'a SessionEntry>,
    leaf: Option<&'a SessionEntry>,
) -> Result<Vec<&'a SessionEntry>, CyclicPath> {
    let mut path = Vec::new();
    let mut current = leaf;
    while let Some(entry) = current {
        if path.len() > index.len() {
            return Err(CyclicPath);
        }
        path.push(entry);
        current = entry.parent_id().and_then(|id| index.get(id).copied());
    }
    path.reverse();
    Ok(path)
}

pub(super) fn index(entries: &[SessionEntry]) -> HashMap<&str, &SessionEntry> {
    entries
        .iter()
        .filter_map(|entry| Some((entry.id()?, entry)))
        .collect()
}

/// The path from the latest compaction on: its summary, the entries it kept, the rest.
fn compacted(path: Vec<&SessionEntry>) -> Vec<&SessionEntry> {
    let Some(at) = path.iter().rposition(|e| e.kind() == EntryKind::Compaction) else {
        return path;
    };
    let first_kept = path[at]
        .fields()
        .get("firstKeptEntryId")
        .and_then(Value::as_str);
    let kept = path[..at]
        .iter()
        .skip_while(|entry| first_kept.is_none() || entry.id() != first_kept);
    std::iter::once(&path[at])
        .chain(kept)
        .chain(&path[at + 1..])
        .copied()
        .collect()
}

fn role<'a>(message: &'a Message<'_>) -> &'a str {
    let role = message.fields().get("role").and_then(Value::as_str);
    role.unwrap_or_default()
}

/// The tool calls of an assistant message that expects results, once per id.
fn calls(message: &Message<'_>) -> Vec<(String, String)> {
    let stopped = matches!(message.stop_reason(), Some("aborted" | "error"));
    if role(message) != "assistant" || stopped {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let blocks = message.fields().get("content").and_then(Value::as_array);
    blocks
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "toolCall")
        .filter_map(|block| {
            let id = block["id"].as_str().filter(|id| !id.is_empty())?;
            let name = block["name"].as_str().filter(|name| !name.is_empty())?;
            seen.insert(id).then(|| (id.to_owned(), name.to_owned()))
        })
        .collect()
}

/// The messages the model sees for the branch ending at the last entry of `entries`,
/// with a clear result for every tool call a crash left without one.
pub fn context_messages(entries: &[SessionEntry]) -> Result<Vec<Message<'static>>, CyclicPath> {
    let leaf = entries.iter().rfind(|entry| !entry.is_accounting_only());
    let path = compacted(walk(&index(entries), leaf)?);

    // A start marker belongs to the assistant message it follows: call ids can repeat.
    let mut saved: Vec<(Message<'static>, HashSet<String>)> = Vec::new();
    let mut owner = None;
    for entry in path {
        let fields = entry.fields();
        if entry.kind() == EntryKind::Custom
            && fields.get("customType").and_then(Value::as_str) == Some("tool-start-v1")
        {
            let call = fields
                .get("data")
                .and_then(|data| data["toolCallId"].as_str());
            if let (Some(owner), Some(call)) = (owner, call) {
                let (_, started): &mut (_, HashSet<String>) = &mut saved[owner];
                started.insert(call.to_owned());
            }
            continue;
        }
        for message in entry_messages(entry) {
            match role(&message) {
                "assistant" => owner = Some(saved.len()),
                "user" => owner = None,
                _ => {}
            }
            saved.push((message, HashSet::new()));
        }
    }

    let mut messages = Vec::new();
    let mut saved = saved.into_iter().peekable();
    while let Some((mut message, started)) = saved.next() {
        if role(&message) == "user" {
            let mut fields = message.into_fields();
            fields.retain(|key, _| key != "desktopInputId");
            message = Message::new(fields);
        }
        let calls = calls(&message);
        let made_at = message.timestamp().unwrap_or(0.0);
        messages.push(message);
        if calls.is_empty() {
            continue;
        }
        let mut results = HashMap::new();
        let mut unrelated = Vec::new();
        while let Some((next, _)) =
            saved.next_if(|(next, _)| !matches!(role(next), "assistant" | "user"))
        {
            let id = next.tool_call_id().map(str::to_owned);
            match id.filter(|id| calls.iter().any(|(call, _)| call == id)) {
                Some(id) if role(&next) == "toolResult" => {
                    results.entry(id).or_insert(next);
                }
                _ => unrelated.push(next),
            }
        }
        let batch_started = calls.iter().any(|(id, _)| started.contains(id));
        for (id, name) in calls {
            let result = results.remove(&id).unwrap_or_else(|| {
                let text = if started.contains(&id) {
                    STARTED
                } else if batch_started {
                    NOT_STARTED
                } else {
                    UNKNOWN
                };
                let mut fields = Map::new();
                fields.insert("role".into(), "toolResult".into());
                fields.insert("toolCallId".into(), id.into());
                fields.insert("toolName".into(), name.into());
                fields.insert("isError".into(), true.into());
                fields.insert("content".into(), json!([{"type": "text", "text": text}]));
                fields.insert("timestamp".into(), num(made_at));
                Message::new(fields)
            });
            messages.push(result);
        }
        messages.append(&mut unrelated);
    }
    Ok(messages)
}

fn bash_text(fields: &Map<String, Value>) -> String {
    let text = |key: &str| fields.get(key).and_then(Value::as_str).unwrap_or_default();
    let flag = |key: &str| fields.get(key).and_then(Value::as_bool) == Some(true);
    let mut out = format!("Ran `{}`\n", text("command"));
    match text("output") {
        "" => out.push_str("(no output)"),
        output => out.push_str(&format!("```\n{output}\n```")),
    }
    let code = fields.get("exitCode").filter(|code| !code.is_null());
    if flag("cancelled") {
        out.push_str("\n\n(command cancelled)");
    } else if let Some(code) = code.filter(|code| code.as_f64() != Some(0.0)) {
        out.push_str(&format!("\n\nCommand exited with code {code}"));
    }
    if flag("truncated") && !text("fullOutputPath").is_empty() {
        let path = text("fullOutputPath");
        out.push_str(&format!("\n\n[Output truncated. Full output: {path}]"));
    }
    out
}

/// Messages of runtime roles become user messages; excluded and unknown ones are dropped.
pub fn convert_to_llm(messages: &[Message<'_>]) -> Vec<Message<'static>> {
    let convert = |message: &Message<'_>| {
        let fields = message.fields();
        let excluded = fields.get("excludeFromContext") == Some(&Value::Bool(true));
        let summary = fields
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let wrapped = |prefix: &str, suffix: &str| json!([{"type": "text", "text": format!("{prefix}{summary}{suffix}")}]);
        let content = match role(message) {
            "user" | "assistant" | "toolResult" => return Some(Message::new(fields.clone())),
            "bashExecution" if !excluded => json!([{"type": "text", "text": bash_text(fields)}]),
            "custom" if !excluded => match fields.get("content") {
                Some(Value::String(text)) => json!([{"type": "text", "text": text}]),
                content => content.cloned().unwrap_or(Value::Null),
            },
            "branchSummary" => wrapped(BRANCH_PREFIX, "</summary>"),
            "compactionSummary" => wrapped(COMPACTION_PREFIX, "\n</summary>"),
            _ => return None,
        };
        let mut user = Map::new();
        user.insert("role".into(), "user".into());
        user.insert("content".into(), content);
        if let Some(timestamp) = fields.get("timestamp") {
            user.insert("timestamp".into(), timestamp.clone());
        }
        Some(Message::new(user))
    };
    messages.iter().filter_map(convert).collect()
}

#[cfg(test)]
mod tests {
    use super::epoch_ms;

    #[test]
    fn entry_timestamps() {
        assert_eq!(epoch_ms(Some("1970-01-01T00:00:00.000Z")), 0.0);
        assert_eq!(
            epoch_ms(Some("2024-02-29T12:00:00.500Z")),
            1_709_208_000_500.0
        );
        for bad in [
            "999999999999999-01-01T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "soon",
        ] {
            assert!(epoch_ms(Some(bad)).is_nan(), "{bad}");
        }
    }
}
