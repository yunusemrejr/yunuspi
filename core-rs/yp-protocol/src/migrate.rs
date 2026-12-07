//! Upgrading older session files, with the same changes as the JavaScript core.

use std::collections::HashSet;

use serde_json::Value;

use crate::entry::{CURRENT_SESSION_VERSION, EntryKind, SessionEntry, VersionField};

/// Brings loaded records to the current version in place and says whether anything
/// had to change. `random_id` supplies candidate entry ids for version 1 files.
pub fn migrate(entries: &mut [SessionEntry], mut random_id: impl FnMut() -> String) -> bool {
    let version = entries
        .iter()
        .find_map(SessionEntry::as_header)
        .map_or(VersionField::Missing, |header| header.version());
    let version = match version {
        VersionField::Missing => 1,
        VersionField::Valid(version) => version,
        VersionField::Invalid => return false,
    };
    if version >= CURRENT_SESSION_VERSION {
        return false;
    }
    if version < 2 {
        add_tree(entries, &mut random_id);
    }
    rename_hook_messages(entries);
    true
}

/// Version 1 to 2: a linear list becomes a tree of ids and parents.
fn add_tree(entries: &mut [SessionEntry], random_id: &mut impl FnMut() -> String) {
    let mut ids = HashSet::new();
    let mut previous: Option<String> = None;
    for index in 0..entries.len() {
        if entries[index].kind() == EntryKind::Session {
            entries[index]
                .fields_mut()
                .insert("version".into(), 2.into());
            continue;
        }
        let id = std::iter::repeat_with(&mut *random_id)
            .find(|id| !ids.contains(id))
            .unwrap_or_default();
        ids.insert(id.clone());
        let fields = entries[index].fields_mut();
        fields.insert("id".into(), id.clone().into());
        fields.insert("parentId".into(), previous.clone().into());
        previous = Some(id);

        if entries[index].kind() != EntryKind::Compaction {
            continue;
        }
        let Some(kept) = entries[index]
            .fields()
            .get("firstKeptEntryIndex")
            .filter(|value| value.is_number())
        else {
            continue;
        };
        let target = kept
            .as_u64()
            .and_then(|kept| entries.get(usize::try_from(kept).ok()?))
            .filter(|target| target.kind() != EntryKind::Session)
            .and_then(SessionEntry::id)
            .map(str::to_owned);
        let fields = entries[index].fields_mut();
        if let Some(target) = target {
            fields.insert("firstKeptEntryId".into(), target.into());
        }
        fields.shift_remove("firstKeptEntryIndex");
    }
}

/// Version 2 to 3: the `hookMessage` role is now `custom`.
fn rename_hook_messages(entries: &mut [SessionEntry]) {
    for entry in entries {
        match entry.kind() {
            EntryKind::Session => {
                entry
                    .fields_mut()
                    .insert("version".into(), CURRENT_SESSION_VERSION.into());
            }
            EntryKind::Message => {
                if let Some(role) = entry
                    .fields_mut()
                    .get_mut("message")
                    .and_then(|message| message.get_mut("role"))
                    && role == "hookMessage"
                {
                    *role = Value::from("custom");
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn version_one_gets_a_tree_and_new_roles() {
        let mut entries: Vec<SessionEntry> = [
            json!({"type": "session", "id": "s"}),
            json!({"type": "message", "message": {"role": "hookMessage"}}),
            json!({"type": "compaction", "summary": "x", "firstKeptEntryIndex": 1, "tokensBefore": 1}),
        ]
        .into_iter()
        .map(|value| SessionEntry::try_from(value).unwrap())
        .collect();
        let mut counter = 0;
        assert!(migrate(&mut entries, || {
            counter += 1;
            format!("id{counter}")
        }));
        let written: Vec<String> = entries
            .iter()
            .map(|entry| serde_json::to_string(entry).unwrap())
            .collect();
        assert_eq!(
            written,
            [
                r#"{"type":"session","id":"s","version":3}"#,
                r#"{"type":"message","message":{"role":"custom"},"id":"id1","parentId":null}"#,
                r#"{"type":"compaction","summary":"x","tokensBefore":1,"id":"id2","parentId":"id1","firstKeptEntryId":"id1"}"#,
            ]
        );
        assert!(!migrate(&mut entries, String::new));
    }
}
