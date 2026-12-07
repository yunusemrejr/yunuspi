//! Session file records: the header and the nine entry types of format version 3,
//! as in `core/coding-agent/src/core/session-manager.js`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::message::{Message, Usage};

pub const CURRENT_SESSION_VERSION: u64 = 3;

/// Largest integer JavaScript counts as safe.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

const ACCOUNTING_RECEIPT_TYPES: [&str; 3] = [
    "auxiliary-model-usage-v1",
    "subagent-cost-v1",
    "subagent-lifecycle-v1",
];

/// One line of a session file, header included.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(into = "Value", try_from = "Value")]
pub struct SessionEntry(Map<String, Value>);

/// The value is not something the session manager loads.
#[derive(Debug, thiserror::Error)]
#[error("not a session record: it needs a string `type`, and a message needs a string `role`")]
pub struct NotARecord;

impl TryFrom<Value> for SessionEntry {
    type Error = NotARecord;

    fn try_from(value: Value) -> Result<Self, NotARecord> {
        let Value::Object(fields) = value else {
            return Err(NotARecord);
        };
        let kind = fields.get("type").and_then(Value::as_str);
        let has_role = || {
            fields
                .get("message")
                .and_then(|message| message.get("role"))
                .is_some_and(Value::is_string)
        };
        match kind {
            Some("message") if !has_role() => Err(NotARecord),
            Some(_) => Ok(Self(fields)),
            None => Err(NotARecord),
        }
    }
}

impl From<SessionEntry> for Value {
    fn from(entry: SessionEntry) -> Value {
        Value::Object(entry.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum EntryKind {
    Session,
    Message,
    ThinkingLevelChange,
    ModelChange,
    Compaction,
    BranchSummary,
    Custom,
    CustomMessage,
    Label,
    SessionInfo,
    /// Written by something newer or foreign. Kept and part of the tree.
    Other,
}

impl EntryKind {
    const NAMED: [(EntryKind, &'static str); 10] = [
        (EntryKind::Session, "session"),
        (EntryKind::Message, "message"),
        (EntryKind::ThinkingLevelChange, "thinking_level_change"),
        (EntryKind::ModelChange, "model_change"),
        (EntryKind::Compaction, "compaction"),
        (EntryKind::BranchSummary, "branch_summary"),
        (EntryKind::Custom, "custom"),
        (EntryKind::CustomMessage, "custom_message"),
        (EntryKind::Label, "label"),
        (EntryKind::SessionInfo, "session_info"),
    ];

    pub fn name(self) -> &'static str {
        Self::NAMED
            .iter()
            .find(|(kind, _)| *kind == self)
            .map_or("other", |(_, name)| name)
    }

    fn from_name(name: &str) -> Self {
        Self::NAMED
            .iter()
            .find(|(_, known)| *known == name)
            .map_or(Self::Other, |(kind, _)| *kind)
    }
}

/// The `version` field of a header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionField {
    /// Version 1 files carry none.
    Missing,
    Valid(u64),
    /// Not a positive safe integer.
    Invalid,
}

#[derive(Debug, Clone, Copy)]
pub struct SessionHeader<'a>(&'a Map<String, Value>);

impl<'a> SessionHeader<'a> {
    fn text(self, key: &str) -> Option<&'a str> {
        self.0.get(key)?.as_str()
    }

    pub fn version(self) -> VersionField {
        let Some(value) = self.0.get("version") else {
            return VersionField::Missing;
        };
        match value.as_f64() {
            Some(number) if number.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&number) => {
                VersionField::Valid(number as u64)
            }
            _ => VersionField::Invalid,
        }
    }

    /// The record as written.
    pub fn fields(self) -> &'a Map<String, Value> {
        self.0
    }

    pub fn id(self) -> Option<&'a str> {
        self.text("id")
    }

    pub fn timestamp(self) -> Option<&'a str> {
        self.text("timestamp")
    }

    pub fn cwd(self) -> Option<&'a str> {
        self.text("cwd")
    }

    pub fn parent_session(self) -> Option<&'a str> {
        self.text("parentSession")
    }
}

/// The fields of an entry by type. A field is `None` when a file does not carry it.
#[derive(Debug)]
pub enum EntryBody<'a> {
    Session(SessionHeader<'a>),
    Message {
        message: Message<'a>,
    },
    ThinkingLevelChange {
        thinking_level: Option<&'a str>,
    },
    ModelChange {
        provider: Option<&'a str>,
        model_id: Option<&'a str>,
    },
    Compaction {
        summary: Option<&'a str>,
        first_kept_entry_id: Option<&'a str>,
        tokens_before: Option<f64>,
        details: Option<&'a Value>,
        usage: Option<Usage<'a>>,
        from_hook: bool,
    },
    BranchSummary {
        from_id: Option<&'a str>,
        summary: Option<&'a str>,
        details: Option<&'a Value>,
        usage: Option<Usage<'a>>,
        from_hook: bool,
    },
    Custom {
        custom_type: Option<&'a str>,
        data: Option<&'a Value>,
        accounting_only: bool,
    },
    CustomMessage {
        custom_type: Option<&'a str>,
        content: Option<&'a Value>,
        details: Option<&'a Value>,
        display: bool,
        exclude_from_context: bool,
    },
    Label {
        target_id: Option<&'a str>,
        label: Option<&'a str>,
    },
    SessionInfo {
        name: Option<&'a str>,
    },
    Other,
}

/// An entry about to be appended. `None` leaves the key out, as `undefined` does in JavaScript.
#[derive(Debug, Clone)]
pub enum NewEntry {
    Message(Message<'static>),
    ThinkingLevelChange {
        thinking_level: String,
    },
    ModelChange {
        provider: String,
        model_id: String,
    },
    Compaction {
        summary: String,
        first_kept_entry_id: String,
        tokens_before: u64,
        details: Option<Value>,
        usage: Option<Usage<'static>>,
        from_hook: Option<bool>,
    },
    BranchSummary {
        from_id: String,
        summary: String,
        details: Option<Value>,
        usage: Option<Usage<'static>>,
        from_hook: Option<bool>,
    },
    Custom {
        custom_type: String,
        data: Option<Value>,
    },
    CustomMessage {
        custom_type: String,
        content: Value,
        display: bool,
        details: Option<Value>,
        exclude_from_context: bool,
    },
    Label {
        target_id: String,
        label: Option<String>,
    },
    SessionInfo {
        name: String,
    },
}

fn put(fields: &mut Map<String, Value>, key: &str, value: impl Into<Value>) {
    fields.insert(key.to_owned(), value.into());
}

fn put_some(fields: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        put(fields, key, value);
    }
}

fn object(usage: Usage<'static>) -> Value {
    Value::Object(usage.into_fields())
}

impl SessionEntry {
    pub fn header(id: &str, timestamp: &str, cwd: &str, parent_session: Option<&str>) -> Self {
        let mut fields = Map::new();
        put(&mut fields, "type", EntryKind::Session.name());
        put(&mut fields, "version", CURRENT_SESSION_VERSION);
        put(&mut fields, "id", id);
        put(&mut fields, "timestamp", timestamp);
        put(&mut fields, "cwd", cwd);
        put_some(&mut fields, "parentSession", parent_session);
        Self(fields)
    }

    /// Builds an entry with the key order the JavaScript core writes.
    pub fn new(id: &str, parent_id: Option<&str>, timestamp: &str, body: NewEntry) -> Self {
        let mut fields = Map::new();
        // `custom` and `custom_message` carry their payload ahead of the base fields.
        let base = |fields: &mut Map<String, Value>| {
            put(fields, "id", id);
            put(fields, "parentId", parent_id);
            put(fields, "timestamp", timestamp);
        };
        let start = |fields: &mut Map<String, Value>, kind: EntryKind| {
            put(fields, "type", kind.name());
            base(fields);
        };
        match body {
            NewEntry::Message(message) => {
                start(&mut fields, EntryKind::Message);
                put(&mut fields, "message", Value::Object(message.into_fields()));
            }
            NewEntry::ThinkingLevelChange { thinking_level } => {
                start(&mut fields, EntryKind::ThinkingLevelChange);
                put(&mut fields, "thinkingLevel", thinking_level);
            }
            NewEntry::ModelChange { provider, model_id } => {
                start(&mut fields, EntryKind::ModelChange);
                put(&mut fields, "provider", provider);
                put(&mut fields, "modelId", model_id);
            }
            NewEntry::Compaction {
                summary,
                first_kept_entry_id,
                tokens_before,
                details,
                usage,
                from_hook,
            } => {
                start(&mut fields, EntryKind::Compaction);
                put(&mut fields, "summary", summary);
                put(&mut fields, "firstKeptEntryId", first_kept_entry_id);
                put(&mut fields, "tokensBefore", tokens_before);
                put_some(&mut fields, "details", details);
                put_some(&mut fields, "usage", usage.map(object));
                put_some(&mut fields, "fromHook", from_hook);
            }
            NewEntry::BranchSummary {
                from_id,
                summary,
                details,
                usage,
                from_hook,
            } => {
                start(&mut fields, EntryKind::BranchSummary);
                put(&mut fields, "fromId", from_id);
                put(&mut fields, "summary", summary);
                put_some(&mut fields, "details", details);
                put_some(&mut fields, "usage", usage.map(object));
                put_some(&mut fields, "fromHook", from_hook);
            }
            NewEntry::Custom { custom_type, data } => {
                put(&mut fields, "type", EntryKind::Custom.name());
                put(&mut fields, "customType", custom_type);
                put_some(&mut fields, "data", data);
                base(&mut fields);
            }
            NewEntry::CustomMessage {
                custom_type,
                content,
                display,
                details,
                exclude_from_context,
            } => {
                put(&mut fields, "type", EntryKind::CustomMessage.name());
                put(&mut fields, "customType", custom_type);
                put(&mut fields, "content", content);
                put(&mut fields, "display", display);
                put_some(&mut fields, "details", details);
                put_some(
                    &mut fields,
                    "excludeFromContext",
                    exclude_from_context.then_some(true),
                );
                base(&mut fields);
            }
            NewEntry::Label { target_id, label } => {
                start(&mut fields, EntryKind::Label);
                put(&mut fields, "targetId", target_id);
                put_some(&mut fields, "label", label);
            }
            NewEntry::SessionInfo { name } => {
                start(&mut fields, EntryKind::SessionInfo);
                put(&mut fields, "name", name);
            }
        }
        Self(fields)
    }

    pub fn fields(&self) -> &Map<String, Value> {
        &self.0
    }

    pub(crate) fn fields_mut(&mut self) -> &mut Map<String, Value> {
        &mut self.0
    }

    fn text(&self, key: &str) -> Option<&str> {
        self.0.get(key)?.as_str()
    }

    pub fn kind(&self) -> EntryKind {
        EntryKind::from_name(self.text("type").unwrap_or_default())
    }

    pub fn id(&self) -> Option<&str> {
        self.text("id")
    }

    /// `None` for a root, and for the header.
    pub fn parent_id(&self) -> Option<&str> {
        self.text("parentId").filter(|id| !id.is_empty())
    }

    pub fn timestamp(&self) -> Option<&str> {
        self.text("timestamp")
    }

    pub fn as_header(&self) -> Option<SessionHeader<'_>> {
        (self.kind() == EntryKind::Session).then_some(SessionHeader(&self.0))
    }

    pub fn message(&self) -> Option<Message<'_>> {
        if self.kind() != EntryKind::Message {
            return None;
        }
        self.0.get("message")?.as_object().map(Message::borrowed)
    }

    pub fn body(&self) -> EntryBody<'_> {
        let flag = |key: &str| self.0.get(key).and_then(Value::as_bool) == Some(true);
        let usage = || {
            self.0
                .get("usage")
                .and_then(Value::as_object)
                .map(Usage::borrowed)
        };
        match self.kind() {
            EntryKind::Session => EntryBody::Session(SessionHeader(&self.0)),
            EntryKind::Message => self
                .message()
                .map_or(EntryBody::Other, |message| EntryBody::Message { message }),
            EntryKind::ThinkingLevelChange => EntryBody::ThinkingLevelChange {
                thinking_level: self.text("thinkingLevel"),
            },
            EntryKind::ModelChange => EntryBody::ModelChange {
                provider: self.text("provider"),
                model_id: self.text("modelId"),
            },
            EntryKind::Compaction => EntryBody::Compaction {
                summary: self.text("summary"),
                first_kept_entry_id: self.text("firstKeptEntryId"),
                tokens_before: self.0.get("tokensBefore").and_then(Value::as_f64),
                details: self.0.get("details"),
                usage: usage(),
                from_hook: flag("fromHook"),
            },
            EntryKind::BranchSummary => EntryBody::BranchSummary {
                from_id: self.text("fromId"),
                summary: self.text("summary"),
                details: self.0.get("details"),
                usage: usage(),
                from_hook: flag("fromHook"),
            },
            EntryKind::Custom => EntryBody::Custom {
                custom_type: self.text("customType"),
                data: self.0.get("data"),
                accounting_only: flag("accountingOnly"),
            },
            EntryKind::CustomMessage => EntryBody::CustomMessage {
                custom_type: self.text("customType"),
                content: self.0.get("content"),
                details: self.0.get("details"),
                display: flag("display"),
                exclude_from_context: flag("excludeFromContext"),
            },
            EntryKind::Label => EntryBody::Label {
                target_id: self.text("targetId"),
                label: self.text("label"),
            },
            EntryKind::SessionInfo => EntryBody::SessionInfo {
                name: self.text("name"),
            },
            EntryKind::Other => EntryBody::Other,
        }
    }

    /// The session a recovered child cost belongs to, if this entry is one.
    pub fn recovered_for_session(&self) -> Option<&str> {
        match self.body() {
            EntryBody::Custom {
                custom_type: Some("subagent-cost-v1"),
                data,
                ..
            } => data?.get("recoveredForSessionId")?.as_str(),
            _ => None,
        }
    }

    /// Billing records. They never move the leaf and are not part of the tree view.
    pub fn is_accounting_only(&self) -> bool {
        if self.recovered_for_session().is_some() {
            return true;
        }
        matches!(
            self.body(),
            EntryBody::Custom { custom_type: Some(custom_type), accounting_only: true, .. }
                if ACCOUNTING_RECEIPT_TYPES.contains(&custom_type)
        )
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn new_entries_use_the_javascript_key_order() {
        let custom = SessionEntry::new(
            "a1",
            None,
            "t",
            NewEntry::Custom {
                custom_type: "note".into(),
                data: Some(json!({"b": 1, "a": 2})),
            },
        );
        assert_eq!(
            serde_json::to_string(&custom).unwrap(),
            r#"{"type":"custom","customType":"note","data":{"b":1,"a":2},"id":"a1","parentId":null,"timestamp":"t"}"#
        );
        let label = SessionEntry::new(
            "a2",
            Some("a1"),
            "t",
            NewEntry::Label {
                target_id: "a1".into(),
                label: None,
            },
        );
        assert_eq!(
            serde_json::to_string(&label).unwrap(),
            r#"{"type":"label","id":"a2","parentId":"a1","timestamp":"t","targetId":"a1"}"#
        );
    }

    #[test]
    fn records_the_session_manager_skips_are_refused() {
        for value in [
            json!(null),
            json!([1]),
            json!({"id": "x"}),
            json!({"type": "message", "message": {}}),
        ] {
            assert!(SessionEntry::try_from(value).is_err());
        }
        let unknown = SessionEntry::try_from(json!({"type": "later", "x": 1})).unwrap();
        assert_eq!(unknown.kind(), EntryKind::Other);
    }

    #[test]
    fn header_versions() {
        let version = |value: Value| {
            let entry = SessionEntry::try_from(json!({"type": "session", "version": value}));
            entry.unwrap().as_header().unwrap().version()
        };
        assert_eq!(version(json!(3)), VersionField::Valid(3));
        assert_eq!(version(json!(3.0)), VersionField::Valid(3));
        for invalid in [json!(0), json!(2.5), json!("3"), json!(null)] {
            assert_eq!(version(invalid), VersionField::Invalid);
        }
    }
}
