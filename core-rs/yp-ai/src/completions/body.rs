//! The request body: `buildParams` and `convertMessages` of `api/openai-completions.js`.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::compat::{Compat, is_openai_endpoint};
use crate::js::{self, num};
use crate::request::{Context, Model, Options};
use crate::{pricing, transform};

pub(super) fn build(
    model: &Model,
    context: &Context,
    options: &Options,
    compat: &Compat,
    max_tokens: f64,
) -> Value {
    let effort = options
        .reasoning
        .as_deref()
        .filter(|level| !level.is_empty())
        .map(|level| model.clamp_level(level))
        .filter(|level| *level != "off");
    let retention = options.retention();
    let long = retention == "long" && compat.supports_long_cache_retention;
    let mut messages = convert_messages(model, context, compat);
    let mut params = Map::new();
    let mut put = |key: &str, value: Value| {
        params.insert(key.to_owned(), value);
    };
    put("model", model.id().into());
    put("messages", Value::Null);
    put("stream", true.into());
    let cache_key = options.session_id.as_deref().map(clamp_cache_key);
    let openai_cache = (is_openai_endpoint(model)
        || (model.provider() == "openrouter" && model.id().starts_with("openai/")))
        && retention != "none";
    let cerebras =
        retention != "none" && model.provider() == "cerebras" && model.host() == "api.cerebras.ai";
    if let Some(key) = cache_key.filter(|key| openai_cache || long || (cerebras && !key.is_empty()))
    {
        put("prompt_cache_key", key.into());
    }
    if long {
        put("prompt_cache_retention", "24h".into());
    }
    if compat.supports_usage_in_streaming {
        put("stream_options", json!({ "include_usage": true }));
    }
    if compat.supports_store {
        put("store", false.into());
    }
    let max_field = if compat.max_tokens_field == "max_tokens" {
        "max_tokens"
    } else {
        "max_completion_tokens"
    };
    put(max_field, num(max_tokens));
    if let Some(temperature) = options.temperature {
        put("temperature", num(temperature));
    }

    let deferred: HashSet<&str> = if compat.kimi_deferred_tools {
        context.messages.iter().flat_map(added_tools).collect()
    } else {
        HashSet::new()
    };
    let mut active: Vec<&Value> = context
        .tools
        .iter()
        .filter(|tool| !deferred.contains(js::text(tool, "name")))
        .collect();
    let mut tools = None;
    if !active.is_empty() {
        // The same tool set must serialize identically whatever order it was registered in.
        if pricing::is_direct_deepseek(model)
            || (compat.session_affinity_format == "openrouter"
                && model.id().to_ascii_lowercase().contains("deepseek"))
        {
            active.sort_by(|a, b| js::text(a, "name").cmp(js::text(b, "name")));
        }
        tools = Some(convert_tools(&active, compat));
        if compat.zai_tool_stream {
            put("tool_stream", true.into());
        }
    } else if context.messages.iter().any(is_tool_history) {
        // Proxies in front of Anthropic require `tools` once the history has calls.
        tools = Some(Vec::new());
    }
    if compat.cache_control_format.as_deref() == Some("anthropic") && retention != "none" {
        let mut control = json!({ "type": "ephemeral" });
        if long {
            js::set(&mut control, "ttl", "1h");
        }
        mark_cache(&mut messages, tools.as_deref_mut(), &control);
    }
    if let Some(tools) = tools {
        put("tools", tools.into());
    }
    if let Some(choice) = options.tool_choice.as_ref().filter(|c| !c.is_null()) {
        put("tool_choice", choice.clone());
    }
    if let Some(priority) = model.compat("vllmPriority") {
        put("priority", priority.clone());
    }
    params["messages"] = messages.into();
    apply_thinking(model, options, compat, effort, max_tokens, &mut params);

    if let Some(routing) = model.compat("openRouterRouting") {
        params.insert("provider".to_owned(), routing.clone());
    }
    if let Some(routing) = model.compat("vercelGatewayRouting") {
        let gateway: Map<String, Value> = ["only", "order"]
            .iter()
            .filter_map(|key| Some(((*key).to_owned(), routing.get(*key)?.clone())))
            .collect();
        if !gateway.is_empty() {
            params.insert("providerOptions".to_owned(), json!({ "gateway": gateway }));
        }
    }
    // Last, so custom keys override the named request fields.
    let sampling = [
        model.0["samplingParams"].as_object(),
        options.sampling_params.as_ref(),
    ];
    for (key, value) in sampling.into_iter().flatten().flatten() {
        params.insert(key.clone(), value.clone());
    }
    Value::Object(params)
}

pub(crate) fn clamp_cache_key(key: &str) -> String {
    key.chars().take(64).collect()
}

/// Turns the thinking level into whichever fields this provider reads.
fn apply_thinking(
    model: &Model,
    options: &Options,
    compat: &Compat,
    effort: Option<&str>,
    max_tokens: f64,
    params: &mut Map<String, Value>,
) {
    let reasoning = model.reasoning();
    let off = model.level("off");
    let off_allowed = off != Some(&Value::Null);
    let off_word = off
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| "none".into());
    // `thinkingLevelMap[effort] ?? effort`
    let word = |level: &str| {
        model
            .level(level)
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| level.into())
    };
    let budget = if effort.is_none() && reasoning && off_allowed {
        model.compat("thinkingTokenBudgetOff").cloned()
    } else {
        effort.filter(|_| reasoning).and_then(|level| {
            let budget = thinking_budget(level, &options.thinking_budgets);
            let budget = budget.min((max_tokens - 1024.0).max(0.0));
            (budget > 0.0).then(|| num(budget))
        })
    };
    let mut put = |key: &str, value: Value| {
        params.insert(key.to_owned(), value);
    };
    let supports_effort = compat.supports_reasoning_effort;
    let on = effort.is_some();
    let format = compat.thinking_format.as_str();
    match format {
        "zai" if reasoning => {
            if on {
                put(
                    "thinking",
                    json!({ "type": "enabled", "clear_thinking": false }),
                );
            } else if off_allowed {
                put("thinking", json!({ "type": "disabled" }));
            }
            if let Some(level) = effort.filter(|_| supports_effort) {
                let mapped = model.level(level).cloned().unwrap_or_else(|| level.into());
                if mapped.is_string() {
                    put("reasoning_effort", mapped);
                }
            }
        }
        "qwen" if reasoning => {
            if on || off_allowed {
                put("enable_thinking", on.into());
            }
            if let Some(level) = effort.filter(|_| supports_effort)
                && word(level).is_string()
            {
                put("reasoning_effort", word(level));
            }
        }
        "qwen-chat-template" if reasoning => {
            if on || off_allowed {
                let values = json!({ "enable_thinking": on, "preserve_thinking": true });
                put("chat_template_kwargs", values);
            }
        }
        "chat-template" if reasoning => {
            if let Some(values) = template_values(model, "chatTemplateKwargs", effort, &budget) {
                put("chat_template_kwargs", values);
            }
            if let Some(level) = effort.filter(|_| model.flag("supportsReasoningEffort", false)) {
                put("reasoning_effort", word(level));
            }
        }
        "baseten" if reasoning => {
            if let Some(values) = template_values(model, "chatTemplateArgs", effort, &budget) {
                put("chat_template_args", values);
            }
            if supports_effort {
                let mapped = model.level(effort.unwrap_or("off")).cloned();
                if let Some(mapped) = mapped.or_else(|| effort.map(Value::from))
                    && mapped.is_string()
                {
                    put("reasoning_effort", mapped);
                }
            }
        }
        "deepseek" | "enabled" if reasoning => {
            if on {
                put("thinking", json!({ "type": "enabled" }));
            } else if off_allowed {
                put("thinking", json!({ "type": "disabled" }));
            }
            if let Some(level) = effort.filter(|_| supports_effort) {
                put("reasoning_effort", word(level));
            }
        }
        "openrouter" if reasoning => {
            if let Some(level) = effort {
                put("reasoning", json!({ "effort": word(level) }));
            } else if off_allowed {
                put("reasoning", json!({ "effort": off_word }));
            }
        }
        "ant-ling" if reasoning && on => {
            if let Some(mapped) = effort.and_then(|level| model.level(level))
                && mapped.is_string()
            {
                put("reasoning", json!({ "effort": mapped }));
            }
        }
        "together" if reasoning => {
            if on || off_allowed {
                put("reasoning", json!({ "enabled": on }));
            }
            if let Some(level) = effort.filter(|_| supports_effort) {
                put("reasoning_effort", word(level));
            }
        }
        "string-thinking" if reasoning => {
            if let Some(level) = effort {
                put("thinking", word(level));
            } else if off_allowed {
                put("thinking", off_word);
            }
        }
        _ if reasoning && supports_effort => {
            if let Some(level) = effort {
                put("reasoning_effort", word(level));
            } else if let Some(off) = off.filter(|v| v.is_string())
                && model.compat("thinkingTokenBudgetOff").is_none()
            {
                put("reasoning_effort", off.clone());
            }
        }
        _ => {}
    }
    // Reasoning and the answer share `max_tokens`, so a budget field caps the former.
    let field = model
        .compat("thinkingTokenBudgetField")
        .and_then(Value::as_str)
        .or_else(|| {
            model
                .flag("supportsThinkingTokenBudget", false)
                .then_some("thinking_token_budget")
        });
    if let (Some(field), Some(budget)) = (field, budget) {
        put(field, budget);
    }
}

pub(crate) fn thinking_budget(level: &str, custom: &Map<String, Value>) -> f64 {
    let level = if matches!(level, "xhigh" | "max" | "ultra") {
        "high"
    } else {
        level
    };
    let default = match level {
        "minimal" => 1024.0,
        "low" => 2048.0,
        "medium" => 8192.0,
        _ => 16384.0,
    };
    custom.get(level).and_then(Value::as_f64).unwrap_or(default)
}

fn template_values(
    model: &Model,
    key: &str,
    effort: Option<&str>,
    budget: &Option<Value>,
) -> Option<Value> {
    let values: Map<String, Value> = model
        .compat(key)?
        .as_object()?
        .iter()
        .filter_map(|(name, value)| {
            let resolved = if !value.is_object() && !value.is_array() && !value.is_null() {
                Some(value.clone())
            } else if value.is_null() {
                Some(Value::Null)
            } else if effort.is_none() && value["omitWhenOff"] == true {
                None
            } else if value["$var"] == "thinking.enabled" {
                Some(effort.is_some().into())
            } else if value["$var"] == "thinking.budget" {
                budget.clone()
            } else {
                match model.level(effort.unwrap_or("off")) {
                    None => effort.map(Value::from),
                    Some(mapped) => mapped.is_string().then(|| mapped.clone()),
                }
            };
            Some((name.clone(), resolved?))
        })
        .collect();
    (!values.is_empty()).then_some(Value::Object(values))
}

fn added_tools(message: &Value) -> impl Iterator<Item = &str> {
    let names = (js::text(message, "role") == "toolResult")
        .then(|| message["addedToolNames"].as_array())
        .flatten();
    names.into_iter().flatten().filter_map(Value::as_str)
}

fn is_tool_history(message: &Value) -> bool {
    match js::text(message, "role") {
        "toolResult" => true,
        "assistant" => js::blocks(message)
            .iter()
            .any(|b| js::text(b, "type") == "toolCall"),
        _ => false,
    }
}

fn convert_tools(tools: &[&Value], compat: &Compat) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            let mut function = json!({
                "name": tool["name"],
                "description": tool["description"],
                "parameters": tool["parameters"],
            });
            // Only where supported: some providers reject unknown fields.
            if compat.supports_strict_mode {
                js::set(&mut function, "strict", false);
            }
            json!({ "type": "function", "function": function })
        })
        .collect()
}

/// Anthropic-style cache breakpoints: instructions, last tool, last text.
fn mark_cache(messages: &mut [Value], tools: Option<&mut [Value]>, control: &Value) {
    let mark = |message: &mut Value| -> bool {
        match message.get_mut("content") {
            Some(Value::String(text)) if !text.is_empty() => {
                let text = std::mem::take(text);
                message["content"] =
                    json!([{ "type": "text", "text": text, "cache_control": control }]);
                true
            }
            Some(Value::Array(parts)) => parts
                .iter_mut()
                .rev()
                .find(|part| js::text(part, "type") == "text")
                .map(|part| js::set(part, "cache_control", control.clone()))
                .is_some(),
            _ => false,
        }
    };
    if let Some(instructions) = messages
        .iter_mut()
        .find(|m| matches!(js::text(m, "role"), "system" | "developer"))
    {
        mark(instructions);
    }
    if let Some(last) = tools.and_then(|tools| tools.last_mut()) {
        js::set(last, "cache_control", control.clone());
    }
    for message in messages.iter_mut().rev() {
        if matches!(js::text(message, "role"), "user" | "assistant" | "tool") && mark(message) {
            break;
        }
    }
}

/// One entry of OpenRouter's `reasoning_details`.
pub(super) fn is_reasoning_detail(detail: &Value) -> bool {
    let Some(fields) = detail.as_object() else {
        return false;
    };
    let optional = |key: &str, ok: fn(&Value) -> bool| fields.get(key).is_none_or(ok);
    let common = optional("id", |v| v.is_null() || v.is_string())
        && optional("format", Value::is_string)
        && optional("index", Value::is_number);
    let has = |key: &str| fields.get(key).is_some_and(Value::is_string);
    common
        && match js::text(detail, "type") {
            "reasoning.summary" => has("summary"),
            "reasoning.encrypted" => has("data"),
            "reasoning.text" => {
                has("text") && optional("signature", |v| v.is_null() || v.is_string())
            }
            _ => false,
        }
}

fn replayed_details(thinking: &[&Value], calls: &[&Value]) -> Option<Value> {
    let signed = thinking.iter().find_map(|block| {
        let parsed = js::parse(js::non_empty(block, "thinkingSignature")?)?;
        let details = parsed.as_array()?;
        (!details.is_empty() && details.iter().all(is_reasoning_detail)).then_some(parsed)
    });
    signed.or_else(|| {
        let legacy: Vec<Value> = calls
            .iter()
            .filter_map(|call| js::parse(js::non_empty(call, "thoughtSignature")?))
            .filter(|detail| {
                is_reasoning_detail(detail)
                    && detail["type"] == "reasoning.encrypted"
                    && js::non_empty(detail, "id").is_some()
                    && js::non_empty(detail, "data").is_some()
            })
            .collect();
        (!legacy.is_empty()).then_some(Value::Array(legacy))
    })
}

fn image_part(block: &Value) -> Value {
    let url = format!(
        "data:{};base64,{}",
        js::text(block, "mimeType"),
        js::text(block, "data")
    );
    json!({ "type": "image_url", "image_url": { "url": url } })
}

fn normalize_id(model: &Model, id: &str) -> String {
    // Responses ids are `call_id|item_id`, far longer than Chat Completions accepts.
    if let Some((call, item)) = id.split_once('|') {
        let clean = |part: &str| -> String {
            part.chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect()
        };
        let (call, item) = (clean(call), clean(item));
        let combined = if item.is_empty() {
            call.clone()
        } else {
            format!("{call}_{item}")
        };
        if combined.len() <= 40 {
            return combined;
        }
        let hash: String = js::short_hash(id).chars().take(8).collect();
        let keep = (40 - hash.len() - 1).max(1).min(call.len());
        return format!("{}_{hash}", &call[..keep]);
    }
    if model.provider() == "openai" {
        return id.chars().take(40).collect();
    }
    id.to_owned()
}

fn convert_messages(model: &Model, context: &Context, compat: &Compat) -> Vec<Value> {
    let history = transform::transform(&context.messages, model, &|id, _| normalize_id(model, id));
    let mut out = Vec::new();
    if let Some(prompt) = context.system_prompt.as_deref().filter(|p| !p.is_empty()) {
        let role = if model.reasoning() && compat.supports_developer_role {
            "developer"
        } else {
            "system"
        };
        out.push(json!({ "role": role, "content": prompt }));
    }
    let bridge = || json!({ "role": "assistant", "content": "I have processed the tool results." });
    let mut after_tool = false;
    let mut index = 0;
    while index < history.len() {
        let message = &history[index];
        index += 1;
        let role = js::text(message, "role");
        if compat.requires_assistant_after_tool_result && after_tool && role == "user" {
            out.push(bridge());
        }
        match role {
            "user" => {
                if let Some(text) = message["content"].as_str() {
                    out.push(json!({ "role": "user", "content": text }));
                } else {
                    let parts: Vec<Value> = js::blocks(message)
                        .iter()
                        .map(|block| match js::text(block, "type") {
                            "text" => json!({ "type": "text", "text": block["text"] }),
                            _ => image_part(block),
                        })
                        .collect();
                    if parts.is_empty() {
                        continue;
                    }
                    out.push(json!({ "role": "user", "content": parts }));
                }
            }
            "assistant" => out.extend(assistant(model, compat, message)),
            "toolResult" => {
                let mut images = Vec::new();
                let mut loaded: Vec<&str> = Vec::new();
                index -= 1;
                while index < history.len() && js::text(&history[index], "role") == "toolResult" {
                    let result = &history[index];
                    index += 1;
                    let blocks = js::blocks(result);
                    let text = blocks
                        .iter()
                        .filter(|b| js::text(b, "type") == "text")
                        .map(|b| js::text(b, "text"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    let has_images = blocks.iter().any(|b| js::text(b, "type") == "image");
                    let text = match text.as_str() {
                        "" if has_images => "(see attached image)",
                        "" => "(no tool output)",
                        text => text,
                    };
                    let mut entry = json!({
                        "role": "tool", "content": text, "tool_call_id": result["toolCallId"],
                    });
                    if compat.requires_tool_result_name
                        && let Some(name) = js::non_empty(result, "toolName")
                    {
                        js::set(&mut entry, "name", name);
                    }
                    out.push(entry);
                    if compat.kimi_deferred_tools {
                        for name in added_tools(result) {
                            if !loaded.contains(&name) {
                                loaded.push(name);
                            }
                        }
                    }
                    if model.accepts_images() {
                        images.extend(
                            blocks
                                .iter()
                                .filter(|b| js::text(b, "type") == "image")
                                .map(image_part),
                        );
                    }
                }
                after_tool = images.is_empty();
                if !images.is_empty() {
                    if compat.requires_assistant_after_tool_result {
                        out.push(bridge());
                    }
                    let note =
                        json!({ "type": "text", "text": "Attached image(s) from tool result:" });
                    images.insert(0, note);
                    out.push(json!({ "role": "user", "content": images }));
                }
                let deferred: Vec<&Value> = loaded
                    .iter()
                    .filter_map(|name| context.tools.iter().rfind(|t| js::text(t, "name") == *name))
                    .collect();
                if !deferred.is_empty() {
                    out.push(
                        json!({ "role": "system", "tools": convert_tools(&deferred, compat) }),
                    );
                }
                continue;
            }
            _ => {}
        }
        after_tool = false;
    }
    out
}

/// `None` for a turn with neither content nor tool calls, which providers refuse.
fn assistant(model: &Model, compat: &Compat, message: &Value) -> Option<Value> {
    let of = |kind: &str| -> Vec<&Value> {
        js::blocks(message)
            .iter()
            .filter(|b| js::text(b, "type") == kind)
            .collect()
    };
    let texts: Vec<&str> = of("text")
        .iter()
        .map(|b| js::text(b, "text"))
        .filter(|text| !text.trim().is_empty())
        .collect();
    let text = texts.concat();
    let thinking = of("thinking");
    let calls = of("toolCall");
    let details = replayed_details(&thinking, &calls);
    let thought: Vec<&&Value> = thinking
        .iter()
        .filter(|b| !js::text(b, "thinking").trim().is_empty())
        .collect();
    let joined = |separator: &str| {
        thought
            .iter()
            .map(|b| js::text(b, "thinking"))
            .collect::<Vec<_>>()
            .join(separator)
    };
    let empty = if compat.requires_assistant_after_tool_result {
        json!("")
    } else {
        Value::Null
    };
    let mut entry = json!({ "role": "assistant", "content": empty });
    if !thought.is_empty() && compat.requires_thinking_as_text {
        let mut parts = vec![json!({ "type": "text", "text": joined("\n\n") })];
        parts.extend(texts.iter().map(|t| json!({ "type": "text", "text": t })));
        entry["content"] = parts.into();
    } else {
        // A plain string: some models echo an array of text parts back literally.
        if !text.is_empty() {
            entry["content"] = text.into();
        }
        if let Some(first) = thought.first()
            && details.is_none()
        {
            let mut field = js::text(first, "thinkingSignature");
            if model.provider() == "opencode-go" && field == "reasoning" {
                field = "reasoning_content";
            }
            if matches!(field, "reasoning" | "reasoning_content" | "reasoning_text") {
                js::set(&mut entry, field, joined("\n"));
            }
        }
    }
    if !calls.is_empty() {
        let calls: Vec<Value> = calls
            .iter()
            .map(|call| {
                json!({
                    "id": call["id"],
                    "type": "function",
                    "function": { "name": call["name"], "arguments": js::stringify(&call["arguments"]) },
                })
            })
            .collect();
        js::set(&mut entry, "tool_calls", calls);
    }
    if let Some(details) = details {
        js::set(&mut entry, "reasoning_details", details);
    }
    if compat.requires_reasoning_content
        && model.reasoning()
        && entry.get("reasoning_content").is_none()
    {
        js::set(&mut entry, "reasoning_content", "");
    }
    let has_content = match &entry["content"] {
        Value::String(text) => !text.is_empty(),
        Value::Array(parts) => !parts.is_empty(),
        _ => false,
    };
    (has_content || entry.get("tool_calls").is_some()).then_some(entry)
}
