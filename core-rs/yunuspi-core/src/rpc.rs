//! The RPC protocol of `modes/rpc`: one JSON command per line in, responses and events out.

use std::cell::Cell;
use std::process::ExitCode;
use std::rc::Rc;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::task::JoinHandle;
use yp_agent::{Aborter, abort_pair};

use crate::output;
use crate::session::{Report, Session, user_message};

const SUPPORTED: &str = "prompt, steer, follow_up, abort, clear_queue, get_state, get_messages, \
    get_session_stats, get_commands, get_available_models, refresh_models, set_model, \
    get_available_thinking_levels, set_thinking_level, new_session, compact";

/// The prompt or compaction in progress.
struct Work {
    stop: Aborter,
    task: JoinHandle<()>,
}

struct Server {
    session: Rc<Session>,
    work: Option<Work>,
    compacting: Rc<Cell<bool>>,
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
        let input_id = command.get("desktopInputId").filter(|id| !id.is_null());
        // The app asks what became of a message it numbered.
        let disposition = |what: &str| input_id.map(|_| json!({ "disposition": what }));
        if let Some(input_id) = input_id {
            let uuid = input_id.as_str().filter(|id| {
                id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
            });
            let uuid = uuid.filter(|_| self.session.for_desktop());
            let uuid = uuid.ok_or("Invalid desktop input ID.")?;
            self.session.expect_input(&prompt, uuid);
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
            self.session.queue(follow_up, prompt);
            respond(&id, "prompt", Ok(disposition("queued")));
            return Ok(());
        }
        self.session.check_credentials()?;
        respond(&id, "prompt", Ok(disposition("started")));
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

    /// There is no network catalog here, so a refresh rereads `models.json`.
    fn refresh_models(&self, command: &Value) -> Result<Value, String> {
        let cached = &command["cachedOnly"];
        if !cached.is_null() && !cached.is_boolean() {
            return Err("cachedOnly must be a boolean".to_owned());
        }
        let offline = std::env::var("PI_OFFLINE")
            .is_ok_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
        if cached != true && offline {
            return Err(
                "Offline mode is on (PI_OFFLINE is set), so model catalogs are not fetched."
                    .to_owned(),
            );
        }
        let total = self.session.available_models()?.len();
        Ok(json!({ "total": total, "errors": [], "aborted": false }))
    }

    /// With a `recoveryId` the app asks for queued messages to be saved before it closes
    /// the session. Only an empty queue can be confirmed; otherwise it stays open.
    fn clear_queue(&self, command: &Value) -> Result<Value, String> {
        let Some(recovery) = command.get("recoveryId").filter(|id| !id.is_null()) else {
            return Ok(self.session.clear_queue());
        };
        if self.session.has_queued_messages() {
            return Err("yunuspi-core cannot save queued messages yet".to_owned());
        }
        Ok(json!({ "recovery": { "id": recovery, "count": 0 } }))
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
        let outcome = match name.as_str() {
            "prompt" => match self.prompt(id.clone(), &command) {
                Ok(()) => return,
                Err(error) => Err(error),
            },
            "steer" | "follow_up" => field(&command, "message").map(|text| {
                let prompt = user_message(text, command.get("images"));
                self.session.queue(name == "follow_up", prompt);
                None
            }),
            "abort" => {
                self.stop().await;
                Ok(None)
            }
            "get_state" => {
                let compacting = self.compacting.get();
                let streaming = self.busy() && !compacting;
                Ok(Some(self.session.rpc_state(streaming, compacting)))
            }
            "get_messages" if command["projection"] == "desktop" => {
                let streaming = self.busy() && !self.compacting.get();
                self.session.desktop_history(&command, streaming).map(Some)
            }
            "get_messages" => Ok(Some(json!({ "messages": self.session.messages() }))),
            "get_session_stats" => Ok(Some(self.session.stats())),
            // Commands come from extensions, skills and templates, none of which run here.
            "get_commands" => Ok(Some(json!({ "commands": [] }))),
            "get_available_models" => self
                .session
                .available_models()
                .map(|models| Some(json!({ "models": models }))),
            "refresh_models" => self.refresh_models(&command).map(Some),
            "get_available_thinking_levels" => {
                Ok(Some(json!({ "levels": self.session.thinking_levels() })))
            }
            "set_thinking_level" => match field(&command, "level") {
                Ok(level) => self.session.set_thinking_level(level).await.map(|()| None),
                Err(error) => Err(error),
            },
            "clear_queue" => self.clear_queue(&command).map(Some),
            "export_html" => Err("yunuspi-core cannot export a session to HTML yet".to_owned()),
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
                self.stop().await;
                let parent = command["parentSession"].as_str().map(str::to_owned);
                self.session.renew(parent).await.map(|next| {
                    self.session = Rc::new(next);
                    Some(json!({ "cancelled": false }))
                })
            }
            "compact" => return self.compact(id, &command).await,
            _ => Err(format!(
                "Unknown command: {name} (yunuspi-core supports {SUPPORTED})"
            )),
        };
        respond(&id, &name, outcome);
    }
}

/// Needs a `LocalSet`: prompts run as local tasks.
pub async fn serve(session: Session) -> Result<ExitCode, String> {
    session.report_events(Report::Rpc);
    let mut server = Server {
        session: Rc::new(session),
        work: None,
        compacting: Rc::default(),
    };
    // Records end at LF only; other line separators are part of the JSON.
    let mut lines = BufReader::new(tokio::io::stdin()).split(b'\n');
    while let Some(line) = lines.next_segment().await.map_err(|e| e.to_string())? {
        let line = line.strip_suffix(b"\r").unwrap_or(&line);
        if !line.is_empty() {
            server.handle(line).await;
        }
    }
    server.stop().await;
    Ok(ExitCode::SUCCESS)
}
