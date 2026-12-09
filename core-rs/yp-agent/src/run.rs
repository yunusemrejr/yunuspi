//! One run: turns until there is nothing left to answer (`agent-loop.js`).

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::event::{AgentEvent, ProviderRequest};
use crate::execute;
use crate::hooks::{Hooks, TurnContext};
use crate::message::{Message, contains, message, stop_reason};
use crate::signal::Signal;
use crate::stream::{ModelStream, StreamEvent, StreamRequest, failed, settled};
use crate::tool::Tool;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ToolExecution {
    Sequential,
    #[default]
    Parallel,
}

/// A hook, listener or conversion failed; the run ends with this message.
pub(crate) type Result<T = ()> = std::result::Result<T, String>;

/// What the loop reads from and reports to the owner of the run.
pub(crate) trait Host: Send + Sync {
    fn emit(&self, event: AgentEvent) -> BoxFuture<'_, Result>;
    fn steering(&self) -> Vec<Message>;
    fn follow_up(&self) -> Vec<Message>;
    /// Removes the last offered batch from its queue and returns what is still wanted.
    fn consume(&self) -> Vec<Message>;
    fn has_interrupting_steering(&self) -> bool;
    fn take_appended(&self) -> Vec<Message>;
    /// The system prompt, tools, model and thinking level the owner holds now.
    fn setup(&self) -> Setup;
}

/// What a request is built from that the owner can change while a run is going.
pub(crate) struct Setup {
    pub system_prompt: String,
    pub tools: Vec<Arc<dyn Tool>>,
    pub model: Value,
    pub thinking_level: String,
}

pub(crate) struct Context {
    pub system_prompt: String,
    pub messages: Vec<Message>,
    pub tools: Vec<Arc<dyn Tool>>,
}

impl Context {
    pub fn tool(&self, name: &str) -> Option<&Arc<dyn Tool>> {
        self.tools
            .iter()
            .find(|tool| tool.definition().name == name)
    }
}

#[derive(Clone)]
pub(crate) struct Env<'a> {
    pub hooks: &'a dyn Hooks,
    pub stream: &'a dyn ModelStream,
    pub host: &'a dyn Host,
    pub signal: Signal,
    pub tool_execution: ToolExecution,
}

pub(crate) struct Run<'a> {
    env: Env<'a>,
    context: Context,
    model: Value,
    reasoning: Option<String>,
    new_messages: Vec<Message>,
}

/// The finished turn that `prepare_next_turn` is told about.
type Completed = (Message, Vec<Message>);

impl<'a> Run<'a> {
    pub fn new(env: Env<'a>, context: Context, model: Value, reasoning: Option<String>) -> Self {
        Self {
            env,
            context,
            model,
            reasoning,
            new_messages: Vec::new(),
        }
    }

    async fn emit(&self, event: AgentEvent) -> Result {
        self.env.host.emit(event).await
    }

    fn aborted(&self) -> bool {
        self.env.signal.is_aborted()
    }

    /// Announces a message and adds it to the transcript, unless it is no longer wanted.
    async fn deliver(&mut self, delivered: Message) -> Result<bool> {
        if !self.env.hooks.can_deliver(&delivered, &self.env.signal) {
            return Ok(false);
        }
        self.emit(AgentEvent::MessageStart {
            message: delivered.clone(),
        })
        .await?;
        self.emit(AgentEvent::MessageEnd {
            message: delivered.clone(),
            provider_request: None,
        })
        .await?;
        self.context.messages.push(delivered.clone());
        self.new_messages.push(delivered);
        Ok(true)
    }

    /// Starts from new prompt messages.
    pub async fn prompt(mut self, prompts: Vec<Message>) -> Result {
        self.emit(AgentEvent::AgentStart).await?;
        self.emit(AgentEvent::TurnStart).await?;
        let none = prompts.is_empty();
        for prompt in prompts {
            self.deliver(prompt).await?;
        }
        let has_request = none || !self.new_messages.is_empty();
        self.turns(has_request).await
    }

    /// Answers the transcript as it stands.
    pub async fn resume(self) -> Result {
        self.emit(AgentEvent::AgentStart).await?;
        self.emit(AgentEvent::TurnStart).await?;
        self.turns(true).await
    }

    async fn end(&self, aborted: bool) -> Result {
        self.emit(AgentEvent::AgentEnd {
            messages: self.new_messages.clone(),
            aborted,
        })
        .await
    }

    /// Context added outside the loop goes to the end, where it cannot split a tool call
    /// from its result.
    fn take_appended(&mut self) {
        for appended in self.env.host.take_appended() {
            if !contains(&self.context.messages, &appended) {
                self.context.messages.push(appended);
            }
        }
    }

    fn turn_context<'b>(&'b self, completed: &'b Completed) -> TurnContext<'b> {
        TurnContext {
            message: &completed.0,
            tool_results: &completed.1,
            messages: &self.context.messages,
            new_messages: &self.new_messages,
        }
    }

    /// Applies `prepare_next_turn`. `false` when the run was aborted meanwhile.
    async fn prepare(&mut self, completed: &Completed) -> Result<bool> {
        let next = self
            .env
            .hooks
            .prepare_next_turn(self.turn_context(completed), &self.env.signal)
            .await?;
        if self.aborted() {
            return Ok(false);
        }
        // A tool activated or dropped, a model chosen and the prompt rebuilt for them while the run
        // was going reach the next request, as the JavaScript core's `prepareNextTurn` returns the
        // agent's current prompt, tools, model and thinking level. An unchanged setup is the same
        // bytes as before.
        let held = self.env.host.setup();
        self.context.system_prompt = held.system_prompt;
        self.context.tools = held.tools;
        self.model = held.model;
        self.reasoning = (held.thinking_level != "off").then_some(held.thinking_level);
        if let Some(system_prompt) = next.system_prompt {
            self.context.system_prompt = system_prompt;
        }
        if let Some(messages) = next.messages {
            self.context.messages = messages;
        }
        if let Some(tools) = next.tools {
            self.context.tools = tools;
        }
        if let Some(model) = next.model {
            self.model = model;
        }
        if let Some(level) = next.thinking_level {
            self.reasoning = (level != "off").then_some(level);
        }
        Ok(true)
    }

    /// Delivers the selected batch. A stale selection is replaced at the same boundary.
    async fn deliver_pending(&mut self, pending: &mut Vec<Message>, more: bool) -> Result<usize> {
        let mut delivered = 0;
        while !pending.is_empty() && !self.aborted() {
            pending.clear();
            for queued in self.env.host.consume() {
                delivered += usize::from(self.deliver(queued).await?);
            }
            if more || delivered > 0 || self.aborted() {
                break;
            }
            *pending = self.env.host.steering();
        }
        Ok(delivered)
    }

    async fn turns(mut self, has_request: bool) -> Result {
        let host = self.env.host;
        let mut pending = if self.aborted() {
            Vec::new()
        } else {
            host.steering()
        };
        // A continuation that already drained one steer skips the first poll; ask again if
        // that steer could not be delivered.
        if !has_request && pending.is_empty() && !self.aborted() {
            pending = host.steering();
        }
        let mut pending_follow_up = false;
        let mut more_tool_calls = has_request;
        let mut completed: Option<Completed> = None;
        while !self.aborted() {
            while !self.aborted() && (more_tool_calls || !pending.is_empty()) {
                if let Some(last) = &completed {
                    if !self.prepare(last).await? {
                        break;
                    }
                    self.emit(AgentEvent::TurnStart).await?;
                    if self.aborted() {
                        break;
                    }
                    // Preparation can outlast a new correction; a staged follow-up stays
                    // queued when steering takes its place.
                    if pending.is_empty() || (pending_follow_up && host.has_interrupting_steering())
                    {
                        let steering = host.steering();
                        if !steering.is_empty() {
                            pending = steering;
                        }
                    }
                }
                if self.aborted() {
                    break;
                }
                if !pending.is_empty() {
                    pending_follow_up = false;
                }
                let delivered = self.deliver_pending(&mut pending, more_tool_calls).await?;
                if (!more_tool_calls && delivered == 0) || self.aborted() {
                    break;
                }
                self.take_appended();
                let response = self.respond().await?;
                self.new_messages.push(response.clone());
                if matches!(stop_reason(&response), "error" | "aborted") {
                    let aborted = self.aborted() || stop_reason(&response) == "aborted";
                    self.emit(AgentEvent::TurnEnd {
                        message: response,
                        tool_results: Vec::new(),
                    })
                    .await?;
                    return self.end(aborted).await;
                }
                let batch = execute::calls(&self.env, &self.context, &response).await?;
                more_tool_calls = batch.more;
                self.context.messages.extend(batch.results.iter().cloned());
                self.new_messages.extend(batch.results.iter().cloned());
                self.emit(AgentEvent::TurnEnd {
                    message: response.clone(),
                    tool_results: batch.results.clone(),
                })
                .await?;
                // Taken here so they precede later steering and next-turn compaction sees them.
                self.take_appended();
                if self.aborted() {
                    break;
                }
                let last = completed.insert((response, batch.results));
                let stop = self
                    .env
                    .hooks
                    .should_stop_after_turn(self.turn_context(last), &self.env.signal)
                    .await?;
                if self.aborted() {
                    break;
                }
                if stop {
                    return self.end(false).await;
                }
                pending = host.steering();
            }
            if self.aborted() {
                break;
            }
            let follow_up = host.follow_up();
            if follow_up.is_empty() {
                break;
            }
            pending = follow_up;
            pending_follow_up = true;
        }
        self.end(self.aborted()).await
    }

    /// Streams one assistant response into the transcript.
    async fn respond(&mut self) -> Result<Message> {
        let env = self.env.clone();
        let messages = env
            .hooks
            .transform_context(self.context.messages.clone(), &env.signal)
            .await?;
        let request = StreamRequest {
            model: self.model.clone(),
            reasoning: self.reasoning.clone(),
            system_prompt: self.context.system_prompt.clone(),
            messages: env.hooks.convert_to_llm(messages).await?,
            tools: self.context.tools.clone(),
        };
        let mut partial = None;
        let response = if env.signal.is_aborted() {
            let mut local = failed(&self.model, None, "aborted", "Request was aborted");
            local["usage"]["dispatchOutcome"] = json!("not-dispatched");
            message(local)
        } else {
            let (sender, mut events) = mpsc::unbounded_channel();
            let mut work = env.stream.stream(request, env.signal.clone(), sender);
            let result = loop {
                tokio::select! {
                    biased;
                    () = env.signal.aborted() => break None,
                    Some(event) = events.recv() => self.streamed(event, &mut partial).await?,
                    result = &mut work => break Some(result),
                }
            };
            drop(work);
            // What had already arrived is still reported.
            while let Ok(event) = events.try_recv() {
                self.streamed(event, &mut partial).await?;
            }
            match result {
                // A response that completed stands, even if the run is aborted right after.
                Some(result) => settled(&self.model, partial.as_ref(), result),
                None => message(failed(
                    &self.model,
                    partial.as_ref(),
                    "aborted",
                    "Request was aborted",
                )),
            }
        };
        match self.context.messages.last_mut() {
            Some(last) if partial.is_some() => *last = response.clone(),
            _ => {
                self.context.messages.push(response.clone());
                self.emit(AgentEvent::MessageStart {
                    message: response.clone(),
                })
                .await?;
            }
        }
        self.emit(AgentEvent::MessageEnd {
            message: response.clone(),
            provider_request: Some(ProviderRequest {
                model: self.model.clone(),
                reasoning: self.reasoning.clone(),
            }),
        })
        .await?;
        Ok(response)
    }

    async fn streamed(&mut self, event: StreamEvent, partial: &mut Option<Message>) -> Result {
        let latest = message(event.partial);
        if event.event["type"] == "start" {
            *partial = Some(latest.clone());
            self.context.messages.push(latest.clone());
            return self
                .emit(AgentEvent::MessageStart { message: latest })
                .await;
        }
        if partial.is_none() {
            return Ok(());
        }
        *partial = Some(latest.clone());
        if let Some(last) = self.context.messages.last_mut() {
            *last = latest.clone();
        }
        self.emit(AgentEvent::MessageUpdate {
            event: event.event,
            message: latest,
        })
        .await
    }
}
