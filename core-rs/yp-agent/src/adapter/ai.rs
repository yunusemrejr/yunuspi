//! `yp-ai` as a [`ModelStream`].

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;
use yp_ai::{ApiKey, Client, Context, Model, Options, abort_pair, prepare};

use crate::signal::Signal;
use crate::stream::{ModelStream, StreamEvent, StreamRequest};

/// What a request is sent with besides its body.
#[derive(Default)]
pub struct Auth {
    /// Without a key the request goes out as it is and fails with the provider's own answer.
    pub api_key: Option<ApiKey>,
    /// Added to the model's headers.
    pub headers: Map<String, Value>,
    /// Replaces the model's base URL.
    pub base_url: Option<String>,
    /// The key belongs to a flat-rate plan: the response's cost is marked `subscription`.
    pub subscription: bool,
}

impl Auth {
    /// Puts the credentials on a request: the key and the headers on its options, the base URL
    /// on its model.
    pub fn apply(self, model: &mut Model, options: &mut Options) {
        if let Some(base_url) = self.base_url {
            model.0["baseUrl"] = base_url.into();
        }
        if self.api_key.is_some() {
            options.api_key = self.api_key;
        }
        options.headers.extend(self.headers);
    }
}

/// Asked for the model of every request because tokens expire. An error ends the response
/// with that message and sends nothing.
pub type Credentials =
    Arc<dyn Fn(&Value) -> BoxFuture<'static, Result<Auth, String>> + Send + Sync>;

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
    fn rewrite<'a>(
        &'a self,
        outgoing: Outgoing,
        signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Outgoing, String>>;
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
        signal: Signal,
        events: mpsc::UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async move {
            let auth = (self.credentials)(&request.model).await?;
            let mut model = Model(request.model);
            let mut options = self.options.clone();
            options.reasoning = request.reasoning;
            let subscription = auth.subscription;
            auth.apply(&mut model, &mut options);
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
                let changed = rewrite.rewrite(outgoing, &signal).await?;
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
            let mut message = outcome.message;
            if subscription && message["usage"]["cost"].is_object() {
                message["usage"]["cost"]["billing"] = "subscription".into();
            }
            Ok(message)
        })
    }
}
