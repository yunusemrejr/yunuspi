//! `edit`: exact text replacement, matched against the file as it was, keeping its BOM and
//! line endings.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Read;

use serde::Deserialize;
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

use crate::files::{Turn, fs_error, open_target};
use crate::text::{js_trim, js_trim_end, utf16_prefix};
use crate::{Context, Job, Output, Result, ToolError, arguments, diff, evidence, paths};

/// Matching needs the whole file in memory.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Replacement {
    old_text: String,
    new_text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Args {
    path: String,
    #[serde(default)]
    edits: Vec<Replacement>,
    expected_hash: Option<String>,
}

fn single(value: &Value) -> bool {
    value["oldText"].is_string() && value["newText"].is_string()
}

/// Accepts the shapes models send instead of an `edits` array.
pub(crate) fn normalize_arguments(mut args: Value) -> Value {
    let Some(object) = args.as_object_mut() else {
        return args;
    };
    match object.get("edits") {
        Some(Value::String(text)) => match serde_json::from_str::<Value>(text) {
            Ok(parsed @ Value::Array(_)) => {
                object.insert("edits".into(), parsed);
            }
            Ok(parsed) if single(&parsed) => {
                object.insert("edits".into(), json!([parsed]));
            }
            _ => {}
        },
        Some(edit) if single(edit) => {
            let edit = edit.clone();
            object.insert("edits".into(), json!([edit]));
        }
        _ => {}
    }
    if object.get("oldText").is_some_and(Value::is_string)
        && object.get("newText").is_some_and(Value::is_string)
    {
        let mut edits = object
            .get("edits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        edits.push(
            json!({ "oldText": object.remove("oldText"), "newText": object.remove("newText") }),
        );
        object.insert("edits".into(), Value::Array(edits));
    }
    args
}

pub fn prepare(args: Value, context: Context) -> Result<Job> {
    let args = normalize_arguments(args);
    if args["edits"].as_array().is_none_or(Vec::is_empty) {
        return Err(ToolError::new(
            "Edit tool input is invalid. edits must contain at least one replacement.",
        ));
    }
    let args: Args = arguments("edit", args)?;
    paths::check_mutation_path(&args.path)?;
    let absolute = paths::resolve(&args.path, &context.cwd);
    let turn = Turn::reserve(&absolute)?;
    Ok(Job::new(move |abort, _| {
        turn.wait(abort)?;
        let options = &mut OpenOptions::new();
        let mut target = open_target(&absolute, options.read(true).write(true), false, abort)
            .map_err(|(opened, error)| {
                if opened || !matches!(error.code, "ENOENT" | "ENOTDIR" | "EACCES" | "EPERM") {
                    return ToolError::from(error);
                }
                let hint = if matches!(error.code, "ENOENT" | "ENOTDIR") {
                    paths::missing_hint(&args.path, &absolute, &context.cwd)
                } else {
                    String::new()
                };
                let message = format!(
                    "Could not edit file: {}. Error code: {}.",
                    args.path, error.code
                );
                ToolError::new(paths::with_hint(message, &hint))
            })?;
        abort.check()?;
        let mut bytes = Vec::new();
        Read::by_ref(&mut target.file)
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| ToolError::from(fs_error(&error, "read", &absolute)))?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(ToolError::new(
                "Edit handles files up to 64.0MB. No file was changed.",
            ));
        }
        let raw = String::from_utf8(bytes).map_err(|_| {
            ToolError::new("Edit requires a valid UTF-8 text file. No file was changed.")
        })?;
        let content = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
        let bom = &raw[..raw.len() - content.len()];
        let normalized = to_lf(content);
        let before = content_hash(&normalized);
        if let Some(expected) = args.expected_hash.as_deref()
            && !expected.is_empty()
            && expected != before
        {
            return Err(ToolError::new(format!(
                "Edits rejected: {} changed since it was last read (optimistic-concurrency conflict; expected hash {expected}, current {before}). No file was changed. {}",
                args.path,
                conflict_help(&normalized, &args.edits)
            )));
        }
        let plan = plan(&normalized, &args.edits, &args.path).map_err(|message| {
            ToolError::new(format!(
                "{message}\nNo file was changed. Current content hash: {before}. {}",
                conflict_help(&normalized, &args.edits)
            ))
        })?;
        let updated = splice(&normalized, &plan, 0);
        let after = content_hash(&updated);
        abort.check()?;
        let finished = format!(
            "{bom}{}",
            with_original_endings(content, &normalized, &plan)
        );
        target.commit(finished.as_bytes(), abort)?;
        if let Some(seen) = &context.seen {
            seen.record_edit(&absolute, &raw, &finished);
        }
        let (shown, first_changed) = diff::display(&normalized, &updated);
        let mut details = json!({
            "diff": shown,
            "patch": diff::unified(&args.path, &normalized, &updated),
            "optimisticConcurrency": { "before": before, "after": after },
            "firstChangedLine": first_changed,
        });
        if let Some(proof) = evidence::mutation(&absolute, Some(&raw), &finished) {
            details["documentMutation"] = proof;
        }
        Ok(Output::text(
            format!(
                "Successfully replaced {} block(s) in {} (hash {after}).",
                args.edits.len(),
                args.path
            ),
            Some(details),
        ))
    }))
}

pub(crate) fn to_lf(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// The 24-digit hash `expectedHash` names, over UTF-16 units.
pub(crate) fn content_hash(text: &str) -> String {
    let (mut a, mut b, mut c) = (0x811c_9dc5u32, 16_777_619u32, (-1_657_305_572i32) as u32);
    for unit in text.encode_utf16() {
        let code = u32::from(unit);
        a = (a ^ code).wrapping_mul(16_777_619);
        b = b
            .wrapping_add(code)
            .wrapping_mul((-1_244_947_197i32) as u32);
        let mixed = (((a >> 7) as i32) ^ ((code << 3) as i32)) as u32;
        c = (c ^ mixed).wrapping_mul((-1_028_477_379i32) as u32);
    }
    format!("{a:08x}{b:08x}{c:08x}")
}

/// The lines around each edit's first long line, so a retry needs no second read.
fn conflict_help(content: &str, edits: &[Replacement]) -> String {
    let lines: Vec<&str> = content.split('\n').collect();
    let regions: Vec<String> = edits
        .iter()
        .take(4)
        .enumerate()
        .map(|(i, edit)| {
            let anchor = edit
                .old_text
                .split('\n')
                .find(|line| js_trim(line).encode_utf16().count() >= 12)
                .unwrap_or(&edit.old_text);
            let probe = utf16_prefix(js_trim(anchor), 24);
            let found = (!probe.is_empty()).then(|| content.find(probe)).flatten();
            let Some(at) = found else {
                return format!(
                    r#"{{"edit":{i},"anchorFound":false,"hint":"Anchor not present in the current file; re-read the target region."}}"#
                );
            };
            let line = content[..at].matches('\n').count() + 1;
            let refreshed: Vec<String> = (line.saturating_sub(7)..lines.len().min(line + 7))
                .map(|k| {
                    let text = lines[k];
                    if text.encode_utf16().count() > 160 {
                        format!("{}: {}…", k + 1, utf16_prefix(text, 160))
                    } else {
                        format!("{}: {text}", k + 1)
                    }
                })
                .collect();
            format!(
                r#"{{"edit":{i},"anchorFound":true,"line":{line},"refreshed":{}}}"#,
                json!(refreshed)
            )
        })
        .collect();
    format!(
        "[Refreshed current region(s) for retry: [{}]]",
        regions.join(",")
    )
}

fn punctuation(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            '\u{2018}'..='\u{201b}' => '\'',
            '\u{201c}'..='\u{201f}' => '"',
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            '\u{a0}' | '\u{2002}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' => ' ',
            other => other,
        })
        .collect()
}

/// Compatibility form, no trailing spaces, plain quotes, dashes and spaces.
fn fuzzy_view(text: &str) -> String {
    let composed: String = text.nfkc().collect();
    let trimmed: Vec<&str> = composed.split('\n').map(js_trim_end).collect();
    punctuation(&trimmed.join("\n"))
}

fn line_starts(lines: &[&str]) -> Vec<usize> {
    lines
        .iter()
        .scan(0, |at, line| {
            let start = *at;
            *at += line.len() + 1;
            Some(start)
        })
        .collect()
}

/// Where each grapheme of `raw` ends, by its offset in the normalized line.
fn boundaries(raw: &str, normalized: &str) -> Option<HashMap<usize, usize>> {
    let mut offsets = HashMap::from([(0, 0)]);
    let mut joined = String::new();
    for (index, grapheme) in raw.grapheme_indices(true) {
        joined.push_str(&punctuation(&grapheme.nfkc().collect::<String>()));
        if joined.len() <= normalized.len() {
            offsets.insert(joined.len(), index + grapheme.len());
        }
    }
    (js_trim_end(&joined) == normalized).then_some(offsets)
}

/// Maps offsets in the fuzzy view back to the source, whole graphemes only.
struct Mapper<'a> {
    source: Vec<&'a str>,
    view: Vec<&'a str>,
    source_starts: Vec<usize>,
    view_starts: Vec<usize>,
    cache: HashMap<usize, Option<HashMap<usize, usize>>>,
}

impl<'a> Mapper<'a> {
    fn new(original: &'a str, view: &'a str) -> Self {
        let source: Vec<_> = original.split('\n').collect();
        let view: Vec<_> = view.split('\n').collect();
        Self {
            source_starts: line_starts(&source),
            view_starts: line_starts(&view),
            source,
            view,
            cache: HashMap::new(),
        }
    }

    fn map(&mut self, index: usize, first: bool) -> Option<usize> {
        if self.source.len() != self.view.len() {
            return None;
        }
        let low = self.view_starts.partition_point(|start| *start <= index) - 1;
        let column = index - self.view_starts[low];
        let (raw, line) = (self.source[low], self.view[low]);
        let start = self.source_starts[low];
        if first && column == line.len() && low + 1 < self.view.len() {
            return Some(start + raw.len());
        }
        if column == 0 {
            return Some(start);
        }
        // Every punctuation substitution is one character for one character.
        if line.is_ascii() && punctuation(js_trim_end(raw)) == line {
            let at = raw
                .char_indices()
                .nth(column)
                .map_or(raw.len(), |(at, _)| at);
            return Some(start + at);
        }
        let offsets = self
            .cache
            .entry(low)
            .or_insert_with(|| boundaries(raw, line));
        offsets.as_ref()?.get(&column).map(|offset| start + offset)
    }
}

#[derive(Clone)]
struct Planned {
    index: usize,
    start: usize,
    end: usize,
    new_text: String,
}

fn bigrams(text: &str) -> HashMap<[u16; 2], usize> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut grams = HashMap::new();
    for pair in units.windows(2) {
        *grams.entry([pair[0], pair[1]]).or_insert(0) += 1;
    }
    grams
}

fn dice(a: &HashMap<[u16; 2], usize>, b: &HashMap<[u16; 2], usize>) -> f64 {
    let total: usize = a.values().chain(b.values()).sum();
    let shared: usize = a
        .iter()
        .map(|(gram, n)| *n.min(b.get(gram).unwrap_or(&0)))
        .sum();
    if total == 0 {
        0.0
    } else {
        (2 * shared) as f64 / total as f64
    }
}

/// The file's nearest lines to an oldText that matched nothing.
fn closest_lines(content: &str, old_text: &str) -> String {
    let lines: Vec<&str> = content.split('\n').collect();
    if lines.len() > 20_000 {
        return String::new();
    }
    let old: Vec<&str> = old_text.split('\n').collect();
    let length = |line: &str| js_trim(line).encode_utf16().count();
    let mut anchor: Option<usize> = None;
    for (i, line) in old.iter().enumerate() {
        if length(line) >= 8 && anchor.is_none_or(|best| length(line) > length(old[best])) {
            anchor = Some(i);
        }
    }
    let Some(anchor) = anchor else {
        return String::new();
    };
    let target = bigrams(js_trim(old[anchor]));
    let (mut best, mut best_score) = (0, 0.0);
    for (i, line) in lines.iter().enumerate() {
        if length(line) < 4 {
            continue;
        }
        let score = dice(&target, &bigrams(js_trim(line)));
        if score > best_score {
            (best, best_score) = (i, score);
        }
    }
    if best_score < 0.55 {
        return String::new();
    }
    let count = old.len().min(12);
    let start = best
        .saturating_sub(anchor.min(count - 1))
        .min(lines.len().saturating_sub(count));
    let shown: Vec<String> = lines
        .iter()
        .enumerate()
        .skip(start)
        .take(count)
        .map(|(i, line)| format!("{}: {line}", i + 1))
        .collect();
    format!(
        " Closest text in the file (lines {}-{}, {}% similar to your oldText):\n{}",
        start + 1,
        start + count,
        (best_score * 100.0).round(),
        utf16_prefix(&shown.join("\n"), 1400)
    )
}

fn not_found(path: &str, index: usize, total: usize, hint: &str) -> String {
    if total == 1 {
        format!(
            "Could not find the exact text in {path}. The old text must match exactly including all whitespace and newlines.{hint}"
        )
    } else {
        format!(
            "Could not find edits[{index}] in {path}. The oldText must match exactly including all whitespace and newlines.{hint}"
        )
    }
}

fn occurrences(haystack: &str, needle: &str, first: usize) -> usize {
    let (mut count, mut at) = (1, first);
    loop {
        let step = haystack[at..].chars().next().map_or(1, char::len_utf8);
        match haystack.get(at + step..).and_then(|rest| rest.find(needle)) {
            Some(found) => at += step + found,
            None => return count,
        }
        count += 1;
    }
}

/// Where every edit applies to the LF text, sorted and with agreeing overlaps merged.
fn plan(
    content: &str,
    edits: &[Replacement],
    path: &str,
) -> std::result::Result<Vec<Planned>, String> {
    let total = edits.len();
    let normalized: Vec<(String, String)> = edits
        .iter()
        .map(|edit| (to_lf(&edit.old_text), to_lf(&edit.new_text)))
        .collect();
    if let Some(i) = normalized.iter().position(|(old, _)| old.is_empty()) {
        return Err(if total == 1 {
            format!("oldText must not be empty in {path}.")
        } else {
            format!("edits[{i}].oldText must not be empty in {path}.")
        });
    }
    let fuzzy_content = std::cell::LazyCell::new(|| fuzzy_view(content));
    let mut mapper = None;
    let mut matched = Vec::new();
    for (index, (old, new_text)) in normalized.into_iter().enumerate() {
        let exact = content.find(&old);
        let (view, needle, found) = match exact {
            Some(at) => (content, old, Some(at)),
            None => {
                let view: &str = &fuzzy_content;
                let needle = fuzzy_view(&old);
                let found = (!needle.is_empty()).then(|| view.find(&needle)).flatten();
                (view, needle, found)
            }
        };
        let Some(mut start) = found else {
            let hint = closest_lines(content, &to_lf(&edits[index].old_text));
            return Err(not_found(path, index, total, &hint));
        };
        let count = occurrences(view, &needle, start);
        if count > 1 {
            return Err(if total == 1 {
                format!(
                    "Found {count} occurrences of the text in {path}. The text must be unique. Please provide more context to make it unique."
                )
            } else {
                format!(
                    "Found {count} occurrences of edits[{index}] in {path}. Each oldText must be unique. Please provide more context to make it unique."
                )
            });
        }
        let mut end = start + needle.len();
        if exact.is_none() {
            let mapper = mapper.get_or_insert_with(|| Mapper::new(content, &fuzzy_content));
            match (mapper.map(start, true), mapper.map(end, false)) {
                (Some(from), Some(to)) if to > from => (start, end) = (from, to),
                _ => {
                    let hint = " The equivalent match did not cover a complete source span.";
                    return Err(not_found(path, index, total, hint));
                }
            }
        }
        matched.push(Planned {
            index,
            start,
            end,
            new_text,
        });
    }
    matched.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    let resolved = Overlaps {
        base: content,
        path,
    }
    .resolve(matched)?;
    if splice(content, &resolved, 0) == content {
        return Err(if total == 1 {
            format!(
                "No changes made to {path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected."
            )
        } else {
            format!("No changes made to {path}. The replacements produced identical content.")
        });
    }
    Ok(resolved)
}

/// Overlapping edits are merged only when what they intend cannot be read two ways.
struct Overlaps<'a> {
    base: &'a str,
    path: &'a str,
}

impl Overlaps<'_> {
    fn lines(&self, start: usize, end: usize) -> String {
        // `end` is exclusive and may fall inside a character.
        let line = |at: usize| {
            self.base.as_bytes()[..at]
                .iter()
                .filter(|b| **b == b'\n')
                .count()
                + 1
        };
        let (first, last) = (line(start), line(end - 1));
        if first == last {
            format!("line {first}")
        } else {
            format!("lines {first}-{last}")
        }
    }

    fn describe(&self, edit: &Planned) -> String {
        format!(
            "edits[{}] ({})",
            edit.index,
            self.lines(edit.start, edit.end)
        )
    }

    fn conflict(&self, a: &Planned, b: &Planned) -> String {
        format!(
            "{} and {} overlap on {} in {}, and their replacements conflict there. Combine them into one edit whose oldText spans {}.",
            self.describe(a),
            self.describe(b),
            self.lines(b.start, a.end.min(b.end)),
            self.path,
            self.lines(a.start, a.end.max(b.end))
        )
    }

    fn append(
        &self,
        siblings: &mut Vec<Planned>,
        next: Planned,
    ) -> std::result::Result<(), String> {
        match siblings.last_mut() {
            Some(previous) if previous.end > next.start => {
                let shared = &self.base[next.start..previous.end];
                if !previous.new_text.ends_with(shared) || !next.new_text.starts_with(shared) {
                    return Err(self.conflict(previous, &next));
                }
                previous.end = next.end;
                previous.new_text.push_str(&next.new_text[shared.len()..]);
            }
            _ => siblings.push(next),
        }
        Ok(())
    }

    /// Takes ranges sorted outer first and checks every nested one against its parent.
    fn resolve(&self, sorted: Vec<Planned>) -> std::result::Result<Vec<Planned>, String> {
        let mut resolved = Vec::new();
        let mut open: Vec<(Planned, Vec<Planned>)> = Vec::new();
        let close = |open: &mut Vec<(Planned, Vec<Planned>)>, resolved: &mut Vec<Planned>| {
            let Some((edit, children)) = open.pop() else {
                return Ok(());
            };
            if let (Some(first), Some(last)) = (children.first(), children.last())
                && splice(&self.base[edit.start..edit.end], &children, edit.start) != edit.new_text
            {
                if children.len() == 1 {
                    return Err(self.conflict(&edit, first));
                }
                return Err(format!(
                    "{} and its contained edits on {} do not produce the same replacement in {}. Combine them into one edit whose oldText spans {}.",
                    self.describe(&edit),
                    self.lines(first.start, last.end),
                    self.path,
                    self.lines(edit.start, edit.end)
                ));
            }
            let siblings = open.last_mut().map_or(resolved, |parent| &mut parent.1);
            self.append(siblings, edit)
        };
        for edit in sorted {
            while open.last().is_some_and(|(outer, _)| edit.end > outer.end) {
                close(&mut open, &mut resolved)?;
            }
            if let Some((parent, _)) = open.last()
                && edit.start == parent.start
                && edit.end == parent.end
            {
                if edit.new_text != parent.new_text {
                    return Err(self.conflict(parent, &edit));
                }
                continue;
            }
            open.push((edit, Vec::new()));
        }
        while !open.is_empty() {
            close(&mut open, &mut resolved)?;
        }
        Ok(resolved)
    }
}

/// Applies sorted, disjoint replacements to a slice that begins at `offset`.
fn splice(content: &str, edits: &[Planned], offset: usize) -> String {
    let mut out = String::new();
    let mut cursor = 0;
    for edit in edits {
        out.push_str(&content[cursor..edit.start - offset]);
        out.push_str(&edit.new_text);
        cursor = edit.end - offset;
    }
    out.push_str(&content[cursor..]);
    out
}

/// The same replacements on the file's own text, leaving its newline bytes alone elsewhere.
fn with_original_endings(content: &str, normalized: &str, plan: &[Planned]) -> String {
    if content == normalized {
        return splice(content, plan, 0);
    }
    // Only CRLF gets shorter as LF; these are where it did, in LF offsets.
    let shortened: Vec<usize> = content
        .match_indices("\r\n")
        .enumerate()
        .map(|(n, (at, _))| at - n)
        .collect();
    let source = |offset: usize| offset + shortened.partition_point(|at| *at < offset);
    let ending = match content.find(['\r', '\n']) {
        Some(at) if content[at..].starts_with("\r\n") => "\r\n",
        Some(at) => &content[at..at + 1],
        None => "\n",
    };
    let mut out = String::new();
    let mut cursor = 0;
    for edit in plan {
        let (start, end) = (source(edit.start), source(edit.end));
        join(&mut out, &content[cursor..start]);
        join(&mut out, &edit.new_text.replace('\n', ending));
        cursor = end;
    }
    join(&mut out, &content[cursor..]);
    out
}

/// A bare CR before an LF at a splice is two breaks; a second LF keeps it so.
fn join(out: &mut String, chunk: &str) {
    if out.ends_with('\r') && chunk.starts_with('\n') {
        out.push('\n');
    }
    out.push_str(chunk);
}
