//! History as the next provider can accept it (`api/transform-messages.js`), and the
//! size estimate the output budget rests on (`utils/estimate.js`).

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use crate::js;
use crate::request::{Context, Model};

fn without_images(content: &[Value], placeholder: &str) -> Value {
    let mut result: Vec<Value> = Vec::new();
    let mut previous = false;
    for block in content {
        if js::text(block, "type") == "image" {
            if !previous {
                result.push(json!({ "type": "text", "text": placeholder }));
            }
            previous = true;
        } else {
            previous = js::text(block, "text") == placeholder;
            result.push(block.clone());
        }
    }
    Value::Array(result)
}

/// `normalize` rewrites a tool call id issued by another model; it sees that message.
pub(crate) fn transform(
    messages: &[Value],
    model: &Model,
    normalize: &dyn Fn(&str, &Value) -> String,
) -> Vec<Value> {
    let mut ids: HashMap<String, String> = HashMap::new();
    let converted: Vec<Value> = messages
        .iter()
        .map(|original| {
            let mut message = original.clone();
            if message.get("content").is_none_or(Value::is_null) {
                js::set(&mut message, "content", json!([]));
            }
            let role = js::text(&message, "role").to_owned();
            if !model.accepts_images() && (role == "user" || role == "toolResult") {
                let placeholder = if role == "user" {
                    "(image omitted: model does not support images)"
                } else {
                    "(tool image omitted: model does not support images)"
                };
                if message["content"].is_array() {
                    message["content"] = without_images(js::blocks(&message), placeholder);
                }
            }
            if role == "toolResult" {
                if let Some(id) = ids.get(js::text(&message, "toolCallId")).cloned() {
                    js::set(&mut message, "toolCallId", id);
                }
            } else if role == "assistant" {
                let same = js::text(&message, "provider") == model.provider()
                    && js::text(&message, "api") == model.api()
                    && js::text(&message, "model") == model.id();
                let content: Vec<Value> = js::blocks(&message)
                    .iter()
                    .filter_map(|block| match js::text(block, "type") {
                        "thinking" => {
                            if block["redacted"] == true {
                                return same.then(|| block.clone());
                            }
                            if same && js::non_empty(block, "thinkingSignature").is_some() {
                                return Some(block.clone());
                            }
                            let thinking = js::text(block, "thinking");
                            if thinking.trim().is_empty() {
                                None
                            } else if same {
                                Some(block.clone())
                            } else {
                                Some(json!({ "type": "text", "text": thinking }))
                            }
                        }
                        "text" if !same => {
                            Some(json!({ "type": "text", "text": js::text(block, "text") }))
                        }
                        "toolCall" if !same => {
                            let mut call = block.clone();
                            if let Some(fields) = call.as_object_mut() {
                                fields.shift_remove("thoughtSignature");
                            }
                            let id = js::text(block, "id");
                            let replacement = normalize(id, &message);
                            if replacement != id {
                                ids.insert(id.to_owned(), replacement.clone());
                                js::set(&mut call, "id", replacement);
                            }
                            Some(call)
                        }
                        _ => Some(block.clone()),
                    })
                    .collect();
                message["content"] = Value::Array(content);
            }
            message
        })
        .collect();
    close_orphaned_calls(converted)
}

/// Every tool call needs a result, and failed turns are never replayed.
fn close_orphaned_calls(messages: Vec<Value>) -> Vec<Value> {
    fn flush(result: &mut Vec<Value>, pending: &mut Vec<Value>, answered: &mut HashSet<String>) {
        for call in pending.drain(..) {
            if !answered.contains(js::text(&call, "id")) {
                result.push(json!({
                    "role": "toolResult",
                    "toolCallId": call["id"],
                    "toolName": call["name"],
                    "content": [{ "type": "text", "text": "No result provided" }],
                    "isError": true,
                    "timestamp": js::now_ms() as i64,
                }));
            }
        }
        answered.clear();
    }
    let mut result = Vec::with_capacity(messages.len());
    let mut pending = Vec::new();
    let mut answered = HashSet::new();
    for message in messages {
        match js::text(&message, "role") {
            "assistant" => {
                flush(&mut result, &mut pending, &mut answered);
                if matches!(js::text(&message, "stopReason"), "error" | "aborted") {
                    continue;
                }
                pending = js::blocks(&message)
                    .iter()
                    .filter(|b| js::text(b, "type") == "toolCall")
                    .cloned()
                    .collect();
            }
            "toolResult" => {
                answered.insert(js::text(&message, "toolCallId").to_owned());
            }
            "user" => flush(&mut result, &mut pending, &mut answered),
            _ => {}
        }
        result.push(message);
    }
    flush(&mut result, &mut pending, &mut answered);
    result
}

fn message_tokens(message: &Value) -> usize {
    let chars: usize = match (js::text(message, "role"), message.get("content")) {
        (_, Some(Value::String(text))) => js::length(text),
        (role, _) => js::blocks(message)
            .iter()
            .map(|block| match js::text(block, "type") {
                "text" => js::length(js::text(block, "text")),
                _ if role != "assistant" => 4800,
                "thinking" => js::length(js::text(block, "thinking")),
                _ => {
                    js::length(js::text(block, "name"))
                        + js::length(&js::stringify(&block["arguments"]))
                }
            })
            .sum(),
    };
    chars.div_ceil(4)
}

fn usage_tokens(usage: &Value) -> f64 {
    if let Some(total) = js::number(usage, "totalTokens").filter(|total| *total > 0.0) {
        return total;
    }
    ["input", "output", "cacheRead", "cacheWrite"]
        .iter()
        .filter_map(|key| js::number(usage, key).filter(|n| *n >= 0.0))
        .sum()
}

fn tool_tokens(tools: &[&Value]) -> usize {
    if tools.is_empty() {
        return 0;
    }
    let all = Value::Array(tools.iter().map(|tool| (*tool).clone()).collect());
    js::length(&js::stringify(&all)).div_ceil(4)
}

/// Current tools split into the request prefix and those the transcript loads later.
/// The last definition of a name wins and keeps the first one's position.
pub(crate) fn split_deferred_tools(context: &Context, enabled: bool) -> (Vec<&Value>, Vec<&Value>) {
    let mut tools: Vec<&Value> = Vec::new();
    for tool in &context.tools {
        match tools.iter_mut().find(|t| t["name"] == tool["name"]) {
            Some(earlier) => *earlier = tool,
            None => tools.push(tool),
        }
    }
    if !enabled {
        return (tools, Vec::new());
    }
    let mut used: Vec<&str> = Vec::new();
    let mut loaded: Vec<&str> = Vec::new();
    for message in &context.messages {
        match js::text(message, "role") {
            "assistant" => used.extend(
                js::blocks(message)
                    .iter()
                    .filter(|b| js::text(b, "type") == "toolCall")
                    .map(|b| js::text(b, "name")),
            ),
            "toolResult" => {
                let added = message["addedToolNames"].as_array().into_iter().flatten();
                loaded.extend(
                    added
                        .filter_map(Value::as_str)
                        .filter(|name| !used.contains(name)),
                );
            }
            _ => {}
        }
    }
    let (late, early) = tools
        .into_iter()
        .partition(|tool| loaded.contains(&js::text(tool, "name")));
    (early, late)
}

/// Tokens the next request will carry, anchored on the last reported usage.
pub(crate) fn estimate_tokens(context: &Context) -> f64 {
    let mut latest = f64::NEG_INFINITY;
    let mut anchor = None;
    for (index, message) in context.messages.iter().enumerate() {
        let timestamp = js::number(message, "timestamp").unwrap_or(f64::NAN);
        if js::text(message, "role") == "assistant"
            && timestamp >= latest
            && !matches!(js::text(message, "stopReason"), "aborted" | "error")
            && usage_tokens(&message["usage"]) > 0.0
        {
            anchor = Some(index);
        }
        latest = latest.max(timestamp);
    }
    let from = anchor.map_or(0, |index| index + 1);
    let trailing: usize = context.messages[from..].iter().map(message_tokens).sum();
    let prefix = match anchor {
        Some(index) => {
            let added: HashSet<&str> = context.messages[from..]
                .iter()
                .filter_map(|message| message["addedToolNames"].as_array())
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let tools: Vec<&Value> = context
                .tools
                .iter()
                .filter(|tool| added.contains(js::text(tool, "name")))
                .collect();
            return usage_tokens(&context.messages[index]["usage"])
                + (trailing + tool_tokens(&tools)) as f64;
        }
        None => {
            context
                .system_prompt
                .as_deref()
                .map_or(0, |prompt| js::length(prompt).div_ceil(4))
                + tool_tokens(&context.tools.iter().collect::<Vec<_>>())
        }
    };
    (trailing + prefix) as f64
}
