//! `yp-ai` as a [`ModelStream`].

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;
use yp_ai::{ApiKey, Client, Context, Model, Options, abort_pair, prepare};

use crate::signal::Signal;
use crate::stream::{ModelStream, StreamEvent, StreamRequest};

/// The key for a provider, asked before every request because tokens expire.
pub type Credentials = Arc<dyn Fn(&str) -> Option<ApiKey> + Send + Sync>;

/// What a request is about to send.
pub struct Outgoing {
    /// The catalog model the request is for.
    pub model: Value,
    pub body: Value,
    /// `{name: value}`.
    pub headers: Map<String, Value>,
}

/// Lets the owner of the stream change a request after it is built and before it is sent.
pub trait Rewrite: Send + Sync {
    /// Gives back the body to send and header changes: a string sets a header, `null` removes
    /// it. An error ends the response with that message and sends nothing.
    fn rewrite<'a>(&'a self, outgoing: Outgoing) -> BoxFuture<'a, Result<Outgoing, String>>;
}

pub struct AiStream {
    pub client: Client,
    /// Everything but the key and the thinking level, which change between requests.
    pub options: Options,
    pub credentials: Credentials,
    /// Called for every request; `None` sends it as built.
    pub rewrite: Option<Arc<dyn Rewrite>>,
}

impl ModelStream for AiStream {
    fn stream(
        &self,
        request: StreamRequest,
        _signal: Signal,
        events: mpsc::UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async move {
            let model = Model(request.model);
            let mut options = self.options.clone();
            options.reasoning = request.reasoning;
            if let Some(key) = (self.credentials)(model.provider()) {
                options.api_key = Some(key);
            }
            let tools = request.tools.iter().map(|tool| {
                let definition = tool.definition();
                json!({
                    "name": definition.name,
                    "description": definition.description,
                    "parameters": definition.parameters,
                })
            });
            let context = Context {
                system_prompt: Some(request.system_prompt),
                messages: request.messages,
                tools: tools.collect(),
            };
            let mut prepared =
                prepare(&model, &context, &options).map_err(|error| error.to_string())?;
            if let Some(rewrite) = &self.rewrite {
                let outgoing = Outgoing {
                    model: model.0.clone(),
                    body: std::mem::take(&mut prepared.body),
                    headers: prepared.header_map(),
                };
                let changed = rewrite.rewrite(outgoing).await?;
                prepared.body = changed.body;
                prepared.merge_headers(&changed.headers);
            }
            // The loop cancels by dropping this future, which closes the connection.
            let (_aborter, abort) = abort_pair();
            let outcome = self
                .client
                .send(&prepared, abort, |event, partial| {
                    if matches!(
                        event,
                        yp_ai::Event::Done { .. } | yp_ai::Event::Error { .. }
                    ) {
                        return;
                    }
                    if let Ok(event) = serde_json::to_value(event) {
                        // A closed channel means the loop has stopped listening.
                        let _ = events.send(StreamEvent {
                            event,
                            partial: partial.clone(),
                        });
                    }
                })
                .await;
            Ok(outcome.message)
        })
    }
}
