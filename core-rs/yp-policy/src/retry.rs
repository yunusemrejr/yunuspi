//! Which failed responses are retried and when, as in `core/ai/src/utils/retry.js`.

use std::sync::LazyLock;

use serde_json::{Map, Value};
use yp_protocol::Message;

use crate::js::{Pattern, is_blank};
use crate::overflow::is_context_overflow;
use crate::provider_retry::{DEFAULT_MAX_RETRY_DELAY_MS, MAX_RETRY_TIMER_MS};

pub const COOLDOWN_RETRY_WINDOW_MS: f64 = 120_000.0;
/// The wait before trying a rate-limited route again when no shared deadline says better.
pub const DEFAULT_COOLDOWN_DELAY_MS: f64 = 25_000.0;

const EMPTY_RESPONSE: &str =
    "Provider returned no actionable content (empty/thinking-only response)";

/// Account and subscription limits: waiting does not lift them.
static PROVIDER_LIMIT: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "GoUsageLimitError",
        "FreeUsageLimitError",
        "Monthly usage limit reached",
        "available balance",
        "insufficient_quota",
        "out of budget",
        "quota exceeded",
        "billing",
    ])
});

static TRANSIENT: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "overloaded",
        "rate.?limit",
        "too many requests",
        "429",
        "500",
        "502",
        "503",
        "504",
        "524",
        "525",
        "service.?unavailable",
        "temporarily unavailable",
        "server.?(is.?)?busy",
        "servers are currently busy",
        "is at capacity",
        "slow_down",
        "request rate increased too quickly",
        "upstream.?(error|request failed|stream)",
        "upstream HTTP/2 stream failed",
        "upstream provider returned an error",
        "ended the response before it was complete",
        "connection to the provider was",
        "stream disconnected before completion",
        "connection limit reached",
        "websocket_connection_limit_reached",
        "connection closed",
        "ECONNRESET",
        "EPIPE",
        "ETIMEDOUT",
        "server.?error",
        "internal.?error",
        "provider.?returned.?error",
        "exceeded request buffer limit while retrying upstream",
        "network.?error",
        "connection.?error",
        "connection.?refused",
        "connection.?lost",
        "other side closed",
        "fetch failed",
        "getaddrinfo",
        "ENOTFOUND",
        "EAI_AGAIN",
        "upstream.?connect",
        "reset before headers",
        "socket hang up",
        "socket connection was closed",
        "timed? out",
        "timeout",
        "terminated",
        "websocket.?closed",
        "websocket.?error",
        "ended without",
        "stream ended before message_stop",
        "stream ended before a terminal response event",
        "http2 request did not get a response",
        "retry delay",
        "you can retry your request",
        "try your request again",
        "please retry your request",
        "ResourceExhausted",
        "json error injected into sse stream",
        "stream_read_error",
        "finish_reason: error",
        "no actionable content",
        "WebSocket error",
        "h2 protocol error",
    ])
});

/// Rejections of the payload itself: the same request fails the same way.
static DETERMINISTIC: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "data_inspection_failed|inappropriate content|content inspection|content filter|content moderation",
        "invalid[ _-](?:request|parameters?|arguments?)|unsupported[ _-]parameter|unrecognized request argument",
    ])
});

static COOLDOWN: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        r"(?-u:\b)429(?-u:\b)|(?-u:\b)503(?-u:\b)|rate.?limit|too many requests|service.?unavailable",
        "temporar(?:ily)? unavailable|upstream_unavailable|json error injected into sse stream",
        "stream_read_error|finish_reason: error",
    ])
});

/// The request never got an answer: a timeout, a lost or refused connection, a failed lookup.
/// Wi-Fi often returns 10 to 30 seconds after the machine wakes, so these get a longer series.
static NETWORK: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "ETIMEDOUT|timed? out|timeout",
        "network.?error|connection.?(?:error|refused|lost|reset)|ECONNRESET",
        "fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|(?-u:\\b)dns(?-u:\\b)",
        "other side closed|socket hang up|socket connection was closed|reset before headers",
        "upstream.?connect|h2 protocol error|http2 request did not get a response",
        // The answer began and the connection broke before it ended.
        "terminated|connection closed|EPIPE|websocket.?(?:closed|error)",
        "ended the response before it was complete|stream disconnected before completion|stream ended (?:before|without)",
    ])
});

/// A provider refusing the route, which waiting does not lift: no funds, a rejected key, a model
/// the route does not serve. Another route can still answer.
static PAYMENT: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "payment required|insufficient[ _](?:credits?|balance|funds)|out of credits|credit balance|add credits|exceeded your (?:current )?quota",
    ])
});

static CREDENTIALS: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "invalid[ _-]api[ _-]key|incorrect api key|unauthori[sz]ed|forbidden|authentication[ _-](?:failed|error)|invalid[ _-]credentials|no api key|not logged in|permission denied",
    ])
});

static MODEL_UNAVAILABLE: LazyLock<Pattern> = LazyLock::new(|| {
    Pattern::any(&[
        "model[ _-]not[ _-]found|unknown model|no endpoints found|no allowed providers|no providers available|no such model|not a valid model|model .{0,120} (?:does not exist|not found)",
    ])
});

/// The longest wait between two tries of a network failure.
const NETWORK_RETRY_CAP_MS: f64 = 30_000.0;

/// A failure before the provider answered, or an answer cut off while it arrived; a response with
/// an HTTP status is not one.
fn is_network_failure(message: &Message<'_>) -> bool {
    (status(message).is_none() || body_interrupted(message))
        && NETWORK.is_match(error_message(message))
}

/// What went wrong with a request, in the terms of what to do next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    /// No answer, or an answer cut off: the machine or the network, not the provider's account.
    Connection,
    RateLimit,
    Server,
    /// No credits, balance or quota left on the account.
    Payment,
    /// The key or the sign-in is refused.
    Credentials,
    /// The route does not serve this model.
    ModelUnavailable,
    Other,
}

impl FailureKind {
    /// The name `failureKind` gives it in the JavaScript core.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connection => "connection",
            Self::RateLimit => "rate-limit",
            Self::Server => "server",
            Self::Payment => "payment",
            Self::Credentials => "credentials",
            Self::ModelUnavailable => "model-unavailable",
            Self::Other => "other",
        }
    }

    /// Waiting does not fix it; another route may answer at once.
    pub fn needs_other_route(self) -> bool {
        matches!(
            self,
            Self::Payment | Self::Credentials | Self::ModelUnavailable
        )
    }

    /// Worth another route once the retries on this one are used up. A lost connection is not: it
    /// is the machine's, and every route fails the same way.
    pub fn may_switch_when_exhausted(self) -> bool {
        self.needs_other_route() || matches!(self, Self::RateLimit | Self::Server)
    }
}

/// Reads the failure of an error response.
///
/// The status says what kind of failure it is; the words of the body only decide where there is no
/// status, or for billing, which providers report under 400 and 429 as well. Context overflow is
/// for compaction and a request the provider found invalid says something about the request, not
/// about the account or the route, so neither sends the run to another model.
pub fn failure_kind(message: &Message<'_>) -> FailureKind {
    let error = error_message(message);
    let code = status(message);
    let is = |wanted: &[f64]| code.is_some_and(|code| wanted.contains(&code));
    let invalid_request = code.is_some_and(|code| {
        code.fract() == 0.0
            && (400.0..500.0).contains(&code)
            && ![401.0, 402.0, 403.0, 404.0, 408.0, 409.0, 425.0, 429.0].contains(&code)
    });
    if is_context_overflow(message, None) {
        FailureKind::Other
    } else if is(&[402.0]) || PROVIDER_LIMIT.is_match(error) || PAYMENT.is_match(error) {
        FailureKind::Payment
    } else if invalid_request {
        FailureKind::Other
    } else if is(&[401.0, 403.0]) || code.is_none() && CREDENTIALS.is_match(error) {
        FailureKind::Credentials
    } else if is(&[404.0]) || code.is_none() && MODEL_UNAVAILABLE.is_match(error) {
        FailureKind::ModelUnavailable
    } else if is_network_failure(message) {
        FailureKind::Connection
    } else if is(&[429.0]) || COOLDOWN.is_match(error) {
        FailureKind::RateLimit
    } else if code.is_some_and(|code| code.fract() == 0.0 && (500.0..=599.0).contains(&code))
        || TRANSIENT.is_match(error)
    {
        FailureKind::Server
    } else {
        FailureKind::Other
    }
}

/// The failure in plain words for the person using the harness, naming the provider and the model.
pub fn describe_failure(message: &Message<'_>) -> String {
    let provider = message.provider().filter(|name| !name.is_empty());
    let model = message.fields().get("model").and_then(Value::as_str);
    let who = provider.map_or_else(
        || "The provider".to_owned(),
        |name| {
            let mut letters = name.chars();
            letters.next().map_or_else(String::new, |first| {
                first.to_uppercase().chain(letters).collect()
            })
        },
    );
    let code = status(message).map(|code| format!(" ({code})"));
    let code = code.as_deref().unwrap_or_default();
    match failure_kind(message) {
        FailureKind::Payment => format!("{who} refused: payment required{code}"),
        FailureKind::Credentials => format!("{who} rejected the key or sign-in{code}"),
        FailureKind::ModelUnavailable => match model {
            Some(model) => format!("{who} has no route for {model}{code}"),
            None => format!("{who} has no route for this model{code}"),
        },
        FailureKind::RateLimit => format!("{who} is rate-limiting this model{code}"),
        FailureKind::Server => format!("{who} had a server error{code}"),
        FailureKind::Connection => format!(
            "The connection to {} was lost",
            provider.unwrap_or("the provider")
        ),
        FailureKind::Other => format!("{who} failed"),
    }
}

fn error_message<'a>(message: &'a Message<'_>) -> &'a str {
    let text = message.fields().get("errorMessage").and_then(Value::as_str);
    text.unwrap_or_default()
}

fn advice<'a>(message: &'a Message<'_>, key: &str) -> Option<&'a Value> {
    message.fields().get("providerRetry")?.get(key)
}

fn status(message: &Message<'_>) -> Option<f64> {
    advice(message, "status")?.as_f64()
}

fn body_interrupted(message: &Message<'_>) -> bool {
    advice(message, "responseBodyInterrupted").and_then(Value::as_bool) == Some(true)
}

/// Rate limits and unavailable routes, retried inside the two-minute window.
pub fn uses_provider_cooldown(message: &Message<'_>) -> bool {
    !body_interrupted(message)
        && (matches!(status(message), Some(429.0 | 503.0))
            || COOLDOWN.is_match(error_message(message)))
}

/// A stop with neither text nor a tool call.
fn is_empty_stop(message: &Message<'_>) -> bool {
    let actionable = |block: &Value| match block.get("type").and_then(Value::as_str) {
        Some("toolCall") => true,
        Some("text") => block
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|text| !is_blank(text)),
        _ => false,
    };
    message.stop_reason() == Some("stop")
        && !message
            .fields()
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|blocks| blocks.iter().any(actionable))
}

fn edit(message: &mut Message<'static>, change: impl FnOnce(&mut Map<String, Value>)) {
    let mut fields = std::mem::replace(message, Message::new(Map::new())).into_fields();
    change(&mut fields);
    *message = Message::new(fields);
}

/// Whether the response looks like a transient provider or transport failure. An empty
/// `stop` response is rewritten into such a failure, so a retry or the user sees it.
pub fn is_retryable_assistant_error(message: &mut Message<'static>) -> bool {
    if is_empty_stop(message) {
        edit(message, |fields| {
            fields.insert("stopReason".into(), "error".into());
            let known = fields.entry("errorMessage").or_insert(Value::Null);
            if known.is_null() {
                *known = EMPTY_RESPONSE.into();
            }
        });
        return true;
    }
    let allowed = advice(message, "retryAllowed").and_then(Value::as_bool);
    if message.stop_reason() != Some("error") || allowed == Some(false) {
        return false;
    }
    if body_interrupted(message) {
        return true;
    }
    let error = error_message(message);
    if PROVIDER_LIMIT.is_match(error) || DETERMINISTIC.is_match(error) {
        return false;
    }
    let server = status(message).is_some_and(|status| {
        matches!(status, 408.0 | 409.0 | 429.0)
            || (status.fract() == 0.0 && (500.0..=599.0).contains(&status))
    });
    allowed == Some(true) || server || TRANSIENT.is_match(error)
}

/// The provider's minimum wait within the budget. `None` when it asks for too long.
pub fn assistant_retry_delay(
    message: &Message<'_>,
    backoff_ms: f64,
    max_retry_delay_ms: Option<f64>,
) -> Option<f64> {
    let max = max_retry_delay_ms.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
    let backoff = backoff_ms.min(MAX_RETRY_TIMER_MS);
    let requested = advice(message, "retryAfterMs").and_then(Value::as_f64);
    let Some(requested) = requested.filter(|ms| *ms >= 0.0) else {
        return Some(backoff);
    };
    if requested > MAX_RETRY_TIMER_MS || (max > 0.0 && requested > max) {
        return None;
    }
    Some(backoff.max(requested.ceil()))
}

/// A same-route retry timed by the shared cooldown deadline, if one is known.
pub fn assistant_cooldown_retry_delay(
    message: &Message<'_>,
    attempt: u32,
    max_retry_delay_ms: Option<f64>,
    cooldown_until: Option<f64>,
    window_until: f64,
    now_ms: f64,
) -> Option<f64> {
    cooldown_retry_delay(
        message,
        attempt,
        max_retry_delay_ms,
        cooldown_until,
        window_until,
        now_ms,
        DEFAULT_COOLDOWN_DELAY_MS,
    )
}

/// `assistant_cooldown_retry_delay` with the wait used when no deadline is known.
fn cooldown_retry_delay(
    message: &Message<'_>,
    attempt: u32,
    max_retry_delay_ms: Option<f64>,
    cooldown_until: Option<f64>,
    window_until: f64,
    now_ms: f64,
    unknown_ms: f64,
) -> Option<f64> {
    let max = max_retry_delay_ms.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
    let until = cooldown_until.filter(|until| *until > 0.0);
    let backoff = match until {
        Some(until) => (until - now_ms).max(0.0),
        None if message.provider() == Some("ant-ling") => {
            (8_000.0 * (f64::from(attempt) + 1.0)).min(unknown_ms)
        }
        None => unknown_ms,
    };
    if until.is_some() && (backoff > MAX_RETRY_TIMER_MS || (max > 0.0 && backoff > max)) {
        return None;
    }
    assistant_retry_delay(message, backoff, max_retry_delay_ms)
        .filter(|delay| *delay < window_until - now_ms)
}

#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    pub enabled: bool,
    pub max_retries: u32,
    /// Tries for a network failure when that is more than `max_retries`.
    pub network_retries: u32,
    pub base_delay_ms: f64,
    pub max_retry_delay_ms: Option<f64>,
    /// The wait between tries of a rate-limited route when no shared deadline is known.
    pub cooldown_delay_ms: f64,
}

impl RetryPolicy {
    /// How many tries a failed response is given: a network failure gets the longer series.
    pub fn max_attempts_for(&self, response: &Message<'_>) -> u32 {
        if is_network_failure(response) {
            self.max_retries.max(self.network_retries)
        } else {
            self.max_retries
        }
    }
}

#[derive(Debug)]
pub enum RetryEvent<'a> {
    Scheduled {
        attempt: u32,
        max_attempts: u32,
        delay_ms: f64,
        error: &'a str,
        kind: FailureKind,
        /// What happened, in plain words naming the provider and the model.
        reason: &'a str,
    },
    AttemptStart,
    Finished {
        success: bool,
        attempt: u32,
        final_error: Option<&'a str>,
    },
}

/// What a retried call needs from whoever runs it.
pub trait RetryHost: Send {
    fn now_ms(&self) -> f64;
    fn aborted(&self) -> bool;
    /// Waits `delay_ms`, returning early once aborted.
    fn sleep(&mut self, delay_ms: f64) -> impl Future<Output = ()> + Send;
    /// The deadline the shared provider cooldown set for this response.
    fn cooldown_until(&self, _response: &Message<'static>) -> Option<f64> {
        None
    }
    fn on_event(&mut self, _event: RetryEvent<'_>) {}
}

/// Runs one assistant-producing call with bounded retries on transient errors.
pub async fn retry_assistant_call<H: RetryHost, E>(
    mut produce: impl AsyncFnMut() -> Result<Message<'static>, E>,
    policy: Option<&RetryPolicy>,
    host: &mut H,
) -> Result<Message<'static>, E> {
    let policy = policy.filter(|policy| policy.enabled);
    let mut attempt = 0;
    let mut window_until = None;
    let finished = |host: &mut H, success, attempt, final_error: Option<&str>| {
        if attempt > 0 {
            host.on_event(RetryEvent::Finished {
                success,
                attempt,
                final_error,
            });
        }
    };
    loop {
        let mut response = produce().await?;
        let empty = (policy.is_some() && response.stop_reason() == Some("stop"))
            .then(|| is_retryable_assistant_error(&mut response));
        if response.stop_reason() == Some("aborted") {
            finished(host, false, attempt, None);
            return Ok(response);
        }
        if response.stop_reason() != Some("error") {
            finished(host, true, attempt, None);
            return Ok(response);
        }
        let Some(policy) = policy else {
            return Ok(response);
        };
        let retryable = empty.unwrap_or_else(|| is_retryable_assistant_error(&mut response));
        let cooling = uses_provider_cooldown(&response);
        let max_attempts = policy.max_attempts_for(&response);
        // The ordinary cap applies after classification, or the cooldown window is unreachable.
        let delay = if !retryable || (attempt >= max_attempts && !cooling) {
            None
        } else if cooling {
            let now = host.now_ms();
            let until = *window_until.get_or_insert(now + COOLDOWN_RETRY_WINDOW_MS);
            cooldown_retry_delay(
                &response,
                attempt,
                policy.max_retry_delay_ms,
                host.cooldown_until(&response),
                until,
                now,
                policy.cooldown_delay_ms,
            )
        } else {
            window_until = None;
            let mut backoff = policy.base_delay_ms * 2f64.powf(f64::from(attempt));
            if is_network_failure(&response) {
                backoff = backoff.min(NETWORK_RETRY_CAP_MS);
            }
            assistant_retry_delay(&response, backoff, policy.max_retry_delay_ms)
        };
        let Some(delay_ms) = delay else {
            let error = response
                .fields()
                .get("errorMessage")
                .and_then(Value::as_str);
            finished(host, false, attempt, error);
            return Ok(response);
        };
        attempt += 1;
        let reported = match error_message(&response) {
            "" => "Unknown error",
            error => error,
        }
        .to_owned();
        let reason = describe_failure(&response);
        host.on_event(RetryEvent::Scheduled {
            attempt,
            max_attempts,
            delay_ms,
            error: &reported,
            kind: failure_kind(&response),
            reason: &reason,
        });
        let out_of_window =
            |now: f64, wait: f64| window_until.is_some_and(|until| wait >= until - now);
        if !host.aborted() && out_of_window(host.now_ms(), delay_ms) {
            let error = response
                .fields()
                .get("errorMessage")
                .and_then(Value::as_str);
            finished(host, false, attempt, error);
            return Ok(response);
        }
        host.sleep(delay_ms).await;
        if !host.aborted() {
            host.on_event(RetryEvent::AttemptStart);
        }
        if host.aborted() {
            finished(host, false, attempt, Some(&reported));
            edit(&mut response, |fields| {
                fields.retain(|key, _| key != "errorMessage");
                fields.insert("stopReason".into(), "aborted".into());
            });
            return Ok(response);
        }
        if out_of_window(host.now_ms(), 0.0) {
            let error = response
                .fields()
                .get("errorMessage")
                .and_then(Value::as_str);
            finished(host, false, attempt, error);
            return Ok(response);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assistant_retry_delay_clamps_backoff_to_max_retry_timer_ms() {
        let msg = Message::new(Map::new());
        assert_eq!(
            assistant_retry_delay(&msg, MAX_RETRY_TIMER_MS * 10.0, None),
            Some(MAX_RETRY_TIMER_MS)
        );
        assert_eq!(
            assistant_retry_delay(&msg, f64::INFINITY, None),
            Some(MAX_RETRY_TIMER_MS)
        );
    }

    #[test]
    fn no_allowed_providers_is_model_unavailable_and_not_retryable() {
        let mut fields = Map::new();
        fields.insert("stopReason".into(), "error".into());
        fields.insert(
            "errorMessage".into(),
            "No allowed providers are available for the selected model.".into(),
        );
        let mut msg = Message::new(fields);
        assert_eq!(failure_kind(&msg), FailureKind::ModelUnavailable);
        assert!(!is_retryable_assistant_error(&mut msg));
    }
}
