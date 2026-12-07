//! Output limits, UTF-8 decoding of streams and the temporary files that keep cut output.

use std::collections::VecDeque;
use std::collections::hash_map::RandomState;
use std::fs::{File, OpenOptions};
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;

pub const MAX_LINES: u64 = 2000;
pub const MAX_BYTES: u64 = 50 * 1024;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Truncation {
    pub content: String,
    pub truncated: bool,
    pub truncated_by: Option<&'static str>,
    pub total_lines: u64,
    pub total_bytes: u64,
    pub output_lines: u64,
    pub output_bytes: u64,
    pub last_line_partial: bool,
    pub first_line_exceeds_limit: bool,
    pub max_lines: u64,
    pub max_bytes: u64,
}

impl Truncation {
    fn whole(content: &str, lines: u64, max_lines: u64, max_bytes: u64) -> Self {
        let bytes = content.len() as u64;
        Self {
            content: content.to_owned(),
            truncated: false,
            truncated_by: None,
            total_lines: lines,
            total_bytes: bytes,
            output_lines: lines,
            output_bytes: bytes,
            last_line_partial: false,
            first_line_exceeds_limit: false,
            max_lines,
            max_bytes,
        }
    }
}

fn line_count(content: &str) -> u64 {
    let newlines = content.bytes().filter(|byte| *byte == b'\n').count() as u64;
    newlines + u64::from(!content.is_empty() && !content.ends_with('\n'))
}

/// Keeps the first lines that fit; never a partial line.
pub fn truncate_head(content: &str, max_lines: u64, max_bytes: u64) -> Truncation {
    let total_lines = line_count(content);
    let mut result = Truncation::whole(content, total_lines, max_lines, max_bytes);
    if total_lines <= max_lines && result.total_bytes <= max_bytes {
        return result;
    }
    let (mut lines, mut bytes, mut by) = (0u64, 0u64, "lines");
    let body = content.strip_suffix('\n').unwrap_or(content);
    result.truncated = true;
    if body.split('\n').next().unwrap_or("").len() as u64 > max_bytes {
        by = "bytes";
        result.first_line_exceeds_limit = true;
    } else {
        for line in body.split('\n') {
            if lines >= max_lines {
                break;
            }
            let size = line.len() as u64 + u64::from(lines > 0);
            if bytes + size > max_bytes {
                by = "bytes";
                break;
            }
            lines += 1;
            bytes += size;
        }
    }
    result.content = body
        .split('\n')
        .take(lines as usize)
        .collect::<Vec<_>>()
        .join("\n");
    result.truncated_by = Some(by);
    result.output_lines = lines;
    result.output_bytes = result.content.len() as u64;
    result
}

/// Keeps the last lines that fit, or the end of one line that is too long on its own.
pub fn truncate_tail(content: &str, max_lines: u64, max_bytes: u64) -> Truncation {
    let total_lines = line_count(content);
    let mut result = Truncation::whole(content, total_lines, max_lines, max_bytes);
    if total_lines <= max_lines && result.total_bytes <= max_bytes {
        return result;
    }
    let body = content.strip_suffix('\n').unwrap_or(content);
    let (mut lines, mut bytes, mut by) = (0u64, 0u64, "lines");
    let mut start = body.len();
    let mut partial = None;
    for line in body.rsplit('\n') {
        if lines >= max_lines {
            break;
        }
        let size = line.len() as u64 + u64::from(lines > 0);
        if bytes + size > max_bytes {
            by = "bytes";
            if lines == 0 {
                let mut cut = line.len().saturating_sub(max_bytes as usize);
                while !line.is_char_boundary(cut) {
                    cut += 1;
                }
                partial = Some(line[cut..].to_owned());
                lines = 1;
                bytes = (line.len() - cut) as u64;
            }
            break;
        }
        lines += 1;
        bytes += size;
        start = start.saturating_sub(line.len() + usize::from(lines > 1));
    }
    result.truncated = true;
    result.truncated_by = Some(by);
    result.last_line_partial = partial.is_some();
    result.content = partial.unwrap_or_else(|| body[start..].to_owned());
    result.output_lines = lines;
    result.output_bytes = bytes;
    result
}

/// `toFixed(1)` of `bytes / unit`, which rounds halves up.
fn tenths(bytes: u64, unit: u64) -> String {
    let value = (u128::from(bytes) * 10 + u128::from(unit) / 2) / u128::from(unit);
    format!("{}.{}", value / 10, value % 10)
}

pub fn format_size(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes}B"),
        1024..1_048_576 => format!("{}KB", tenths(bytes, 1024)),
        _ => format!("{}MB", tenths(bytes, 1_048_576)),
    }
}

/// The first `units` UTF-16 units, as JavaScript's `slice` counts them.
pub fn utf16_prefix(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, ch) in text.char_indices() {
        used += ch.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

fn js_space(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

pub fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(js_space)
}

/// Decodes a byte stream, holding back a character split across two reads.
#[derive(Default)]
pub struct Utf8Stream {
    carry: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.carry.extend_from_slice(bytes);
        let mut out = String::with_capacity(self.carry.len());
        let mut done = 0;
        loop {
            match std::str::from_utf8(&self.carry[done..]) {
                Ok(rest) => {
                    out.push_str(rest);
                    done = self.carry.len();
                    break;
                }
                Err(error) => {
                    let valid = done + error.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&self.carry[done..valid]));
                    done = valid;
                    let Some(bad) = error.error_len() else { break };
                    out.push('\u{fffd}');
                    done += bad;
                }
            }
        }
        self.carry.drain(..done);
        out
    }

    pub fn finish(&mut self) -> String {
        let rest = std::mem::take(&mut self.carry);
        String::from_utf8_lossy(&rest).into_owned()
    }
}

/// A new private file in the temporary directory.
pub fn temp_file(prefix: &str) -> io::Result<(PathBuf, File)> {
    let id = RandomState::new().build_hasher().finish();
    let path = std::env::temp_dir().join(format!("{prefix}-{id:016x}.log"));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(&path)?;
    Ok((path, file))
}

const MAX_SPILLED_BYTES: u64 = 128 * 1024 * 1024;
static SPILLED: Mutex<VecDeque<(PathBuf, u64)>> = Mutex::new(VecDeque::new());

/// Counts a finished spill file and drops the oldest ones past the total budget.
pub fn keep_spill(path: PathBuf, bytes: u64) {
    let mut spilled = SPILLED.lock().unwrap_or_else(|poison| poison.into_inner());
    spilled.push_back((path, bytes));
    let mut total: u64 = spilled.iter().map(|entry| entry.1).sum();
    while total > MAX_SPILLED_BYTES && spilled.len() > 1 {
        let Some((oldest, size)) = spilled.pop_front() else {
            break;
        };
        total -= size;
        // Already gone is fine: the temporary directory is cleaned by others too.
        let _ = std::fs::remove_file(oldest);
    }
}

pub fn spill(prefix: &str, text: &str) -> io::Result<String> {
    let (path, mut file) = temp_file(prefix)?;
    file.write_all(text.as_bytes())?;
    let shown = path.to_string_lossy().into_owned();
    keep_spill(path, text.len() as u64);
    Ok(shown)
}
