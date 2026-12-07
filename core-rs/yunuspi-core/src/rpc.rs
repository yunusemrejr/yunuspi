//! The RPC protocol of `modes/rpc`: one JSON command per line in, responses and events out.

use std::cell::Cell;
use std::process::ExitCode;
use std::rc::Rc;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::task::{JoinHandle, LocalSet};
use yp_agent::{Aborter, abort_pair};

use crate::output;
use crate::session::{Report, Session, user_message};

const SUPPORTED: &str =
    "prompt, steer, follow_up, abort, get_state, get_messages, set_model, new_session, compact";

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
            respond(&id, "prompt", Ok(None));
            return Ok(());
        }
        self.session.check_credentials()?;
        respond(&id, "prompt", Ok(None));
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
            "get_messages" => Ok(Some(json!({ "messages": self.session.messages() }))),
            "set_model" => field(&command, "provider").and_then(|provider| {
                let model = field(&command, "modelId")?;
                self.session.set_model(provider, model).map(Some)
            }),
            "new_session" => {
                self.stop().await;
                let parent = command["parentSession"].as_str().map(str::to_owned);
                self.session.renew(parent).map(|next| {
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

pub async fn serve(session: Session) -> Result<ExitCode, String> {
    session.report_events(Report::Rpc);
    let mut server = Server {
        session: Rc::new(session),
        work: None,
        compacting: Rc::default(),
    };
    LocalSet::new()
        .run_until(async move {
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
        })
        .await
}
