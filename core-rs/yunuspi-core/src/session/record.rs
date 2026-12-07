//! Saves what a run produces and reports it, as `agent-session.js` does.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use yp_agent::{AgentEvent, BoxFuture, Listener, Message, ProviderRequest, Signal};
use yp_policy::overflow::is_context_overflow;
use yp_policy::retry::{RetryPolicy, is_retryable_assistant_error, uses_provider_cooldown};
use yp_protocol::NewEntry;

use super::{State, lock};
use crate::output;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Report {
    #[default]
    Quiet,
    /// JSON print mode, which announces the record that closes it.
    Print,
    Rpc,
}

#[derive(Default)]
struct Notes {
    report: Report,
    /// Texts waiting in the queues, for `queue_update`.
    steering: Vec<String>,
    follow_up: Vec<String>,
    /// Results saved as each finished, so their `message_end` is not saved again.
    saved_results: HashSet<String>,
    response: Option<(Message, Option<ProviderRequest>)>,
    retry_attempt: u32,
}

pub struct Recorder {
    state: Arc<State>,
    retry: Option<RetryPolicy>,
    notes: Mutex<Notes>,
}

fn user_text(message: &Value) -> String {
    let blocks = message["content"].as_array().into_iter().flatten();
    blocks.filter_map(|block| block["text"].as_str()).collect()
}

pub fn protocol(message: &Value) -> yp_protocol::Message<'static> {
    yp_protocol::Message::new(message.as_object().cloned().unwrap_or_default())
}

impl Recorder {
    pub fn new(state: Arc<State>, retry: Option<RetryPolicy>) -> Self {
        Self {
            state,
            retry,
            notes: Mutex::default(),
        }
    }

    pub fn report(&self, report: Report) {
        lock(&self.notes).report = report;
    }

    pub fn reporting(&self) -> Report {
        lock(&self.notes).report
    }

    pub fn emit(&self, record: &Value) {
        if self.reporting() != Report::Quiet {
            output::line(record);
        }
    }

    fn queue_update(&self) {
        let record = {
            let notes = lock(&self.notes);
            json!({ "type": "queue_update", "steering": notes.steering, "followUp": notes.follow_up })
        };
        self.emit(&record);
    }

    pub fn queued(&self, follow_up: bool, message: &Value) {
        {
            let mut notes = lock(&self.notes);
            let queue = if follow_up {
                &mut notes.follow_up
            } else {
                &mut notes.steering
            };
            queue.push(user_text(message));
        }
        self.queue_update();
    }

    fn delivered(&self, message: &Value) {
        let text = user_text(message);
        let removed = {
            let mut notes = lock(&self.notes);
            let notes = &mut *notes;
            [&mut notes.steering, &mut notes.follow_up]
                .into_iter()
                .find_map(|queue| {
                    let at = queue.iter().position(|held| *held == text)?;
                    Some(queue.remove(at))
                })
        };
        if removed.is_some() {
            self.queue_update();
        }
    }

    /// The last response of the run just made, and what produced it.
    pub fn response(&self) -> Option<(Message, Option<ProviderRequest>)> {
        lock(&self.notes).response.clone()
    }

    pub fn clear_response(&self) {
        lock(&self.notes).response = None;
    }

    pub fn retry_attempt(&self, attempt: u32) {
        lock(&self.notes).retry_attempt = attempt;
    }

    /// A good response ends a retry series at once, not when its run ends.
    fn end_retries(&self, response: &Value) {
        if response["stopReason"] == "error"
            || is_retryable_assistant_error(&mut protocol(response))
        {
            return;
        }
        let attempt = std::mem::take(&mut lock(&self.notes).retry_attempt);
        if attempt > 0 {
            self.emit(&json!({ "type": "auto_retry_end", "success": true, "attempt": attempt }));
        }
    }

    fn will_retry(&self, messages: &[Message]) -> bool {
        let Some(policy) = self.retry.as_ref().filter(|policy| policy.enabled) else {
            return false;
        };
        let Some(last) = messages
            .iter()
            .rev()
            .find(|held| held["role"] == "assistant")
        else {
            return false;
        };
        let mut last = protocol(last);
        let window = lock(&self.state.model)["contextWindow"].as_f64();
        !is_context_overflow(&last, window)
            && is_retryable_assistant_error(&mut last)
            && (uses_provider_cooldown(&last)
                || lock(&self.notes).retry_attempt < policy.max_retries)
    }

    fn record(&self, event: &AgentEvent) -> Result<(), String> {
        match event {
            // Saved before the tool runs, so a crash leaves a trace of the call.
            AgentEvent::ToolRunBegin { id, .. } => {
                return self.state.append(NewEntry::Custom {
                    custom_type: "tool-start-v1".to_owned(),
                    data: Some(json!({ "toolCallId": id })),
                });
            }
            // Parallel results are saved as each one finishes.
            AgentEvent::ToolResultReady { message } => {
                self.state.append(NewEntry::Message(protocol(message)))?;
                if let Some(id) = message["toolCallId"].as_str() {
                    lock(&self.notes).saved_results.insert(id.to_owned());
                }
                return Ok(());
            }
            AgentEvent::MessageStart { message } if message["role"] == "user" => {
                self.delivered(message);
            }
            AgentEvent::MessageEnd {
                message,
                provider_request,
            } => {
                let role = message["role"].as_str().unwrap_or_default();
                let saved = role == "toolResult"
                    && message["toolCallId"]
                        .as_str()
                        .is_some_and(|id| lock(&self.notes).saved_results.remove(id));
                if matches!(role, "user" | "assistant" | "toolResult") && !saved {
                    self.state.append(NewEntry::Message(protocol(message)))?;
                }
                if role == "assistant" {
                    lock(&self.notes).response = Some((message.clone(), provider_request.clone()));
                }
            }
            _ => {}
        }
        let report = self.reporting();
        if report == Report::Quiet {
            return Ok(());
        }
        let mut record = output::json_event(event);
        match event {
            AgentEvent::AgentStart if report == Report::Print => {
                record["settlementEvent"] = "print_settled".into();
            }
            AgentEvent::AgentEnd {
                messages, aborted, ..
            } => record["willRetry"] = (!aborted && self.will_retry(messages)).into(),
            _ => {}
        }
        output::line(&record);
        if let AgentEvent::MessageEnd { message, .. } = event
            && message["role"] == "assistant"
        {
            self.end_retries(message);
        }
        Ok(())
    }
}

impl Listener for Recorder {
    fn on_event<'a>(
        &'a self,
        event: &'a AgentEvent,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(std::future::ready(self.record(event)))
    }
}
