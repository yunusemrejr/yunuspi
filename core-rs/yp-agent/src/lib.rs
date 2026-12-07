//! The agent loop and the stateful [`Agent`], behaving as `core/agent` does.
//!
//! The model is a [`ModelStream`] and a tool is a [`Tool`]; [`adapter`] connects `yp-ai`
//! and `yp-tools`. Retries and compaction belong to the layer above.

pub mod adapter;
mod agent;
mod event;
mod execute;
mod hooks;
mod message;
mod queue;
mod run;
mod signal;
mod stream;
mod tool;
mod validate;

pub use agent::{Agent, AgentError, AgentOptions, Listener};
pub use event::{AgentEvent, ProviderRequest};
pub use hooks::{AfterToolCall, Hooks, NextTurn, ToolCallContext, TurnContext, Verdict};
pub use message::{Message, message};
pub use queue::{CanDeliver, QueueMode};
pub use run::ToolExecution;
pub use signal::{Aborter, Signal, abort_pair};
pub use stream::{ModelStream, StreamEvent, StreamRequest};
pub use tool::{Tool, ToolDefinition, ToolFailure, Updates};
pub use validate::validate_arguments;

pub use futures_util::future::BoxFuture;
