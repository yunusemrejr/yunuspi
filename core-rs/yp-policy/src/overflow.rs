//! Context overflow detection, as in `core/ai/src/utils/overflow.js`.

use std::sync::LazyLock;

use yp_protocol::Message;

use crate::js::Pattern;

/// `.` of a JavaScript pattern.
const ANY: &str = r"[^\n\r\u{2028}\u{2029}]";

static OVERFLOW: LazyLock<Pattern> = LazyLock::new(|| {
    let google = format!("input token count{ANY}*exceeds the maximum");
    Pattern::any(&[
        r"prompt is too long",
        r"decoded body exceeds [0-9]+ bytes",
        r"input is too long for requested model",
        r"exceeds the context window",
        r"exceeds (?:the )?(?:model'?s )?maximum context length(?: of [0-9,]+ tokens?|\s*\([0-9,]+\))",
        &google,
        r"maximum prompt length is [0-9]+",
        r"reduce the length of the messages",
        r"maximum context length is [0-9]+ tokens",
        r"exceeds (?:the )?maximum allowed input length of [0-9,]+ tokens?",
        r"input \([0-9]+ tokens\) is longer than the model'?s context length \([0-9]+ tokens\)",
        r"exceeds the limit of [0-9]+",
        r"exceeds the available context size",
        r"greater than the context length",
        r"context window exceeds limit",
        r"exceeded model token limit",
        r"too large for model with [0-9]+ maximum context length",
        r"prompt has [0-9,]+ tokens?, but the configured context size is [0-9,]+ tokens?",
        r"model_context_window_exceeded",
        r"prompt too long; exceeded (?:max )?context length",
        r"range of input length should be",
        r"context[_ ]length[_ ]exceeded",
        r"too many tokens",
        r"maximum context length",
        r"context length exceeded",
        r"token limit exceeded",
        r"^4(?:00|13)\s*(?:status code)?\s*\(no body\)",
    ])
});

static NOT_OVERFLOW: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        r"^(?:Throttling error|Service unavailable):",
        r"rate limit",
        r"too many requests",
    ])
});

/// `request_too_large` as a word of its own, so `bad_request_too_large_field` is not one.
fn names_request_too_large(error: &str) -> bool {
    const CODE: &str = "request_too_large";
    let error = error.to_ascii_lowercase();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    error.match_indices(CODE).any(|(at, _)| {
        !error[..at].chars().next_back().is_some_and(word)
            && !error[at + CODE.len()..].chars().next().is_some_and(word)
    })
}

/// Whether an error text says the input did not fit the context window.
pub fn is_overflow_error(error: &str) -> bool {
    !NOT_OVERFLOW.is_match(error) && (OVERFLOW.is_match(error) || names_request_too_large(error))
}

/// Whether an assistant message shows a context overflow, as an error or silently.
pub fn is_context_overflow(message: &Message<'_>, context_window: Option<f64>) -> bool {
    let stop_reason = message.stop_reason();
    let error = message
        .fields()
        .get("errorMessage")
        .and_then(|e| e.as_str());
    if stop_reason == Some("error") && error.is_some_and(is_overflow_error) {
        return true;
    }
    let (Some(window), Some(usage)) = (context_window.filter(|w| *w != 0.0), message.usage())
    else {
        return false;
    };
    let input = usage.input().zip(usage.cache_read()).map(|(a, b)| a + b);
    match stop_reason {
        Some("stop") => input.is_some_and(|input| input > window),
        Some("length") if usage.output() == Some(0.0) => {
            input.is_some_and(|input| input >= window * 0.99)
        }
        _ => false,
    }
}

/// A length stop below the intended output limit, worth one compact-and-retry.
pub fn is_recoverable_length(message: &Message<'_>, desired_max_output: f64) -> bool {
    message.stop_reason() == Some("length")
        && desired_max_output > 0.0
        && message
            .usage()
            .and_then(|usage| usage.output())
            .is_some_and(|output| output < desired_max_output)
}
