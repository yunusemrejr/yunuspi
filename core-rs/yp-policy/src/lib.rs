//! Retry, overflow and compaction rules, as the JavaScript core applies them.
//!
//! No I/O happens here: the clock, the waits and the summarizing model are the caller's.

pub mod compaction;
mod js;
pub mod overflow;
pub mod provider_retry;
pub mod retry;
