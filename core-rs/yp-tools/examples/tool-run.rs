//! Runs tool calls for the parity test. Reads one JSON request from stdin:
//! `{"calls": [{"tool", "args"}], "cwd", "agentDir", "model"?, "abortAfterMs"?}`.
//! Calls are prepared in order and run in parallel. Prints one result per call.

use std::io::Read;
use std::time::Duration;

use serde_json::{Value, json};
use yp_tools::{Abort, Context, Model, Output, ToolError, prepare};

fn shown(result: Result<Output, ToolError>) -> Value {
    match result {
        Ok(output) => json!({ "ok": true, "content": output.content, "details": output.details }),
        Err(error) => json!({ "ok": false, "error": error.message, "details": error.details }),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() == Some("specs") {
        print!("{}", yp_tools::SPECS);
        return Ok(());
    }
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let request: Value = serde_json::from_str(&input)?;
    let text = |key: &str| request[key].as_str().unwrap_or_default();
    let mut context = Context::new(text("cwd"), text("agentDir"));
    context.model = request["model"].as_object().map(|model| Model {
        provider: "test".into(),
        id: "test".into(),
        images: model["images"].as_bool().unwrap_or(true),
    });
    let abort = Abort::default();
    if let Some(after) = request["abortAfterMs"].as_u64() {
        let abort = abort.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(after));
            abort.abort();
        });
    }
    let calls = request["calls"].as_array().cloned().unwrap_or_default();
    let jobs: Vec<_> = calls
        .into_iter()
        .map(|call| {
            let name = call["tool"].as_str().unwrap_or_default();
            prepare(name, call["args"].clone(), &context)
        })
        .collect();
    let results: Vec<Value> = std::thread::scope(|scope| {
        let running: Vec<_> = jobs
            .into_iter()
            .map(|job| {
                let abort = &abort;
                scope.spawn(move || shown(job.and_then(|job| job.run(abort, &mut |_| {}))))
            })
            .collect();
        running
            .into_iter()
            .map(|thread| thread.join().unwrap_or_else(|_| json!({ "panic": true })))
            .collect()
    });
    println!("{}", Value::Array(results));
    Ok(())
}
