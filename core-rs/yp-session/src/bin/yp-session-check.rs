//! Checks that session files survive reading and writing back.
//!
//! Prints counts, entry types, paths and line numbers, never anything from inside a line.
//! Exits with 1 on a difference or a file that cannot be read.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::Value;
use yp_protocol::{SessionEntry, parse_line};
use yp_session::{Index, read};

const NOT_A_RECORD: &str = "not a session record";

#[derive(Default)]
struct Totals {
    files: usize,
    lines: usize,
    identical: usize,
    differences: usize,
    types: BTreeMap<&'static str, usize>,
    sessions: usize,
    not_sessions: usize,
    failures: usize,
}

/// Equality that also requires the same key order.
fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|((a, x), (b, y))| a == b && same(x, y))
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len() && left.iter().zip(right).all(|(x, y)| same(x, y))
        }
        _ => left == right,
    }
}

/// Reads one line through the session types and writes it back.
/// Returns the entry type, the new text and whether the value is unchanged.
fn round_trip(line: &str) -> Option<(&'static str, String, bool)> {
    let original = parse_line(line).ok()?;
    let (kind, written) = match SessionEntry::try_from(original.value.clone()) {
        Ok(entry) => (entry.kind().name(), serde_json::to_string(&entry)),
        Err(_) => (NOT_A_RECORD, serde_json::to_string(&original.value)),
    };
    let written = written.ok()?;
    let unchanged = !original.lossy && same(&original.value, &parse_line(&written).ok()?.value);
    Some((kind, written, unchanged))
}

fn check_lines(path: &Path, totals: &mut Totals) -> std::io::Result<()> {
    let mut reader = BufReader::with_capacity(1 << 20, File::open(path)?);
    let mut bytes = Vec::new();
    for number in 1.. {
        bytes.clear();
        if reader.read_until(b'\n', &mut bytes)? == 0 {
            break;
        }
        let content = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
        let text = std::str::from_utf8(content);
        if text.is_ok_and(|text| text.trim().is_empty()) {
            continue;
        }
        totals.lines += 1;
        match text.ok().and_then(|text| Some((text, round_trip(text)?))) {
            Some((text, (kind, written, unchanged))) => {
                *totals.types.entry(kind).or_default() += 1;
                totals.identical += usize::from(written == text);
                if !unchanged {
                    totals.differences += 1;
                    println!("differs: {}:{number} ({kind})", path.display());
                }
            }
            None => {
                totals.differences += 1;
                println!("unreadable: {}:{number}", path.display());
            }
        }
    }
    Ok(())
}

/// Loads the file as the store does and walks its tree.
fn check_session(path: &Path, totals: &mut Totals) -> Result<(), yp_session::Error> {
    let loaded = read(path)?;
    if loaded.entries.is_empty() {
        totals.not_sessions += 1;
        return Ok(());
    }
    let index = Index::build(&loaded.entries);
    index.branch(&loaded.entries, None)?;
    index.tree(&loaded.entries);
    totals.sessions += 1;
    Ok(())
}

fn main() -> ExitCode {
    let files: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    if files.is_empty() {
        eprintln!("usage: yp-session-check <files...>");
        return ExitCode::from(2);
    }
    let mut totals = Totals::default();
    for path in &files {
        totals.files += 1;
        if let Err(error) = check_lines(path, &mut totals) {
            totals.failures += 1;
            println!("failed: {}: {error}", path.display());
            continue;
        }
        if let Err(error) = check_session(path, &mut totals) {
            totals.failures += 1;
            println!("failed: {}: {error}", path.display());
        }
    }
    println!(
        "files: {} ({} sessions, {} other, {} failed)",
        totals.files, totals.sessions, totals.not_sessions, totals.failures
    );
    println!(
        "lines: {} ({} byte-identical after rewriting, {} differences)",
        totals.lines, totals.identical, totals.differences
    );
    for (kind, count) in &totals.types {
        println!("  {kind}: {count}");
    }
    if totals.differences == 0 && totals.failures == 0 {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
