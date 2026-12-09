//! The session store: append-only trees in JSONL files, compatible with the
//! `SessionManager` of the JavaScript core in both directions, including its
//! write lock, so that either may open a file the other is using.

mod clock;
mod error;
mod index;
mod load;
mod lock;
mod platform;
mod snapshot;
mod store;

pub use error::Error;
pub use index::{Index, Tree, TreeNode};
pub use load::{Loaded, read};
pub use snapshot::Snapshot;
pub use store::{CreateOptions, SessionStore};
