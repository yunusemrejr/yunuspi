//! Transport retry advice and backoff, as in `core/ai/src/utils/provider-retry.js`.

use std::time::{Duration, UNIX_EPOCH};

use serde_json::{Map, Value};
use yp_protocol::Message;

use crate::js::num;

pub const DEFAULT_MAX_RETRY_DELAY_MS: f64 = 60_000.0;
/// The longest wait a JavaScript timer holds, kept so both cores refuse the same delays.
pub const MAX_RETRY_TIMER_MS: f64 = 2_147_483_647.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Response headers as name and value pairs.
pub type Headers<'a> = [(&'a str, &'a str)];

fn header<'a>(headers: &Headers<'a>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| *value)
}

/// `x-should-retry`, when it says either way.
fn should_retry(headers: &Headers<'_>) -> Option<bool> {
    match header(headers, "x-should-retry")? {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// A plain decimal header value in milliseconds.
fn numeric_delay(value: Option<&str>, scale: f64) -> Option<f64> {
    let text = value?.trim();
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let plain = match text.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(text),
    };
    let value: f64 = text.parse().ok().filter(|_| plain)?;
    Some((value * scale).ceil().min(MAX_SAFE_INTEGER))
}

/// `retry-after-ms`, else `retry-after` as seconds or an HTTP date.
pub fn read_retry_after_ms(headers: &Headers<'_>, now_ms: f64) -> Option<f64> {
    if let Some(exact) = numeric_delay(header(headers, "retry-after-ms"), 1.0) {
        return Some(exact);
    }
    let hint = header(headers, "retry-after");
    if let Some(seconds) = numeric_delay(hint, 1000.0) {
        return Some(seconds);
    }
    let date = httpdate::parse_http_date(hint?).ok()?;
    let at = date.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    Some(at.as_millis() as f64 - now_ms).filter(|wait| *wait >= 0.0)
}

/// Keeps the typed retry advice of a failed request on the message, under `providerRetry`.
pub fn capture_retry_advice(
    message: &mut Message<'static>,
    status: Option<u16>,
    headers: &Headers<'_>,
    now_ms: f64,
) {
    let status = status.filter(|status| (100..=599).contains(status));
    let retry_after = read_retry_after_ms(headers, now_ms);
    let allowed = should_retry(headers);
    if status.is_none() && retry_after.is_none() && allowed.is_none() {
        return;
    }
    let mut fields = std::mem::replace(message, Message::new(Map::new())).into_fields();
    let mut advice = match fields.get("providerRetry") {
        Some(Value::Object(known)) => known.clone(),
        _ => Map::new(),
    };
    if let Some(status) = status {
        advice.insert("status".into(), status.into());
    }
    if let Some(ms) = retry_after {
        advice.insert("retryAfterMs".into(), num(ms));
    }
    if let Some(allowed) = allowed {
        advice.insert("retryAllowed".into(), allowed.into());
    }
    fields.insert("providerRetry".into(), advice.into());
    *message = Message::new(fields);
}

/// Whether the request itself may be sent again. No status means no response arrived.
pub fn is_retryable_request(status: Option<u16>, headers: &Headers<'_>) -> bool {
    should_retry(headers).unwrap_or_else(|| {
        status.is_none_or(|status| matches!(status, 408 | 409 | 429) || status >= 500)
    })
}

#[derive(Debug, PartialEq, thiserror::Error)]
#[error("Server requested {requested_s}s retry delay (max: {max_s}s). {provider_error}")]
pub struct DelayTooLong {
    requested_s: f64,
    max_s: f64,
    provider_error: String,
}

/// The wait before request retry number `retry_index`. `random` is in `0..1`; a
/// `max_delay_ms` of zero lifts the limit on what a server may ask for.
pub fn request_retry_delay_ms(
    headers: &Headers<'_>,
    retry_index: u32,
    max_delay_ms: Option<f64>,
    provider_error: &str,
    now_ms: f64,
    random: f64,
) -> Result<f64, DelayTooLong> {
    let Some(requested) = read_retry_after_ms(headers, now_ms) else {
        let exponential = (0.5 * 2f64.powi(retry_index.min(16) as i32)).min(8.0) * 1000.0;
        return Ok(exponential * (1.0 - random * 0.25));
    };
    let configured = max_delay_ms.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
    let max = if configured > 0.0 {
        configured.min(MAX_RETRY_TIMER_MS)
    } else {
        MAX_RETRY_TIMER_MS
    };
    if requested > max {
        return Err(DelayTooLong {
            requested_s: (requested / 1000.0).ceil(),
            max_s: (max / 1000.0).ceil(),
            provider_error: provider_error.to_owned(),
        });
    }
    Ok(requested)
}
