//! Sending a request: retries, rate-limit waits, abort and stall budgets.

use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tokio::time::{Instant, sleep, sleep_until, timeout};
use yp_policy::provider_retry::{
    capture_retry_advice, is_retryable_request, read_retry_after_ms, request_retry_delay_ms,
};
use yp_protocol::Message;

use crate::codex;
use crate::event::Event;
use crate::js;
use crate::request::{Api, Request};
use crate::sse;
use crate::turn::{Decode, Failure, Flow, Rejection, Turn};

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
        // Keepalives let a connection that died while the machine slept fail in under a minute
        // instead of hanging until the idle budget runs out.
        let builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .tcp_keepalive(Duration::from_secs(30))
            .http2_keep_alive_interval(Duration::from_secs(30))
            .http2_keep_alive_timeout(Duration::from_secs(20))
            .http2_keep_alive_while_idle(true);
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

/// How much longer than the machine was awake a stretch of time may last before the machine
/// counts as having slept.
const SLEEP_GAP_MS: f64 = 30_000.0;
const SLEEP_CHECK: Duration = Duration::from_secs(5);
const ASLEEP: &str = "Connection lost: the computer was asleep";

/// The clocks at one moment. The monotonic clock stops while the machine is suspended.
#[derive(Clone, Copy)]
struct Clocks {
    wall_ms: f64,
    /// Time since `slept` started, on the monotonic clock.
    monotonic: Duration,
    /// Linux only: `CLOCK_BOOTTIME`, which keeps running through a suspend and is not moved by
    /// a change of the wall clock.
    boot: Option<Duration>,
}

impl Clocks {
    fn read(base: Instant) -> Self {
        Self {
            wall_ms: js::now_ms(),
            monotonic: base.elapsed(),
            boot: boottime(),
        }
    }

    /// Milliseconds the machine spent suspended between two readings: the time a clock that
    /// counts a suspend ran beyond the one that does not. Linux has such a clock apart from the
    /// wall clock, so an NTP step is not mistaken for a sleep. Elsewhere the wall clock stands
    /// in for it, and a forward step of more than 30 s there still looks like a suspend.
    fn suspended_ms(self, later: Self) -> f64 {
        let awake = later.monotonic.saturating_sub(self.monotonic).as_secs_f64() * 1000.0;
        let elapsed = match (self.boot, later.boot) {
            (Some(before), Some(after)) => after.saturating_sub(before).as_secs_f64() * 1000.0,
            _ => later.wall_ms - self.wall_ms,
        };
        elapsed - awake
    }
}

#[cfg(target_os = "linux")]
fn clock(id: libc::clockid_t) -> Option<Duration> {
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `now` is a valid timespec for the call to fill in.
    let read = unsafe { libc::clock_gettime(id, &mut now) };
    (read == 0).then(|| Duration::new(now.tv_sec as u64, now.tv_nsec as u32))
}

#[cfg(target_os = "linux")]
fn boottime() -> Option<Duration> {
    clock(libc::CLOCK_BOOTTIME)
}

#[cfg(not(target_os = "linux"))]
fn boottime() -> Option<Duration> {
    None
}

fn machine_slept(suspended_ms: f64) -> bool {
    suspended_ms > SLEEP_GAP_MS
}

/// Resolves once the machine has slept: the connection did not survive it.
async fn slept() {
    let base = Instant::now();
    let mut before = Clocks::read(base);
    loop {
        sleep(SLEEP_CHECK).await;
        let now = Clocks::read(base);
        if machine_slept(before.suspended_ms(now)) {
            return;
        }
        before = now;
    }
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
        () = slept() => Err(Failure::cut(ASLEEP)),
        value = work => Ok(value),
    }
}

/// Strips a case-insensitive HTTP auth scheme (`Bearer`, `Basic`, `Token`) from a header value.
fn strip_auth_scheme(value: &str) -> Option<&str> {
    let (scheme, rest) = value.split_once(char::is_whitespace)?;
    if scheme.eq_ignore_ascii_case("bearer")
        || scheme.eq_ignore_ascii_case("basic")
        || scheme.eq_ignore_ascii_case("token")
    {
        let token = rest.trim();
        (!token.is_empty()).then_some(token)
    } else {
        None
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
        if !secret {
            continue;
        }
        let trimmed = value.trim();
        let token = strip_auth_scheme(trimmed).unwrap_or(trimmed);
        if token.len() >= 4 {
            text = text.replace(token, "[redacted]");
        }
        if trimmed.len() >= 4 && trimmed != token {
            text = text.replace(trimmed, "[redacted]");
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
        let pairs: Vec<(&str, &str)> = headers
            .iter()
            .filter_map(|(name, value)| Some((name.as_str(), value.to_str().ok()?)))
            .collect();
        let should_retry = headers
            .get("x-should-retry")
            .and_then(|v| v.to_str().ok())
            .filter(|v| matches!(*v, "true" | "false"));
        let mut provider_error = String::new();
        let mut failure = match self {
            Api::Completions => {
                let (text, sdk) = openai_error(status, body);
                let mut failure = Failure::new(text);
                failure.retryable = is_retryable_request(Some(status), &pairs);
                provider_error = sdk;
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
        failure.retry = advice(status, &pairs);
        failure.rejection = Some(Box::new(Rejection {
            headers: pairs
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                .collect(),
            provider_error,
        }));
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
        // A failure that is not a response (a lost connection) has no headers.
        let none = Rejection::default();
        let rejection = failure.rejection.as_deref().unwrap_or(&none);
        let headers: Vec<(&str, &str)> = rejection
            .headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        let now = js::now_ms();
        // Codex backs off on its own schedule; what a server asks for follows one rule.
        if matches!(self, Api::Codex) && read_retry_after_ms(&headers, now).is_none() {
            let ms = 1000.0 * 2f64.powi(attempt.min(16) as i32);
            let bounded = if max_ms > 0 { ms.min(max_ms as f64) } else { ms };
            return Ok(Some(Duration::from_millis(bounded as u64)));
        }
        let provider_error = rejection.provider_error.as_str();
        let random = (now % 1000.0) / 1000.0;
        request_retry_delay_ms(
            &headers,
            attempt,
            Some(max_ms as f64),
            provider_error,
            now,
            random,
        )
        .map(|ms| Some(Duration::from_millis(ms as u64)))
        .map_err(|error| {
            let text = error.to_string();
            // Without a provider message the sentence ends at the limit.
            Failure::new(if provider_error.is_empty() {
                text.trim_end_matches(['.', ' '])
            } else {
                &text
            })
        })
    }
}

/// The `providerRetry` advice of a rejected request.
fn advice(status: u16, headers: &[(&str, &str)]) -> Map<String, Value> {
    let mut message = Message::new(Map::new());
    capture_retry_advice(&mut message, Some(status), headers, js::now_ms());
    match message.into_fields().remove("providerRetry") {
        Some(Value::Object(advice)) => advice,
        _ => Map::new(),
    }
}

fn transient(message: String) -> Failure {
    let mut failure = Failure::new(message);
    failure.retryable = true;
    failure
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

    fn at(wall_s: f64, monotonic_s: f64, boot_s: Option<f64>) -> Clocks {
        Clocks {
            wall_ms: wall_s * 1000.0,
            monotonic: Duration::from_secs_f64(monotonic_s),
            boot: boot_s.map(Duration::from_secs_f64),
        }
    }

    #[test]
    fn a_suspend_is_time_the_boot_clock_counted_and_the_monotonic_one_did_not() {
        let start = at(1_000.0, 0.0, Some(500.0));
        let slept = |later: Clocks| machine_slept(start.suspended_ms(later));
        assert!(!slept(at(1_005.0, 5.0, Some(505.0))), "an ordinary tick");
        assert!(
            !slept(at(1_005.4, 5.0, Some(505.0))),
            "a small clock adjustment"
        );
        assert!(slept(at(1_065.0, 5.0, Some(565.0))), "a minute of suspend");
        assert!(
            !slept(at(1_065.0, 5.0, Some(505.0))),
            "the wall clock stepped forward (NTP) while the machine ran"
        );
        assert!(
            !slept(at(940.0, 5.0, Some(505.0))),
            "the wall clock set back"
        );
    }

    #[test]
    fn without_a_boot_clock_the_wall_clock_stands_in() {
        let start = at(1_000.0, 0.0, None);
        let slept = |later: Clocks| machine_slept(start.suspended_ms(later));
        assert!(!slept(at(1_005.0, 5.0, None)), "an ordinary tick");
        assert!(slept(at(1_065.0, 5.0, None)), "a minute of suspend");
        assert!(!slept(at(940.0, 5.0, None)), "the wall clock set back");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_boot_clock_is_read_and_is_never_behind_the_monotonic_one() {
        // The monotonic clock is read first: on a machine that has never suspended (a fresh CI
        // runner) the two clocks are equal, and the later reading must not be the smaller one.
        let monotonic = clock(libc::CLOCK_MONOTONIC).expect("CLOCK_MONOTONIC is readable");
        let boot = boottime().expect("CLOCK_BOOTTIME is readable");
        assert!(boot >= monotonic, "{boot:?} < {monotonic:?}");
        let later = Clocks::read(Instant::now());
        assert!(later.boot.is_some());
        assert!(!machine_slept(
            later.suspended_ms(Clocks::read(Instant::now()))
        ));
    }

    /// What a failed attempt leaves for the retry layer: `Client::send` stores the failure message as
    /// `errorMessage` next to the stop reason and, for an answered request, the `providerRetry` advice.
    fn reply(stop_reason: &str, text: &str, advice: Value) -> Message<'static> {
        let mut fields = json!({ "role": "assistant", "stopReason": stop_reason, "content": [], "errorMessage": text });
        if !advice.is_null() {
            fields["providerRetry"] = advice;
        }
        Message::new(fields.as_object().unwrap().clone())
    }

    /// A request to a port nothing listens on.
    fn refused_request() -> Request {
        let model = serde_json::from_value(
            json!({ "api": "openai-completions", "provider": "custom", "id": "m", "baseUrl": "http://127.0.0.1:1" }),
        );
        let options = serde_json::from_value(json!({ "apiKey": "test-key-1234" }));
        crate::request::prepare(&model.unwrap(), &Default::default(), &options.unwrap()).unwrap()
    }

    const POLICY: yp_policy::retry::RetryPolicy = yp_policy::retry::RetryPolicy {
        enabled: true,
        max_retries: 3,
        network_retries: 6,
        base_delay_ms: 2000.0,
        max_retry_delay_ms: None,
        cooldown_delay_ms: 25_000.0,
    };

    #[test]
    fn every_way_the_connection_can_fail_is_retried_as_a_network_failure() {
        let request = refused_request();
        let mut sink = |_: &Event, _: &Value| {};
        let turn = Turn::new(json!({}), &mut sink);
        let stalled = stall(&request, &turn, Instant::now())
            .expect("a budget applies")
            .1;
        for (case, text) in [
            (
                "a refused or dropped connection",
                Api::Completions.unreachable().message,
            ),
            (
                "a refused or dropped Codex connection",
                Api::Codex.unreachable().message,
            ),
            (
                "no answer in time",
                Api::Completions.timed_out(1000).message,
            ),
            (
                "no answer in time (Codex)",
                Api::Codex.timed_out(1000).message,
            ),
            ("the machine slept", ASLEEP.to_owned()),
            ("the stream went quiet", stalled),
        ] {
            let mut message = reply("error", &text, Value::Null);
            assert!(
                yp_policy::retry::is_retryable_assistant_error(&mut message),
                "{case}: {text}"
            );
            assert_eq!(POLICY.max_attempts_for(&message), 6, "{case}: {text}");
        }
    }

    #[test]
    fn a_response_with_a_status_or_an_abort_is_not_a_network_failure() {
        let mut answered = reply(
            "error",
            "Connection error.",
            json!({ "status": 400.0, "retryAllowed": false }),
        );
        assert!(!yp_policy::retry::is_retryable_assistant_error(
            &mut answered
        ));
        let mut gone = reply("aborted", &aborted().message, Value::Null);
        assert!(!yp_policy::retry::is_retryable_assistant_error(&mut gone));
    }

    #[test]
    fn a_stream_cut_in_the_middle_of_the_body_is_retried() {
        // What both decoders report when the connection breaks while the answer is arriving.
        let mut cut = reply(
            "error",
            "terminated",
            json!({ "responseBodyInterrupted": true }),
        );
        assert!(yp_policy::retry::is_retryable_assistant_error(&mut cut));
    }

    #[tokio::test]
    async fn a_real_refused_connection_is_reported_as_a_retryable_network_failure() {
        let request = refused_request();
        let (_aborter, abort) = abort_pair();
        let outcome = Client::new()
            .unwrap()
            .send(&request, abort, |_: &Event, _: &Value| {})
            .await;
        assert_eq!(outcome.message["stopReason"], "error");
        let mut message = Message::new(outcome.message.as_object().unwrap().clone());
        assert_eq!(message.fields()["errorMessage"], "Connection error.");
        assert!(yp_policy::retry::is_retryable_assistant_error(&mut message));
        assert_eq!(POLICY.max_attempts_for(&message), 6);
    }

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
    fn redacts_auth_schemes_case_insensitively() {
        let make = |header_value: &str| {
            let model = serde_json::from_value(json!({
                "api": "openai-completions", "provider": "custom",
                "id": "m", "baseUrl": "http://127.0.0.1:1"
            }))
            .unwrap();
            let options = serde_json::from_value(json!({
                "headers": { "Authorization": header_value }
            }))
            .unwrap();
            crate::request::prepare(&model, &Default::default(), &options).unwrap()
        };
        for header in [
            "bearer secret-tok-1",
            "BEARER secret-tok-1",
            "Basic secret-tok-1",
            "basic secret-tok-1",
            "Token secret-tok-1",
            "token secret-tok-1",
        ] {
            let req = make(header);
            let echoed = redact("upstream rejected secret-tok-1".to_owned(), &req);
            assert_eq!(echoed, "upstream rejected [redacted]", "header={header}");
        }
    }

    #[test]
    fn codex_retry_backoff_is_bounded_by_max_ms() {
        let failure = transient("temporary overload".to_owned());
        let capped = Api::Codex.retry_delay(&failure, 10, 15_000).unwrap();
        assert_eq!(capped, Some(Duration::from_millis(15_000)));
        let uncapped = Api::Codex.retry_delay(&failure, 2, 0).unwrap();
        assert_eq!(uncapped, Some(Duration::from_millis(4_000)));
    }
}
