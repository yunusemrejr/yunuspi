//! The tools a run offers and how a response's calls are ordered, with a scripted model and
//! stand-in tools; nothing leaves the process.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::future::{BoxFuture, ready};
use serde_json::{Value, json};
use tokio::sync::{Barrier, mpsc};
use yp_agent::adapter::builtin_tools;
use yp_agent::{
    Agent, AgentOptions, Hooks, ModelStream, Signal, StreamEvent, StreamRequest, Tool,
    ToolDefinition, ToolFailure, Updates,
};
use yp_tools::Context;

struct Plain;
impl Hooks for Plain {}

/// What one request offered the model.
#[derive(Debug, Clone, PartialEq)]
struct Offer {
    model: String,
    reasoning: Option<String>,
    system_prompt: String,
    tools: Vec<String>,
}

/// Answers each request with the next scripted message and records what it was offered.
struct Scripted {
    replies: Mutex<VecDeque<Value>>,
    offers: Arc<Mutex<Vec<Offer>>>,
}

impl ModelStream for Scripted {
    fn stream(
        &self,
        request: StreamRequest,
        _signal: Signal,
        _events: mpsc::UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        self.offers.lock().unwrap().push(Offer {
            model: request.model["id"].as_str().unwrap_or_default().to_owned(),
            reasoning: request.reasoning.clone(),
            system_prompt: request.system_prompt,
            tools: request
                .tools
                .iter()
                .map(|tool| tool.definition().name.clone())
                .collect(),
        });
        let reply = self.replies.lock().unwrap().pop_front();
        Box::pin(ready(reply.ok_or_else(|| "no reply scripted".to_owned())))
    }
}

fn assistant(content: Value, stop: &str) -> Value {
    json!({
        "role": "assistant", "content": content, "api": "test", "provider": "test", "model": "m",
        "stopReason": stop, "timestamp": 1,
        "usage": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 } },
    })
}

fn calls(calls: &[(&str, &str, Value)]) -> Value {
    let blocks: Vec<Value> = calls
        .iter()
        .map(|(id, name, arguments)| {
            json!({ "type": "toolCall", "id": id, "name": name, "arguments": arguments })
        })
        .collect();
    assistant(Value::Array(blocks), "toolUse")
}

fn finished() -> Value {
    assistant(json!([{ "type": "text", "text": "done" }]), "stop")
}

type Run = Box<dyn Fn(&str) -> BoxFuture<'static, String> + Send + Sync>;

/// A tool that answers with whatever `run` says for the call.
struct Stand {
    definition: ToolDefinition,
    run: Run,
}

impl Stand {
    fn tool(definition: ToolDefinition, run: Run) -> Arc<dyn Tool> {
        Arc::new(Self { definition, run })
    }

    fn named(name: &str, run: Run) -> Arc<dyn Tool> {
        let definition = ToolDefinition {
            name: name.to_owned(),
            description: name.to_owned(),
            parameters: json!({ "type": "object", "properties": {} }),
            ..ToolDefinition::default()
        };
        Self::tool(definition, run)
    }
}

impl Tool for Stand {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }

    fn execute<'a>(
        &'a self,
        call_id: &'a str,
        _args: Value,
        _signal: Signal,
        _updates: Updates,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        let running = (self.run)(call_id);
        Box::pin(async move {
            let text = running.await;
            Ok(json!({ "content": [{ "type": "text", "text": text }] }))
        })
    }
}

fn says(text: &'static str) -> Run {
    Box::new(move |_| Box::pin(ready(text.to_owned())))
}

fn model() -> Value {
    json!({ "id": "m", "api": "test", "provider": "test" })
}

fn agent(replies: Vec<Value>, tools: Vec<Arc<dyn Tool>>) -> (Agent, Arc<Mutex<Vec<Offer>>>) {
    let offers = Arc::new(Mutex::new(Vec::new()));
    let stream = Scripted {
        replies: Mutex::new(replies.into()),
        offers: offers.clone(),
    };
    let mut options = AgentOptions::new(Arc::new(stream), Arc::new(Plain), model());
    options.system_prompt = "base prompt".to_owned();
    options.tools = tools;
    (Agent::new(options), offers)
}

/// The text of the tool result for `call_id`, and whether it was an error.
fn result_of(agent: &Agent, call_id: &str) -> (String, bool) {
    let messages = agent.messages();
    let held = messages
        .iter()
        .find(|held| held["role"] == "toolResult" && held["toolCallId"] == call_id)
        .unwrap_or_else(|| panic!("no result for {call_id}: {messages:?}"));
    let text = held["content"][0]["text"].as_str().unwrap_or_default();
    (text.to_owned(), held["isError"] == true)
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|name| (*name).to_owned()).collect()
}

/// A tool that changes the agent's tools and prompt the way the extension host does through
/// `set_active_tools`, while the run is going.
fn switch(
    name: &str,
    holder: &Arc<OnceLock<Agent>>,
    prompt: &'static str,
    to: &Arc<OnceLock<Vec<Arc<dyn Tool>>>>,
) -> Arc<dyn Tool> {
    let (holder, to) = (holder.clone(), to.clone());
    Stand::named(
        name,
        Box::new(move |_| {
            let agent = holder.get().expect("agent is set");
            agent.set_tools(to.get().expect("tools are set").clone());
            agent.set_system_prompt(prompt.to_owned());
            Box::pin(ready("switched".to_owned()))
        }),
    )
}

#[tokio::test]
async fn a_tool_activated_during_the_run_is_offered_and_found_at_its_next_turn() {
    let holder = Arc::new(OnceLock::new());
    let after = Arc::new(OnceLock::new());
    let activate = switch("activate", &holder, "prompt with later", &after);
    let later = Stand::named("later", says("later ran"));
    after.set(vec![activate.clone(), later]).ok();
    let replies = vec![
        calls(&[("c1", "activate", json!({}))]),
        calls(&[("c2", "later", json!({}))]),
        finished(),
    ];
    let (agent, offers) = agent(replies, vec![activate]);
    holder.set(agent.clone()).ok();
    agent.prompt_text("go", Vec::new()).await.unwrap();

    let offers = offers.lock().unwrap().clone();
    assert_eq!(offers.len(), 3, "{offers:?}");
    assert_eq!(offers[0].tools, names(&["activate"]));
    assert_eq!(offers[0].system_prompt, "base prompt");
    assert_eq!(offers[1].tools, names(&["activate", "later"]));
    assert_eq!(offers[1].system_prompt, "prompt with later");
    assert_eq!(result_of(&agent, "c2"), ("later ran".to_owned(), false));
}

#[tokio::test]
async fn a_tool_deactivated_during_the_run_is_no_longer_offered() {
    let holder = Arc::new(OnceLock::new());
    let after = Arc::new(OnceLock::new());
    let drop_b = switch("drop_b", &holder, "prompt without b", &after);
    let b = Stand::named("b", says("b ran"));
    after.set(vec![drop_b.clone()]).ok();
    let replies = vec![
        calls(&[("c1", "drop_b", json!({}))]),
        calls(&[("c2", "b", json!({}))]),
        finished(),
    ];
    let (agent, offers) = agent(replies, vec![drop_b, b]);
    holder.set(agent.clone()).ok();
    agent.prompt_text("go", Vec::new()).await.unwrap();

    let offers = offers.lock().unwrap().clone();
    assert_eq!(offers[0].tools, names(&["drop_b", "b"]));
    assert_eq!(offers[1].tools, names(&["drop_b"]));
    let (text, is_error) = result_of(&agent, "c2");
    assert!(is_error && text.contains("not found"), "{text}");
}

#[tokio::test]
async fn a_model_and_thinking_level_chosen_during_the_run_answer_its_next_request() {
    let holder = Arc::new(OnceLock::<Agent>::new());
    let held = holder.clone();
    let change = Stand::named(
        "change_model",
        Box::new(move |_| {
            let agent = held.get().expect("agent is set");
            agent.set_model(json!({ "id": "m2", "api": "test", "provider": "test" }));
            agent.set_thinking_level("high".to_owned());
            Box::pin(ready("changed".to_owned()))
        }),
    );
    let replies = vec![calls(&[("c1", "change_model", json!({}))]), finished()];
    let (agent, offers) = agent(replies, vec![change]);
    holder.set(agent.clone()).ok();
    agent.prompt_text("go", Vec::new()).await.unwrap();

    let seen: Vec<(String, Option<String>)> = offers
        .lock()
        .unwrap()
        .iter()
        .map(|o| (o.model.clone(), o.reasoning.clone()))
        .collect();
    assert_eq!(
        seen,
        [
            ("m".to_owned(), None),
            ("m2".to_owned(), Some("high".to_owned()))
        ]
    );
}

#[tokio::test]
async fn an_unchanged_tool_set_and_prompt_are_sent_again_as_they_were() {
    let tools = vec![
        Stand::named("a", says("a ran")),
        Stand::named("b", says("b ran")),
    ];
    let replies = vec![calls(&[("c1", "a", json!({}))]), finished()];
    let (agent, offers) = agent(replies, tools);
    agent.prompt_text("go", Vec::new()).await.unwrap();

    let offers = offers.lock().unwrap().clone();
    assert_eq!(offers.len(), 2);
    assert_eq!(offers[0], offers[1]);
    assert_eq!(offers[1].system_prompt, "base prompt");
}

fn builtin(names: &[&str]) -> Vec<Arc<dyn Tool>> {
    let cwd = std::env::temp_dir();
    builtin_tools(names, move || Context::new(&cwd, &cwd)).unwrap()
}

/// A stand-in for a built-in tool: its real name and batching policy, no arguments, and `run`
/// for its behaviour.
fn like_builtin(name: &str, run: Run) -> Arc<dyn Tool> {
    let mut definition = builtin(&[name])[0].definition().clone();
    definition.parameters = json!({ "type": "object", "properties": {} });
    Stand::tool(definition, run)
}

type Log = Arc<Mutex<Vec<String>>>;

/// Logs `<label> start` and `<label> end` around a short pause.
fn logged(label: &str, log: &Log) -> Run {
    let (label, log) = (label.to_owned(), log.clone());
    Box::new(move |call_id| {
        let (label, log, call_id) = (label.clone(), log.clone(), call_id.to_owned());
        Box::pin(async move {
            log.lock().unwrap().push(format!("{label} {call_id} start"));
            tokio::time::sleep(Duration::from_millis(30)).await;
            log.lock().unwrap().push(format!("{label} {call_id} end"));
            call_id
        })
    })
}

fn position(log: &[String], entry: &str) -> usize {
    log.iter()
        .position(|held| held == entry)
        .unwrap_or_else(|| panic!("{entry} not in {log:?}"))
}

#[tokio::test]
async fn a_read_after_a_bash_in_one_message_waits_for_the_bash() {
    let log: Log = Arc::default();
    let tools = vec![
        like_builtin("bash", logged("bash", &log)),
        like_builtin("read", logged("read", &log)),
    ];
    let mut message = vec![("b", "bash", json!({}))];
    let reads = ["r1", "r2", "r3"];
    message.extend(reads.iter().map(|id| (*id, "read", json!({}))));
    let (agent, _offers) = agent(vec![calls(&message), finished()], tools);
    agent.prompt_text("go", Vec::new()).await.unwrap();

    let log = log.lock().unwrap().clone();
    let bash_ended = position(&log, "bash b end");
    for id in reads {
        assert!(
            position(&log, &format!("read {id} start")) > bash_ended,
            "{id} started before the bash finished: {log:?}"
        );
    }
    let order: Vec<String> = agent
        .messages()
        .iter()
        .filter(|held| held["role"] == "toolResult")
        .map(|held| held["toolCallId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(order, ["b", "r1", "r2", "r3"]);
}

#[tokio::test]
async fn a_bash_between_reads_splits_the_batch() {
    let log: Log = Arc::default();
    let tools = vec![
        like_builtin("bash", logged("bash", &log)),
        like_builtin("read", logged("read", &log)),
    ];
    let message = [
        ("r1", "read", json!({})),
        ("r2", "read", json!({})),
        ("b", "bash", json!({})),
        ("r3", "read", json!({})),
    ];
    let (agent, _offers) = agent(vec![calls(&message), finished()], tools);
    agent.prompt_text("go", Vec::new()).await.unwrap();

    let log = log.lock().unwrap().clone();
    let (bash_started, bash_ended) = (position(&log, "bash b start"), position(&log, "bash b end"));
    assert!(position(&log, "read r1 end") < bash_started, "{log:?}");
    assert!(position(&log, "read r2 end") < bash_started, "{log:?}");
    assert!(position(&log, "read r3 start") > bash_ended, "{log:?}");
}

#[tokio::test]
async fn read_only_calls_in_one_message_overlap() {
    // Each call waits for the other two to be running: serial execution never gets past it.
    let barrier = Arc::new(Barrier::new(3));
    let meet = |name: &str| {
        let barrier = barrier.clone();
        like_builtin(
            name,
            Box::new(move |_| {
                let barrier = barrier.clone();
                Box::pin(async move {
                    let met = tokio::time::timeout(Duration::from_secs(5), barrier.wait()).await;
                    if met.is_ok() { "overlapped" } else { "serial" }.to_owned()
                })
            }),
        )
    };
    let tools = vec![meet("read"), meet("grep"), meet("ls")];
    let message = [
        ("c1", "read", json!({})),
        ("c2", "grep", json!({})),
        ("c3", "ls", json!({})),
    ];
    let (agent, _offers) = agent(vec![calls(&message), finished()], tools);
    agent.prompt_text("go", Vec::new()).await.unwrap();

    for id in ["c1", "c2", "c3"] {
        assert_eq!(
            result_of(&agent, id),
            ("overlapped".to_owned(), false),
            "{id}"
        );
    }
}

#[tokio::test]
async fn built_in_tools_that_change_state_run_alone_and_the_others_overlap() {
    let tools = builtin(&["bash", "write", "edit", "read", "grep", "find", "ls"]);
    let alone: Vec<_> = tools
        .iter()
        .map(|tool| {
            (
                tool.definition().name.as_str(),
                tool.definition().sequential,
            )
        })
        .collect();
    assert_eq!(
        alone,
        [
            ("bash", true),
            ("write", true),
            ("edit", true),
            ("read", false),
            ("grep", false),
            ("find", false),
            ("ls", false),
        ]
    );
}

/// A reply with many calls must not start them all at once, and order is kept.
#[tokio::test]
async fn calls_of_one_response_run_at_most_ten_at_once_in_order() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let (running, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (now, peak) = (running.clone(), most.clone());
    let last = Arc::new(tokio::sync::Notify::new());
    let slow: Run = Box::new(move |id| {
        let (now, peak, last) = (now.clone(), peak.clone(), last.clone());
        let id = id.to_owned();
        Box::pin(async move {
            peak.fetch_max(now.fetch_add(1, SeqCst) + 1, SeqCst);
            // The first call ends only after the last one has: it must not hold the others back.
            if id == "0" {
                last.notified().await;
            } else {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            if id == "24" {
                last.notify_one();
            }
            now.fetch_sub(1, SeqCst);
            id
        })
    });
    let ids: Vec<String> = (0..25).map(|id| id.to_string()).collect();
    let many: Vec<_> = ids
        .iter()
        .map(|id| (id.as_str(), "slow", json!({})))
        .collect();
    let replies = vec![calls(&many), finished()];
    let (agent, _) = agent(replies, vec![Stand::named("slow", slow)]);
    agent.prompt_text("go", Vec::new()).await.unwrap();
    assert_eq!(most.load(SeqCst), 10);
    assert_eq!(running.load(SeqCst), 0);
    let messages = agent.messages();
    let results = messages.iter().filter(|held| held["role"] == "toolResult");
    let order: Vec<_> = results.map(|held| held["toolCallId"].as_str()).collect();
    assert_eq!(order, ids.iter().map(|id| Some(&**id)).collect::<Vec<_>>());
}
