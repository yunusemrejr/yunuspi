//! Node-shaped filesystem errors, the per-file mutation queue and writes that stay on the
//! one regular file they opened.

use std::collections::{HashMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use crate::{Abort, Result, ToolError};

#[derive(Debug)]
pub struct FsError {
    pub code: &'static str,
    pub message: String,
}

impl From<FsError> for ToolError {
    fn from(error: FsError) -> Self {
        ToolError::new(error.message)
    }
}

fn code_of(error: &io::Error) -> (&'static str, &'static str) {
    use io::ErrorKind as Kind;
    #[cfg(unix)]
    match error.raw_os_error() {
        Some(libc::EPERM) => return ("EPERM", "operation not permitted"),
        Some(libc::ELOOP) => return ("ELOOP", "too many symbolic links encountered"),
        _ => {}
    }
    match error.kind() {
        Kind::NotFound => ("ENOENT", "no such file or directory"),
        Kind::NotADirectory => ("ENOTDIR", "not a directory"),
        Kind::PermissionDenied => ("EACCES", "permission denied"),
        Kind::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        Kind::AlreadyExists => ("EEXIST", "file already exists"),
        Kind::ReadOnlyFilesystem => ("EROFS", "read-only file system"),
        Kind::StorageFull => ("ENOSPC", "no space left on device"),
        Kind::InvalidFilename => ("ENAMETOOLONG", "name too long"),
        _ => ("EIO", "i/o error"),
    }
}

/// The message Node gives for the same failure.
pub fn fs_error(error: &io::Error, syscall: &str, path: &Path) -> FsError {
    let (code, reason) = code_of(error);
    let path = path.display();
    FsError {
        code,
        message: format!("{code}: {reason}, {syscall} '{path}'"),
    }
}

/// Opens without waiting on a FIFO, and (on Windows) can open a directory to name it.
pub fn open_existing(path: &Path, options: &mut OpenOptions) -> io::Result<File> {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(options, libc::O_NONBLOCK);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(
        options,
        windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS,
    );
    options.open(path)
}

#[derive(Debug, PartialEq)]
pub struct Identity {
    device: u64,
    inode: u64,
    size: u64,
    modified: i128,
    changed: i128,
}

impl Identity {
    fn same_inode(&self, other: &Self) -> bool {
        self.device == other.device && self.inode == other.inode
    }
}

#[cfg(unix)]
fn from_metadata(meta: &std::fs::Metadata) -> Identity {
    use std::os::unix::fs::MetadataExt;
    let nanos = |seconds: i64, rest: i64| i128::from(seconds) * 1_000_000_000 + i128::from(rest);
    Identity {
        device: meta.dev(),
        inode: meta.ino(),
        size: meta.len(),
        modified: nanos(meta.mtime(), meta.mtime_nsec()),
        changed: nanos(meta.ctime(), meta.ctime_nsec()),
    }
}

#[cfg(unix)]
pub fn identity(file: &File) -> io::Result<Identity> {
    Ok(from_metadata(&file.metadata()?))
}

#[cfg(windows)]
pub fn identity(file: &File) -> io::Result<Identity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    // SAFETY: the handle is open for the lifetime of `file` and `info` is a plain out struct.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let wide = |high: u32, low: u32| (u64::from(high) << 32) | u64::from(low);
    Ok(Identity {
        device: u64::from(info.dwVolumeSerialNumber),
        inode: wide(info.nFileIndexHigh, info.nFileIndexLow),
        size: wide(info.nFileSizeHigh, info.nFileSizeLow),
        modified: i128::from(wide(
            info.ftLastWriteTime.dwHighDateTime,
            info.ftLastWriteTime.dwLowDateTime,
        )),
        changed: i128::from(wide(
            info.ftCreationTime.dwHighDateTime,
            info.ftCreationTime.dwLowDateTime,
        )),
    })
}

/// What the path names now, or nothing when it names no file.
fn current(path: &Path) -> Result<Option<Identity>> {
    match open_existing(path, OpenOptions::new().read(true)).and_then(|file| identity(&file)) {
        Ok(found) => Ok(Some(found)),
        Err(error) if matches!(code_of(&error).0, "ENOENT" | "ENOTDIR" | "ELOOP") => Ok(None),
        // A write-only file cannot be opened to compare it; its metadata still can.
        #[cfg(unix)]
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => std::fs::metadata(path)
            .map(|meta| Some(from_metadata(&meta)))
            .map_err(|error| fs_error(&error, "stat", path).into()),
        Err(error) => Err(fs_error(&error, "stat", path).into()),
    }
}

/// An opened target of a write or an edit.
pub struct Target {
    pub file: File,
    path: PathBuf,
    initial: Identity,
    /// Opening may have created the file, so a later stop no longer cancels the write.
    creating: bool,
}

/// `options` asks for write access, plus read for an edit.
pub fn open_target(
    path: &Path,
    options: &mut OpenOptions,
    create: bool,
    abort: &Abort,
) -> std::result::Result<Target, (bool, FsError)> {
    let directory_or = |error: &io::Error| {
        if path.is_dir() {
            fs_error(&io::ErrorKind::IsADirectory.into(), "open", path)
        } else {
            fs_error(error, "open", path)
        }
    };
    let mut creating = false;
    let file = match open_existing(path, options) {
        Ok(file) => file,
        Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
            if abort.is_aborted() {
                let message = ToolError::aborted().message;
                return Err((false, FsError { code: "", message }));
            }
            creating = true;
            open_existing(path, options.create(true))
                .map_err(|error| (false, directory_or(&error)))?
        }
        Err(error) => return Err((false, directory_or(&error))),
    };
    let fail = |error: io::Error| (false, fs_error(&error, "fstat", path));
    let meta = file.metadata().map_err(fail)?;
    if !meta.is_file() {
        let message = format!("File mutation requires a regular file: {}", path.display());
        let code = if meta.is_dir() { "EISDIR" } else { "EINVAL" };
        return Err((false, FsError { code, message }));
    }
    let initial = identity(&file).map_err(fail)?;
    Ok(Target {
        file,
        path: path.to_owned(),
        initial,
        creating,
    })
}

impl Target {
    /// Whether the file was there before it was opened.
    pub fn existed(&self) -> bool {
        !self.creating
    }

    pub fn commit(mut self, bytes: &[u8], abort: &Abort) -> Result<()> {
        let path = self.path.display().to_string();
        if current(&self.path)?.as_ref() != Some(&self.initial) {
            return Err(ToolError::new(format!(
                "File changed before writing: {path} (optimistic-concurrency conflict). No bytes were written. Re-read the target before retrying."
            )));
        }
        if !self.creating {
            abort.check()?;
        }
        let failed = |error| ToolError::from(fs_error(&error, "write", &self.path));
        self.file.seek(SeekFrom::Start(0)).map_err(failed)?;
        self.file.write_all(bytes).map_err(failed)?;
        if (bytes.len() as u64) < self.initial.size {
            self.file.set_len(bytes.len() as u64).map_err(failed)?;
        }
        let written = current(&self.path)?;
        let Some(written) = written.filter(|found| found.same_inode(&self.initial)) else {
            return Err(ToolError::new(format!(
                "Path changed during writing: {path}. The opened file received the write. Inspect the current path before retrying."
            )));
        };
        if written.size != bytes.len() as u64 {
            return Err(ToolError::new(format!(
                "File size changed during writing: {path}. Inspect the file before retrying."
            )));
        }
        Ok(())
    }
}

#[derive(Default)]
struct Queues {
    next: u64,
    waiting: HashMap<PathBuf, VecDeque<u64>>,
}

static QUEUES: LazyLock<(Mutex<Queues>, Condvar)> = LazyLock::new(Default::default);

fn queues() -> MutexGuard<'static, Queues> {
    QUEUES.0.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// A place in the line for one file. Dropping it lets the next one run.
pub struct Turn {
    key: PathBuf,
    id: u64,
}

impl Turn {
    /// Aliases of one file, symlinks included, share a line.
    pub fn reserve(path: &Path) -> Result<Turn> {
        let key = match std::fs::canonicalize(path) {
            Ok(real) => real,
            Err(error) if matches!(code_of(&error).0, "ENOENT" | "ENOTDIR") => path.to_owned(),
            Err(error) => return Err(fs_error(&error, "realpath", path).into()),
        };
        let mut queues = queues();
        queues.next += 1;
        let id = queues.next;
        queues.waiting.entry(key.clone()).or_default().push_back(id);
        Ok(Turn { key, id })
    }

    pub fn wait(&self, abort: &Abort) -> Result<()> {
        let mut queues = queues();
        loop {
            abort.check()?;
            if queues.waiting.get(&self.key).and_then(|line| line.front()) == Some(&self.id) {
                return Ok(());
            }
            queues = QUEUES
                .1
                .wait_timeout(queues, Duration::from_millis(20))
                .map(|(guard, _)| guard)
                .unwrap_or_else(|poison| poison.into_inner().0);
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut queues = queues();
        if let Some(line) = queues.waiting.get_mut(&self.key) {
            line.retain(|id| *id != self.id);
            if line.is_empty() {
                queues.waiting.remove(&self.key);
            }
        }
        QUEUES.1.notify_all();
    }
}
