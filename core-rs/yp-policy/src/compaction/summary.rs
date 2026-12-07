//! The summarization calls: prompts, request limits and what counts as a usable answer.

use serde_json::{Map, Value};
use yp_protocol::Message;

use crate::js::is_blank;
use crate::retry::{RetryHost, RetryPolicy, retry_assistant_call};

/// What the rules need to know about the summarizing model.
#[derive(Debug, Clone)]
pub struct SummaryModel {
    pub provider: String,
    pub id: String,
    /// Zero when the model states no output limit.
    pub max_tokens: f64,
    pub context_window: f64,
    pub reasoning: bool,
}

/// One standalone request: a system prompt and a single user message.
#[derive(Debug, Clone)]
pub struct SummaryRequest {
    pub system_prompt: &'static str,
    pub prompt: String,
    pub max_tokens: f64,
    pub reasoning: Option<&'static str>,
}

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// The model call. Send it with prompt caching off and the session's routing id, or a
/// fresh one: a summary is a one-off request.
pub trait Summarizer: Send {
    fn summarize(
        &mut self,
        request: &SummaryRequest,
    ) -> impl Future<Output = Result<Message<'static>, BoxError>> + Send;
}

#[derive(Debug, thiserror::Error)]
pub enum SummarizeError {
    #[error(transparent)]
    Call(BoxError),
    #[error("{0}")]
    Unusable(String),
}

/// Why a response must not become a summary, or `None` when it may.
pub fn summarization_failure(response: &Message<'_>, label: &str) -> Option<String> {
    let written = |block: &Value| {
        block.get("type").and_then(Value::as_str) == Some("text")
            && block
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !is_blank(text))
    };
    let empty = || {
        !response
            .fields()
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|blocks| blocks.iter().any(written))
    };
    match response.stop_reason() {
        Some("aborted") => Some(format!(
            "{label} failed: summary aborted; keeping existing history"
        )),
        Some("error") => {
            let error = response
                .fields()
                .get("errorMessage")
                .and_then(Value::as_str);
            let error = error.filter(|e| !e.is_empty()).unwrap_or("Unknown error");
            Some(format!("{label} failed: {error}"))
        }
        Some("length") => Some(format!(
            "{label} failed: generation hit the token cap and the summary is incomplete"
        )),
        _ if empty() => Some(format!(
            "{label} failed: empty summary; keeping existing history"
        )),
        _ => None,
    }
}

pub(super) fn calls_a_tool(response: &Message<'_>) -> bool {
    response
        .fields()
        .get("content")
        .and_then(Value::as_array)
        .is_some_and(|blocks| blocks.iter().any(|block| block["type"] == "toolCall"))
}

/// A summarizer under the session's retry policy.
pub(super) struct Run<'a, S, H> {
    pub summarizer: &'a mut S,
    pub retry: Option<&'a RetryPolicy>,
    pub host: &'a mut H,
}

impl<S: Summarizer, H: RetryHost> Run<'_, S, H> {
    pub async fn response(
        &mut self,
        request: &SummaryRequest,
    ) -> Result<Message<'static>, SummarizeError> {
        let summarizer = &mut *self.summarizer;
        retry_assistant_call(
            async || summarizer.summarize(request).await,
            self.retry,
            self.host,
        )
        .await
        .map_err(SummarizeError::Call)
    }

    /// The summary text and usage of a usable answer.
    pub async fn text(
        &mut self,
        request: SummaryRequest,
        label: &str,
    ) -> Result<(String, Option<Map<String, Value>>), SummarizeError> {
        let response = self.response(&request).await?;
        if let Some(failure) = summarization_failure(&response, label) {
            return Err(SummarizeError::Unusable(failure));
        }
        if calls_a_tool(&response) {
            return Err(SummarizeError::Unusable(format!(
                "{label} attempted to call a tool"
            )));
        }
        let usage = response.usage().map(|usage| usage.into_fields());
        Ok((super::files::content_text(&response, "\n"), usage))
    }
}

pub(super) mod request {
    use super::{SummaryModel, SummaryRequest};
    use crate::compaction::files::conversation;
    use crate::compaction::{CompactionOptions, Preparation};

    pub const SYSTEM: &str = include_str!("prompts/system.txt");
    const SUMMARIZE: &str = include_str!("prompts/summarize.txt");
    const UPDATE: &str = include_str!("prompts/update.txt");
    const TURN_PREFIX: &str = include_str!("prompts/turn-prefix.txt");

    fn limit(model: &SummaryModel, wanted: f64) -> f64 {
        if model.max_tokens > 0.0 {
            wanted.min(model.max_tokens)
        } else {
            wanted
        }
    }

    /// Summaries think at low effort, whatever the session's level.
    fn effort(model: &SummaryModel, level: Option<&str>) -> Option<&'static str> {
        let on = level.is_some_and(|level| !level.is_empty() && level != "off");
        (model.reasoning && on).then_some("low")
    }

    pub fn history(
        preparation: &Preparation,
        model: &SummaryModel,
        options: CompactionOptions<'_>,
    ) -> SummaryRequest {
        let previous = preparation.previous_summary.as_deref();
        let mut prompt = conversation(&preparation.messages_to_summarize);
        if let Some(previous) = previous {
            prompt.push_str(&format!(
                "<previous-summary>\n{previous}\n</previous-summary>\n\n"
            ));
        }
        prompt.push_str(if previous.is_some() {
            UPDATE
        } else {
            SUMMARIZE
        });
        if let Some(focus) = options.custom_instructions.filter(|f| !f.is_empty()) {
            prompt.push_str(&format!("\n\nAdditional focus: {focus}"));
        }
        SummaryRequest {
            system_prompt: SYSTEM,
            prompt,
            max_tokens: limit(model, (0.8 * preparation.settings.reserve_tokens).floor()),
            reasoning: effort(model, options.thinking_level),
        }
    }

    pub fn turn_prefix(
        preparation: &Preparation,
        model: &SummaryModel,
        thinking_level: Option<&str>,
    ) -> SummaryRequest {
        let mut prompt = conversation(&preparation.turn_prefix_messages);
        prompt.push_str(TURN_PREFIX);
        SummaryRequest {
            system_prompt: SYSTEM,
            prompt,
            max_tokens: limit(model, (0.5 * preparation.settings.reserve_tokens).floor()),
            reasoning: effort(model, thinking_level),
        }
    }
}
