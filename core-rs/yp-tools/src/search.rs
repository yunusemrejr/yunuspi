//! `grep` and `find`, run with the same `rg` and `fd` and the same arguments.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::files::fs_error;
use crate::text::{self, MAX_BYTES, MAX_SAFE_INTEGER, format_size, truncate_head, utf16_prefix};
use crate::{Abort, Context, Job, Output, Result, ToolError, paths, shell};

const GREP_LIMIT: f64 = 100.0;
const FIND_LIMIT: f64 = 1000.0;
const MAX_LINE: usize = 500;
/// One output line of `rg` or `fd`; a longer one is skipped.
const MAX_RECORD: u64 = 4 * 1024 * 1024;
/// Context lines are looked up in files up to this size.
const MAX_CONTEXT_FILE: u64 = 16 * 1024 * 1024;

/// The harness's own copy first, then one on the path.
fn tool(context: &Context, name: &str, system: &[&str]) -> Option<PathBuf> {
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let local = context
        .agent_dir
        .join("bin")
        .join(format!("{name}{suffix}"));
    if local.exists() {
        return Some(local);
    }
    system
        .iter()
        .find(|candidate| {
            shell::hidden_command(candidate)
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok()
        })
        .map(PathBuf::from)
}

/// Kills the child when dropped, so every early return stops it.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        // Already finished is fine.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn read_records(stdout: ChildStdout, sender: mpsc::SyncSender<String>) -> io::Result<()> {
    let mut reader = BufReader::new(stdout);
    let mut record = Vec::new();
    let mut skipping = false;
    loop {
        record.clear();
        if (&mut reader)
            .take(MAX_RECORD)
            .read_until(b'\n', &mut record)?
            == 0
        {
            return Ok(());
        }
        let complete = record.ends_with(b"\n");
        let skip = skipping;
        skipping = !complete && record.len() as u64 == MAX_RECORD;
        if skip || skipping {
            continue;
        }
        while record
            .last()
            .is_some_and(|byte| matches!(byte, b'\n' | b'\r'))
        {
            record.pop();
        }
        if sender
            .send(String::from_utf8_lossy(&record).into_owned())
            .is_err()
        {
            return Ok(());
        }
    }
}

/// Feeds each output line to `on_line` until it says to stop. Returns the exit code and
/// stderr, or nothing for the code when stopped early.
fn stream(
    mut command: Command,
    label: &str,
    abort: &Abort,
    mut on_line: impl FnMut(String) -> bool,
) -> Result<(Option<Option<i32>>, String)> {
    let failed = |error: io::Error| ToolError::new(format!("Failed to run {label}: {error}"));
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = Running(command.spawn().map_err(failed)?);
    let (Some(stdout), Some(stderr)) = (child.0.stdout.take(), child.0.stderr.take()) else {
        return Err(failed(io::ErrorKind::BrokenPipe.into()));
    };
    let (sender, lines) = mpsc::sync_channel(256);
    let reader = std::thread::spawn(move || read_records(stdout, sender));
    let errors = std::thread::spawn(move || {
        let mut text = Vec::new();
        let mut stderr = stderr;
        // Keep the start of the messages and drain the rest.
        let _ = (&mut stderr).take(16 * 1024).read_to_end(&mut text);
        let _ = io::copy(&mut stderr, &mut io::sink());
        String::from_utf8_lossy(&text).trim().to_owned()
    });
    loop {
        abort.check()?;
        match lines.recv_timeout(Duration::from_millis(20)) {
            Ok(line) => {
                if !on_line(line) {
                    return Ok((None, String::new()));
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    reader
        .join()
        .unwrap_or_else(|_| Err(io::ErrorKind::Other.into()))
        .map_err(failed)?;
    let status = child.0.wait().map_err(failed)?;
    Ok((Some(status.code()), errors.join().unwrap_or_default()))
}

/// Byte-truncates a listing, keeps the whole of it in a file, and adds the notices.
fn listing(
    prefix: &str,
    raw: String,
    mut notices: Vec<String>,
    mut details: Map<String, Value>,
    last_notice: Option<(&str, String)>,
) -> Result {
    let truncation = truncate_head(&raw, MAX_SAFE_INTEGER, MAX_BYTES);
    let mut output = truncation.content.clone();
    if truncation.truncated {
        let full = text::spill(prefix, &raw)
            .map_err(|error| ToolError::from(fs_error(&error, "open", &std::env::temp_dir())))?;
        notices.push(format!(
            "{} limit reached. Full output: {full}",
            format_size(MAX_BYTES)
        ));
        details.insert("truncation".into(), json!(truncation));
        details.insert("fullOutputPath".into(), json!(full));
    }
    if let Some((key, notice)) = last_notice {
        notices.push(notice);
        details.insert(key.into(), json!(true));
    }
    if !notices.is_empty() {
        output.push_str(&format!("\n\n[{}]", notices.join(". ")));
    }
    let details = (!details.is_empty()).then_some(Value::Object(details));
    Ok(Output::text(output, details))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepArgs {
    pattern: String,
    path: Option<String>,
    glob: Option<String>,
    ignore_case: Option<bool>,
    literal: Option<bool>,
    context: Option<f64>,
    limit: Option<f64>,
}

struct Row {
    file: String,
    line: u64,
    marker: char,
    text: String,
}

impl Row {
    fn flat(&self) -> String {
        let Row {
            file,
            line,
            marker,
            text,
        } = self;
        format!("{file}{marker}{line}{marker} {text}")
    }
}

/// Names a file once above its matches when that is shorter.
fn grouped(rows: &[Row]) -> String {
    let units = |text: &str| text.encode_utf16().count();
    let mut out = Vec::new();
    for run in rows.chunk_by(|a, b| a.file == b.file) {
        let flat: Vec<String> = run.iter().map(Row::flat).collect();
        let flat = flat.join("\n");
        if run.iter().filter(|row| row.marker == ':').count() > 1 {
            let mut group = format!("{}:", run[0].file);
            for row in run {
                group.push_str(&format!("\n  {}{} {}", row.line, row.marker, row.text));
            }
            if units(&group) < units(&flat) {
                out.push(group);
                continue;
            }
        }
        out.push(flat);
    }
    out.join("\n")
}

fn shorten(line: &str, truncated: &mut bool) -> String {
    let head = utf16_prefix(line, MAX_LINE);
    if head.len() == line.len() {
        return line.to_owned();
    }
    *truncated = true;
    format!("{head}... [truncated]")
}

fn relative(base: &Path, path: &str) -> Option<String> {
    let rest = Path::new(path).strip_prefix(base).ok()?;
    let rest = rest.to_string_lossy().replace('\\', "/");
    (!rest.is_empty()).then_some(rest)
}

fn file_lines(path: &str) -> Vec<String> {
    let mut bytes = Vec::new();
    let read =
        File::open(path).and_then(|file| file.take(MAX_CONTEXT_FILE).read_to_end(&mut bytes));
    if read.is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    text.split('\n').map(str::to_owned).collect()
}

pub fn grep(args: GrepArgs, context: Context) -> Result<Job> {
    Ok(Job::new(move |abort, _| {
        abort.check()?;
        let rg = tool(&context, "rg", &["rg"]).ok_or_else(|| {
            ToolError::new("ripgrep (rg) is not available and could not be downloaded")
        })?;
        let requested = args
            .path
            .as_deref()
            .filter(|p| !p.is_empty())
            .unwrap_or(".");
        let search = paths::resolve(requested, &context.cwd);
        let Ok(meta) = std::fs::metadata(&search) else {
            let hint = paths::missing_hint(requested, &search, &context.cwd);
            let message = format!("Path not found: {}", search.display());
            return Err(ToolError::new(paths::with_hint(message, &hint)));
        };
        let around = args.context.filter(|n| *n > 0.0).unwrap_or(0.0) as u64;
        let limit = args.limit.unwrap_or(GREP_LIMIT).max(1.0);
        let mut command = shell::hidden_command(&rg);
        command.args([
            "--no-config",
            "--json",
            "--line-number",
            "--color=never",
            "--hidden",
        ]);
        if cfg!(windows) {
            command.arg("--crlf");
        }
        if args.ignore_case == Some(true) {
            command.arg("--ignore-case");
        }
        if args.literal == Some(true) {
            command.arg("--fixed-strings");
        }
        if let Some(glob) = args.glob.as_deref().filter(|glob| !glob.is_empty()) {
            command.args(["--glob", glob]);
        }
        command.arg("--").arg(&args.pattern).arg(&search);

        let mut matches: Vec<(String, u64, Option<String>)> = Vec::new();
        let mut count = 0u64;
        let (status, stderr) = stream(command, "ripgrep", abort, |line| {
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                return true;
            };
            if event["type"] != "match" {
                return true;
            }
            count += 1;
            let data = &event["data"];
            if let (Some(path), Some(number)) =
                (data["path"]["text"].as_str(), data["line_number"].as_u64())
            {
                let text = data["lines"]["text"].as_str();
                // Only what can be shown is kept.
                let text = text.map(|text| utf16_prefix(text, MAX_LINE + 4).to_owned());
                matches.push((path.to_owned(), number, text));
            }
            (count as f64) < limit
        })?;
        let reached = status.is_none();
        if let Some(code) = status
            && !matches!(code, Some(0 | 1))
        {
            return Err(ToolError::new(if stderr.is_empty() {
                format!("ripgrep exited with code {}", code.unwrap_or(-1))
            } else {
                stderr
            }));
        }
        if count == 0 {
            return Ok(Output::text("No matches found", None));
        }

        let mut shortened = false;
        let mut cache: HashMap<String, Vec<String>> = HashMap::new();
        let mut rows = Vec::new();
        for (path, number, line) in matches {
            abort.check()?;
            let file = relative(&search, &path)
                .filter(|_| meta.is_dir())
                .unwrap_or_else(|| {
                    Path::new(&path)
                        .file_name()
                        .map_or_else(|| path.clone(), |n| n.to_string_lossy().into_owned())
                });
            if let (0, Some(line)) = (around, &line) {
                let clean = line.replace("\r\n", "\n").replace('\r', "");
                let clean = clean.strip_suffix('\n').unwrap_or(&clean);
                let text = shorten(clean, &mut shortened);
                rows.push(Row {
                    file,
                    line: number,
                    marker: ':',
                    text,
                });
                continue;
            }
            let lines = cache
                .entry(path.clone())
                .or_insert_with(|| file_lines(&path));
            if lines.is_empty() {
                rows.push(Row {
                    file,
                    line: number,
                    marker: ':',
                    text: "(unable to read file)".to_owned(),
                });
                continue;
            }
            let first = number.saturating_sub(around).max(1);
            let last = if around > 0 {
                (lines.len() as u64).min(number.saturating_add(around))
            } else {
                number
            };
            for current in first..=last {
                let source = lines.get(current as usize - 1).map_or("", String::as_str);
                let text = shorten(&source.replace('\r', ""), &mut shortened);
                rows.push(Row {
                    file: file.clone(),
                    line: current,
                    marker: if current == number { ':' } else { '-' },
                    text,
                });
            }
        }
        // rg prints files in whatever order they finish.
        rows.sort_by(|a, b| a.file.encode_utf16().cmp(b.file.encode_utf16()));
        let mut notices = Vec::new();
        let mut details = Map::new();
        if reached {
            notices.push(format!(
                "{limit} matches limit reached. Use limit={} for more, or refine pattern",
                limit * 2.0
            ));
            details.insert("matchLimitReached".into(), json!(limit as i64));
        }
        let long = shortened.then(|| {
            let notice = format!(
                "Some lines truncated to {MAX_LINE} chars. Use read tool to see full lines"
            );
            ("linesTruncated", notice)
        });
        listing("pi-grep", grouped(&rows), notices, details, long)
    }))
}

#[derive(Deserialize)]
pub struct FindArgs {
    pattern: String,
    path: Option<String>,
    limit: Option<f64>,
}

pub fn find(args: FindArgs, context: Context) -> Result<Job> {
    Ok(Job::new(move |abort, _| {
        abort.check()?;
        let requested = args
            .path
            .as_deref()
            .filter(|p| !p.is_empty())
            .unwrap_or(".");
        let search = paths::resolve(requested, &context.cwd);
        let limit = match args.limit {
            Some(value) if !value.is_finite() || value.fract() != 0.0 || value < 1.0 => {
                return Err(ToolError::new("limit must be a positive integer"));
            }
            Some(value) => value.min(MAX_SAFE_INTEGER as f64) as u64,
            None => FIND_LIMIT as u64,
        };
        let Ok(meta) = std::fs::metadata(&search) else {
            let hint = paths::missing_hint(requested, &search, &context.cwd);
            let message = format!("Path not found: {}", search.display());
            return Err(ToolError::new(paths::with_hint(message, &hint)));
        };
        if !meta.is_dir() {
            let hint = paths::file_where_directory_hint(&search);
            let message = format!("Not a directory: {}", search.display());
            return Err(ToolError::new(paths::with_hint(message, &hint)));
        }
        let fd = tool(&context, "fd", &["fd", "fdfind"])
            .ok_or_else(|| ToolError::new("fd is not available and could not be downloaded"))?;
        let mut command = shell::hidden_command(&fd);
        command.args(["--glob", "--color=never", "--hidden"]);
        // Outside a repository fd needs telling to honour .gitignore; inside one, its own
        // rules keep parent ignore files from crossing into nested repositories.
        if !search.ancestors().any(|dir| dir.join(".git").exists()) {
            command.arg("--no-require-git");
        }
        let path_glob = args.pattern.contains('/');
        let pattern =
            if path_glob && !args.pattern.starts_with('/') && !args.pattern.starts_with("**/") {
                format!("**/{}", args.pattern)
            } else {
                args.pattern.clone()
            };
        // fd before 10.5.1 matches path globs against raw Windows separators.
        let matcher = if cfg!(windows) && path_glob {
            let glob = globset::GlobBuilder::new(&pattern)
                .literal_separator(true)
                .case_insensitive(!args.pattern.chars().any(char::is_uppercase))
                .build()
                .map_err(|error| ToolError::new(error.to_string()))?;
            Some(glob.compile_matcher())
        } else {
            None
        };
        if matcher.is_some() {
            command.args(["--absolute-path", "--", ""]);
        } else {
            command.arg("--max-results").arg(limit.to_string());
            if path_glob {
                command.arg("--full-path");
            }
            command.arg("--").arg(&pattern);
        }
        command.arg(&search);

        let mut found = Vec::new();
        let mut bytes = 0u64;
        let (status, stderr) = stream(command, "fd", abort, |line| {
            if let Some(matcher) = &matcher
                && !matcher.is_match(line.replace('\\', "/"))
            {
                return true;
            }
            bytes += line.len() as u64;
            found.push(line);
            // The listing is held in memory; stop long before that could matter.
            let enough = matcher.is_some() && found.len() as u64 >= limit;
            !enough && bytes < 32 * 1024 * 1024
        })?;
        if let Some(code) = status
            && code != Some(0)
            && found.iter().all(String::is_empty)
        {
            return Err(ToolError::new(if stderr.is_empty() {
                format!("fd exited with code {}", code.unwrap_or(-1))
            } else {
                stderr
            }));
        }
        let results: Vec<String> = found
            .iter()
            .map(|line| line.trim())
            .filter(|line| !line.is_empty())
            .map(|line| relativize(&search, line))
            .collect();
        if results.is_empty() {
            return Ok(Output::text("No files found matching pattern", None));
        }
        let mut notices = Vec::new();
        let mut details = Map::new();
        if results.len() as u64 >= limit {
            notices.push(format!(
                "{limit} results limit reached. Use limit={} for more, or refine pattern",
                limit.saturating_mul(2)
            ));
            details.insert("resultLimitReached".into(), json!(limit));
        }
        listing("pi-find", results.join("\n"), notices, details, None)
    }))
}

/// Relative to the search root, keeping the slash that marks a directory.
fn relativize(search: &Path, line: &str) -> String {
    // Only the platform's own separator becomes "/".
    let posix = |text: &str| {
        if cfg!(windows) {
            text.replace('\\', "/")
        } else {
            text.to_owned()
        }
    };
    let line = posix(line);
    let directory = line.ends_with('/');
    let shown = match Path::new(&line).strip_prefix(search) {
        Ok(rest) => posix(&rest.to_string_lossy()),
        Err(_) => line.clone(),
    };
    let shown = shown.trim_end_matches('/');
    format!("{shown}{}", if directory { "/" } else { "" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_rejects_non_positive_or_non_integer_limits() {
        let context = Context::new(std::env::temp_dir(), std::env::temp_dir());
        for bad in [0.0, -5.0, 1.5, f64::NAN, f64::INFINITY] {
            let job = find(
                FindArgs {
                    pattern: "*".to_owned(),
                    path: None,
                    limit: Some(bad),
                },
                context.clone(),
            )
            .unwrap();
            let err = job.run(&Abort::default(), &mut |_| {}).unwrap_err();
            assert_eq!(err.message, "limit must be a positive integer");
        }
    }
}
