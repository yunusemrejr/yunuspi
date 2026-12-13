//! One open session. Entries are held in memory and written under the write lock.
//!
//! A new session reaches disk with its first user or assistant message: the whole
//! history is written to a new file at once. After that each entry is one appended
//! line, and a failed append is cut off again. A file removed or emptied in the
//! meantime gets the whole history again.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;
use uuid::Uuid;
use yp_protocol::{EntryBody, NewEntry, Role, SessionEntry, SessionHeader, Usage, migrate};

use crate::index::{Index, Tree, visible};
use crate::load::{Loaded, identity, load};
use crate::lock::WriteLock;
use crate::{Error, clock, platform};

#[derive(Debug, Default)]
pub struct CreateOptions {
    pub id: Option<String>,
    pub parent_session: Option<String>,
}

#[derive(Debug)]
pub struct SessionStore {
    path: PathBuf,
    session_id: String,
    /// Records in file order, header first.
    entries: Vec<SessionEntry>,
    index: Index,
    invalid_lines: Vec<usize>,
    /// Whether the file exists and holds the history.
    flushed: bool,
    poisoned: Option<String>,
}

impl SessionStore {
    /// Starts a session whose file will be `<timestamp>_<id>.jsonl` in `directory`.
    pub fn create(cwd: &Path, directory: &Path, options: CreateOptions) -> Result<Self, Error> {
        let id = match options.id {
            Some(id) if is_valid_session_id(&id) => id,
            Some(_) => return Err(Error::InvalidId),
            None => Uuid::now_v7().to_string(),
        };
        platform::create_private_dir_all(directory).map_err(Error::io("create", directory))?;
        let timestamp = clock::now();
        let name = format!("{}_{id}.jsonl", timestamp.replace([':', '.'], "-"));
        let path = absolute(&directory.join(name))?;
        Self::unwritten(path, cwd, id, &timestamp, options.parent_session.as_deref())
    }

    /// Select by header, including renamed files. A directory can hold several
    /// projects. Only a desktop transcript folder keeps its owner across a move.
    pub fn open_by_id(
        directory: &Path,
        cwd: &Path,
        id: &str,
        allow_prefix: bool,
        moved_desktop: bool,
    ) -> Result<Option<Self>, Error> {
        if id.is_empty() || (!allow_prefix && !is_valid_session_id(id)) {
            return Err(Error::InvalidId);
        }
        let owner = (!moved_desktop).then_some(cwd);
        let Some((path, found)) = Self::find_id(&[directory.to_owned()], owner, id, allow_prefix)?
        else {
            return Ok(None);
        };
        Self::open_checked(&path, cwd, Some((&found, owner))).map(Some)
    }

    /// Diagnose a missing local ID without opening, migrating or repairing a
    /// foreign session. An explicit session directory limits the whole search.
    pub fn has_foreign_id(directory: &Path, root: Option<&Path>, id: &str) -> Result<bool, Error> {
        let mut directories = vec![directory.to_owned()];
        if let Some(root) = root
            && let Ok(entries) = fs::read_dir(root)
        {
            for entry in entries.flatten() {
                if entry.path() != directory && entry.file_type().is_ok_and(|t| t.is_dir()) {
                    directories.push(entry.path());
                }
            }
        }
        Ok(Self::find_id(&directories, None, id, true)?.is_some())
    }

    fn find_id(
        directories: &[PathBuf],
        owner: Option<&Path>,
        id: &str,
        allow_prefix: bool,
    ) -> Result<Option<(PathBuf, String)>, Error> {
        let mut exact = None;
        let mut prefix = None;
        let mut ambiguous = false;
        for directory in directories {
            let files = match fs::read_dir(directory) {
                Ok(files) => files,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(Error::io("list", directory)(err)),
            };
            for file in files {
                let path = file.map_err(Error::io("list", directory))?.path();
                if path.extension().is_none_or(|ext| ext != "jsonl") {
                    continue;
                }
                let Some(found) = identity(&path, owner) else {
                    continue;
                };
                if found == id {
                    if exact.replace((path, found)).is_some() {
                        return Err(Error::AmbiguousId);
                    }
                } else if allow_prefix && found.starts_with(id) {
                    ambiguous |= prefix.replace((path, found)).is_some();
                }
            }
        }
        if exact.is_none() && ambiguous {
            return Err(Error::AmbiguousId);
        }
        Ok(exact.or(prefix))
    }

    /// Opens a session file, repairing an interrupted tail and migrating an old
    /// format. A missing or empty file starts a new session at that path with `cwd`.
    pub fn open(path: &Path, cwd: &Path) -> Result<Self, Error> {
        Self::open_checked(path, cwd, None)
    }

    fn open_checked(
        path: &Path,
        cwd: &Path,
        expected: Option<(&str, Option<&Path>)>,
    ) -> Result<Self, Error> {
        let path = absolute(path)?;
        if let Some(parent) = path.parent() {
            platform::create_private_dir_all(parent).map_err(Error::io("create", parent))?;
        }
        let _lock = WriteLock::acquire(&path)?;
        if let Some((id, owner)) = expected
            && identity(&path, owner).as_deref() != Some(id)
        {
            return Err(Error::Changed);
        }
        if !path.try_exists().map_err(Error::io("inspect", &path))? {
            return Self::unwritten(path, cwd, Uuid::now_v7().to_string(), &clock::now(), None);
        }
        let Loaded {
            mut entries,
            invalid_lines,
        } = load(&path, true)?;
        let Some(id) = entries.first().and_then(SessionEntry::id) else {
            let size = fs::metadata(&path)
                .map_err(Error::io("inspect", &path))?
                .len();
            if size > 0 {
                return Err(Error::NotASession(path));
            }
            let mut store =
                Self::unwritten(path, cwd, Uuid::now_v7().to_string(), &clock::now(), None)?;
            replace_file(&store.path, &store.entries)?;
            store.flushed = true;
            return Ok(store);
        };
        let session_id = id.to_owned();
        if migrate(&mut entries, random_entry_id) {
            replace_file(&path, &entries)?;
        }
        Ok(Self {
            path,
            session_id,
            index: Index::build(&entries),
            entries,
            invalid_lines,
            flushed: true,
            poisoned: None,
        })
    }

    fn unwritten(
        path: PathBuf,
        cwd: &Path,
        id: String,
        timestamp: &str,
        parent_session: Option<&str>,
    ) -> Result<Self, Error> {
        let cwd = absolute(cwd)?;
        let header = SessionEntry::header(&id, timestamp, &cwd.to_string_lossy(), parent_session);
        Ok(Self {
            path,
            session_id: id,
            entries: vec![header],
            index: Index::default(),
            invalid_lines: Vec::new(),
            flushed: false,
            poisoned: None,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn is_flushed(&self) -> bool {
        self.flushed
    }

    /// Lines of the opened file that were skipped.
    pub fn invalid_lines(&self) -> &[usize] {
        &self.invalid_lines
    }

    pub fn header(&self) -> Option<SessionHeader<'_>> {
        self.entries.iter().find_map(SessionEntry::as_header)
    }

    /// All entries without the header. Recovered costs of another session are left out.
    pub fn entries(&self) -> impl Iterator<Item = &SessionEntry> {
        visible(&self.entries, &self.session_id)
    }

    pub fn entry(&self, id: &str) -> Option<&SessionEntry> {
        self.index
            .position(id)
            .map(|position| &self.entries[position])
    }

    pub fn leaf_id(&self) -> Option<&str> {
        self.index.leaf_id()
    }

    pub fn label(&self, id: &str) -> Option<&str> {
        self.index.label(id)
    }

    /// The title from the latest `session_info`; an empty one clears it.
    pub fn session_name(&self) -> Option<&str> {
        self.entries
            .iter()
            .rev()
            .find_map(|entry| match entry.body() {
                EntryBody::SessionInfo { name } => Some(name),
                _ => None,
            })?
            .map(str::trim)
            .filter(|name| !name.is_empty())
    }

    /// The path from the root to `from`, or to the leaf.
    pub fn branch(&self, from: Option<&str>) -> Result<Vec<&SessionEntry>, Error> {
        self.index.branch(&self.entries, from)
    }

    pub fn tree(&self) -> Tree<'_> {
        self.index.tree(&self.entries)
    }

    /// Moves the leaf, so that the next entry starts a branch there. `None` starts a new root.
    pub fn set_leaf(&mut self, id: Option<&str>) -> Result<(), Error> {
        if let Some(id) = id
            && !self.index.contains(id)
        {
            return Err(Error::EntryNotFound(id.to_owned()));
        }
        self.index.set_leaf(id.map(str::to_owned));
        Ok(())
    }

    /// Appends a child of the leaf and returns its id.
    pub fn append(&mut self, entry: NewEntry) -> Result<String, Error> {
        self.add(entry, false)
    }

    /// Like [`append`](Self::append), but on disk and synced before it returns,
    /// even in a session that has no conversation yet.
    pub fn append_durable(&mut self, entry: NewEntry) -> Result<String, Error> {
        self.flush()?;
        self.add(entry, true)
    }

    /// Moves the leaf to `from` and records a summary of the path left behind.
    pub fn branch_with_summary(
        &mut self,
        from: Option<&str>,
        summary: String,
        details: Option<Value>,
        usage: Option<Usage<'static>>,
        from_hook: Option<bool>,
    ) -> Result<String, Error> {
        let previous = self.leaf_id().map(str::to_owned);
        self.set_leaf(from)?;
        let entry = NewEntry::BranchSummary {
            from_id: previous.clone().unwrap_or_else(|| "root".to_owned()),
            summary,
            details,
            usage,
            from_hook,
        };
        let appended = self.add(entry, false);
        if appended.is_err() {
            self.index.set_leaf(previous);
        }
        appended
    }

    fn add(&mut self, mut body: NewEntry, mut durable: bool) -> Result<String, Error> {
        match &mut body {
            NewEntry::Label { target_id, .. } if !self.index.contains(target_id) => {
                return Err(Error::EntryNotFound(target_id.clone()));
            }
            NewEntry::SessionInfo { name } => *name = single_line(name),
            _ => {}
        }
        let id = self.new_entry_id();
        let entry = SessionEntry::new(&id, self.leaf_id(), &clock::now(), body);
        if let Some(owner) = entry.recovered_for_session() {
            if owner != self.session_id {
                return Err(Error::ForeignCost);
            }
            self.flush()?;
            durable = true;
        }

        let position = self.entries.len();
        self.entries.push(entry);
        if let Err(error) = self.persist(durable) {
            self.entries.pop();
            return Err(error);
        }
        // Ids, leaf and labels move only once the entry is accepted.
        self.index.add(position, &self.entries[position]);
        Ok(id)
    }

    fn new_entry_id(&self) -> String {
        std::iter::repeat_with(random_entry_id)
            .take(100)
            .find(|id| !self.index.contains(id))
            .unwrap_or_else(|| Uuid::new_v4().to_string())
    }

    /// Writes the newest entry, or the whole history when it is due for the first time.
    fn persist(&mut self, durable: bool) -> Result<(), Error> {
        self.check_poison()?;
        if !self.flushed {
            let has_conversation = self.entries.iter().any(|entry| {
                entry.message().is_some_and(|message| {
                    matches!(message.role(), Some(Role::User | Role::Assistant))
                })
            });
            return if has_conversation {
                self.flush()
            } else {
                Ok(())
            };
        }
        let Some(entry) = self.entries.last() else {
            return Ok(());
        };
        let line = line_of(entry)?;
        let _lock = WriteLock::acquire(&self.path)?;
        // Never created here: one appended line would be a file without a header.
        let existing = match platform::private_file().append(true).open(&self.path) {
            Ok(file) => {
                let size = file
                    .metadata()
                    .map_err(Error::io("inspect", &self.path))?
                    .len();
                Some((file, size))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(Error::io("open", &self.path)(error)),
        };
        let Some((file, size)) = existing.filter(|(_, size)| *size > 0) else {
            return replace_file(&self.path, &self.entries);
        };
        let mut file = SessionFile {
            file,
            path: &self.path,
        };
        match append_or_roll_back(&mut file, size, line.as_bytes(), durable) {
            Ok(()) => Ok(()),
            Err((error, None)) => Err(Error::io("append to", &self.path)(error)),
            Err((error, Some(rollback))) => {
                let reason = format!("{error}; rollback: {rollback}");
                self.poisoned = Some(reason.clone());
                Err(Error::Poisoned(reason))
            }
        }
    }

    /// Creates the file with everything held so far. Does nothing once it exists.
    pub fn flush(&mut self) -> Result<(), Error> {
        if self.flushed {
            return Ok(());
        }
        self.check_poison()?;
        let _lock = WriteLock::acquire(&self.path)?;
        let mut file = platform::private_file()
            .write(true)
            .create_new(true)
            .open(&self.path)
            .map_err(Error::io("create", &self.path))?;
        let written = write_all_synced(&mut file, &self.entries)
            .and_then(|()| self.path.parent().map_or(Ok(()), platform::sync_directory));
        drop(file);
        if let Err(error) = written {
            // This call created the file, and a partial one would block every retry.
            if let Err(cleanup) = fs::remove_file(&self.path) {
                let reason = format!("{error}; cleanup: {cleanup}");
                self.poisoned = Some(reason.clone());
                return Err(Error::Poisoned(reason));
            }
            return Err(Error::io("write", &self.path)(error));
        }
        self.flushed = true;
        Ok(())
    }

    fn check_poison(&self) -> Result<(), Error> {
        match &self.poisoned {
            Some(reason) => Err(Error::Poisoned(reason.clone())),
            None => Ok(()),
        }
    }
}

fn absolute(path: &Path) -> Result<PathBuf, Error> {
    std::path::absolute(path).map_err(Error::io("resolve", path))
}

pub(crate) fn random_entry_id() -> String {
    let mut id = Uuid::new_v4().simple().to_string();
    id.truncate(8);
    id
}

fn is_valid_session_id(id: &str) -> bool {
    let inner = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id.ends_with(|c: char| c.is_ascii_alphanumeric())
        && id.chars().all(inner)
}

fn single_line(name: &str) -> String {
    name.split(['\r', '\n'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_owned()
}

fn line_of(entry: &SessionEntry) -> Result<String, Error> {
    let mut line = serde_json::to_string(entry)?;
    line.push('\n');
    Ok(line)
}

fn write_all_synced(file: &mut File, entries: &[SessionEntry]) -> io::Result<()> {
    let mut writer = io::BufWriter::new(&mut *file);
    for entry in entries {
        serde_json::to_writer(&mut writer, entry)?;
        writer.write_all(b"\n")?;
    }
    writer.flush()?;
    drop(writer);
    file.sync_all()
}

/// Rewrites an existing session through a temporary file, so that a crash leaves
/// either the old content or the new. The caller holds the write lock.
fn replace_file(path: &Path, entries: &[SessionEntry]) -> Result<(), Error> {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".rewrite-{}", Uuid::new_v4()));
    let temporary = PathBuf::from(name);
    let write = || -> io::Result<()> {
        let mut file = platform::private_file()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        write_all_synced(&mut file, entries)?;
        drop(file);
        fs::rename(&temporary, path)?;
        path.parent().map_or(Ok(()), platform::sync_directory)
    };
    write().map_err(|error| {
        // Gone already if the rename succeeded.
        let _ = fs::remove_file(&temporary);
        Error::io("rewrite", path)(error)
    })
}

/// The file operations an append needs, so that a failing disk can be simulated.
trait Appendable {
    fn write_line(&mut self, line: &[u8]) -> io::Result<()>;
    fn sync(&mut self) -> io::Result<()>;
    fn cut_to(&mut self, size: u64) -> io::Result<()>;
}

/// A session file opened for appending.
struct SessionFile<'a> {
    file: File,
    path: &'a Path,
}

impl Appendable for SessionFile<'_> {
    fn write_line(&mut self, line: &[u8]) -> io::Result<()> {
        self.file.write_all(line)
    }

    fn sync(&mut self) -> io::Result<()> {
        self.file.sync_all()
    }

    fn cut_to(&mut self, size: u64) -> io::Result<()> {
        // Windows lets an append handle add data but not truncate.
        if cfg!(windows) {
            fs::OpenOptions::new()
                .write(true)
                .open(self.path)?
                .set_len(size)
        } else {
            self.file.set_len(size)
        }
    }
}

/// On failure returns the write error and, if the partial line could not be
/// removed either, the rollback error.
fn append_or_roll_back(
    file: &mut impl Appendable,
    size: u64,
    line: &[u8],
    durable: bool,
) -> Result<(), (io::Error, Option<io::Error>)> {
    let written = file
        .write_line(line)
        .and_then(|()| if durable { file.sync() } else { Ok(()) });
    written.map_err(|error| {
        let rollback = file
            .cut_to(size)
            .and_then(|()| if durable { file.sync() } else { Ok(()) });
        (error, rollback.err())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes half of each line, then fails.
    struct FullDisk {
        content: Vec<u8>,
        can_cut: bool,
    }

    impl Appendable for FullDisk {
        fn write_line(&mut self, line: &[u8]) -> io::Result<()> {
            self.content.extend_from_slice(&line[..line.len() / 2]);
            Err(io::ErrorKind::StorageFull.into())
        }

        fn sync(&mut self) -> io::Result<()> {
            Ok(())
        }

        fn cut_to(&mut self, size: u64) -> io::Result<()> {
            if !self.can_cut {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            self.content.truncate(size as usize);
            Ok(())
        }
    }

    #[test]
    fn a_partial_append_is_cut_off() {
        let mut disk = FullDisk {
            content: b"kept\n".to_vec(),
            can_cut: true,
        };
        let (error, rollback) = append_or_roll_back(&mut disk, 5, b"dropped\n", true).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::StorageFull);
        assert!(rollback.is_none());
        assert_eq!(disk.content, b"kept\n");
    }

    #[test]
    fn a_failed_rollback_is_reported() {
        let mut disk = FullDisk {
            content: Vec::new(),
            can_cut: false,
        };
        let (_, rollback) = append_or_roll_back(&mut disk, 0, b"line\n", false).unwrap_err();
        assert!(rollback.is_some());
    }

    /// The real implementation, including the second handle Windows needs.
    #[test]
    fn an_append_handle_can_cut_its_file() {
        let path = std::env::temp_dir().join(format!("yp-cut-{}", Uuid::new_v4()));
        fs::write(&path, b"kept\npartial").unwrap();
        let mut file = SessionFile {
            file: platform::private_file().append(true).open(&path).unwrap(),
            path: &path,
        };
        file.cut_to(5).unwrap();
        file.write_line(b"next\n").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"kept\nnext\n");
        fs::remove_file(&path).unwrap();
    }
}
