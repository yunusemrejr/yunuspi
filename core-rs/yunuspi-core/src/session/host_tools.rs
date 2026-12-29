//! Tools that extensions registered in the host, as tools of the agent: the model sees their
//! schema, a call goes to the host as `tool_execute`, and the host's `tool_update` notices
//! come back as the call's partial results.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{Value, json};
use yp_agent::{BoxFuture, Signal, Tool, ToolDefinition, ToolFailure, Updates};

use super::hooks::{Asked, ask_pending, current_hook_timeout_ms};
use crate::port::HostPort;

/// Where the partial results of the calls in flight go, by call id.
#[derive(Clone, Default)]
pub struct ToolRoutes(Arc<Mutex<HashMap<String, Updates>>>);

impl ToolRoutes {
    fn routes(&self) -> std::sync::MutexGuard<'_, HashMap<String, Updates>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The call listens until the returned guard drops.
    fn listen(&self, call_id: &str, updates: Updates) -> Listening {
        self.routes().insert(call_id.to_owned(), updates);
        Listening {
            routes: self.clone(),
            call_id: call_id.to_owned(),
        }
    }

    /// A `tool_update` notice; one for a call that is not running is dropped.
    pub fn deliver(&self, params: &Value) {
        let Some(call_id) = params["toolCallId"].as_str() else {
            return;
        };
        if let Some(updates) = self.routes().get(call_id) {
            updates.send(params["partial"].clone());
        }
    }
}

struct Listening {
    routes: ToolRoutes,
    call_id: String,
}

impl Drop for Listening {
    fn drop(&mut self) {
        self.routes.routes().remove(&self.call_id);
    }
}

struct HostTool {
    definition: ToolDefinition,
    /// The extension declared `prepareArguments`, which only the host can run.
    prepares: bool,
    port: HostPort,
    routes: ToolRoutes,
}

fn failure(message: String) -> ToolFailure {
    ToolFailure {
        message,
        details: None,
    }
}

impl Tool for HostTool {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }

    fn prepare_arguments<'a>(
        &'a self,
        args: Value,
        signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Value, String>> {
        if !self.prepares {
            return Box::pin(std::future::ready(Ok(args)));
        }
        let prepared = self.port.request(
            "tool_prepare",
            json!({ "name": self.definition.name, "args": args }),
        );
        let name = self.definition.name.clone();
        Box::pin(async move {
            match ask_pending(prepared, signal, current_hook_timeout_ms())
                .await
                .map_err(|error| {
                    format!("The extension host failed to prepare the call: {error}")
                })? {
                Asked::Answer(value) => Ok(value),
                Asked::Unasked => Err("Operation aborted".to_owned()),
                Asked::TimedOut => Err(format!(
                    "The extension host timed out preparing {name} arguments"
                )),
            }
        })
    }

    fn execute<'a>(
        &'a self,
        call_id: &'a str,
        args: Value,
        signal: Signal,
        updates: Updates,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        Box::pin(async move {
            let _listening = self.routes.listen(call_id, updates);
            let reply = self.port.request(
                "tool_execute",
                json!({ "toolCallId": call_id, "name": self.definition.name, "args": args }),
            );
            // Dropping the request on abort tells the host, which aborts the tool's signal.
            let answer = tokio::select! {
                answer = reply => answer,
                () = signal.aborted() => return Err(failure("Operation aborted".to_owned())),
            };
            match answer {
                Ok(result) if result.is_object() => Ok(result),
                Ok(other) => Err(failure(format!(
                    "The extension host answered {other}, not a tool result"
                ))),
                Err(error) => Err(failure(format!("The extension host failed: {error}"))),
            }
        })
    }
}

/// An extension tool runs alone, in the order the model gave it, only when its author declared
/// `executionMode: "sequential"`, as in the JavaScript core. Any other extension tool overlaps
/// with the calls around it.
fn runs_alone(descriptor: &Value) -> bool {
    descriptor["executionMode"] == "sequential"
}

/// The tools of a `hello` answer, which keep their order.
pub fn host_tools(
    descriptors: &[Value],
    port: &HostPort,
    routes: &ToolRoutes,
) -> Vec<Arc<dyn Tool>> {
    descriptors
        .iter()
        .filter_map(|tool| {
            let name = tool["name"].as_str()?;
            Some(Arc::new(HostTool {
                definition: ToolDefinition {
                    name: name.to_owned(),
                    description: tool["description"].as_str().unwrap_or_default().to_owned(),
                    parameters: tool["parameters"].clone(),
                    sequential: runs_alone(tool),
                    // Extension schemas come from TypeBox, as the built-in ones do.
                    typebox: true,
                },
                prepares: tool["hasPrepareArguments"] == true,
                port: port.clone(),
                routes: routes.clone(),
            }) as Arc<dyn Tool>)
        })
        .collect()
}

/// Every tool the session can run, and which of them the model is offered.
pub struct Toolbox {
    all: Vec<Arc<dyn Tool>>,
}

impl Toolbox {
    pub fn new(built_in: Vec<Arc<dyn Tool>>) -> Self {
        Self { all: built_in }
    }

    /// A tool with the name of one already there replaces it.
    pub fn add(&mut self, tools: Vec<Arc<dyn Tool>>) {
        for tool in tools {
            let name = &tool.definition().name;
            self.all.retain(|held| held.definition().name != *name);
            self.all.push(tool);
        }
    }

    /// The named tools in the order named; a name nothing registered is skipped.
    pub fn active(&self, names: &[String]) -> Vec<Arc<dyn Tool>> {
        names
            .iter()
            .filter_map(|name| self.all.iter().find(|tool| tool.definition().name == *name))
            .cloned()
            .collect()
    }

    pub fn names(&self) -> Vec<String> {
        let names = self.all.iter().map(|tool| tool.definition().name.clone());
        names.collect()
    }

    pub fn contains(&self, name: &str) -> bool {
        self.all.iter().any(|tool| tool.definition().name == name)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::runs_alone;

    #[test]
    fn an_extension_tool_runs_alone_only_when_it_declares_sequential() {
        assert!(runs_alone(
            &json!({ "name": "x", "executionMode": "sequential" })
        ));
        assert!(!runs_alone(&json!({ "name": "undeclared" })));
        assert!(!runs_alone(
            &json!({ "name": "x", "executionMode": "parallel" })
        ));
    }
}
