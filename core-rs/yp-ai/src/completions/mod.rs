//! OpenAI Chat Completions, as OpenRouter, DeepSeek and others speak it.

mod body;
mod compat;
mod stream;

pub(crate) use body::clamp_cache_key;
pub(crate) use stream::Stream;

use crate::request::{Api, Context, Headers, Model, Options, PrepareError, Wire, clamp_max_tokens};
use compat::Compat;

pub(crate) fn prepare(
    model: &Model,
    context: &Context,
    options: &Options,
) -> Result<Wire, PrepareError> {
    let compat = Compat::of(model);
    let mut headers = Headers::default();
    let key = options
        .api_key
        .as_ref()
        .map(|key| key.expose())
        .filter(|k| !k.is_empty());
    if let Some(key) = key {
        headers.set("authorization", format!("Bearer {key}"));
    }
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json");
    headers.set("user-agent", user_agent());
    headers.merge(model.0["headers"].as_object());
    if let Some(session) = options.cache_session()
        && compat.send_session_affinity_headers
    {
        if compat.session_affinity_format == "openrouter" {
            if session.len() <= 256
                && session.bytes().all(|byte| byte.is_ascii_graphic())
                && !headers.has("x-session-id")
            {
                headers.set("x-session-id", session);
            }
        } else {
            if compat.session_affinity_format == "openai" {
                headers.set("session_id", session);
            }
            headers.set("x-client-request-id", session);
            headers.set("x-session-affinity", session);
        }
    }
    headers.merge(Some(&options.headers));
    if key.is_none() && !headers.has("authorization") && !headers.has("cf-aig-authorization") {
        return Err(PrepareError::NoApiKey(model.provider().to_owned()));
    }
    let max_tokens = clamp_max_tokens(model, context, options.max_tokens.or(model.max_tokens()))?;
    Ok(Wire {
        url: format!(
            "{}/chat/completions",
            model.base_url().trim_end_matches('/')
        ),
        body: body::build(model, context, options, &compat, max_tokens),
        headers,
        api: Api::Completions,
    })
}

pub(crate) fn user_agent() -> String {
    format!("pi ({}; {})", std::env::consts::OS, std::env::consts::ARCH)
}
