//! The built-in tools, behaving as `core/coding-agent/src/core/tools` does.
//!
//! [`prepare`] checks a call and takes its place in the file mutation queue, so calling it in
//! the order the model asked keeps that order. [`Job::run`] blocks and may run on any thread.
//! Command safety is not decided here: the extensions see every call first.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

mod diff;
mod edit;
mod evidence;
mod files;
mod image_input;
mod ls;
mod paths;
mod read;
mod search;
mod seen;
mod shell;
mod text;
mod write;

pub use paths::{resolve_literal, similarity};
pub use seen::Seen;
pub use shell::kill_running_commands;

/// The rewrite of a call's arguments that happens before they are validated.
pub fn prepare_arguments(name: &str, args: Value) -> Value {
    match name {
        "edit" => edit::normalize_arguments(args),
        _ => args,
    }
}

/// Name, description, prompt text and parameter schema of every tool, keyed by name.
pub const SPECS: &str = include_str!("../specs.json");

#[derive(Debug, Clone)]
pub struct Model {
    pub provider: String,
    pub id: String,
    /// Whether the model accepts image input.
    pub images: bool,
}

#[derive(Debug, Clone)]
pub struct Session {
    pub id: String,
    pub file: Option<String>,
    pub thinking_level: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Context {
    pub cwd: PathBuf,
    /// Holds `bin/`, where the harness keeps `rg` and `fd`.
    pub agent_dir: PathBuf,
    pub model: Option<Model>,
    pub session: Option<Session>,
    /// The `shellPath` and `shellCommandPrefix` settings.
    pub shell_path: Option<String>,
    pub command_prefix: Option<String>,
    /// The `images.autoResize` setting.
    pub resize_images: bool,
    /// What the model last saw of each file; without it a `write` is not checked.
    pub seen: Option<Seen>,
}

impl Context {
    pub fn new(cwd: impl Into<PathBuf>, agent_dir: impl Into<PathBuf>) -> Self {
        Self {
            cwd: cwd.into(),
            agent_dir: agent_dir.into(),
            model: None,
            session: None,
            shell_path: None,
            command_prefix: None,
            resize_images: true,
            seen: None,
        }
    }
}

/// A tool result: content blocks and the details object, absent as in the JavaScript core.
#[derive(Debug, Clone)]
pub struct Output {
    pub content: Vec<Value>,
    pub details: Option<Value>,
}

impl Output {
    fn text(text: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            content: vec![json!({ "type": "text", "text": text.into() })],
            details,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ToolError {
    pub message: String,
    pub details: Option<Value>,
}

impl ToolError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            details: None,
        }
    }

    fn aborted() -> Self {
        Self::new("Operation aborted")
    }
}

type Result<T = Output> = std::result::Result<T, ToolError>;

/// Set once to stop a running tool.
#[derive(Debug, Clone, Default)]
pub struct Abort(Arc<AtomicBool>);

impl Abort {
    pub fn abort(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_aborted(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn check(&self) -> Result<()> {
        if self.is_aborted() {
            return Err(ToolError::aborted());
        }
        Ok(())
    }
}

type Run = Box<dyn FnOnce(&Abort, &mut dyn FnMut(Output)) -> Result + Send>;

/// A checked call that has not run yet.
pub struct Job(Run);

impl Job {
    fn new(run: impl FnOnce(&Abort, &mut dyn FnMut(Output)) -> Result + Send + 'static) -> Self {
        Self(Box::new(run))
    }

    /// `on_update` receives the partial output of a shell command.
    pub fn run(self, abort: &Abort, on_update: &mut dyn FnMut(Output)) -> Result {
        (self.0)(abort, on_update)
    }
}

fn arguments<T: DeserializeOwned>(tool: &str, args: Value) -> Result<T> {
    serde_json::from_value(args)
        .map_err(|error| ToolError::new(format!("Invalid arguments for {tool}: {error}")))
}

pub fn prepare(name: &str, args: Value, context: &Context) -> Result<Job> {
    let context = context.clone();
    match name {
        "read" => read::prepare(arguments(name, args)?, context),
        "write" => write::prepare(arguments(name, args)?, context),
        "edit" => edit::prepare(args, context),
        "ls" => ls::prepare(arguments(name, args)?, context),
        "grep" => search::grep(arguments(name, args)?, context),
        "find" => search::find(arguments(name, args)?, context),
        "bash" => shell::prepare(shell::Kind::Bash, arguments(name, args)?, context),
        "powershell" => shell::prepare(shell::Kind::PowerShell, arguments(name, args)?, context),
        _ => Err(ToolError::new(format!("Tool {name} not found"))),
    }
}
