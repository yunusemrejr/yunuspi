//! The model catalog, the keys and the non-native streams of the extension host. With a host
//! attached the host's catalog replaces `models.json`, a request's key comes from the host's
//! `auth`, and a model whose wire format `yp-ai` does not speak streams through `stream`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use serde_json::{Map, Value, json};
use tokio::sync::mpsc::{self, UnboundedSender};
use yp_agent::adapter::{AiStream, Auth, Credentials};
use yp_agent::{BoxFuture, ModelStream, Signal, StreamEvent, StreamRequest};
use yp_ai::ApiKey;
use yp_protocol::NewEntry;

use super::{Runtime, Session, lock, text, thinking_for};
use crate::args::{Mode, offline_env};
use crate::config::{Config, SUPPORTED_APIS, matching, not_found};
use crate::port::HostPort;

/// The models the host listed, and the ones among them with credentials.
pub struct Catalog {
    models: Vec<Value>,
    available: HashSet<(String, String)>,
}

impl Catalog {
    fn from_answer(answer: &Value) -> Result<Self, String> {
        let models = answer["models"]
            .as_array()
            .ok_or("The extension host's model list is not an array")?
            .clone();
        let available = answer["available"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|model| (text(model, "provider"), text(model, "id")))
            .collect();
        Ok(Self { models, available })
    }

    fn is_available(&self, model: &Value) -> bool {
        self.available
            .contains(&(text(model, "provider"), text(model, "id")))
    }

    pub fn available(&self) -> Vec<Value> {
        let usable = self.models.iter().filter(|model| self.is_available(model));
        usable.cloned().collect()
    }

    /// The named model; with a part left out, the first match with credentials, else the first.
    fn find(&self, provider: Option<&str>, id: Option<&str>) -> Option<&Value> {
        let matches = matching(&self.models, provider, id);
        let first = *matches.first()?;
        let usable = matches
            .into_iter()
            .find(|model| model["refused"].is_null() && self.is_available(model));
        Some(usable.unwrap_or(first))
    }
}

/// How far the host goes to list the models.
#[derive(Clone, Copy)]
pub enum Refresh {
    /// What it has.
    Cached,
    /// The lists another process saved, read again; no network.
    Stored,
    /// From the network, each provider by its own freshness rules.
    Stale,
    /// From the network, every provider asked again: the user's "Refresh catalogs".
    Forced,
}

/// What a network refresh left: the providers that failed, as `{ provider, message }`, and whether
/// the host gave up waiting.
#[derive(Default)]
pub struct RefreshPass {
    pub failures: Vec<Value>,
    pub aborted: bool,
}

/// Stands in for the model until the host's catalog has been read: it keeps the provider and
/// id that were asked for and offers every thinking level, so the wanted level survives.
fn pending_model(provider: Option<&str>, id: Option<&str>) -> Value {
    let id = id.unwrap_or_default();
    json!({
        "id": id, "name": id, "api": "pending", "provider": provider.unwrap_or_default(),
        "baseUrl": "", "reasoning": true, "input": ["text"],
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
        "contextWindow": 128_000, "maxTokens": 16_384,
        // Without an entry these three count as unsupported and would be clamped away.
        "thinkingLevelMap": { "xhigh": "xhigh", "max": "max", "ultra": "ultra" },
    })
}

pub fn is_pending(model: &Value) -> bool {
    model["api"] == "pending"
}

impl Runtime {
    /// Asks the host for the model catalog and keeps it; `refresh` says whether the host fetches first.
    async fn load_catalog(&self, refresh: Refresh) -> Result<RefreshPass, String> {
        if !self.port.is_attached() {
            return Ok(RefreshPass::default());
        }
        let params = match refresh {
            Refresh::Cached => json!({ "refresh": false }),
            Refresh::Stored => json!({ "refresh": false, "reread": true }),
            Refresh::Stale => json!({ "refresh": true }),
            Refresh::Forced => json!({ "refresh": true, "force": true }),
        };
        let generation = self.catalog_requests.fetch_add(1, Ordering::SeqCst) + 1;
        let answer = self
            .port
            .request("models", params)
            .await
            .map_err(|error| format!("The extension host could not list models: {error}"))?;
        for error in answer["errors"].as_array().into_iter().flatten() {
            eprintln!("Models: {}", error.as_str().unwrap_or_default());
        }
        let catalog = Catalog::from_answer(&answer)?;
        // A reply that comes after a newer request's reply is older news and must not replace it.
        let mut held = lock(&self.catalog);
        if generation > self.catalog_generation.load(Ordering::SeqCst) {
            self.catalog_generation.store(generation, Ordering::SeqCst);
            *held = Some(catalog);
        }
        drop(held);
        Ok(RefreshPass {
            failures: answer["failures"].as_array().cloned().unwrap_or_default(),
            aborted: answer["aborted"] == true,
        })
    }

    /// The model of the host's catalog once it is loaded, else of `models.json`.
    pub(super) fn find_model(
        &self,
        provider: Option<&str>,
        id: Option<&str>,
    ) -> Result<Value, String> {
        match &*lock(&self.catalog) {
            None => self.config.model(provider, id),
            Some(catalog) => {
                let model = catalog
                    .find(provider, id)
                    .ok_or_else(|| not_found(provider, id))?;
                // The host marks the routes the JavaScript core refuses to select.
                match model["refused"].as_str() {
                    Some(reason) => Err(format!(
                        "Model {}/{} is refused: {reason}.",
                        text(model, "provider"),
                        text(model, "id")
                    )),
                    None => Ok(model.clone()),
                }
            }
        }
    }

    /// The model a session starts with. Before the host's catalog has been read, a model only
    /// the host knows is held as pending.
    pub(super) fn start_model(
        &self,
        provider: Option<&str>,
        id: Option<&str>,
    ) -> Result<Value, String> {
        match self.find_model(provider, id) {
            Err(_) if !self.args.no_extensions && lock(&self.catalog).is_none() => {
                Ok(pending_model(provider, id))
            }
            found => found,
        }
    }
}

/// Key, headers and base URL for a request, from the host.
pub(super) fn host_auth(
    port: &HostPort,
    model: &Value,
) -> BoxFuture<'static, Result<Auth, String>> {
    let reply = port.request(
        "auth",
        json!({ "provider": model["provider"], "modelId": model["id"] }),
    );
    Box::pin(async move {
        let answer = reply.await.map_err(|error| {
            format!("The extension host could not provide credentials: {error}")
        })?;
        if answer["ok"] != true {
            let error = answer["error"].as_str();
            return Err(error
                .unwrap_or("The host has no credentials for this model")
                .to_owned());
        }
        Ok(Auth {
            api_key: answer["apiKey"].as_str().map(ApiKey::new),
            headers: answer["headers"].as_object().cloned().unwrap_or_default(),
            base_url: answer["baseUrl"].as_str().map(str::to_owned),
            subscription: answer["subscription"] == true,
        })
    })
}

/// Where a request's credentials come from: the host when one is attached (asked every time,
/// because it refreshes tokens), else `auth.json` and `models.json`.
pub fn credentials(
    port: HostPort,
    keys: HashMap<String, String>,
    agent_dir: PathBuf,
) -> Credentials {
    Arc::new(move |model| {
        if port.is_attached() {
            return host_auth(&port, model);
        }
        let provider = model["provider"].as_str().unwrap_or_default();
        let fallback = keys.get(provider).map(String::as_str);
        // A missing key surfaces as the request's own failure, with this reason.
        let api_key = Config::api_key(&agent_dir, provider, fallback)
            .inspect_err(|error| eprintln!("{error}"))
            .ok();
        Box::pin(std::future::ready(Ok(Auth {
            api_key,
            ..Auth::default()
        })))
    })
}

/// The native stream for the wire formats `yp-ai` speaks, the host's `stream` for the rest.
pub struct Routed {
    pub native: AiStream,
    pub port: HostPort,
    pub session_id: String,
}

impl ModelStream for Routed {
    fn stream(
        &self,
        request: StreamRequest,
        signal: Signal,
        events: UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        if !is_delegated(&self.port, &request.model) {
            return self.native.stream(request, signal, events);
        }
        Box::pin(self.delegate(request, events))
    }
}

/// Whether the host streams for the model: one is attached and the core does not speak the
/// model's wire format.
pub(super) fn is_delegated(port: &HostPort, model: &Value) -> bool {
    port.is_attached() && !SUPPORTED_APIS.contains(&text(model, "api").as_str())
}

/// The options every request of the session carries.
pub(super) fn request_options(session_id: &str, reasoning: Option<&str>) -> Map<String, Value> {
    let mut options = Map::new();
    options.insert("sessionId".to_owned(), json!(session_id));
    options.insert("retryOwner".to_owned(), json!("session"));
    if let Some(level) = reasoning {
        options.insert("reasoning".to_owned(), json!(level));
    }
    options
}

/// The `stream` request for one model call.
fn stream_params(
    model: &Value,
    system_prompt: &str,
    messages: &[Value],
    tools: &[Value],
    options: Map<String, Value>,
) -> Value {
    json!({
        "model": model,
        "context": { "systemPrompt": system_prompt, "messages": messages, "tools": tools },
        "options": options,
    })
}

/// One call with no tools, through the host's `stream`: its final message. Nobody listens to
/// the events, and the host's sends to the closed channel are dropped. Dropping the future
/// cancels the request on the host.
pub(super) fn complete(
    port: &HostPort,
    model: &Value,
    system_prompt: &str,
    messages: &[Value],
    options: Map<String, Value>,
) -> impl Future<Output = Result<Value, String>> + Send + use<> {
    let params = stream_params(model, system_prompt, messages, &[], options);
    let (events, _) = mpsc::unbounded_channel();
    port.stream(params, events)
}

impl Routed {
    /// The host runs the provider hooks for these requests, so the core's own are not applied.
    async fn delegate(
        &self,
        request: StreamRequest,
        events: UnboundedSender<StreamEvent>,
    ) -> Result<Value, String> {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|tool| {
                let definition = tool.definition();
                json!({
                    "name": definition.name,
                    "description": definition.description,
                    "parameters": definition.parameters,
                })
            })
            .collect();
        let options = request_options(&self.session_id, request.reasoning.as_deref());
        let params = stream_params(
            &request.model,
            &request.system_prompt,
            &request.messages,
            &tools,
            options,
        );
        let (send, mut receive) = mpsc::unbounded_channel();
        // Dropping the request, as the loop does on abort, tells the host to abort it.
        let mut reply = std::pin::pin!(self.port.stream(params, send));
        let relay = |mut event: Value| {
            let kind = event["type"].as_str().unwrap_or_default();
            // The loop builds the end of the response from the answer.
            if matches!(kind, "done" | "error") {
                return;
            }
            let partial = event
                .as_object_mut()
                .and_then(|fields| fields.remove("partial"))
                .unwrap_or(Value::Null);
            // A closed channel means the loop has stopped listening.
            let _ = events.send(StreamEvent { event, partial });
        };
        let answer = loop {
            tokio::select! {
                biased;
                Some(event) = receive.recv() => relay(event),
                answer = &mut reply => break answer,
            }
        };
        while let Ok(event) = receive.try_recv() {
            relay(event);
        }
        answer
    }
}

impl Session {
    /// Fails when the host has no credentials for the model.
    pub(super) async fn check_host_credentials(&self, model: &Value) -> Result<(), String> {
        host_auth(&self.runtime.port, model).await.map(drop)
    }

    /// Asks the host for the model catalog and keeps it.
    pub async fn refresh_catalog(&self, refresh: Refresh) -> Result<RefreshPass, String> {
        self.runtime.load_catalog(refresh).await
    }

    /// `--offline` or `PI_OFFLINE`: model catalogs are not fetched from the network.
    pub fn offline(&self) -> bool {
        self.runtime.args.host.offline || offline_env()
    }

    /// One network refresh behind the catalog read at start, for a front end that stays open: the
    /// providers decide from their own freshness rules whether to fetch (as the JavaScript core's
    /// rpc mode does), and what the host then lists replaces the catalog. Nothing waits for it, and
    /// a failure is only logged.
    pub(super) fn refresh_catalog_in_background(&self) {
        if self.runtime.args.mode != Mode::Rpc || self.offline() {
            return;
        }
        let runtime = Arc::clone(&self.runtime);
        let task = tokio::task::spawn_local(async move {
            if let Err(error) = runtime.load_catalog(Refresh::Stale).await {
                eprintln!("{error}");
            }
        });
        *lock(&self.runtime.catalog_task) = Some(task.abort_handle());
    }

    /// Ends the background refresh, which a host that never answers would keep waiting for.
    pub fn stop_catalog_refresh(&self) {
        if let Some(task) = lock(&self.runtime.catalog_task).take() {
            task.abort();
        }
    }

    /// Reads the catalog at start and settles the model the session began with against it: a
    /// model only the host knows replaces the pending one, and a new session records it.
    pub(super) async fn start_catalog(&self) -> Result<(), String> {
        self.refresh_catalog(Refresh::Cached).await?;
        let current = lock(&self.state.model).clone();
        let (provider, id) = (text(&current, "provider"), text(&current, "id"));
        fn named(name: &str) -> Option<&str> {
            (!name.is_empty()).then_some(name)
        }
        let model = self.runtime.find_model(named(&provider), named(&id))?;
        let level = thinking_for(&model, Some(lock(&self.state.thinking).clone()));
        let recorded = lock(&self.state.store)
            .branch(None)
            .map_err(|error| error.to_string())?
            .iter()
            .any(|entry| {
                entry
                    .fields()
                    .get("type")
                    .is_some_and(|kind| kind == "model_change")
            });
        if is_pending(&current) && !recorded {
            // A new session got no model entries while the model was unknown.
            self.state.append(NewEntry::ModelChange {
                provider: text(&model, "provider"),
                model_id: text(&model, "id"),
            })?;
            self.state.append(NewEntry::ThinkingLevelChange {
                thinking_level: level.clone(),
            })?;
        }
        let changed = model != current || level != *lock(&self.state.thinking);
        self.agent.set_model(model.clone());
        self.agent.set_thinking_level(level.clone());
        *lock(&self.state.model) = model;
        *lock(&self.state.thinking) = level;
        if changed {
            self.state.announce_state();
        }
        Ok(())
    }
}
