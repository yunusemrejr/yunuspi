//! The version of each file the model last saw, so that a whole-file `write` cannot silently
//! discard a change another session, a sub-agent or an editor made in the meantime.
//!
//! Only what the model was shown counts as seen. A file its own command changed is therefore
//! refused once too: nothing on disk tells that change from another session's.
//!
//! An `edit` is never refused: it only replaces text it finds.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::{diff, edit::to_lf, evidence::sha256_hex, files::open_existing};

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

#[derive(Default)]
struct State {
    files: HashMap<PathBuf, Version>,
    order: u64,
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

    /// The model has the whole of `text` as the content of `path`.
    pub(crate) fn record(&self, path: &Path, text: &str) {
        let text = plain(text);
        let hash = sha256_hex(&text);
        let path = key(path);
        let mut state = self.state();
        state.order += 1;
        let order = state.order;
        let text = (text.len() <= MAX_TEXT).then_some(text);
        state.files.insert(
            path,
            Version {
                hash,
                text,
                order,
                refused: false,
            },
        );
        if state.files.len() > MAX_FILES {
            let oldest = state.files.iter().min_by_key(|(_, held)| held.order);
            if let Some(path) = oldest.map(|(path, _)| path.clone()) {
                state.files.remove(&path);
            }
        }
    }

    /// An edit turned `before` into `after`. The model saw the text it replaced, not the rest, so
    /// a change it has not seen stays unseen.
    pub(crate) fn record_edit(&self, path: &Path, before: &str, after: &str) {
        let before = sha256_hex(&plain(before));
        let file = key(path);
        let current = |held: &Version| held.hash == before;
        let known = self.state().files.get(&file).is_none_or(current);
        if known {
            self.record(path, after);
        }
    }

    /// The model read a part of `path`. That settles a refused write: a file too long for one
    /// read could otherwise never be written again.
    pub(crate) fn record_part(&self, path: &Path) {
        let file = key(path);
        let refused = |held: &Version| held.refused;
        if !self.state().files.get(&file).is_some_and(refused) {
            return;
        }
        match text_on_disk(path) {
            Some(current) => self.record(path, &current),
            None => drop(self.state().files.remove(&file)),
        }
    }

    /// Why `content` must not replace the file at `path` yet, or nothing when it may. A change
    /// the refusal shows counts as seen from here on; one too long to show has to be read first.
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
                self.record(path, &current);
                format!(
                    "What changed on disk:\n{diff}\nKeep that change unless it is meant to go: merge it into your content, then write again."
                )
            } else {
                if let Some(held) = self.state().files.get_mut(&file) {
                    held.refused = true;
                }
                "The change is too long to show here. Read the file first, merge what must stay into your content, then write again.".to_owned()
            }
        } else {
            // No read would show it as text, so the version the model saw is of no more use.
            self.state().files.remove(&file);
            "It is now binary or very large. Write again only if it is meant to be replaced."
                .to_owned()
        };
        Some(format!(
            "Write refused: {shown_path} changed on disk after you last read or wrote it (optimistic-concurrency conflict), and this content would discard that change. No file was changed. {next}"
        ))
    }
}
