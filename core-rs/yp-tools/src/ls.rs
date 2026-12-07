//! `ls`: one directory, sorted, with `/` on directories.

use std::fs;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::files::fs_error;
use crate::text::{self, MAX_BYTES, MAX_SAFE_INTEGER, format_size, truncate_head};
use crate::{Context, Job, Output, Result, ToolError, paths};

const DEFAULT_LIMIT: f64 = 500.0;

#[derive(Deserialize)]
pub struct Args {
    path: Option<String>,
    limit: Option<f64>,
}

pub fn prepare(args: Args, context: Context) -> Result<Job> {
    Ok(Job::new(move |abort, _| {
        abort.check()?;
        let requested = args
            .path
            .as_deref()
            .filter(|p| !p.is_empty())
            .unwrap_or(".");
        let directory = paths::resolve(requested, &context.cwd);
        let limit = args.limit.unwrap_or(DEFAULT_LIMIT);
        let shown = directory.display();
        let Ok(meta) = fs::metadata(&directory) else {
            let hint = paths::missing_hint(requested, &directory, &context.cwd);
            let message = format!("Path not found: {shown}");
            return Err(ToolError::new(paths::with_hint(message, &hint)));
        };
        if !meta.is_dir() {
            let hint = paths::file_where_directory_hint(&directory);
            let message = format!("Not a directory: {shown}");
            return Err(ToolError::new(paths::with_hint(message, &hint)));
        }
        let unreadable = |error| {
            let reason = fs_error(&error, "scandir", &directory).message;
            ToolError::new(format!("Cannot read directory: {reason}"))
        };
        let mut names = Vec::new();
        for entry in fs::read_dir(&directory).map_err(unreadable)? {
            abort.check()?;
            let entry = entry.map_err(unreadable)?;
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        // Byte order first, as Node lists, so names that differ only in case stay put.
        names.sort();
        names.sort_by(|a, b| paths::name_order(a, b));
        let mut results = Vec::new();
        let mut limit_reached = false;
        for name in names {
            abort.check()?;
            if results.len() as f64 >= limit {
                limit_reached = true;
                break;
            }
            // Entries that cannot be examined, such as broken links, are left out.
            if let Ok(meta) = fs::metadata(directory.join(&name)) {
                results.push(name + if meta.is_dir() { "/" } else { "" });
            }
        }
        if results.is_empty() {
            return Ok(Output::text("(empty directory)", None));
        }
        let raw = results.join("\n");
        let truncation = truncate_head(&raw, MAX_SAFE_INTEGER, MAX_BYTES);
        let mut output = truncation.content.clone();
        let mut details = Map::new();
        let mut notices = Vec::new();
        if limit_reached {
            notices.push(format!(
                "{limit} entries limit reached. Use limit={} for more",
                limit * 2.0
            ));
            details.insert("entryLimitReached".into(), json!(limit as i64));
        }
        if truncation.truncated {
            let full = text::spill("pi-ls", &raw).map_err(|error| {
                ToolError::from(fs_error(&error, "open", &std::env::temp_dir()))
            })?;
            notices.push(format!(
                "{} limit reached. Full output: {full}",
                format_size(MAX_BYTES)
            ));
            details.insert("truncation".into(), json!(truncation));
            details.insert("fullOutputPath".into(), json!(full));
        }
        if !notices.is_empty() {
            output.push_str(&format!("\n\n[{}]", notices.join(". ")));
        }
        let details = (!details.is_empty()).then_some(Value::Object(details));
        Ok(Output::text(output, details))
    }))
}
