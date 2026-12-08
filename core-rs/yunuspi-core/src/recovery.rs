//! Queued messages kept for the desktop app, in the files `desktop-queue-recovery.js` writes
//! and `desktop/recovered-input.mjs` reads: `<session folder>/.queue-recovery/<batch>/`
//! holds a `manifest.json` and one `<message id>.json` per message, and
//! `.queue-recovery/.delivered/<message id>` marks a message that went out again.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use uuid::Uuid;

const MAX_RECORDS: usize = 128;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_MANIFEST: u64 = 192 * 1024;
const MAX_TEXT: usize = 100_000;
const MAX_IMAGES: usize = 6;
const MAX_IMAGE_CHARS: usize = 14_000_000;
const PREVIEW_UNITS: usize = 160;
const MIME_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// A message the app sent while a run was going, as it is saved.
#[derive(Clone)]
pub struct Saved {
    pub id: String,
    pub follow_up: bool,
    pub text: String,
    pub images: Vec<Value>,
}

/// The ids the app uses: lower-case UUIDs.
pub fn is_id(id: &str) -> bool {
    let groups: Vec<&str> = id.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, size)| {
            group.len() == size
                && group
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
}

pub fn check_id(id: &str) -> Result<(), String> {
    if is_id(id) {
        Ok(())
    } else {
        Err("Invalid desktop input recovery ID.".to_owned())
    }
}

/// The text and image attachments of a message the app may need to save, checked as the app
/// checks them before it sends: bounded in number and size, only the fields that are kept.
pub fn payload(text: &str, images: Option<&Value>) -> Result<(String, Vec<Value>), String> {
    let images = match images {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(images)) => images,
        Some(_) => return Err("Desktop input exceeds recovery limits.".to_owned()),
    };
    if text.encode_utf16().count() > MAX_TEXT || images.len() > MAX_IMAGES {
        return Err("Desktop input exceeds recovery limits.".to_owned());
    }
    let mut chars = 0;
    let mut kept = Vec::new();
    for image in images {
        let valid = image["type"] == "image"
            && MIME_TYPES.iter().any(|kind| image["mimeType"] == *kind)
            && image["data"].as_str().is_some_and(|data| {
                data.len() <= MAX_IMAGE_CHARS - chars && is_base64(data.as_bytes())
            });
        if !valid {
            return Err("Invalid desktop image attachment.".to_owned());
        }
        let data = image["data"].as_str().unwrap_or_default();
        chars += data.len();
        kept.push(json!({
            "type": "image", "mimeType": image["mimeType"], "data": data,
        }));
    }
    Ok((text.to_owned(), kept))
}

/// `[A-Za-z0-9+/]*={0,2}`
fn is_base64(data: &[u8]) -> bool {
    let body = data.len()
        - data
            .iter()
            .rev()
            .take(2)
            .take_while(|byte| **byte == b'=')
            .count();
    data[..body]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
}

#[cfg(unix)]
fn reachable_by_others(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: getuid has no arguments and cannot fail.
    meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::getuid() }
}

/// On Windows the folder's access list is the boundary.
#[cfg(not(unix))]
fn reachable_by_others(_: &fs::Metadata) -> bool {
    false
}

fn sync_directory(path: &Path) -> io::Result<()> {
    if cfg!(windows) {
        return Ok(());
    }
    File::open(path)?.sync_all()
}

fn failed(action: &str, path: &Path, error: &io::Error) -> String {
    format!("Could not {action} {}: {error}", path.display())
}

fn metadata_if_present(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(failed("inspect", path, &error)),
    }
}

/// A folder only its owner can reach, or `None` when it is not there and `create` is not set.
fn private_directory(path: &Path, create: bool) -> Result<Option<PathBuf>, String> {
    let mut meta = metadata_if_present(path)?;
    if meta.is_none() && create {
        // Only a Unix directory has a mode to set, so `mut` is unused elsewhere.
        #[allow(unused_mut)]
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
            .create(path)
            .map_err(|error| failed("create", path, &error))?;
        meta = metadata_if_present(path)?;
    }
    match meta {
        Some(meta) if !meta.is_dir() || reachable_by_others(&meta) => {
            Err("Unsafe desktop input recovery directory.".to_owned())
        }
        Some(_) => Ok(Some(path.to_path_buf())),
        None => Ok(None),
    }
}

fn private_file_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = private_file_options()
        .open(path)
        .map_err(|error| failed("create", path, &error))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| failed("write", path, &error))
}

/// The first 160 UTF-16 units, as the JavaScript core cuts them; half of a pair is replaced.
fn preview(text: &str) -> String {
    let units: Vec<u16> = text.encode_utf16().take(PREVIEW_UNITS).collect();
    String::from_utf16_lossy(&units)
}

/// The recovery files of one session.
pub struct Recovery {
    session_dir: PathBuf,
    session_id: String,
}

impl Recovery {
    /// Fails when the session has no folder of its own to keep files in.
    pub fn new(session_dir: &Path, session_id: &str, persisted: bool) -> Result<Self, String> {
        let usable = persisted
            && session_dir.is_absolute()
            && fs::metadata(session_dir).is_ok_and(|meta| meta.is_dir());
        if !usable {
            return Err("Desktop input recovery requires a persisted desktop session.".to_owned());
        }
        Ok(Self {
            session_dir: session_dir.to_path_buf(),
            session_id: session_id.to_owned(),
        })
    }

    fn root(&self, create: bool) -> Result<Option<PathBuf>, String> {
        let root = private_directory(&self.session_dir.join(".queue-recovery"), create)?;
        if root.is_some() && create {
            sync_directory(&self.session_dir)
                .map_err(|error| failed("save", &self.session_dir, &error))?;
        }
        Ok(root)
    }

    /// How many messages the batch `id` holds, when it was written.
    pub fn existing(&self, id: &str) -> Result<Option<usize>, String> {
        check_id(id)?;
        let Some(root) = self.root(false)? else {
            return Ok(None);
        };
        let Some(batch) = private_directory(&root.join(id), false)? else {
            return Ok(None);
        };
        let path = batch.join("manifest.json");
        let mut options = OpenOptions::new();
        options.read(true);
        // O_NONBLOCK keeps a named pipe from hanging the open.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(
            &mut options,
            libc::O_NOFOLLOW | libc::O_NONBLOCK,
        );
        let mut file = options
            .open(&path)
            .map_err(|error| failed("open", &path, &error))?;
        let meta = file
            .metadata()
            .map_err(|error| failed("inspect", &path, &error))?;
        let single_link = {
            #[cfg(unix)]
            {
                std::os::unix::fs::MetadataExt::nlink(&meta) == 1
            }
            #[cfg(not(unix))]
            true
        };
        if !meta.is_file()
            || reachable_by_others(&meta)
            || !single_link
            || meta.len() < 1
            || meta.len() > MAX_MANIFEST
        {
            return Err("Invalid desktop input recovery manifest.".to_owned());
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|error| failed("read", &path, &error))?;
        let manifest: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "Invalid desktop input recovery manifest.".to_owned())?;
        let entries = manifest["entries"].as_array();
        let valid = manifest["version"] == 1
            && manifest["sessionId"] == self.session_id
            && manifest["id"] == id
            && entries.is_some_and(|entries| entries.len() <= MAX_RECORDS);
        match entries {
            Some(entries) if valid => Ok(Some(entries.len())),
            _ => Err("Invalid desktop input recovery manifest.".to_owned()),
        }
    }

    /// Saves `entries` as the batch `id`, all or nothing. Returns how many were saved; a batch
    /// of none writes nothing.
    pub fn write(&self, id: &str, entries: &[Saved]) -> Result<usize, String> {
        if self.existing(id)?.is_some() {
            return Err("Desktop input recovery already exists for this ID.".to_owned());
        }
        if entries.is_empty() {
            return Ok(0);
        }
        if entries.len() > MAX_RECORDS {
            return Err("Too many pending messages to recover in one close. The pending messages remain in the session.".to_owned());
        }
        let Some(root) = self.root(true)? else {
            return Err("Unsafe desktop input recovery directory.".to_owned());
        };
        let staging = root.join(format!(".pending-{}", Uuid::new_v4().simple()));
        let target = root.join(id);
        let mut published = false;
        let outcome = self.publish(&root, &staging, &target, id, entries, &mut published);
        let Err(error) = outcome else {
            return Ok(entries.len());
        };
        let undone =
            fs::remove_dir_all(if published { &target } else { &staging }).and_then(|()| {
                if published {
                    sync_directory(&root)
                } else {
                    Ok(())
                }
            });
        match undone {
            Ok(()) => Err(error),
            Err(cleanup) => Err(format!(
                "Desktop input recovery could not confirm or roll back its write: {error}; {cleanup}"
            )),
        }
    }

    fn publish(
        &self,
        root: &Path,
        staging: &Path,
        target: &Path,
        id: &str,
        entries: &[Saved],
        published: &mut bool,
    ) -> Result<(), String> {
        private_directory(staging, true)?;
        let mut manifest = Vec::with_capacity(entries.len());
        let mut bytes = 0;
        for entry in entries {
            check_id(&entry.id)?;
            let kind = if entry.follow_up { "followUp" } else { "steer" };
            let json = json!({
                "id": entry.id, "kind": kind, "text": entry.text, "images": entry.images,
            })
            .to_string();
            bytes += json.len();
            if bytes > MAX_BYTES {
                return Err("Pending messages exceed the desktop recovery size limit. The pending messages remain in the session.".to_owned());
            }
            write_private(&staging.join(format!("{}.json", entry.id)), json.as_bytes())?;
            manifest.push(json!({
                "id": entry.id,
                "kind": kind,
                "preview": preview(&entry.text),
                "imageCount": entry.images.len(),
            }));
        }
        let manifest = json!({
            "version": 1, "sessionId": self.session_id, "id": id, "entries": manifest,
        });
        write_private(
            &staging.join("manifest.json"),
            manifest.to_string().as_bytes(),
        )?;
        sync_directory(staging).map_err(|error| failed("save", staging, &error))?;
        fs::rename(staging, target).map_err(|error| failed("publish", target, &error))?;
        *published = true;
        sync_directory(root).map_err(|error| failed("save", root, &error))
    }

    /// Whether the saved message `id` went out again.
    pub fn delivered(&self, id: &str) -> Result<bool, String> {
        check_id(id)?;
        let Some(root) = self.root(false)? else {
            return Ok(false);
        };
        let Some(directory) = private_directory(&root.join(".delivered"), false)? else {
            return Ok(false);
        };
        match metadata_if_present(&directory.join(id))? {
            Some(marker) if !marker.is_file() || reachable_by_others(&marker) => {
                Err("Invalid desktop input delivery receipt.".to_owned())
            }
            marker => Ok(marker.is_some()),
        }
    }

    /// A message that went out, or was taken back, no longer needs saving: a message the app
    /// sent again from an earlier batch is marked, one saved only for this queue has its batch
    /// removed.
    pub fn settle(&self, id: &str, from_earlier_batch: bool) -> Result<(), String> {
        if from_earlier_batch {
            self.mark_delivered(id)
        } else {
            self.remove_batch(id)
        }
    }

    /// Removes the batch `id`. It is renamed away first, so a crash never leaves a batch whose
    /// manifest outlives its messages.
    fn remove_batch(&self, id: &str) -> Result<(), String> {
        check_id(id)?;
        let Some(root) = self.root(true)? else {
            return Err("Unsafe desktop input recovery directory.".to_owned());
        };
        let Some(batch) = private_directory(&root.join(id), false)? else {
            return Ok(());
        };
        let retired = root.join(format!(".delivered-{id}"));
        fs::rename(&batch, &retired).map_err(|error| failed("retire", &batch, &error))?;
        sync_directory(&root).map_err(|error| failed("save", &root, &error))?;
        fs::remove_dir_all(&retired).map_err(|error| failed("remove", &retired, &error))
    }

    pub fn mark_delivered(&self, id: &str) -> Result<(), String> {
        check_id(id)?;
        let Some(root) = self.root(true)? else {
            return Err("Unsafe desktop input recovery directory.".to_owned());
        };
        let Some(directory) = private_directory(&root.join(".delivered"), true)? else {
            return Err("Unsafe desktop input recovery directory.".to_owned());
        };
        let marker = directory.join(id);
        match private_file_options().open(&marker) {
            Ok(file) => file
                .sync_all()
                .map_err(|error| failed("write", &marker, &error))?,
            Err(error)
                if error.kind() == io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(&marker).is_ok_and(|meta| meta.is_file()) => {}
            Err(error) => return Err(failed("create", &marker, &error)),
        }
        sync_directory(&directory)
            .and_then(|()| sync_directory(&root))
            .map_err(|error| failed("save", &directory, &error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const OTHER: &str = "11111111-2222-4333-8444-555555555555";

    fn folder() -> PathBuf {
        let path = std::env::temp_dir().join(format!("yp-recovery-{}", Uuid::new_v4()));
        DirBuilder::new().create(&path).unwrap();
        path
    }

    fn saved(id: &str, follow_up: bool, text: &str) -> Saved {
        Saved {
            id: id.to_owned(),
            follow_up,
            text: text.to_owned(),
            images: Vec::new(),
        }
    }

    #[test]
    fn saves_a_batch_that_can_be_found_again() {
        let dir = folder();
        let recovery = Recovery::new(&dir, "session", true).unwrap();
        assert_eq!(recovery.existing(OTHER).unwrap(), None);
        let entries = [saved(ID, true, "later")];
        assert_eq!(recovery.write(OTHER, &entries).unwrap(), 1);
        assert_eq!(recovery.existing(OTHER).unwrap(), Some(1));
        let manifest = fs::read_to_string(
            dir.join(".queue-recovery")
                .join(OTHER)
                .join("manifest.json"),
        )
        .unwrap();
        assert_eq!(
            manifest,
            format!(
                r#"{{"version":1,"sessionId":"session","id":"{OTHER}","entries":[{{"id":"{ID}","kind":"followUp","preview":"later","imageCount":0}}]}}"#
            )
        );
        let message = fs::read_to_string(
            dir.join(".queue-recovery")
                .join(OTHER)
                .join(format!("{ID}.json")),
        )
        .unwrap();
        assert_eq!(
            message,
            format!(r#"{{"id":"{ID}","kind":"followUp","text":"later","images":[]}}"#)
        );
        let again = recovery.write(OTHER, &entries).unwrap_err();
        assert!(again.contains("already exists"), "{again}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_write_leaves_nothing_behind() {
        let dir = folder();
        let recovery = Recovery::new(&dir, "session", true).unwrap();
        let bad = [
            saved(ID, false, "kept"),
            saved("not-an-id", false, "refused"),
        ];
        assert!(
            recovery
                .write(OTHER, &bad)
                .unwrap_err()
                .contains("Invalid desktop input recovery ID")
        );
        assert_eq!(recovery.existing(OTHER).unwrap(), None);
        let left: Vec<_> = fs::read_dir(dir.join(".queue-recovery")).unwrap().collect();
        assert!(left.is_empty(), "{left:?}");
        assert_eq!(recovery.write(OTHER, &[]).unwrap(), 0);
        assert_eq!(recovery.existing(OTHER).unwrap(), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn marks_delivery_once_and_reads_it_back() {
        let dir = folder();
        let recovery = Recovery::new(&dir, "session", true).unwrap();
        assert!(!recovery.delivered(ID).unwrap());
        recovery.mark_delivered(ID).unwrap();
        recovery.mark_delivered(ID).unwrap();
        assert!(recovery.delivered(ID).unwrap());
        assert!(recovery.delivered("nope").is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn settling_removes_a_batch_of_its_own_and_marks_one_from_an_earlier_batch() {
        let dir = folder();
        let recovery = Recovery::new(&dir, "session", true).unwrap();
        recovery.write(ID, &[saved(ID, false, "now")]).unwrap();
        recovery.settle(ID, false).unwrap();
        assert_eq!(recovery.existing(ID).unwrap(), None);
        assert!(!recovery.delivered(ID).unwrap());
        let left: Vec<_> = fs::read_dir(dir.join(".queue-recovery")).unwrap().collect();
        assert!(left.is_empty(), "{left:?}");
        // A batch that is gone already is settled.
        recovery.settle(ID, false).unwrap();
        recovery.write(OTHER, &[saved(ID, false, "kept")]).unwrap();
        recovery.settle(ID, true).unwrap();
        assert!(recovery.delivered(ID).unwrap());
        assert_eq!(recovery.existing(OTHER).unwrap(), Some(1));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_session_without_a_folder_cannot_save() {
        let dir = folder();
        assert!(Recovery::new(&dir, "session", false).is_err());
        assert!(Recovery::new(&dir.join("missing"), "session", true).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_preview_stops_at_160_units_and_never_splits_a_pair() {
        assert_eq!(preview(&"a".repeat(200)).len(), 160);
        let text = format!("{}😀", "a".repeat(159));
        assert_eq!(preview(&text), format!("{}\u{fffd}", "a".repeat(159)));
    }

    #[test]
    fn the_payload_keeps_only_valid_images() {
        let png =
            json!({ "type": "image", "mimeType": "image/png", "data": "iVBORw0K==", "extra": 1 });
        let (text, images) = payload("hi", Some(&json!([png]))).unwrap();
        assert_eq!(text, "hi");
        assert_eq!(
            images,
            vec![json!({ "type": "image", "mimeType": "image/png", "data": "iVBORw0K==" })]
        );
        for bad in [
            json!({ "type": "image", "mimeType": "image/svg+xml", "data": "AA" }),
            json!({ "type": "image", "mimeType": "image/png", "data": "A A" }),
            json!({ "type": "text" }),
        ] {
            assert!(payload("hi", Some(&json!([bad]))).is_err());
        }
        assert!(payload(&"x".repeat(100_001), None).is_err());
        assert!(payload("hi", Some(&json!(vec![png.clone(); 7]))).is_err());
        assert_eq!(payload("", None).unwrap(), (String::new(), Vec::new()));
    }
}
