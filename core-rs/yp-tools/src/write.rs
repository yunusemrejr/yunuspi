//! `write`: create or replace one file.

use std::fs::OpenOptions;
use std::io;

use serde::Deserialize;
use serde_json::json;

use crate::files::{Turn, fs_error, open_target};
use crate::{Context, Job, Output, Result, ToolError, evidence, paths};

#[derive(Deserialize)]
pub struct Args {
    path: String,
    content: String,
}

pub fn prepare(args: Args, context: Context) -> Result<Job> {
    paths::check_mutation_path(&args.path)?;
    let absolute = paths::resolve(&args.path, &context.cwd);
    let turn = Turn::reserve(&absolute)?;
    Ok(Job::new(move |abort, _| {
        turn.wait(abort)?;
        if let Some(parent) = absolute.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                // Node tells a file in the way of the directory itself apart from one above it.
                let kind = if parent.is_file() {
                    io::ErrorKind::AlreadyExists
                } else if error.kind() == io::ErrorKind::AlreadyExists {
                    io::ErrorKind::NotADirectory
                } else {
                    error.kind()
                };
                ToolError::from(fs_error(&kind.into(), "mkdir", parent))
            })?;
        }
        abort.check()?;
        let target = open_target(&absolute, OpenOptions::new().write(true), true, abort)
            .map_err(|(_, error)| ToolError::from(error))?;
        // Compared after opening: `commit` refuses if the file changes between here and there.
        if let Some(seen) = &context.seen
            && target.existed()
            && let Some(refusal) = seen.conflict(&absolute, &args.path, &args.content)
        {
            return Err(ToolError::new(refusal));
        }
        target.commit(args.content.as_bytes(), abort)?;
        if let Some(seen) = &context.seen {
            seen.record(&absolute, &args.content);
        }
        let details = evidence::mutation(&absolute, None, &args.content)
            .map(|proof| json!({ "documentMutation": proof }));
        Ok(Output::text(
            format!("Successfully wrote to {}", args.path),
            details,
        ))
    }))
}
