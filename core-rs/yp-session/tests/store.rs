//! The store through its public interface.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use yp_protocol::{Message, NewEntry};
use yp_session::{CreateOptions, Error, SessionStore, read};

/// A directory removed when the test ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("yp-session-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn file(&self, name: &str, content: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, content).unwrap();
        path
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.0)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn message(role: &str) -> NewEntry {
    let value = json!({"role": role, "content": "x"});
    NewEntry::Message(Message::new(value.as_object().unwrap().clone()))
}

fn create(scratch: &Scratch) -> SessionStore {
    SessionStore::create(&scratch.0, &scratch.0, CreateOptions::default()).unwrap()
}

fn lines(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

const HEADER: &str = r#"{"type":"session","version":3,"id":"s","timestamp":"t","cwd":"/p"}"#;

fn entry(id: &str, parent: &str) -> String {
    format!(r#"{{"type":"message","id":"{id}","parentId":{parent},"message":{{"role":"user"}}}}"#)
}

#[test]
fn the_file_appears_with_the_first_conversation_message() {
    let scratch = Scratch::new();
    let mut store = create(&scratch);
    store
        .append(NewEntry::ThinkingLevelChange {
            thinking_level: "low".into(),
        })
        .unwrap();
    assert!(!store.path().exists());
    assert!(!store.is_flushed());

    let first = store.append(message("user")).unwrap();
    assert_eq!(lines(store.path()).len(), 3);
    let second = store.append(message("assistant")).unwrap();
    let written = lines(store.path());
    assert_eq!(written.len(), 4);
    assert_eq!(written[0]["version"], 3);
    assert_eq!(written[3]["parentId"], first.as_str());
    assert_eq!(store.leaf_id(), Some(second.as_str()));
    // No lock is left behind.
    assert_eq!(scratch.names().len(), 1);
}

#[cfg(unix)]
#[test]
fn files_and_new_folders_are_private() {
    use std::os::unix::fs::PermissionsExt;

    let scratch = Scratch::new();
    let directory = scratch.0.join("a/b");
    let mut store = SessionStore::create(&scratch.0, &directory, CreateOptions::default()).unwrap();
    store.append_durable(message("user")).unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(store.path()), 0o600);
    assert_eq!(mode(&directory), 0o700);
}

#[test]
fn a_branch_keeps_the_other_path() {
    let scratch = Scratch::new();
    let mut store = create(&scratch);
    let root = store.append(message("user")).unwrap();
    let left = store.append(message("assistant")).unwrap();
    store.set_leaf(Some(&root)).unwrap();
    let right = store.append(message("assistant")).unwrap();

    let ids = |from: Option<&str>| -> Vec<String> {
        let path = store.branch(from).unwrap();
        path.iter().map(|e| e.id().unwrap().to_owned()).collect()
    };
    assert_eq!(ids(None), [root.clone(), right]);
    assert_eq!(ids(Some(&left)), [root.clone(), left]);
    let tree = store.tree();
    assert_eq!(tree.roots.len(), 1);
    assert_eq!(tree.nodes[tree.roots[0]].children.len(), 2);

    let reopened = SessionStore::open(store.path(), &scratch.0).unwrap();
    assert_eq!(reopened.leaf_id(), store.leaf_id());
    assert!(matches!(
        store.set_leaf(Some("missing")),
        Err(Error::EntryNotFound(_))
    ));
}

#[test]
fn a_locked_file_refuses_the_append_and_the_store_stays_as_it_was() {
    let scratch = Scratch::new();
    let mut store = create(&scratch);
    let first = store.append(message("user")).unwrap();
    let before = fs::read(store.path()).unwrap();

    let lock = format!("{}.write-lock", store.path().display());
    fs::create_dir(&lock).unwrap();
    let owner = format!(
        "{lock}/owner-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    );
    fs::write(&owner, format!(r#"{{"pid":{}}}"#, std::process::id())).unwrap();

    let label = NewEntry::Label {
        target_id: first.clone(),
        label: Some("never".into()),
    };
    assert!(matches!(store.append(label), Err(Error::Busy(_))));
    assert_eq!(store.leaf_id(), Some(first.as_str()));
    assert_eq!(store.label(&first), None);
    assert_eq!(store.entries().count(), 1);
    assert_eq!(fs::read(store.path()).unwrap(), before);
}

#[test]
fn a_lock_of_a_dead_process_is_taken_over() {
    let scratch = Scratch::new();
    let mut store = create(&scratch);
    store.append(message("user")).unwrap();
    let lock = format!("{}.write-lock", store.path().display());
    fs::create_dir(&lock).unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--list")
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    let owner = format!("{lock}/owner-{pid}-{}", uuid::Uuid::new_v4());
    fs::write(&owner, format!(r#"{{"pid":{pid}}}"#)).unwrap();

    store.append(message("assistant")).unwrap();
    assert!(!Path::new(&lock).exists());
}

#[test]
fn a_file_removed_or_emptied_while_open_comes_back_whole() {
    let scratch = Scratch::new();
    let mut store = create(&scratch);
    store.append(message("user")).unwrap();
    for (lose, expected) in [(true, 3), (false, 4)] {
        if lose {
            fs::remove_file(store.path()).unwrap();
        } else {
            fs::write(store.path(), "").unwrap();
        }
        store.append(message("assistant")).unwrap();
        let written = lines(store.path());
        assert_eq!(written.len(), expected);
        assert_eq!(written[0]["id"], store.session_id());
    }
}

#[test]
fn a_partial_last_line_is_set_aside() {
    let scratch = Scratch::new();
    let content = format!("{HEADER}\n{}\n{{\"type\":\"mess", entry("a", "null"));
    let path = scratch.file("s.jsonl", &content);

    assert_eq!(read(&path).unwrap().invalid_lines, [3]);
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        content,
        "read changes nothing"
    );

    let store = SessionStore::open(&path, &scratch.0).unwrap();
    assert_eq!(store.leaf_id(), Some("a"));
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        format!("{HEADER}\n{}\n", entry("a", "null"))
    );
    let names = scratch.names();
    assert_eq!(names.len(), 2);
    let saved = scratch.0.join(&names[1]);
    assert!(names[1].starts_with("s.jsonl.incomplete-"));
    assert_eq!(fs::read_to_string(saved).unwrap(), "{\"type\":\"mess");
}

#[test]
fn a_complete_last_line_gets_its_newline() {
    let scratch = Scratch::new();
    let path = scratch.file("s.jsonl", &format!("{HEADER}\n{}", entry("a", "null")));
    SessionStore::open(&path, &scratch.0).unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        format!("{HEADER}\n{}\n", entry("a", "null"))
    );
    assert_eq!(scratch.names().len(), 1);
}

#[test]
fn files_that_cannot_be_opened_are_left_untouched() {
    let scratch = Scratch::new();
    let newer = r#"{"type":"session","version":4,"id":"s"}"#;
    let bad = r#"{"type":"session","version":"3","id":"s"}"#;
    for (name, content) in [("newer", newer), ("bad", bad), ("other", "notes")] {
        let path = scratch.file(name, content);
        let error = SessionStore::open(&path, &scratch.0).unwrap_err();
        match name {
            "newer" => assert!(matches!(error, Error::NewerVersion(4))),
            "bad" => assert!(matches!(error, Error::InvalidVersion)),
            _ => assert!(matches!(error, Error::NotASession(_))),
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), content);
    }
    assert_eq!(scratch.names().len(), 3);
}

#[cfg(unix)]
#[test]
fn a_symbolic_link_is_not_followed() {
    let scratch = Scratch::new();
    let target = scratch.file("target", &format!("{HEADER}\n"));
    let link = scratch.0.join("link.jsonl");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    assert!(SessionStore::open(&link, &scratch.0).is_err());
}

#[test]
fn an_empty_file_becomes_a_session_and_old_formats_are_migrated() {
    let scratch = Scratch::new();
    let empty = scratch.file("empty.jsonl", "");
    let store = SessionStore::open(&empty, &scratch.0).unwrap();
    assert!(store.is_flushed());
    assert_eq!(lines(&empty)[0]["id"], store.session_id());

    let old = scratch.file(
        "old.jsonl",
        "{\"type\":\"session\",\"id\":\"s\"}\n{\"type\":\"message\",\"message\":{\"role\":\"user\"}}\n",
    );
    let store = SessionStore::open(&old, &scratch.0).unwrap();
    let written = lines(&old);
    assert_eq!(written[0]["version"], 3);
    assert_eq!(written[1]["id"], store.leaf_id().unwrap());
    assert_eq!(scratch.names(), ["empty.jsonl", "old.jsonl"]);
}

#[test]
fn accounting_receipts_do_not_move_the_leaf_and_cycles_are_errors() {
    let scratch = Scratch::new();
    let receipt = r#"{"type":"custom","customType":"auxiliary-model-usage-v1","accountingOnly":true,"id":"r","parentId":"a","data":{}}"#;
    let path = scratch.file(
        "s.jsonl",
        &format!("{HEADER}\n{}\n{receipt}\n", entry("a", "null")),
    );
    let store = SessionStore::open(&path, &scratch.0).unwrap();
    assert_eq!(store.leaf_id(), Some("a"));
    assert_eq!(store.entries().count(), 2);
    assert_eq!(store.tree().nodes.len(), 1);

    let looped = scratch.file(
        "loop.jsonl",
        &format!(
            "{HEADER}\n{}\n{}\n",
            entry("a", r#""b""#),
            entry("b", r#""a""#)
        ),
    );
    let store = SessionStore::open(&looped, &scratch.0).unwrap();
    assert!(matches!(store.branch(None), Err(Error::Cycle)));
}

#[test]
fn session_ids_are_checked() {
    let scratch = Scratch::new();
    for id in ["", "-a", "a-", "a/b", "../a"] {
        let options = CreateOptions {
            id: Some(id.into()),
            ..CreateOptions::default()
        };
        let result = SessionStore::create(&scratch.0, &scratch.0, options);
        assert!(matches!(result, Err(Error::InvalidId)), "{id}");
    }
}
