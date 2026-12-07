//! Runs one request for `tests/stream-parity.test.mjs`: reads `{model, context, options,
//! abortAfter}` on stdin and prints `{events, message}`.

use std::io::Read;

use serde::Deserialize;
use serde_json::{Value, json};
use yp_ai::{Client, Context, Model, Options, abort_pair, prepare};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    model: Model,
    context: Context,
    options: Options,
    /// Local server that stands in for the provider origin.
    serve_at: String,
    /// Abort once this many events have arrived.
    abort_after: Option<usize>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let case: Case = serde_json::from_str(&input)?;
    let mut request = match prepare(&case.model, &case.context, &case.options) {
        Ok(request) => request,
        Err(error) => {
            println!("{}", json!({ "refused": error.to_string() }));
            return Ok(());
        }
    };
    // Never the real provider: whatever the origin, the path is served locally.
    let path = request.url.splitn(4, '/').nth(3).unwrap_or_default();
    request.url = format!("{}/{path}", case.serve_at);
    let (aborter, abort) = abort_pair();
    let mut events: Vec<Value> = Vec::new();
    let outcome = Client::new()?
        .send(&request, abort, |event, _partial| {
            events.push(json!(event));
            if case.abort_after == Some(events.len()) {
                aborter.abort();
            }
        })
        .await;
    println!(
        "{}",
        json!({ "events": events, "message": outcome.message })
    );
    Ok(())
}
