//! The cross-process write lock of `core/coding-agent/src/utils/session-write-lock.js`:
//! a `<file>.write-lock` directory holding one `owner-<pid>-<uuid>` file.

use std::ffi::OsStr;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{Error, platform};

const WAIT: Duration = Duration::from_millis(250);
const RETRY: Duration = Duration::from_millis(10);
/// A writer publishes its owner file right after creating the directory, so an
/// ownerless lock this old is left over from a crash.
const ORPHAN_GRACE: Duration = Duration::from_secs(2);

/// Held for one short transaction and released on drop.
#[derive(Debug)]
pub(crate) struct WriteLock {
    directory: PathBuf,
    owner: PathBuf,
}

enum Holder {
    Orphan,
    Process {
        pid: u32,
        start: Option<String>,
        file: PathBuf,
    },
}

impl WriteLock {
    pub(crate) fn acquire(file: &Path) -> Result<Self, Error> {
        let directory = lock_directory(file)?;
        let deadline = Instant::now() + WAIT;
        loop {
            match platform::create_private_dir(&directory) {
                Ok(()) => break,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(Error::io("lock", &directory)(error)),
            }
            let in_time = Instant::now() < deadline;
            match inspect(&directory) {
                Holder::Process {
                    pid,
                    start,
                    file: owner,
                } if is_dead(pid, start.as_deref()) => {
                    release(&directory, &owner)?;
                    continue;
                }
                Holder::Orphan if !in_time && reclaim_orphan(&directory) => continue,
                _ if !in_time => return Err(Error::Busy(directory)),
                _ => {}
            }
            thread::sleep(RETRY);
        }
        let pid = std::process::id();
        let owner = directory.join(format!("owner-{pid}-{}", Uuid::new_v4()));
        if let Err(error) = publish(&owner, pid) {
            // Publication may have failed before or after creating the file.
            let _ = fs::remove_file(&owner);
            let _ = fs::remove_dir(&directory);
            return Err(Error::io("lock", &owner)(error));
        }
        Ok(Self { directory, owner })
    }
}

impl Drop for WriteLock {
    fn drop(&mut self) {
        // The write is already committed, so a failed release is only reported.
        if let Err(error) = release(&self.directory, &self.owner) {
            eprintln!("Session write lock cleanup failed: {error}");
        }
    }
}

fn lock_directory(file: &Path) -> Result<PathBuf, Error> {
    let canonical = match fs::canonicalize(file) {
        Ok(canonical) => canonical,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = file
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            let name = file.file_name().unwrap_or(OsStr::new(""));
            fs::canonicalize(parent)
                .map_err(Error::io("resolve", parent))?
                .join(name)
        }
        Err(error) => return Err(Error::io("resolve", file)(error)),
    };
    let mut directory = canonical.into_os_string();
    directory.push(".write-lock");
    Ok(directory.into())
}

fn publish(owner: &Path, pid: u32) -> io::Result<()> {
    let mut record = Map::new();
    record.insert("pid".into(), pid.into());
    if let Some(start) = platform::process_start(pid) {
        record.insert("start".into(), start.into());
    }
    let mut file = platform::private_file()
        .write(true)
        .create_new(true)
        .open(owner)?;
    file.write_all(Value::Object(record).to_string().as_bytes())
}

fn is_owner_name(name: &str) -> bool {
    let Some((pid, id)) = name
        .strip_prefix("owner-")
        .and_then(|rest| rest.split_once('-'))
    else {
        return false;
    };
    !pid.is_empty()
        && pid.bytes().all(|byte| byte.is_ascii_digit())
        && id.len() == 36
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

fn read_holder(directory: &Path) -> Option<Holder> {
    let mut entries = fs::read_dir(directory).ok()?;
    let entry = entries.next()?.ok()?;
    if entries.next().is_some()
        || !entry.file_type().ok()?.is_file()
        || !is_owner_name(entry.file_name().to_str()?)
        || entry.metadata().ok()?.len() > 512
    {
        return None;
    }
    let owner: Value = serde_json::from_slice(&fs::read(entry.path()).ok()?).ok()?;
    let pid = u32::try_from(owner.get("pid")?.as_u64()?)
        .ok()
        .filter(|pid| *pid > 0)?;
    Some(Holder::Process {
        pid,
        start: owner
            .get("start")
            .and_then(Value::as_str)
            .map(str::to_owned),
        file: entry.path(),
    })
}

fn inspect(directory: &Path) -> Holder {
    read_holder(directory).unwrap_or(Holder::Orphan)
}

fn is_dead(pid: u32, start: Option<&str>) -> bool {
    if !platform::process_is_alive(pid) {
        return true;
    }
    matches!(
        (start, platform::process_start(pid)),
        (Some(recorded), Some(current)) if recorded != current
    )
}

/// Only whoever removes the unique owner file removes the directory, so two
/// reclaimers cannot take down a newer lock. A vanished lock counts as released.
fn release(directory: &Path, owner: &Path) -> Result<(), Error> {
    let ignore_missing = |result: io::Result<()>, path: &Path| match result {
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            Err(Error::io("unlock", path)(error))
        }
        _ => Ok(()),
    };
    match fs::remove_file(owner) {
        Ok(()) => ignore_missing(fs::remove_dir(directory), directory),
        result => ignore_missing(result, owner),
    }
}

fn reclaim_orphan(directory: &Path) -> bool {
    let reclaim = || -> io::Result<bool> {
        let modified = fs::metadata(directory)?.modified()?;
        let age = SystemTime::now()
            .duration_since(modified)
            .unwrap_or_default();
        if age < ORPHAN_GRACE {
            return Ok(false);
        }
        for entry in fs::read_dir(directory)? {
            fs::remove_file(entry?.path())?;
        }
        fs::remove_dir(directory)?;
        Ok(true)
    };
    reclaim().unwrap_or(false)
}
