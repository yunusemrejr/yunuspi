//! Sending a request: retries, rate-limit waits, abort and stall budgets.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::time::{Instant, sleep, sleep_until, timeout};

use crate::codex;
use crate::event::Event;
use crate::js;
use crate::request::{Api, Request};
use crate::sse;
use crate::turn::{Decode, Failure, Flow, Turn};

/// Aborts the request holding the matching [`Abort`].
pub struct Aborter(watch::Sender<bool>);

#[derive(Clone)]
pub struct Abort(watch::Receiver<bool>);

pub fn abort_pair() -> (Aborter, Abort) {
    let (sender, receiver) = watch::channel(false);
    (Aborter(sender), Abort(receiver))
}

impl Aborter {
    pub fn abort(&self) {
        self.0.send_replace(true);
    }
}

impl Abort {
    fn is_aborted(&self) -> bool {
        *self.0.borrow()
    }

    /// Never resolves once the aborter is gone without having aborted.
    async fn cancelled(&mut self) {
        let dropped = self.0.wait_for(|aborted| *aborted).await.is_err();
        if dropped {
            std::future::pending::<()>().await;
        }
    }
}

#[derive(Debug)]
pub struct ResponseInfo {
    pub status: u16,
    /// Lower-case names, as received.
    pub headers: Vec<(String, String)>,
}

#[derive(Debug)]
pub struct Outcome {
    /// The assistant message; failures are `stopReason` `error` or `aborted`.
    pub message: Value,
    pub response: Option<ResponseInfo>,
}

/// A connection pool shared by every request. Redirects are refused: a followed one
/// would carry provider key headers to wherever it points.
#[derive(Clone)]
pub struct Client(reqwest::Client);

impl Client {
    pub fn new() -> Result<Self, reqwest::Error> {
        let builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        builder.build().map(Self)
    }

    pub async fn send(
        &self,
        request: &Request,
        mut abort: Abort,
        mut sink: impl FnMut(&Event, &Value) + Send,
    ) -> Outcome {
        let message = json!({
            "role": "assistant",
            "content": [],
            "api": request.model.api(),
            "provider": request.model.provider(),
            "model": request.model.id(),
            "usage": {
                "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 },
            },
            "stopReason": "pending",
            "timestamp": js::now_ms() as i64,
        });
        let mut turn = Turn::new(message, &mut sink);
        let mut decoder = request.decoder();
        let mut response = None;
        let result = if abort.is_aborted() {
            Err(aborted())
        } else {
            self.exchange(
                request,
                &mut abort,
                &mut turn,
                decoder.as_mut(),
                &mut response,
            )
            .await
        };
        match result {
            Ok(()) => {
                let reason = turn.stop_reason().to_owned();
                turn.emit(Event::Done { reason });
            }
            Err(failure) => {
                if !failure.cut {
                    decoder.abandon(&mut turn, &failure);
                }
                let reason = if abort.is_aborted() {
                    "aborted"
                } else {
                    "error"
                };
                js::set(&mut turn.message, "stopReason", reason);
                if !failure.retry.is_empty() {
                    js::set(&mut turn.message, "providerRetry", failure.retry);
                }
                let text = redact(failure.message, request);
                js::set(&mut turn.message, "errorMessage", text);
                turn.emit(Event::Error {
                    reason: reason.to_owned(),
                });
            }
        }
        Outcome {
            message: turn.message,
            response,
        }
    }

    async fn exchange(
        &self,
        request: &Request,
        abort: &mut Abort,
        turn: &mut Turn<'_, '_>,
        decoder: &mut dyn Decode,
        info: &mut Option<ResponseInfo>,
    ) -> Result<(), Failure> {
        let started = Instant::now();
        let body = request.body.to_string();
        let mut attempt = 0;
        let mut response = loop {
            let mut builder = self.0.post(&request.url).body(body.clone());
            for (name, value) in &request.headers.0 {
                builder = builder.header(name, value);
            }
            let send = async {
                match request.response_timeout_ms {
                    Some(ms) => timeout(Duration::from_millis(ms), builder.send())
                        .await
                        .ok(),
                    None => Some(builder.send().await),
                }
            };
            let failure = match guard(abort, stall(request, turn, started), send).await? {
                None => request
                    .api
                    .timed_out(request.response_timeout_ms.unwrap_or_default()),
                // The transport error can name the URL, so it is not repeated.
                Some(Err(_)) => request.api.unreachable(),
                Some(Ok(response)) if response.status().is_success() => break response,
                Some(Ok(mut response)) => {
                    let status = response.status().as_u16();
                    let headers = response.headers().clone();
                    // A rejection only needs its message: never buffer a body of any size.
                    const LIMIT: usize = 64 * 1024;
                    let mut body = Vec::new();
                    while body.len() < LIMIT {
                        let next = response.chunk();
                        match guard(abort, stall(request, turn, started), next).await? {
                            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
                            _ => break,
                        }
                    }
                    body.truncate(LIMIT);
                    let text = String::from_utf8_lossy(&body);
                    request.api.rejected(status, &headers, &text)
                }
            };
            let delay = if attempt < request.max_retries {
                request
                    .api
                    .retry_delay(&failure, attempt, request.max_retry_delay_ms)?
            } else {
                None
            };
            let Some(delay) = delay else {
                return Err(failure);
            };
            guard(abort, stall(request, turn, started), sleep(delay)).await?;
            attempt += 1;
        };
        *info = Some(ResponseInfo {
            status: response.status().as_u16(),
            headers: response
                .headers()
                .iter()
                .filter_map(|(name, value)| {
                    Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))
                })
                .collect(),
        });
        turn.emit(Event::Start);

        let mut events = sse::Decoder::default();
        'body: loop {
            let chunk = guard(abort, stall(request, turn, started), response.chunk()).await?;
            let (frames, ended) = match chunk {
                Ok(Some(bytes)) => (
                    events
                        .push(&bytes)
                        .map_err(|e| Failure::new(e.to_string()))?,
                    false,
                ),
                Ok(None) => (events.finish(), true),
                Err(_) => {
                    decoder.interrupted(turn, events.pending())?;
                    break 'body;
                }
            };
            for frame in frames {
                if abort.is_aborted() {
                    return Err(aborted());
                }
                if decoder.frame(turn, frame)? == Flow::Done {
                    break 'body;
                }
            }
            if ended {
                break;
            }
        }
        if abort.is_aborted() {
            return Err(aborted());
        }
        decoder.finish(turn)
    }
}

fn aborted() -> Failure {
    Failure::cut("Request was aborted")
}

/// When the stream counts as stalled: a shorter budget until the first content.
fn stall(request: &Request, turn: &Turn, started: Instant) -> Option<(Instant, String)> {
    let (since, budget, what) = match turn.progressed {
        Some(at) => (at, request.idle_ms, "assistant events"),
        None => (started, request.first_event_ms, "first assistant content"),
    };
    (budget > 0).then(|| {
        (
            since + Duration::from_millis(budget),
            format!("Provider stream idle timeout after {budget}ms without {what}"),
        )
    })
}

async fn guard<T>(
    abort: &mut Abort,
    limit: Option<(Instant, String)>,
    work: impl Future<Output = T>,
) -> Result<T, Failure> {
    let at = limit.as_ref().map(|(at, _)| *at);
    let expired = async {
        match at {
            Some(at) => sleep_until(at).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        biased;
        () = abort.cancelled() => Err(aborted()),
        () = expired => Err(Failure::cut(limit.map(|(_, message)| message).unwrap_or_default())),
        value = work => Ok(value),
    }
}

/// Removes any credential this request carried from a message a provider may echo.
fn redact(mut text: String, request: &Request) -> String {
    for (name, value) in &request.headers.0 {
        let secret = [
            "authorization",
            "x-api-key",
            "api-key",
            "cf-aig-authorization",
            "chatgpt-account-id",
            "cookie",
        ]
        .iter()
        .any(|header| name.eq_ignore_ascii_case(header));
        let value = value.strip_prefix("Bearer ").unwrap_or(value);
        if secret && value.len() >= 4 {
            text = text.replace(value, "[redacted]");
        }
    }
    text
}

impl Api {
    fn unreachable(&self) -> Failure {
        transient(match self {
            Api::Completions => "Connection error.".to_owned(),
            Api::Codex => "fetch failed".to_owned(),
        })
    }

    fn timed_out(&self, ms: u64) -> Failure {
        transient(match self {
            Api::Completions => "Request timed out.".to_owned(),
            Api::Codex => format!("Codex SSE response headers timed out after {ms}ms"),
        })
    }

    /// A non-2xx response.
    fn rejected(&self, status: u16, headers: &reqwest::header::HeaderMap, body: &str) -> Failure {
        let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        let should_retry = header("x-should-retry").filter(|v| matches!(*v, "true" | "false"));
        let mut failure = match self {
            Api::Completions => {
                let (text, sdk) = openai_error(status, body);
                let mut failure = Failure::new(text);
                failure.retryable = should_retry.map_or(
                    matches!(status, 408 | 409 | 429) || status >= 500,
                    |allowed| allowed == "true",
                );
                failure.detail = format!(". {sdk}").into();
                failure
            }
            Api::Codex => {
                let reason = reqwest::StatusCode::from_u16(status)
                    .ok()
                    .and_then(|s| s.canonical_reason());
                let (text, retryable) =
                    codex::rejected(status, reason.unwrap_or(""), should_retry, body);
                let mut failure = Failure::new(text);
                failure.retryable = retryable;
                failure
            }
        };
        failure.retry.insert("status".to_owned(), status.into());
        if let Some(ms) = retry_after_ms(header("retry-after-ms"), header("retry-after")) {
            failure.retry.insert("retryAfterMs".to_owned(), ms.into());
        }
        if let Some(allowed) = should_retry {
            failure
                .retry
                .insert("retryAllowed".to_owned(), (allowed == "true").into());
        }
        failure
    }

    /// The wait before retry number `attempt`, or `None` when the failure is final.
    fn retry_delay(
        &self,
        failure: &Failure,
        attempt: u32,
        max_ms: u64,
    ) -> Result<Option<Duration>, Failure> {
        if !failure.retryable {
            return Ok(None);
        }
        let ms = match failure.retry.get("retryAfterMs").and_then(Value::as_u64) {
            Some(ms) if ms > max_ms => {
                return Err(Failure::new(format!(
                    "Server requested {}s retry delay (max: {}s){}",
                    ms.div_ceil(1000),
                    max_ms.div_ceil(1000),
                    failure.detail
                )));
            }
            Some(ms) => ms as f64,
            None => match self {
                Api::Completions => {
                    let jitter = (js::now_ms() % 1000.0) / 1000.0;
                    let base = (0.5 * 2f64.powi(attempt.min(8) as i32)).min(8.0) * 1000.0;
                    base * (1.0 - jitter * 0.25)
                }
                Api::Codex => 1000.0 * 2f64.powi(attempt.min(16) as i32),
            },
        };
        Ok(Some(Duration::from_millis(ms as u64)))
    }
}

fn transient(message: String) -> Failure {
    let mut failure = Failure::new(message);
    failure.retryable = true;
    failure
}

/// `retry-after-ms`, else `retry-after` as seconds or an HTTP date.
fn retry_after_ms(exact: Option<&str>, hint: Option<&str>) -> Option<u64> {
    let number = |text: Option<&str>, scale: f64| {
        let text = text?.trim();
        let plain = text.starts_with(|c: char| c.is_ascii_digit())
            && text.chars().all(|c| c.is_ascii_digit() || c == '.');
        let value: f64 = text.parse().ok().filter(|_| plain)?;
        Some((value * scale).ceil() as u64)
    };
    number(exact, 1.0)
        .or_else(|| number(hint, 1000.0))
        .or_else(|| {
            let date = httpdate::parse_http_date(hint?).ok()?;
            let wait = date.duration_since(std::time::SystemTime::now()).ok()?;
            Some(wait.as_millis() as u64)
        })
}

/// The text the OpenAI SDK and `utils/error-body.js` make of an error response.
fn openai_error(status: u16, body: &str) -> (String, String) {
    let parsed = js::parse(body);
    let error = parsed.as_ref().and_then(|value| value.get("error"));
    let detail = match error {
        Some(error) => match error.get("message") {
            Some(Value::String(message)) if !message.is_empty() => message.clone(),
            Some(message) if !message.is_null() && message != "" => js::stringify(message),
            _ => js::stringify(error),
        },
        None if parsed.is_none() => body.to_owned(),
        None => String::new(),
    };
    let message = if detail.is_empty() {
        format!("{status} status code (no body)")
    } else {
        format!("{status} {detail}")
    };
    let whole = error
        .filter(|e| e.as_object().is_some_and(|fields| !fields.is_empty()))
        .map(js::stringify);
    let mut text = match whole {
        Some(whole) if !message.contains(&whole) => format!("{status}: {}", truncated(&whole)),
        _ => message.clone(),
    };
    if let Some(raw) = error.and_then(|e| js::non_empty(&e["metadata"], "raw"))
        && !text.contains(raw)
    {
        text.push('\n');
        text.push_str(raw);
    }
    (text, message)
}

fn truncated(text: &str) -> String {
    const MAX: usize = 4000;
    match text.char_indices().nth(MAX) {
        Some((at, _)) => format!(
            "{}... [truncated {} chars]",
            &text[..at],
            text[at..].chars().count()
        ),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_removed_and_hidden_reasoning_waits_longer() {
        let prepared = |api: &str, key: &str| {
            let model = serde_json::from_value(json!({ "api": api, "provider": "custom",
                "id": "m", "baseUrl": "http://127.0.0.1:1", "reasoning": true }));
            let options = serde_json::from_value(json!({ "apiKey": key }));
            crate::request::prepare(&model.unwrap(), &Default::default(), &options.unwrap())
                .unwrap()
        };
        let chat = prepared("openai-completions", "secret-key-1234");
        let echoed = redact("401 bad key secret-key-1234".to_owned(), &chat);
        assert_eq!(echoed, "401 bad key [redacted]");
        assert_eq!(chat.first_event_ms, 120_000);

        // Claims `{"https://api.openai.com/auth":{"chatgpt_account_id":"account-1"}}`.
        let claims = "eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjb3VudC0xIn19";
        let codex = prepared("openai-codex-responses", &format!("h.{claims}.s"));
        let echoed = redact(format!("account-1 sent h.{claims}.s"), &codex);
        assert_eq!(echoed, "[redacted] sent [redacted]");
        assert_eq!(codex.first_event_ms, codex.idle_ms);
    }

    #[test]
    fn retry_waits_follow_the_provider() {
        assert_eq!(retry_after_ms(Some("250"), Some("9")), Some(250));
        assert_eq!(retry_after_ms(None, Some("1.5")), Some(1500));
        assert_eq!(retry_after_ms(None, Some("soon")), None);
        assert_eq!(
            retry_after_ms(None, Some("Wed, 21 Oct 2015 07:28:00 GMT")),
            None
        );

        let mut failure = Failure::new("429 slow down");
        failure.retryable = true;
        failure.detail = ". 429 slow down".into();
        let wait = Api::Completions
            .retry_delay(&failure, 1, 60_000)
            .unwrap()
            .unwrap();
        assert!((750..=1000).contains(&wait.as_millis()), "{wait:?}");

        failure.retry.insert("retryAfterMs".into(), 90_000.into());
        let refused = Api::Completions
            .retry_delay(&failure, 0, 60_000)
            .unwrap_err();
        assert_eq!(
            refused.message,
            "Server requested 90s retry delay (max: 60s). 429 slow down"
        );

        failure.retryable = false;
        assert!(
            Api::Completions
                .retry_delay(&failure, 0, 60_000)
                .unwrap()
                .is_none()
        );
    }
}
