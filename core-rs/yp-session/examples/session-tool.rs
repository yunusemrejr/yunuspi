//! Drives the store from the interoperability test (`core-rs/tests/interop.test.mjs`).
//!
//! `write <directory> <cwd>` creates a sample session, `dump <file>` opens one,
//! `append <file> <text>` adds a user message. Each prints what the store holds.

use std::path::Path;

use serde_json::{Map, Value, json};
use yp_protocol::{Message, NewEntry, Usage};
use yp_session::{CreateOptions, Error, SessionStore};

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(fields) => fields,
        _ => Map::new(),
    }
}

fn message(value: Value) -> NewEntry {
    NewEntry::Message(Message::new(object(value)))
}

fn user(text: &str) -> NewEntry {
    message(json!({"role": "user", "content": text, "timestamp": 1_000}))
}

/// Every entry type, two branches, and the values most likely to differ between languages.
fn sample(directory: &Path, cwd: &Path) -> Result<SessionStore, Error> {
    let mut store = SessionStore::create(cwd, directory, CreateOptions::default())?;
    store.append(NewEntry::ModelChange {
        provider: "example".into(),
        model_id: "model-1".into(),
    })?;
    store.append(NewEntry::ThinkingLevelChange {
        thinking_level: "high".into(),
    })?;
    let question = store.append(user("İlk soru \u{2028} \u{1f600} \"quoted\" \\ /"))?;
    let answer = store.append(message(json!({
        "role": "assistant",
        "content": [
            {"type": "thinking", "thinking": "…"},
            {"type": "toolCall", "id": "call-1", "name": "read", "arguments": {"path": "a.txt"}},
        ],
        "provider": "example",
        "model": "model-1",
        "usage": {"input": 3, "output": 1, "cost": {"total": 0.1 + 0.2, "input": 1e-7, "output": 2.0}},
        "stopReason": "toolUse",
        "timestamp": 1_700_000_000_000_u64,
    })))?;
    store.append(message(json!({
        "role": "toolResult", "toolCallId": "call-1", "toolName": "read", "isError": false,
        "content": [{"type": "text", "text": "done"}], "timestamp": 1_001,
    })))?;
    store.append(NewEntry::Compaction {
        summary: "summary".into(),
        first_kept_entry_id: answer.clone(),
        tokens_before: 12_345,
        details: Some(json!({"zeta": [1, null], "alpha": {}})),
        usage: Some(Usage::new(object(json!({"input": 1, "output": 2})))),
        from_hook: None,
    })?;
    store.append(NewEntry::Label {
        target_id: question.clone(),
        label: Some("start".into()),
    })?;
    store.append(NewEntry::Custom {
        custom_type: "example-state".into(),
        data: Some(json!({"10": 1, "2": 2, "b": null})),
    })?;
    store.branch_with_summary(
        Some(&question),
        "left a path".into(),
        None,
        None,
        Some(false),
    )?;
    store.append(NewEntry::CustomMessage {
        custom_type: "example-note".into(),
        content: json!([{"type": "text", "text": "note"}]),
        display: false,
        details: None,
        exclude_from_context: true,
    })?;
    store.append_durable(user("second branch"))?;
    store.append(NewEntry::SessionInfo {
        name: "  A\r\nname ".into(),
    })?;
    Ok(store)
}

fn summary(store: &SessionStore) -> Result<Value, Error> {
    let entries: Vec<_> = store.entries().collect();
    let ids = |path: Vec<&yp_protocol::SessionEntry>| -> Vec<Value> {
        path.iter().map(|entry| json!(entry.id())).collect()
    };
    let labels: Map<String, Value> = entries
        .iter()
        .filter_map(|entry| entry.id())
        .filter_map(|id| Some((id.to_owned(), json!(store.label(id)?))))
        .collect();
    let tree = store.tree();
    let children: Vec<Value> = tree
        .nodes
        .iter()
        .map(|node| {
            let below: Vec<_> = node
                .children
                .iter()
                .map(|child| tree.nodes[*child].entry.id())
                .collect();
            json!([node.entry.id(), below])
        })
        .collect();
    let roots: Vec<_> = tree
        .roots
        .iter()
        .map(|root| tree.nodes[*root].entry.id())
        .collect();
    Ok(json!({
        "file": store.path(),
        "sessionId": store.session_id(),
        "entries": entries,
        "leaf": store.leaf_id(),
        "branch": ids(store.branch(None)?),
        "name": store.session_name(),
        "labels": labels,
        "roots": roots,
        "children": children,
    }))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir()?;
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let store = match args[..] {
        ["write", directory, project] => sample(Path::new(directory), Path::new(project))?,
        ["dump", file] => SessionStore::open(Path::new(file), &cwd)?,
        ["append", file, text] => {
            let mut store = SessionStore::open(Path::new(file), &cwd)?;
            store.append(user(text))?;
            store
        }
        _ => {
            return Err(
                "usage: write <directory> <cwd> | dump <file> | append <file> <text>".into(),
            );
        }
    };
    println!("{}", summary(&store)?);
    Ok(())
}
