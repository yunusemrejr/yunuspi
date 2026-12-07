//! Where the kept part of a compacted branch begins.

use serde_json::Value;
use yp_protocol::{EntryKind, Message, SessionEntry};

use super::context::entry_messages;
use super::tokens::estimate_tokens;

fn role<'a>(message: &'a Message<'_>) -> Option<&'a str> {
    message.fields().get("role").and_then(Value::as_str)
}

/// A tool result follows its call, so it can neither be cut at nor start a turn.
fn is_cut_point(message: &Message<'_>) -> bool {
    role(message) == Some("assistant") || starts_turn(message)
}

fn starts_turn(message: &Message<'_>) -> bool {
    matches!(
        role(message),
        Some("user" | "bashExecution" | "custom" | "branchSummary" | "compactionSummary")
    )
}

/// Whether an entry shows `wanted` in the context. A compaction never counts.
fn shows(entry: &SessionEntry, wanted: fn(&Message<'_>) -> bool) -> bool {
    entry.kind() != EntryKind::Compaction && entry_messages(entry).iter().any(wanted)
}

/// The entry that started the turn holding `at`, looking no further back than `start`.
pub fn find_turn_start_index(entries: &[SessionEntry], at: usize, start: usize) -> Option<usize> {
    (start..=at)
        .rev()
        .find(|&i| shows(&entries[i], starts_turn))
}

#[derive(Debug, PartialEq)]
pub struct CutPoint {
    pub first_kept_entry_index: usize,
    /// Set when the cut falls inside a turn.
    pub turn_start_index: Option<usize>,
    pub is_split_turn: bool,
}

/// Keeps about `keep_recent_tokens` of the newest messages in `start..end`.
pub fn find_cut_point(
    entries: &[SessionEntry],
    start: usize,
    end: usize,
    keep_recent_tokens: f64,
) -> CutPoint {
    let cut_points: Vec<usize> = (start..end)
        .filter(|&i| shows(&entries[i], is_cut_point))
        .collect();
    let Some(&first) = cut_points.first() else {
        return CutPoint {
            first_kept_entry_index: start,
            turn_start_index: None,
            is_split_turn: false,
        };
    };
    let mut cut = first;
    let mut kept = 0.0;
    for i in (start..end).rev() {
        let tokens: f64 = entry_messages(&entries[i])
            .iter()
            .map(estimate_tokens)
            .sum();
        if tokens == 0.0 {
            continue;
        }
        kept += tokens;
        if kept >= keep_recent_tokens {
            cut = cut_points
                .iter()
                .copied()
                .find(|&c| c >= i)
                .unwrap_or(first);
            break;
        }
    }
    // Keep the metadata entries just before the cut with it.
    while cut > start {
        let previous = &entries[cut - 1];
        if previous.kind() == EntryKind::Compaction || !entry_messages(previous).is_empty() {
            break;
        }
        cut -= 1;
    }
    let turn_start_index = if shows(&entries[cut], starts_turn) {
        None
    } else {
        find_turn_start_index(entries, cut, start)
    };
    CutPoint {
        first_kept_entry_index: cut,
        turn_start_index,
        is_split_turn: turn_start_index.is_some(),
    }
}
