//! The data YunusPi stores and exchanges.
//!
//! Every type wraps the JSON object it was read from, so key order and fields this
//! build does not know survive a round trip. Typed accessors read from that object
//! and are as lenient as the JavaScript core, which validates almost nothing on load.

mod entry;
pub mod js;
mod json;
mod message;
mod migrate;

pub use entry::{
    CURRENT_SESSION_VERSION, EntryBody, EntryKind, NewEntry, NotARecord, SessionEntry,
    SessionHeader, VersionField,
};
pub use json::{LineError, MAX_DEPTH, ParsedLine, parse_line};
pub use message::{BlockKind, Content, ContentBlock, Message, Role, Usage};
pub use migrate::migrate;
