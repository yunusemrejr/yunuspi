//! The questions a front end asks about the session, and the small changes it makes.

use serde_json::{Value, json};
use yp_ai::Model;
use yp_policy::compaction::estimate_context_tokens;
use yp_protocol::NewEntry;

use super::record::protocol;
use super::{Session, lock};
use crate::config::Config;
use crate::desktop;

impl Session {
    /// The host's catalog when there is one (see [`Session::refresh_catalog`]), else
    /// `models.json` read again from disk, so a model added meanwhile shows up.
    pub fn available_models(&self) -> Result<Vec<Value>, String> {
        if let Some(catalog) = &*lock(&self.runtime.catalog) {
            return Ok(catalog.available());
        }
        Config::load().map(|config| config.available_models())
    }

    pub fn thinking_levels(&self) -> Vec<&'static str> {
        Model(lock(&self.state.model).clone()).thinking_levels()
    }

    /// Takes the nearest level the model offers. `automatic` marks a change the harness makes on its own
    /// (economy, adaptive effort, an overrun retry): the announcement says so, and a front end keeps the
    /// user's own level for the next start.
    pub async fn set_thinking_level(&self, level: &str, automatic: bool) -> Result<(), String> {
        let level = Model(lock(&self.state.model).clone())
            .clamp_level(level)
            .to_owned();
        let previous = lock(&self.state.thinking).clone();
        if level == previous {
            return Ok(());
        }
        self.state.append(NewEntry::ThinkingLevelChange {
            thinking_level: level.clone(),
        })?;
        self.agent.set_thinking_level(level.clone());
        let mut announced = json!({ "type": "thinking_level_changed", "level": level });
        if automatic {
            announced["automatic"] = true.into();
        }
        self.recorder.emit(&announced);
        *lock(&self.state.thinking) = level.clone();
        self.state.announce_state();
        self.emit_event(json!({
            "type": "thinking_level_select", "level": level, "previousLevel": previous,
        }))
        .await
    }

    pub fn clear_queue(&self) -> Result<Value, String> {
        self.forget_waiting()?;
        Ok(self.empty_queue())
    }

    /// Empties both queues and returns what they held.
    pub(super) fn empty_queue(&self) -> Value {
        self.agent.clear_steering_queue();
        self.agent.clear_follow_up_queue();
        self.cancel_pending_requests();
        let (steering, follow_up) = self.recorder.clear_queued();
        json!({ "steering": steering, "followUp": follow_up })
    }

    /// Whether the agent is inside a run, which ends once `agent_end` has gone out. This is what
    /// `get_state` reports; whether a prompt must queue is `Session::is_running`.
    pub fn is_streaming(&self) -> bool {
        self.agent.is_streaming()
    }

    /// One page of the conversation for the desktop app.
    pub fn desktop_history(&self, command: &Value, streaming: bool) -> Result<Value, String> {
        let limit = command["limit"].as_u64().unwrap_or(80);
        let before = command["before"].as_u64();
        let mut page = {
            let store = lock(&self.state.store);
            let branch = store.branch(None).map_err(|error| error.to_string())?;
            let records: Vec<_> = branch
                .iter()
                .map(|entry| entry.fields())
                .filter(|fields| desktop::is_shown(fields))
                .collect();
            let anchor = command["anchor"].as_str();
            desktop::history(&records, store.session_id(), limit, before, anchor)?
        };
        if page["reset"] != true {
            page["isStreaming"] = streaming.into();
            let live = self.agent.streaming_message();
            page["streamingMessage"] = live
                .filter(|held| before.is_none() && held["role"] == "assistant")
                .map_or(Value::Null, |held| desktop::message(&held));
        }
        Ok(page)
    }

    /// Counts, tokens and cost of everything in the file.
    pub fn stats(&self) -> Value {
        let store = lock(&self.state.store);
        let (mut users, mut assistants, mut calls, mut results, mut total) = (0, 0, 0, 0, 0);
        let mut tokens = [0u64; 4];
        let mut cost = 0.0;
        for entry in store.entries() {
            let fields = entry.fields();
            let kind = fields.get("type").and_then(Value::as_str);
            let usage = match kind {
                Some("message") => {
                    let message = &fields["message"];
                    total += 1;
                    match message["role"].as_str() {
                        Some("user") => users += 1,
                        Some("assistant") => {
                            assistants += 1;
                            let parts = message["content"].as_array().into_iter().flatten();
                            calls += parts.filter(|part| part["type"] == "toolCall").count();
                        }
                        Some("toolResult") => results += 1,
                        _ => {}
                    }
                    message.get("usage")
                }
                Some("compaction" | "branch_summary") => fields.get("usage"),
                _ => None,
            };
            let Some(usage) = usage else { continue };
            for (sum, key) in tokens
                .iter_mut()
                .zip(["input", "output", "cacheRead", "cacheWrite"])
            {
                *sum += usage[key].as_u64().unwrap_or(0);
            }
            if usage["cost"]["billing"] != "subscription" {
                cost += usage["cost"]["total"].as_f64().unwrap_or(0.0);
            }
        }
        let [input, output, cache_read, cache_write] = tokens;
        let mut stats = json!({
            "sessionFile": store.path(), "sessionId": store.session_id(),
            "userMessages": users, "assistantMessages": assistants, "toolCalls": calls,
            "toolResults": results, "totalMessages": total,
            "tokens": {
                "input": input, "output": output, "cacheRead": cache_read,
                "cacheWrite": cache_write, "total": tokens.iter().sum::<u64>(),
            },
            "cost": cost,
        });
        drop(store);
        if let Some(window) = lock(&self.state.model)["contextWindow"].as_u64() {
            let held: Vec<_> = self.agent.messages().iter().map(|m| protocol(m)).collect();
            let used = estimate_context_tokens(&held).tokens;
            stats["contextUsage"] = json!({
                "tokens": used as u64, "contextWindow": window,
                "percent": used / window as f64 * 100.0,
                "compactionSettings": {
                    "enabled": self.compaction.enabled,
                    "reserveTokens": self.compaction.reserve_tokens as u64,
                    "keepRecentTokens": self.compaction.keep_recent_tokens as u64,
                },
            });
        }
        stats
    }
}
