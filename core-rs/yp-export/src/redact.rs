//! What an exported page may hold. Everything not named here is left out, so a field a later
//! version adds does not reach a file someone shares. This is the rule of `piRedactExportEntry`
//! in `core/coding-agent/src/core/export-html/index.js`, key for key and in the same order.

use serde_json::{Map, Value, json};

use crate::json::ordered;

type Fields = Map<String, Value>;

/// What the page tells its reader about what is missing.
const NOTICE: &str = "Conversation export: reasoning, harness instructions, tool data, images and internal metadata omitted. User/assistant text is retained and may contain sensitive information; review before sharing. This is not a resumable archive.";

/// The data of the page: the header, the entries and the leaf, each reduced.
pub fn export_data<'a>(
    header: &Fields,
    entries: impl Iterator<Item = &'a Fields>,
    leaf_id: Option<&str>,
) -> Value {
    let mut header = header.clone();
    header.insert("type".to_owned(), "session".into());
    json!({
        "header": entry(&header),
        "entries": entries.map(entry).collect::<Vec<_>>(),
        "leafId": leaf_id,
        "exportNotice": NOTICE,
    })
}

fn pick(source: &Fields, keys: &[&str]) -> Fields {
    keys.iter()
        .filter_map(|key| Some(((*key).to_owned(), source.get(*key)?.clone())))
        .collect()
}

fn text(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// JavaScript truthiness of a parsed JSON value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(string)) => !string.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A number that is not negative: counts, tokens, durations, costs.
fn number(value: Option<&Value>) -> Option<Value> {
    match value {
        Some(Value::Number(held)) if held.as_f64().is_some_and(|held| held >= 0.0) => {
            value.cloned()
        }
        _ => None,
    }
}

/// Whether `held` is 1 to `longest` characters, all of them ASCII letters, digits or one of `extra`.
fn is_token(held: &str, longest: usize, extra: &str) -> bool {
    (1..=longest).contains(&held.chars().count())
        && held
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

fn token<'a>(value: Option<&'a Value>, longest: usize, extra: &str) -> Option<&'a str> {
    text(value).filter(|held| is_token(held, longest, extra))
}

fn hex8(value: Option<&Value>) -> Option<&str> {
    text(value).filter(|held| {
        held.len() == 8 && held.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn entry(entry: &Fields) -> Value {
    let mut out = pick(entry, &["id", "parentId", "timestamp"]);
    match text(entry.get("type")) {
        Some("session") => {
            out.insert("type".to_owned(), "session".into());
            if let Some(version) = entry.get("version") {
                out.insert("version".to_owned(), version.clone());
            }
            out.insert("cwd".to_owned(), "[omitted]".into());
        }
        Some(kind @ "model_change") => {
            out.insert("type".to_owned(), kind.into());
            out.extend(pick(entry, &["provider", "modelId"]));
        }
        Some(kind @ "thinking_level_change") => {
            out.insert("type".to_owned(), kind.into());
            out.extend(pick(entry, &["thinkingLevel"]));
        }
        _ => {
            if let Some(message) = message_entry(entry) {
                out.insert("type".to_owned(), "message".into());
                out.insert("message".to_owned(), message);
            } else if let Some(safe) = diagnostic(entry) {
                out.extend(safe);
            } else {
                // Extension data, bash executions, summaries, retained tails and unknown future entries.
                out.insert("type".to_owned(), "custom".into());
                out.insert("customType".to_owned(), "export-redacted".into());
                out.insert("data".to_owned(), json!({}));
            }
        }
    }
    Value::Object(out)
}

/// A user, assistant or tool-result message with its text and nothing else of its content.
fn message_entry(entry: &Fields) -> Option<Value> {
    if text(entry.get("type")) != Some("message") {
        return None;
    }
    let source = entry.get("message")?.as_object()?;
    let role = text(source.get("role"))?;
    if !matches!(role, "user" | "assistant" | "toolResult") {
        return None;
    }
    let mut message = pick(
        source,
        &[
            "role",
            "timestamp",
            "provider",
            "model",
            "api",
            "stopReason",
        ],
    );
    let blocks: Vec<&Fields> = match source.get("content") {
        Some(Value::Array(blocks)) => blocks.iter().filter_map(Value::as_object).collect(),
        _ => Vec::new(),
    };
    if role == "toolResult" {
        message.extend(pick(source, &["toolCallId", "toolName", "isError"]));
        message.insert(
            "content".to_owned(),
            json!([{ "type": "text", "text": "[Tool output omitted from export]" }]),
        );
    } else {
        let kept: Vec<Value> = match source.get("content") {
            Some(Value::String(held)) => vec![json!({ "type": "text", "text": held })],
            _ => blocks
                .iter()
                .filter_map(|block| content_block(block))
                .collect(),
        };
        message.insert("content".to_owned(), Value::Array(kept));
    }
    let thinking = match source.get("content") {
        Some(Value::String(_)) => false,
        _ => blocks
            .iter()
            .any(|block| text(block.get("type")) == Some("thinking")),
    };
    if let Some(usage) = source.get("usage").filter(|usage| truthy(Some(usage))) {
        message.insert("usage".to_owned(), usage_of(usage, thinking));
    }
    Some(Value::Object(message))
}

/// Text stays. A tool call keeps its id and name and loses its arguments. Thinking, signatures,
/// images and blocks of a kind not known here are never embedded.
fn content_block(block: &Fields) -> Option<Value> {
    match text(block.get("type")) {
        Some("text") => text(block.get("text")).map(|held| json!({ "type": "text", "text": held })),
        Some("toolCall") => {
            let mut call = Fields::new();
            call.insert("type".to_owned(), "toolCall".into());
            call.extend(pick(block, &["id", "name"]));
            call.insert("arguments".to_owned(), json!({}));
            Some(Value::Object(call))
        }
        _ => None,
    }
}

/// Token counts and costs, as numbers only. A legacy zero beside a thinking block is not a
/// measured zero, so it becomes null.
fn usage_of(usage: &Value, thinking: bool) -> Value {
    let numbers = |source: Option<&Value>, keys: &[&str]| -> Fields {
        keys.iter()
            .filter_map(|key| {
                let held = number(source.and_then(|source| source.get(*key)))?;
                Some(((*key).to_owned(), held))
            })
            .collect()
    };
    let mut out = numbers(
        Some(usage),
        &[
            "input",
            "output",
            "cacheRead",
            "cacheWrite",
            "totalTokens",
            "reasoning",
        ],
    );
    out.insert(
        "cost".to_owned(),
        Value::Object(numbers(
            usage.get("cost"),
            &["input", "output", "cacheRead", "cacheWrite", "total"],
        )),
    );
    let reasoning = usage.get("reasoning");
    if matches!(reasoning, Some(Value::Null)) || (thinking && !truthy(reasoning)) {
        out.insert("reasoning".to_owned(), Value::Null);
    }
    Value::Object(out)
}

/// The few custom entries whose fields are counts, states and short names, cut down to those.
fn diagnostic(entry: &Fields) -> Option<Fields> {
    if text(entry.get("type")) != Some("custom") {
        return None;
    }
    let kind = text(entry.get("customType"))?;
    let none = Fields::new();
    let data = entry
        .get("data")
        .and_then(Value::as_object)
        .unwrap_or(&none);
    let kept = match kind {
        "session-metrics-v1" => session_metrics(data),
        "subagent-cost-v1" | "subagent-lifecycle-v1" => subagent(data),
        "quality-review-v1" => quality_review(data),
        _ => return None,
    };
    let mut out = Fields::new();
    out.insert("type".to_owned(), "custom".into());
    out.insert("customType".to_owned(), kind.into());
    out.insert("data".to_owned(), Value::Object(kept));
    Some(out)
}

fn session_metrics(data: &Fields) -> Fields {
    let mut hooks = Fields::new();
    let listed: Vec<(String, &Value)> = match data.get("hooks") {
        Some(Value::Object(held)) => ordered(held)
            .into_iter()
            .map(|(key, value)| (key.clone(), value))
            .collect(),
        Some(Value::Array(held)) => held
            .iter()
            .enumerate()
            .map(|(at, value)| (at.to_string(), value))
            .collect(),
        _ => Vec::new(),
    };
    for (key, value) in listed.into_iter().take(256) {
        // JavaScript sets the prototype of the result for this name instead of a property, so
        // the page never holds it.
        if !is_token(&key, 160, "_.:/-") || key == "__proto__" {
            continue;
        }
        let row = match value {
            Value::Object(fields) => hook_row(fields),
            Value::Array(_) => Fields::new(),
            _ => continue,
        };
        hooks.insert(key, Value::Object(row));
    }
    let mut events = Fields::new();
    for field in ["swarms", "fusions", "recoveries", "aborted"] {
        let held = data.get("events").and_then(|events| events.get(field));
        if let Some(held) = number(held) {
            events.insert(field.to_owned(), held);
        }
    }
    let mut out = Fields::new();
    if let Some(version) = number(data.get("version")) {
        out.insert("version".to_owned(), version);
    }
    if data.get("segment").is_some_and(Value::is_string) {
        out.insert("segment".to_owned(), "[redacted]".into());
    }
    if number(data.get("startedAt")).is_some() {
        out.insert("cacheAgeBasis".to_owned(), 0.into());
    }
    out.insert("hooks".to_owned(), Value::Object(hooks));
    out.insert("events".to_owned(), Value::Object(events));
    out
}

fn hook_row(fields: &Fields) -> Fields {
    let mut row = Fields::new();
    for field in [
        "calls",
        "errors",
        "ms",
        "changed",
        "removedChars",
        "addedChars",
        "charsChanged",
        "tokensChanged",
        "changedAt",
        "revision",
        "cacheAgeMs",
    ] {
        if let Some(held) = number(fields.get(field)) {
            row.insert(field.to_owned(), held);
        }
    }
    for field in ["beforeHash", "afterHash", "semanticHash"] {
        if let Some(held) = hex8(fields.get(field)) {
            row.insert(field.to_owned(), held.into());
        }
    }
    row
}

fn subagent(data: &Fields) -> Fields {
    let rows: Vec<Value> = match data.get("results") {
        Some(Value::Array(results)) => results.iter().take(64).map(result_row).collect(),
        _ => Vec::new(),
    };
    let mut out = Fields::new();
    for field in ["runId", "mode", "state"] {
        if let Some(held) = token(data.get(field), 160, "_.:/-") {
            out.insert(field.to_owned(), held.into());
        }
    }
    out.insert("results".to_owned(), Value::Array(rows));
    out
}

fn result_row(row: &Value) -> Value {
    let Some(row) = row.as_object() else {
        return json!({});
    };
    let mut out = Fields::new();
    for field in [
        "index",
        "status",
        "state",
        "exitCode",
        "attemptCount",
        "turns",
    ] {
        let held = row.get(field);
        if let Some(short) = token(held, 32, "_-") {
            out.insert(field.to_owned(), short.into());
        } else if let Some(held) = number(held) {
            out.insert(field.to_owned(), held);
        }
    }
    if let Some(Value::Object(usage)) = row.get("usage") {
        let counts: Fields = ["input", "output", "cacheRead", "cacheWrite", "turns"]
            .iter()
            .filter_map(|field| Some(((*field).to_owned(), number(usage.get(*field))?)))
            .collect();
        if !counts.is_empty() {
            out.insert("usage".to_owned(), Value::Object(counts));
        }
    }
    if let Some(Value::Object(evidence)) = row.get("evidence")
        && let Some(version) = number(evidence.get("version"))
    {
        let mut kept = Fields::new();
        kept.insert("version".to_owned(), version);
        if let Some(reason) = token(evidence.get("outcomeReason"), 32, "-") {
            kept.insert("outcomeReason".to_owned(), reason.into());
        }
        if let Some(attempts) = number(evidence.get("attemptCount")) {
            kept.insert("attemptCount".to_owned(), attempts);
        }
        if let Some(output @ ("present" | "absent" | "unknown")) = text(evidence.get("output")) {
            kept.insert("output".to_owned(), output.into());
        }
        out.insert("evidence".to_owned(), Value::Object(kept));
    }
    Value::Object(out)
}

fn quality_review(data: &Fields) -> Fields {
    let mut out = Fields::new();
    for field in ["revision", "reviewed"] {
        if let Some(held) = number(data.get(field)) {
            out.insert(field.to_owned(), held);
        }
    }
    let disposition = text(data.get("disposition"))
        .filter(|held| (1..=32).contains(&held.chars().count()))
        .filter(|held| held.chars().all(|c| c.is_ascii_alphabetic() || c == '_'));
    if let Some(held) = disposition {
        out.insert("disposition".to_owned(), held.into());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields(value: Value) -> Fields {
        match value {
            Value::Object(fields) => fields,
            other => panic!("not an object: {other}"),
        }
    }

    fn redacted(value: Value) -> Value {
        entry(&fields(value))
    }

    const FAKE: [&str; 9] = [
        "sk-fake-TOOL-OUTPUT-1111",
        "sk-fake-ARGUMENTS-2222",
        "sk-fake-THINKING-3333",
        "sk-fake-IMAGE-4444",
        "sk-fake-BASH-5555",
        "sk-fake-CUSTOM-6666",
        "sk-fake-SUMMARY-7777",
        "/home/user/secret-project",
        "sk-fake-DETAILS-8888",
    ];

    fn session() -> (Fields, Vec<Fields>) {
        let header = fields(json!({
            "type": "session", "version": 3, "id": "s1", "timestamp": "2026-12-10T10:00:00.000Z",
            "cwd": FAKE[7], "parentSession": FAKE[7], "apiKey": FAKE[5],
        }));
        let entries = [
            json!({ "type": "model_change", "id": "m1", "parentId": null, "timestamp": "t", "provider": "p", "modelId": "m", "apiKey": FAKE[5] }),
            json!({ "type": "thinking_level_change", "id": "l1", "parentId": "m1", "timestamp": "t", "thinkingLevel": "high", "extra": FAKE[5] }),
            json!({ "type": "message", "id": "u1", "parentId": "l1", "timestamp": "t",
                "message": { "role": "user", "timestamp": 1, "content": [
                    { "type": "text", "text": "hello" },
                    { "type": "image", "data": FAKE[3], "mimeType": "image/png" },
                ] } }),
            json!({ "type": "message", "id": "a1", "parentId": "u1", "timestamp": "t",
                "message": { "role": "assistant", "provider": "p", "model": "m", "api": "x", "stopReason": "toolUse",
                    "responseId": FAKE[8], "errorMessage": FAKE[8],
                    "content": [
                        { "type": "thinking", "thinking": FAKE[2], "thinkingSignature": FAKE[2] },
                        { "type": "text", "text": "reading" },
                        { "type": "toolCall", "id": "c1", "name": "read", "arguments": { "path": FAKE[1] } },
                    ],
                    "usage": { "input": 10, "output": 5, "reasoning": 0, "cost": { "input": 0.0000123, "total": 0.5, "billing": FAKE[8] }, "raw": FAKE[8] } } }),
            json!({ "type": "message", "id": "r1", "parentId": "a1", "timestamp": "t",
                "message": { "role": "toolResult", "toolCallId": "c1", "toolName": "read", "isError": false,
                    "content": [{ "type": "text", "text": FAKE[0] }], "details": { "diff": FAKE[8] } } }),
            json!({ "type": "message", "id": "b1", "parentId": "r1", "timestamp": "t",
                "message": { "role": "bashExecution", "command": FAKE[4], "output": FAKE[4] } }),
            json!({ "type": "message", "id": "c2", "parentId": "b1", "timestamp": "t",
                "message": { "role": "custom", "customType": "x", "content": FAKE[5] } }),
            json!({ "type": "custom", "id": "x1", "parentId": "c2", "timestamp": "t", "customType": "memory", "data": { "note": FAKE[5] } }),
            json!({ "type": "compaction", "id": "k1", "parentId": "x1", "timestamp": "t", "summary": FAKE[6], "firstKeptEntryId": "u1", "tokensBefore": 9 }),
            json!({ "type": "branch_summary", "id": "k2", "parentId": "k1", "timestamp": "t", "summary": FAKE[6], "fromId": "u1" }),
            json!({ "type": "label", "id": "k3", "parentId": "k2", "timestamp": "t", "targetId": "u1", "label": FAKE[6] }),
            json!({ "type": "session_info", "id": "k4", "parentId": "k3", "timestamp": "t", "name": FAKE[6] }),
            json!({ "type": "something_new", "id": "k5", "parentId": "k4", "timestamp": "t", "payload": FAKE[6] }),
        ];
        (header, entries.into_iter().map(fields).collect())
    }

    #[test]
    fn no_fake_secret_reaches_the_exported_data() {
        let (header, entries) = session();
        let data = export_data(&header, entries.iter(), Some("k5"));
        let written = serde_json::to_string(&data).unwrap();
        for secret in FAKE {
            assert!(!written.contains(secret), "{secret} was exported");
        }
        assert!(written.contains("hello") && written.contains("reading"));
    }

    #[test]
    fn the_data_is_the_same_as_the_javascript_core_writes() {
        let (header, entries) = session();
        let data = export_data(&header, entries.iter(), Some("k5"));
        let expected = json!({
            "header": { "id": "s1", "timestamp": "2026-12-10T10:00:00.000Z", "type": "session", "version": 3, "cwd": "[omitted]" },
            "entries": [
                { "id": "m1", "parentId": null, "timestamp": "t", "type": "model_change", "provider": "p", "modelId": "m" },
                { "id": "l1", "parentId": "m1", "timestamp": "t", "type": "thinking_level_change", "thinkingLevel": "high" },
                { "id": "u1", "parentId": "l1", "timestamp": "t", "type": "message",
                    "message": { "role": "user", "timestamp": 1, "content": [{ "type": "text", "text": "hello" }] } },
                { "id": "a1", "parentId": "u1", "timestamp": "t", "type": "message",
                    "message": { "role": "assistant", "provider": "p", "model": "m", "api": "x", "stopReason": "toolUse",
                        "content": [
                            { "type": "text", "text": "reading" },
                            { "type": "toolCall", "id": "c1", "name": "read", "arguments": {} },
                        ],
                        "usage": { "input": 10, "output": 5, "reasoning": null, "cost": { "input": 0.0000123, "total": 0.5 } } } },
                { "id": "r1", "parentId": "a1", "timestamp": "t", "type": "message",
                    "message": { "role": "toolResult", "toolCallId": "c1", "toolName": "read", "isError": false,
                        "content": [{ "type": "text", "text": "[Tool output omitted from export]" }] } },
                { "id": "b1", "parentId": "r1", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "c2", "parentId": "b1", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "x1", "parentId": "c2", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "k1", "parentId": "x1", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "k2", "parentId": "k1", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "k3", "parentId": "k2", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "k4", "parentId": "k3", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
                { "id": "k5", "parentId": "k4", "timestamp": "t", "type": "custom", "customType": "export-redacted", "data": {} },
            ],
            "leafId": "k5",
            "exportNotice": NOTICE,
        });
        assert_eq!(data, expected);
        // Equal values may differ in key order, which the page shows.
        assert_eq!(
            serde_json::to_string(&data).unwrap(),
            serde_json::to_string(&expected).unwrap()
        );
    }

    #[test]
    fn usage_keeps_only_non_negative_numbers() {
        let kept = redacted(
            json!({ "type": "message", "id": "a", "message": { "role": "assistant", "content": [],
            "usage": { "input": -1, "output": "5", "cacheRead": 2, "totalTokens": 0, "reasoning": 7, "cost": { "total": -0.1, "input": 1 } } } }),
        );
        assert_eq!(
            kept["message"]["usage"],
            json!({ "cacheRead": 2, "totalTokens": 0, "reasoning": 7, "cost": { "input": 1 } })
        );
        // Truthy but not an object: nothing of it is kept, and a thinking block makes reasoning unknown.
        let kept = redacted(
            json!({ "type": "message", "id": "a", "message": { "role": "assistant", "usage": "x",
            "content": [{ "type": "thinking", "thinking": "t" }] } }),
        );
        assert_eq!(
            kept["message"]["usage"],
            json!({ "cost": {}, "reasoning": null })
        );
        // Falsy usage is not written at all.
        let kept = redacted(
            json!({ "type": "message", "id": "a", "message": { "role": "assistant", "usage": 0, "content": [] } }),
        );
        assert!(kept["message"].get("usage").is_none());
    }

    #[test]
    fn a_text_string_is_one_text_block_and_odd_blocks_are_dropped() {
        let kept = redacted(
            json!({ "type": "message", "id": "a", "message": { "role": "user", "content": "plain" } }),
        );
        assert_eq!(
            kept["message"]["content"],
            json!([{ "type": "text", "text": "plain" }])
        );
        let kept = redacted(
            json!({ "type": "message", "id": "a", "message": { "role": "assistant",
            "content": [null, 3, [], { "type": "text", "text": 5 }, { "type": "toolCall", "id": 7 }, { "type": "audio", "data": "x" }] } }),
        );
        assert_eq!(
            kept["message"]["content"],
            json!([{ "type": "toolCall", "id": 7, "arguments": {} }])
        );
    }

    #[test]
    fn diagnostic_entries_keep_counts_hashes_and_short_names_only() {
        let kept = redacted(
            json!({ "type": "custom", "id": "d", "customType": "session-metrics-v1", "data": {
            "version": 1, "segment": FAKE[5], "startedAt": 12,
            "hooks": {
                "context": { "calls": 3, "ms": 1.5, "beforeHash": "0123abcd", "afterHash": "ABCDEF01", "note": FAKE[5] },
                "bad name": { "calls": 1 }, "7": { "errors": 2 }, "text": "x",
            },
            "events": { "swarms": 2, "other": FAKE[5] },
        } }),
        );
        assert_eq!(
            kept["data"],
            json!({
                "version": 1, "segment": "[redacted]", "cacheAgeBasis": 0,
                "hooks": { "context": { "calls": 3, "ms": 1.5, "beforeHash": "0123abcd" }, "7": { "errors": 2 } },
                "events": { "swarms": 2 },
            })
        );
        let kept = redacted(
            json!({ "type": "custom", "id": "d", "customType": "subagent-cost-v1", "data": {
            "runId": "run-1", "mode": "a b", "state": "done",
            "results": [
                { "index": 0, "status": "ok", "exitCode": 1, "task": FAKE[5],
                  "usage": { "input": 4, "model": FAKE[5] },
                  "evidence": { "version": 1, "outcomeReason": "no_underscore", "attemptCount": 2, "output": "present", "text": FAKE[5] } },
                7, null,
            ],
        } }),
        );
        assert_eq!(
            kept["data"],
            json!({
                "runId": "run-1", "state": "done",
                "results": [
                    { "index": 0, "status": "ok", "exitCode": 1, "usage": { "input": 4 },
                      "evidence": { "version": 1, "attemptCount": 2, "output": "present" } },
                    {}, {},
                ],
            })
        );
        let kept = redacted(
            json!({ "type": "custom", "id": "d", "customType": "quality-review-v1", "data": {
            "revision": 3, "reviewed": -1, "disposition": "needs_work", "note": FAKE[5] } }),
        );
        assert_eq!(
            kept["data"],
            json!({ "revision": 3, "disposition": "needs_work" })
        );
        let kept = redacted(
            json!({ "type": "custom", "id": "d", "customType": "quality-review-v1", "data": { "disposition": "has space" } }),
        );
        assert_eq!(kept["data"], json!({}));
    }

    #[test]
    fn a_hook_named_proto_is_dropped_as_javascript_drops_it() {
        let data: Value =
            serde_json::from_str(r#"{"hooks":{"__proto__":{"calls":9},"keep":{"calls":1}}}"#)
                .unwrap();
        let kept = redacted(
            json!({ "type": "custom", "id": "d", "customType": "session-metrics-v1", "data": data }),
        );
        assert_eq!(kept["data"]["hooks"], json!({ "keep": { "calls": 1 } }));
    }

    #[test]
    fn an_entry_that_is_not_a_known_message_is_not_exported() {
        for message in [
            json!("text"),
            json!(null),
            json!({ "role": "system", "content": FAKE[5] }),
        ] {
            let kept = redacted(json!({ "type": "message", "id": "a", "message": message }));
            assert_eq!(kept["customType"], "export-redacted");
            assert!(!kept.to_string().contains(FAKE[5]));
        }
    }
}
