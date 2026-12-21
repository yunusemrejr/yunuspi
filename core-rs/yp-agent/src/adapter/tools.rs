//! The built-in tools of `yp-tools` as [`Tool`]s.

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use yp_tools::{Abort, Context, Output};

use crate::signal::Signal;
use crate::tool::{Tool, ToolDefinition, ToolFailure, Updates};

/// Reads the session's current context, which changes with the model and thinking level.
type ContextSource = Arc<dyn Fn() -> Context + Send + Sync>;

struct Builtin {
    definition: ToolDefinition,
    context: ContextSource,
}

fn result(output: Output) -> Value {
    let mut value = json!({ "content": output.content });
    if let Some(details) = output.details {
        value["details"] = details;
    }
    value
}

fn failure(message: impl ToString) -> ToolFailure {
    ToolFailure {
        message: message.to_string(),
        details: None,
    }
}

impl Tool for Builtin {
    fn definition(&self) -> &ToolDefinition {
        &self.definition
    }

    fn prepare_arguments<'a>(
        &'a self,
        args: Value,
        _signal: &'a Signal,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(std::future::ready(Ok(yp_tools::prepare_arguments(
            &self.definition.name,
            args,
        ))))
    }

    fn execute<'a>(
        &'a self,
        _call_id: &'a str,
        args: Value,
        signal: Signal,
        updates: Updates,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        Box::pin(async move {
            let tool_error = |error: yp_tools::ToolError| ToolFailure {
                message: error.message,
                details: error.details,
            };
            // Preparing here, before the first await, keeps file changes in call order.
            let job = yp_tools::prepare(&self.definition.name, args, &(self.context)())
                .map_err(tool_error)?;
            let abort = Abort::default();
            let running = abort.clone();
            let mut work = tokio::task::spawn_blocking(move || {
                job.run(&running, &mut |partial| updates.send(result(partial)))
            });
            let joined = tokio::select! {
                joined = &mut work => joined,
                () = signal.aborted() => {
                    abort.abort();
                    work.await
                }
            };
            joined.map_err(failure)?.map(result).map_err(tool_error)
        })
    }
}

/// The built-in tools that only look. Calls to any other tool run alone in the order the model
/// gave them: a `bash` that creates a file must finish before a `read` of it starts, and the
/// loop cannot tell from the arguments what a command or an edit touches.
const READ_ONLY: [&str; 4] = ["find", "grep", "ls", "read"];

/// The named built-in tools, in the order given.
pub fn builtin_tools(
    names: &[&str],
    context: impl Fn() -> Context + Send + Sync + 'static,
) -> Result<Vec<Arc<dyn Tool>>, String> {
    let specs: Value = serde_json::from_str(yp_tools::SPECS).map_err(|error| error.to_string())?;
    let context: ContextSource = Arc::new(context);
    names
        .iter()
        .map(|name| {
            let spec = specs
                .get(name)
                .ok_or_else(|| format!("Tool {name} not found"))?;
            let tool = Builtin {
                definition: ToolDefinition {
                    name: (*name).to_owned(),
                    description: spec["description"].as_str().unwrap_or_default().to_owned(),
                    parameters: spec["parameters"].clone(),
                    sequential: !READ_ONLY.contains(name),
                    typebox: true,
                },
                context: context.clone(),
            };
            Ok(Arc::new(tool) as Arc<dyn Tool>)
        })
        .collect()
}
