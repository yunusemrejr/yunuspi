//! The version of each file the model last saw, so that a whole-file `write` cannot silently
//! discard a change another session, a sub-agent or an editor made in the meantime.
//!
//! Only what the model was sent counts as seen. A file its own command changed is therefore
//! refused once too: nothing on disk tells that change from another session's.
//!
//! An `edit` is never refused: it only replaces text it finds.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::{diff, edit::to_lf, evidence::sha256_hex, files::open_existing, text::MAX_BYTES};

const MAX_FILES: usize = 256;
/// A longer text is compared by its hash alone, and its change is not shown.
const MAX_TEXT: usize = 128 * 1024;
const MAX_LOADED: u64 = 8 * 1024 * 1024;
const MAX_DIFF_LINES: usize = 80;
const MAX_DIFF_CHARS: usize = 4_000;

struct Version {
    hash: String,
    text: Option<String>,
    order: u64,
    /// A write was refused over a change that is still to be read.
    refused: bool,
}

impl Version {
    fn of(text: &str) -> Self {
        let text = plain(text);
        Self {
            hash: sha256_hex(&text),
            text: (text.len() <= MAX_TEXT).then_some(text),
            order: 0,
            refused: false,
        }
    }
}

#[derive(Default)]
struct State {
    files: HashMap<PathBuf, Version>,
    /// What results show that the model has not been sent yet; no version to forget the file.
    shown: HashMap<PathBuf, Option<Version>>,
    order: u64,
}

impl State {
    fn hold(&mut self, path: PathBuf, mut version: Version) {
        self.order += 1;
        version.order = self.order;
        self.files.insert(path, version);
        if self.files.len() > MAX_FILES {
            let oldest = self.files.iter().min_by_key(|(_, held)| held.order);
            if let Some(path) = oldest.map(|(path, _)| path.clone()) {
                self.files.remove(&path);
            }
        }
    }
}

/// One session's record. Clones share it.
#[derive(Clone, Default)]
pub struct Seen(Arc<Mutex<State>>);

impl std::fmt::Debug for Seen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Seen")
    }
}

fn plain(text: &str) -> String {
    to_lf(text.strip_prefix('\u{feff}').unwrap_or(text))
}

/// The text of a regular file of a size worth comparing; never waits on a FIFO.
fn text_on_disk(path: &Path) -> Option<String> {
    let file = open_existing(path, OpenOptions::new().read(true)).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_LOADED {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_LOADED + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= MAX_LOADED).then_some(text)
}

fn key(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned())
}

impl Seen {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The model wrote the whole of `text` to `path`.
    pub(crate) fn wrote(&self, path: &Path, text: &str) {
        let path = key(path);
        let mut state = self.state();
        state.shown.remove(&path);
        state.hold(path, Version::of(text));
    }

    /// A result holds the whole of `text`, the content of `path`.
    pub(crate) fn shows(&self, path: &Path, text: &str) {
        let version = Version::of(text);
        self.state().shown.insert(key(path), Some(version));
    }

    /// The next model request carries every result so far. Until then the calls of one reply run
    /// blind: a second write beside a refused one was made without the refusal.
    pub fn delivered(&self) {
        let mut state = self.state();
        for (path, version) in std::mem::take(&mut state.shown) {
            match version {
                Some(version) => state.hold(path, version),
                None => drop(state.files.remove(&path)),
            }
        }
    }

    /// An edit turned `before` into `after`. The model saw the text it replaced, not the rest, so
    /// a change it has not seen stays unseen.
    pub(crate) fn edited(&self, path: &Path, before: &str, after: &str) {
        let before = sha256_hex(&plain(before));
        let path = key(path);
        let mut state = self.state();
        if let Some(Some(shown)) = state.shown.get_mut(&path) {
            if shown.hash == before {
                *shown = Version::of(after);
            }
        } else if state
            .files
            .get(&path)
            .is_none_or(|held| held.hash == before)
        {
            state.hold(path, Version::of(after));
        }
    }

    /// A read of `path` from its start was cut at the size limit. That settles a refused write: a
    /// file too long for one read could otherwise never be written again.
    pub(crate) fn shows_start(&self, path: &Path) {
        let file = key(path);
        if self
            .state()
            .files
            .get(&file)
            .is_some_and(|held| held.refused)
        {
            let version = text_on_disk(path).map(|text| Version::of(&text));
            self.state().shown.insert(file, version);
        }
    }

    /// Why `content` must not replace the file at `path` yet, or nothing when it may. A change
    /// the refusal shows counts as seen once delivered; one too long to show has to be read.
    /// The file is loaded only when there is a version to compare it with.
    pub(crate) fn conflict(&self, path: &Path, shown_path: &str, content: &str) -> Option<String> {
        let file = key(path);
        let (hash, before) = {
            let state = self.state();
            let held = state.files.get(&file)?;
            (held.hash.clone(), held.text.clone())
        };
        let next = if let Some(current) = text_on_disk(path) {
            let now = plain(&current);
            if hash == sha256_hex(&now) || now == plain(content) {
                return None;
            }
            let change = before
                .filter(|_| now.len() <= MAX_TEXT)
                .map(|before| diff::unified(shown_path, &before, &now))
                .filter(|diff| {
                    diff.len() <= MAX_DIFF_CHARS && diff.lines().count() <= MAX_DIFF_LINES
                });
            if let Some(diff) = change {
                self.shows(path, &current);
                format!(
                    "What changed on disk:\n{diff}\nKeep that change unless it is meant to go: merge it into your content, then write again."
                )
            } else if now
                .lines()
                .next()
                .is_some_and(|line| line.len() as u64 > MAX_BYTES)
            {
                self.state().shown.insert(file, None);
                "Its first line is too long for read to show: look at it with bash, and write again only if it is meant to be replaced.".to_owned()
            } else {
                if let Some(held) = self.state().files.get_mut(&file) {
                    held.refused = true;
                }
                "The change is too long to show here. Read the file first, merge what must stay into your content, then write again.".to_owned()
            }
        } else {
            // No read would show it as text, so the version the model saw is of no more use.
            self.state().shown.insert(file, None);
            "It is now binary or very large. Write again only if it is meant to be replaced."
                .to_owned()
        };
        Some(format!(
            "Write refused: {shown_path} changed on disk after you last read or wrote it (optimistic-concurrency conflict), and this content would discard that change. No file was changed. {next}"
        ))
    }
}
