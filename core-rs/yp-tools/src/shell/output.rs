//! A command's output with bounded memory: the end (and optionally the start) for the
//! result, everything in a private temporary file up to a cap.

use std::fs::File;
use std::io::Write;
use std::path::PathBuf;

use serde_json::{Map, Value, json};

use super::Kind;
use crate::text::{self, MAX_LINES, Truncation, Utf8Stream, truncate_tail};

/// A command printing forever must not fill the disk behind the temporary directory.
const MAX_CAPTURE_BYTES: u64 = 64 * 1024 * 1024;
const OMISSION: &str = "[... middle output omitted ...]";

#[derive(Default)]
struct Lane {
    decoder: Utf8Stream,
    started: bool,
}

impl Lane {
    /// A byte order mark opening a stream is not output.
    fn decode(&mut self, text: String) -> String {
        if self.started || text.is_empty() {
            return text;
        }
        self.started = true;
        match text.strip_prefix('\u{feff}') {
            Some(rest) => rest.to_owned(),
            None => text,
        }
    }
}

pub struct Snapshot {
    pub truncation: Truncation,
    pub mode: &'static str,
    pub full_output_path: Option<String>,
    pub capture_error: Option<String>,
}

impl Snapshot {
    pub fn add_capture(&self, details: &mut Map<String, Value>) {
        if let Some(path) = &self.full_output_path {
            details.insert("fullOutputPath".into(), json!(path));
        }
        if let Some(error) = &self.capture_error {
            details.insert("captureError".into(), json!(error));
        }
    }
}

pub struct Accumulator {
    prefix: &'static str,
    max_bytes: u64,
    head_tail: bool,
    lanes: [Lane; 2],
    tail: String,
    tail_at_line_start: bool,
    head: String,
    head_room: usize,
    raw: Vec<u8>,
    raw_bytes: u64,
    bytes: u64,
    newlines: u64,
    open_line_bytes: u64,
    path: Option<PathBuf>,
    file: Option<File>,
    error: Option<String>,
    cancelled: bool,
}

impl Accumulator {
    pub fn new(kind: Kind, max_bytes: u64, head_tail: bool) -> Self {
        Self {
            prefix: match kind {
                Kind::Bash => "pi-bash",
                Kind::PowerShell => "pi-powershell",
            },
            max_bytes,
            head_tail,
            lanes: Default::default(),
            tail: String::new(),
            tail_at_line_start: true,
            head: String::new(),
            head_room: if head_tail {
                (max_bytes as usize).saturating_sub(OMISSION.len() + 2) / 2
            } else {
                0
            },
            raw: Vec::new(),
            raw_bytes: 0,
            bytes: 0,
            newlines: 0,
            open_line_bytes: 0,
            path: None,
            file: None,
            error: None,
            cancelled: false,
        }
    }

    pub fn append(&mut self, stream: usize, data: &[u8]) {
        let lane = &mut self.lanes[stream];
        let text = lane.decoder.push(data);
        let text = lane.decode(text);
        self.text(&text);
        if self.cancelled || self.error.is_some() {
            return;
        }
        self.raw_bytes += data.len() as u64;
        if self.path.is_none() && !self.too_long() {
            self.raw.extend_from_slice(data);
            return;
        }
        self.open_file();
        if self.raw_bytes > MAX_CAPTURE_BYTES {
            let cap = MAX_CAPTURE_BYTES / (1024 * 1024);
            self.fail(&format!("output exceeded the {cap} MiB capture cap"));
        } else {
            self.write(data);
        }
    }

    fn text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.head_room > 0 {
            let mut end = self.head_room.min(text.len());
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            self.head.push_str(&text[..end]);
            self.head_room = if end < text.len() {
                0
            } else {
                self.head_room - end
            };
        }
        self.bytes += text.len() as u64;
        self.tail.push_str(text);
        let rolling = self.max_bytes as usize * 2;
        if self.tail.len() > rolling * 2 {
            let mut start = self.tail.len() - rolling;
            while !self.tail.is_char_boundary(start) {
                start += 1;
            }
            self.tail_at_line_start = self.tail.as_bytes()[start - 1] == b'\n';
            self.tail.drain(..start);
        }
        match text.rfind('\n') {
            Some(last) => {
                self.newlines += text.bytes().filter(|byte| *byte == b'\n').count() as u64;
                self.open_line_bytes = (text.len() - last - 1) as u64;
            }
            None => self.open_line_bytes += text.len() as u64,
        }
    }

    fn lines(&self) -> u64 {
        self.newlines + u64::from(self.open_line_bytes > 0)
    }

    pub fn last_line_bytes(&self) -> u64 {
        self.open_line_bytes
    }

    fn too_long(&self) -> bool {
        self.raw_bytes > self.max_bytes || self.bytes > self.max_bytes || self.lines() > MAX_LINES
    }

    fn open_file(&mut self) {
        if self.path.is_some() || self.error.is_some() {
            return;
        }
        if self.cancelled {
            self.error = Some("Full output unavailable: capture cancelled".to_owned());
            return;
        }
        match text::temp_file(self.prefix) {
            Ok((path, file)) => {
                self.path = Some(path);
                self.file = Some(file);
                let raw = std::mem::take(&mut self.raw);
                self.write(&raw);
            }
            Err(error) => self.fail(&error.to_string()),
        }
    }

    fn write(&mut self, data: &[u8]) {
        if let Some(file) = &mut self.file
            && let Err(error) = file.write_all(data)
        {
            self.fail(&error.to_string());
        }
    }

    /// A partial file is never offered as the full output.
    fn fail(&mut self, reason: &str) {
        self.error
            .get_or_insert_with(|| format!("Full output unavailable: {reason}"));
        self.file = None;
        if let Some(path) = &self.path {
            // Already gone is as good as removed.
            let _ = std::fs::remove_file(path);
        }
    }

    pub fn cancel_capture(&mut self) {
        self.cancelled = true;
        self.raw = Vec::new();
        if self.file.is_some() {
            self.fail("capture cancelled");
        }
    }

    pub fn finish(&mut self) {
        for stream in 0..2 {
            let rest = self.lanes[stream].decoder.finish();
            self.text(&rest);
        }
        if self.too_long() {
            self.open_file();
        }
    }

    pub fn close(&mut self) {
        if self.file.take().is_some()
            && self.error.is_none()
            && let Some(path) = self.path.clone()
        {
            text::keep_spill(path, self.raw_bytes);
        }
    }

    fn head_tail_preview(&self, tail: &str) -> Truncation {
        let head_lines = (MAX_LINES - 1) / 2;
        let head = self
            .head
            .match_indices('\n')
            .nth(head_lines as usize - 1)
            .map_or_else(
                || self.head.strip_suffix('\n').unwrap_or(&self.head),
                |(end, _)| &self.head[..end],
            );
        let room = self
            .max_bytes
            .saturating_sub((OMISSION.len() + 2 + head.len()) as u64);
        let mut preview = truncate_tail(tail, MAX_LINES - 1 - head_lines, room);
        let parts: Vec<&str> = [head, OMISSION, &preview.content]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect();
        preview.content = parts.join("\n");
        preview.truncated_by = None;
        preview.output_bytes = preview.content.len() as u64;
        preview.output_lines =
            preview.content.split('\n').count() as u64 - u64::from(preview.content.ends_with('\n'));
        preview.first_line_exceeds_limit = false;
        preview
    }

    pub fn snapshot(&mut self, persist: bool) -> Snapshot {
        let tail = match self.tail.find('\n') {
            // The kept tail starts mid-line: drop that piece unless it is all there is.
            Some(first) if !self.tail_at_line_start && first + 1 < self.tail.len() => {
                &self.tail[first + 1..]
            }
            _ => &self.tail,
        };
        let truncated = self.lines() > MAX_LINES || self.bytes > self.max_bytes;
        let head_tail = self.head_tail && self.max_bytes >= OMISSION.len() as u64 + 4;
        let mut truncation = if truncated && head_tail {
            self.head_tail_preview(tail)
        } else {
            truncate_tail(tail, MAX_LINES, self.max_bytes)
        };
        let by = if self.bytes > self.max_bytes {
            "bytes"
        } else {
            "lines"
        };
        truncation.truncated_by = truncated.then(|| truncation.truncated_by.unwrap_or(by));
        truncation.truncated = truncated;
        truncation.total_lines = self.lines();
        truncation.total_bytes = self.bytes;
        truncation.max_lines = MAX_LINES;
        truncation.max_bytes = self.max_bytes;
        if persist && truncated {
            self.open_file();
        }
        let path = self.path.as_ref().filter(|_| self.error.is_none());
        Snapshot {
            truncation,
            mode: if head_tail { "head-tail" } else { "tail" },
            full_output_path: path.map(|path| path.to_string_lossy().into_owned()),
            capture_error: self.error.clone(),
        }
    }
}
