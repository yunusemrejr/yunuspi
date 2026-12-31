//! One conversation: the agent, its session file, and the work around a run that is not
//! part of the loop (saving, retries and compaction).

mod actions;
mod compaction;
mod desktop_queue;
mod export;
mod fallback;
mod hooks;
mod host_models;
mod host_tools;
mod lifecycle;
mod queries;
mod record;
mod run;
mod unknown_tool;
mod user_bash;

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::{Value, json};
use yp_agent::adapter::{AiStream, builtin_tools};
use yp_agent::{Agent, AgentOptions, Message, QueueMode, message};
use yp_ai::{Client, Model, Options};
use yp_policy::compaction::{CompactionSettings, context_messages};
use yp_policy::retry::RetryPolicy;
use yp_protocol::NewEntry;
use yp_session::{CreateOptions, SessionStore};

use crate::args::Args;
use crate::config::{Config, split_level};
use crate::host;
use crate::port::HostPort;
use crate::prompt::{ensure_owner_rule, system_prompt};
use actions::{Busy, Compacting, Run};
pub use actions::{Origin, Routed};
use desktop_queue::DesktopQueue;
pub use host_models::Refresh;
pub use host_tools::ToolRoutes;
use host_tools::{Toolbox, host_tools};
use record::Recorder;
pub use record::Report;

const TOOLS: [&str; 4] = ["bash", "edit", "read", "write"];

/// What the recorder, the hooks and the front end share.
pub struct State {
    store: Mutex<SessionStore>,
    model: Mutex<Value>,
    thinking: Mutex<String>,
    /// The first failure to save; the front end reports it and the run stops.
    save_error: Mutex<Option<String>>,
    /// Where entries and state changes are copied to the extension host.
    port: HostPort,
    /// The first time the extension host failed to answer a hook: the run ends with it.
    host_error: Mutex<Option<String>>,
    /// The tools the model is offered, by name.
    active_tools: Mutex<Vec<String>>,
    /// Every tool the session has, offered or not.
    registered_tools: Mutex<Vec<String>>,
    /// What the model last saw of each file.
    seen: yp_tools::Seen,
    /// The system prompt before any extension changed it for one run.
    base_prompt: Mutex<String>,
    /// The last prompt extensions built in `before_agent_start` and the base it was built from.
    /// A run the harness starts itself skips that hook and sends this one again, so the system
    /// prompt stays byte-identical and the provider's prefix cache still hits.
    carried_prompt: Mutex<Option<CarriedPrompt>>,
    /// `bashExecution` messages of commands the user ran during a run, saved when it ends.
    pending_bash: Mutex<Vec<Value>>,
    /// The user commands in progress, so `abort_bash` can stop them.
    bash_aborts: Mutex<Vec<(u64, yp_tools::Abort)>>,
    /// Active background runs and host-initiated compactions, so `abort` stops all of them.
    background_aborts: Mutex<Vec<(u64, yp_agent::Aborter)>>,
    /// Host `requestId` values awaiting `message_start`, correlated by routed `Message`.
    pending_requests: Mutex<Vec<(Message, String)>>,
    /// The desktop app's queued messages, which a close saves.
    desktop_queue: Mutex<DesktopQueue>,
    /// Whether the session has a file, so queued messages can be saved beside it.
    persisted: bool,
}

struct CarriedPrompt {
    base: String,
    prompt: String,
}

impl State {
    /// The system prompt for the next request: the carried extension prompt while the base it
    /// was built from is still the base; when the tool set changed the base since, the carried
    /// additions follow it if they were pure appends; otherwise the base itself.
    fn effective_prompt(&self) -> String {
        let base = lock(&self.base_prompt).clone();
        let prompt = match &*lock(&self.carried_prompt) {
            Some(carried) if carried.base == base => carried.prompt.clone(),
            Some(carried) if carried.prompt.starts_with(&carried.base) => {
                format!("{base}{}", &carried.prompt[carried.base.len()..])
            }
            _ => base,
        };
        ensure_owner_rule(&prompt)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Each holder leaves the value whole, so a panic elsewhere does not spoil it.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl State {
    /// The single place an entry is written; the host's copy hears of it before anything that
    /// follows is queued.
    fn append(&self, entry: NewEntry) -> Result<(), String> {
        self.append_delivered(entry, None)
    }

    /// Like `append`; `delivery` names the held message the entry is, so the extension that
    /// held it is told it was accepted.
    fn append_delivered(&self, entry: NewEntry, delivery: Option<&Value>) -> Result<(), String> {
        self.append_saved(entry, delivery).map(drop)
    }

    /// Like `append_delivered`; returns the entry as written, for the events that carry it. Only
    /// a session with a host reports it.
    fn append_saved(
        &self,
        entry: NewEntry,
        delivery: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        let written = self.write(entry)?;
        if let Some(entry) = &written {
            let mut notice = json!({ "entry": entry });
            if let Some(delivery) = delivery {
                notice["deliveryId"] = delivery.clone();
            }
            self.port.notify("entry", notice);
        }
        Ok(written)
    }

    /// Notes that the host failed to answer `what`, so the run in progress ends with an error.
    fn host_failed(&self, what: &str, error: &str) -> String {
        let reason = format!("The extension host failed on {what}: {error}");
        lock(&self.host_error).get_or_insert_with(|| reason.clone());
        reason
    }

    /// Writes without telling the host, for a session whose first notice carries its entries.
    /// Returns the entry as written when a host is attached to want it.
    fn write(&self, entry: NewEntry) -> Result<Option<Value>, String> {
        let mut store = lock(&self.store);
        let id = store.append(entry).map_err(|error| {
            let error = error.to_string();
            lock(&self.save_error).get_or_insert(error.clone());
            error
        })?;
        Ok(self.port.is_attached().then(|| {
            let fields = store.entry(&id).map(|entry| entry.fields().clone());
            Value::Object(fields.unwrap_or_default())
        }))
    }

    /// Tells the host the model and thinking level now in use.
    fn announce_state(&self) {
        let (model, thinking) = (lock(&self.model).clone(), lock(&self.thinking).clone());
        self.port.notify(
            "state",
            json!({
                "model": model,
                "thinkingLevel": thinking,
                "activeTools": *lock(&self.active_tools),
            }),
        );
    }

    /// The transcript the model sees for the current branch.
    fn context(&self) -> Result<Vec<Message>, String> {
        let store = lock(&self.store);
        let branch = store.branch(None).map_err(|error| error.to_string())?;
        let branch: Vec<_> = branch.into_iter().cloned().collect();
        let messages = context_messages(&branch)
            .map_err(|_| "The session file has a cycle in its history".to_owned())?;
        Ok(messages
            .into_iter()
            .map(|held| message(Value::Object(held.into_fields())))
            .collect())
    }
}

struct Runtime {
    config: Config,
    cwd: PathBuf,
    client: Client,
    /// The command line, which a new session starts from again.
    args: Args,
    /// Shared by every session of the run, so a renewed one keeps the host.
    port: HostPort,
    /// Where the host's `tool_update` notices go.
    routes: ToolRoutes,
    /// The host's model catalog; `None` until it has been read (and always without a host).
    catalog: Mutex<Option<host_models::Catalog>>,
    /// Counts the catalog requests; a reply is kept only if its request is newer than the one kept.
    catalog_requests: AtomicU64,
    /// The generation of the request whose reply the catalog holds; changed under the catalog lock.
    catalog_generation: AtomicU64,
    /// The background catalog refresh, which the end of the run stops.
    catalog_task: Mutex<Option<tokio::task::AbortHandle>>,
}

pub struct Session {
    runtime: Arc<Runtime>,
    state: Arc<State>,
    agent: Agent,
    recorder: Arc<Recorder>,
    retry: Option<RetryPolicy>,
    compaction: CompactionSettings,
    queue_modes: (QueueMode, QueueMode),
    /// The extension host, unless `--no-extensions`.
    host: Option<Rc<host::Link>>,
    /// Every tool that can run; the active ones are in `State`.
    toolbox: Mutex<Toolbox>,
    /// Monotonic on the session event loop. Names can repeat across a refresh.
    prompt_generation: Cell<u64>,
    /// The runs in progress, whoever started them.
    busy: Arc<Busy>,
    /// Messages extensions held for the next prompt (`deliverAs: "nextTurn"`).
    next_turn: Mutex<Vec<Message>>,
}

fn session_path(path: &Path, cwd: &Path) -> PathBuf {
    match path.to_str() {
        Some(name) => yp_tools::resolve_literal(name, cwd),
        None => cwd.join(path),
    }
}

fn configured_dir(args: &Args) -> Option<PathBuf> {
    args.session_dir.clone().or_else(|| {
        std::env::var_os("PI_CODING_AGENT_SESSION_DIR")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
    })
}

/// Where new session files of `cwd` go.
fn directory(config: &Config, cwd: &Path, args: &Args) -> PathBuf {
    if args.no_session {
        // Inside the agent directory, which only its owner can write.
        let name = format!(".no-session-{}", std::process::id());
        return config.agent_dir.join(name);
    }
    if let Some(directory) = configured_dir(args) {
        return session_path(&directory, cwd);
    }
    let name = cwd.display().to_string();
    let name = name
        .trim_start_matches(['/', '\\'])
        .replace(['/', '\\', ':'], "-");
    config
        .agent_dir
        .join("sessions")
        .join(format!("--{name}--"))
}

/// The session `--session-id` names when its file exists, else a new one.
fn start_store(config: &Config, cwd: &Path, args: &Args) -> Result<SessionStore, String> {
    let directory = directory(config, cwd, args);
    if let Some(path) = &args.session
        && !args.no_session
    {
        if args.session_id.is_some() {
            return Err("--session-id cannot be combined with --session".to_owned());
        }
        if let Some(name) = path.to_str()
            && !name.contains(['/', '\\'])
            && !name.ends_with(".jsonl")
        {
            if let Some(store) = SessionStore::open_by_id(&directory, cwd, name, true, false)
                .map_err(|error| error.to_string())?
            {
                return Ok(store);
            }
            let root = configured_dir(args)
                .is_none()
                .then(|| config.agent_dir.join("sessions"));
            return if SessionStore::has_foreign_id(&directory, root.as_deref(), name)
                .map_err(|error| error.to_string())?
            {
                Err("Session belongs to another project. Use --fork <id> to copy it.".to_owned())
            } else {
                Err("No matching project session.".to_owned())
            };
        }
        return SessionStore::open(&session_path(path, cwd), cwd)
            .map_err(|error| error.to_string());
    }
    if let Some(id) = &args.session_id
        && !args.no_session
    {
        let desktop = std::env::var("PI_DESKTOP_SESSION").is_ok_and(|value| value == "1")
            && args.session_dir.is_some()
            && directory.ends_with(Path::new("transcripts").join(id));
        if let Some(store) = SessionStore::open_by_id(&directory, cwd, id, false, desktop)
            .map_err(|error| error.to_string())?
        {
            return Ok(store);
        }
    }
    let options = CreateOptions {
        id: args.session_id.clone(),
        ..CreateOptions::default()
    };
    SessionStore::create(cwd, &directory, options).map_err(|error| error.to_string())
}

fn retry_policy(settings: &Value) -> Option<RetryPolicy> {
    let retry = &settings["retry"];
    Some(RetryPolicy {
        enabled: retry["enabled"].as_bool().unwrap_or(true),
        max_retries: retry["maxRetries"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(3),
        network_retries: retry["networkMaxRetries"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(12),
        base_delay_ms: retry["baseDelayMs"].as_f64().unwrap_or(2000.0),
        max_retry_delay_ms: retry["provider"]["maxRetryDelayMs"].as_f64(),
        cooldown_delay_ms: retry["cooldownDelayMs"]
            .as_f64()
            .filter(|ms| *ms >= 0.0)
            .unwrap_or(yp_policy::retry::DEFAULT_COOLDOWN_DELAY_MS),
    })
}

fn compaction_settings(settings: &Value) -> CompactionSettings {
    let compaction = &settings["compaction"];
    let default = CompactionSettings::default();
    let number = |key: &str, otherwise| compaction[key].as_f64().unwrap_or(otherwise);
    CompactionSettings {
        enabled: compaction["enabled"].as_bool().unwrap_or(default.enabled),
        reserve_tokens: number("reserveTokens", default.reserve_tokens),
        keep_recent_tokens: number("keepRecentTokens", default.keep_recent_tokens),
    }
}

/// The level a model runs at: the wanted one, or the nearest it offers.
fn thinking_for(model: &Value, wanted: Option<String>) -> String {
    let wanted = wanted.unwrap_or_else(|| "medium".to_owned());
    Model(model.clone()).clamp_level(&wanted).to_owned()
}

fn mode_name(mode: QueueMode) -> &'static str {
    match mode {
        QueueMode::All => "all",
        QueueMode::OneAtATime => "one-at-a-time",
    }
}

impl Session {
    pub fn start(args: &Args) -> Result<Self, String> {
        let config = Config::load()?;
        let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
        let store = start_store(&config, &cwd, args)?;
        let runtime = Arc::new(Runtime {
            client: Client::new().map_err(|error| error.to_string())?,
            config,
            cwd,
            args: args.clone(),
            port: HostPort::default(),
            routes: ToolRoutes::default(),
            catalog: Mutex::new(None),
            catalog_requests: AtomicU64::new(0),
            catalog_generation: AtomicU64::new(0),
            catalog_task: Mutex::new(None),
        });
        Self::open(runtime, store)
    }

    fn open(runtime: Arc<Runtime>, store: SessionStore) -> Result<Self, String> {
        let args = &runtime.args;
        let config = &runtime.config;
        let settings = &config.settings;
        // A resumed session keeps the model and level it last used.
        let branch = store.branch(None).map_err(|error| error.to_string())?;
        let last = |kind: &str, key: &str| {
            branch
                .iter()
                .rev()
                .find(|entry| entry.fields().get("type").is_some_and(|t| t == kind))
                .and_then(|entry| entry.fields().get(key)?.as_str().map(str::to_owned))
        };
        let saved = |kind: &str, key: &str, setting: &str| {
            last(kind, key).or_else(|| settings[setting].as_str().map(str::to_owned))
        };
        // What the command line names is not completed from what was saved: `--model other/id`
        // beside a saved provider means `other`, and a saved id belongs to its own provider.
        let kept_provider = saved("model_change", "provider", "defaultProvider");
        let kept_id = saved("model_change", "modelId", "defaultModel");
        let (provider, model_id) = match (args.provider.clone(), args.model.clone()) {
            (None, None) => (kept_provider, kept_id),
            (Some(provider), None) => {
                let same = kept_provider.as_deref() == Some(provider.as_str());
                (Some(provider), kept_id.filter(|_| same))
            }
            typed => typed,
        };
        let model = runtime.start_model(provider.as_deref(), model_id.as_deref())?;
        // `--model <id>:<level>` asks for a level, unless that colon is part of the model's id.
        let typed = args.model.as_deref().and_then(split_level);
        let typed = typed.map(|(_, level)| level).filter(|level| {
            host_models::is_pending(&model) || !text(&model, "id").ends_with(&format!(":{level}"))
        });
        let asked = args.thinking.clone().or(typed.map(str::to_owned));
        let wanted = asked.or_else(|| {
            saved(
                "thinking_level_change",
                "thinkingLevel",
                "defaultThinkingLevel",
            )
        });
        let thinking = thinking_for(&model, wanted);
        let new = branch.is_empty();
        drop(branch);

        let state = Arc::new(State {
            store: Mutex::new(store),
            model: Mutex::new(model.clone()),
            thinking: Mutex::new(thinking.clone()),
            save_error: Mutex::new(None),
            port: runtime.port.clone(),
            host_error: Mutex::new(None),
            active_tools: Mutex::new(TOOLS.map(str::to_owned).to_vec()),
            registered_tools: Mutex::new(TOOLS.map(str::to_owned).to_vec()),
            seen: yp_tools::Seen::default(),
            base_prompt: Mutex::new(String::new()),
            carried_prompt: Mutex::new(None),
            pending_bash: Mutex::default(),
            bash_aborts: Mutex::default(),
            background_aborts: Mutex::default(),
            pending_requests: Mutex::default(),
            desktop_queue: Mutex::default(),
            persisted: !args.no_session,
        });
        if new && !host_models::is_pending(&model) {
            state.write(NewEntry::ModelChange {
                provider: text(&model, "provider"),
                model_id: text(&model, "id"),
            })?;
            state.write(NewEntry::ThinkingLevelChange {
                thinking_level: thinking.clone(),
            })?;
        }
        let session_id = lock(&state.store).session_id().to_owned();
        let stream = AiStream {
            client: runtime.client.clone(),
            options: Options {
                session_id: Some(session_id.clone()),
                retry_owner: Some("session".to_owned()),
                ..Options::default()
            },
            credentials: host_models::credentials(
                runtime.port.clone(),
                config.provider_keys(),
                config.agent_dir.clone(),
            ),
            rewrite: Some(Arc::new(hooks::HostRewrite {
                port: runtime.port.clone(),
            })),
        };
        let stream = host_models::Routed {
            native: stream,
            port: runtime.port.clone(),
            session_id,
        };
        let specs: Value =
            serde_json::from_str(yp_tools::SPECS).map_err(|error| error.to_string())?;
        let active: Vec<&Value> = TOOLS.iter().map(|name| &specs[*name]).collect();
        let mode = |key: &str, otherwise: QueueMode| match settings[key].as_str() {
            Some("all") => QueueMode::All,
            Some("one-at-a-time") => QueueMode::OneAtATime,
            _ => otherwise,
        };
        let queue_modes = (
            mode("steeringMode", QueueMode::All),
            mode("followUpMode", QueueMode::OneAtATime),
        );
        let retry = retry_policy(settings);
        let desktop = std::env::var("PI_DESKTOP_SESSION").is_ok_and(|value| value == "1");
        let recorder = Arc::new(Recorder::new(state.clone(), retry, desktop));
        let mut options = AgentOptions::new(
            Arc::new(hooks::Billed {
                stream: Box::new(stream),
                agent_dir: config.agent_dir.clone(),
                port: runtime.port.clone(),
            }),
            Arc::new(hooks::SessionHooks {
                state: state.clone(),
                recorder: recorder.clone(),
            }),
            model,
        );
        options.system_prompt =
            system_prompt(&config.agent_dir, &runtime.cwd, args.trusted, &active)?;
        lock(&state.base_prompt).clone_from(&options.system_prompt);
        options.thinking_level = thinking;
        let built_in = builtin_tools(&TOOLS, hooks::tool_context(&runtime, &state))?;
        options.tools.clone_from(&built_in);
        options.messages = state.context()?;
        (options.steering_mode, options.follow_up_mode) = queue_modes;
        let agent = Agent::new(options);
        // Before the recorder: the host hears of an event before it is saved and shown.
        agent.subscribe(Arc::new(lifecycle::Lifecycle::new(
            runtime.port.clone(),
            state.clone(),
        )));
        agent.subscribe(recorder.clone());
        Ok(Self {
            retry,
            compaction: compaction_settings(settings),
            queue_modes,
            runtime,
            state,
            agent,
            recorder,
            host: None,
            toolbox: Mutex::new(Toolbox::new(built_in)),
            prompt_generation: Cell::new(0),
            busy: Arc::default(),
            next_turn: Mutex::default(),
        })
    }

    pub fn cwd(&self) -> &Path {
        &self.runtime.cwd
    }

    pub fn agent_dir(&self) -> &Path {
        &self.runtime.config.agent_dir
    }

    /// The session file now in use.
    pub fn file(&self) -> PathBuf {
        lock(&self.state.store).path().to_path_buf()
    }

    /// How the rest of the core reaches the host.
    pub fn port(&self) -> HostPort {
        self.runtime.port.clone()
    }

    /// Where the host's `tool_update` notices go, for the handler that receives them.
    pub fn tool_routes(&self) -> ToolRoutes {
        self.runtime.routes.clone()
    }

    /// Connects the host and gives it the session as it is. The host's requests are served once
    /// a task has the session, so [`Session::begin_host`] follows.
    pub fn attach_host(&mut self, link: Rc<host::Link>) {
        self.runtime.port.attach(link.handle());
        let tools = link.tools().to_vec();
        self.host = Some(link);
        self.add_host_tools(&tools);
        self.announce();
    }

    /// The start-up conversation with the extensions: the prompt they shape, then `session_start`.
    pub async fn begin_host(&self) -> Result<(), String> {
        self.start_catalog().await?;
        self.refresh_prompt("startup").await?;
        self.emit_event(json!({ "type": "session_start", "reason": "startup" }))
            .await?;
        // After `session_start`, where extensions register their providers.
        self.refresh_catalog_in_background();
        Ok(())
    }

    /// Adds the extensions' tools to the built-in ones, replacing a built-in of the same name,
    /// and makes all of them active as the JavaScript core does at start.
    fn add_host_tools(&self, descriptors: &[Value]) {
        let tools = host_tools(descriptors, &self.runtime.port, &self.runtime.routes);
        let mut active = lock(&self.state.active_tools);
        for tool in &tools {
            let name = &tool.definition().name;
            if !active.contains(name) {
                active.push(name.clone());
            }
        }
        let mut toolbox = lock(&self.toolbox);
        toolbox.add(tools);
        *lock(&self.state.registered_tools) = toolbox.names();
        self.agent.set_tools(toolbox.active(&active));
    }

    /// Makes `names` the tools the model is offered, in that order; a name no tool has is
    /// skipped. A run in progress offers them from its next request. The same set again changes
    /// nothing, so the request prefix the provider has cached stays as it was. Returns whether
    /// the set changed, in which case the system prompt has to follow it (`refresh_prompt`).
    ///
    /// This is the part of a host request that must happen when the request arrives: the tool
    /// result that follows it on the pipe may start the run's next turn.
    pub fn apply_active_tools(&self, names: &[String]) -> bool {
        let mut held = lock(&self.state.active_tools);
        let toolbox = lock(&self.toolbox);
        let mut active: Vec<String> = Vec::new();
        for name in names {
            if toolbox.contains(name) && !active.contains(name) {
                active.push(name.clone());
            }
        }
        if held.len() == active.len() && active.iter().all(|name| held.contains(name)) {
            return false;
        }
        self.agent.set_tools(toolbox.active(&active));
        *held = active;
        drop(held);
        drop(toolbox);
        self.state.announce_state();
        true
    }

    fn next_prompt_generation(&self) -> u64 {
        let next = self.prompt_generation.get().wrapping_add(1);
        self.prompt_generation.set(next);
        next
    }

    /// Asks the host for the system prompt that fits the active tools; without a host the
    /// built-in prompt stays.
    async fn refresh_prompt(&self, reason: &str) -> Result<(), String> {
        let port = &self.runtime.port;
        if !port.is_attached() {
            return Ok(());
        }
        let generation = self.next_prompt_generation();
        let tools = lock(&self.state.active_tools).clone();
        let answer = port
            .request("system_prompt", json!({ "tools": tools, "reason": reason }))
            .await
            .map_err(|error| {
                format!("The extension host failed to build the system prompt: {error}")
            })?;
        let prompt = answer["systemPrompt"]
            .as_str()
            .ok_or("The extension host answered system_prompt without a systemPrompt")?;
        // A delayed rebuild cannot restore guidelines for a retired tool set.
        if self.prompt_generation.get() != generation || *lock(&self.state.active_tools) != tools {
            return Ok(());
        }
        *lock(&self.state.base_prompt) = prompt.to_owned();
        self.agent.set_system_prompt(self.state.effective_prompt());
        Ok(())
    }

    /// Hands an event to the extension handlers and waits for them; nothing without a host.
    async fn emit_event(&self, event: Value) -> Result<(), String> {
        self.emit_answer(event).await.map(drop)
    }

    /// Like `emit_event`, and returns what the handlers answered (`{}` without a host).
    async fn emit_answer(&self, event: Value) -> Result<Value, String> {
        let port = &self.runtime.port;
        if !port.is_attached() {
            return Ok(json!({}));
        }
        let kind = event["type"].as_str().unwrap_or_default().to_owned();
        port.emit(event)
            .await
            .map_err(|error| self.state.host_failed(&kind, &error))
    }

    /// Lets `session_before_switch` handlers veto a switch; true when one did.
    pub async fn switch_cancelled(&self, reason: &str) -> Result<bool, String> {
        let answer = self
            .emit_answer(json!({ "type": "session_before_switch", "reason": reason }))
            .await?;
        Ok(answer["cancel"] == true)
    }

    /// Tells `session_abort` handlers that the user stopped the work, as `AgentSession.abort` does.
    pub async fn announce_abort(&self) -> Result<(), String> {
        self.emit_event(json!({ "type": "session_abort", "reason": "user" }))
            .await
    }

    /// The `session` notice: the whole session file as the host's copy starts from it, then the
    /// model and level in use.
    fn announce(&self) {
        let port = &self.runtime.port;
        if !port.is_attached() {
            return;
        }
        let store = lock(&self.state.store);
        let entries: Vec<Value> = store
            .entries()
            .map(|entry| Value::Object(entry.fields().clone()))
            .collect();
        let mut payload = json!({
            "header": store.header().map(|header| Value::Object(header.fields().clone())),
            "entries": entries,
            "leafId": store.leaf_id(),
            "file": store.path(),
            "id": store.session_id(),
        });
        if let Some(name) = store.session_name() {
            payload["name"] = name.into();
        }
        drop(store);
        port.notify("session", payload);
        self.state.announce_state();
    }

    /// Whether extensions are attached.
    pub fn has_host(&self) -> bool {
        self.host.is_some()
    }

    /// Which events go to standard output.
    pub fn report_events(&self, report: Report) {
        self.recorder.report(report);
    }

    pub fn header(&self) -> Option<Value> {
        let store = lock(&self.state.store);
        store
            .header()
            .and_then(|header| serde_json::to_value(header.fields()).ok())
    }

    /// Only the current run can supply an answer. Resumed history and extension
    /// notices never populate the recorder's response slot.
    pub fn before_verification(&self) -> Option<Message> {
        self.recorder.before_verification()
    }

    pub fn run_response(&self) -> Option<Message> {
        self.recorder.response().map(|(message, _)| message)
    }

    pub fn messages(&self) -> Vec<Value> {
        self.agent
            .messages()
            .iter()
            .map(|held| Value::clone(held))
            .collect()
    }

    pub fn rpc_state(&self, streaming: bool, compacting: bool) -> Value {
        let (steering, follow_up) = self.agent.queued_messages();
        let store = lock(&self.state.store);
        let mut state = json!({
            "model": *lock(&self.state.model),
            "thinkingLevel": *lock(&self.state.thinking),
            "isStreaming": streaming,
            "isCompacting": compacting,
            "steeringMode": mode_name(self.queue_modes.0),
            "followUpMode": mode_name(self.queue_modes.1),
            "sessionFile": store.path(),
            "sessionId": store.session_id(),
            "autoCompactionEnabled": self.compaction.enabled,
            "messageCount": self.agent.messages().len(),
            "pendingMessageCount": steering.len() + follow_up.len(),
        });
        if let Some(name) = store.session_name() {
            state["sessionName"] = name.into();
        }
        state
    }

    pub async fn set_model(&self, provider: &str, id: &str) -> Result<Value, String> {
        self.switch_model(provider, id, "set").await
    }

    /// Makes `provider`/`id` the model of the session. `source` tells the extensions why: a
    /// person's choice (`set`) or the harness moving a run off a route that could not answer
    /// (`fallback`).
    async fn switch_model(&self, provider: &str, id: &str, source: &str) -> Result<Value, String> {
        let model = self.runtime.find_model(Some(provider), Some(id))?;
        if self.runtime.port.is_attached() {
            self.check_host_credentials(&model).await?;
        } else {
            self.credentials_for(provider)?;
        }
        self.state.append(NewEntry::ModelChange {
            provider: provider.to_owned(),
            model_id: id.to_owned(),
        })?;
        let previous = std::mem::replace(&mut *lock(&self.state.model), model.clone());
        let previous_model = previous.clone();
        self.agent.set_model(model.clone());
        // A model without reasoning forces `off`; coming from one restores the default.
        let current = lock(&self.state.thinking).clone();
        let kept = (previous["reasoning"] == true).then(|| current.clone());
        let setting = self.runtime.config.settings["defaultThinkingLevel"].as_str();
        let level = thinking_for(&model, kept.or_else(|| setting.map(str::to_owned)));
        let level_changed = level != current;
        if level_changed {
            self.state.append(NewEntry::ThinkingLevelChange {
                thinking_level: level.clone(),
            })?;
            self.agent.set_thinking_level(level.clone());
            *lock(&self.state.thinking) = level;
        }
        self.state.announce_state();
        self.emit_event(json!({
            "type": "model_select", "model": model, "previousModel": previous_model, "source": source,
        }))
        .await?;
        if level_changed {
            let now = lock(&self.state.thinking).clone();
            self.emit_event(json!({
                "type": "thinking_level_select", "level": now, "previousLevel": current,
            }))
            .await?;
        }
        Ok(model)
    }

    /// A fresh session as the command line and the settings describe it. The host hears of it
    /// in [`Session::begin_renewed`], once the front end has made it the live one.
    pub fn renew(&self, parent_session: Option<String>) -> Result<Self, String> {
        let options = CreateOptions {
            parent_session,
            ..CreateOptions::default()
        };
        let cwd = &self.runtime.cwd;
        let folder = directory(&self.runtime.config, cwd, &self.runtime.args);
        let store =
            SessionStore::create(cwd, &folder, options).map_err(|error| error.to_string())?;
        let mut next = Self::open(self.runtime.clone(), store)?;
        next.host.clone_from(&self.host);
        if let Some(link) = &self.host {
            next.add_host_tools(link.tools());
        }
        next.report_events(self.recorder.reporting());
        Ok(next)
    }

    /// The conversation with the extensions for a session made by [`Session::renew`], in the
    /// order of start-up: the session notice, the prompt they shape, then `session_start`. Host
    /// requests sent meanwhile belong to this session, so it must already be the live one.
    pub async fn begin_renewed(&self) -> Result<(), String> {
        self.announce();
        self.refresh_prompt("new").await?;
        self.emit_event(json!({ "type": "session_start", "reason": "new" }))
            .await
    }

    /// Fails when the current model has no usable key, before anything is sent.
    pub fn check_credentials(&self) -> Result<(), String> {
        // With a host the key is asked for with each request, and a refusal ends the turn.
        if self.runtime.port.is_attached() {
            return Ok(());
        }
        let provider = text(&lock(&self.state.model), "provider");
        self.credentials_for(&provider)
    }

    fn credentials_for(&self, provider: &str) -> Result<(), String> {
        let config = &self.runtime.config;
        let keys = config.provider_keys();
        let fallback = keys.get(provider).map(String::as_str);
        Config::api_key(&config.agent_dir, provider, fallback).map(drop)
    }

    pub fn abort(&self) {
        self.busy.abort();
        let aborts = std::mem::take(&mut *lock(&self.state.background_aborts));
        for (_, aborter) in aborts {
            aborter.abort();
        }
        self.agent.abort();
    }

    pub fn is_compacting(&self) -> bool {
        self.busy.is_compacting()
    }

    pub fn try_begin_run(&self) -> Option<Run> {
        self.busy.try_begin_run()
    }

    pub fn try_begin_manual_compaction(&self) -> Option<Compacting> {
        self.busy.try_begin_manual_compaction()
    }

    pub fn notice(&self, tone: &str, text: &str) {
        self.recorder.notice(tone, text);
    }

    /// The folder of a `--no-session` run, which is removed when it ends.
    pub fn discarded_folder(&self) -> Option<PathBuf> {
        let runtime = &self.runtime;
        let args = &runtime.args;
        args.no_session
            .then(|| directory(&runtime.config, &runtime.cwd, args))
    }

    /// Whether the desktop app is the client.
    pub fn for_desktop(&self) -> bool {
        self.recorder.desktop()
    }

    /// Ties the id the app gave a routed message to its `message_start`.
    pub fn expect_input(&self, prompt: &Message, id: &str) {
        self.recorder.expect_input(prompt, id);
    }

    /// Removes a pending desktop input correlation if the prompt is refused before starting.
    pub fn unexpect_input(&self, prompt: &Message) {
        self.recorder.unexpect_input(prompt);
    }

    /// Ties the host `requestId` of a routed user message to its `message_start` event.
    pub fn expect_request(&self, prompt: &Message, request_id: Option<&str>) {
        if let Some(id) = request_id
            && !id.is_empty()
        {
            lock(&self.state.pending_requests).push((prompt.clone(), id.to_owned()));
        }
    }

    /// Notifies the host that an accepted request was refused/aborted before starting and
    /// drops any pending correlation for it.
    pub fn cancel_request(&self, request_id: Option<&str>) {
        let Some(id) = request_id.filter(|id| !id.is_empty()) else {
            return;
        };
        lock(&self.state.pending_requests).retain(|(_, held)| held != id);
        if self.runtime.port.is_attached() {
            self.runtime
                .port
                .notify("cancel_request", json!({ "requestId": id }));
        }
    }

    /// Cancels all queued requests whose `message_start` never fired (e.g. `clear_queue`).
    pub(super) fn cancel_pending_requests(&self) {
        let pending = std::mem::take(&mut *lock(&self.state.pending_requests));
        if self.runtime.port.is_attached() {
            for (_, id) in pending {
                self.runtime
                    .port
                    .notify("cancel_request", json!({ "requestId": id }));
            }
        }
    }

    /// Queues a message for the run in progress.
    pub fn queue(&self, follow_up: bool, prompt: Message) {
        self.recorder.queued(follow_up, &prompt);
        if follow_up {
            self.agent.follow_up(prompt, None);
        } else {
            self.agent.steer(prompt, None, None);
        }
    }
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

/// A user message as the JavaScript core writes it.
pub fn user_message(prompt: &str, images: Option<&Value>) -> Message {
    let mut content = vec![json!({ "type": "text", "text": prompt })];
    content.extend(
        images
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .cloned(),
    );
    message(json!({ "role": "user", "content": content, "timestamp": now_ms() }))
}

fn now_ms() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .map_or(0, |since| since.as_millis() as u64)
}

#[cfg(all(test, unix))]
#[test]
fn session_directory_preserves_native_bytes() {
    use std::os::unix::ffi::OsStrExt;
    let relative = Path::new(std::ffi::OsStr::from_bytes(b"dir-\xff"));
    let cwd = Path::new("/work");
    assert_eq!(session_path(relative, cwd), cwd.join(relative));
}

#[cfg(test)]
mod retry_policy_tests {
    use super::retry_policy;
    use serde_json::json;

    #[test]
    fn network_failures_get_twelve_tries_unless_settings_say_otherwise() {
        let policy = retry_policy(&json!({})).unwrap();
        assert_eq!((policy.max_retries, policy.network_retries), (3, 12));
        let policy =
            retry_policy(&json!({"retry": {"maxRetries": 2, "networkMaxRetries": 9}})).unwrap();
        assert_eq!((policy.max_retries, policy.network_retries), (2, 9));
    }
}
