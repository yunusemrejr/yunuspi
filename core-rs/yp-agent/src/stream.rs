//! The model call, and how the loop waits for it.

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::message::{Message, blank_assistant, message, stop_reason};
use crate::signal::Signal;
use crate::tool::Tool;

#[derive(Clone)]
pub struct StreamRequest {
    pub model: Value,
    pub reasoning: Option<String>,
    pub system_prompt: String,
    pub messages: Vec<Value>,
    pub tools: Vec<Arc<dyn Tool>>,
}

/// One `AssistantMessageEvent`: `event` without `partial`, and the message so far.
#[derive(Debug)]
pub struct StreamEvent {
    pub event: Value,
    pub partial: Value,
}

pub trait ModelStream: Send + Sync {
    /// Sends `start` and content events as they arrive and returns the final message.
    /// `done` and `error` are not sent. The loop drops this future on abort; stall
    /// budgets are the implementation's own.
    fn stream(
        &self,
        request: StreamRequest,
        signal: Signal,
        events: mpsc::UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>>;
}

/// A response that ended without the provider's final message: the last partial one, marked.
pub(crate) fn failed(model: &Value, partial: Option<&Message>, reason: &str, error: &str) -> Value {
    let mut failed = partial.map_or_else(|| blank_assistant(model), |held| Value::clone(held));
    if let Some(blocks) = failed["content"].as_array_mut() {
        for fields in blocks.iter_mut().filter_map(Value::as_object_mut) {
            fields.shift_remove("partialJson");
            fields.shift_remove("customInput");
        }
    }
    failed["stopReason"] = reason.into();
    failed["errorMessage"] = error.into();
    failed
}

pub(crate) fn settled(
    model: &Value,
    partial: Option<&Message>,
    result: Result<Value, String>,
) -> Message {
    message(match result {
        Ok(done) if !matches!(stop_reason(&done), "" | "pending") => done,
        Ok(_) => failed(
            model,
            partial,
            "error",
            "Provider stream ended without a final result",
        ),
        Err(error) => failed(model, partial, "error", &error),
    })
}
