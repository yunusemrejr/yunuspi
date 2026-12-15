//! `read`: a text range or an image, streamed so a large file never sits in memory.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::files::{FsError, Turn, fs_error, open_existing};
use crate::text::{self, MAX_BYTES, MAX_LINES, Utf8Stream, format_size, truncate_head};
use crate::{Abort, Context, Job, Output, Result, ToolError, edit, evidence, image_input, paths};

#[derive(Deserialize)]
pub struct Args {
    path: String,
    offset: Option<f64>,
    limit: Option<f64>,
}

pub fn prepare(args: Args, context: Context) -> Result<Job> {
    let absolute = paths::resolve_read(&args.path, &context.cwd);
    let turn = Turn::reserve(&absolute)?;
    Ok(Job::new(move |abort, _| {
        turn.wait(abort)?;
        execute(&args, &absolute, &context, abort)
    }))
}

fn non_vision_note(context: &Context, path: &Path) -> Option<String> {
    context.model.as_ref().filter(|model| !model.images)?;
    let listed = json!([path.to_string_lossy()]);
    Some(format!(
        "Current model does not support images. The image will be omitted from this request; appearance remains unreviewed. Use image_understand({{action:\"models\"}}) to discover available vision routes, then image_understand with an explicit permitted provider/model and paths:{listed}. Catalog discovery is read-only; inference follows the selected route and cost permissions. Keep the main session model unchanged. Metadata and successful rendering cannot establish visual quality."
    ))
}

fn open(path: &Path, args: &Args, cwd: &Path) -> Result<File> {
    let failed = |error: FsError| {
        let hint = match error.code {
            "ENOENT" | "ENOTDIR" => {
                paths::missing_hint(&args.path, &paths::resolve(&args.path, cwd), cwd)
            }
            "EISDIR" => paths::directory_read_hint(&paths::resolve(&args.path, cwd)),
            _ => String::new(),
        };
        ToolError::new(paths::with_hint(error.message, &hint))
    };
    let file = open_existing(path, OpenOptions::new().read(true)).map_err(|error| {
        let missing = matches!(
            error.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        );
        failed(fs_error(
            &error,
            if missing { "access" } else { "open" },
            path,
        ))
    })?;
    let meta = file
        .metadata()
        .map_err(|error| failed(fs_error(&error, "fstat", path)))?;
    if meta.is_file() {
        return Ok(file);
    }
    let (code, what) = if meta.is_dir() {
        ("EISDIR", "Path is a directory")
    } else {
        ("EINVAL", "Read requires a regular file")
    };
    let message = format!("{what}: {}", path.display());
    Err(failed(FsError { code, message }))
}

fn execute(args: &Args, absolute: &Path, context: &Context, abort: &Abort) -> Result {
    let mut file = open(absolute, args, &context.cwd)?;
    let mut sniff = Vec::with_capacity(image_input::SNIFF_BYTES);
    let failed = |error: io::Error| ToolError::from(fs_error(&error, "read", absolute));
    let opened = context
        .seen
        .as_ref()
        .map(|_| crate::files::identity(&file))
        .transpose()
        .map_err(failed)?;
    Read::by_ref(&mut file)
        .take(image_input::SNIFF_BYTES as u64)
        .read_to_end(&mut sniff)
        .map_err(failed)?;
    match image_input::detect(&sniff) {
        Some(mime) => read_image(sniff, file, mime, absolute, context),
        None => read_text(
            args,
            sniff.as_slice().chain(file),
            opened,
            absolute,
            context,
            abort,
        ),
    }
}

fn read_image(
    mut bytes: Vec<u8>,
    file: File,
    mime: &'static str,
    absolute: &Path,
    context: &Context,
) -> Result {
    file.take(image_input::MAX_INPUT_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|error| ToolError::from(fs_error(&error, "read", absolute)))?;
    let note = non_vision_note(context, absolute);
    let processed = image_input::process(&bytes, mime, context.resize_images);
    let mut lines = Vec::new();
    let image = match processed {
        Ok(image) => {
            lines.push(format!("Read image file [{}]", image.mime));
            lines.extend(image.hints);
            Some(json!({ "type": "image", "data": image.data, "mimeType": image.mime }))
        }
        Err(message) => {
            lines.push(format!("Read image file [{mime}]"));
            lines.push(message.to_owned());
            None
        }
    };
    lines.extend(note);
    let mut output = Output::text(lines.join("\n"), None);
    output.content.extend(image);
    Ok(output)
}

/// The selected lines: a bounded prefix in memory, everything in a file once it is too long.
#[derive(Default)]
struct Selection {
    kept: String,
    bytes: u64,
    newlines: u64,
    ends_with_newline: bool,
    first_line_bytes: u64,
    spill: Option<(PathBuf, File)>,
    spill_error: Option<String>,
}

impl Selection {
    fn push(&mut self, piece: &str) {
        if piece.is_empty() {
            return;
        }
        if self.newlines == 0 {
            self.first_line_bytes += piece.find('\n').unwrap_or(piece.len()) as u64;
        }
        self.newlines += piece.bytes().filter(|byte| *byte == b'\n').count() as u64;
        self.ends_with_newline = piece.ends_with('\n');
        self.bytes += piece.len() as u64;
        if self.spill.is_none() && self.spill_error.is_none() && self.bytes > MAX_BYTES {
            self.open_spill();
        }
        self.write(piece);
        // One byte past the limit is enough to tell that a line does not fit.
        let room = (MAX_BYTES as usize + 8).saturating_sub(self.kept.len());
        let mut end = room.min(piece.len());
        while !piece.is_char_boundary(end) {
            end -= 1;
        }
        self.kept.push_str(&piece[..end]);
    }

    fn write(&mut self, piece: &str) {
        if let Some((path, file)) = &mut self.spill
            && let Err(error) = file.write_all(piece.as_bytes())
        {
            self.spill_error = Some(fs_error(&error, "write", path).code.to_owned());
            self.discard();
        }
    }

    fn open_spill(&mut self) {
        match text::temp_file("pi-read") {
            Ok(spill) => {
                self.spill = Some(spill);
                let kept = std::mem::take(&mut self.kept);
                self.write(&kept);
                self.kept = kept;
            }
            Err(error) => {
                self.spill_error = Some(fs_error(&error, "open", Path::new("")).code.to_owned())
            }
        }
    }

    fn discard(&mut self) {
        if let Some((path, _)) = self.spill.take() {
            let _ = std::fs::remove_file(path);
        }
    }

    fn report_spill(&mut self, output: &mut String, details: &mut Map<String, Value>) {
        if let Some((path, _)) = self.spill.take() {
            let shown = path.to_string_lossy().into_owned();
            text::keep_spill(path, self.bytes);
            output.push_str(&format!("\n\n[Full untruncated output: {shown}]"));
            details.insert("fullOutputPath".into(), json!(shown));
        } else {
            let code = self.spill_error.take().unwrap_or_default();
            let failure = format!("Could not save full read output ({code}).");
            output.push_str(&format!("\n\n[{failure}]"));
            details.insert("captureError".into(), json!(failure));
        }
    }

    fn lines(&self) -> u64 {
        self.newlines + u64::from(self.bytes > 0 && !self.ends_with_newline)
    }
}

fn read_text(
    args: &Args,
    mut source: impl Read,
    opened: Option<crate::files::Identity>,
    absolute: &Path,
    context: &Context,
    abort: &Abort,
) -> Result {
    // As JavaScript: no offset, or zero, starts at the first line.
    let start = args
        .offset
        .map_or(0, |offset| (offset - 1.0).max(0.0) as u64);
    let limit = args.limit.map(|limit| limit.max(0.0) as u64);
    let end = limit.map_or(u64::MAX, |limit| start.saturating_add(limit));

    let mut selected = Selection::default();
    let mut decoder = Utf8Stream::default();
    let mut line = 0u64;
    let mut buffer = vec![0; 64 * 1024];
    let mut feed = |piece: String, selected: &mut Selection| {
        for part in piece.split_inclusive('\n') {
            if line >= start && line < end {
                // The newline after the last selected line is not part of the range.
                let last = line + 1 == end;
                selected.push(if last {
                    part.strip_suffix('\n').unwrap_or(part)
                } else {
                    part
                });
            }
            line += u64::from(part.ends_with('\n'));
        }
    };
    loop {
        if abort.is_aborted() {
            selected.discard();
            return Err(ToolError::aborted());
        }
        let read = source.read(&mut buffer).map_err(|error| {
            selected.discard();
            ToolError::from(fs_error(&error, "read", absolute))
        })?;
        if read == 0 {
            break;
        }
        feed(decoder.push(&buffer[..read]), &mut selected);
    }
    feed(decoder.finish(), &mut selected);
    let total = line + 1;
    if start >= total {
        let offset = args.offset.unwrap_or_default();
        return Err(ToolError::new(format!(
            "Offset {offset} is beyond end of file ({total} lines total)"
        )));
    }

    let shown_start = start + 1;
    let limited = limit.map(|_| end.min(total) - start);
    let mut truncation = truncate_head(&selected.kept, MAX_LINES, MAX_BYTES);
    truncation.total_lines = selected.lines();
    truncation.total_bytes = selected.bytes;
    let mut details = Map::new();
    let first_line_too_long = truncation.first_line_exceeds_limit;
    let output = if first_line_too_long {
        // As read.js: the notice points at a bash fallback and nothing is spilled.
        selected.discard();
        details.insert("truncation".into(), json!(truncation));
        format!(
            "[Line {shown_start} is {}, exceeds {} limit. Use bash: sed -n '{shown_start}p' {} | head -c {MAX_BYTES}]",
            format_size(selected.first_line_bytes),
            format_size(MAX_BYTES),
            args.path
        )
    } else if truncation.truncated {
        let shown_end = shown_start + truncation.output_lines - 1;
        let next = shown_end + 1;
        let by = if truncation.truncated_by == Some("lines") {
            String::new()
        } else {
            format!(" ({} limit)", format_size(MAX_BYTES))
        };
        let mut output = format!(
            "{}\n\n[Showing lines {shown_start}-{shown_end} of {total}{by}. Use offset={next} to continue.]",
            truncation.content
        );
        details.insert("truncation".into(), json!(truncation));
        if selected.spill.is_none() && selected.spill_error.is_none() {
            // Cut by line count alone: everything selected is still in memory.
            selected.open_spill();
        }
        selected.report_spill(&mut output, &mut details);
        output
    } else if let Some(shown) = limited.filter(|shown| start + shown < total) {
        let remaining = total - (start + shown);
        let next = start + shown + 1;
        format!(
            "{}\n\n[{remaining} more lines in file. Use offset={next} to continue.]",
            truncation.content
        )
    } else {
        truncation.content.clone()
    };

    let complete =
        start == 0 && !truncation.truncated && limited.is_none_or(|shown| shown >= total);
    // As read.js: a whole-file read carries the hash an edit's `expectedHash` names.
    if complete && !first_line_too_long && args.offset.is_none_or(|offset| offset == 1.0) {
        let text = truncation
            .content
            .strip_prefix('\u{feff}')
            .unwrap_or(&truncation.content);
        details.insert(
            "contentHash".into(),
            json!(edit::content_hash(&edit::to_lf(text))),
        );
        if let Some(seen) = &context.seen {
            seen.shows(absolute, text);
        }
    } else if let (Some(seen), Some(opened)) = (&context.seen, opened) {
        let as_far = start == 0 && truncation.truncated && !first_line_too_long;
        seen.shows_part(absolute, as_far, &opened);
    }
    if let Some(proof) = evidence::read(absolute, &truncation.content, complete) {
        details.insert("documentRead".into(), proof);
    }
    let details = (!details.is_empty()).then_some(Value::Object(details));
    Ok(Output::text(output, details))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_first_line_points_at_bash_and_spills_nothing() {
        let content = format!("{}\nnext line", "x".repeat(MAX_BYTES as usize + 1));
        let args = Args {
            path: "input.txt".into(),
            offset: None,
            limit: None,
        };
        let output = read_text(
            &args,
            content.as_bytes(),
            None,
            Path::new("input.txt"),
            &Context::new(".", "."),
            &Abort::default(),
        )
        .unwrap();
        let text = output.content[0]["text"].as_str().unwrap();
        assert!(text.starts_with("[Line 1 is "), "{text}");
        assert!(!text.contains("Full untruncated output"), "{text}");
        let details = output.details.unwrap();
        assert!(details.get("truncation").is_some());
        assert!(details.get("fullOutputPath").is_none());
        assert!(details.get("captureError").is_none());
    }
}
