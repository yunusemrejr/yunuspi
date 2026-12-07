//! `AgentEvent`, shaped as the JavaScript core emits it.

use serde_json::{Value, json};

use crate::message::{Message, values};

/// What a response was requested with, for a caller that sends it again.
#[derive(Debug, Clone)]
pub struct ProviderRequest {
    pub model: Value,
    pub reasoning: Option<String>,
}

#[derive(Debug, Clone)]
pub enum AgentEvent {
    AgentStart,
    AgentEnd {
        messages: Vec<Message>,
        aborted: bool,
    },
    TurnStart,
    TurnEnd {
        message: Message,
        tool_results: Vec<Message>,
    },
    MessageStart {
        message: Message,
    },
    MessageUpdate {
        /// The model's stream event, without its `partial`: that is `message`.
        event: Value,
        message: Message,
    },
    MessageEnd {
        message: Message,
        /// Set for a model response. It may hold model headers, so it is never serialised.
        provider_request: Option<ProviderRequest>,
    },
    ToolExecutionStart {
        id: String,
        name: String,
        args: Value,
    },
    ToolRunBegin {
        id: String,
        name: String,
    },
    ToolExecutionUpdate {
        id: String,
        name: String,
        args: Value,
        partial: Value,
    },
    ToolExecutionEnd {
        id: String,
        name: String,
        result: Value,
        is_error: bool,
    },
    /// A parallel call finished; its message is announced once the whole group has.
    ToolResultReady {
        message: Message,
    },
}

impl AgentEvent {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::AgentStart => "agent_start",
            Self::AgentEnd { .. } => "agent_end",
            Self::TurnStart => "turn_start",
            Self::TurnEnd { .. } => "turn_end",
            Self::MessageStart { .. } => "message_start",
            Self::MessageUpdate { .. } => "message_update",
            Self::MessageEnd { .. } => "message_end",
            Self::ToolExecutionStart { .. } => "tool_execution_start",
            Self::ToolRunBegin { .. } => "tool_run_begin",
            Self::ToolExecutionUpdate { .. } => "tool_execution_update",
            Self::ToolExecutionEnd { .. } => "tool_execution_end",
            Self::ToolResultReady { .. } => "tool_result_ready",
        }
    }

    pub fn to_json(&self) -> Value {
        let mut value = match self {
            Self::AgentStart | Self::TurnStart => json!({}),
            Self::AgentEnd { messages, aborted } => {
                let mut value = json!({ "messages": values(messages) });
                if *aborted {
                    value["aborted"] = true.into();
                }
                value
            }
            Self::TurnEnd {
                message,
                tool_results,
            } => json!({ "message": **message, "toolResults": values(tool_results) }),
            Self::MessageStart { message }
            | Self::MessageEnd { message, .. }
            | Self::ToolResultReady { message } => json!({ "message": **message }),
            Self::MessageUpdate { event, message } => {
                let mut event = event.clone();
                event["partial"] = Value::clone(message);
                json!({ "assistantMessageEvent": event, "message": **message })
            }
            Self::ToolExecutionStart { id, name, args } => {
                json!({ "toolCallId": id, "toolName": name, "args": args })
            }
            Self::ToolRunBegin { id, name } => json!({ "toolCallId": id, "toolName": name }),
            Self::ToolExecutionUpdate {
                id,
                name,
                args,
                partial,
            } => {
                json!({ "toolCallId": id, "toolName": name, "args": args, "partialResult": partial })
            }
            Self::ToolExecutionEnd {
                id,
                name,
                result,
                is_error,
            } => {
                json!({ "toolCallId": id, "toolName": name, "result": result, "isError": is_error })
            }
        };
        value["type"] = self.kind().into();
        value
    }
}
