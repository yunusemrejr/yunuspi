//! Chunks of a Chat Completions stream into content blocks, usage and a stop reason.

use std::collections::HashMap;

use serde_json::{Value, json};

use super::body::is_reasoning_detail;
use super::compat::{Compat, is_openai_endpoint};
use crate::event::Event;
use crate::js::{self, num};
use crate::partial_json::parse_streaming_json;
use crate::pricing;
use crate::request::Model;
use crate::sse::Frame;
use crate::turn::{Decode, Failure, Flow, Turn};

struct Call {
    /// Index of its content block.
    block: usize,
    /// The arguments text received so far.
    arguments: String,
}

pub(crate) struct Stream {
    model: Model,
    expects_finish_reason: bool,
    deepseek: bool,
    openrouter: bool,
    tracks_time: bool,
    dispatched_at: Option<f64>,
    created_at: Option<f64>,
    requested_tier: Option<String>,
    text: Option<usize>,
    thinking: Option<usize>,
    calls: Vec<Call>,
    by_index: HashMap<i64, usize>,
    by_id: HashMap<String, usize>,
    /// Replay data, not shown while streaming: written once as the thinking signature.
    details: Option<Vec<Value>>,
    finish_reason_seen: bool,
    receipt: pricing::Receipt,
    /// DeepSeek meters the whole answer before `[DONE]`, so a lost tail can still finish.
    completion_id: Option<String>,
    ids_match: bool,
    last_finish: Option<String>,
    confirmed_tail: bool,
}

impl Stream {
    pub fn new(model: &Model, body: &Value) -> Self {
        let tracks_time = pricing::tracks_price_time(model);
        Self {
            expects_finish_reason: Compat::of(model).supports_finish_reason,
            deepseek: pricing::is_direct_deepseek(model),
            openrouter: pricing::is_openrouter_billing(model),
            tracks_time,
            dispatched_at: tracks_time.then(js::now_ms),
            created_at: None,
            requested_tier: js::non_empty(body, "service_tier").map(str::to_owned),
            model: model.clone(),
            text: None,
            thinking: None,
            calls: Vec::new(),
            by_index: HashMap::new(),
            by_id: HashMap::new(),
            details: None,
            finish_reason_seen: false,
            receipt: pricing::Receipt::default(),
            completion_id: None,
            ids_match: true,
            last_finish: None,
            confirmed_tail: false,
        }
    }

    fn usage(&mut self, turn: &mut Turn, raw: &Value, chunk: &Value) {
        let id = js::non_empty(chunk, "id");
        if self.openrouter && id.is_some_and(|id| id != js::text(&turn.message, "responseId")) {
            return;
        }
        let tier = js::non_empty(chunk, "service_tier").or(self.requested_tier.as_deref());
        let at = self.created_at.or(self.dispatched_at);
        let mut usage = parse_usage(&self.model, raw, tier, at);
        if self.openrouter {
            pricing::apply_openrouter(&mut usage, raw, &mut self.receipt);
        }
        turn.message["usage"] = usage;
    }

    fn thinking_block(&mut self, turn: &mut Turn, signature: &str) -> usize {
        *self.thinking.get_or_insert_with(|| {
            let index = turn.push(
                json!({ "type": "thinking", "thinking": "", "thinkingSignature": signature }),
            );
            turn.emit(Event::ThinkingStart {
                content_index: index,
            });
            index
        })
    }

    fn tool_call(&mut self, turn: &mut Turn, delta: &Value) {
        let stream_index = delta["index"].as_i64();
        let id = js::non_empty(delta, "id");
        let function = &delta["function"];
        let name = js::non_empty(function, "name");
        let known = stream_index
            .and_then(|index| self.by_index.get(&index))
            .or_else(|| id.and_then(|id| self.by_id.get(id)))
            .copied();
        let at = known.unwrap_or_else(|| {
            let block = turn.push(json!({
                "type": "toolCall", "id": id.unwrap_or(""),
                "name": name.unwrap_or(""), "arguments": {},
            }));
            self.calls.push(Call {
                block,
                arguments: String::new(),
            });
            turn.emit(Event::ToolCallStart {
                content_index: block,
            });
            self.calls.len() - 1
        });
        if let Some(index) = stream_index {
            self.by_index.entry(index).or_insert(at);
        }
        let index = self.calls[at].block;
        let block = turn.block(index);
        if let Some(id) = id {
            self.by_id.insert(id.to_owned(), at);
            if js::text(block, "id").is_empty() {
                block["id"] = id.into();
            }
        }
        if let Some(name) = name
            && js::text(block, "name").is_empty()
        {
            block["name"] = name.into();
        }
        let arguments = js::text(function, "arguments").to_owned();
        if !arguments.is_empty() {
            self.calls[at].arguments.push_str(&arguments);
            block["arguments"] = parse_streaming_json(&self.calls[at].arguments);
        }
        turn.emit(Event::ToolCallDelta {
            content_index: index,
            delta: arguments,
        });
    }

    fn chunk(&mut self, turn: &mut Turn, chunk: &Value) -> Result<(), Failure> {
        if !chunk.is_object() {
            return Ok(());
        }
        if let Some(id) = js::non_empty(chunk, "id")
            && js::non_empty(&turn.message, "responseId").is_none()
        {
            js::set(&mut turn.message, "responseId", id);
        }
        if self.tracks_time && self.created_at.is_none() {
            self.created_at = pricing::created_ms(&chunk["created"]);
        }
        if let Some(model) = js::non_empty(chunk, "model")
            && model != self.model.id()
            && turn.message.get("responseModel").is_none()
        {
            js::set(&mut turn.message, "responseModel", model);
        }
        let has_usage = chunk["usage"].is_object();
        if has_usage {
            self.usage(turn, &chunk["usage"], chunk);
        }
        if self.deepseek && chunk["error"].is_object() {
            let message = js::non_empty(&chunk["error"], "message");
            return Err(Failure::new(
                message.unwrap_or("DeepSeek stream returned an error"),
            ));
        }
        let choice = &chunk["choices"][0];
        if !choice.is_object() {
            return Ok(());
        }
        // Moonshot reports usage inside the choice.
        if !has_usage && choice["usage"].is_object() {
            self.usage(turn, &choice["usage"], chunk);
        }
        if let Some(reason) = js::non_empty(choice, "finish_reason") {
            js::set(&mut turn.message, "rawStopReason", reason);
            let (stop, error) = match reason {
                "stop" | "end" => ("stop", None),
                "length" => ("length", None),
                "function_call" | "tool_calls" => ("toolUse", None),
                other => ("error", Some(format!("Provider finish_reason: {other}"))),
            };
            js::set(&mut turn.message, "stopReason", stop);
            if let Some(error) = error {
                js::set(&mut turn.message, "errorMessage", error);
            }
            self.finish_reason_seen = true;
        }
        let delta = &choice["delta"];
        if !delta.is_object() {
            return Ok(());
        }
        if let Some(text) = js::non_empty(delta, "content") {
            let index = *self.text.get_or_insert_with(|| {
                let index = turn.push(json!({ "type": "text", "text": "" }));
                turn.emit(Event::TextStart {
                    content_index: index,
                });
                index
            });
            js::append(turn.block(index), "text", text);
            turn.emit(Event::TextDelta {
                content_index: index,
                delta: text.to_owned(),
            });
        }
        // The first non-empty field only: some gateways send the same text in two.
        let reasoning = ["reasoning_content", "reasoning", "reasoning_text"]
            .into_iter()
            .find_map(|field| Some((field, js::non_empty(delta, field)?)));
        if let Some((field, text)) = reasoning {
            let signature = if self.model.provider() == "opencode-go" && field == "reasoning" {
                "reasoning_content"
            } else {
                field
            };
            let index = self.thinking_block(turn, signature);
            js::append(turn.block(index), "thinking", text);
            turn.emit(Event::ThinkingDelta {
                content_index: index,
                delta: text.to_owned(),
            });
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            self.tool_call(turn, call);
        }
        for detail in delta["reasoning_details"].as_array().into_iter().flatten() {
            if is_reasoning_detail(detail) {
                self.thinking_block(turn, "");
                append_detail(self.details.get_or_insert_default(), detail);
            }
        }
        Ok(())
    }

    fn sign_thinking(&self, turn: &mut Turn) {
        if let (Some(index), Some(details)) = (self.thinking, &self.details) {
            let signature = js::stringify(&Value::Array(details.clone()));
            turn.block(index)["thinkingSignature"] = signature.into();
        }
    }

    /// Whether DeepSeek's last frame already carried a complete, metered answer.
    fn tail_complete(&self, turn: &Turn, reason: &str) -> bool {
        if reason != "stop" && reason != "tool_calls" {
            return true;
        }
        if reason == "tool_calls" && self.calls.is_empty() {
            return false;
        }
        self.calls.iter().all(|call| {
            let block = &turn.content()[call.block];
            js::non_empty(block, "id").is_some()
                && js::non_empty(block, "name").is_some()
                && js::parse(&call.arguments).is_some_and(|args| args.is_object())
        })
    }
}

impl Decode for Stream {
    fn frame(&mut self, turn: &mut Turn, frame: Frame) -> Result<Flow, Failure> {
        if frame.data.trim().starts_with("[DONE]") {
            return Ok(Flow::Done);
        }
        if frame.data.is_empty() {
            return Ok(Flow::More);
        }
        let chunk = js::parse(&frame.data)
            .ok_or_else(|| Failure::new("Provider stream sent data that is not JSON"))?;
        let errored = frame.event.as_deref() == Some("error");
        if self.deepseek {
            if errored && !chunk["error"].is_object() {
                return Err(Failure::new("DeepSeek stream returned an error event"));
            }
            let id = js::non_empty(&chunk, "id");
            if self.completion_id.is_none() {
                self.completion_id = id.map(str::to_owned);
            }
            self.ids_match &= id.is_some() && id == self.completion_id.as_deref();
            self.last_finish = deepseek_final_reason(&chunk).filter(|_| self.ids_match);
        } else if errored || chunk.get("error").is_some_and(|e| !e.is_null()) {
            return Err(Failure::new(stream_error(&chunk)));
        }
        self.chunk(turn, &chunk)?;
        Ok(Flow::More)
    }

    fn finish(&mut self, turn: &mut Turn) -> Result<(), Failure> {
        for index in 0..turn.content().len() {
            let block = &turn.content()[index];
            match js::text(block, "type") {
                "text" => {
                    let content = js::text(block, "text").to_owned();
                    turn.emit(Event::TextEnd {
                        content_index: index,
                        content,
                    });
                }
                "thinking" => {
                    let content = js::text(block, "thinking").to_owned();
                    self.sign_thinking(turn);
                    turn.emit(Event::ThinkingEnd {
                        content_index: index,
                        content,
                    });
                }
                "toolCall" => {
                    if let Some(call) = self.calls.iter().find(|call| call.block == index) {
                        let arguments = parse_streaming_json(&call.arguments);
                        turn.block(index)["arguments"] = arguments;
                    }
                    let tool_call = turn.content()[index].clone();
                    turn.emit(Event::ToolCallEnd {
                        content_index: index,
                        tool_call,
                    });
                }
                _ => {}
            }
        }
        if turn.stop_reason() == "aborted" {
            return Err(Failure::new("Request was aborted"));
        }
        if !self.finish_reason_seen && !self.expects_finish_reason {
            let reason = if turn.has_tool_call() {
                "toolUse"
            } else {
                "stop"
            };
            js::set(&mut turn.message, "stopReason", reason);
        }
        if turn.stop_reason() == "error" {
            let message = js::non_empty(&turn.message, "errorMessage");
            return Err(Failure::new(
                message.unwrap_or("Provider returned an error stop reason"),
            ));
        }
        if (self.expects_finish_reason && !self.finish_reason_seen)
            || turn.stop_reason() == "pending"
        {
            return Err(Failure::new("Stream ended without finish_reason"));
        }
        Ok(())
    }

    fn interrupted(&mut self, turn: &mut Turn, pending: bool) -> Result<(), Failure> {
        if let Some(reason) = self.last_finish.as_deref().filter(|_| self.deepseek) {
            self.confirmed_tail = true;
            if !pending && self.tail_complete(turn, reason) {
                return Ok(());
            }
        }
        let mut failure = Failure::new("terminated");
        failure
            .retry
            .insert("responseBodyInterrupted".to_owned(), true.into());
        Err(failure)
    }

    fn abandon(&mut self, turn: &mut Turn, failure: &Failure) {
        self.sign_thinking(turn);
        let cost = &mut turn.message["usage"]["cost"];
        if failure.retry.contains_key("responseBodyInterrupted")
            && !self.confirmed_tail
            && cost.get("source").is_some()
        {
            cost["complete"] = false.into();
        }
    }
}

/// An `error` object inside a stream, as the OpenAI SDK words it.
fn stream_error(chunk: &Value) -> String {
    let error = &chunk["error"];
    let mut message = match &error["message"] {
        Value::String(text) if !text.is_empty() => text.clone(),
        Value::Null if error.is_null() => js::text(chunk, "message").to_owned(),
        Value::Null => js::stringify(error),
        other => js::stringify(other),
    };
    if let Some(raw) = js::non_empty(&error["metadata"], "raw")
        && !message.contains(raw)
    {
        message.push('\n');
        message.push_str(raw);
    }
    message
}

/// Consecutive text or summary deltas merge; encrypted entries stay separate.
fn append_detail(details: &mut Vec<Value>, detail: &Value) {
    let kind = js::text(detail, "type");
    if let Some(last) = details.last_mut()
        && js::text(last, "type") == kind
        && kind != "reasoning.encrypted"
    {
        let key = if kind == "reasoning.text" {
            "text"
        } else {
            "summary"
        };
        js::append(last, key, js::text(detail, key));
        if kind == "reasoning.text"
            && js::non_empty(last, "signature").is_none()
            && let Some(signature) = detail.get("signature")
        {
            js::set(last, "signature", signature.clone());
        }
        for key in ["id", "format", "index"] {
            let missing = last.get(key).is_none_or(|v| v.is_null() || v == "");
            if let Some(value) = detail.get(key).filter(|_| missing) {
                js::set(last, key, value.clone());
            }
        }
        return;
    }
    details.push(detail.clone());
}

fn deepseek_final_reason(chunk: &Value) -> Option<String> {
    let choices = chunk["choices"].as_array().filter(|c| c.len() == 1)?;
    let choice = &choices[0];
    let reason = js::non_empty(choice, "finish_reason")?;
    let known = [
        "stop",
        "length",
        "tool_calls",
        "content_filter",
        "insufficient_system_resource",
        "aborted",
    ];
    if chunk["object"] != "chat.completion.chunk"
        || !chunk["error"].is_null()
        || choice["index"] != 0
        || !known.contains(&reason)
    {
        return None;
    }
    let quiet = choice["delta"].as_object()?.iter().all(|(field, value)| {
        field == "role"
            || value.is_null()
            || value == ""
            || value.as_array().is_some_and(Vec::is_empty)
    });
    let usage = &chunk["usage"];
    let meter = |key: &str| js::count(usage.get(key));
    let hits = meter("prompt_cache_hit_tokens")?;
    let prompt = meter("prompt_tokens")?;
    let balanced = prompt + meter("completion_tokens")? == meter("total_tokens")?
        && hits + meter("prompt_cache_miss_tokens")? == prompt;
    let cached = usage["prompt_tokens_details"].get("cached_tokens");
    let consistent = cached.is_none_or(|cached| cached.as_f64() == Some(hits));
    let tools = usage.get("server_tool_use").is_none_or(|meters| {
        meters
            .as_object()
            .is_some_and(|m| m.values().all(|v| js::count(Some(v)).is_some()))
    });
    (quiet && balanced && consistent && tools).then(|| reason.to_owned())
}

/// Providers disagree on where cache hits are reported; `completion_tokens` already
/// includes reasoning.
fn parse_usage(model: &Model, raw: &Value, tier: Option<&str>, at: Option<f64>) -> Value {
    let details = &raw["prompt_tokens_details"];
    let first = |values: &[&Value]| {
        values
            .iter()
            .find(|v| !v.is_null())
            .and_then(|v| v.as_f64())
    };
    let reads = [
        &details["cached_tokens"],
        &raw["prompt_cache_hit_tokens"],
        &raw["cached_tokens"],
    ];
    let cache_read = first(&reads).unwrap_or(0.0);
    let cache_write = first(&[
        &details["cache_write_tokens"],
        &details["cache_creation_input_tokens"],
    ])
    .unwrap_or(0.0);
    let prompt = js::number(raw, "prompt_tokens").unwrap_or(0.0);
    let input = (prompt - cache_read - cache_write).max(0.0);
    let output = js::number(raw, "completion_tokens").unwrap_or(0.0);
    let reported = reads.iter().any(|v| v.as_f64().is_some_and(|n| n >= 0.0));
    let completion = &raw["completion_tokens_details"];
    let reasoning = [&completion["reasoning_tokens"], &raw["reasoning_tokens"]]
        .into_iter()
        .find(|v| !v.is_null());
    let reasoning = js::count(reasoning).map_or(0.0, |n| n.min(output));
    let mut usage = json!({
        "input": num(input), "output": num(output), "cacheRead": num(cache_read),
        "cacheWrite": num(cache_write), "reasoning": num(reasoning),
        "totalTokens": num(input + output + cache_read + cache_write),
        "cost": {}, "cacheReadReported": reported,
    });
    pricing::calculate_cost(model, &mut usage, at);
    if model.provider() == "deepinfra"
        && model.host() == "api.deepinfra.com"
        && let Some(billed) = js::number(raw, "estimated_cost").filter(|n| *n >= 0.0)
    {
        let cost = &mut usage["cost"];
        cost["estimatedTotal"] = cost["total"].clone();
        cost["total"] = num(billed);
        cost["source"] = "provider-estimate".into();
        cost["complete"] = true.into();
    }
    let whole = ["prompt_tokens", "completion_tokens"]
        .iter()
        .all(|key| js::count(raw.get(*key)).is_some());
    pricing::apply_deepseek(model, &mut usage, raw, at, !whole || !reported);
    let audio = [details, completion]
        .iter()
        .any(|d| js::number(d, "audio_tokens").is_some_and(|n| n > 0.0));
    let cost = &mut usage["cost"];
    if audio && cost["source"] == "estimate" {
        cost["complete"] = false.into();
    }
    if model.provider() == "openai" {
        // Priority and flex multipliers are not priced here: such a total is partial.
        cost["serviceTier"] = tier.unwrap_or("default").into();
        if tier.is_some_and(|t| !matches!(t, "auto" | "default" | "standard")) {
            cost["complete"] = false.into();
        } else if is_openai_endpoint(model) {
            cost["multiplier"] = 1.into();
        }
    }
    usage
}
