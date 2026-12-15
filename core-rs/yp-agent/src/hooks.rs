//! Where the layer above steps into the loop. Every method has the plain default.

use std::sync::Arc;

use futures_util::future::{BoxFuture, ready};
use serde_json::Value;

use crate::agent::Agent;
use crate::message::{Message, role};
use crate::signal::Signal;
use crate::tool::Tool;

pub struct ToolCallContext<'a> {
    pub assistant: &'a Message,
    /// The call as the model made it.
    pub call: &'a Value,
}

/// What `before_tool_call` decided.
#[derive(Debug, Default)]
pub struct Verdict {
    pub block: bool,
    pub reason: Option<String>,
    pub terminate: bool,
}

/// Replacements for parts of a finished tool result.
#[derive(Debug, Default)]
pub struct AfterToolCall {
    pub content: Option<Value>,
    pub details: Option<Value>,
    pub usage: Option<Value>,
    pub terminate: Option<bool>,
    pub is_error: Option<bool>,
}

pub struct TurnContext<'a> {
    pub message: &'a Message,
    pub tool_results: &'a [Message],
    pub messages: &'a [Message],
    pub new_messages: &'a [Message],
}

/// Changes taking effect from the next request.
#[derive(Default)]
pub struct NextTurn {
    pub system_prompt: Option<String>,
    pub messages: Option<Vec<Message>>,
    pub tools: Option<Vec<Arc<dyn Tool>>>,
    pub model: Option<Value>,
    /// `off` turns reasoning off.
    pub thinking_level: Option<String>,
}

pub trait Hooks: Send + Sync {
    fn transform_context<'a>(
        &'a self,
        messages: Vec<Message>,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Vec<Message>, String>> {
        Box::pin(ready(Ok(messages)))
    }

    fn convert_to_llm<'a>(
        &'a self,
        messages: Vec<Message>,
    ) -> BoxFuture<'a, Result<Vec<Value>, String>> {
        let kept = messages
            .iter()
            .filter(|held| matches!(role(held), "user" | "assistant" | "toolResult"))
            .map(|held| Value::clone(held))
            .collect();
        Box::pin(ready(Ok(kept)))
    }

    /// What to tell a model that called a tool it was not offered, beyond that it was not found.
    fn unknown_tool(&self, _name: &str, _offered: &[&str]) -> Option<String> {
        None
    }

    /// May change `args`; they run as changed. An error keeps the tool from running.
    fn before_tool_call<'a>(
        &'a self,
        _context: ToolCallContext<'a>,
        _args: &'a mut Value,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Verdict, String>> {
        Box::pin(ready(Ok(Verdict::default())))
    }

    fn after_tool_call<'a>(
        &'a self,
        _context: ToolCallContext<'a>,
        _args: &'a Value,
        _result: &'a Value,
        _is_error: bool,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<AfterToolCall, String>> {
        Box::pin(ready(Ok(AfterToolCall::default())))
    }

    fn should_stop_after_turn<'a>(
        &'a self,
        _turn: TurnContext<'a>,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(ready(Ok(false)))
    }

    fn prepare_next_turn<'a>(
        &'a self,
        _turn: TurnContext<'a>,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<NextTurn, String>> {
        Box::pin(ready(Ok(NextTurn::default())))
    }

    /// Whether a prompt or queued message is still wanted.
    fn can_deliver(&self, _message: &Value, _signal: &Signal) -> bool {
        true
    }

    /// Called before appended messages are taken, so a caller can append the ones it held to
    /// `agent`.
    fn flush_deferred_messages(&self, _agent: &Agent) {}
}
