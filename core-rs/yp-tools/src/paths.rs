//! Path arguments as the model writes them, and the hints for a path that is not there.

use std::cmp::Ordering;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::{Result, ToolError};

fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let hex = |index: usize| {
            bytes
                .get(index)
                .and_then(|byte| (*byte as char).to_digit(16))
        };
        match (bytes[at], hex(at + 1), hex(at + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                at += 3;
            }
            (byte, ..) => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `/c/dir`, `/mnt/c/dir` and `/cygdrive/c/dir` name `C:\dir`.
fn windows_shell_path(path: &str) -> String {
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return path.to_owned();
    }
    let rest = &path[1..];
    let rest = rest
        .strip_prefix("mnt/")
        .or_else(|| rest.strip_prefix("cygdrive/"))
        .unwrap_or(rest);
    let mut chars = rest.chars();
    match (chars.next(), chars.next()) {
        (Some(drive), None | Some('/')) if drive.is_ascii_alphabetic() => format!(
            "{}:\\{}",
            drive.to_ascii_uppercase(),
            rest.get(2..).unwrap_or("").replace('/', "\\")
        ),
        _ => path.to_owned(),
    }
}

fn expand(input: &str) -> PathBuf {
    let input = if cfg!(windows) {
        windows_shell_path(input)
    } else {
        input.to_owned()
    };
    if input == "~" {
        return home();
    }
    let tilde = input
        .strip_prefix("~/")
        .or_else(|| input.strip_prefix("~\\").filter(|_| cfg!(windows)));
    if let Some(rest) = tilde {
        return home().join(rest.trim_start_matches(['/', '\\']));
    }
    if let Some(url) = input.strip_prefix("file://") {
        let path = percent_decode(url.strip_prefix("localhost").unwrap_or(url));
        let path = if cfg!(windows) {
            path.trim_start_matches('/').to_owned()
        } else {
            path
        };
        return PathBuf::from(path);
    }
    PathBuf::from(input)
}

/// Removes `.` and `..` without following links, as Node's `resolve` does.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn resolve(input: &str, cwd: &Path) -> PathBuf {
    let spaced: String = input
        .chars()
        .map(|ch| match ch {
            '\u{a0}' | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' => ' ',
            other => other,
        })
        .collect();
    resolve_literal(spaced.strip_prefix('@').unwrap_or(&spaced), cwd)
}

/// `resolve` for a path the user typed on the command line or sent in a command, as the
/// JavaScript core's `resolvePath` reads it with no options: no `@` prefix and no spaces
/// rewritten, a file name is what it says.
pub fn resolve_literal(input: &str, cwd: &Path) -> PathBuf {
    let path = expand(input);
    let mut base = expand(&cwd.to_string_lossy());
    // Node resolves a rooted path on its own, so on Windows `\dir` takes the process's drive.
    if path.has_root()
        && let Ok(current) = std::env::current_dir()
    {
        base = current;
    }
    lexical(&base.join(path))
}

/// `resolve`, trying the spellings macOS gives screenshot names.
pub fn resolve_read(input: &str, cwd: &Path) -> PathBuf {
    let resolved = resolve(input, cwd);
    if resolved.exists() {
        return resolved;
    }
    let text = resolved.to_string_lossy().into_owned();
    static AM_PM: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i) (AM|PM)\.").expect("constant pattern"));
    let nfd: String = text.nfd().collect();
    let variants = [
        AM_PM.replace_all(&text, "\u{202f}${1}.").into_owned(),
        nfd.clone(),
        text.replace('\'', "\u{2019}"),
        nfd.replace('\'', "\u{2019}"),
    ];
    variants
        .into_iter()
        .filter(|variant| *variant != text)
        .map(PathBuf::from)
        .find(|variant| variant.exists())
        .unwrap_or(resolved)
}

/// A write or edit target must be one nonempty line.
pub fn check_mutation_path(raw: &str) -> Result<()> {
    let control = |ch: char| ch.is_control() || ch == '\u{2028}' || ch == '\u{2029}';
    if crate::text::js_trim(raw).is_empty() || raw.chars().any(control) {
        return Err(ToolError::new(
            "Blocked: invalid filesystem path. Pass a nonempty single-line path without control characters. No file was changed.",
        ));
    }
    Ok(())
}

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(Default::default(), CollatorOptions::default()).expect("compiled data")
});

/// `a.toLowerCase().localeCompare(b.toLowerCase())`.
pub fn name_order(a: &str, b: &str) -> Ordering {
    COLLATOR.compare(&a.to_lowercase(), &b.to_lowercase())
}

const SKIP: [&str; 12] = [
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    ".next",
    "target",
    "dist",
    "build",
];
const MAX_LISTED: usize = 14;
/// A directory with more entries than this is not listed, only counted.
const LIST_LIMIT: usize = 40;
/// Reading a directory stops here, so a count that reaches it means "at least".
const READ_LIMIT: usize = 4000;
const MAX_SUGGESTIONS: usize = 3;
const SEARCH_ENTRIES: usize = 3500;
const SEARCH_TIME: Duration = Duration::from_millis(150);

/// Names and whether each is a directory (links are not followed).
fn list(path: &Path) -> Vec<(String, bool)> {
    let Ok(entries) = fs::read_dir(path) else {
        return Vec::new();
    };
    let mut found: Vec<_> = entries
        .flatten()
        .take(READ_LIMIT)
        .map(|entry| {
            let directory = entry.file_type().is_ok_and(|kind| kind.is_dir());
            (entry.file_name().to_string_lossy().into_owned(), directory)
        })
        .collect();
    found.sort();
    found
}

fn fold(name: &str) -> String {
    static NOISE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").expect("constant pattern"));
    let lower = name.nfkd().collect::<String>().to_lowercase();
    NOISE.replace_all(&lower, "").into_owned()
}

fn stem(name: &str) -> &str {
    match name.rfind('.') {
        Some(dot) if dot > 0 => &name[..dot],
        _ => name,
    }
}

fn distance(a: &[u16], b: &[u16], cap: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > cap {
        return None;
    }
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, left) in a.iter().enumerate() {
        let mut row = vec![i + 1];
        for (j, right) in b.iter().enumerate() {
            let cost = usize::from(left != right);
            row.push(
                (previous[j + 1] + 1)
                    .min(row[j] + 1)
                    .min(previous[j] + cost),
            );
        }
        if row.iter().all(|value| *value > cap) {
            return None;
        }
        previous = row;
    }
    previous.last().copied().filter(|value| *value <= cap)
}

pub fn similarity(wanted: &str, existing: &str) -> f64 {
    if wanted == existing {
        return 1.0;
    }
    let (a, b) = (fold(wanted), fold(existing));
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 0.98;
    }
    let first = fold(stem(wanted));
    if !first.is_empty() && first == fold(stem(existing)) {
        return 0.92;
    }
    let left: Vec<u16> = a.encode_utf16().collect();
    let right: Vec<u16> = b.encode_utf16().collect();
    let longest = left.len().max(right.len());
    let allowed = if longest >= 5 {
        (longest / 4).max(1)
    } else {
        1
    };
    if let Some(found) = distance(&left, &right, allowed) {
        return (1.0 - found as f64 / longest as f64).min(0.9);
    }
    if left.len().min(right.len()) >= 4 && (a.contains(&b) || b.contains(&a)) {
        return 0.7;
    }
    0.0
}

fn resolve_fuzzily(start: &Path, segments: &[String]) -> Vec<PathBuf> {
    let mut beams = vec![(start.to_owned(), 1.0f64)];
    for (index, segment) in segments.iter().enumerate() {
        let last = index + 1 == segments.len();
        let mut next = Vec::new();
        for (path, score) in &beams {
            let mut scored: Vec<_> = list(path)
                .into_iter()
                .filter(|(_, directory)| last || *directory)
                .map(|(name, _)| (similarity(segment, &name), name))
                .filter(|(found, _)| *found > 0.0)
                .collect();
            scored.sort_by(|x, y| y.0.total_cmp(&x.0));
            for (found, name) in scored.into_iter().take(3) {
                next.push((path.join(name), score * found));
            }
        }
        next.sort_by(|x, y| y.1.total_cmp(&x.1));
        next.truncate(4);
        beams = next;
    }
    beams.into_iter().map(|(path, _)| path).collect()
}

fn same_name_elsewhere(root: &Path, wanted: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut queue = std::collections::VecDeque::from([(root.to_owned(), 0)]);
    let started = Instant::now();
    let mut examined = 0;
    while examined < SEARCH_ENTRIES && started.elapsed() < SEARCH_TIME {
        let Some((directory, depth)) = queue.pop_front() else {
            break;
        };
        for (name, is_directory) in list(&directory) {
            examined += 1;
            if similarity(wanted, &name) >= 0.9 {
                found.push(directory.join(&name));
            }
            if is_directory && depth < 5 && !SKIP.contains(&name.as_str()) && !name.starts_with('.')
            {
                queue.push_back((directory.join(&name), depth + 1));
            }
            if examined >= SEARCH_ENTRIES {
                break;
            }
        }
    }
    found
}

fn shared_tail(a: &Path, b: &Path) -> usize {
    a.components()
        .rev()
        .zip(b.components().rev())
        .take_while(|(left, right)| left == right)
        .count()
}

fn entry_names(entries: Vec<(String, bool)>) -> String {
    let mut names: Vec<_> = entries
        .into_iter()
        .map(|(name, is_directory)| name + if is_directory { "/" } else { "" })
        .collect();
    names.sort_by(|a, b| name_order(a, b));
    if names.is_empty() {
        return "(empty)".to_owned();
    }
    let total = names.len();
    names.truncate(MAX_LISTED);
    let shown = names.join(", ");
    if total > MAX_LISTED {
        format!("{shown}, … (+{} more)", total - MAX_LISTED)
    } else {
        shown
    }
}

/// What a directory holds, as the end of a sentence about it: `contains: a, b` for a small
/// one, `contains 3990 entries.` for a busy one, whose names would be noise and would show
/// names that have nothing to do with the request.
fn contents(directory: &Path) -> String {
    let entries = list(directory);
    if entries.len() <= LIST_LIMIT {
        return format!("contains: {}", entry_names(entries));
    }
    let at_least = if entries.len() >= READ_LIMIT {
        "at least "
    } else {
        ""
    };
    format!("contains {at_least}{} entries.", entries.len())
}

/// Where else the requested file might be. Empty when there is nothing to add.
pub fn missing_hint(requested: &str, resolved: &Path, cwd: &Path) -> String {
    let mut anchor = resolved;
    let mut missing = Vec::new();
    while fs::metadata(anchor).is_err() {
        let (Some(parent), Some(name)) = (anchor.parent(), anchor.file_name()) else {
            return String::new();
        };
        if missing.len() >= 64 {
            return String::new();
        }
        missing.push(name.to_string_lossy().into_owned());
        anchor = parent;
    }
    missing.reverse();
    let directory = anchor.is_dir();
    let mut suggestions: Vec<PathBuf> = Vec::new();
    let add = |list: &mut Vec<PathBuf>, path: PathBuf| {
        if path != resolved && !list.contains(&path) && fs::metadata(&path).is_ok() {
            list.push(path);
        }
    };
    if directory {
        for path in resolve_fuzzily(anchor, &missing) {
            add(&mut suggestions, path);
        }
    }
    let slashed = requested.replace('\\', "/");
    let segments: Vec<&str> = slashed
        .split('/')
        .filter(|part| !matches!(*part, "" | "." | "~"))
        .collect();
    for skip in 0..segments.len() {
        // Windows would restart the path at a drive; Node's `join` keeps it as a bad name.
        if cfg!(windows) && segments[skip..].iter().any(|part| part.contains(':')) {
            continue;
        }
        let mut path = cwd.to_owned();
        path.extend(&segments[skip..]);
        add(&mut suggestions, lexical(&path));
    }
    if suggestions.len() < MAX_SUGGESTIONS {
        let name = resolved
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut elsewhere = same_name_elsewhere(cwd, &name);
        elsewhere.sort_by_key(|path| std::cmp::Reverse(shared_tail(path, resolved)));
        for path in elsewhere {
            add(&mut suggestions, path);
        }
    }
    let first = if directory {
        format!("Nearest existing directory: {}", anchor.display())
    } else {
        format!(
            "{} is a file, so nothing can exist below it.",
            anchor.display()
        )
    };
    if !suggestions.is_empty() {
        suggestions.truncate(MAX_SUGGESTIONS);
        let shown: Vec<_> = suggestions
            .iter()
            .map(|path| path.display().to_string())
            .collect();
        format!("{first}\nDid you mean: {}", shown.join(" | "))
    } else if directory {
        format!("{first}\nIt {}", contents(anchor))
    } else {
        first
    }
}

pub fn directory_read_hint(resolved: &Path) -> String {
    if !resolved.is_dir() {
        return String::new();
    }
    format!(
        "{} is a directory, not a file. Use ls to list it, or read one of its files. It {}",
        resolved.display(),
        contents(resolved)
    )
}

pub fn file_where_directory_hint(resolved: &Path) -> String {
    let Ok(meta) = fs::metadata(resolved) else {
        return String::new();
    };
    let Some(folder) = resolved.parent().filter(|_| !meta.is_dir()) else {
        return String::new();
    };
    format!(
        "{} is a file ({} bytes), not a directory. Use read to view it. Its folder {} {}",
        resolved.display(),
        meta.len(),
        folder.display(),
        contents(folder)
    )
}

pub fn with_hint(message: String, hint: &str) -> String {
    if hint.is_empty() {
        message
    } else {
        format!("{message}\n{hint}")
    }
}
