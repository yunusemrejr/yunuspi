//! A tool the model can call.

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::signal::Signal;

#[derive(Debug, Clone, Default)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    /// JSON Schema.
    pub parameters: Value,
    /// Runs alone: a barrier among parallel calls. Calls before it have finished when it
    /// starts and calls after it wait for it; consecutive tools without the flag overlap.
    pub sequential: bool,
    /// The schema was built with TypeBox, whose value conversion also applies.
    pub typebox: bool,
}

#[derive(Debug, Clone)]
pub struct ToolFailure {
    pub message: String,
    pub details: Option<Value>,
}

/// Where a running tool reports partial results.
#[derive(Clone)]
pub struct Updates(pub(crate) mpsc::UnboundedSender<Value>);

impl Updates {
    /// Ignored once the call has finished.
    pub fn send(&self, partial: Value) {
        // A closed channel means the call is over, which is when updates stop counting.
        let _ = self.0.send(partial);
    }
}

pub trait Tool: Send + Sync {
    fn definition(&self) -> &ToolDefinition;

    /// Rewrites the model's arguments before they are validated.
    fn prepare_arguments<'a>(
        &'a self,
        args: Value,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(std::future::ready(Ok(args)))
    }

    /// The result is a tool result object: `content`, `details` and optionally `usage`,
    /// `terminate`, `addedToolNames` and `isError`.
    fn execute<'a>(
        &'a self,
        call_id: &'a str,
        args: Value,
        signal: Signal,
        updates: Updates,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>>;
}
