//! Where saving files and finding processes differs between operating systems.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io;
use std::path::Path;

use crate::Error;

/// Options for opening a session file or one of its companions: a file created
/// through them is readable by its owner only. Windows relies on the folder's ACL.
pub(crate) fn private_file() -> OpenOptions {
    #[allow(unused_mut)]
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

fn private_dir_builder() -> DirBuilder {
    #[allow(unused_mut)]
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
}

pub(crate) fn create_private_dir(path: &Path) -> io::Result<()> {
    private_dir_builder().create(path)
}

pub(crate) fn create_private_dir_all(path: &Path) -> io::Result<()> {
    private_dir_builder().recursive(true).create(path)
}

/// Opens an existing regular file, never through a symbolic link.
pub(crate) fn open_regular(path: &Path, write: bool) -> Result<File, Error> {
    let mut options = OpenOptions::new();
    options.read(true).write(write);
    // O_NONBLOCK keeps a named pipe from hanging the open.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        libc::O_NOFOLLOW | libc::O_NONBLOCK,
    );
    #[cfg(not(unix))]
    if fs::symlink_metadata(path)
        .map_err(Error::io("inspect", path))?
        .is_symlink()
    {
        return Err(Error::NotRegular(path.to_path_buf()));
    }
    let file = options.open(path).map_err(Error::io("open", path))?;
    let metadata = file.metadata().map_err(Error::io("inspect", path))?;
    if !metadata.is_file() {
        return Err(Error::NotRegular(path.to_path_buf()));
    }
    Ok(file)
}

/// Opens an existing regular file for appending, never through a symbolic link.
/// Returns `Ok(None)` when the path does not exist.
pub(crate) fn open_regular_append(path: &Path) -> Result<Option<File>, Error> {
    let mut options = private_file();
    options.append(true);
    // O_NONBLOCK keeps a named pipe from hanging the open.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        libc::O_NOFOLLOW | libc::O_NONBLOCK,
    );
    #[cfg(not(unix))]
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => return Err(Error::NotRegular(path.to_path_buf())),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(Error::io("inspect", path)(error)),
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(Error::io("open", path)(error)),
    };
    let metadata = file.metadata().map_err(Error::io("inspect", path))?;
    if !metadata.is_file() {
        return Err(Error::NotRegular(path.to_path_buf()));
    }
    Ok(Some(file))
}

/// Persists a directory entry after a file in it was created or renamed.
/// Windows cannot flush a directory; NTFS journals the entry itself.
pub(crate) fn sync_directory(path: &Path) -> io::Result<()> {
    if cfg!(windows) {
        return Ok(());
    }
    fs::File::open(path)?.sync_all()
}

#[cfg(unix)]
pub(crate) fn process_is_alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return true;
    };
    // SAFETY: signal 0 delivers nothing; it only reports whether the process exists.
    let found = unsafe { libc::kill(pid, 0) } == 0;
    found || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(windows)]
pub(crate) fn process_is_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INVALID_PARAMETER, GetLastError, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    // SAFETY: the handle is checked before use and closed exactly once.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            // Anything but "no such process", such as access denied, means it may be running.
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let mut code = 0;
        let read = GetExitCodeProcess(process, &mut code);
        CloseHandle(process);
        read == 0 || code == STILL_ACTIVE as u32
    }
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn process_is_alive(_pid: u32) -> bool {
    true
}

/// The start time of a process, which tells a reused pid from the original.
/// Only Linux exposes it this way; elsewhere it is unknown, as in the JavaScript core.
pub(crate) fn process_start(pid: u32) -> Option<String> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_proc_stat_start(&stat)
}

fn parse_proc_stat_start(stat: &str) -> Option<String> {
    let start = stat.rfind(')')?.checked_add(2)?;
    let after_name = stat.get(start..)?;
    after_name.split(' ').nth(19).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_proc_stat_handles_malformed_short_lines_without_panicking() {
        assert_eq!(parse_proc_stat_start("123 (cmd)"), None);
        assert_eq!(parse_proc_stat_start("123 (cmd) "), None);
        assert_eq!(parse_proc_stat_start("no parens"), None);
    }

    #[test]
    fn open_regular_append_handles_missing_regular_and_symlinks() {
        let dir = std::env::temp_dir().join(format!(
            "yp-session-platform-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let missing = dir.join("missing.jsonl");
        assert!(open_regular_append(&missing).unwrap().is_none());

        let regular = dir.join("regular.jsonl");
        fs::write(&regular, "line1\n").unwrap();
        assert!(open_regular_append(&regular).unwrap().is_some());

        #[cfg(unix)]
        {
            let link = dir.join("link.jsonl");
            std::os::unix::fs::symlink(&regular, &link).unwrap();
            assert!(open_regular_append(&link).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
