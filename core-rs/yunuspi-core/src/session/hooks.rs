//! What the loop asks of the session.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedSender;
use yp_agent::adapter::{Outgoing, Rewrite};
use yp_agent::{
    AfterToolCall, Agent, BoxFuture, Hooks, Message, ModelStream, NextTurn, Signal, StreamEvent,
    StreamRequest, ToolCallContext, TurnContext, Verdict, message,
};
use yp_policy::compaction::is_flat_plan;

use super::record::{Recorder, protocol};
use super::{Runtime, State, lock, text, unknown_tool};
use crate::config::Config;
use crate::port::HostPort;

/// Marks each response with how it is paid for, as the JavaScript core does. With a host attached
/// the host decides: it stamps the responses of the models it streams, and tells the native stream
/// whether the account is a flat-rate plan; `auth.json` is read only without a host.
pub struct Billed {
    pub stream: Box<dyn ModelStream>,
    pub agent_dir: PathBuf,
    pub port: HostPort,
}

impl ModelStream for Billed {
    fn stream(
        &self,
        request: StreamRequest,
        signal: Signal,
        events: UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        let provider = text(&request.model, "provider");
        let flat = is_flat_plan(&provider)
            || (!self.port.is_attached() && Config::uses_oauth(&self.agent_dir, &provider));
        Box::pin(async move {
            let mut response = self.stream.stream(request, signal, events).await?;
            if response["usage"]["cost"].is_object() {
                let billing = &mut response["usage"]["cost"]["billing"];
                if billing.as_str().is_none_or(str::is_empty) {
                    *billing = if flat { "subscription" } else { "metered" }.into();
                }
            }
            Ok(response)
        })
    }
}

/// Shown for a tool call when the extension host cannot be asked, because the handlers that
/// guard tools cannot be skipped.
const HOST_STOPPED: &str =
    "The extension host has stopped; tools are blocked until YunusPi restarts.";

/// Shown for a tool call whose guarding handlers did not answer in time.
const GUARD_SILENT: &str = "The extension handlers that guard tools did not answer in time, so this call was not run. Try it again.";

/// The conversion for the model, and the extension handlers' say over context and tools.
pub struct SessionHooks {
    pub state: Arc<State>,
    pub recorder: Arc<Recorder>,
}

impl SessionHooks {
    /// What the handlers answered, or that nobody was asked: no host is attached, or the run was
    /// aborted meanwhile (the loop then ends the call itself). A host that stays silent past the
    /// deadline is reported as such, because what that costs depends on the hook.
    async fn ask_host(&self, event: Value, signal: &Signal) -> Result<Asked, String> {
        let port = &self.state.port;
        if !port.is_attached() {
            return Ok(Asked::Unasked);
        }
        let kind = event["type"].as_str().unwrap_or_default().to_owned();
        let timeout_ms = hook_timeout_ms(std::env::var("YUNUSPI_HOOK_TIMEOUT_MS").ok().as_deref());
        ask_pending(port.emit(event), signal, timeout_ms)
            .await
            .map_err(|error| self.state.host_failed(&kind, &error))
    }

    /// The handlers' answer, or `None` when no host is attached, the run was aborted meanwhile
    /// or the host stayed silent: a hook that only adds to a result or the context is skipped.
    async fn ask(&self, event: Value, signal: &Signal) -> Result<Option<Value>, String> {
        let kind = event["type"].as_str().unwrap_or_default().to_owned();
        Ok(match self.ask_host(event, signal).await? {
            Asked::Answer(answer) => Some(answer),
            Asked::Unasked => None,
            Asked::TimedOut => {
                eprintln!(
                    "Warning: extension hook {kind} timed out; continuing without its result."
                );
                None
            }
        })
    }
}

const DEFAULT_HOOK_TIMEOUT_MS: u64 = 60_000;

fn hook_timeout_ms(value: Option<&str>) -> u64 {
    value
        .and_then(|value| value.parse().ok())
        .unwrap_or(DEFAULT_HOOK_TIMEOUT_MS)
}

pub(super) fn current_hook_timeout_ms() -> u64 {
    hook_timeout_ms(std::env::var("YUNUSPI_HOOK_TIMEOUT_MS").ok().as_deref())
}

/// How a request to the extension host ended.
#[derive(Debug, PartialEq)]
pub(super) enum Asked {
    Answer(Value),
    /// Nobody was asked: no host is attached, or the run was aborted.
    Unasked,
    /// No answer by the deadline; the request's waiter is dropped.
    TimedOut,
}

pub(super) async fn ask_pending(
    pending: impl Future<Output = Result<Value, String>>,
    signal: &Signal,
    timeout_ms: u64,
) -> Result<Asked, String> {
    tokio::select! {
        biased;
        () = signal.aborted() => Ok(Asked::Unasked),
        answer = async {
            if timeout_ms == 0 {
                Some(pending.await)
            } else {
                tokio::time::timeout(Duration::from_millis(timeout_ms), pending).await.ok()
            }
        } => match answer {
            Some(answer) => answer.map(Asked::Answer),
            None => Ok(Asked::TimedOut),
        },
    }
}

impl Hooks for SessionHooks {
    /// The end of a turn: its tool results are in, so the context messages held meanwhile can join.
    fn flush_deferred_messages(&self, agent: &Agent) {
        self.recorder.record_held(agent);
    }

    fn transform_context<'a>(
        &'a self,
        messages: Vec<Message>,
        signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Vec<Message>, String>> {
        // Every request of the run starts here, with the tool results so far.
        self.state.seen.delivered();
        Box::pin(async move {
            let held: Vec<Value> = messages.iter().map(|held| Value::clone(held)).collect();
            let event = json!({ "type": "context", "messages": held });
            let answer = self.ask(event, signal).await?;
            let replaced = answer
                .as_ref()
                .and_then(|answer| answer["messages"].as_array());
            Ok(match replaced {
                Some(replaced) => replaced.iter().cloned().map(message).collect(),
                None => messages,
            })
        })
    }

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

    /// The thinking level an extension or the user set while the run was going applies to the
    /// next request of the run, as the JavaScript core's `prepareNextTurn` returns the agent's
    /// current level. A reply that spent its whole output limit on reasoning is retried one
    /// step lower inside the same run.
    fn prepare_next_turn<'a>(
        &'a self,
        _turn: TurnContext<'a>,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<NextTurn, String>> {
        Box::pin(std::future::ready(Ok(NextTurn {
            thinking_level: Some(lock(&self.state.thinking).clone()),
            ..NextTurn::default()
        })))
    }

    fn unknown_tool(&self, name: &str, offered: &[&str]) -> Option<String> {
        unknown_tool::hint(name, offered, &lock(&self.state.registered_tools))
    }

    fn before_tool_call<'a>(
        &'a self,
        context: ToolCallContext<'a>,
        args: &'a mut Value,
        signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Verdict, String>> {
        Box::pin(async move {
            let event = json!({
                "type": "tool_call", "toolName": context.call["name"],
                "toolCallId": context.call["id"], "input": args.clone(),
            });
            Ok(tool_call_verdict(self.ask_host(event, signal).await, args))
        })
    }

    fn after_tool_call<'a>(
        &'a self,
        context: ToolCallContext<'a>,
        args: &'a Value,
        result: &'a Value,
        is_error: bool,
        signal: &'a Signal,
    ) -> BoxFuture<'a, Result<AfterToolCall, String>> {
        Box::pin(async move {
            let content = match &result["content"] {
                Value::Null => json!([]),
                content => content.clone(),
            };
            let event = json!({
                "type": "tool_result", "toolName": context.call["name"],
                "toolCallId": context.call["id"], "input": args, "content": content,
                "details": result["details"], "isError": is_error, "usage": result["usage"],
            });
            let Some(answer) = self.ask(event, signal).await? else {
                return Ok(AfterToolCall::default());
            };
            let present = |key: &str| Some(answer[key].clone()).filter(|value| !value.is_null());
            Ok(AfterToolCall {
                content: present("content"),
                details: present("details"),
                usage: present("usage"),
                terminate: None,
                is_error: answer["isError"].as_bool(),
            })
        })
    }
}

/// What the handlers that guard tools decided about one call, and the arguments they left it with.
fn tool_call_verdict(asked: Result<Asked, String>, args: &mut Value) -> Verdict {
    match asked {
        Ok(Asked::Answer(answer)) => {
            if answer["input"].is_object() {
                *args = answer["input"].clone();
            }
            Verdict {
                block: answer["block"] == true,
                reason: answer["reason"].as_str().map(str::to_owned),
                terminate: answer["terminate"] == true,
            }
        }
        Ok(Asked::Unasked) => Verdict::default(),
        // The handlers that guard tools cannot be skipped: a silent guard stops this call, and
        // the run goes on so the model can try again or change course.
        Ok(Asked::TimedOut) => Verdict {
            block: true,
            reason: Some(GUARD_SILENT.to_owned()),
            terminate: false,
        },
        // The run ends with the failure; the tool does not run and the loop stops after this
        // batch.
        Err(_) => Verdict {
            block: true,
            reason: Some(HOST_STOPPED.to_owned()),
            terminate: true,
        },
    }
}

/// Lets the extension handlers see and change each model request, as `before_provider_headers`
/// and `before_provider_request`.
pub struct HostRewrite {
    pub port: HostPort,
}

impl Rewrite for HostRewrite {
    fn rewrite<'a>(
        &'a self,
        mut outgoing: Outgoing,
        signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Outgoing, String>> {
        Box::pin(async move {
            if !self.port.is_attached() {
                return Ok(outgoing);
            }
            if signal.is_aborted() {
                return Err("Operation aborted".to_owned());
            }
            let failed = |event: &str, error: String| {
                format!("The extension host failed on {event}: {error}")
            };
            let timeout_ms = current_hook_timeout_ms();
            let headers = json!({ "type": "before_provider_headers", "headers": outgoing.headers });
            match ask_pending(self.port.emit(headers), signal, timeout_ms)
                .await
                .map_err(|error| failed("before_provider_headers", error))?
            {
                Asked::Answer(answer) => {
                    if let Some(changed) = answer["headers"].as_object() {
                        outgoing.headers = changed.clone();
                    }
                }
                Asked::Unasked => return Err("Operation aborted".to_owned()),
                Asked::TimedOut => {
                    eprintln!(
                        "Warning: extension hook before_provider_headers timed out; continuing without its result."
                    );
                }
            }
            let request = json!({
                "type": "before_provider_request", "payload": outgoing.body, "model": outgoing.model,
            });
            match ask_pending(self.port.emit(request), signal, timeout_ms)
                .await
                .map_err(|error| failed("before_provider_request", error))?
            {
                Asked::Answer(answer) => {
                    if !answer["payload"].is_null() {
                        outgoing.body = answer["payload"].clone();
                    }
                }
                Asked::Unasked => return Err("Operation aborted".to_owned()),
                Asked::TimedOut => {
                    eprintln!(
                        "Warning: extension hook before_provider_request timed out; continuing without its result."
                    );
                }
            }
            Ok(outgoing)
        })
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
        context.seen = Some(state.seen.clone());
        context.session = Some(yp_tools::Session {
            id: store.session_id().to_owned(),
            file: Some(store.path().display().to_string()),
            thinking_level: Some(lock(&state.thinking).clone()),
        });
        context
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timed_out_hook_drops_its_waiter() {
        let (_aborter, signal) = yp_agent::abort_pair();
        let (sender, receiver) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            ask_pending(
                async { receiver.await.expect("sender remains alive") },
                &signal,
                10,
            ),
        )
        .await
        .expect("hook must not hang");
        assert_eq!(result.unwrap(), Asked::TimedOut);
        assert!(
            sender.is_closed(),
            "timed-out request waiter must be dropped"
        );
    }

    #[test]
    fn a_silent_guard_blocks_the_call_without_ending_the_run() {
        let mut args = json!({ "command": "ls" });
        let verdict = tool_call_verdict(Ok(Asked::TimedOut), &mut args);
        assert!(verdict.block && !verdict.terminate);
        assert_eq!(verdict.reason.as_deref(), Some(GUARD_SILENT));
        assert_eq!(args, json!({ "command": "ls" }));
    }

    #[test]
    fn an_unasked_or_stopped_host_and_an_answer_keep_their_verdicts() {
        let mut args = json!({ "command": "ls" });
        let open = tool_call_verdict(Ok(Asked::Unasked), &mut args);
        assert!(!open.block && !open.terminate && open.reason.is_none());
        let stopped = tool_call_verdict(Err("gone".into()), &mut args);
        assert!(stopped.block && stopped.terminate);
        assert_eq!(stopped.reason.as_deref(), Some(HOST_STOPPED));
        let answer = json!({ "block": true, "reason": "no", "input": { "command": "pwd" } });
        let decided = tool_call_verdict(Ok(Asked::Answer(answer)), &mut args);
        assert!(decided.block && !decided.terminate);
        assert_eq!(decided.reason.as_deref(), Some("no"));
        assert_eq!(args, json!({ "command": "pwd" }));
    }

    #[test]
    fn timeout_config_defaults_and_allows_zero() {
        assert_eq!(hook_timeout_ms(None), 60_000);
        assert_eq!(hook_timeout_ms(Some("invalid")), 60_000);
        assert_eq!(hook_timeout_ms(Some("-1")), 60_000);
        assert_eq!(hook_timeout_ms(Some("0")), 0);
        assert_eq!(hook_timeout_ms(Some("12")), 12);
    }
}
