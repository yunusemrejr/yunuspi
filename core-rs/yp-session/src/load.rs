//! Reading a session file, and repairing the tail an interrupted write left.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;

use uuid::Uuid;
use yp_protocol::{CURRENT_SESSION_VERSION, SessionEntry, VersionField, parse_line};

use crate::{Error, platform};

/// What a session file holds.
#[derive(Debug, Default)]
pub struct Loaded {
    /// Records in file order, header first. Empty when the file is not a session.
    pub entries: Vec<SessionEntry>,
    /// 1-based numbers of the non-blank lines that were skipped.
    pub invalid_lines: Vec<usize>,
}

/// Reads a file without changing it.
pub fn read(path: &Path) -> Result<Loaded, Error> {
    load(path, false)
}

fn accept(loaded: &mut Loaded, line: &[u8], number: usize) -> bool {
    let text = String::from_utf8_lossy(line);
    if text.trim().is_empty() {
        return false;
    }
    let entry = parse_line(&text)
        .ok()
        .and_then(|parsed| SessionEntry::try_from(parsed.value).ok());
    match entry {
        Some(entry) => {
            loaded.entries.push(entry);
            true
        }
        None => {
            loaded.invalid_lines.push(number);
            false
        }
    }
}

/// Only the first valid record matters for discovery. Keep the same 4 MiB
/// ceiling as the JavaScript ID lookup, even without a terminating newline.
pub(crate) fn identity(path: &Path, cwd: Option<&Path>) -> Option<String> {
    const LIMIT: u64 = 4 * 1024 * 1024;
    let mut input = BufReader::new(platform::open_regular(path, false).ok()?).take(LIMIT + 1);
    let mut loaded = Loaded::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        if input.read_until(b'\n', &mut line).ok()? == 0 || input.limit() == 0 {
            return None;
        }
        if accept(&mut loaded, &line, 1) {
            let header = loaded.entries.first()?.as_header()?;
            if let Some(expected) = cwd {
                let stored = Path::new(header.cwd()?);
                // A child can report the physical cwd for an alias such as macOS /var.
                if !stored.is_absolute()
                    || stored != expected
                        && stored.canonicalize().ok()? != expected.canonicalize().ok()?
                {
                    return None;
                }
            }
            return header.id().filter(|id| !id.is_empty()).map(str::to_owned);
        }
        loaded.invalid_lines.clear();
    }
}

/// With `repair`, the caller must hold the write lock.
pub(crate) fn load(path: &Path, repair: bool) -> Result<Loaded, Error> {
    let file = platform::open_regular(path, false)?;
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut loaded = Loaded::default();
    let mut line = Vec::new();
    let (mut size, mut boundary) = (0u64, 0u64);
    // Whether an unterminated last line may stay: a complete record, or only blanks.
    let mut keep_tail = false;
    for number in 1.. {
        line.clear();
        let count = reader
            .read_until(b'\n', &mut line)
            .map_err(Error::io("read", path))?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if line.last() == Some(&b'\n') {
            line.pop();
            boundary = size;
            accept(&mut loaded, &line, number);
        } else {
            keep_tail = accept(&mut loaded, &line, number)
                || String::from_utf8_lossy(&line).trim().is_empty();
        }
    }

    let Some(header) = loaded.entries.first().and_then(SessionEntry::as_header) else {
        loaded.entries.clear();
        return Ok(loaded);
    };
    if header.id().is_none() {
        loaded.entries.clear();
        return Ok(loaded);
    }
    match header.version() {
        VersionField::Invalid => return Err(Error::InvalidVersion),
        VersionField::Valid(version) if version > CURRENT_SESSION_VERSION => {
            return Err(Error::NewerVersion(version));
        }
        _ => {}
    }

    if repair && size > boundary {
        repair_tail(path, size, boundary, keep_tail)?;
    }
    Ok(loaded)
}

/// Finishes a complete last record with its newline, or moves a partial one to a
/// `.incomplete-` file beside the session.
fn repair_tail(path: &Path, size: u64, boundary: u64, keep: bool) -> Result<(), Error> {
    let mut file = platform::open_regular(path, true)?;
    if file.metadata().map_err(Error::io("inspect", path))?.len() != size {
        return Err(Error::Changed);
    }
    if keep {
        file.seek(SeekFrom::Start(size))
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|()| file.sync_all())
            .map_err(Error::io("finish", path))
    } else {
        quarantine(path, &mut file, boundary).map_err(Error::io("repair", path))
    }
}

fn quarantine(path: &Path, file: &mut File, boundary: u64) -> io::Result<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".incomplete-{}", Uuid::new_v4()));
    let mut saved = platform::private_file()
        .write(true)
        .create_new(true)
        .open(Path::new(&name))?;
    file.seek(SeekFrom::Start(boundary))?;
    io::copy(file, &mut saved)?;
    saved.sync_all()?;
    if let Some(directory) = path.parent() {
        platform::sync_directory(directory)?;
    }
    // The original is cut only once the exact tail bytes are durable.
    file.set_len(boundary)?;
    file.sync_all()
}
