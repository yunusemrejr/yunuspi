//! Responses events into content blocks, usage and a stop reason.

use serde_json::{Value, json};

use crate::event::Event;
use crate::js::{self, num};
use crate::partial_json::parse_streaming_json;
use crate::pricing;
use crate::request::Model;
use crate::sse::Frame;
use crate::turn::{Decode, Failure, Flow, Turn};

/// An output item still streaming.
struct Slot {
    /// The provider's output index and our content index.
    index: i64,
    block: usize,
    arguments: String,
}

pub(crate) struct Stream {
    model: Model,
    slots: Vec<Slot>,
    /// Reasoning item ids and their blocks, for content that only arrives at the end.
    reasoning: Vec<(String, usize)>,
    created_at: Option<f64>,
    terminal: bool,
}

/// A provider error, with advice for the agent loop when its code is known.
fn api_error(code: Option<&str>, message: String) -> Failure {
    let mut failure = Failure::new(message);
    let allowed = code.and_then(|code| match code {
        "server_error" | "rate_limit_exceeded" => Some((code, true)),
        "invalid_prompt"
        | "model_not_found"
        | "invalid_api_key"
        | "context_length_exceeded"
        | "insufficient_quota" => Some((code, false)),
        _ => None,
    });
    if let Some((code, allowed)) = allowed {
        failure
            .retry
            .insert("retryAllowed".to_owned(), allowed.into());
        // Cooldown and overflow classifiers read the code from the text.
        if !failure.message.contains(code) {
            failure.message = format!("{code}: {}", failure.message);
        }
    }
    failure
}

fn joined(items: &Value, separator: &str) -> String {
    let parts = items.as_array().into_iter().flatten();
    let texts: Vec<&str> = parts.map(|part| js::text(part, "text")).collect();
    texts.join(separator)
}

impl Stream {
    pub fn new(model: &Model) -> Self {
        Self {
            model: model.clone(),
            slots: Vec::new(),
            reasoning: Vec::new(),
            created_at: None,
            terminal: false,
        }
    }

    fn open(&mut self, turn: &mut Turn, index: i64, item: &Value) -> Option<usize> {
        let block = match js::text(item, "type") {
            "reasoning" => json!({ "type": "thinking", "thinking": "" }),
            "message" => {
                final_answer(turn, item);
                json!({ "type": "text", "text": "" })
            }
            "function_call" => {
                let id = format!("{}|{}", js::text(item, "call_id"), js::text(item, "id"));
                let mut block = json!({ "type": "toolCall", "id": id, "name": item["name"],
                    "arguments": {} });
                if let Some(namespace) = item.get("namespace") {
                    js::set(&mut block, "namespace", namespace.clone());
                }
                block
            }
            _ => return None,
        };
        let kind = js::text(item, "type");
        let at = turn.push(block);
        self.slots.retain(|slot| slot.index != index);
        self.slots.push(Slot {
            index,
            block: at,
            arguments: js::text(item, "arguments").to_owned(),
        });
        turn.emit(match kind {
            "reasoning" => Event::ThinkingStart { content_index: at },
            "message" => Event::TextStart { content_index: at },
            _ => Event::ToolCallStart { content_index: at },
        });
        Some(at)
    }

    /// The streaming item at `index`, when it holds a block of this type.
    fn slot(&mut self, turn: &Turn, index: i64, kind: &str) -> Option<&mut Slot> {
        let content = turn.content();
        self.slots
            .iter_mut()
            .find(|slot| slot.index == index && js::text(&content[slot.block], "type") == kind)
    }

    fn thinking(&mut self, turn: &mut Turn, index: i64, delta: &str) {
        if let Some(at) = self.slot(turn, index, "thinking").map(|slot| slot.block) {
            js::append(turn.block(at), "thinking", delta);
            turn.emit(Event::ThinkingDelta {
                content_index: at,
                delta: delta.to_owned(),
            });
        }
    }

    fn text(&mut self, turn: &mut Turn, index: i64, delta: &str) {
        if let Some(at) = self.slot(turn, index, "text").map(|slot| slot.block) {
            js::append(turn.block(at), "text", delta);
            turn.emit(Event::TextDelta {
                content_index: at,
                delta: delta.to_owned(),
            });
        }
    }

    fn arguments(&mut self, turn: &mut Turn, index: i64, event: &Value, done: bool) {
        let Some(slot) = self.slot(turn, index, "toolCall") else {
            return;
        };
        let delta = if done {
            // The final text is authoritative; only an unseen suffix is a delta.
            let whole = js::text(event, "arguments");
            let unseen = whole
                .strip_prefix(slot.arguments.as_str())
                .map(str::to_owned);
            slot.arguments = whole.to_owned();
            unseen.filter(|delta| !delta.is_empty())
        } else {
            let delta = js::text(event, "delta").to_owned();
            slot.arguments.push_str(&delta);
            Some(delta)
        };
        let (at, arguments) = (slot.block, parse_streaming_json(&slot.arguments));
        turn.block(at)["arguments"] = arguments;
        if let Some(delta) = delta {
            turn.emit(Event::ToolCallDelta {
                content_index: at,
                delta,
            });
        }
    }

    fn close(&mut self, turn: &mut Turn, index: i64, item: &Value) {
        final_answer(turn, item);
        let open = self.slots.iter().find(|slot| slot.index == index);
        let Some(at) = open
            .map(|slot| slot.block)
            .or_else(|| self.open(turn, index, item))
        else {
            return;
        };
        let kind = js::text(&turn.content()[at], "type").to_owned();
        let event = match (js::text(item, "type"), kind.as_str()) {
            ("reasoning", "thinking") => {
                let signature = js::stringify(item);
                let block = turn.block(at);
                let full = [
                    joined(&item["summary"], "\n\n"),
                    joined(&item["content"], "\n\n"),
                ]
                .into_iter()
                .find(|text| !text.is_empty());
                if let Some(full) = full {
                    block["thinking"] = full.into();
                }
                js::set(block, "thinkingSignature", signature);
                let content = js::text(block, "thinking").to_owned();
                self.reasoning.push((js::text(item, "id").to_owned(), at));
                Event::ThinkingEnd {
                    content_index: at,
                    content,
                }
            }
            ("message", "text") => {
                let parts = item["content"].as_array().into_iter().flatten();
                let content: String = parts
                    .map(|part| match js::text(part, "type") {
                        "output_text" => js::text(part, "text"),
                        _ => js::text(part, "refusal"),
                    })
                    .collect();
                let mut signature = json!({ "v": 1, "id": item["id"] });
                if let Some(phase) = js::non_empty(item, "phase") {
                    js::set(&mut signature, "phase", phase);
                }
                let block = turn.block(at);
                block["text"] = content.clone().into();
                js::set(block, "textSignature", js::stringify(&signature));
                Event::TextEnd {
                    content_index: at,
                    content,
                }
            }
            ("function_call", "toolCall") => {
                let streamed = self.slots.iter().find(|slot| slot.index == index);
                let whole = js::non_empty(item, "arguments")
                    .or_else(|| {
                        streamed
                            .map(|s| s.arguments.as_str())
                            .filter(|a| !a.is_empty())
                    })
                    .unwrap_or("{}");
                let block = turn.block(at);
                block["arguments"] = parse_streaming_json(whole);
                if let Some(namespace) = item.get("namespace") {
                    js::set(block, "namespace", namespace.clone());
                }
                Event::ToolCallEnd {
                    content_index: at,
                    tool_call: block.clone(),
                }
            }
            _ => return,
        };
        turn.emit(event);
        self.slots.retain(|slot| slot.index != index);
    }

    /// The response id, usage and its price from a response object.
    fn bill(&self, turn: &mut Turn, response: &Value) {
        if let Some(id) = js::non_empty(response, "id") {
            js::set(&mut turn.message, "responseId", id);
        }
        let raw = &response["usage"];
        if !raw.is_object() {
            return;
        }
        let of = |value: &Value, key: &str| js::number(value, key).unwrap_or(0.0);
        let details = &raw["input_tokens_details"];
        let cached = of(details, "cached_tokens");
        let written = of(details, "cache_write_tokens");
        let mut usage = json!({
            "input": num((of(raw, "input_tokens") - cached - written).max(0.0)),
            "output": num(of(raw, "output_tokens")),
            "cacheReadReported": js::number(details, "cached_tokens").is_some_and(|n| n >= 0.0),
            "cacheRead": num(cached),
            "cacheWrite": num(written),
            "reasoning": num(of(&raw["output_tokens_details"], "reasoning_tokens")),
            "totalTokens": num(of(raw, "total_tokens")),
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 },
        });
        let at = self
            .created_at
            .or_else(|| pricing::created_ms(&response["created_at"]));
        pricing::calculate_cost(&self.model, &mut usage, at);
        let multiplier = match js::text(response, "service_tier") {
            "flex" => 0.5,
            "priority" if self.model.id() == "gpt-5.5" => 2.5,
            "priority" => 2.0,
            _ => 1.0,
        };
        let cost = &mut usage["cost"];
        if multiplier != 1.0 {
            let mut total = 0.0;
            for key in ["input", "output", "cacheRead", "cacheWrite"] {
                let part = of(cost, key) * multiplier;
                cost[key] = num(part);
                total += part;
            }
            cost["total"] = num(total);
        }
        let audio = ["input_tokens_details", "output_tokens_details"]
            .iter()
            .any(|key| of(&raw[*key], "audio_tokens") > 0.0);
        if audio {
            js::set(cost, "complete", false);
        }
        turn.message["usage"] = usage;
    }

    fn backfill(&self, turn: &mut Turn, output: &Value) {
        for item in output.as_array().into_iter().flatten() {
            let Some(encrypted) = js::non_empty(item, "encrypted_content") else {
                continue;
            };
            let known = self
                .reasoning
                .iter()
                .find(|(id, _)| item["type"] == "reasoning" && item["id"] == id.as_str());
            let Some(&(_, at)) = known else {
                continue;
            };
            let block = turn.block(at);
            if let Some(mut stored) = js::parse(js::text(block, "thinkingSignature"))
                && stored.is_object()
                && js::non_empty(&stored, "encrypted_content").is_none()
            {
                js::set(&mut stored, "encrypted_content", encrypted);
                block["thinkingSignature"] = js::stringify(&stored).into();
            }
        }
    }

    fn complete(&mut self, turn: &mut Turn, response: &Value) {
        if let Some(end) = response["end_turn"].as_bool() {
            js::set(&mut turn.message, "endTurn", end);
        }
        self.bill(turn, response);
        self.terminal = true;
        self.backfill(turn, &response["output"]);
        let status = response["status"].as_str().filter(|status| {
            matches!(
                *status,
                "completed" | "incomplete" | "failed" | "cancelled" | "queued" | "in_progress"
            )
        });
        let reason = js::non_empty(&response["incomplete_details"], "reason");
        let raw = match reason {
            Some(reason) => Some(format!("{}.{reason}", status.unwrap_or("undefined"))),
            None => status.map(str::to_owned),
        };
        if let Some(raw) = raw {
            js::set(&mut turn.message, "rawStopReason", raw);
        }
        let (mut stop, error) = match status {
            Some("incomplete") => match reason {
                Some("max_output_tokens") => ("length", None),
                Some(reason) => ("error", Some(format!("Response incomplete: {reason}"))),
                None => (
                    "error",
                    Some("Response incomplete without a provider reason".to_owned()),
                ),
            },
            Some("failed" | "cancelled") => ("error", None),
            _ => ("stop", None),
        };
        if stop == "stop" && turn.has_tool_call() {
            stop = "toolUse";
        }
        js::set(&mut turn.message, "stopReason", stop);
        if let Some(error) = error {
            js::set(&mut turn.message, "errorMessage", error);
        }
    }

    fn failed(&mut self, turn: &mut Turn, response: &Value) -> Failure {
        self.bill(turn, response);
        self.terminal = true;
        if response["usage"].is_object() {
            self.backfill(turn, &response["output"]);
        }
        js::set(&mut turn.message, "rawStopReason", "failed");
        let error = &response["error"];
        let message = js::non_empty(error, "message").unwrap_or("Codex response failed");
        api_error(js::non_empty(error, "code"), message.to_owned())
    }
}

fn final_answer(turn: &mut Turn, item: &Value) {
    if item["type"] == "message" && item["phase"] == "final_answer" {
        js::set(&mut turn.message, "stopReason", "stop");
    }
}

impl Decode for Stream {
    // Unlike the other APIs, a broken body carries no replay advice here.
    fn interrupted(&mut self, _turn: &mut Turn, _pending: bool) -> Result<(), Failure> {
        Err(Failure::new("terminated"))
    }

    fn frame(&mut self, turn: &mut Turn, frame: Frame) -> Result<Flow, Failure> {
        let data = frame.data.trim();
        if data.is_empty() || data == "[DONE]" {
            return Ok(Flow::More);
        }
        let event = js::parse(data).ok_or_else(|| Failure::new("Invalid Codex SSE JSON"))?;
        if self.model.id().ends_with("-astra") {
            if let Some(served) = js::non_empty(&event["response"], "model") {
                if served != self.model.id() {
                    return Err(Failure::new(format!(
                        "Codex returned model {served} for requested {}",
                        self.model.id()
                    )));
                }
            }
        }
        let Some(kind) = event["type"].as_str() else {
            return Ok(Flow::More);
        };
        let index = event["output_index"].as_i64().unwrap_or(-1);
        match kind {
            "error" => {
                let nested = &event["error"];
                let field =
                    |key: &str| js::non_empty(&event, key).or_else(|| js::non_empty(nested, key));
                let code = field("code");
                let detail = field("message").or(code).map(str::to_owned);
                let detail = detail.unwrap_or_else(|| js::stringify(&event));
                return Err(api_error(code, format!("Codex error: {detail}")));
            }
            "response.created" | "response.in_progress" => {
                let response = &event["response"];
                if let Some(id) = js::non_empty(response, "id") {
                    js::set(&mut turn.message, "responseId", id);
                }
                self.created_at = self
                    .created_at
                    .or_else(|| pricing::created_ms(&response["created_at"]));
            }
            "response.output_item.added" => {
                self.open(turn, index, &event["item"]);
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                self.thinking(turn, index, js::text(&event, "delta"));
            }
            "response.reasoning_summary_part.done" => self.thinking(turn, index, "\n\n"),
            "response.output_text.delta" | "response.refusal.delta" => {
                self.text(turn, index, js::text(&event, "delta"));
            }
            "response.function_call_arguments.delta" => {
                self.arguments(turn, index, &event, false);
            }
            "response.function_call_arguments.done" => self.arguments(turn, index, &event, true),
            "response.output_item.done" => self.close(turn, index, &event["item"]),
            "response.done" | "response.completed" | "response.incomplete" => {
                self.complete(turn, &event["response"]);
                return Ok(Flow::Done);
            }
            "response.failed" => return Err(self.failed(turn, &event["response"])),
            _ => {}
        }
        Ok(Flow::More)
    }

    fn finish(&mut self, turn: &mut Turn) -> Result<(), Failure> {
        if !self.terminal {
            return Err(Failure::new(
                "OpenAI Responses stream ended before a terminal response event",
            ));
        }
        match turn.stop_reason() {
            "pending" => Err(Failure::new("Codex stream ended without a stop reason")),
            "aborted" | "error" => {
                let message = js::non_empty(&turn.message, "errorMessage");
                Err(Failure::new(message.unwrap_or("An unknown error occurred")))
            }
            _ => Ok(()),
        }
    }
}
