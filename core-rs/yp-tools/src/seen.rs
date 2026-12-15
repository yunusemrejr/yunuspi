//! The version of each file the model last saw, so that a whole-file `write` cannot silently
//! discard a change another session, a sub-agent or an editor made in the meantime.
//!
//! Only what the model was sent counts as seen. A file its own command changed is therefore
//! refused once too: nothing on disk tells that change from another session's.
//!
//! An `edit` is never refused: it only replaces text it finds.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::{
    diff,
    edit::to_lf,
    evidence::sha256_hex,
    files::{Identity, identity, open_existing},
    text::MAX_BYTES,
};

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

    /// A version that is not compared as text, but by the file's own marks of change.
    fn opaque(identity: &Identity) -> Self {
        Self {
            hash: format!("{identity:?}"),
            text: None,
            order: 0,
            refused: false,
        }
    }
}

#[derive(Default)]
struct State {
    files: HashMap<PathBuf, Version>,
    /// What results show that the model has not been sent yet.
    shown: HashMap<PathBuf, Version>,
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

/// The version of `path` on disk, with its text when it is a regular file of a size worth
/// comparing. Never waits on a FIFO.
fn on_disk(path: &Path) -> io::Result<(Version, Option<String>, Identity)> {
    let file = open_existing(path, OpenOptions::new().read(true))?;
    let (meta, marks) = (file.metadata()?, identity(&file)?);
    let mut text = String::new();
    let whole = meta.is_file()
        && meta.len() <= MAX_LOADED
        && file.take(MAX_LOADED + 1).read_to_string(&mut text).is_ok()
        && text.len() as u64 <= MAX_LOADED;
    Ok(if whole {
        (Version::of(&text), Some(text), marks)
    } else {
        (Version::opaque(&marks), None, marks)
    })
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
        self.state().shown.insert(key(path), version);
    }

    /// The next model request carries every result so far. Until then the calls of one reply run
    /// blind: a second write beside a refused one was made without the refusal.
    pub fn delivered(&self) {
        let mut state = self.state();
        for (path, version) in std::mem::take(&mut state.shown) {
            state.hold(path, version);
        }
    }

    /// An edit turned `before` into `after`. The model saw the text it replaced, not the rest, so
    /// a change it has not seen stays unseen.
    pub(crate) fn edited(&self, path: &Path, before: &str, after: &str) {
        let before = sha256_hex(&plain(before));
        let path = key(path);
        let mut state = self.state();
        if let Some(shown) = state.shown.get_mut(&path) {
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

    /// A read showed a part of `path`. The first one is the version later changes are told from.
    /// One that went `as far` as a read goes also settles a refused write: a file too long for
    /// one read could otherwise never be written again.
    pub(crate) fn shows_part(&self, path: &Path, as_far: bool, opened: &Identity) {
        let file = key(path);
        let wanted = {
            let state = self.state();
            match state.files.get(&file) {
                Some(held) => held.refused && as_far,
                None => !state.shown.contains_key(&file),
            }
        };
        if wanted {
            // A rename during the streamed read must never acknowledge the replacement.
            let version = match on_disk(path) {
                Ok((version, _, marks)) if &marks == opened => version,
                _ => Version::opaque(opened),
            };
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
        let Ok((version, current, _)) = on_disk(path) else {
            return Some(format!(
                "Write refused: {shown_path} cannot be read now, so nothing tells whether it changed since you last read or wrote it. No file was changed. Check it with bash first."
            ));
        };
        let current = current.as_deref().map(plain);
        if hash == version.hash || current.as_ref().is_some_and(|now| *now == plain(content)) {
            return None;
        }
        let change = before
            .zip(current.as_ref().filter(|now| now.len() <= MAX_TEXT))
            .map(|(before, now)| diff::unified(shown_path, &before, now))
            .filter(|diff| diff.len() <= MAX_DIFF_CHARS && diff.lines().count() <= MAX_DIFF_LINES);
        let too_long = |text: &String| {
            let first = text.lines().next().unwrap_or_default();
            first.len() as u64 > MAX_BYTES
        };
        // `told`: this refusal says all there is to learn of the version, so it counts as seen.
        let (told, next) = match (&current, change) {
            (_, Some(diff)) => (
                true,
                format!(
                    "What changed on disk:\n{diff}\nKeep that change unless it is meant to go: merge it into your content, then write again."
                ),
            ),
            (None, _) => (
                true,
                "It is now binary or very large. Write again only if it is meant to be replaced."
                    .to_owned(),
            ),
            (Some(now), _) if too_long(now) => (
                true,
                "Its first line is too long for read to show: look at it with bash, and write again only if it is meant to be replaced.".to_owned(),
            ),
            _ => (
                false,
                "The change is too long to show here. Read the file first, merge what must stay into your content, then write again.".to_owned(),
            ),
        };
        let mut state = self.state();
        if told {
            state.shown.insert(file, version);
        } else if let Some(held) = state.files.get_mut(&file) {
            held.refused = true;
        }
        drop(state);
        Some(format!(
            "Write refused: {shown_path} changed on disk after you last read or wrote it (optimistic-concurrency conflict), and this content would discard that change. No file was changed. {next}"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_read_does_not_acknowledge_a_replacement_at_the_same_path() {
        let path = std::env::temp_dir().join(format!("yp-partial-{}", std::process::id()));
        let original = std::fs::File::create_new(&path).unwrap();
        let opened = identity(&original).unwrap();
        drop(original);
        std::fs::remove_file(&path).unwrap();
        let mut replacement = std::fs::File::create_new(&path).unwrap();
        std::io::Write::write_all(&mut replacement, b"new replacement").unwrap();
        drop(replacement);
        let seen = Seen::default();
        seen.shows_part(&path, false, &opened);
        seen.delivered();
        let conflict = seen.conflict(&path, "f", "stale");
        std::fs::remove_file(&path).unwrap();
        assert!(conflict.is_some());
    }
}
