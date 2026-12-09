//! Which failed responses are retried and when, as in `core/ai/src/utils/retry.js`.

use std::sync::LazyLock;

use serde_json::{Map, Value};
use yp_protocol::Message;

use crate::js::{Pattern, is_blank};
use crate::provider_retry::{DEFAULT_MAX_RETRY_DELAY_MS, MAX_RETRY_TIMER_MS};

pub const COOLDOWN_RETRY_WINDOW_MS: f64 = 120_000.0;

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
    ])
});

/// The longest wait between two tries of a network failure.
const NETWORK_RETRY_CAP_MS: f64 = 30_000.0;

/// A failure before the provider answered; a response with an HTTP status is not one.
fn is_network_failure(message: &Message<'_>) -> bool {
    status(message).is_none() && NETWORK.is_match(error_message(message))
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
    let requested = advice(message, "retryAfterMs").and_then(Value::as_f64);
    let Some(requested) = requested.filter(|ms| *ms >= 0.0) else {
        return Some(backoff_ms);
    };
    if requested > MAX_RETRY_TIMER_MS || (max > 0.0 && requested > max) {
        return None;
    }
    Some(backoff_ms.max(requested.ceil()))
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
    let max = max_retry_delay_ms.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
    let until = cooldown_until.filter(|until| *until > 0.0);
    let backoff = match until {
        Some(until) => (until - now_ms).max(0.0),
        None if message.provider() == Some("ant-ling") => {
            (8_000.0 * (f64::from(attempt) + 1.0)).min(25_000.0)
        }
        None => 25_000.0,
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
            assistant_cooldown_retry_delay(
                &response,
                attempt,
                policy.max_retry_delay_ms,
                host.cooldown_until(&response),
                until,
                now,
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
        host.on_event(RetryEvent::Scheduled {
            attempt,
            max_attempts,
            delay_ms,
            error: &reported,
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
