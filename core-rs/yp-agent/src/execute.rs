//! Running the tool calls of one response.

use std::sync::Arc;

use futures_util::stream::{self, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::event::AgentEvent;
use crate::hooks::ToolCallContext;
use crate::message::{Message, message, now_ms, stop_reason};
use crate::run::{Context, Env, Result, ToolExecution};
use crate::tool::{Tool, ToolFailure, Updates};
use crate::validate::validate_arguments;

/// How many calls of one response run at once; the rest wait their turn.
const MAX_PARALLEL_CALLS: usize = 10;

pub(crate) struct Batch {
    pub results: Vec<Message>,
    /// Whether the model is asked again.
    pub more: bool,
}

struct Call<'a> {
    value: &'a Value,
    id: &'a str,
    name: &'a str,
}

impl<'a> Call<'a> {
    fn new(value: &'a Value) -> Self {
        Self {
            value,
            id: value["id"].as_str().unwrap_or_default(),
            name: value["name"].as_str().unwrap_or_default(),
        }
    }
}

struct Finished {
    result: Value,
    is_error: bool,
}

impl Finished {
    fn error(text: impl Into<String>) -> Self {
        Self::failed(text.into(), None)
    }

    fn failed(text: String, details: Option<Value>) -> Self {
        Self {
            result: json!({
                "content": [{ "type": "text", "text": text }],
                "details": details.unwrap_or_else(|| json!({})),
            }),
            is_error: true,
        }
    }

    fn aborted() -> Self {
        Self::error("Operation aborted")
    }

    fn deferred() -> Self {
        Self::error(
            "Tool call deferred because a user steering message is waiting. Reconsider it after reading the new instruction.",
        )
    }

    fn terminates(&self) -> bool {
        self.result["terminate"] == true
    }
}

enum Prepared {
    Immediate(Finished),
    Ready(Arc<dyn Tool>, Value),
}

/// A parallel call after preflight: already answered, or still to run.
enum Entry {
    Done(Finished, Message),
    Run(Arc<dyn Tool>, Value),
}

/// The results of one group and whether every one of them asked to stop.
#[derive(Default)]
struct Group {
    results: Vec<Message>,
    terminate: bool,
}

fn terminates(finished: &[(Finished, Message)]) -> bool {
    !finished.is_empty() && finished.iter().all(|(done, _)| done.terminates())
}

pub(crate) async fn calls(env: &Env<'_>, context: &Context, assistant: &Message) -> Result<Batch> {
    let calls: Vec<Call> = assistant["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "toolCall")
        .map(Call::new)
        .collect();
    if calls.is_empty() {
        return Ok(Batch {
            results: Vec::new(),
            more: false,
        });
    }
    let runner = Runner {
        env,
        context,
        assistant,
    };
    // A response cut off by the token limit may carry truncated arguments: run none of it.
    let mut group = if stop_reason(assistant) == "length" {
        runner
            .reject(&calls, |name| {
                format!("Tool call \"{name}\" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.")
            })
            .await?
    } else {
        runner.all(&calls).await?
    };
    if env.signal.is_aborted() && group.results.len() < calls.len() {
        let skipped = runner
            .reject(&calls[group.results.len()..], |_| {
                "Tool call was not executed because the operation was aborted.".to_owned()
            })
            .await?;
        group.results.extend(skipped.results);
    }
    Ok(Batch {
        results: group.results,
        more: !group.terminate,
    })
}

struct Runner<'a, 'e> {
    env: &'a Env<'e>,
    context: &'a Context,
    assistant: &'a Message,
}

impl Runner<'_, '_> {
    async fn emit(&self, event: AgentEvent) -> Result {
        self.env.host.emit(event).await
    }

    async fn start(&self, call: &Call<'_>) -> Result {
        self.emit(AgentEvent::ToolExecutionStart {
            id: call.id.to_owned(),
            name: call.name.to_owned(),
            args: call.value["arguments"].clone(),
        })
        .await
    }

    /// Reports the end of a call and builds its result message.
    async fn end(&self, call: &Call<'_>, finished: &Finished) -> Result<Message> {
        let result = &finished.result;
        self.emit(AgentEvent::ToolExecutionEnd {
            id: call.id.to_owned(),
            name: call.name.to_owned(),
            result: result.clone(),
            is_error: finished.is_error,
        })
        .await?;
        let content = match &result["content"] {
            Value::Null => json!([]),
            content => content.clone(),
        };
        let mut out = json!({
            "role": "toolResult", "toolCallId": call.id, "toolName": call.name,
            "content": content, "isError": finished.is_error, "timestamp": now_ms(),
        });
        for key in ["details", "usage"] {
            if let Some(value) = result.get(key) {
                out[key] = value.clone();
            }
        }
        if let Some(names) = result["addedToolNames"].as_array()
            && !names.is_empty()
        {
            out["addedToolNames"] = Value::Array(names.clone());
        }
        Ok(message(out))
    }

    async fn announce(&self, result: &Message) -> Result {
        self.emit(AgentEvent::MessageStart {
            message: result.clone(),
        })
        .await?;
        self.emit(AgentEvent::MessageEnd {
            message: result.clone(),
            provider_request: None,
        })
        .await
    }

    async fn reject(&self, calls: &[Call<'_>], reason: impl Fn(&str) -> String) -> Result<Group> {
        let mut group = Group::default();
        for call in calls {
            self.start(call).await?;
            let result = self.end(call, &Finished::error(reason(call.name))).await?;
            self.announce(&result).await?;
            group.results.push(result);
        }
        Ok(group)
    }

    fn sequential_tool(&self, call: &Call<'_>) -> bool {
        self.context
            .tool(call.name)
            .is_some_and(|tool| tool.definition().sequential)
    }

    /// A sequential tool is a full barrier; independent calls around it run in parallel.
    async fn all(&self, calls: &[Call<'_>]) -> Result<Group> {
        if self.env.signal.is_aborted() {
            return Ok(Group::default());
        }
        if self.env.tool_execution == ToolExecution::Sequential {
            return self.sequential(calls).await;
        }
        let mut results = Vec::new();
        let mut terminate = true;
        let mut rest = calls;
        while let Some(first) = rest.first() {
            let barrier = self.sequential_tool(first);
            let length = if barrier {
                1
            } else {
                rest.iter()
                    .position(|call| self.sequential_tool(call))
                    .unwrap_or(rest.len())
            };
            let (group, later) = rest.split_at(length);
            let group = if barrier {
                self.sequential(group).await?
            } else {
                self.parallel(group).await?
            };
            terminate &= group.terminate;
            results.extend(group.results);
            rest = later;
            if self.env.signal.is_aborted() {
                break;
            }
        }
        Ok(Group { results, terminate })
    }

    async fn sequential(&self, calls: &[Call<'_>]) -> Result<Group> {
        let mut finished = Vec::new();
        for call in calls {
            self.start(call).await?;
            let done = match self.prepare(call).await {
                Prepared::Immediate(done) => done,
                Prepared::Ready(tool, args) => self.execute(call, tool, args).await?,
            };
            let result = self.end(call, &done).await?;
            self.announce(&result).await?;
            finished.push((done, result));
            if self.env.signal.is_aborted() {
                break;
            }
        }
        Ok(Group {
            terminate: terminates(&finished),
            results: finished.into_iter().map(|(_, result)| result).collect(),
        })
    }

    /// Calls are prepared in order, run together up to the limit, and announced in order.
    async fn parallel(&self, calls: &[Call<'_>]) -> Result<Group> {
        let mut entries = Vec::new();
        for call in calls {
            self.start(call).await?;
            let entry = match self.prepare(call).await {
                Prepared::Immediate(done) => {
                    let result = self.ready(call, &done).await?;
                    Entry::Done(done, result)
                }
                Prepared::Ready(tool, args) => Entry::Run(tool, args),
            };
            entries.push((call, entry));
            if self.env.signal.is_aborted() {
                break;
            }
        }
        let running = entries.into_iter().map(|(call, entry)| async move {
            let (tool, args) = match entry {
                Entry::Done(done, result) => return Ok((done, result)),
                Entry::Run(tool, args) => (tool, args),
            };
            let done = if self.env.signal.is_aborted() {
                Finished::aborted()
            } else {
                self.execute(call, tool, args).await?
            };
            let result = self.ready(call, &done).await?;
            Ok((done, result))
        });
        // Not `buffered`: there a slow first call would keep the ones past the limit waiting.
        let running = running.into_iter().enumerate();
        let running = running.map(|(at, call)| async move { (at, call.await) });
        let mut finished: Vec<_> = stream::iter(running)
            .buffer_unordered(MAX_PARALLEL_CALLS)
            .collect()
            .await;
        finished.sort_unstable_by_key(|(at, _)| *at);
        let finished = finished.into_iter().map(|(_, done)| done);
        let finished = finished.collect::<Result<Vec<_>>>()?;
        for (_, result) in &finished {
            self.announce(result).await?;
        }
        Ok(Group {
            terminate: terminates(&finished),
            results: finished.into_iter().map(|(_, result)| result).collect(),
        })
    }

    async fn ready(&self, call: &Call<'_>, done: &Finished) -> Result<Message> {
        let result = self.end(call, done).await?;
        self.emit(AgentEvent::ToolResultReady {
            message: result.clone(),
        })
        .await?;
        Ok(result)
    }

    fn hook_context<'b>(&'b self, call: &'b Call<'_>) -> ToolCallContext<'b> {
        ToolCallContext {
            assistant: self.assistant,
            call: call.value,
        }
    }

    async fn prepare(&self, call: &Call<'_>) -> Prepared {
        let immediate = Prepared::Immediate;
        if self.env.signal.is_aborted() {
            return immediate(Finished::aborted());
        }
        if self.env.host.has_interrupting_steering() {
            return immediate(Finished::deferred());
        }
        let Some(tool) = self.context.tool(call.name) else {
            let offered = self.context.tools.iter();
            let offered: Vec<_> = offered.map(|tool| &*tool.definition().name).collect();
            let hint = self.env.hooks.unknown_tool(call.name, &offered);
            let hint = hint.map(|hint| format!(". {hint}")).unwrap_or_default();
            return immediate(Finished::error(format!(
                "Tool {} not found{hint}",
                call.name
            )));
        };
        let validated = tool
            .prepare_arguments(call.value["arguments"].clone(), &self.env.signal)
            .await
            .and_then(|args| {
                validate_arguments(tool.definition(), &args, &call.value["arguments"])
            });
        if self.env.signal.is_aborted() {
            return immediate(Finished::aborted());
        }
        let mut args = match validated {
            Ok(args) => args,
            Err(error) => return immediate(Finished::error(error)),
        };
        let verdict = self
            .env
            .hooks
            .before_tool_call(self.hook_context(call), &mut args, &self.env.signal)
            .await;
        let verdict = match verdict {
            Ok(verdict) => verdict,
            Err(error) => return immediate(Finished::error(error)),
        };
        if self.env.signal.is_aborted() {
            return immediate(Finished::aborted());
        }
        if verdict.block {
            let reason = verdict.reason.filter(|reason| !reason.is_empty());
            let mut done =
                Finished::error(reason.unwrap_or_else(|| "Tool execution was blocked".to_owned()));
            if verdict.terminate {
                done.result["terminate"] = true.into();
            }
            return immediate(done);
        }
        Prepared::Ready(tool.clone(), args)
    }

    /// Steering can arrive while a hook or another tool runs: a call not yet started waits.
    async fn execute(&self, call: &Call<'_>, tool: Arc<dyn Tool>, args: Value) -> Result<Finished> {
        if self.env.host.has_interrupting_steering() {
            return Ok(Finished::deferred());
        }
        let done = self.invoke(call, tool.as_ref(), args.clone()).await?;
        Ok(self.review(call, &args, done).await)
    }

    async fn invoke(&self, call: &Call<'_>, tool: &dyn Tool, args: Value) -> Result<Finished> {
        self.emit(AgentEvent::ToolRunBegin {
            id: call.id.to_owned(),
            name: call.name.to_owned(),
        })
        .await?;
        // Every call of a group is announced before any of them runs.
        tokio::task::yield_now().await;
        let (sender, mut updates) = mpsc::unbounded_channel();
        let mut work = tool.execute(call.id, args, self.env.signal.clone(), Updates(sender));
        let update = |partial| AgentEvent::ToolExecutionUpdate {
            id: call.id.to_owned(),
            name: call.name.to_owned(),
            args: call.value["arguments"].clone(),
            partial,
        };
        let outcome = loop {
            tokio::select! {
                biased;
                Some(partial) = updates.recv() => self.emit(update(partial)).await?,
                outcome = &mut work => break outcome,
            }
        };
        updates.close();
        while let Ok(partial) = updates.try_recv() {
            self.emit(update(partial)).await?;
        }
        Ok(match outcome {
            Ok(result) => Finished {
                is_error: result["isError"] == true,
                result,
            },
            Err(ToolFailure { message, details }) => Finished::failed(message, details),
        })
    }

    async fn review(&self, call: &Call<'_>, args: &Value, mut done: Finished) -> Finished {
        let after = self
            .env
            .hooks
            .after_tool_call(
                self.hook_context(call),
                args,
                &done.result,
                done.is_error,
                &self.env.signal,
            )
            .await;
        let after = match after {
            Ok(after) => after,
            Err(error) => return Finished::error(error),
        };
        let replaced = [
            ("content", after.content),
            ("details", after.details),
            ("usage", after.usage),
            ("terminate", after.terminate.map(Value::Bool)),
        ];
        for (key, value) in replaced {
            if let Some(value) = value {
                done.result[key] = value;
            }
        }
        done.is_error = after.is_error.unwrap_or(done.is_error);
        done
    }
}
