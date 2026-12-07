//! What the parity test cannot see: queue order across threads, partial updates and the
//! bounds on captured output.

use serde_json::json;
use yp_tools::{Abort, Context, prepare};

fn folder(name: &str) -> Context {
    let dir = std::env::temp_dir().join(format!("yp-tools-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Context::new(&dir, dir.join("agent"))
}

#[cfg(unix)]
fn run(context: &Context, tool: &str, args: serde_json::Value) -> yp_tools::Output {
    let job = prepare(tool, args, context).map_err(|error| error.message);
    job.unwrap()
        .run(&Abort::default(), &mut |_| {})
        .map_err(|error| error.message)
        .unwrap()
}

#[test]
fn writes_to_one_file_run_in_the_order_prepared() {
    let context = folder("order");
    let write = |content: &str| {
        prepare(
            "write",
            json!({ "path": "f", "content": content }),
            &context,
        )
        .map_err(|error| error.message)
        .unwrap()
    };
    let (first, cancelled, last) = (write("first"), write("cancelled"), write("last"));
    let stopped = Abort::default();
    stopped.abort();
    let later = std::thread::spawn(move || last.run(&Abort::default(), &mut |_| {}).is_ok());
    let error = cancelled.run(&stopped, &mut |_| {}).unwrap_err();
    assert_eq!(error.message, "Operation aborted");
    assert!(first.run(&Abort::default(), &mut |_| {}).is_ok());
    assert!(later.join().unwrap());
    assert_eq!(
        std::fs::read_to_string(context.cwd.join("f")).unwrap(),
        "last"
    );
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[cfg(unix)]
#[test]
fn a_command_reports_progress_and_stops_capturing_past_the_cap() {
    let context = folder("cap");
    let mut updates = 0;
    let job = prepare(
        "bash",
        json!({ "command": "echo a; sleep 0.3; head -c 70000000 /dev/zero | tr '\\0' z" }),
        &context,
    );
    let output = job
        .map_err(|error| error.message)
        .unwrap()
        .run(&Abort::default(), &mut |_| updates += 1)
        .map_err(|error| error.message)
        .unwrap();
    let details = output.details.unwrap();
    assert!(updates >= 3, "{updates} updates");
    assert_eq!(
        details["captureError"],
        "Full output unavailable: output exceeded the 64 MiB capture cap"
    );
    assert!(details.get("fullOutputPath").is_none());
    assert_eq!(details["truncation"]["totalBytes"], 70_000_002);
    let again = run(&context, "bash", json!({ "command": "echo ok" }));
    assert_eq!(again.content[0]["text"], "ok\n");
    std::fs::remove_dir_all(&context.cwd).unwrap();
}
