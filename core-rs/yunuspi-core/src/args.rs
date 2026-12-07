//! The command line.

use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Text,
    Json,
    Rpc,
}

#[derive(Debug, Clone)]
pub struct Args {
    pub mode: Mode,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub session: Option<PathBuf>,
    pub session_id: Option<String>,
    pub session_dir: Option<PathBuf>,
    pub no_session: bool,
    /// `--approve` and `--no-approve`: whether project files may shape the session.
    pub trusted: bool,
    pub messages: Vec<String>,
}

const REFUSAL: &str = "yunuspi-core cannot run extensions yet, so the command-safety checks that \
come from them are absent: the model's shell commands and file changes run unchecked. \
Pass --no-extensions to accept that.";

pub fn parse(arguments: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut args = Args {
        mode: Mode::Text,
        provider: None,
        model: None,
        thinking: None,
        session: None,
        session_id: None,
        session_dir: None,
        no_session: false,
        trusted: false,
        messages: Vec::new(),
    };
    let mut no_extensions = false;
    let mut print = false;
    let mut arguments = arguments;
    while let Some(argument) = arguments.next() {
        let mut value = || {
            arguments
                .next()
                .ok_or_else(|| format!("{argument} needs a value"))
        };
        match argument.as_str() {
            "--no-extensions" | "-ne" => no_extensions = true,
            "--print" | "-p" => print = true,
            "--mode" => {
                args.mode = match value()?.as_str() {
                    "text" => Mode::Text,
                    "json" => Mode::Json,
                    "rpc" => Mode::Rpc,
                    other => return Err(format!("Unknown mode: {other}")),
                }
            }
            "--provider" => args.provider = Some(value()?),
            "--model" => args.model = Some(value()?),
            "--thinking" => args.thinking = Some(value()?),
            "--session" => args.session = Some(value()?.into()),
            "--session-id" => args.session_id = Some(value()?),
            "--session-dir" => args.session_dir = Some(value()?.into()),
            "--no-session" => args.no_session = true,
            "--approve" | "-a" => args.trusted = true,
            "--no-approve" | "-na" => args.trusted = false,
            flag if flag.starts_with('-') => return Err(format!("Unknown option: {flag}")),
            _ => args.messages.push(argument),
        }
    }
    if !no_extensions {
        return Err(REFUSAL.to_owned());
    }
    if args.provider.is_none() && args.model.as_deref() == Some("auto") {
        return Err("yunuspi-core cannot choose a model automatically yet; pick one".to_owned());
    }
    if args.mode == Mode::Text && !print {
        return Err("yunuspi-core has print (-p) and --mode json or rpc only".to_owned());
    }
    Ok(args)
}
