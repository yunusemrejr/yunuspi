//! Saves what a run produces and reports it, as `agent-session.js` does.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use yp_agent::{Agent, AgentEvent, BoxFuture, Listener, Message, ProviderRequest, Signal};
use yp_policy::overflow::is_context_overflow;
use yp_policy::retry::{RetryPolicy, is_retryable_assistant_error, uses_provider_cooldown};
use yp_protocol::NewEntry;

use super::{State, lock};
use crate::desktop;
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
    /// Whether this run had a good response, which restarts the retry budget.
    answered: bool,
    /// Messages the desktop app sent, by text, until they start.
    inputs: Vec<(String, String)>,
    /// Context messages sent during a turn, kept until its tool results are in (see `hold`).
    held: Vec<Message>,
}

pub struct Recorder {
    state: Arc<State>,
    retry: Option<RetryPolicy>,
    desktop: bool,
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
    pub fn new(state: Arc<State>, retry: Option<RetryPolicy>, desktop: bool) -> Self {
        Self {
            state,
            retry,
            desktop,
            notes: Mutex::default(),
        }
    }

    pub fn report(&self, report: Report) {
        lock(&self.notes).report = report;
    }

    pub fn reporting(&self) -> Report {
        lock(&self.notes).report
    }

    pub fn desktop(&self) -> bool {
        self.desktop
    }

    pub fn emit(&self, record: &Value) {
        let report = self.reporting();
        if report == Report::Quiet {
            return;
        }
        if self.desktop && report == Report::Rpc {
            if let Some(record) = desktop::event(record.clone()) {
                output::line(&record);
            }
        } else {
            output::line(record);
        }
    }

    pub fn expect_input(&self, message: &Value, id: &str) {
        let input = (user_text(message), id.to_owned());
        lock(&self.notes).inputs.push(input);
    }

    /// The app's id for a message that is starting.
    fn input_id(&self, message: &Value) -> Option<String> {
        let text = user_text(message);
        let mut notes = lock(&self.notes);
        let at = notes.inputs.iter().position(|(held, _)| *held == text)?;
        Some(notes.inputs.remove(at).1)
    }

    /// Empties the queued texts and gives them back.
    pub fn clear_queued(&self) -> (Vec<String>, Vec<String>) {
        let cleared = {
            let mut notes = lock(&self.notes);
            notes.inputs.clear();
            (
                std::mem::take(&mut notes.steering),
                std::mem::take(&mut notes.follow_up),
            )
        };
        self.queue_update();
        cleared
    }

    /// Whether the run just made had a good response before it ended.
    pub fn answered(&self) -> bool {
        lock(&self.notes).answered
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
        let mut notes = lock(&self.notes);
        notes.response = None;
        notes.answered = false;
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
        let attempt = {
            let mut notes = lock(&self.notes);
            notes.answered = true;
            std::mem::take(&mut notes.retry_attempt)
        };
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
                || lock(&self.notes).retry_attempt < policy.max_attempts_for(&last))
    }

    /// Keeps a custom message that arrived during a turn: recorded at once, it would sit between
    /// a tool call and its result, which providers reject on replay.
    pub fn hold(&self, message: Message) {
        lock(&self.notes).held.push(message);
    }

    /// Puts the messages `hold` kept on the transcript, as the JavaScript core does at the end
    /// of each turn and of the run.
    pub fn record_held(&self, agent: &Agent) {
        let held = std::mem::take(&mut lock(&self.notes).held);
        for message in held {
            // A failed save is kept in `State::save_error`, which ends the run with it.
            let _saved = self.record_custom(agent, message);
        }
    }

    /// A custom message that joins the transcript where it stands: shown, sent to the model with
    /// its next request, and saved.
    pub fn record_custom(&self, agent: &Agent, message: Message) -> Result<(), String> {
        self.emit(&json!({ "type": "message_start", "message": *message }));
        agent.append_message(message.clone());
        self.emit(&json!({ "type": "message_end", "message": *message }));
        self.save_custom(&message)
    }

    /// Writes a custom message as an entry; the host learns which held message it was.
    pub fn save_custom(&self, message: &Value) -> Result<(), String> {
        let entry = NewEntry::CustomMessage {
            custom_type: message["customType"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            content: message["content"].clone(),
            display: message["display"].as_bool().unwrap_or(false),
            details: Some(message["details"].clone()).filter(|details| !details.is_null()),
            exclude_from_context: message["excludeFromContext"] == true,
        };
        self.state
            .append_delivered(entry, message.get("deliveryId").filter(|id| !id.is_null()))
    }

    /// The id of the saved message the model has now been given, when this is that message, and
    /// whether an earlier batch held it.
    fn saved_input(&self, role: &str, message: &Value) -> Option<(String, bool)> {
        (role == "user")
            .then(|| lock(&self.state.desktop_queue).delivered(message))
            .flatten()
    }

    /// The transcript is the record if the quick receipt cannot be written.
    fn settle_input(&self, id: &str, from_earlier_batch: bool) {
        let marked = self
            .state
            .recovery()
            .and_then(|recovery| recovery.settle(id, from_earlier_batch));
        if let Err(error) = marked {
            eprintln!(
                "The saved message {id} is delivered but its receipt was not written: {error}"
            );
        }
    }

    fn record(&self, event: &AgentEvent) -> Result<(), String> {
        let mut delivered = None;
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
                lock(&self.state.desktop_queue).started(message);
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
                    match self.saved_input(role, message) {
                        Some((id, from_earlier_batch)) => {
                            // The receipt for a saved message goes in the transcript.
                            let mut kept = message.as_ref().clone();
                            kept["desktopInputId"] = id.as_str().into();
                            self.state.append(NewEntry::Message(protocol(&kept)))?;
                            self.settle_input(&id, from_earlier_batch);
                            delivered = Some(id);
                        }
                        None => self.state.append(NewEntry::Message(protocol(message)))?,
                    }
                }
                if role == "custom" {
                    self.save_custom(message)?;
                }
                if role == "assistant" {
                    lock(&self.notes).response = Some((message.clone(), provider_request.clone()));
                }
            }
            AgentEvent::AgentEnd { .. } => self.state.flush_bash()?,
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
        if let AgentEvent::MessageStart { message } = event
            && message["role"] == "user"
            && let Some(id) = self.input_id(message)
        {
            record["desktopInputId"] = id.into();
        }
        self.emit(&record);
        if let Some(id) = delivered {
            self.emit(&json!({ "type": "desktop_input_delivered", "recoveryMessageId": id }));
        }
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
