//! What the extension host asks of the session (`docs/EXTENSION-HOST.md`, "Requests from the
//! host"), and the `input` request that every user text passes through first.

use std::rc::Rc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::sync::Notify;
use yp_agent::{Aborter, Message, abort_pair, message};
use yp_host::LocalFuture;
use yp_protocol::NewEntry;

use super::{Session, State, lock, now_ms, text, user_message};

static NEXT_BACKGROUND_ABORT: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct BusyCounts {
    runs: usize,
    settling: usize,
    routing: usize,
    compacting: usize,
}

impl BusyCounts {
    fn active(&self) -> bool {
        self.runs + self.routing + self.compacting > 0
    }
}

/// How many runs and compactions are in progress, and who waits for none.
#[derive(Default)]
pub struct Busy {
    counts: Mutex<BusyCounts>,
    aborts: AtomicUsize,
    idle: Notify,
}

pub struct Run(Arc<Busy>);

impl Drop for Run {
    fn drop(&mut self) {
        let idle = {
            let mut counts = lock(&self.0.counts);
            counts.runs = counts.runs.saturating_sub(1);
            !counts.active()
        };
        if idle {
            self.0.idle.notify_waiters();
        }
    }
}

pub struct Routing(Arc<Busy>);

impl Drop for Routing {
    fn drop(&mut self) {
        let idle = {
            let mut counts = lock(&self.0.counts);
            counts.routing = counts.routing.saturating_sub(1);
            !counts.active()
        };
        if idle {
            self.0.idle.notify_waiters();
        }
    }
}

pub struct Settling(Arc<Busy>);

impl Drop for Settling {
    fn drop(&mut self) {
        let mut counts = lock(&self.0.counts);
        counts.settling = counts.settling.saturating_sub(1);
    }
}

pub struct Compacting(Arc<Busy>);

impl Drop for Compacting {
    fn drop(&mut self) {
        let idle = {
            let mut counts = lock(&self.0.counts);
            counts.compacting = counts.compacting.saturating_sub(1);
            !counts.active()
        };
        if idle {
            self.0.idle.notify_waiters();
        }
    }
}

impl Busy {
    fn active(&self) -> bool {
        lock(&self.counts).active()
    }

    pub fn is_compacting(&self) -> bool {
        lock(&self.counts).compacting > 0
    }

    pub fn takes_messages(&self) -> bool {
        let counts = lock(&self.counts);
        counts.runs > counts.settling && counts.compacting == 0
    }

    pub fn route(self: &Arc<Self>) -> Routing {
        lock(&self.counts).routing += 1;
        Routing(self.clone())
    }

    /// An abort also drops the messages still on their way in.
    pub fn abort(&self) {
        self.aborts.fetch_add(1, Ordering::SeqCst);
    }

    pub fn aborts(&self) -> usize {
        self.aborts.load(Ordering::SeqCst)
    }

    pub fn settle(self: &Arc<Self>) -> Settling {
        lock(&self.counts).settling += 1;
        Settling(self.clone())
    }

    pub fn begin(self: &Arc<Self>) -> Run {
        lock(&self.counts).runs += 1;
        Run(self.clone())
    }

    /// Atomically begins a run only if no non-settling run or compaction is active.
    /// A settling run has already finished its loop and no longer takes queued messages, so a new
    /// run may start as in the JavaScript core.
    pub fn try_begin_run(self: &Arc<Self>) -> Option<Run> {
        let mut counts = lock(&self.counts);
        if counts.runs > counts.settling || counts.compacting > 0 {
            return None;
        }
        counts.runs += 1;
        Some(Run(self.clone()))
    }

    /// Marks an in-progress compaction (manual, threshold, or overflow).
    pub fn compacting(self: &Arc<Self>) -> Compacting {
        lock(&self.counts).compacting += 1;
        Compacting(self.clone())
    }

    /// Atomically begins a manual compaction only if no run or compaction is active.
    pub fn try_begin_manual_compaction(self: &Arc<Self>) -> Option<Compacting> {
        let mut counts = lock(&self.counts);
        if counts.runs > 0 || counts.compacting > 0 {
            return None;
        }
        counts.compacting += 1;
        Some(Compacting(self.clone()))
    }
}

/// Removes a registered background aborter on drop so panics or cancellations never leak it.
struct BackgroundAbortGuard {
    state: Arc<State>,
    id: u64,
}

impl Drop for BackgroundAbortGuard {
    fn drop(&mut self) {
        lock(&self.state.background_aborts).retain(|(other, _)| *other != self.id);
    }
}

fn register_background_abort(state: &Arc<State>, aborter: Aborter) -> BackgroundAbortGuard {
    let id = NEXT_BACKGROUND_ABORT.fetch_add(1, Ordering::Relaxed);
    lock(&state.background_aborts).push((id, aborter));
    BackgroundAbortGuard {
        state: state.clone(),
        id,
    }
}

/// What the input pipeline made of a user text.
pub enum Routed {
    Handled,
    Continue {
        text: String,
        images: Option<Value>,
        request_id: Option<String>,
    },
}

/// Where a text for the `input` pipeline comes from.
#[derive(Default)]
pub struct Origin<'a> {
    pub source: &'a str,
    pub streaming_behavior: Option<&'a str>,
    pub request_id: Option<&'a str>,
    /// What the user typed, when an extension wrote the text from it (a goal kickoff).
    pub original_text: Option<&'a str>,
    /// Send the text as it is: no command, skill or template expansion.
    pub literal: bool,
}

type Reply = LocalFuture<Result<Value, String>>;

fn done(value: Value) -> Reply {
    Box::pin(async move { Ok(value) })
}

impl Session {
    pub fn is_running(&self) -> bool {
        self.busy.active()
    }

    /// Whether a run's loop still takes queued messages. A settling run does not: what is sent
    /// then starts the next one, as in the JavaScript core.
    pub fn takes_messages(&self) -> bool {
        self.busy.takes_messages()
    }

    /// Resolves once no run is in progress, including runs an extension started.
    pub async fn idle(&self) {
        loop {
            let waiting = self.busy.idle.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if !self.is_running() {
                return;
            }
            waiting.await;
        }
    }

    /// Passes `text` through the extensions' `input` pipeline: commands, handlers, templates.
    /// Without a host the text goes on unchanged.
    pub async fn route_input(
        &self,
        text: &str,
        images: Option<&Value>,
        origin: Origin<'_>,
    ) -> Result<Routed, String> {
        let port = &self.runtime.port;
        if !port.is_attached() {
            return Ok(Routed::Continue {
                text: text.to_owned(),
                images: images.cloned(),
                request_id: origin.request_id.map(str::to_owned),
            });
        }
        let req_id = origin
            .request_id
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mut params = json!({ "text": text, "source": origin.source, "requestId": req_id });
        if origin.literal {
            params["expandPromptTemplates"] = false.into();
        }
        for (key, value) in [
            ("streamingBehavior", origin.streaming_behavior),
            ("originalText", origin.original_text),
        ] {
            if let Some(value) = value {
                params[key] = value.into();
            }
        }
        if let Some(images) = images {
            params["images"] = images.clone();
        }
        let answer = port
            .request("input", params)
            .await
            .map_err(|error| format!("The extension host failed on the input: {error}"))?;
        match answer["action"].as_str() {
            Some("handled") => Ok(Routed::Handled),
            Some("continue") => Ok(Routed::Continue {
                text: answer["text"].as_str().unwrap_or(text).to_owned(),
                images: answer
                    .get("images")
                    .filter(|i| !i.is_null())
                    .cloned()
                    .or_else(|| images.cloned()),
                request_id: Some(req_id),
            }),
            _ => Err(format!("The extension host answered input with {answer}")),
        }
    }

    /// Does the first step of a host request now and returns the rest.
    pub fn act(self: &Rc<Self>, method: &str, params: Value) -> Reply {
        let this = self.clone();
        match method {
            "append_entry" => match self.append_entry(&params["entry"]) {
                Ok(()) => done(json!({})),
                Err(error) => Box::pin(async move { Err(error) }),
            },
            "send_message" => this.send_message(&params),
            "send_user_message" => this.send_user_message(&params),
            "set_model" => Box::pin(async move {
                let provider = text(&params, "provider");
                let id = text(&params, "modelId");
                Ok(json!({ "ok": this.set_model(&provider, &id).await.is_ok() }))
            }),
            "set_thinking_level" => Box::pin(async move {
                this.set_thinking_level(&text(&params, "level"), params["automatic"] == true)
                    .await?;
                Ok(json!({}))
            }),
            "set_active_tools" | "tools_changed" => {
                let registered = method == "tools_changed";
                if registered {
                    self.add_host_tools(params["tools"].as_array().map_or(&[][..], Vec::as_slice));
                }
                let names = strings(&params["names"]);
                let selected = !registered || params["names"].is_array();
                let changed = selected && self.apply_active_tools(&names);
                // Registration may replace guidelines without changing names.
                // A filtered selection needs a rebuild, as do legacy hosts.
                if (changed || registered)
                    && selected
                    && let Some(base) = params["basePrompt"].as_str()
                {
                    let active = lock(&self.state.active_tools);
                    if active.len() == names.len() && active.iter().all(|name| names.contains(name))
                    {
                        drop(active);
                        self.next_prompt_generation();
                        *lock(&self.state.base_prompt) = base.to_owned();
                        self.agent.set_system_prompt(self.state.effective_prompt());
                        return done(json!({}));
                    }
                }
                Box::pin(async move {
                    if changed || registered {
                        this.refresh_prompt("tools").await?;
                    }
                    Ok(json!({}))
                })
            }
            "abort" => {
                self.abort();
                Box::pin(async move {
                    this.announce_abort().await?;
                    Ok(json!({}))
                })
            }
            "compact" => Box::pin(async move {
                let Some(_compacting) = this.busy.try_begin_manual_compaction() else {
                    return Err(
                        "Cannot compact while the agent is running or compacting".to_owned()
                    );
                };
                let (aborter, stop) = abort_pair();
                let _abort_guard = register_background_abort(&this.state, aborter);
                let instructions = params["customInstructions"].as_str();
                this.compact("manual", instructions, &stop).await
            }),
            // The front end owns the session slot; the Rust core cannot swap it from here yet.
            "new_session" | "fork" | "switch_session" | "navigate_tree" => {
                let method = method.to_owned();
                Box::pin(
                    async move { Err(format!("{method} is not supported by the Rust core yet")) },
                )
            }
            other => {
                let other = other.to_owned();
                Box::pin(async move { Err(format!("{other} is not supported by yunuspi-core")) })
            }
        }
    }

    fn append_entry(&self, entry: &Value) -> Result<(), String> {
        let new = match entry["type"].as_str() {
            Some("custom") => NewEntry::Custom {
                custom_type: text(entry, "customType"),
                data: Some(entry["data"].clone()).filter(|data| !data.is_null()),
            },
            Some("label") => NewEntry::Label {
                target_id: text(entry, "targetId"),
                label: entry["label"].as_str().map(str::to_owned),
            },
            Some("session_info") => NewEntry::SessionInfo {
                name: text(entry, "name"),
            },
            other => {
                return Err(format!(
                    "append_entry cannot write an entry of type {other:?}"
                ));
            }
        };
        self.state.append(new)
    }

    /// The custom message `pi.sendMessage` describes, as the agent loop carries it.
    fn custom_message(params: &Value) -> Message {
        let sent = &params["message"];
        let mut custom = json!({
            "role": "custom",
            "customType": sent["customType"],
            "content": sent.get("content").cloned().unwrap_or_else(|| json!([])),
            "display": sent["display"].as_bool().unwrap_or(false),
            "details": sent["details"],
            "timestamp": now_ms(),
        });
        if sent["excludeFromContext"] == true {
            custom["excludeFromContext"] = true.into();
        }
        if let Some(id) = params.get("deliveryId").filter(|id| !id.is_null()) {
            custom["deliveryId"] = id.clone();
        }
        message(custom)
    }

    /// Asks the extension that held the message whether it still wants it delivered.
    pub(super) async fn delivery_wanted(&self, delivery: &Value) -> bool {
        if delivery.is_null() || !self.runtime.port.is_attached() {
            return true;
        }
        let event = json!({ "type": "delivery_check", "deliveryId": delivery });
        match self.runtime.port.emit(event).await {
            Ok(answer) => answer["deliver"] != false,
            // The check cannot be made, so the safe answer is not to deliver.
            Err(error) => {
                self.state.host_failed("delivery_check", &error);
                false
            }
        }
    }

    fn send_message(self: Rc<Self>, params: &Value) -> Reply {
        let prompt = Self::custom_message(params);
        let params = params.clone();
        let delivery = params["deliveryId"].clone();
        if params["deliverAs"] == "nextTurn" {
            lock(&self.next_turn).push(prompt);
            return done(json!({}));
        }
        Box::pin(async move {
            if !self.delivery_wanted(&delivery).await {
                return Ok(json!({}));
            }
            // A display-only line is no reason for another model request: it is recorded where it
            // arrives, as `sendCustomMessage` does in the JavaScript core, never queued as steering.
            let display_only =
                params["message"]["excludeFromContext"] == true && params["triggerTurn"] == false;
            let quiet = params["triggerTurn"] == false;
            if self.takes_messages() && !quiet {
                if params["deliverAs"] == "followUp" {
                    self.agent.follow_up(prompt, None);
                } else {
                    self.agent.steer(prompt, None, None);
                }
            } else if params["triggerTurn"] == true {
                if let Some(run) = self.busy.try_begin_run() {
                    self.start_background(run, prompt, false);
                } else if self.takes_messages() {
                    if params["deliverAs"] == "followUp" {
                        self.agent.follow_up(prompt, None);
                    } else {
                        self.agent.steer(prompt, None, None);
                    }
                } else {
                    return Err("Cannot start a turn while compacting".to_owned());
                }
            } else if self.takes_messages() && !display_only {
                // `triggerTurn: false` asks for no model request, so the follow-up queue (which
                // only drains when the whole run ends) is no place for it: it joins the
                // transcript at the end of this turn, as in the JavaScript core.
                self.recorder.hold(prompt);
            } else {
                // No run to join and none to start, or a display-only line: it joins the
                // transcript now.
                self.recorder.record_custom(&self.agent, prompt)?;
            }
            Ok(json!({}))
        })
    }

    fn send_user_message(self: Rc<Self>, params: &Value) -> Reply {
        let content = &params["content"];
        let (words, images) = match content {
            Value::String(words) => (words.clone(), None),
            Value::Array(blocks) => {
                let words: Vec<&str> = blocks
                    .iter()
                    .filter_map(|block| block["text"].as_str())
                    .collect();
                let images: Vec<Value> = blocks
                    .iter()
                    .filter(|b| b["type"] == "image")
                    .cloned()
                    .collect();
                (
                    words.join("\n"),
                    (!images.is_empty()).then(|| json!(images)),
                )
            }
            _ => return Box::pin(async { Err("send_user_message needs content".to_owned()) }),
        };
        let behavior = params["deliverAs"].as_str().map(str::to_owned);
        let authored = params["authored"] == true;
        let typed = params["userText"]
            .as_str()
            .filter(|typed| authored && !typed.is_empty())
            .map(str::to_owned);
        let literal = params["expandPromptTemplates"] != true;
        let running = self.takes_messages();
        // Counted from here, so print mode does not find the session idle while the text is
        // still on its way through the extensions.
        let routing = self.busy.route();
        let aborts = self.busy.aborts();
        Box::pin(async move {
            // The message passes the `input` handlers like a typed one, as in the JavaScript core.
            let origin = Origin {
                source: if authored { "interactive" } else { "extension" },
                streaming_behavior: behavior.as_deref().filter(|_| running),
                request_id: None,
                original_text: typed.as_deref(),
                literal,
            };
            let routed = self.route_input(&words, images.as_ref(), origin).await?;
            let Routed::Continue {
                text,
                images,
                request_id,
            } = routed
            else {
                return Ok(json!({}));
            };
            if self.busy.aborts() != aborts {
                self.cancel_request(request_id.as_deref());
                return Ok(json!({}));
            }
            let prompt = user_message(&text, images.as_ref());
            if self.takes_messages() {
                self.expect_request(&prompt, request_id.as_deref());
                self.queue(behavior.as_deref() == Some("followUp"), prompt);
            } else if let Some(run) = self.busy.try_begin_run() {
                self.expect_request(&prompt, request_id.as_deref());
                self.start_background(run, prompt, true);
            } else if self.takes_messages() {
                self.expect_request(&prompt, request_id.as_deref());
                self.queue(behavior.as_deref() == Some("followUp"), prompt);
            } else {
                self.cancel_request(request_id.as_deref());
                return Err("Cannot start a turn while compacting".to_owned());
            }
            // Only now: the run that carries the message is counted before this guard goes.
            drop(routing);
            Ok(json!({}))
        })
    }

    /// Starts a run nobody asked the front end for: an extension did. `extensions_start` is
    /// whether `before_agent_start` runs first (see `run_prompt`).
    fn start_background(self: &Rc<Self>, run: Run, prompt: Message, extensions_start: bool) {
        let (aborter, stop) = abort_pair();
        let abort_guard = register_background_abort(&self.state, aborter);
        let this = self.clone();
        tokio::task::spawn_local(async move {
            let _abort_guard = abort_guard;
            if let Err(error) = this.run_prompt(prompt, &stop, extensions_start).await {
                eprintln!("{error}");
            }
            drop(run);
        });
    }
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|name| name.as_str().map(str::to_owned))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_serializes_runs_and_manual_compaction() {
        let busy = Arc::new(Busy::default());
        assert!(!busy.is_compacting());
        assert!(!busy.takes_messages());

        let run = busy.try_begin_run().expect("idle allows starting a run");
        assert!(busy.takes_messages());
        assert!(busy.try_begin_run().is_none());
        assert!(busy.try_begin_manual_compaction().is_none());
        drop(run);

        let compact = busy
            .try_begin_manual_compaction()
            .expect("idle allows manual compaction");
        assert!(busy.is_compacting());
        assert!(!busy.takes_messages());
        assert!(busy.try_begin_run().is_none());
        assert!(busy.try_begin_manual_compaction().is_none());
        drop(compact);

        assert!(!busy.is_compacting());
        assert!(busy.try_begin_run().is_some());
    }
}
