//! What the desktop app receives, as `desktop-projection.js` cuts it: previews instead
//! of whole messages, so a long session stays responsive. The file keeps everything.

use serde_json::{Map, Value, json};

const PARTS: usize = 128;
const MESSAGE_BYTES: usize = 4 * 1024 * 1024;
const PAGE_BYTES: usize = 8 * 1024 * 1024;
const FIELDS: [&str; 12] = [
    "role",
    "toolCallId",
    "toolName",
    "isError",
    "errorMessage",
    "stopReason",
    "customType",
    "display",
    "timestamp",
    "provider",
    "model",
    "usage",
];

fn clip(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((at, _)) => format!(
            "{}\n[Desktop preview truncated; full content is retained in session history.]",
            &text[..at]
        ),
        None => text.to_owned(),
    }
}

fn arguments(args: &Value) -> Value {
    let held = args.as_object().into_iter().flatten().take(24);
    let preview: Map<String, Value> = held
        .map(|(key, value)| {
            let text = value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_owned);
            (key.clone(), clip(&text, 4000).into())
        })
        .collect();
    Value::Object(preview)
}

fn part(part: &Value, role: &str, remaining: usize) -> Value {
    let text = |key: &str, limit| clip(part[key].as_str().unwrap_or_default(), limit);
    match part["type"].as_str() {
        Some("image")
            if part["data"]
                .as_str()
                .is_some_and(|d| d.len() + 200 <= remaining) =>
        {
            json!({ "type": "image", "mimeType": part["mimeType"], "data": part["data"] })
        }
        Some("image") => json!({
            "type": "text",
            "text": "[Image retained in session history; omitted from this desktop preview.]",
        }),
        Some("thinking") => json!({ "type": "thinking", "thinking": text("thinking", 24_000) }),
        Some("toolCall") => json!({
            "type": "toolCall", "id": part["id"], "name": part["name"],
            "arguments": arguments(&part["arguments"]),
        }),
        _ => {
            let limit = if role == "toolResult" {
                16_000
            } else {
                500_000
            };
            json!({ "type": "text", "text": text("text", limit) })
        }
    }
}

// Match the renderer’s UTF-16 budget without splitting a scalar or exposing other tool details.
fn project_diff(details: &Value, remaining: usize, preview: &mut Map<String, Value>) {
    let Some(diff) = details["diff"].as_str().filter(|text| !text.is_empty()) else {
        return;
    };
    const NOTICE: &str = "\n[Diff truncated; full diff is retained in session history.]";
    if remaining < 1024 {
        return;
    }
    // Even a control character takes at most six bytes once escaped in JSON.
    let limit = 16_000.min((remaining - 512 - NOTICE.len()) / 6);
    let mut units = 0;
    let end = diff.char_indices().find(|(_, ch)| {
        units += ch.len_utf16();
        units > limit
    });
    let text = match end {
        Some((at, _)) => format!("{}{NOTICE}", &diff[..at]),
        None => diff.to_owned(),
    };
    preview.insert("diff".into(), text.into());
    if let Some(line) = details["firstChangedLine"].as_u64().filter(|n| *n > 0) {
        preview.insert("firstChangedLine".into(), line.into());
    }
}

pub fn message(message: &Value) -> Value {
    let mut preview = Map::new();
    for key in FIELDS {
        if let Some(value) = message.get(key) {
            let value = value
                .as_str()
                .map_or_else(|| value.clone(), |t| clip(t, 4000).into());
            preview.insert(key.to_owned(), value);
        }
    }
    let role = message["role"].as_str().unwrap_or_default();
    let mut remaining = MESSAGE_BYTES;
    let content = match &message["content"] {
        Value::String(text) => clip(text, 32_000).into(),
        content => {
            let held = content.as_array().map_or(&[][..], Vec::as_slice);
            let mut parts = Vec::new();
            for source in held.iter().take(PARTS) {
                let projected = part(source, role, remaining);
                let bytes = projected.to_string().len();
                if bytes > remaining {
                    break;
                }
                remaining -= bytes;
                parts.push(projected);
            }
            if parts.len() < held.len() {
                parts.push(json!({
                    "type": "text", "text": "[Additional content retained in session history.]",
                }));
            }
            Value::Array(parts)
        }
    };
    if role == "toolResult" {
        project_diff(&message["details"], remaining, &mut preview);
    }
    preview.insert("content".to_owned(), content);
    Value::Object(preview)
}

/// Why the turn failed, when its last answer did. The rest of the transcript stays out.
fn failed_answer(messages: &Value) -> Option<Value> {
    let last = messages
        .as_array()?
        .iter()
        .rfind(|held| held["role"] == "assistant")?;
    (last["stopReason"] == "error").then(|| {
        json!({
            "role": "assistant", "stopReason": "error",
            "errorMessage": clip(last["errorMessage"].as_str().unwrap_or_default(), 4000),
        })
    })
}

/// An event on its way to the app, or `None` when the app has no use for it.
pub fn event(mut record: Value) -> Option<Value> {
    match record["type"].as_str().unwrap_or_default() {
        "tool_execution_update" => return None,
        "message_start" if record["message"]["role"] == "toolResult" => return None,
        // The app is told a run that ended will go on, so it does not show the failure as final.
        "agent_end" => {
            let mut end = json!({ "type": "agent_end" });
            if record["willRetry"] == true {
                end["willRetry"] = json!(true);
                if record["reason"].is_string() {
                    end["reason"] = record["reason"].clone();
                }
            } else if record["aborted"] == true {
                end["aborted"] = json!(true);
            } else if let Some(failed) = failed_answer(&record["messages"]) {
                end["messages"] = json!([failed]);
            }
            return Some(end);
        }
        "turn_end" => return Some(json!({ "type": "turn_end" })),
        kind @ ("message_start" | "message_end") => {
            if kind == "message_start" && record["message"]["role"] == "assistant" {
                record["message"]["content"] = json!([]);
            }
            record["message"] = message(&record["message"]);
        }
        "tool_execution_start" => record["args"] = arguments(&record["args"]),
        "tool_execution_end" => {
            let mut result = record["result"].clone();
            result["role"] = "toolResult".into();
            let mut projected = message(&result);
            if let Some(fields) = projected.as_object_mut() {
                for key in ["diff", "firstChangedLine"] {
                    if let Some(value) = fields.remove(key) {
                        record[key] = value;
                    }
                }
            }
            record["result"] = projected;
        }
        _ => {}
    }
    Some(record)
}

/// One page of a branch, newest last. `records` are the entries the app shows.
pub fn history(
    records: &[&Map<String, Value>],
    scope: &str,
    limit: u64,
    before: Option<u64>,
    anchor: Option<&str>,
) -> Result<Value, String> {
    if !(1..=200).contains(&limit) {
        return Err(
            "History needs a limit of 1\u{2013}200 and a nonnegative before index.".to_owned(),
        );
    }
    let total = records.len();
    let end = before.map_or(total, |before| total.min(before as usize));
    // The app only hands an anchor back, so it needs to be stable, not secret.
    let anchor_of = |at: usize| {
        let id = records.get(at)?.get("id")?.as_str()?;
        let hex: String = format!("{scope}{id}")
            .chars()
            .filter(char::is_ascii_hexdigit)
            .collect();
        Some(format!("{hex:0<64.64}").to_ascii_lowercase())
    };
    if let Some(anchor) = anchor
        && before.is_none_or(|at| anchor_of(at as usize).as_deref() != Some(anchor))
    {
        return Ok(json!({ "reset": true, "messages": [] }));
    }
    let mut previews = Vec::new();
    let (mut bytes, mut start) = (0, end);
    for at in (end.saturating_sub(limit as usize)..end).rev() {
        let preview = message(&entry_message(records[at]));
        let size = preview.to_string().len();
        if !previews.is_empty() && bytes + size > PAGE_BYTES {
            break;
        }
        previews.push(preview);
        bytes += size;
        start = at;
    }
    previews.reverse();
    let mut page = json!({
        "messages": previews, "before": start, "hasMore": start > 0, "total": total,
    });
    if start > 0
        && let Some(anchor) = anchor_of(start)
    {
        page["anchor"] = anchor.into();
    }
    if before.is_none() {
        page["goal"] = Value::Null;
    }
    Ok(page)
}

pub fn is_shown(entry: &Map<String, Value>) -> bool {
    matches!(
        entry.get("type").and_then(Value::as_str),
        Some("message" | "custom_message" | "compaction")
    )
}

fn entry_message(entry: &Map<String, Value>) -> Value {
    let field = |key: &str| entry.get(key).cloned().unwrap_or(Value::Null);
    match entry.get("type").and_then(Value::as_str) {
        Some("message") => field("message"),
        Some("compaction") => json!({
            "role": "custom", "customType": "desktop-compaction", "display": true,
            "content": "Context compacted. Earlier conversation remains available.",
            "timestamp": field("timestamp"),
        }),
        _ => json!({
            "role": "custom", "customType": field("customType"), "content": field("content"),
            "display": field("display"), "timestamp": field("timestamp"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_end_of_a_turn_says_how_it_ended_without_the_transcript() {
        let ok = json!({"role": "assistant", "stopReason": "stop", "content": ["huge"]});
        let failed = json!({"role": "assistant", "stopReason": "error", "errorMessage": "Overloaded", "content": ["huge"]});
        let end = |fields: Value| {
            let mut record = json!({"type": "agent_end"});
            for (key, value) in fields.as_object().unwrap() {
                record[key] = value.clone();
            }
            event(record).unwrap()
        };
        assert_eq!(
            end(json!({"messages": [failed, ok]})),
            json!({"type": "agent_end"})
        );
        assert_eq!(
            end(json!({"messages": [failed], "aborted": true})),
            json!({"type": "agent_end", "aborted": true})
        );
        assert_eq!(
            end(json!({"messages": [ok, failed]})),
            json!({"type": "agent_end", "messages": [
                {"role": "assistant", "stopReason": "error", "errorMessage": "Overloaded"}
            ]})
        );
        assert_eq!(
            end(json!({"messages": [failed], "willRetry": true, "reason": "busy"})),
            json!({"type": "agent_end", "willRetry": true, "reason": "busy"})
        );
    }

    #[test]
    fn edit_preview_is_bounded_and_only_for_tool_results() {
        let details = json!({"diff": "x".repeat(15999) + "😀end", "firstChangedLine": -1, "private": "omitted"});
        let preview = message(&json!({"role":"toolResult", "details":details}));
        let diff = preview["diff"].as_str().unwrap();
        assert_eq!(diff.lines().next().unwrap().len(), 15999);
        assert!(diff.ends_with("session history.]"));
        assert!(preview.get("firstChangedLine").is_none());
        assert!(preview.get("details").is_none());
        assert!(
            message(&json!({"role":"user","details":details}))
                .get("diff")
                .is_none()
        );
        let mut limited = Map::new();
        project_diff(&details, 900, &mut limited);
        assert!(limited.is_empty());
    }
}
