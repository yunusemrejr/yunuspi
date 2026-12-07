//! Context compaction, as in `core/coding-agent/src/core/compaction/`.
//!
//! Entries come in as the root-first path of the active branch. The model call is a
//! [`Summarizer`] the caller provides.

mod branch;
mod context;
mod cut;
mod files;
mod summary;
mod tokens;
mod usage;
pub use usage::is_flat_plan;

use serde_json::{Map, Value, json};
use yp_protocol::{EntryBody, EntryKind, Message, NewEntry, SessionEntry, Usage};

use crate::retry::{RetryHost, RetryPolicy};

pub use branch::{
    BranchOptions, BranchOutcome, BranchPreparation, collect_entries_for_branch_summary,
    generate_branch_summary, prepare_branch_entries,
};
pub use context::{CyclicPath, context_messages, convert_to_llm, entry_messages};
pub use cut::{CutPoint, find_cut_point, find_turn_start_index};
pub use files::{FileOps, serialize_conversation};
pub use summary::{
    SummarizeError, Summarizer, SummaryModel, SummaryRequest, summarization_failure,
};
pub use tokens::{
    ContextEstimate, calculate_context_tokens, estimate_context_tokens, estimate_tokens,
    last_assistant_usage, should_compact,
};

use summary::{Run, request};

#[derive(Debug, Clone, Copy)]
pub struct CompactionSettings {
    pub enabled: bool,
    pub reserve_tokens: f64,
    pub keep_recent_tokens: f64,
}

impl Default for CompactionSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            reserve_tokens: 16_384.0,
            keep_recent_tokens: 20_000.0,
        }
    }
}

impl CompactionSettings {
    /// Shrinks both budgets so they fit a small context window.
    fn for_window(self, window: Option<f64>) -> Self {
        let Some(window) = window.filter(|w| w.is_finite() && *w > 0.0) else {
            return self;
        };
        let defaults = Self::default();
        let reserve = Some(self.reserve_tokens)
            .filter(|n| n.is_finite() && *n > 0.0)
            .unwrap_or(defaults.reserve_tokens);
        let recent = Some(self.keep_recent_tokens)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .unwrap_or(defaults.keep_recent_tokens);
        let eighth = (window / 8.0).floor();
        Self {
            enabled: self.enabled,
            reserve_tokens: reserve.min(eighth.max(128.0)),
            keep_recent_tokens: recent.min(eighth.max(256.0)),
        }
    }
}

/// What one compaction will summarize and keep.
#[derive(Debug)]
pub struct Preparation {
    pub first_kept_entry_id: String,
    pub messages_to_summarize: Vec<Message<'static>>,
    /// The start of a turn too large to keep whole.
    pub turn_prefix_messages: Vec<Message<'static>>,
    pub is_split_turn: bool,
    pub tokens_before: f64,
    pub previous_summary: Option<String>,
    pub file_ops: FileOps,
    pub settings: CompactionSettings,
}

/// `None` when there is nothing to compact.
pub fn prepare_compaction(
    path: &[SessionEntry],
    settings: CompactionSettings,
    context_window: Option<f64>,
) -> Result<Option<Preparation>, CyclicPath> {
    let settings = settings.for_window(context_window);
    let is_compaction = |entry: &SessionEntry| entry.kind() == EntryKind::Compaction;
    if path.last().is_some_and(is_compaction) {
        return Ok(None);
    }
    let previous = path.iter().rposition(is_compaction);
    let mut previous_summary = None;
    let mut boundary = 0;
    let mut file_ops = FileOps::default();
    if let Some(at) = previous {
        let EntryBody::Compaction {
            summary,
            first_kept_entry_id,
            details,
            ..
        } = path[at].body()
        else {
            unreachable!("the position holds a compaction entry");
        };
        previous_summary = summary.filter(|s| !s.is_empty()).map(str::to_owned);
        boundary = path
            .iter()
            .position(|entry| entry.id() == first_kept_entry_id)
            .unwrap_or(at + 1);
        // Hook-made compactions keep their own shape of details.
        if !files::from_hook(&path[at]) {
            file_ops.add_details(details);
        }
    }
    let tokens_before = estimate_context_tokens(&context_messages(path)?).tokens;
    let cut = find_cut_point(path, boundary, path.len(), settings.keep_recent_tokens);
    let first_kept = path
        .get(cut.first_kept_entry_index)
        .and_then(SessionEntry::id);
    let Some(first_kept_entry_id) = first_kept.filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    let messages = |from: usize, to: usize| -> Vec<Message<'static>> {
        path[from..to.max(from)]
            .iter()
            .filter(|entry| !is_compaction(entry))
            .filter_map(|entry| entry_messages(entry).into_iter().next())
            .collect()
    };
    let history_end = cut.turn_start_index.filter(|_| cut.is_split_turn);
    let messages_to_summarize =
        messages(boundary, history_end.unwrap_or(cut.first_kept_entry_index));
    let turn_prefix_messages = history_end.map_or_else(Vec::new, |start| {
        messages(start, cut.first_kept_entry_index)
    });
    if messages_to_summarize.is_empty() && turn_prefix_messages.is_empty() {
        return Ok(None);
    }
    for message in messages_to_summarize.iter().chain(&turn_prefix_messages) {
        file_ops.add_message(message);
    }
    Ok(Some(Preparation {
        first_kept_entry_id: first_kept_entry_id.to_owned(),
        messages_to_summarize,
        turn_prefix_messages,
        is_split_turn: cut.is_split_turn,
        tokens_before,
        previous_summary,
        file_ops,
        settings,
    }))
}

#[derive(Debug)]
pub struct CompactionResult {
    pub summary: String,
    pub first_kept_entry_id: String,
    pub tokens_before: f64,
    pub usage: Option<Map<String, Value>>,
    pub read_files: Vec<String>,
    pub modified_files: Vec<String>,
}

impl CompactionResult {
    pub fn details(&self) -> Value {
        json!({"readFiles": self.read_files, "modifiedFiles": self.modified_files})
    }

    /// The session entry that records this compaction.
    pub fn into_entry(self) -> NewEntry {
        NewEntry::Compaction {
            details: Some(self.details()),
            summary: self.summary,
            first_kept_entry_id: self.first_kept_entry_id,
            tokens_before: self.tokens_before as u64,
            usage: self.usage.map(Usage::new),
            from_hook: Some(false),
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CompactionOptions<'a> {
    pub custom_instructions: Option<&'a str>,
    pub thinking_level: Option<&'a str>,
}

/// Summarizes what [`prepare_compaction`] set aside.
pub async fn compact<S: Summarizer, H: RetryHost>(
    preparation: Preparation,
    model: &SummaryModel,
    options: CompactionOptions<'_>,
    summarizer: &mut S,
    retry: Option<&RetryPolicy>,
    host: &mut H,
) -> Result<CompactionResult, SummarizeError> {
    let mut run = Run {
        summarizer,
        retry,
        host,
    };
    let split = preparation.is_split_turn && !preparation.turn_prefix_messages.is_empty();
    let mut text = String::from("No prior history.");
    let mut used = None;
    if !split || !preparation.messages_to_summarize.is_empty() {
        let request = request::history(&preparation, model, options);
        (text, used) = run.text(request, "Summarization").await?;
    }
    if split {
        let request = request::turn_prefix(&preparation, model, options.thinking_level);
        let (prefix, prefix_usage) = run.text(request, "Turn prefix summarization").await?;
        text = format!("{text}\n\n---\n\n**Turn Context (split turn):**\n\n{prefix}");
        used = match (used, prefix_usage) {
            (Some(history), Some(prefix)) => Some(usage::combine(&history, &prefix, model)),
            (_, prefix) => prefix,
        };
    }
    let (read_files, modified_files) = preparation.file_ops.lists();
    text.push_str(&files::format_lists(&read_files, &modified_files));
    Ok(CompactionResult {
        summary: text,
        first_kept_entry_id: preparation.first_kept_entry_id,
        tokens_before: preparation.tokens_before,
        usage: used,
        read_files,
        modified_files,
    })
}
