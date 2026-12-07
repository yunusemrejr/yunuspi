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
        let pid = std::process::id();
        let owner = directory.join(format!("owner-{pid}-{}", Uuid::new_v4()));
        let deadline = Instant::now() + WAIT;
        loop {
            let created = match platform::create_private_dir(&directory) {
                Ok(()) => true,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
                Err(error) => return Err(Error::io("lock", &directory)(error)),
            };
            let in_time = Instant::now() < deadline;
            if created {
                if claim(&directory, &owner, pid).map_err(Error::io("lock", &owner))? {
                    return Ok(Self { directory, owner });
                }
                if !in_time {
                    return Err(Error::Busy(directory));
                }
            } else {
                match inspect(&directory) {
                    Holder::Process {
                        pid,
                        start,
                        file: holder,
                    } if is_dead(pid, start.as_deref()) => {
                        release(&directory, &holder)?;
                        continue;
                    }
                    Holder::Orphan if !in_time && reclaim_orphan(&directory) => continue,
                    _ if !in_time => return Err(Error::Busy(directory)),
                    _ => {}
                }
            }
            thread::sleep(RETRY);
        }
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

/// Publishes the owner file in a directory this writer just created. The directory
/// alone grants nothing: a late reclaimer may remove it while it is empty and
/// another writer create it anew. Only the sole published owner holds the lock.
fn claim(directory: &Path, owner: &Path, pid: u32) -> io::Result<bool> {
    let sole = publish(owner, pid).and_then(|()| Ok(fs::read_dir(directory)?.count() == 1));
    if matches!(sole, Ok(true)) {
        return Ok(true);
    }
    // Publication may have failed before or after creating the file.
    let _ = fs::remove_file(owner);
    let _ = fs::remove_dir(directory);
    match sole {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(false),
    }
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
/// reclaimers cannot take down a newer lock. A vanished lock counts as released,
/// and a writer that is backing off removes a directory that still holds its file.
fn release(directory: &Path, owner: &Path) -> Result<(), Error> {
    match fs::remove_file(owner) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(Error::io("unlock", owner)(error)),
    }
    match fs::remove_dir(directory) {
        Err(error)
            if !matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::DirectoryNotEmpty
            ) =>
        {
            Err(Error::io("unlock", directory)(error))
        }
        _ => Ok(()),
    }
}

/// The content of a lock directory old enough to be a crash leftover. Listed
/// before the age check: if another reclaimer wins in between, the new owner is
/// not in the list.
fn stale_entries(directory: &Path) -> io::Result<Option<Vec<PathBuf>>> {
    let entries = fs::read_dir(directory)?
        .map(|entry| Ok(entry?.path()))
        .collect::<io::Result<Vec<_>>>()?;
    let modified = fs::metadata(directory)?.modified()?;
    let age = SystemTime::now()
        .duration_since(modified)
        .unwrap_or_default();
    Ok((age >= ORPHAN_GRACE).then_some(entries))
}

/// Removes exactly what was listed, so a directory holding anything newer stays.
fn remove_orphan(directory: &Path, entries: &[PathBuf]) -> io::Result<()> {
    entries.iter().try_for_each(fs::remove_file)?;
    fs::remove_dir(directory)
}

fn reclaim_orphan(directory: &Path) -> bool {
    matches!(stale_entries(directory), Ok(Some(entries)) if remove_orphan(directory, &entries).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("yp-lock-{}", Uuid::new_v4()));
        let lock = root.join("s.jsonl.write-lock");
        fs::create_dir_all(&lock).unwrap();
        (root, lock)
    }

    fn other_writer(lock: &Path) -> PathBuf {
        let owner = lock.join(format!("owner-1-{}", Uuid::new_v4()));
        fs::write(&owner, r#"{"pid":1}"#).unwrap();
        owner
    }

    #[test]
    fn a_late_reclaimer_cannot_remove_a_newer_lock() {
        let (root, lock) = scratch();
        // This reclaimer saw an empty leftover; another one won and a writer moved in.
        let seen = Vec::new();
        let newer = other_writer(&lock);
        assert!(remove_orphan(&lock, &seen).is_err());
        assert!(newer.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_the_sole_owner_holds_the_lock() {
        let (root, lock) = scratch();
        let mine = lock.join(format!("owner-2-{}", Uuid::new_v4()));
        let other = other_writer(&lock);
        assert!(!claim(&lock, &mine, 2).unwrap());
        assert!(other.exists() && !mine.exists());

        fs::remove_dir_all(&lock).unwrap();
        assert!(
            !claim(&lock, &mine, 2).unwrap(),
            "a removed directory is retried"
        );
        fs::create_dir(&lock).unwrap();
        assert!(claim(&lock, &mine, 2).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
