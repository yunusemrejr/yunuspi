//! What a request is built from, and the built request.

use std::collections::HashMap;
use std::fmt;

use serde::Deserialize;
use serde_json::{Map, Value};

use crate::js;
use crate::turn::Decode;
use crate::{codex, completions, transform};

/// Every thinking level, weakest first.
pub const LEVELS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

/// A catalog model, exactly as `core/ai` describes it.
#[derive(Clone, Deserialize)]
#[serde(transparent)]
pub struct Model(pub Value);

impl fmt::Debug for Model {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // `headers` may hold credentials.
        write!(f, "Model({}/{})", self.provider(), self.id())
    }
}

impl Model {
    pub fn id(&self) -> &str {
        js::text(&self.0, "id")
    }

    pub fn provider(&self) -> &str {
        js::text(&self.0, "provider")
    }

    pub fn api(&self) -> &str {
        js::text(&self.0, "api")
    }

    pub fn base_url(&self) -> &str {
        js::text(&self.0, "baseUrl")
    }

    pub(crate) fn reasoning(&self) -> bool {
        self.0["reasoning"] == true
    }

    pub(crate) fn url(&self) -> Option<reqwest::Url> {
        reqwest::Url::parse(self.base_url()).ok()
    }

    pub(crate) fn host(&self) -> String {
        self.url()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_default()
    }

    pub(crate) fn origin(&self) -> String {
        self.url()
            .map(|url| url.origin().ascii_serialization())
            .unwrap_or_default()
    }

    pub(crate) fn accepts_images(&self) -> bool {
        self.0["input"]
            .as_array()
            .is_some_and(|kinds| kinds.iter().any(|kind| kind == "image"))
    }

    pub(crate) fn max_tokens(&self) -> Option<f64> {
        js::number(&self.0, "maxTokens")
    }

    /// An explicit `compat` entry.
    pub(crate) fn compat(&self, key: &str) -> Option<&Value> {
        self.0.get("compat")?.get(key).filter(|v| !v.is_null())
    }

    pub(crate) fn flag(&self, key: &str, otherwise: bool) -> bool {
        self.compat(key)
            .and_then(Value::as_bool)
            .unwrap_or(otherwise)
    }

    /// `thinkingLevelMap[level]`: absent, `null` (unsupported) or the provider's word.
    pub(crate) fn level(&self, level: &str) -> Option<&Value> {
        self.0.get("thinkingLevelMap")?.get(level)
    }

    fn supports_level(&self, level: &str) -> bool {
        match self.level(level) {
            Some(Value::Null) => false,
            mapped => mapped.is_some() || !matches!(level, "xhigh" | "max" | "ultra"),
        }
    }

    /// The thinking levels this model offers.
    pub fn thinking_levels(&self) -> Vec<&'static str> {
        if !self.reasoning() {
            return vec!["off"];
        }
        LEVELS
            .into_iter()
            .filter(|level| self.supports_level(level))
            .collect()
    }

    /// The nearest supported thinking level, preferring a stronger one.
    pub fn clamp_level(&self, level: &str) -> &'static str {
        if !self.reasoning() {
            return "off";
        }
        let supported = |candidate: &&&str| self.supports_level(candidate);
        let found = match LEVELS.iter().position(|l| *l == level) {
            Some(at) => LEVELS[at..]
                .iter()
                .find(supported)
                .or_else(|| LEVELS[..at].iter().rev().find(supported)),
            None => LEVELS.iter().find(supported),
        };
        found.copied().unwrap_or("off")
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Context {
    pub system_prompt: Option<String>,
    pub messages: Vec<Value>,
    pub tools: Vec<Value>,
}

#[derive(Clone, Deserialize)]
#[serde(transparent)]
pub struct ApiKey(String);

impl ApiKey {
    pub fn new(key: impl Into<String>) -> Self {
        Self(key.into())
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ApiKey(redacted)")
    }
}

/// `SimpleStreamOptions`. `headers` entries set to `null` remove a default header.
#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub api_key: Option<ApiKey>,
    pub headers: Map<String, Value>,
    pub max_tokens: Option<f64>,
    pub temperature: Option<f64>,
    pub reasoning: Option<String>,
    pub thinking_budgets: Map<String, Value>,
    pub session_id: Option<String>,
    pub cache_retention: Option<String>,
    pub tool_choice: Option<Value>,
    pub sampling_params: Option<Map<String, Value>>,
    pub metadata: Option<Value>,
    pub timeout_ms: Option<u64>,
    pub first_event_timeout_ms: Option<u64>,
    pub max_retries: u32,
    pub max_retry_delay_ms: Option<u64>,
    /// `session` leaves every retry to the agent loop.
    pub retry_owner: Option<String>,
    /// Overrides of the process environment.
    pub env: HashMap<String, String>,
}

impl Options {
    fn env(&self, key: &str) -> Option<String> {
        self.env
            .get(key)
            .cloned()
            .or_else(|| std::env::var(key).ok())
            .filter(|value| !value.is_empty())
    }

    pub(crate) fn retention(&self) -> &str {
        match self.cache_retention.as_deref() {
            Some(retention) if !retention.is_empty() => retention,
            _ if self.env("PI_CACHE_RETENTION").as_deref() == Some("long") => "long",
            _ => "short",
        }
    }

    /// The session id used for cache routing, unless caching is off.
    pub(crate) fn cache_session(&self) -> Option<&str> {
        self.session_id
            .as_deref()
            .filter(|id| !id.is_empty() && self.retention() != "none")
    }

    fn milliseconds(
        &self,
        explicit: Option<u64>,
        variable: &str,
    ) -> Result<Option<u64>, PrepareError> {
        let Some(text) = explicit
            .map(|ms| ms.to_string())
            .or_else(|| self.env(variable))
        else {
            return Ok(None);
        };
        match text.trim().parse::<u64>() {
            Ok(ms) if ms <= i32::MAX as u64 => Ok(Some(ms)),
            _ => Err(PrepareError::Budget(variable.to_owned(), text)),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PrepareError {
    #[error("No API key for provider: {0}")]
    NoApiKey(String),
    #[error("Unsupported model API: {0}")]
    Unsupported(String),
    #[error("Failed to extract accountId from token")]
    AccountId,
    #[error("A stored reasoning item in the history is not valid JSON")]
    History,
    #[error("Model base URL must be http or https")]
    BaseUrl,
    #[error("Request header {0} is not a valid HTTP header")]
    Header(String),
    #[error("Invalid {0} budget: {1}")]
    Budget(String, String),
    #[error(
        "Context length exceeded: insufficient reply headroom ({available} tokens available; {needed} needed). Compact context before retrying."
    )]
    ContextFull { available: f64, needed: f64 },
}

/// Request headers, case-insensitive by name.
#[derive(Default)]
pub(crate) struct Headers(pub Vec<(String, String)>);

impl Headers {
    pub fn set(&mut self, name: &str, value: impl Into<String>) {
        self.remove(name);
        self.0.push((name.to_owned(), value.into()));
    }

    pub fn remove(&mut self, name: &str) {
        self.0.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
    }

    pub fn has(&self, name: &str) -> bool {
        self.0
            .iter()
            .any(|(key, value)| key.eq_ignore_ascii_case(name) && !value.trim().is_empty())
    }

    /// Applies a `{name: string | null}` object.
    pub fn merge(&mut self, source: Option<&Map<String, Value>>) {
        for (name, value) in source.into_iter().flatten() {
            match value.as_str() {
                Some(value) => self.set(name, value),
                None => self.remove(name),
            }
        }
    }
}

/// Which wire protocol a request speaks.
#[derive(Debug, Clone)]
pub(crate) enum Api {
    Completions,
    Codex,
}

/// A request ready to send. `body` may be rewritten before it is.
pub struct Request {
    pub url: String,
    pub body: Value,
    pub(crate) headers: Headers,
    pub(crate) model: Model,
    pub(crate) api: Api,
    pub(crate) max_retries: u32,
    pub(crate) max_retry_delay_ms: u64,
    /// Zero disables a budget.
    pub(crate) idle_ms: u64,
    pub(crate) first_event_ms: u64,
    pub(crate) response_timeout_ms: Option<u64>,
}

impl Request {
    /// The headers that will be sent, as `{name: value}`.
    pub fn header_map(&self) -> Map<String, Value> {
        let named = self.headers.0.iter();
        named
            .map(|(name, value)| (name.clone(), Value::String(value.clone())))
            .collect()
    }

    /// Applies `{name: string | null}` to the headers: a string sets one, `null` removes it.
    pub fn merge_headers(&mut self, changes: &Map<String, Value>) {
        self.headers.merge(Some(changes));
    }

    pub(crate) fn decoder(&self) -> Box<dyn Decode> {
        match self.api {
            Api::Completions => Box::new(completions::Stream::new(&self.model, &self.body)),
            Api::Codex => Box::new(codex::Stream::new(&self.model)),
        }
    }
}

/// Header names and values an API builder produced, with its URL and body.
pub(crate) struct Wire {
    pub url: String,
    pub body: Value,
    pub headers: Headers,
    pub api: Api,
}

/// The output budget: finite, and inside what the context window has left.
pub(crate) fn clamp_max_tokens(
    model: &Model,
    context: &Context,
    requested: Option<f64>,
) -> Result<f64, PrepareError> {
    const CEILING: f64 = 32768.0;
    let declared = model
        .max_tokens()
        .filter(|n| *n > 0.0)
        .map_or(CEILING, f64::floor);
    let requested = requested.map_or(declared, f64::floor);
    let ceiling = requested.min(declared).clamp(1.0, CEILING);
    let Some(window) = js::number(&model.0, "contextWindow").filter(|n| *n > 0.0) else {
        return Ok(ceiling);
    };
    let window = window.floor();
    let estimated = transform::estimate_tokens(context);
    let floor = 8192.0_f64.min(128.0_f64.max((window / 8.0).floor()));
    let reserve = floor.max((estimated * 0.05).ceil());
    let available = window - estimated - reserve;
    let needed = ceiling
        .min(1024.0)
        .min(128.0_f64.max((window / 16.0).floor()));
    if available < needed {
        return Err(PrepareError::ContextFull { available, needed });
    }
    Ok(ceiling.min(available))
}

/// Builds the request `streamSimple` would send.
pub fn prepare(
    model: &Model,
    context: &Context,
    options: &Options,
) -> Result<Request, PrepareError> {
    let wire = match model.api() {
        "openai-completions" => completions::prepare(model, context, options)?,
        "openai-codex-responses" => codex::prepare(model, context, options)?,
        other => return Err(PrepareError::Unsupported(other.to_owned())),
    };
    let url = reqwest::Url::parse(&wire.url);
    if !url.is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
        return Err(PrepareError::BaseUrl);
    }
    for (name, value) in &wire.headers.0 {
        let valid = reqwest::header::HeaderName::from_bytes(name.as_bytes()).is_ok()
            && reqwest::header::HeaderValue::from_str(value).is_ok();
        if !valid {
            return Err(PrepareError::Header(name.clone()));
        }
    }
    let idle_ms = options
        .milliseconds(options.timeout_ms, "PI_STREAM_IDLE_MS")?
        .unwrap_or(300_000);
    let first = options.milliseconds(options.first_event_timeout_ms, "PI_STREAM_FIRST_EVENT_MS")?;
    // APIs that hide reasoning may be silent for minutes while the model thinks.
    let streams_reasoning = model.api() == "openai-completions";
    let first_event_ms = match first {
        Some(0) => idle_ms,
        Some(ms) => idle_ms.min(ms),
        None if model.reasoning() && !streams_reasoning => idle_ms,
        None => idle_ms.min(120_000),
    };
    Ok(Request {
        url: wire.url,
        body: wire.body,
        headers: wire.headers,
        model: model.clone(),
        api: wire.api,
        max_retries: if options.retry_owner.as_deref() == Some("session") {
            0
        } else {
            options.max_retries
        },
        max_retry_delay_ms: match options.max_retry_delay_ms {
            Some(0) => i32::MAX as u64,
            other => other.unwrap_or(60_000),
        },
        idle_ms,
        first_event_ms: if idle_ms == 0 { 0 } else { first_event_ms },
        response_timeout_ms: options.timeout_ms.filter(|ms| *ms > 0),
    })
}
