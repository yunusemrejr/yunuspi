//! Summaries of the branch left behind when moving in the session tree.

use std::collections::HashSet;

use serde_json::{Map, Value};
use yp_protocol::{EntryKind, Message, SessionEntry};

use super::context::{
    CyclicPath, branch_summary_message, compaction_message, custom_message, index, walk,
};
use super::estimate_tokens;
use super::files::{self, FileOps, content_text, conversation};
use super::summary::{Run, calls_a_tool, request};
use super::{SummarizeError, Summarizer, SummaryModel, SummaryRequest, summarization_failure};
use crate::retry::{RetryHost, RetryPolicy};

const PROMPT: &str = include_str!("prompts/branch.txt");
const PREAMBLE: &str = include_str!("prompts/branch-preamble.txt");

/// The entries between the old leaf and its common ancestor with the target, oldest first.
pub fn collect_entries_for_branch_summary<'a>(
    entries: &'a [SessionEntry],
    old_leaf: Option<&str>,
    target: &str,
) -> Result<(Vec<&'a SessionEntry>, Option<&'a str>), CyclicPath> {
    let index = index(entries);
    let Some(old_leaf) = old_leaf else {
        return Ok((Vec::new(), None));
    };
    let old_path = walk(&index, index.get(old_leaf).copied())?;
    let old_ids: HashSet<_> = old_path.iter().filter_map(|entry| entry.id()).collect();
    let ancestor = walk(&index, index.get(target).copied())?
        .into_iter()
        .rev()
        .filter_map(SessionEntry::id)
        .find(|id| old_ids.contains(id));
    let from = old_path
        .iter()
        .rposition(|entry| ancestor.is_some() && entry.id() == ancestor)
        .map_or(0, |at| at + 1);
    Ok((old_path[from..].to_vec(), ancestor))
}

/// Tool results are left out: the assistant's call carries the context.
fn branch_message(entry: &SessionEntry) -> Option<Message<'static>> {
    match entry.kind() {
        EntryKind::Message => entry
            .message()
            .filter(|m| m.fields().get("role").and_then(Value::as_str) != Some("toolResult"))
            .map(|m| Message::new(m.into_fields())),
        EntryKind::CustomMessage => (entry.fields().get("excludeFromContext")
            != Some(&Value::Bool(true)))
        .then(|| custom_message(entry)),
        EntryKind::BranchSummary => Some(branch_summary_message(entry)),
        EntryKind::Compaction => Some(compaction_message(entry)),
        _ => None,
    }
}

#[derive(Debug)]
pub struct BranchPreparation {
    pub messages: Vec<Message<'static>>,
    pub file_ops: FileOps,
    pub total_tokens: f64,
}

/// Takes the newest messages that fit `token_budget`; zero means no limit.
pub fn prepare_branch_entries(entries: &[&SessionEntry], token_budget: f64) -> BranchPreparation {
    let mut file_ops = FileOps::default();
    // File lists of nested summaries count even when their entry does not fit.
    for entry in entries {
        if entry.kind() == EntryKind::BranchSummary && !files::from_hook(entry) {
            file_ops.add_details(entry.fields().get("details"));
        }
    }
    let mut messages = Vec::new();
    let mut total_tokens = 0.0;
    for entry in entries.iter().rev() {
        let Some(message) = branch_message(entry) else {
            continue;
        };
        file_ops.add_message(&message);
        let tokens = estimate_tokens(&message);
        if token_budget > 0.0 && total_tokens + tokens > token_budget {
            // A summary is worth squeezing in.
            let summary = matches!(
                entry.kind(),
                EntryKind::Compaction | EntryKind::BranchSummary
            );
            if summary && total_tokens < token_budget * 0.9 {
                messages.push(message);
                total_tokens += tokens;
            }
            break;
        }
        messages.push(message);
        total_tokens += tokens;
    }
    messages.reverse();
    BranchPreparation {
        messages,
        file_ops,
        total_tokens,
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BranchOptions<'a> {
    pub custom_instructions: Option<&'a str>,
    /// Use the custom instructions in place of the standard prompt.
    pub replace_instructions: bool,
    pub reserve_tokens: Option<f64>,
}

#[derive(Debug)]
pub enum BranchOutcome {
    Nothing,
    Aborted,
    Summary {
        summary: String,
        usage: Option<Map<String, Value>>,
        read_files: Vec<String>,
        modified_files: Vec<String>,
    },
}

pub async fn generate_branch_summary<S: Summarizer, H: RetryHost>(
    entries: &[&SessionEntry],
    model: &SummaryModel,
    options: BranchOptions<'_>,
    summarizer: &mut S,
    retry: Option<&RetryPolicy>,
    host: &mut H,
) -> Result<BranchOutcome, SummarizeError> {
    let window = Some(model.context_window).filter(|w| *w != 0.0);
    let reserve = options
        .reserve_tokens
        .unwrap_or(super::CompactionSettings::default().reserve_tokens);
    let prepared = prepare_branch_entries(entries, window.unwrap_or(128_000.0) - reserve);
    if prepared.messages.is_empty() {
        return Ok(BranchOutcome::Nothing);
    }
    let mut prompt = conversation(&prepared.messages);
    match options.custom_instructions.filter(|c| !c.is_empty()) {
        Some(custom) if options.replace_instructions => prompt.push_str(custom),
        Some(custom) => prompt.push_str(&format!("{PROMPT}\n\nAdditional focus: {custom}")),
        None => prompt.push_str(PROMPT),
    }
    let request = SummaryRequest {
        system_prompt: request::SYSTEM,
        prompt,
        max_tokens: if model.max_tokens > 0.0 {
            model.max_tokens.min(4096.0)
        } else {
            4096.0
        },
        reasoning: None,
    };
    let mut run = Run {
        summarizer,
        retry,
        host,
    };
    let response = run.response(&request).await?;
    if response.stop_reason() == Some("aborted") {
        return Ok(BranchOutcome::Aborted);
    }
    let label = "Branch summarization";
    if let Some(failure) = summarization_failure(&response, label) {
        return Err(SummarizeError::Unusable(failure));
    }
    if calls_a_tool(&response) {
        return Err(SummarizeError::Unusable(format!(
            "{label} attempted to call a tool"
        )));
    }
    let (read_files, modified_files) = prepared.file_ops.lists();
    let mut summary = format!("{PREAMBLE}{}", content_text(&response, "\n"));
    summary.push_str(&files::format_lists(&read_files, &modified_files));
    Ok(BranchOutcome::Summary {
        summary,
        usage: response.usage().map(|usage| usage.into_fields()),
        read_files,
        modified_files,
    })
}
