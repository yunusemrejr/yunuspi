//! What the loop asks of the session.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;
use yp_agent::adapter::AiStream;
use yp_agent::{BoxFuture, Hooks, Message, ModelStream, Signal, StreamEvent, StreamRequest};
use yp_policy::compaction::is_flat_plan;

use super::record::protocol;
use super::{Runtime, State, lock, text};
use crate::config::Config;

/// Marks each response with how it is paid for, as the JavaScript core does.
pub struct Billed {
    pub stream: AiStream,
    pub agent_dir: PathBuf,
}

impl ModelStream for Billed {
    fn stream(
        &self,
        request: StreamRequest,
        signal: Signal,
        events: UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        let provider = text(&request.model, "provider");
        let flat = is_flat_plan(&provider) || Config::uses_oauth(&self.agent_dir, &provider);
        let billing = if flat { "subscription" } else { "metered" };
        Box::pin(async move {
            let mut response = self.stream.stream(request, signal, events).await?;
            if response["usage"]["cost"].is_object() {
                response["usage"]["cost"]["billing"] = billing.into();
            }
            Ok(response)
        })
    }
}

pub struct SessionHooks;

impl Hooks for SessionHooks {
    fn convert_to_llm<'a>(
        &'a self,
        messages: Vec<Message>,
    ) -> BoxFuture<'a, Result<Vec<Value>, String>> {
        let held: Vec<_> = messages.iter().map(|message| protocol(message)).collect();
        let converted = yp_policy::compaction::convert_to_llm(&held)
            .into_iter()
            .map(|message| Value::Object(message.into_fields()))
            .collect();
        Box::pin(std::future::ready(Ok(converted)))
    }
}

/// What a tool is told about the session, read at each call.
pub fn tool_context(
    runtime: &Arc<Runtime>,
    state: &Arc<State>,
) -> impl Fn() -> yp_tools::Context + Send + Sync + 'static {
    let (runtime, state) = (runtime.clone(), state.clone());
    move || {
        let config = &runtime.config;
        let mut context = yp_tools::Context::new(&runtime.cwd, &config.agent_dir);
        let setting = |key: &str| config.settings[key].as_str().map(str::to_owned);
        context.shell_path = setting("shellPath");
        context.command_prefix = setting("shellCommandPrefix");
        context.resize_images = config.settings["images"]["autoResize"]
            .as_bool()
            .unwrap_or(true);
        let model = lock(&state.model).clone();
        context.model = Some(yp_tools::Model {
            provider: text(&model, "provider"),
            id: text(&model, "id"),
            images: model["input"]
                .as_array()
                .is_some_and(|kinds| kinds.iter().any(|kind| kind == "image")),
        });
        let store = lock(&state.store);
        context.session = Some(yp_tools::Session {
            id: store.session_id().to_owned(),
            file: Some(store.path().display().to_string()),
            thinking_level: Some(lock(&state.thinking).clone()),
        });
        context
    }
}
