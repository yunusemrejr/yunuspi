//! Runs one scripted scenario for the parity test: JSON on stdin, JSON on stdout.
//! Model replies and tool behaviour come from the script; nothing leaves the process.

use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc;
use yp_agent::*;

type Log = Arc<Mutex<Vec<Value>>>;

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

struct Model {
    replies: Mutex<std::vec::IntoIter<Value>>,
    requests: Log,
}

impl ModelStream for Model {
    fn stream(
        &self,
        request: StreamRequest,
        _signal: Signal,
        events: mpsc::UnboundedSender<StreamEvent>,
    ) -> BoxFuture<'_, Result<Value, String>> {
        self.requests.lock().unwrap().push(json!({
            "model": request.model["id"], "reasoning": request.reasoning,
            "systemPrompt": request.system_prompt, "messages": request.messages,
        }));
        let reply = self.replies.lock().unwrap().next().unwrap_or_default();
        Box::pin(async move {
            if let Some(error) = reply["throw"].as_str() {
                return Err(error.to_owned());
            }
            let mut message = reply["message"].clone();
            let content = message["content"].as_array().cloned().unwrap_or_default();
            let partial = |count: usize| {
                let mut partial = message.clone();
                partial["content"] = content[..count].to_vec().into();
                partial["stopReason"] = "pending".into();
                partial
            };
            let send = |event, partial| events.send(StreamEvent { event, partial }).unwrap();
            send(json!({ "type": "start" }), partial(0));
            for index in 0..content.len() {
                pause(5).await;
                let event = json!({ "type": "text_delta", "contentIndex": index, "delta": "d" });
                send(event, partial(index + 1));
            }
            pause(5).await;
            if reply["hang"] == true {
                std::future::pending::<()>().await;
            }
            if reply["unfinished"] == true {
                message["stopReason"] = "pending".into();
            }
            Ok(message)
        })
    }
}

struct Scripted {
    definition: ToolDefinition,
    script: Value,
}

impl Tool for Scripted {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }

    fn execute<'a>(
        &'a self,
        _call_id: &'a str,
        args: Value,
        signal: Signal,
        updates: Updates,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        Box::pin(async move {
            for update in self.script["updates"].as_array().into_iter().flatten() {
                updates.send(update.clone());
            }
            if self.script["waitForAbort"] == true {
                signal.aborted().await;
            }
            pause(self.script["delayMs"].as_u64().unwrap_or(10)).await;
            if let Some(message) = self.script["fail"]["message"].as_str() {
                return Err(ToolFailure {
                    message: message.to_owned(),
                    details: self.script["fail"].get("details").cloned(),
                });
            }
            let mut result = self.script["result"].clone();
            if result.is_null() {
                result = json!({ "content": [{ "type": "text", "text": "ok" }], "details": { "args": args } });
            }
            Ok(result)
        })
    }
}

struct Script(Value);

impl Hooks for Script {
    fn before_tool_call<'a>(
        &'a self,
        context: ToolCallContext<'a>,
        args: &'a mut Value,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Verdict, String>> {
        let rule = &self.0["before"][context.call["name"].as_str().unwrap_or_default()];
        if let Some(changed) = rule.get("setArgs") {
            *args = changed.clone();
        }
        let verdict = match rule["throw"].as_str() {
            Some(error) => Err(error.to_owned()),
            None => Ok(Verdict {
                block: rule["block"] == true,
                reason: rule["reason"].as_str().map(str::to_owned),
                terminate: rule["terminate"] == true,
            }),
        };
        Box::pin(async move { verdict })
    }

    fn after_tool_call<'a>(
        &'a self,
        context: ToolCallContext<'a>,
        _args: &'a Value,
        _result: &'a Value,
        _is_error: bool,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<AfterToolCall, String>> {
        let rule = &self.0["after"][context.call["name"].as_str().unwrap_or_default()];
        let after = match rule["throw"].as_str() {
            Some(error) => Err(error.to_owned()),
            None => Ok(AfterToolCall {
                content: rule.get("content").cloned(),
                details: rule.get("details").cloned(),
                usage: rule.get("usage").cloned(),
                terminate: rule["terminate"].as_bool(),
                is_error: rule["isError"].as_bool(),
            }),
        };
        Box::pin(async move { after })
    }

    fn should_stop_after_turn<'a>(
        &'a self,
        _turn: TurnContext<'a>,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<bool, String>> {
        let stop = self.0["stopAfterTurn"] == true;
        Box::pin(async move { Ok(stop) })
    }

    fn prepare_next_turn<'a>(
        &'a self,
        _turn: TurnContext<'a>,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<NextTurn, String>> {
        let rule = &self.0["nextTurn"];
        let next = NextTurn {
            model: rule.get("model").cloned(),
            thinking_level: rule["thinkingLevel"].as_str().map(str::to_owned),
            ..NextTurn::default()
        };
        Box::pin(async move { Ok(next) })
    }

    fn can_deliver(&self, message: &Value, _signal: &Signal) -> bool {
        message["undeliverable"] != true
    }
}

/// Records every event and performs the scripted action on the nth one of a type.
struct Driver {
    agent: Agent,
    actions: Vec<Value>,
    events: Log,
}

fn act(agent: &Agent, action: &Value) {
    let queued = || message(action["message"].clone());
    match action["do"].as_str() {
        Some("abort") => agent.abort(),
        Some("steer") => agent.steer(queued(), action["interrupt"].as_bool(), None),
        Some("followUp") => agent.follow_up(queued(), None),
        Some("append") => agent.append_message(queued()),
        Some("clear") => agent.clear_steering_queue(),
        _ => {}
    }
}

impl Listener for Driver {
    fn on_event<'a>(
        &'a self,
        event: &'a AgentEvent,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<(), String>> {
        let kind = event.kind();
        let nth = {
            let mut events = self.events.lock().unwrap();
            events.push(event.to_json());
            events.iter().filter(|seen| seen["type"] == kind).count() as u64
        };
        let mut outcome = Ok(());
        for action in &self.actions {
            if action["on"] == kind && action["nth"].as_u64().unwrap_or(1) == nth {
                match action["throw"].as_str() {
                    Some(error) => outcome = Err(error.to_owned()),
                    None => act(&self.agent, action),
                }
            }
        }
        Box::pin(async move { outcome })
    }
}

fn definition(tool: &Value) -> ToolDefinition {
    ToolDefinition {
        name: tool["name"].as_str().unwrap_or_default().to_owned(),
        description: String::new(),
        parameters: tool["parameters"].clone(),
        sequential: tool["sequential"] == true,
        typebox: tool["typebox"] == true,
    }
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn mode(value: &Value) -> QueueMode {
    if value == "all" {
        QueueMode::All
    } else {
        QueueMode::OneAtATime
    }
}

async fn scenario(input: Value) -> Value {
    let requests = Log::default();
    let events = Log::default();
    let model = Model {
        replies: Mutex::new(list(&input["replies"]).into_iter()),
        requests: requests.clone(),
    };
    let mut options = AgentOptions::new(
        Arc::new(model),
        Arc::new(Script(input.clone())),
        input["model"].clone(),
    );
    options.system_prompt = "system".to_owned();
    options.messages = list(&input["messages"]).into_iter().map(message).collect();
    options.steering_mode = mode(&input["steeringMode"]);
    options.follow_up_mode = mode(&input["followUpMode"]);
    if input["toolExecution"] == "sequential" {
        options.tool_execution = ToolExecution::Sequential;
    }
    options.tools = list(&input["tools"])
        .iter()
        .map(|tool| {
            Arc::new(Scripted {
                definition: definition(tool),
                script: tool["script"].clone(),
            }) as Arc<dyn Tool>
        })
        .collect();
    let agent = Agent::new(options);
    agent.subscribe(Arc::new(Driver {
        agent: agent.clone(),
        actions: list(&input["actions"]),
        events: events.clone(),
    }));
    let mut refused = Vec::new();
    for run in list(&input["runs"]) {
        for action in list(&run["before"]) {
            act(&agent, &action);
        }
        let outcome = if run["continue"] == true {
            agent.continue_run(None).await
        } else {
            let prompts = list(&run["prompts"]).into_iter().map(message).collect();
            agent.prompt(prompts).await
        };
        if let Err(error) = outcome {
            refused.push(error.to_string());
        }
    }
    let transcript: Vec<Value> = agent
        .messages()
        .iter()
        .map(|held| Value::clone(held))
        .collect();
    json!({
        "events": *events.lock().unwrap(),
        "requests": *requests.lock().unwrap(),
        "messages": transcript,
        "errorMessage": agent.error_message(),
        "refused": refused,
    })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let input: Value = serde_json::from_str(&input)?;
    let output = if input["validate"].is_array() {
        let checked = list(&input["validate"]).into_iter().map(|case| {
            let tool = definition(&case["tool"]);
            match validate_arguments(&tool, &case["args"], &case["args"]) {
                Ok(args) => json!({ "args": args }),
                Err(error) => json!({ "error": error }),
            }
        });
        checked.collect()
    } else {
        scenario(input).await
    };
    println!("{output}");
    Ok(())
}
