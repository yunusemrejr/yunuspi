//! The stateful agent: transcript, queues, listeners and the active run (`agent.js`).

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::event::{AgentEvent, ProviderRequest};
use crate::hooks::Hooks;
use crate::message::{Message, contains, empty_usage, message, now_ms, role};
use crate::queue::{CanDeliver, Queue, QueueMode, Selection};
use crate::run::{Context, Env, Host, Result, Run, Setup, ToolExecution};
use crate::signal::{Aborter, Signal, abort_pair};
use crate::stream::ModelStream;
use crate::tool::Tool;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentError {
    Busy,
    NothingToContinue,
    ContinueFromAssistant,
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Busy => "Agent is already processing.",
            Self::NothingToContinue => "No messages to continue from",
            Self::ContinueFromAssistant => "Cannot continue from message role: assistant",
        })
    }
}

impl std::error::Error for AgentError {}

/// Awaited in subscription order; a failure ends the run.
pub trait Listener: Send + Sync {
    fn on_event<'a>(
        &'a self,
        event: &'a AgentEvent,
        signal: &'a Signal,
    ) -> BoxFuture<'a, std::result::Result<(), String>>;
}

pub struct AgentOptions {
    pub stream: Arc<dyn ModelStream>,
    pub hooks: Arc<dyn Hooks>,
    pub system_prompt: String,
    /// A catalog model, as `core/ai` describes it.
    pub model: Value,
    pub thinking_level: String,
    pub tools: Vec<Arc<dyn Tool>>,
    pub messages: Vec<Message>,
    pub steering_mode: QueueMode,
    pub follow_up_mode: QueueMode,
    pub tool_execution: ToolExecution,
}

impl AgentOptions {
    pub fn new(stream: Arc<dyn ModelStream>, hooks: Arc<dyn Hooks>, model: Value) -> Self {
        Self {
            stream,
            hooks,
            system_prompt: String::new(),
            model,
            thinking_level: "off".to_owned(),
            tools: Vec::new(),
            messages: Vec::new(),
            steering_mode: QueueMode::default(),
            follow_up_mode: QueueMode::default(),
            tool_execution: ToolExecution::default(),
        }
    }
}

struct ActiveRun {
    aborter: Aborter,
    signal: Signal,
    appended: Vec<Message>,
}

struct State {
    system_prompt: String,
    model: Value,
    thinking_level: String,
    tools: Vec<Arc<dyn Tool>>,
    messages: Vec<Message>,
    streaming: Option<Message>,
    pending_tool_calls: Vec<String>,
    error_message: Option<String>,
    steering: Queue,
    follow_up: Queue,
    active: Option<ActiveRun>,
    listeners: Vec<(u64, Arc<dyn Listener>)>,
    next_listener: u64,
}

impl State {
    /// A message added during a run may sit between a tool call and its result. At a
    /// boundary where no call is open it moves to the end.
    fn commit_appended(&mut self) -> Vec<Message> {
        let mut appended = match &mut self.active {
            Some(run) => std::mem::take(&mut run.appended),
            None => Vec::new(),
        };
        // One rolled back or rebuilt by compaction has left the transcript.
        appended.retain(|added| contains(&self.messages, added));
        if !appended.is_empty() {
            self.messages.retain(|held| !contains(&appended, held));
            self.messages.extend(appended.iter().cloned());
        }
        appended
    }

    fn reduce(&mut self, event: &AgentEvent) {
        match event {
            AgentEvent::MessageStart { message } | AgentEvent::MessageUpdate { message, .. } => {
                self.streaming = Some(message.clone());
            }
            AgentEvent::MessageEnd { message, .. } => {
                self.streaming = None;
                self.messages.push(message.clone());
            }
            AgentEvent::ToolExecutionStart { id, .. } => {
                if !self.pending_tool_calls.contains(id) {
                    self.pending_tool_calls.push(id.clone());
                }
            }
            AgentEvent::ToolExecutionEnd { id, .. } => {
                self.pending_tool_calls.retain(|held| held != id);
            }
            AgentEvent::TurnEnd { message, .. } => {
                if role(message) == "assistant"
                    && let Some(error) = message["errorMessage"].as_str()
                    && !error.is_empty()
                {
                    self.error_message = Some(error.to_owned());
                }
            }
            AgentEvent::AgentEnd { .. } => self.streaming = None,
            _ => {}
        }
    }
}

struct Shared {
    stream: Arc<dyn ModelStream>,
    hooks: Arc<dyn Hooks>,
    tool_execution: ToolExecution,
    state: Mutex<State>,
    idle: watch::Sender<bool>,
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        // Every update leaves the state usable, so a panicked holder does not end the agent.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A handle; clones share one agent, so a listener or another task can steer or abort.
#[derive(Clone)]
pub struct Agent(Arc<Shared>);

/// What a run starts from.
enum Start {
    Prompt(Vec<Message>),
    Resume,
}

#[derive(Default)]
struct RunOptions {
    skip_first_steering_poll: bool,
    provider_request: Option<ProviderRequest>,
}

/// The loop's view of the agent during one run.
struct RunHost {
    agent: Agent,
    signal: Signal,
    skip_steering_poll: Mutex<bool>,
    selected: Mutex<Option<(bool, Selection)>>,
}

impl RunHost {
    fn poll(&self, steering: bool) -> Vec<Message> {
        let mut state = self.agent.0.state();
        let queue = if steering {
            &mut state.steering
        } else {
            &mut state.follow_up
        };
        let Some((messages, selection)) = queue.select() else {
            return Vec::new();
        };
        *self.selected.lock().unwrap_or_else(PoisonError::into_inner) = Some((steering, selection));
        messages
    }
}

impl Host for RunHost {
    fn emit(&self, event: AgentEvent) -> BoxFuture<'_, Result> {
        Box::pin(async move { self.agent.publish(&event, &self.signal).await })
    }

    fn steering(&self) -> Vec<Message> {
        let mut skip = self
            .skip_steering_poll
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if std::mem::take(&mut *skip) {
            return Vec::new();
        }
        self.poll(true)
    }

    fn follow_up(&self) -> Vec<Message> {
        self.poll(false)
    }

    fn consume(&self) -> Vec<Message> {
        let selected = self
            .selected
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        let Some((steering, selection)) = selected else {
            return Vec::new();
        };
        let mut state = self.agent.0.state();
        let queue = if steering {
            &mut state.steering
        } else {
            &mut state.follow_up
        };
        queue.consume(selection)
    }

    fn has_interrupting_steering(&self) -> bool {
        self.agent.0.state().steering.has_interrupt()
    }

    fn take_appended(&self) -> Vec<Message> {
        self.agent.0.hooks.flush_deferred_messages(&self.agent);
        self.agent.0.state().commit_appended()
    }

    fn setup(&self) -> Setup {
        let state = self.agent.0.state();
        Setup {
            system_prompt: state.system_prompt.clone(),
            tools: state.tools.clone(),
            model: state.model.clone(),
            thinking_level: state.thinking_level.clone(),
        }
    }
}

/// Ends the run however its future ends, including when the caller drops it.
struct Finish<'a>(&'a Agent);

impl Drop for Finish<'_> {
    fn drop(&mut self) {
        let mut state = self.0.0.state();
        state.commit_appended();
        state.streaming = None;
        state.pending_tool_calls.clear();
        state.active = None;
        drop(state);
        self.0.0.idle.send_replace(true);
    }
}

impl Agent {
    pub fn new(options: AgentOptions) -> Self {
        Self(Arc::new(Shared {
            stream: options.stream,
            hooks: options.hooks,
            tool_execution: options.tool_execution,
            idle: watch::channel(true).0,
            state: Mutex::new(State {
                system_prompt: options.system_prompt,
                model: options.model,
                thinking_level: options.thinking_level,
                tools: options.tools,
                messages: options.messages,
                streaming: None,
                pending_tool_calls: Vec::new(),
                error_message: None,
                steering: Queue::new(options.steering_mode),
                follow_up: Queue::new(options.follow_up_mode),
                active: None,
                listeners: Vec::new(),
                next_listener: 0,
            }),
        }))
    }

    pub fn subscribe(&self, listener: Arc<dyn Listener>) -> u64 {
        let mut state = self.0.state();
        state.next_listener += 1;
        let id = state.next_listener;
        state.listeners.push((id, listener));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        self.0.state().listeners.retain(|(held, _)| *held != id);
    }

    pub fn messages(&self) -> Vec<Message> {
        self.0.state().messages.clone()
    }

    pub fn set_messages(&self, messages: Vec<Message>) {
        self.0.state().messages = messages;
    }

    pub fn set_system_prompt(&self, system_prompt: String) {
        self.0.state().system_prompt = system_prompt;
    }

    pub fn set_model(&self, model: Value) {
        self.0.state().model = model;
    }

    pub fn set_thinking_level(&self, level: String) {
        self.0.state().thinking_level = level;
    }

    pub fn set_tools(&self, tools: Vec<Arc<dyn Tool>>) {
        self.0.state().tools = tools;
    }

    pub fn set_queue_modes(&self, steering: QueueMode, follow_up: QueueMode) {
        let mut state = self.0.state();
        state.steering.mode = steering;
        state.follow_up.mode = follow_up;
    }

    pub fn is_streaming(&self) -> bool {
        self.0.state().active.is_some()
    }

    pub fn streaming_message(&self) -> Option<Message> {
        self.0.state().streaming.clone()
    }

    pub fn pending_tool_calls(&self) -> Vec<String> {
        self.0.state().pending_tool_calls.clone()
    }

    pub fn error_message(&self) -> Option<String> {
        self.0.state().error_message.clone()
    }

    /// Queues a message for after the current turn. A user message also defers tool calls
    /// that have not started, unless `interrupt` says otherwise.
    pub fn steer(&self, queued: Message, interrupt: Option<bool>, can_deliver: Option<CanDeliver>) {
        let interrupt = interrupt.unwrap_or_else(|| role(&queued) == "user");
        self.0.state().steering.push(queued, interrupt, can_deliver);
    }

    /// Queues a message for when the agent would otherwise stop.
    pub fn follow_up(&self, queued: Message, can_deliver: Option<CanDeliver>) {
        self.0.state().follow_up.push(queued, false, can_deliver);
    }

    pub fn clear_steering_queue(&self) {
        self.0.state().steering.clear();
    }

    pub fn clear_follow_up_queue(&self) {
        self.0.state().follow_up.clear();
    }

    /// The steering and follow-up messages still queued.
    pub fn queued_messages(&self) -> (Vec<Message>, Vec<Message>) {
        let state = self.0.state();
        (state.steering.messages(), state.follow_up.messages())
    }

    pub fn has_queued_messages(&self) -> bool {
        let mut state = self.0.state();
        state.steering.has_items() || state.follow_up.has_items()
    }

    /// Adds to the transcript from outside the loop; a run sends it with its next request.
    pub fn append_message(&self, added: Message) {
        let mut state = self.0.state();
        state.messages.push(added.clone());
        if let Some(run) = &mut state.active {
            run.appended.push(added);
        }
    }

    pub fn signal(&self) -> Option<Signal> {
        self.0.state().active.as_ref().map(|run| run.signal.clone())
    }

    pub fn abort(&self) {
        if let Some(run) = &self.0.state().active {
            run.aborter.abort();
        }
    }

    /// Resolves once the run and its `agent_end` listeners have finished.
    pub async fn wait_for_idle(&self) {
        let mut idle = self.0.idle.subscribe();
        // The sender lives in `self`, so the channel cannot close while we wait.
        let _ = idle.wait_for(|idle| *idle).await;
    }

    pub fn reset(&self) -> std::result::Result<(), AgentError> {
        let mut state = self.0.state();
        if state.active.is_some() {
            return Err(AgentError::Busy);
        }
        state.messages.clear();
        state.error_message = None;
        state.steering.clear();
        state.follow_up.clear();
        Ok(())
    }

    pub async fn prompt(&self, prompts: Vec<Message>) -> std::result::Result<(), AgentError> {
        self.run(Start::Prompt(prompts), RunOptions::default())
            .await
    }

    pub async fn prompt_text(
        &self,
        text: &str,
        images: Vec<Value>,
    ) -> std::result::Result<(), AgentError> {
        let mut content = vec![json!({ "type": "text", "text": text })];
        content.extend(images);
        let prompt = json!({ "role": "user", "content": content, "timestamp": now_ms() });
        self.prompt(vec![message(prompt)]).await
    }

    /// Continues from the transcript; after an assistant message, from a queued one.
    pub async fn continue_run(
        &self,
        provider_request: Option<ProviderRequest>,
    ) -> std::result::Result<(), AgentError> {
        let mut options = RunOptions {
            provider_request,
            ..RunOptions::default()
        };
        let start = {
            let mut state = self.0.state();
            if state.active.is_some() {
                return Err(AgentError::Busy);
            }
            let last = state.messages.last().ok_or(AgentError::NothingToContinue)?;
            if role(last) == "assistant" {
                let steering = state.steering.drain();
                if !steering.is_empty() {
                    options.skip_first_steering_poll = true;
                    Start::Prompt(steering)
                } else {
                    let follow_up = state.follow_up.drain();
                    if follow_up.is_empty() {
                        return Err(AgentError::ContinueFromAssistant);
                    }
                    Start::Prompt(follow_up)
                }
            } else {
                Start::Resume
            }
        };
        self.run(start, options).await
    }

    async fn run(&self, start: Start, options: RunOptions) -> std::result::Result<(), AgentError> {
        let (aborter, signal) = abort_pair();
        let (context, model, reasoning) = {
            let mut state = self.0.state();
            if state.active.is_some() {
                return Err(AgentError::Busy);
            }
            state.active = Some(ActiveRun {
                aborter,
                signal: signal.clone(),
                appended: Vec::new(),
            });
            state.streaming = None;
            state.error_message = None;
            let context = Context {
                system_prompt: state.system_prompt.clone(),
                messages: state.messages.clone(),
                tools: state.tools.clone(),
            };
            let (model, reasoning) = match options.provider_request {
                Some(request) => (request.model, request.reasoning),
                None => (
                    state.model.clone(),
                    (state.thinking_level != "off").then(|| state.thinking_level.clone()),
                ),
            };
            (context, model, reasoning)
        };
        self.0.idle.send_replace(false);
        let _finish = Finish(self);
        let host = RunHost {
            agent: self.clone(),
            signal: signal.clone(),
            skip_steering_poll: Mutex::new(options.skip_first_steering_poll),
            selected: Mutex::new(None),
        };
        let env = Env {
            hooks: self.0.hooks.as_ref(),
            stream: self.0.stream.as_ref(),
            host: &host,
            signal: signal.clone(),
            tool_execution: self.0.tool_execution,
        };
        let run = Run::new(env, context, model, reasoning);
        let outcome = match start {
            Start::Prompt(prompts) => run.prompt(prompts).await,
            Start::Resume => run.resume().await,
        };
        if let Err(error) = outcome {
            self.report_failure(error, &signal).await;
        }
        Ok(())
    }

    /// Ends a failed run with an assistant message carrying the error.
    async fn report_failure(&self, error: String, signal: &Signal) {
        let model = self.0.state().model.clone();
        let failure = message(json!({
            "role": "assistant", "content": [{ "type": "text", "text": "" }],
            "api": model["api"], "provider": model["provider"], "model": model["id"],
            "usage": empty_usage(),
            "stopReason": if signal.is_aborted() { "aborted" } else { "error" },
            "errorMessage": error, "timestamp": now_ms(),
        }));
        let events = [
            AgentEvent::MessageStart {
                message: failure.clone(),
            },
            AgentEvent::MessageEnd {
                message: failure.clone(),
                provider_request: None,
            },
            AgentEvent::TurnEnd {
                message: failure.clone(),
                tool_results: Vec::new(),
            },
            AgentEvent::AgentEnd {
                messages: vec![failure],
                aborted: false,
            },
        ];
        for event in &events {
            if let Err(error) = self.publish(event, signal).await {
                // The listener that cannot take the failure is the only one left to tell.
                self.0.state().error_message = Some(error);
                return;
            }
        }
    }

    async fn publish(&self, event: &AgentEvent, signal: &Signal) -> Result {
        let listeners: Vec<Arc<dyn Listener>> = {
            let mut state = self.0.state();
            state.reduce(event);
            state
                .listeners
                .iter()
                .map(|(_, listener)| listener.clone())
                .collect()
        };
        for listener in listeners {
            listener.on_event(event, signal).await?;
        }
        Ok(())
    }
}
