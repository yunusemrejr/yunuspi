//! Messages, content blocks and usage, as in `core/ai/src/types.d.ts`.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

fn text<'a>(fields: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    fields.get(key)?.as_str()
}

/// A JSON object, borrowed from an entry or owned, with typed readers on top.
macro_rules! object_view {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name<'a>(Cow<'a, Map<String, Value>>);

        impl<'a> $name<'a> {
            pub fn new(fields: Map<String, Value>) -> Self {
                Self(Cow::Owned(fields))
            }

            pub fn borrowed(fields: &'a Map<String, Value>) -> Self {
                Self(Cow::Borrowed(fields))
            }

            pub fn fields(&self) -> &Map<String, Value> {
                &self.0
            }

            pub fn into_fields(self) -> Map<String, Value> {
                self.0.into_owned()
            }
        }
    };
}

object_view!(
    /// One conversation message.
    Message
);
object_view!(
    /// One element of a message's content array.
    ContentBlock
);
object_view!(
    /// Token counts and cost of one model response.
    Usage
);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role<'a> {
    User,
    Assistant,
    ToolResult,
    /// Roles the runtime adds, such as `custom` or `bashExecution`.
    Other(&'a str),
}

#[derive(Debug)]
pub enum Content<'a> {
    Text(&'a str),
    Blocks(Vec<ContentBlock<'a>>),
    /// Old and hand-edited files can hold `null` or no content.
    Missing,
}

#[derive(Debug, PartialEq)]
pub enum BlockKind<'a> {
    Text {
        text: &'a str,
    },
    Thinking {
        thinking: &'a str,
        redacted: bool,
    },
    Image {
        data: &'a str,
        mime_type: &'a str,
    },
    ToolCall {
        id: &'a str,
        name: &'a str,
        arguments: &'a Value,
    },
    Other,
}

impl Message<'_> {
    pub fn role(&self) -> Option<Role<'_>> {
        Some(match text(self.fields(), "role")? {
            "user" => Role::User,
            "assistant" => Role::Assistant,
            "toolResult" => Role::ToolResult,
            other => Role::Other(other),
        })
    }

    pub fn content(&self) -> Content<'_> {
        match self.fields().get("content") {
            Some(Value::String(text)) => Content::Text(text),
            Some(Value::Array(blocks)) => Content::Blocks(
                blocks
                    .iter()
                    .filter_map(Value::as_object)
                    .map(ContentBlock::borrowed)
                    .collect(),
            ),
            _ => Content::Missing,
        }
    }

    pub fn usage(&self) -> Option<Usage<'_>> {
        self.fields().get("usage")?.as_object().map(Usage::borrowed)
    }

    pub fn provider(&self) -> Option<&str> {
        text(self.fields(), "provider")
    }

    pub fn model(&self) -> Option<&str> {
        text(self.fields(), "model")
    }

    pub fn stop_reason(&self) -> Option<&str> {
        text(self.fields(), "stopReason")
    }

    pub fn tool_call_id(&self) -> Option<&str> {
        text(self.fields(), "toolCallId")
    }

    pub fn tool_name(&self) -> Option<&str> {
        text(self.fields(), "toolName")
    }

    pub fn is_error(&self) -> bool {
        self.fields().get("isError").and_then(Value::as_bool) == Some(true)
    }

    /// Milliseconds since the Unix epoch.
    pub fn timestamp(&self) -> Option<f64> {
        self.fields().get("timestamp")?.as_f64()
    }
}

impl ContentBlock<'_> {
    /// `Other` covers unknown types and blocks that miss a required field.
    pub fn kind(&self) -> BlockKind<'_> {
        let known = match text(self.fields(), "type") {
            Some("text") => text(self.fields(), "text").map(|text| BlockKind::Text { text }),
            Some("thinking") => {
                text(self.fields(), "thinking").map(|thinking| BlockKind::Thinking {
                    thinking,
                    redacted: self.fields().get("redacted").and_then(Value::as_bool) == Some(true),
                })
            }
            Some("image") => text(self.fields(), "data")
                .zip(text(self.fields(), "mimeType"))
                .map(|(data, mime_type)| BlockKind::Image { data, mime_type }),
            Some("toolCall") => match (
                text(self.fields(), "id"),
                text(self.fields(), "name"),
                self.fields().get("arguments"),
            ) {
                (Some(id), Some(name), Some(arguments)) => Some(BlockKind::ToolCall {
                    id,
                    name,
                    arguments,
                }),
                _ => None,
            },
            _ => None,
        };
        known.unwrap_or(BlockKind::Other)
    }
}

impl Usage<'_> {
    fn number(&self, key: &str) -> Option<f64> {
        self.fields().get(key)?.as_f64()
    }

    pub fn input(&self) -> Option<f64> {
        self.number("input")
    }

    pub fn output(&self) -> Option<f64> {
        self.number("output")
    }

    pub fn cache_read(&self) -> Option<f64> {
        self.number("cacheRead")
    }

    pub fn cache_write(&self) -> Option<f64> {
        self.number("cacheWrite")
    }

    pub fn total_tokens(&self) -> Option<f64> {
        self.number("totalTokens")
    }

    pub fn reasoning(&self) -> Option<f64> {
        self.number("reasoning")
    }

    pub fn total_cost(&self) -> Option<f64> {
        self.fields().get("cost")?.get("total")?.as_f64()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_readers_leave_unknown_fields_and_key_order_alone() {
        let line = concat!(
            r#"{"zeta":1,"role":"assistant","content":[{"type":"toolCall","extra":true,"id":"c1","name":"read","arguments":{"path":"a"}},"#,
            r#"{"type":"hologram","depth":2}],"usage":{"output":2,"input":1,"cost":{"total":0.25},"new":null},"provider":"p"}"#,
        );
        let message: Message = serde_json::from_str(line).unwrap();
        assert_eq!(message.role(), Some(Role::Assistant));
        let Content::Blocks(blocks) = message.content() else {
            panic!("expected blocks");
        };
        assert!(matches!(
            blocks[0].kind(),
            BlockKind::ToolCall { name: "read", .. }
        ));
        assert_eq!(blocks[1].kind(), BlockKind::Other);
        let usage = message.usage().unwrap();
        assert_eq!((usage.input(), usage.total_cost()), (Some(1.0), Some(0.25)));
        assert_eq!(serde_json::to_string(&message).unwrap(), line);
    }
}
