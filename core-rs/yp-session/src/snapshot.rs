//! A session file read to be shown, never to be continued.

use std::path::Path;

use yp_protocol::{SessionEntry, SessionHeader, migrate};

use crate::Error;
use crate::index::{Index, visible};
use crate::load::read;
use crate::store::random_entry_id;

/// What the file holds now. Nothing is written back: the tail an interrupted write left stays
/// as it is, no lock is taken, and an older format is upgraded in memory only.
#[derive(Debug)]
pub struct Snapshot {
    session_id: String,
    entries: Vec<SessionEntry>,
    index: Index,
}

impl Snapshot {
    /// `None` when the file is empty or not a session.
    pub fn read(path: &Path) -> Result<Option<Self>, Error> {
        let mut entries = read(path)?.entries;
        let Some(id) = entries.first().and_then(SessionEntry::id) else {
            return Ok(None);
        };
        let session_id = id.to_owned();
        migrate(&mut entries, random_entry_id);
        Ok(Some(Self {
            session_id,
            index: Index::build(&entries),
            entries,
        }))
    }

    pub fn header(&self) -> Option<SessionHeader<'_>> {
        self.entries.iter().find_map(SessionEntry::as_header)
    }

    /// All entries without the header, as [`crate::SessionStore::entries`] lists them.
    pub fn entries(&self) -> impl Iterator<Item = &SessionEntry> {
        visible(&self.entries, &self.session_id)
    }

    pub fn leaf_id(&self) -> Option<&str> {
        self.index.leaf_id()
    }
}
