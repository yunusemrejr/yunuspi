//! The assistant message being built, and what each API contributes to building it.

use serde_json::{Map, Value, json};
use tokio::time::Instant;

use crate::event::Event;
use crate::js;
use crate::sse::Frame;

pub(crate) type Sink<'a> = dyn FnMut(&Event, &Value) + Send + 'a;

pub(crate) struct Turn<'a, 'b> {
    pub message: Value,
    sink: &'a mut Sink<'b>,
    /// When the last content event was emitted; `start` does not count.
    pub progressed: Option<Instant>,
}

impl<'a, 'b> Turn<'a, 'b> {
    pub fn new(message: Value, sink: &'a mut Sink<'b>) -> Self {
        Self {
            message,
            sink,
            progressed: None,
        }
    }

    pub fn emit(&mut self, event: Event) {
        if !matches!(event, Event::Start) {
            self.progressed = Some(Instant::now());
        }
        (self.sink)(&event, &self.message);
    }

    pub fn content(&self) -> &[Value] {
        js::blocks(&self.message)
    }

    pub fn has_tool_call(&self) -> bool {
        self.content()
            .iter()
            .any(|b| js::text(b, "type") == "toolCall")
    }

    /// Adds a content block and returns its index.
    pub fn push(&mut self, block: Value) -> usize {
        match self.message["content"].as_array_mut() {
            Some(content) => {
                content.push(block);
                content.len() - 1
            }
            None => {
                self.message["content"] = json!([block]);
                0
            }
        }
    }

    /// A block this decoder pushed earlier.
    pub fn block(&mut self, index: usize) -> &mut Value {
        &mut self.message["content"][index]
    }

    pub fn stop_reason(&self) -> &str {
        js::text(&self.message, "stopReason")
    }
}

#[derive(Debug, Default)]
pub(crate) struct Rejection {
    pub headers: Vec<(String, String)>,
    /// What a refused retry wait adds to its message.
    pub provider_error: String,
}

/// Why a response could not be completed.
#[derive(Debug, Default)]
pub(crate) struct Failure {
    pub message: String,
    /// Whether the request may be sent again.
    pub retryable: bool,
    /// What the retry rules need from a rejected response.
    pub rejection: Option<Box<Rejection>>,
    /// `providerRetry` advice kept on the message for the agent loop.
    pub retry: Map<String, Value>,
    /// The caller aborted or the stream stalled: the partial message stays as it is.
    pub cut: bool,
}

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            ..Self::default()
        }
    }

    pub fn cut(message: impl Into<String>) -> Self {
        Self {
            cut: true,
            ..Self::new(message)
        }
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Flow {
    More,
    Done,
}

/// One API's reading of its event stream.
pub(crate) trait Decode: Send {
    fn frame(&mut self, turn: &mut Turn, frame: Frame) -> Result<Flow, Failure>;

    /// The body ended.
    fn finish(&mut self, turn: &mut Turn) -> Result<(), Failure>;

    /// The body broke off. `pending` says an event was cut in half.
    fn interrupted(&mut self, _turn: &mut Turn, _pending: bool) -> Result<(), Failure> {
        let mut failure = Failure::new("terminated");
        failure
            .retry
            .insert("responseBodyInterrupted".to_owned(), true.into());
        Err(failure)
    }

    /// Last changes to the message before it is reported as failed.
    fn abandon(&mut self, _turn: &mut Turn, _failure: &Failure) {}
}
