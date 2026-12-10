//! The RPC protocol of `modes/rpc`: one JSON command per line in, responses and events out.

use std::cell::Cell;
use std::collections::VecDeque;
use std::process::ExitCode;
use std::rc::Rc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout_at};
use yp_agent::{Aborter, Message, abort_pair};

use crate::current::Current;
use crate::output;
use crate::recovery;
use crate::session::{Origin, Refresh, Report, Routed, Session, user_message};

/// How long the end of input waits for the extensions to answer a `new_session` check.
const DRAIN: Duration = Duration::from_secs(5);

const SUPPORTED: &str = "prompt, steer, follow_up, abort, clear_queue, get_state, get_messages, \
    get_session_stats, get_commands, get_available_models, refresh_models, set_model, \
    get_available_thinking_levels, set_thinking_level, new_session, compact, bash, abort_bash";

/// The prompt or compaction in progress.
struct Work {
    stop: Aborter,
    task: JoinHandle<()>,
}

/// How the app numbered a prompt, so it can be told what became of it.
#[derive(Clone)]
enum Numbering {
    /// The app's id for a message of its own: the answer says whether it started or queued.
    Own(String),
    /// A saved message from an earlier close, sent again: the answer is its status.
    Saved(String),
}

impl Numbering {
    fn id(&self) -> &str {
        match self {
            Self::Own(id) | Self::Saved(id) => id,
        }
    }

    /// The id a saved message keeps if it is queued again and saved by another close.
    fn saved(&self) -> Option<&str> {
        match self {
            Self::Saved(id) => Some(id),
            Self::Own(_) => None,
        }
    }

    fn answer(&self, what: &str) -> Value {
        match self {
            Self::Own(_) => json!({ "disposition": what }),
            Self::Saved(id) => {
                let status = if what == "handled" {
                    "delivered"
                } else {
                    "pending"
                };
                json!({ "recoveryMessageId": id, "status": status })
            }
        }
    }
}

struct Server {
    current: Rc<Current>,
    session: Rc<Session>,
    work: Option<Work>,
    compacting: Rc<Cell<bool>>,
    /// Where a `new_session` check by the extensions reports back.
    verdicts: UnboundedSender<Verdict>,
    /// The `new_session` commands in arrival order. The first is being checked by the
    /// extensions; each later one waits for the one before it, so it checks the session that
    /// one leaves.
    switches: VecDeque<Switch>,
}

/// A `new_session` command waiting for its turn or for the extensions' answer.
struct Switch {
    id: Value,
    parent: Option<String>,
}

/// What the `session_before_switch` handlers said about the command at the front of the queue.
/// The handlers may ask the person something, so the command loop goes on reading meanwhile.
struct Verdict {
    /// The session the check ran against; if another replaced it meanwhile, this one is stale.
    session: Rc<Session>,
    cancelled: Result<bool, String>,
}

fn respond(id: &Value, command: &str, outcome: Result<Option<Value>, String>) {
    let mut response = json!({ "type": "response", "command": command });
    if !id.is_null() {
        response["id"] = id.clone();
    }
    response["success"] = outcome.is_ok().into();
    match outcome {
        Ok(Some(data)) => response["data"] = data,
        Ok(None) => {}
        Err(error) => response["error"] = error.into(),
    }
    output::line(&response);
}

fn field<'a>(command: &'a Value, key: &str) -> Result<&'a str, String> {
    command[key]
        .as_str()
        .ok_or_else(|| format!("The command needs a string \"{key}\""))
}

impl Server {
    fn busy(&self) -> bool {
        self.work
            .as_ref()
            .is_some_and(|work| !work.task.is_finished())
            || self.session.is_running()
    }

    /// Lets the run in progress end, as a quit does.
    async fn finish(&mut self) {
        if let Some(work) = self.work.take()
            && let Err(error) = work.task.await
        {
            eprintln!("The run ended abnormally: {error}");
        }
        self.session.idle().await;
    }

    async fn stop(&mut self) {
        let Some(work) = self.work.take() else {
            return;
        };
        if !work.task.is_finished() {
            work.stop.abort();
            self.session.abort();
        }
        if let Err(error) = work.task.await {
            eprintln!("The run ended abnormally: {error}");
        }
    }

    fn prompt(&mut self, id: Value, command: &Value) -> Result<(), String> {
        let prompt = user_message(field(command, "message")?, command.get("images"));
        let numbering = self.numbering(command, &prompt)?;
        if let Some(Numbering::Saved(saved)) = &numbering {
            // A saved message that was sent or delivered already is not sent twice.
            if let Some(status) = self.session.reserve_input(saved)? {
                respond(
                    &id,
                    "prompt",
                    Ok(Some(
                        json!({ "recoveryMessageId": saved, "status": status }),
                    )),
                );
                return Ok(());
            }
        }
        let started = self.start_prompt(id, command, prompt, numbering.as_ref());
        if let (Err(_), Some(Numbering::Saved(saved))) = (&started, &numbering) {
            self.session.release_input(saved);
        }
        started
    }

    /// How the app numbered the message, if it did: the app's id for a message of its own, or the
    /// id of a saved one it sends again (which is also what `message_start` carries back).
    fn numbering(&self, command: &Value, prompt: &Value) -> Result<Option<Numbering>, String> {
        let valid = |key: &str, error: &str| -> Result<Option<String>, String> {
            let Some(id) = command.get(key).filter(|id| !id.is_null()) else {
                return Ok(None);
            };
            id.as_str()
                .filter(|id| recovery::is_id(id) && self.session.for_desktop())
                .map(|id| Some(id.to_owned()))
                .ok_or_else(|| error.to_owned())
        };
        let own = valid("desktopInputId", "Invalid desktop input ID.")?;
        let saved = valid("recoveryMessageId", "Invalid desktop recovered message ID.")?;
        let numbering = match (saved, own) {
            (Some(id), _) => Numbering::Saved(id),
            (None, Some(id)) => Numbering::Own(id),
            (None, None) => return Ok(None),
        };
        self.session.expect_input(prompt, numbering.id());
        Ok(Some(numbering))
    }

    fn start_prompt(
        &mut self,
        id: Value,
        command: &Value,
        prompt: Message,
        numbering: Option<&Numbering>,
    ) -> Result<(), String> {
        if self.session.has_host() {
            return self.prompt_through_host(id, command, numbering.cloned());
        }
        let answer = |what: &str| numbering.map(|numbering| numbering.answer(what));
        if let Some(Numbering::Saved(saved)) = numbering {
            self.session.resend(saved, &prompt);
        }
        if self.busy() {
            if self.compacting.get() {
                return Err("Cannot take a prompt while compacting".to_owned());
            }
            let follow_up = match command["streamingBehavior"].as_str() {
                Some("steer") => false,
                Some("followUp") => true,
                _ => {
                    return Err("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.".to_owned());
                }
            };
            let text = field(command, "message")?;
            let saved = numbering.and_then(Numbering::saved);
            self.session
                .queue_prompt(follow_up, prompt, (text, command.get("images")), saved)?;
            respond(&id, "prompt", Ok(answer("queued")));
            return Ok(());
        }
        self.session.check_credentials()?;
        respond(&id, "prompt", Ok(answer("started")));
        let (aborter, stop) = abort_pair();
        let session = self.session.clone();
        let task = tokio::task::spawn_local(async move {
            if let Err(error) = session.prompt(prompt, &stop).await {
                respond(&id, "prompt", Err(error));
            }
        });
        self.work = Some(Work {
            stop: aborter,
            task,
        });
        Ok(())
    }

    /// A prompt with extensions: the text goes through the `input` pipeline first, beside the
    /// command reader, so an extension command that waits does not hold up `abort`.
    fn prompt_through_host(
        &mut self,
        id: Value,
        command: &Value,
        numbering: Option<Numbering>,
    ) -> Result<(), String> {
        if self.busy() && self.compacting.get() {
            return Err("Cannot take a prompt while compacting".to_owned());
        }
        let text = field(command, "message")?.to_owned();
        let images = command
            .get("images")
            .filter(|images| !images.is_null())
            .cloned();
        let behavior = command["streamingBehavior"].as_str().map(str::to_owned);
        let request_id = match &numbering {
            Some(Numbering::Own(id)) => Some(id.clone()),
            _ => None,
        };
        let answer = {
            let numbering = numbering.clone();
            move |what: &str| numbering.as_ref().map(|numbering| numbering.answer(what))
        };
        let idle = !self.busy();
        let (aborter, stop) = abort_pair();
        let session = self.session.clone();
        let task = tokio::task::spawn_local(async move {
            // A saved message that does not start must be free to be sent again.
            let refuse = |error: String| {
                if let Some(Numbering::Saved(saved)) = &numbering {
                    session.release_input(saved);
                }
                respond(&id, "prompt", Err(error));
            };
            let routed = session
                .route_input(
                    &text,
                    images.as_ref(),
                    Origin {
                        source: "rpc",
                        streaming_behavior: behavior.as_deref(),
                        request_id: request_id.as_deref(),
                        ..Origin::default()
                    },
                )
                .await;
            let (routed_text, routed_images) = match routed {
                Err(error) => return refuse(error),
                Ok(Routed::Handled) => {
                    let mut outcome = "handled";
                    if let Some(Numbering::Saved(saved)) = &numbering
                        && let Err(error) = session.finish_input(saved)
                    {
                        // The command ran; without a receipt the saved message stays pending.
                        eprintln!(
                            "The saved message {saved} was handled but not marked delivered: {error}"
                        );
                        outcome = "pending";
                    }
                    return respond(&id, "prompt", Ok(answer(outcome)));
                }
                Ok(Routed::Continue { text, images }) => (text, images),
            };
            let prompt = user_message(&routed_text, routed_images.as_ref());
            if let Some(Numbering::Saved(saved)) = &numbering {
                // What the extensions made of it is what the model will be given.
                session.resend(saved, &prompt);
            }
            if session.takes_messages() {
                let follow_up = match behavior.as_deref() {
                    Some("steer") => false,
                    Some("followUp") => true,
                    _ => {
                        return refuse("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.".to_owned());
                    }
                };
                let saved = numbering.as_ref().and_then(Numbering::saved);
                let sent = (text.as_str(), images.as_ref());
                if let Err(error) = session.queue_prompt(follow_up, prompt, sent, saved) {
                    return refuse(error);
                }
                return respond(&id, "prompt", Ok(answer("queued")));
            }
            if let Err(error) = session.check_credentials() {
                return refuse(error);
            }
            respond(&id, "prompt", Ok(answer("started")));
            if let Err(error) = session.prompt(prompt, &stop).await {
                respond(&id, "prompt", Err(error));
            }
        });
        // A prompt that only queues is not the run, so `abort` leaves it to the one in progress.
        if idle {
            self.work = Some(Work {
                stop: aborter,
                task,
            });
        }
        Ok(())
    }

    /// `steer` and `follow_up` with extensions: the text goes through `input` first.
    fn queue_through_host(&self, id: Value, name: String, command: &Value) -> Result<(), String> {
        let text = field(command, "message")?.to_owned();
        let images = command
            .get("images")
            .filter(|images| !images.is_null())
            .cloned();
        let session = self.session.clone();
        tokio::task::spawn_local(async move {
            let routed = session
                .route_input(
                    &text,
                    images.as_ref(),
                    Origin {
                        source: "rpc",
                        streaming_behavior: Some(if name == "follow_up" {
                            "followUp"
                        } else {
                            "steer"
                        }),
                        ..Origin::default()
                    },
                )
                .await;
            match routed {
                Err(error) => respond(&id, &name, Err(error)),
                Ok(Routed::Handled) => respond(&id, &name, Ok(None)),
                Ok(Routed::Continue { text, images }) => {
                    session.queue(name == "follow_up", user_message(&text, images.as_ref()));
                    respond(&id, &name, Ok(None));
                }
            }
        });
        Ok(())
    }

    /// Runs beside the command reader, so `abort_bash` can stop it.
    fn bash(&self, id: Value, command: &Value) {
        let text = field(command, "command").map(str::to_owned);
        let exclude = command["excludeFromContext"] == true;
        let session = self.session.clone();
        tokio::task::spawn_local(async move {
            let outcome = match text {
                Ok(text) => session.user_bash(&id, &text, exclude).await.map(Some),
                Err(error) => Err(error),
            };
            respond(&id, "bash", outcome);
        });
    }

    /// Runs beside the command reader, so `abort` can stop it.
    async fn compact(&mut self, id: Value, command: &Value) {
        self.stop().await;
        let instructions = command["customInstructions"].as_str().map(str::to_owned);
        let (aborter, stop) = abort_pair();
        let (session, compacting) = (self.session.clone(), self.compacting.clone());
        compacting.set(true);
        let task = tokio::task::spawn_local(async move {
            let outcome = session
                .compact("manual", instructions.as_deref(), &stop)
                .await;
            compacting.set(false);
            respond(&id, "compact", outcome.map(Some));
        });
        self.work = Some(Work {
            stop: aborter,
            task,
        });
    }

    /// "Refresh catalogs": every provider is asked again, past the freshness windows the automatic
    /// refresh keeps. `cachedOnly` goes nowhere: it reads again the lists another session saved.
    async fn refresh_models(&self, command: &Value) -> Result<Value, String> {
        let cached = &command["cachedOnly"];
        if !cached.is_null() && !cached.is_boolean() {
            return Err("cachedOnly must be a boolean".to_owned());
        }
        let refresh = if *cached == true {
            Refresh::Stored
        } else if self.session.offline() {
            return Err(
                "Offline mode is on (PI_OFFLINE is set), so model catalogs are not fetched."
                    .to_owned(),
            );
        } else {
            Refresh::Forced
        };
        let pass = self.session.refresh_catalog(refresh).await?;
        let total = self.session.available_models()?.len();
        Ok(json!({ "total": total, "errors": pass.failures, "aborted": pass.aborted }))
    }

    /// With a `recoveryId` the app asks for queued messages to be saved before it closes the
    /// session; the queue is emptied only once they are.
    fn clear_queue(&self, command: &Value) -> Result<Value, String> {
        let Some(recovery) = command.get("recoveryId") else {
            return self.session.clear_queue();
        };
        if !self.session.for_desktop() || command["abortPendingInput"] != true {
            return Err("Desktop queue recovery requires a desktop close request.".to_owned());
        }
        let id = recovery.as_str().unwrap_or_default();
        Ok(json!({ "recovery": self.session.recover_queue(id)? }))
    }

    /// Writes the session as an HTML page at `outputPath`, or in the working folder.
    fn export_html(&self, command: &Value) -> Result<Value, String> {
        let output = match &command["outputPath"] {
            Value::Null => None,
            Value::String(path) => Some(path.as_str()),
            _ => return Err("The command needs a string \"outputPath\"".to_owned()),
        };
        let path = self.session.export_html(output)?;
        Ok(json!({ "path": path.to_string_lossy() }))
    }

    /// Asks the handlers about the `new_session` command at the front of the queue. A handler
    /// that panics counts as a failed check, so the queue never stops on one.
    fn check_switch(&self) {
        if self.switches.is_empty() {
            return;
        }
        let (session, verdicts) = (self.session.clone(), self.verdicts.clone());
        tokio::task::spawn_local(async move {
            let asked = session.clone();
            let check =
                tokio::task::spawn_local(async move { asked.switch_cancelled("new").await });
            let cancelled = check.await.unwrap_or_else(|error| {
                Err(format!("The session check ended abnormally: {error}"))
            });
            // The loop is gone only when the process ends; nobody awaits the answer then.
            let _ = verdicts.send(Verdict { session, cancelled });
        });
    }

    /// Finishes the `new_session` at the front of the queue once its handlers have answered,
    /// then starts the check of the next.
    async fn switch(&mut self, verdict: Verdict) {
        let Some(Switch { id, parent }) = self.switches.pop_front() else {
            return;
        };
        let outcome = self.renew(verdict, parent).await;
        respond(&id, "new_session", outcome);
        self.check_switch();
    }

    async fn renew(
        &mut self,
        verdict: Verdict,
        parent: Option<String>,
    ) -> Result<Option<Value>, String> {
        if verdict.cancelled? {
            return Ok(Some(json!({ "cancelled": true })));
        }
        if !Rc::ptr_eq(&verdict.session, &self.session) {
            return Err(
                "The session changed while the extensions were asked about the new one".to_owned(),
            );
        }
        self.stop().await;
        self.session = Rc::new(self.session.renew(parent)?);
        self.current.set(self.session.clone());
        self.session
            .begin_renewed()
            .await
            .map(|()| Some(json!({ "cancelled": false })))
    }

    /// Handles one command; every path answers.
    async fn handle(&mut self, line: &[u8]) {
        let command: Value = match serde_json::from_slice(line) {
            Ok(command) => command,
            Err(error) => {
                let error = format!("Failed to parse command: {error}");
                return respond(&Value::Null, "parse", Err(error));
            }
        };
        let id = command["id"].clone();
        let name = command["type"].as_str().unwrap_or_default().to_owned();
        // The answer to a dialog an extension opened: nothing is said back.
        if name == "extension_ui_response" {
            return self.current.ui().answer(&command);
        }
        let outcome = match name.as_str() {
            "prompt" => match self.prompt(id.clone(), &command) {
                Ok(()) => return,
                Err(error) => Err(error),
            },
            "steer" | "follow_up" if self.session.has_host() => {
                match self.queue_through_host(id.clone(), name.clone(), &command) {
                    Ok(()) => return,
                    Err(error) => Err(error),
                }
            }
            "steer" | "follow_up" => field(&command, "message").map(|text| {
                let prompt = user_message(text, command.get("images"));
                self.session.queue(name == "follow_up", prompt);
                None
            }),
            "abort" => {
                self.stop().await;
                self.session.abort();
                // The handlers may take a while; the commands behind this one do not wait for them.
                let session = self.session.clone();
                tokio::task::spawn_local(async move {
                    if let Err(error) = session.announce_abort().await {
                        eprintln!("{error}");
                    }
                });
                Ok(None)
            }
            "get_state" => {
                let compacting = self.compacting.get();
                let streaming = self.session.is_streaming();
                Ok(Some(self.session.rpc_state(streaming, compacting)))
            }
            "get_messages" if command["projection"] == "desktop" => {
                let streaming = self.session.is_streaming();
                self.session.desktop_history(&command, streaming).map(Some)
            }
            "get_messages" => Ok(Some(json!({ "messages": self.session.messages() }))),
            "get_session_stats" => Ok(Some(self.session.stats())),
            // Commands come from extensions, skills and templates, which the host knows.
            "get_commands" if self.session.has_host() => self
                .session
                .port()
                .request("commands", json!({}))
                .await
                .map(Some),
            "get_commands" => Ok(Some(json!({ "commands": [] }))),
            "get_available_models" => self
                .session
                .available_models()
                .map(|models| Some(json!({ "models": models }))),
            "refresh_models" => self.refresh_models(&command).await.map(Some),
            "get_available_thinking_levels" => {
                Ok(Some(json!({ "levels": self.session.thinking_levels() })))
            }
            "set_thinking_level" => match field(&command, "level") {
                Ok(level) => self
                    .session
                    .set_thinking_level(level, false)
                    .await
                    .map(|()| None),
                Err(error) => Err(error),
            },
            "clear_queue" => self.clear_queue(&command).map(Some),
            "export_html" => self.export_html(&command).map(Some),
            "set_model" => {
                match field(&command, "provider").and_then(|p| Ok((p, field(&command, "modelId")?)))
                {
                    Ok((provider, model)) => {
                        self.session.set_model(provider, model).await.map(Some)
                    }
                    Err(error) => Err(error),
                }
            }
            "new_session" => {
                let parent = command["parentSession"].as_str().map(str::to_owned);
                self.switches.push_back(Switch { id, parent });
                if self.switches.len() == 1 {
                    self.check_switch();
                }
                return;
            }
            "compact" => return self.compact(id, &command).await,
            "bash" => return self.bash(id, &command),
            "abort_bash" => {
                self.session.abort_bash();
                Ok(None)
            }
            _ => Err(format!(
                "Unknown command: {name} (yunuspi-core supports {SUPPORTED})"
            )),
        };
        respond(&id, &name, outcome);
    }
}

/// Needs a `LocalSet`: prompts run as local tasks.
pub async fn serve(current: Rc<Current>) -> Result<ExitCode, String> {
    let session = current.get();
    session.report_events(Report::Rpc);
    let (verdicts, mut switches): (_, UnboundedReceiver<Verdict>) = unbounded_channel();
    let mut server = Server {
        current: current.clone(),
        session,
        work: None,
        compacting: Rc::default(),
        verdicts,
        switches: VecDeque::new(),
    };
    // Records end at LF only; other line separators are part of the JSON.
    let mut lines = BufReader::new(tokio::io::stdin()).split(b'\n');
    loop {
        let line = tokio::select! {
            line = lines.next_segment() => line.map_err(|e| e.to_string())?,
            Some(verdict) = switches.recv() => {
                server.switch(verdict).await;
                continue;
            }
            // An extension asked to end the session: the run in progress finishes first.
            () = current.close_requested() => {
                server.finish().await;
                return Ok(ExitCode::SUCCESS);
            }
        };
        let Some(line) = line else { break };
        let line = line.strip_suffix(b"\r").unwrap_or(&line);
        if !line.is_empty() {
            server.handle(line).await;
        }
    }
    // The input ended. Nobody can answer a dialog now, so the handlers hear that they were
    // dismissed and finish; a `new_session` still being checked gets a little time to be answered.
    current.ui().input_ended();
    let deadline = Instant::now() + DRAIN;
    while !server.switches.is_empty() {
        match timeout_at(deadline, switches.recv()).await {
            Ok(Some(verdict)) => server.switch(verdict).await,
            _ => break,
        }
    }
    if !server.switches.is_empty() {
        eprintln!(
            "The input ended while {} new_session command(s) waited for the extensions; dropped",
            server.switches.len()
        );
        for Switch { id, .. } in server.switches.drain(..) {
            let error = "The input ended before the extensions answered";
            respond(&id, "new_session", Err(error.to_owned()));
        }
    }
    server.stop().await;
    Ok(ExitCode::SUCCESS)
}
