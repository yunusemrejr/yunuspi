//! The request body: `buildRequestBody` and `convertResponsesMessages`.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use crate::completions::clamp_cache_key;
use crate::js::{self, num};
use crate::request::{Context, Model, Options, PrepareError};
use crate::transform;

/// How tools loaded during the conversation are announced without changing the prefix.
#[derive(Clone, Copy, PartialEq)]
enum Deferred {
    AdditionalTools,
    ToolSearch,
}

fn id_part(part: &str) -> String {
    let safe: String = part
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    safe.trim_end_matches('_').to_owned()
}

/// A readable prefix plus a hash, so that cleaning cannot merge two distinct ids.
fn call_id(part: &str) -> String {
    let hash = js::short_hash(part);
    let prefix: String = id_part(part).chars().take(63 - hash.len()).collect();
    match prefix.trim_end_matches('_') {
        "" => format!("call_{hash}"),
        prefix => format!("{prefix}_{hash}"),
    }
}

/// Tool call ids here are `call_id|item_id`; ids from elsewhere are made to fit.
fn normalize_id(model: &Model, id: &str, source: &Value) -> String {
    let paired = matches!(model.provider(), "openai" | "openai-codex" | "opencode");
    let Some((call, item)) = id.split_once('|').filter(|_| paired) else {
        return call_id(id);
    };
    let item = item.split('|').next().unwrap_or(item);
    let foreign = source["provider"] != model.provider() || source["api"] != model.api();
    let mut item = if foreign {
        format!("fc_{}", js::short_hash(item))
    } else {
        id_part(item)
    };
    if !item.starts_with("fc_") {
        item = id_part(&format!("fc_{item}"));
    }
    format!("{}|{item}", call_id(call))
}

pub(super) fn build(
    model: &Model,
    context: &Context,
    options: &Options,
) -> Result<Value, PrepareError> {
    let mode = if model.flag("supportsAdditionalTools", false) {
        Some(Deferred::AdditionalTools)
    } else if model.flag("supportsToolSearch", false) {
        Some(Deferred::ToolSearch)
    } else {
        None
    };
    let (immediate, deferred) = transform::split_deferred_tools(context, mode.is_some());

    let mut body = Map::new();
    let mut put = |key: &str, value: Value| {
        body.insert(key.to_owned(), value);
    };
    put("model", model.id().into());
    put("store", false.into());
    put("stream", true.into());
    let prompt = context.system_prompt.as_deref().filter(|p| !p.is_empty());
    put(
        "instructions",
        prompt.unwrap_or("You are a helpful assistant.").into(),
    );
    put("input", input(model, context, &deferred, mode)?.into());
    put("text", json!({ "verbosity": "low" }));
    put("include", json!(["reasoning.encrypted_content"]));
    if let Some(session) = options.cache_session() {
        put("prompt_cache_key", clamp_cache_key(session).into());
    }
    let choice = options.tool_choice.clone().filter(|c| !c.is_null());
    put("tool_choice", choice.unwrap_or_else(|| "auto".into()));
    put("parallel_tool_calls", true.into());
    if let Some(temperature) = options.temperature {
        put("temperature", num(temperature));
    }
    if !immediate.is_empty() {
        put("tools", tools(model, &immediate, false).into());
    }
    if let Some(requested) = options.reasoning.as_deref().filter(|r| !r.is_empty())
        && model.reasoning()
    {
        // Clamped twice, as the reference does: once as asked, once as the effort sent.
        let level = model.clamp_level(model.clamp_level(requested));
        let effort = match model.level(level) {
            None if level == "off" => Some("none"),
            None => Some(level),
            Some(mapped) => mapped.as_str(),
        };
        if let Some(effort) = effort {
            put("reasoning", json!({ "effort": effort, "summary": "auto" }));
        }
    }
    Ok(Value::Object(body))
}

fn tools(model: &Model, tools: &[&Value], defer: bool) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            let mut entry = json!({ "type": "function", "name": tool["name"],
                "description": tool["description"], "parameters": tool["parameters"] });
            if model.flag("supportsStrictMode", true) {
                js::set(&mut entry, "strict", Value::Null);
            }
            if defer {
                js::set(&mut entry, "defer_loading", true);
            }
            entry
        })
        .collect()
}

fn input_content(block: &Value) -> Value {
    match js::text(block, "type") {
        "text" => json!({ "type": "input_text", "text": js::text(block, "text") }),
        _ => json!({ "type": "input_image", "detail": "auto", "image_url": format!(
            "data:{};base64,{}", js::text(block, "mimeType"), js::text(block, "data")) }),
    }
}

/// The message id and phase kept in a text block's signature.
fn text_signature(signature: &str) -> (String, Option<String>) {
    if signature.starts_with('{')
        && let Some(parsed) = js::parse(signature)
        && parsed["v"].as_f64() == Some(1.0)
        && let Some(id) = parsed["id"].as_str()
    {
        let phase = parsed["phase"]
            .as_str()
            .filter(|p| matches!(*p, "commentary" | "final_answer"));
        return (id.to_owned(), phase.map(str::to_owned));
    }
    (signature.to_owned(), None)
}

fn assistant_items(
    model: &Model,
    message: &Value,
    position: usize,
    deferred: &[&Value],
) -> Result<Vec<Value>, PrepareError> {
    let same_api = message["provider"] == model.provider() && message["api"] == model.api();
    let same_model = same_api && message["model"] == model.id();
    let mut items = Vec::new();
    let mut texts = 0;
    for block in js::blocks(message) {
        match js::text(block, "type") {
            "thinking" => {
                if let Some(signature) = js::non_empty(block, "thinkingSignature") {
                    items.push(js::parse(signature).ok_or(PrepareError::History)?);
                }
            }
            "text" => {
                let (mut id, phase) = text_signature(js::text(block, "textSignature"));
                if id.is_empty() {
                    id = match texts {
                        0 => format!("msg_pi_{position}"),
                        n => format!("msg_pi_{position}_{n}"),
                    };
                } else if js::length(&id) > 64 {
                    id = format!("msg_{}", js::short_hash(&id));
                }
                texts += 1;
                let mut item = json!({ "type": "message", "role": "assistant",
                    "content": [{ "type": "output_text", "text": js::text(block, "text"),
                        "annotations": [] }],
                    "status": "completed", "id": id });
                if let Some(phase) = phase {
                    js::set(&mut item, "phase", phase);
                }
                items.push(item);
            }
            "toolCall" => {
                let mut parts = js::text(block, "id").split('|');
                let call = parts.next().unwrap_or_default();
                // Another model's item ids would be validated against its reasoning items.
                let item_id = parts
                    .next()
                    .filter(|id| id.starts_with("fc_") && (same_model || !same_api));
                let name = js::text(block, "name");
                let mut item = json!({ "type": "function_call" });
                if let Some(id) = item_id {
                    js::set(&mut item, "id", id);
                }
                js::set(&mut item, "call_id", call);
                js::set(&mut item, "name", name);
                js::set(&mut item, "arguments", js::stringify(&block["arguments"]));
                let loaded = deferred.iter().any(|t| js::text(t, "name") == name);
                if let Some(namespace) = block.get("namespace")
                    && (same_model || loaded)
                {
                    js::set(&mut item, "namespace", namespace.clone());
                }
                items.push(item);
            }
            _ => {}
        }
    }
    Ok(items)
}

fn result_output(model: &Model, blocks: &[Value]) -> Value {
    let text = blocks
        .iter()
        .filter(|b| js::text(b, "type") == "text")
        .map(|b| js::text(b, "text"))
        .collect::<Vec<_>>()
        .join("\n");
    let images: Vec<&Value> = blocks
        .iter()
        .filter(|b| js::text(b, "type") == "image")
        .collect();
    if !images.is_empty() && model.accepts_images() {
        let mut parts = Vec::new();
        if !text.is_empty() {
            parts.push(json!({ "type": "input_text", "text": text }));
        }
        parts.extend(images.into_iter().map(input_content));
        parts.into()
    } else if !text.is_empty() {
        text.into()
    } else if images.is_empty() {
        "(no tool output)".into()
    } else {
        "(see attached image)".into()
    }
}

fn input(
    model: &Model,
    context: &Context,
    deferred: &[&Value],
    mode: Option<Deferred>,
) -> Result<Vec<Value>, PrepareError> {
    let history = transform::transform(&context.messages, model, &|id, source| {
        normalize_id(model, id, source)
    });
    let mut out = Vec::new();
    let mut loaded: HashSet<&str> = HashSet::new();
    // Counts the messages that produced something; unsigned text ids derive from it.
    let mut position = 0;
    for message in &history {
        match js::text(message, "role") {
            "user" => {
                let content: Vec<Value> = match message["content"].as_str() {
                    Some(text) => vec![json!({ "type": "input_text", "text": text })],
                    None => js::blocks(message).iter().map(input_content).collect(),
                };
                if content.is_empty() {
                    continue;
                }
                out.push(json!({ "role": "user", "content": content }));
            }
            "assistant" => {
                let items = assistant_items(model, message, position, deferred)?;
                if items.is_empty() {
                    continue;
                }
                out.extend(items);
            }
            "toolResult" => {
                let id = js::text(message, "toolCallId");
                out.push(json!({ "type": "function_call_output",
                    "call_id": id.split('|').next().unwrap_or(id),
                    "output": result_output(model, js::blocks(message)) }));
                let added: Vec<&Value> = message["addedToolNames"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter_map(|name| {
                        let tool = deferred.iter().find(|t| js::text(t, "name") == name)?;
                        loaded.insert(js::text(tool, "name")).then_some(*tool)
                    })
                    .collect();
                if !added.is_empty() && mode == Some(Deferred::AdditionalTools) {
                    out.push(json!({ "type": "additional_tools", "role": "developer",
                        "tools": tools(model, &added, false) }));
                } else if !added.is_empty() {
                    let names: Vec<&str> = added.iter().map(|t| js::text(t, "name")).collect();
                    let key = format!("{id}:{}", names.join(","));
                    let search = format!("pi_tool_load_{}", js::short_hash(&key));
                    out.push(json!({ "type": "tool_search_call", "call_id": search,
                        "execution": "client", "status": "completed",
                        "arguments": { "query": names.join(" "), "limit": names.len() } }));
                    out.push(json!({ "type": "tool_search_output", "call_id": search,
                        "execution": "client", "status": "completed",
                        "tools": tools(model, &added, true) }));
                }
            }
            _ => {}
        }
        position += 1;
    }
    Ok(out)
}
