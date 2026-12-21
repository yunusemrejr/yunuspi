//! Tells the extension host what the loop does, before the recorder saves or shows it.

use std::future::ready;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::json;
use yp_agent::{AgentEvent, BoxFuture, Listener, Signal};

use super::{State, lock};
use crate::port::HostPort;

pub struct Lifecycle {
    port: HostPort,
    state: Arc<State>,
    /// Turns begun since the run started, which `turn_start` and `turn_end` number from zero.
    turns: AtomicU64,
}

impl Lifecycle {
    pub fn new(port: HostPort, state: Arc<State>) -> Self {
        Self {
            port,
            state,
            turns: AtomicU64::new(0),
        }
    }
}

fn now_ms() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .map_or(0, |since| since.as_millis() as u64)
}

impl Listener for Lifecycle {
    /// A request is queued when it is made, so the order of events on the pipe is the order
    /// the loop publishes them; the loop then waits for the handlers' answer.
    fn on_event<'a>(
        &'a self,
        event: &'a AgentEvent,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<(), String>> {
        if !self.port.is_attached() {
            return Box::pin(ready(Ok(())));
        }
        let mut value = event.to_json();
        match event {
            // The stream does not wait for these.
            AgentEvent::MessageUpdate { .. } | AgentEvent::ToolExecutionUpdate { .. } => {
                self.port.notify("event", json!({ "event": value }));
                return Box::pin(ready(Ok(())));
            }
            AgentEvent::AgentStart => self.turns.store(0, Ordering::Relaxed),
            AgentEvent::TurnStart => {
                value["turnIndex"] = self.turns.fetch_add(1, Ordering::Relaxed).into();
                value["timestamp"] = now_ms().into();
            }
            AgentEvent::TurnEnd { .. } => {
                value["turnIndex"] = self.turns.load(Ordering::Relaxed).saturating_sub(1).into();
            }
            AgentEvent::MessageStart { message } if message["role"] == "user" => {
                let mut pending = lock(&self.state.pending_requests);
                let pos = pending
                    .iter()
                    .position(|(held, _)| Arc::ptr_eq(held, message))
                    .or_else(|| pending.iter().position(|(held, _)| **held == **message));
                if let Some(at) = pos {
                    let (_, request_id) = pending.remove(at);
                    value["requestId"] = request_id.into();
                }
            }
            AgentEvent::MessageEnd {
                provider_request: Some(request),
                ..
            } => {
                // As agent-session.js tells handlers which model the response was asked of.
                value["requestedModel"] = json!({
                    "provider": request.model["provider"],
                    "id": request.model["id"],
                    "baseUrl": request.model["baseUrl"],
                });
            }
            AgentEvent::AgentEnd { .. }
            | AgentEvent::MessageEnd { .. }
            | AgentEvent::MessageStart { .. }
            | AgentEvent::ToolExecutionStart { .. }
            | AgentEvent::ToolExecutionEnd { .. } => {}
            AgentEvent::ToolRunBegin { .. } | AgentEvent::ToolResultReady { .. } => {
                return Box::pin(ready(Ok(())));
            }
        }
        let kind = event.kind();
        let pending = self.port.emit(value);
        Box::pin(async move {
            pending
                .await
                .map(drop)
                .map_err(|error| format!("The extension host failed on {kind}: {error}"))
        })
    }
}
