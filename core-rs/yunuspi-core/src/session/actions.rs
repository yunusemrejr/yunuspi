//! What the extension host asks of the session (`docs/EXTENSION-HOST.md`, "Requests from the
//! host"), and the `input` request that every user text passes through first.

use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{Value, json};
use tokio::sync::Notify;
use yp_agent::{Message, abort_pair, message};
use yp_host::LocalFuture;
use yp_protocol::NewEntry;

use super::{Session, lock, now_ms, text, user_message};

/// How many runs are in progress, and who waits for none.
#[derive(Default)]
pub struct Busy {
    runs: AtomicUsize,
    /// Runs whose loop has ended and which are only announcing it.
    settling: AtomicUsize,
    /// Messages extensions sent that are still passing the `input` handlers.
    routing: AtomicUsize,
    aborts: AtomicUsize,
    idle: Notify,
}

pub struct Run(Arc<Busy>);

impl Drop for Run {
    fn drop(&mut self) {
        self.0.runs.fetch_sub(1, Ordering::SeqCst);
        self.0.notify_if_idle();
    }
}

pub struct Routing(Arc<Busy>);

impl Drop for Routing {
    fn drop(&mut self) {
        self.0.routing.fetch_sub(1, Ordering::SeqCst);
        self.0.notify_if_idle();
    }
}

pub struct Settling(Arc<Busy>);

impl Drop for Settling {
    fn drop(&mut self) {
        self.0.settling.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Busy {
    fn active(&self) -> bool {
        self.runs.load(Ordering::SeqCst) + self.routing.load(Ordering::SeqCst) > 0
    }

    fn notify_if_idle(&self) {
        if !self.active() {
            self.idle.notify_waiters();
        }
    }

    pub fn route(self: &Arc<Self>) -> Routing {
        self.routing.fetch_add(1, Ordering::SeqCst);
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
        self.settling.fetch_add(1, Ordering::SeqCst);
        Settling(self.clone())
    }

    pub fn begin(self: &Arc<Self>) -> Run {
        self.runs.fetch_add(1, Ordering::SeqCst);
        Run(self.clone())
    }
}

/// What the input pipeline made of a user text.
pub enum Routed {
    Handled,
    Continue { text: String, images: Option<Value> },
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
        self.busy.runs.load(Ordering::SeqCst) > self.busy.settling.load(Ordering::SeqCst)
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
            });
        }
        let mut params = json!({ "text": text, "source": origin.source });
        if origin.literal {
            params["expandPromptTemplates"] = false.into();
        }
        for (key, value) in [
            ("streamingBehavior", origin.streaming_behavior),
            ("requestId", origin.request_id),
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
                if this.is_running() {
                    return Err("Cannot compact while the agent is running".to_owned());
                }
                let (_aborter, stop) = abort_pair();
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
                self.start_background(prompt, false);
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
            let Routed::Continue { text, images } = routed else {
                return Ok(json!({}));
            };
            if self.busy.aborts() != aborts {
                return Ok(json!({}));
            }
            let prompt = user_message(&text, images.as_ref());
            if self.takes_messages() {
                self.queue(behavior.as_deref() == Some("followUp"), prompt);
            } else {
                self.start_background(prompt, true);
            }
            // Only now: the run that carries the message is counted before this guard goes.
            drop(routing);
            Ok(json!({}))
        })
    }

    /// Starts a run nobody asked the front end for: an extension did. `extensions_start` is
    /// whether `before_agent_start` runs first (see `run_prompt`).
    fn start_background(self: &Rc<Self>, prompt: Message, extensions_start: bool) {
        let (aborter, stop) = abort_pair();
        *lock(&self.background) = Some(aborter);
        let run = self.busy.begin();
        let this = self.clone();
        tokio::task::spawn_local(async move {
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
