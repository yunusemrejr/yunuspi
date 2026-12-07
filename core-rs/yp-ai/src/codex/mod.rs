//! The ChatGPT subscription's Responses endpoint (`openai-codex-responses`), over SSE.

mod body;
mod stream;

pub(crate) use stream::Stream;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::completions::{clamp_cache_key, user_agent};
use crate::js;
use crate::request::{
    Api, ApiKey, Context, Headers, Model, Options, PrepareError, Wire, clamp_max_tokens,
};

const DEFAULT_BASE_URL: &str = "https://chatgpt.com/backend-api";

pub(crate) fn prepare(
    model: &Model,
    context: &Context,
    options: &Options,
) -> Result<Wire, PrepareError> {
    let key = options
        .api_key
        .as_ref()
        .map(ApiKey::expose)
        .filter(|key| !key.is_empty())
        .ok_or_else(|| PrepareError::NoApiKey(model.provider().to_owned()))?;
    // The limit is not sent, but a full context window is still refused before dispatch.
    clamp_max_tokens(model, context, options.max_tokens.or(model.max_tokens()))?;
    let account = account_id(key).ok_or(PrepareError::AccountId)?;

    let mut headers = Headers::default();
    headers.merge(model.0["headers"].as_object());
    headers.merge(Some(&options.headers));
    headers.set("authorization", format!("Bearer {key}"));
    headers.set("chatgpt-account-id", account);
    headers.set("originator", "pi");
    headers.set("user-agent", user_agent());
    headers.set("openai-beta", "responses=experimental");
    headers.set("accept", "text/event-stream");
    headers.set("content-type", "application/json");
    if let Some(session) = options.cache_session() {
        let session = clamp_cache_key(session);
        headers.set("session-id", session.clone());
        headers.set("x-client-request-id", session);
    }
    Ok(Wire {
        url: endpoint(model.base_url()),
        body: body::build(model, context, options)?,
        headers,
        api: Api::Codex,
    })
}

fn endpoint(base: &str) -> String {
    let base = if base.trim().is_empty() {
        DEFAULT_BASE_URL
    } else {
        base
    };
    let base = base.trim_end_matches('/');
    if base.ends_with("/codex/responses") {
        base.to_owned()
    } else if base.ends_with("/codex") {
        format!("{base}/responses")
    } else {
        format!("{base}/codex/responses")
    }
}

/// The account a subscription token belongs to, read from its unverified claims.
fn account_id(token: &str) -> Option<String> {
    let parts: Vec<&str> = token.split('.').collect();
    let [_, payload, _] = parts[..] else {
        return None;
    };
    let payload = payload
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_");
    let claims = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let claims = js::parse(std::str::from_utf8(&claims).ok()?)?;
    js::non_empty(&claims["https://api.openai.com/auth"], "chatgpt_account_id").map(str::to_owned)
}

/// Whether `second` follows `first` with at most one character between them.
fn near(text: &str, first: &str, second: &str) -> bool {
    text.match_indices(first).any(|(at, _)| {
        let mut rest = text[at + first.len()..].chars();
        let direct = rest.as_str().starts_with(second);
        rest.next();
        direct || rest.as_str().starts_with(second)
    })
}

/// A non-2xx response: the message to show, and whether another attempt may help.
pub(crate) fn rejected(
    status: u16,
    reason: &str,
    should_retry: Option<&str>,
    body: &str,
) -> (String, bool) {
    let lower = body.to_lowercase();
    let spent = [
        "gousagelimiterror",
        "freeusagelimiterror",
        "monthly usage limit reached",
        "available balance",
        "insufficient_quota",
        "out of budget",
        "quota exceeded",
        "billing",
    ]
    .iter()
    .any(|sign| lower.contains(sign));
    let transient = matches!(status, 429 | 500 | 502 | 503 | 504)
        || [
            ("rate", "limit"),
            ("overloaded", ""),
            ("service", "unavailable"),
            ("upstream", "connect"),
            ("connection", "refused"),
        ]
        .iter()
        .any(|(first, second)| near(&lower, first, second));
    let retryable =
        should_retry != Some("false") && !spent && (should_retry == Some("true") || transient);
    (error_message(status, reason, body), retryable)
}

fn error_message(status: u16, reason: &str, body: &str) -> String {
    let fallback = [body, reason]
        .into_iter()
        .find(|text| !text.is_empty())
        .unwrap_or("Request failed");
    let parsed = js::parse(body);
    let Some(error) = parsed
        .as_ref()
        .map(|value| &value["error"])
        .filter(|error| error.is_object())
    else {
        return fallback.to_owned();
    };
    let code = js::non_empty(error, "code")
        .or_else(|| js::non_empty(error, "type"))
        .unwrap_or("")
        .to_lowercase();
    let limited = status == 429
        || [
            "usage_limit_reached",
            "usage_not_included",
            "rate_limit_exceeded",
        ]
        .iter()
        .any(|sign| code.contains(sign));
    if !limited {
        return js::non_empty(error, "message")
            .unwrap_or(fallback)
            .to_owned();
    }
    let plan = js::non_empty(error, "plan_type")
        .map(|plan| format!(" ({} plan)", plan.to_lowercase()))
        .unwrap_or_default();
    let wait = js::number(error, "resets_at")
        .filter(|at| *at != 0.0)
        .map(|at| {
            let minutes = ((at * 1000.0 - js::now_ms()) / 60000.0).round().max(0.0);
            format!(" Try again in ~{} min.", minutes as u64)
        })
        .unwrap_or_default();
    format!("You have hit your ChatGPT usage limit{plan}.{wait}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_accounts_and_retry_verdicts() {
        assert_eq!(
            endpoint(""),
            "https://chatgpt.com/backend-api/codex/responses"
        );
        assert_eq!(endpoint("http://x/codex/"), "http://x/codex/responses");
        assert_eq!(
            endpoint("http://x/codex/responses"),
            "http://x/codex/responses"
        );

        let claims = r#"{"https://api.openai.com/auth":{"chatgpt_account_id":"acc-?>"}}"#;
        let token = format!("h.{}.s", URL_SAFE_NO_PAD.encode(claims));
        assert_eq!(account_id(&token).as_deref(), Some("acc-?>"));
        assert_eq!(account_id("not-a-token"), None);

        assert!(rejected(503, "", None, "").1);
        assert!(rejected(400, "", None, "Rate-limit hit").1);
        assert!(!rejected(429, "", Some("true"), "insufficient_quota").1);
        assert!(!rejected(500, "", Some("false"), "").1);
        assert_eq!(rejected(404, "Not Found", None, "").0, "Not Found");
    }
}
