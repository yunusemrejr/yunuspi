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

/// The error message of a read that fails.
fn read_error(context: &Context, path: &str) -> String {
    let job = prepare("read", json!({ "path": path }), context).map_err(|error| error.message);
    job.unwrap()
        .run(&Abort::default(), &mut |_| {})
        .unwrap_err()
        .message
}

fn folder_with(name: &str, files: usize) -> Context {
    let context = folder(name);
    for number in 1..=files {
        std::fs::write(context.cwd.join(format!("n{number:02}")), "x").unwrap();
    }
    context
}

#[test]
fn a_missing_file_in_a_busy_directory_gets_its_size_and_no_names() {
    let context = folder_with("busy-missing", 41);
    let message = read_error(&context, "absent.rs");
    let nearest = format!("Nearest existing directory: {}", context.cwd.display());
    assert!(message.contains(&nearest), "{message}");
    assert!(message.contains("It contains 41 entries."), "{message}");
    assert!(!message.contains("n01"), "{message}");
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn a_missing_file_in_a_directory_of_forty_entries_still_lists_them() {
    let context = folder_with("forty-missing", 40);
    let message = read_error(&context, "absent.rs");
    assert!(message.contains("It contains: n01, n02"), "{message}");
    assert!(message.contains("(+26 more)"), "{message}");
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn reading_a_busy_directory_gets_its_size_and_no_names() {
    let context = folder_with("busy-read", 41);
    let message = read_error(&context, ".");
    assert!(message.contains("is a directory, not a file."), "{message}");
    assert!(message.contains("It contains 41 entries."), "{message}");
    assert!(!message.contains("n01"), "{message}");
    std::fs::remove_dir_all(&context.cwd).unwrap();
}
