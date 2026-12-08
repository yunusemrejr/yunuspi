//! One model response: request building, SSE decoding, retries and timeouts.
//!
//! [`prepare`] is the JavaScript `streamSimple`: it turns a model, a context and options
//! into a [`Request`] whose `body` a caller may still rewrite. [`Client::send`] runs it,
//! reports [`Event`]s in order and returns the assistant message.

mod client;
mod codex;
mod completions;
mod event;
mod js;
mod partial_json;
mod pricing;
mod request;
mod sse;
mod transform;
mod turn;

pub use client::{Abort, Aborter, Client, Outcome, ResponseInfo, abort_pair};
pub use event::Event;
pub use partial_json::parse_streaming_json;
pub use request::{ApiKey, Context, LEVELS, Model, Options, PrepareError, Request, prepare};
