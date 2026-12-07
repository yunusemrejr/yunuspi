//! Messages as JSON, shared by identity so that an appended one can be found again.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

pub type Message = Arc<Value>;

pub fn message(value: Value) -> Message {
    Arc::new(value)
}

pub(crate) fn role(message: &Value) -> &str {
    message["role"].as_str().unwrap_or_default()
}

pub(crate) fn stop_reason(message: &Value) -> &str {
    message["stopReason"].as_str().unwrap_or_default()
}

pub(crate) fn contains(messages: &[Message], wanted: &Message) -> bool {
    messages.iter().any(|held| Arc::ptr_eq(held, wanted))
}

pub(crate) fn values(messages: &[Message]) -> Value {
    messages.iter().map(|held| Value::clone(held)).collect()
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

pub(crate) fn empty_usage() -> Value {
    json!({
        "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 },
    })
}

/// An assistant message with no content yet, carrying the model's identity.
pub(crate) fn blank_assistant(model: &Value) -> Value {
    json!({
        "role": "assistant", "content": [], "api": model["api"], "provider": model["provider"],
        "model": model["id"], "usage": empty_usage(), "timestamp": now_ms(),
    })
}
