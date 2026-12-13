use std::io;
use std::path::{Path, PathBuf};

use yp_protocol::CURRENT_SESSION_VERSION;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("cannot {action} {}: {source}", path.display())]
    Io {
        action: &'static str,
        path: PathBuf,
        source: io::Error,
    },
    #[error("Session file is not a valid yunuspi session: {}", .0.display())]
    NotASession(PathBuf),
    #[error("The transcript is not a regular file: {}", .0.display())]
    NotRegular(PathBuf),
    #[error("Invalid session format version.")]
    InvalidVersion,
    #[error(
        "This transcript uses session format {0}. Update YunusPi to open it (this build supports {CURRENT_SESSION_VERSION})."
    )]
    NewerVersion(u64),
    #[error("The transcript changed while opening or reading it.")]
    Changed,
    #[error(
        "Session write is locked: {}. Retry after the active writer finishes; an unknown owner requires manual inspection.",
        .0.display()
    )]
    Busy(PathBuf),
    #[error("Cannot read session branch: cyclic parent links")]
    Cycle,
    #[error("Entry {0} not found")]
    EntryNotFound(String),
    #[error(
        "Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character"
    )]
    InvalidId,
    #[error("Multiple sessions match this ID. Use a unique ID or the transcript path.")]
    AmbiguousId,
    #[error("Recovered child cost belongs to a different session")]
    ForeignCost,
    /// A failed write could not be undone, so the store accepts no more writes.
    #[error("Session persistence failed and could not be rolled back: {0}")]
    Poisoned(String),
    #[error("cannot encode a session entry: {0}")]
    Encode(#[from] serde_json::Error),
}

impl Error {
    pub(crate) fn io(action: &'static str, path: &Path) -> impl FnOnce(io::Error) -> Error {
        let path = path.to_path_buf();
        move |source| Error::Io {
            action,
            path,
            source,
        }
    }
}
