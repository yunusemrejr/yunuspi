//! `bash` and `powershell`: one command, its process tree, and a bounded view of its output.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::text::{MAX_BYTES, format_size};
use crate::{Abort, Context, Job, Output, Result, ToolError, evidence};

mod output;
mod process;

use output::{Accumulator, Snapshot};
pub use process::kill_running_commands;

/// A command that opens no console window.
pub fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    process::hidden(&mut command);
    command
}
use process::{End, Stop};

const MAX_TIMEOUT_MS: f64 = 2_147_483_647.0;
const UPDATE_THROTTLE: Duration = Duration::from_millis(100);
const POWERSHELL_UTF8: &str =
    "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Bash,
    PowerShell,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Args {
    command: String,
    timeout: Option<f64>,
    max_output_bytes: Option<f64>,
    output_mode: Option<String>,
}

pub fn prepare(kind: Kind, args: Args, context: Context) -> Result<Job> {
    let budget = args.max_output_bytes.unwrap_or(MAX_BYTES as f64);
    if budget.fract() != 0.0 || !(256.0..=MAX_BYTES as f64).contains(&budget) {
        return Err(ToolError::new(
            "maxOutputBytes must be an integer from 256 to 51200",
        ));
    }
    let head_tail = match args.output_mode.as_deref() {
        None | Some("tail") => false,
        Some("head-tail") => true,
        Some(_) => return Err(ToolError::new("outputMode must be tail or head-tail")),
    };
    Ok(Job::new(move |abort, on_update| {
        let output = Accumulator::new(kind, budget as u64, head_tail);
        run(kind, &args, &context, output, abort, on_update)
    }))
}

struct Shell {
    program: String,
    args: Vec<&'static str>,
    /// The old WSL launcher cannot take the command as an argument.
    on_stdin: bool,
}

/// How the command reaches the shell: as its last argument, or as text on its input.
fn invocation(
    shell: &Shell,
    command: String,
    windows: bool,
) -> Result<(Vec<String>, Option<String>)> {
    let mut args: Vec<String> = shell.args.iter().map(|arg| (*arg).to_owned()).collect();
    if shell.on_stdin {
        return Ok((args, Some(command)));
    }
    if windows {
        let name = shell.program.rsplit(['/', '\\']).next().unwrap_or_default();
        let bash = name.eq_ignore_ascii_case("bash") || name.eq_ignore_ascii_case("bash.exe");
        // Quotes and backslashes are escaped on the command line, so each can count twice.
        let length = command.encode_utf16().count() + command.matches(['"', '\\']).count();
        let too_long = length > 30_000;
        if too_long && !bash {
            return Err(ToolError::new(
                "Windows limits command lines to 32,767 characters. For commands over 30,000 characters, use Git Bash or run a script file.",
            ));
        }
        // Git Bash halves a pair of backslashes on its command line; input arrives as written.
        // One group with its own input, so a command that reads cannot eat the script.
        if bash && (too_long || command.contains("\\\\")) {
            let script = format!("{{\n{command}\n}} </dev/null\n");
            return Ok((vec!["-s".to_owned()], Some(script)));
        }
    }
    args.push(command);
    Ok((args, None))
}

fn on_path(name: &str) -> Option<String> {
    let finder = if cfg!(windows) { "where" } else { "which" };
    let found = process::capture(Command::new(finder).arg(name), Duration::from_secs(5))?;
    let first = found.trim().lines().next()?.trim_end().to_owned();
    (!first.is_empty() && (!cfg!(windows) || Path::new(&first).exists())).then_some(first)
}

fn bash(program: String) -> Shell {
    let lower = program.replace('/', "\\").to_lowercase();
    let legacy_wsl = lower.get(1..).is_some_and(|rest| {
        [
            ":\\windows\\system32\\bash.exe",
            ":\\windows\\sysnative\\bash.exe",
        ]
        .contains(&rest)
    });
    Shell {
        program,
        args: vec![if legacy_wsl { "-s" } else { "-c" }],
        on_stdin: legacy_wsl,
    }
}

fn find_shell(kind: Kind, configured: Option<&str>) -> Result<Shell> {
    if kind == Kind::PowerShell {
        if !cfg!(windows) {
            return Err(ToolError::new(
                "The powershell tool is only available on Windows.",
            ));
        }
        let program = on_path("pwsh.exe")
            .or_else(|| on_path("powershell.exe"))
            .ok_or_else(|| {
                ToolError::new("No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.")
            })?;
        return Ok(Shell {
            program,
            args: vec![
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
            ],
            on_stdin: false,
        });
    }
    if let Some(path) = configured {
        if Path::new(path).exists() {
            return Ok(bash(path.to_owned()));
        }
        return Err(ToolError::new(format!(
            "Custom shell path not found: {path}"
        )));
    }
    if cfg!(windows) {
        let known: Vec<String> = ["ProgramFiles", "ProgramFiles(x86)"]
            .iter()
            .filter_map(|name| std::env::var(name).ok())
            .map(|folder| format!("{folder}\\Git\\bin\\bash.exe"))
            .collect();
        return known
            .iter()
            .find(|path| Path::new(path).exists())
            .cloned()
            .or_else(|| on_path("bash.exe"))
            .map(bash)
            .ok_or_else(|| {
                let searched: Vec<_> = known.iter().map(|path| format!("  {path}")).collect();
                ToolError::new(format!(
                    "No bash shell found. Options:\n  1. Install Git for Windows: https://git-scm.com/download/win\n  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n  3. Set shellPath in settings.json\n\nSearched Git Bash in:\n{}",
                    searched.join("\n")
                ))
            });
    }
    if Path::new("/bin/bash").exists() {
        return Ok(bash("/bin/bash".to_owned()));
    }
    Ok(match on_path("bash") {
        Some(program) => bash(program),
        None => Shell {
            program: "sh".to_owned(),
            args: vec!["-c"],
            on_stdin: false,
        },
    })
}

/// The harness environment with its `bin` on the path and the current session named.
fn environment(command: &mut Command, context: &Context) {
    let bin: PathBuf = context.agent_dir.join("bin");
    let key = std::env::vars_os()
        .map(|(key, _)| key)
        .find(|key| key.eq_ignore_ascii_case("path"))
        .unwrap_or_else(|| "PATH".into());
    let current = std::env::var_os(&key).unwrap_or_default();
    let mut entries: Vec<PathBuf> = std::env::split_paths(&current)
        .filter(|entry| !entry.as_os_str().is_empty())
        .collect();
    if !entries.contains(&bin) {
        entries.insert(0, bin);
        // A directory holding the separator cannot be added; the path stays as it was.
        if let Ok(joined) = std::env::join_paths(entries) {
            command.env(&key, joined);
        }
    }
    for name in [
        "PI_SESSION_ID",
        "PI_SESSION_FILE",
        "PI_PROVIDER",
        "PI_MODEL",
        "PI_REASONING_LEVEL",
    ] {
        command.env_remove(name);
    }
    let Some(session) = &context.session else {
        return;
    };
    command.env("PI_SESSION_ID", &session.id);
    if let Some(file) = &session.file {
        command.env("PI_SESSION_FILE", file);
    }
    if let Some(model) = &context.model {
        command.env("PI_PROVIDER", &model.provider);
        command.env("PI_MODEL", &model.id);
    }
    if let Some(level) = &session.thinking_level {
        command.env("PI_REASONING_LEVEL", level);
    }
}

fn formatted(
    snapshot: &Snapshot,
    empty: &str,
    last_line_bytes: u64,
) -> (String, Map<String, Value>) {
    let truncation = &snapshot.truncation;
    let mut text = if truncation.content.is_empty() {
        empty.to_owned()
    } else {
        truncation.content.clone()
    };
    let mut details = Map::new();
    if !truncation.truncated {
        return (text, details);
    }
    details.insert("truncation".into(), json!(truncation));
    snapshot.add_capture(&mut details);
    details.insert("outputMode".into(), json!(snapshot.mode));
    let full = snapshot.capture_error.clone().unwrap_or_else(|| {
        format!(
            "Full output: {}",
            snapshot.full_output_path.as_deref().unwrap_or("undefined")
        )
    });
    let end = truncation.total_lines;
    let start = end.saturating_sub(truncation.output_lines) + 1;
    let limit = format_size(truncation.max_bytes);
    let note = if snapshot.mode == "head-tail" {
        format!(
            "Showing beginning and end within {limit} of {}",
            format_size(truncation.total_bytes)
        )
    } else if truncation.last_line_partial {
        format!(
            "Showing last {} of line {end} (line is {})",
            format_size(truncation.output_bytes),
            format_size(last_line_bytes)
        )
    } else if truncation.truncated_by == Some("lines") {
        format!("Showing lines {start}-{end} of {end}")
    } else {
        format!("Showing lines {start}-{end} of {end} ({limit} limit)")
    };
    text.push_str(&format!("\n\n[{note}. {full}]"));
    (text, details)
}

fn failure(
    (text, mut details): (String, Map<String, Value>),
    kind: &str,
    status: &str,
) -> ToolError {
    details.insert("failure".into(), json!(kind));
    let message = if text.is_empty() {
        status.to_owned()
    } else {
        format!("{text}\n\n{status}")
    };
    ToolError {
        message,
        details: Some(Value::Object(details)),
    }
}

fn run(
    kind: Kind,
    args: &Args,
    context: &Context,
    mut output: Accumulator,
    abort: &Abort,
    on_update: &mut dyn FnMut(Output),
) -> Result {
    let bash = kind == Kind::Bash;
    let command = match context.command_prefix.as_deref() {
        Some(prefix) if bash && !prefix.is_empty() => format!("{prefix}\n{}", args.command),
        _ => args.command.clone(),
    };
    on_update(Output {
        content: Vec::new(),
        details: None,
    });

    let timeout = match args.timeout {
        Some(seconds) if !seconds.is_finite() || seconds <= 0.0 => {
            return Err(ToolError::new(
                "Invalid timeout: must be a finite number of seconds",
            ));
        }
        Some(seconds) if seconds * 1000.0 > MAX_TIMEOUT_MS => {
            return Err(ToolError::new(format!(
                "Invalid timeout: maximum is {} seconds",
                MAX_TIMEOUT_MS / 1000.0
            )));
        }
        seconds => seconds.map(Duration::from_secs_f64),
    };
    let aborted = || failure((String::new(), Map::new()), "aborted", "Command aborted");
    if abort.is_aborted() {
        return Err(aborted());
    }
    let shell = find_shell(kind, context.shell_path.as_deref().filter(|_| bash))?;
    if !context.cwd.exists() {
        let name = if bash { "bash" } else { "PowerShell" };
        return Err(ToolError::new(format!(
            "Working directory does not exist: {}\nCannot execute {name} commands.",
            context.cwd.display()
        )));
    }

    let sent = if bash {
        format!("{}{command}", process::file_size_limit())
    } else {
        format!("{POWERSHELL_UTF8}{command}")
    };
    let mut program = Command::new(&shell.program);
    let (arguments, input) = invocation(&shell, sent, cfg!(windows))?;
    program.args(arguments).current_dir(&context.cwd);
    environment(&mut program, context);

    let mut last_update: Option<Instant> = None;
    let mut dirty = false;
    let mut update = |output: &mut Accumulator, dirty: &mut bool, force: bool| {
        let due = last_update.is_none_or(|at| at.elapsed() >= UPDATE_THROTTLE);
        if *dirty && (force || due) {
            *dirty = false;
            last_update = Some(Instant::now());
            let snapshot = output.snapshot(true);
            let mut details = Map::new();
            if snapshot.truncation.truncated {
                details.insert("truncation".into(), json!(snapshot.truncation));
            }
            snapshot.add_capture(&mut details);
            on_update(Output::text(
                snapshot.truncation.content,
                Some(Value::Object(details)),
            ));
        }
    };
    let end = process::run(program, input, &context.cwd, timeout, abort, |event| {
        match event {
            process::Event::Data(stream, bytes) => {
                output.append(stream, bytes);
                dirty = true;
            }
            process::Event::Stopped => output.cancel_capture(),
            process::Event::Idle => {}
        }
        update(&mut output, &mut dirty, false);
    })
    .map_err(|error| ToolError::new(format!("spawn {} {error}", shell.program)))?;

    output.finish();
    update(&mut output, &mut dirty, true);
    let snapshot = output.snapshot(false);
    output.close();
    let last_line = output.last_line_bytes();
    let captured = |empty| formatted(&snapshot, empty, last_line);

    let stopped = match end.stop {
        _ if abort.is_aborted() => Some(failure(captured(""), "aborted", "Command aborted")),
        Some(Stop::Disk(reason)) => Some(failure(
            captured(""),
            "disk-guard",
            &format!(
                "Command stopped by disk guard: {reason}. Something wrote far more data than intended (unbounded loop, infinite stream such as ffmpeg apad/aevalsrc without a duration, runaway log). Bound it before rerunning and delete the partial output."
            ),
        )),
        Some(Stop::Timeout) => Some(failure(
            captured(""),
            "timeout",
            &format!(
                "Command timed out after {} seconds and was stopped. Check its partial output files before rerunning; run renders, builds and other long jobs with bg_run, which reports back when they finish. A process left behind with `&` or nohup is killed when the call returns; setsid is not a reliable way around it.",
                args.timeout.unwrap_or_default()
            ),
        )),
        _ => None,
    };
    if let Some(error) = stopped {
        return Err(error);
    }
    let (text, mut details) = captured("(no output)");
    let End {
        exit_code: Some(code),
        ..
    } = end
    else {
        return Err(failure(
            (text, details),
            "signal",
            "Command terminated by signal",
        ));
    };
    details.insert(
        "execution".into(),
        json!({
            "exitCode": code,
            "cwd": context.cwd.to_string_lossy(),
            "commandSha256": evidence::sha256_hex(&command),
        }),
    );
    if code != 0 {
        let status = format!("Command exited with code {code}");
        return Err(failure((text, details), "nonzero-exit", &status));
    }
    Ok(Output::text(text, Some(Value::Object(details))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_sends_what_the_command_line_would_mangle_on_input() {
        let git_bash = bash("C:\\Program Files\\Git\\bin\\bash.exe".to_owned());
        let send = |shell: &Shell, command: &str| {
            invocation(shell, command.to_owned(), true).map_err(|error| error.message)
        };
        let (args, input) = send(&git_bash, "echo ok").unwrap();
        assert_eq!((args, input), (vec!["-c".into(), "echo ok".into()], None));
        let (args, input) = send(&git_bash, "echo 'a\\\\b'").unwrap();
        assert_eq!(args, ["-s"]);
        assert_eq!(input.unwrap(), "{\necho 'a\\\\b'\n} </dev/null\n");
        let long = "x".repeat(30_001);
        assert_eq!(send(&git_bash, &long).unwrap().0, ["-s"]);
        let other = bash("C:\\tools\\sh.exe".to_owned());
        assert!(
            send(&other, &long)
                .unwrap_err()
                .starts_with("Windows limits")
        );
        let wsl = bash("C:\\Windows\\System32\\bash.exe".to_owned());
        let (args, input) = send(&wsl, "echo ok").unwrap();
        assert_eq!((args, input), (vec!["-s".into()], Some("echo ok".into())));
    }
}
