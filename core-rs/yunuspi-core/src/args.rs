//! The command line.

use std::iter::Peekable;
use std::path::PathBuf;

use serde_json::{Map, Value};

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
    /// `--export <session.jsonl>`: write that session as an HTML page (named by the first message) and stop.
    pub export: Option<String>,
    /// `--no-extensions`: no extension host, and with it no command-safety checks.
    pub no_extensions: bool,
    /// What the extension host decides on: resources, tools and extension flags.
    pub host: HostArgs,
}

/// The flags the extension host acts on. The core forwards them in `hello` and checks none.
#[derive(Debug, Clone, Default)]
pub struct HostArgs {
    pub no_skills: bool,
    pub no_prompt_templates: bool,
    pub no_themes: bool,
    pub no_context_files: bool,
    pub offline: bool,
    pub tools: Option<Vec<String>>,
    pub no_tools: bool,
    pub exclude_tools: Option<Vec<String>>,
    pub extensions: Vec<String>,
    pub mcp_config: Option<String>,
    pub system_prompt: Option<String>,
    /// Repeatable: every `--append-system-prompt` adds one text or file.
    pub append_system_prompt: Vec<String>,
    /// Every other `--name[=value]`: `true` without a value, else the text.
    pub flags: Map<String, Value>,
}

/// `PI_OFFLINE` set to a true value: model catalogs are not fetched from the network.
pub fn offline_env() -> bool {
    std::env::var("PI_OFFLINE")
        .is_ok_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

/// A comma-separated list, as the JavaScript command line reads `--tools`.
fn names(list: &str) -> Vec<String> {
    list.split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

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
        export: None,
        no_extensions: false,
        host: HostArgs::default(),
    };
    let mut print = false;
    let mut end_of_options = false;
    let mut arguments: Peekable<_> = arguments.peekable();
    while let Some(argument) = arguments.next() {
        if end_of_options {
            args.messages.push(argument);
            continue;
        }
        if argument == "--" {
            end_of_options = true;
            continue;
        }
        if argument.starts_with("---") {
            args.messages.push(argument);
            continue;
        }
        let (flag, inline) = if argument.starts_with("--") {
            match argument.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (argument.as_str(), None),
            }
        } else {
            (argument.as_str(), None)
        };
        let mut value = || -> Result<String, String> {
            if let Some(inline) = inline {
                Ok(inline.to_owned())
            } else {
                arguments
                    .next()
                    .ok_or_else(|| format!("{flag} needs a value"))
            }
        };
        let no_value = || -> Result<(), String> {
            if inline.is_some() {
                Err(format!("{flag} does not take a value"))
            } else {
                Ok(())
            }
        };
        match flag {
            "--no-extensions" | "-ne" => {
                no_value()?;
                args.no_extensions = true;
            }
            "--print" | "-p" => {
                no_value()?;
                print = true;
            }
            "--mode" => {
                args.mode = match value()?.as_str() {
                    "text" => Mode::Text,
                    "json" => Mode::Json,
                    "rpc" => Mode::Rpc,
                    other => return Err(format!("Unknown mode: {other}")),
                }
            }
            "--export" => args.export = Some(value()?),
            "--provider" => args.provider = Some(value()?),
            "--model" => args.model = Some(value()?),
            "--thinking" => args.thinking = Some(value()?),
            "--session" => args.session = Some(value()?.into()),
            "--session-id" => args.session_id = Some(value()?),
            "--session-dir" => args.session_dir = Some(value()?.into()),
            "--no-session" => {
                no_value()?;
                args.no_session = true;
            }
            "--approve" | "-a" => {
                no_value()?;
                args.trusted = true;
            }
            "--no-approve" | "-na" => {
                no_value()?;
                args.trusted = false;
            }
            "--no-skills" | "-ns" => {
                no_value()?;
                args.host.no_skills = true;
            }
            "--no-prompt-templates" | "-np" => {
                no_value()?;
                args.host.no_prompt_templates = true;
            }
            "--no-themes" => {
                no_value()?;
                args.host.no_themes = true;
            }
            "--no-context-files" | "-nc" => {
                no_value()?;
                args.host.no_context_files = true;
            }
            "--offline" => {
                no_value()?;
                args.host.offline = true;
            }
            "--no-tools" | "-nt" => {
                no_value()?;
                args.host.no_tools = true;
            }
            "--tools" | "-t" => args.host.tools = Some(names(&value()?)),
            "--exclude-tools" | "-xt" => args.host.exclude_tools = Some(names(&value()?)),
            "--extension" | "-e" => args.host.extensions.push(value()?),
            "--mcp-config" => args.host.mcp_config = Some(value()?),
            "--system-prompt" => args.host.system_prompt = Some(value()?),
            "--append-system-prompt" => args.host.append_system_prompt.push(value()?),
            flag if flag.starts_with("--") && flag.len() > 2 => {
                // An extension's flag: the host knows which exist and what type they have.
                let name = &flag[2..];
                let text = inline.map(str::to_owned).or_else(|| {
                    arguments.next_if(|next| !next.starts_with('-') && !next.starts_with('@'))
                });
                let value = text.map_or(Value::Bool(true), Value::String);
                args.host.flags.insert(name.to_owned(), value);
            }
            flag if flag.starts_with('-') => return Err(format!("Unknown option: {flag}")),
            _ => args.messages.push(argument),
        }
    }
    // Writing a page needs no model and no mode, as in the JavaScript core, which handles
    // `--export` before it looks at the rest.
    if args.export.is_some() {
        return Ok(args);
    }
    if args.provider.is_none() && args.model.as_deref() == Some("auto") {
        return Err("yunuspi-core cannot choose a model automatically yet; pick one".to_owned());
    }
    if args.mode == Mode::Text && !print {
        return Err("yunuspi-core has print (-p) and --mode json or rpc only".to_owned());
    }
    Ok(args)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_line(line: &[&str]) -> Result<Args, String> {
        parse(line.iter().map(|word| (*word).to_owned()))
    }

    #[test]
    fn extensions_are_on_unless_switched_off() {
        assert!(!parse_line(&["-p", "hi"]).unwrap().no_extensions);
        assert!(parse_line(&["-p", "-ne", "hi"]).unwrap().no_extensions);
    }

    #[test]
    fn unknown_long_flags_are_the_extensions() {
        let args = parse_line(&[
            "-p",
            "--plan",
            "--tag=a=b",
            "--level",
            "high",
            "--last",
            "hi",
        ]);
        let flags = args.unwrap().host.flags;
        assert_eq!(flags["plan"], Value::Bool(true));
        assert_eq!(flags["tag"], "a=b");
        assert_eq!(flags["level"], "high");
        // `--last` is followed by the prompt, which a flag takes as its value as in the JS line.
        assert_eq!(flags["last"], "hi");
    }

    #[test]
    fn a_flag_before_another_flag_or_a_file_has_no_value() {
        let args = parse_line(&["-p", "--plan", "--other", "--file", "@notes.md"]).unwrap();
        assert_eq!(args.host.flags["plan"], Value::Bool(true));
        assert_eq!(args.host.flags["other"], Value::Bool(true));
        assert_eq!(args.host.flags["file"], Value::Bool(true));
    }

    #[test]
    fn host_options_are_read_with_their_short_names() {
        let args = parse_line(&[
            "-p",
            "-ns",
            "-np",
            "-nc",
            "--no-themes",
            "--offline",
            "-xt",
            "bash, ",
            "-t",
            "read,write",
            "-e",
            "a.js",
            "--extension",
            "b.js",
            "--mcp-config",
            "m.json",
            "--system-prompt",
            "s",
            "--append-system-prompt",
            "t",
            "--append-system-prompt",
            "u",
            "hi",
        ])
        .unwrap();
        let host = args.host;
        assert!(host.no_skills && host.no_prompt_templates && host.no_context_files);
        assert!(host.no_themes && host.offline && !host.no_tools);
        assert_eq!(host.exclude_tools, Some(vec!["bash".to_owned()]));
        assert_eq!(
            host.tools,
            Some(vec!["read".to_owned(), "write".to_owned()])
        );
        assert_eq!(host.extensions, ["a.js", "b.js"]);
        assert_eq!(host.mcp_config.as_deref(), Some("m.json"));
        assert_eq!(host.system_prompt.as_deref(), Some("s"));
        assert_eq!(host.append_system_prompt, ["t", "u"]);
        assert!(host.flags.is_empty());
        assert_eq!(args.messages, ["hi"]);
    }

    #[test]
    fn export_names_a_session_and_needs_no_print_flag() {
        let args = parse_line(&["--export", "s.jsonl", "out.html"]).unwrap();
        assert_eq!(args.export.as_deref(), Some("s.jsonl"));
        assert_eq!(args.messages, ["out.html"]);
        assert_eq!(
            parse_line(&["--export"]).unwrap_err(),
            "--export needs a value"
        );
        // Nothing about a model or a mode is checked, because no model runs.
        assert!(parse_line(&["--export", "s.jsonl", "--model", "auto"]).is_ok());
        assert!(parse_line(&["--export", "s.jsonl", "--mode", "text"]).is_ok());
    }

    #[test]
    fn an_unknown_short_option_is_an_error() {
        assert_eq!(parse_line(&["-p", "-z"]).unwrap_err(), "Unknown option: -z");
    }

    #[test]
    fn equals_form_works_for_every_value_taking_core_flag() {
        let args = parse_line(&[
            "--mode=json",
            "--provider=openai",
            "--model=gpt-5",
            "--thinking=high",
            "--session=s.jsonl",
            "--session-id=abc123",
            "--session-dir=/tmp/sessions",
            "--tools=read,write",
            "--exclude-tools=bash",
            "--extension=ext.js",
            "--mcp-config=mcp.json",
            "--system-prompt=sys=1",
            "--append-system-prompt=app=1",
            "--append-system-prompt=app=2",
            "hello",
        ])
        .unwrap();
        assert_eq!(args.mode, Mode::Json);
        assert_eq!(args.provider.as_deref(), Some("openai"));
        assert_eq!(args.model.as_deref(), Some("gpt-5"));
        assert_eq!(args.thinking.as_deref(), Some("high"));
        assert_eq!(args.session, Some(PathBuf::from("s.jsonl")));
        assert_eq!(args.session_id.as_deref(), Some("abc123"));
        assert_eq!(args.session_dir, Some(PathBuf::from("/tmp/sessions")));
        assert_eq!(
            args.host.tools,
            Some(vec!["read".to_owned(), "write".to_owned()])
        );
        assert_eq!(args.host.exclude_tools, Some(vec!["bash".to_owned()]));
        assert_eq!(args.host.extensions, ["ext.js"]);
        assert_eq!(args.host.mcp_config.as_deref(), Some("mcp.json"));
        assert_eq!(args.host.system_prompt.as_deref(), Some("sys=1"));
        assert_eq!(args.host.append_system_prompt, ["app=1", "app=2"]);
        assert!(args.host.flags.is_empty());
        assert_eq!(args.messages, ["hello"]);

        let exported = parse_line(&["--export=in.jsonl", "out.html"]).unwrap();
        assert_eq!(exported.export.as_deref(), Some("in.jsonl"));
        assert!(exported.host.flags.is_empty());
    }

    #[test]
    fn double_dash_separator_and_triple_dash_positionals_and_boolean_equals() {
        let args = parse_line(&["-p", "---heading", "--", "--model=x", "-z", "---"]).unwrap();
        assert_eq!(args.messages, ["---heading", "--model=x", "-z", "---"]);
        assert!(args.model.is_none());
        assert!(args.host.flags.is_empty());

        assert_eq!(
            parse_line(&["-p", "--offline=true"]).unwrap_err(),
            "--offline does not take a value"
        );
    }
}
