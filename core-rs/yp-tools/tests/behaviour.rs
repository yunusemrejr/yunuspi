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

/// One call in a reply of its own: the model was sent the results before it.
fn attempt(context: &Context, tool: &str, args: serde_json::Value) -> Result<String, String> {
    if let Some(seen) = &context.seen {
        seen.delivered();
    }
    beside(context, tool, args)
}

/// One more call of the same reply.
fn beside(context: &Context, tool: &str, args: serde_json::Value) -> Result<String, String> {
    let job = prepare(tool, args, context).map_err(|error| error.message)?;
    job.run(&Abort::default(), &mut |_| {})
        .map(|output| output.content[0]["text"].as_str().unwrap().to_owned())
        .map_err(|error| error.message)
}

fn watched(name: &str) -> Context {
    let mut context = folder(name);
    context.seen = Some(yp_tools::Seen::default());
    context
}

#[test]
fn a_write_over_a_change_the_model_has_not_seen_is_refused_once_and_shows_it() {
    let context = watched("seen");
    let file = context.cwd.join("notes.txt");
    let write = |content: &str| {
        attempt(
            &context,
            "write",
            json!({ "path": "notes.txt", "content": content }),
        )
    };
    std::fs::write(&file, "one\ntwo\n").unwrap();
    // Nothing is known of the file yet, so nothing can be said about its version.
    assert!(write("one\ntwo\nthree\n").is_ok());
    assert!(write("one\ntwo\nthree\nfour\n").is_ok());
    // Another session adds a line.
    std::fs::write(&file, "one\ntwo\nthree\nfour\nfrom another session\n").unwrap();
    let refused = write("one\n").unwrap_err();
    assert!(refused.contains("No file was changed"), "{refused}");
    assert!(refused.contains("+from another session"), "{refused}");
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "one\ntwo\nthree\nfour\nfrom another session\n"
    );
    // The refusal showed the change, so a deliberate second write goes through.
    assert!(write("one\n").is_ok());
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn reads_and_edits_count_as_seeing_a_file_and_line_endings_do_not_matter() {
    let context = watched("seen-read");
    let file = context.cwd.join("a.txt");
    let write = |content: &str| {
        let args = json!({ "path": "a.txt", "content": content });
        attempt(&context, "write", args)
    };
    write("first\n").unwrap();
    std::fs::write(&file, "second\n").unwrap();
    attempt(&context, "read", json!({ "path": "a.txt" })).unwrap();
    write("third\n").unwrap();
    std::fs::write(&file, "third\r\n").unwrap();
    write("fourth\n").unwrap();
    write("fourth\n").unwrap();
    attempt(
        &context,
        "edit",
        json!({ "path": "a.txt", "edits": [{ "oldText": "fourth", "newText": "fifth" }] }),
    )
    .unwrap();
    write("sixth\n").unwrap();
    // The same content is no conflict, and neither is a file that is gone.
    std::fs::write(&file, "seventh\n").unwrap();
    write("seventh\n").unwrap();
    std::fs::remove_file(&file).unwrap();
    write("eighth\n").unwrap();
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn an_edit_beside_an_unseen_change_does_not_hide_it() {
    let context = watched("seen-edit");
    let write = |content: &str| {
        let args = json!({ "path": "a.py", "content": content });
        attempt(&context, "write", args)
    };
    write("if a:\n    b()\nc()\n").unwrap();
    // Only the indentation differs, and with it the meaning.
    std::fs::write(context.cwd.join("a.py"), "if a:\n    b()\n    c()\n").unwrap();
    let edits = json!([{ "oldText": "if a:", "newText": "if d:" }]);
    attempt(&context, "edit", json!({ "path": "a.py", "edits": edits })).unwrap();
    let refused = write("if d:\n    b()\nc()\n").unwrap_err();
    assert!(refused.contains("+    c()"), "{refused}");
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn a_change_too_long_to_show_is_refused_until_the_file_was_read() {
    let context = watched("seen-long");
    let write = || attempt(&context, "write", json!({ "path": "f", "content": "x\n" }));
    let read = |args: serde_json::Value| attempt(&context, "read", args).unwrap();
    write().unwrap();
    std::fs::write(context.cwd.join("f"), "line\n".repeat(60_000)).unwrap();
    // A read before the refusal, or of a few lines after it, says nothing about the rest.
    read(json!({ "path": "f" }));
    for _ in 0..2 {
        let refused = write().unwrap_err();
        assert!(refused.contains("Read the file first"), "{refused}");
        assert!(refused.len() < 600, "{}", refused.len());
        read(json!({ "path": "f", "limit": 5 }));
        read(json!({ "path": "f", "limit": 0 }));
    }
    // No read shows all of so long a file: as much as one shows settles it, for this version.
    read(json!({ "path": "f" }));
    std::fs::write(context.cwd.join("f"), "other\n".repeat(60_000)).unwrap();
    assert!(write().is_err());
    read(json!({ "path": "f" }));
    assert!(write().is_ok());
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn a_file_no_read_can_show_is_refused_once_and_a_huge_one_never_loaded() {
    let context = watched("seen-binary");
    let file = context.cwd.join("f");
    let write = || attempt(&context, "write", json!({ "path": "f", "content": "x\n" }));
    write().unwrap();
    std::fs::write(&file, [0xff, 0xfe, 0, 1]).unwrap();
    assert!(write().unwrap_err().contains("binary or very large"));
    write().unwrap();
    // A read shows nothing of a first line this long, so it cannot settle anything.
    std::fs::write(&file, "y".repeat(60_000)).unwrap();
    assert!(write().unwrap_err().contains("first line is too long"));
    write().unwrap();
    // Sparse: 8 GiB that nothing may try to hold in memory.
    let huge = std::fs::File::create(&file).unwrap();
    huge.set_len(8 << 30).unwrap();
    assert!(write().unwrap_err().contains("binary or very large"));
    write().unwrap();
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn the_calls_of_one_reply_do_not_know_each_others_results() {
    let context = watched("seen-batch");
    let file = context.cwd.join("f");
    let args = |content: &str| json!({ "path": "f", "content": content });
    let stale = args("draft\nmore\n");
    let outside = |text: &str| std::fs::write(&file, text).unwrap();
    attempt(&context, "write", args("draft\n")).unwrap();

    outside("draft\nfrom elsewhere\n");
    attempt(&context, "write", stale.clone()).unwrap_err();
    beside(&context, "write", stale.clone()).unwrap_err();
    // A read beside it, or an edit of the text that read shows, tells it no more.
    beside(&context, "read", json!({ "path": "f" })).unwrap();
    beside(&context, "write", stale.clone()).unwrap_err();
    let edits = json!([{ "oldText": "draft", "newText": "Draft" }]);
    beside(&context, "edit", json!({ "path": "f", "edits": edits })).unwrap();
    beside(&context, "write", stale.clone()).unwrap_err();
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "Draft\nfrom elsewhere\n"
    );
    // The next reply was made with those results.
    attempt(&context, "write", args("Draft\nmerged\n")).unwrap();
    // What the model wrote itself it knows at once.
    beside(&context, "read", json!({ "path": "f" })).unwrap();
    beside(&context, "write", args("second\n")).unwrap();
    attempt(&context, "write", args("third\n")).unwrap();

    // The same holds for a file that can only be shown in part, or not at all.
    outside(&"long\n".repeat(60_000));
    attempt(&context, "write", stale.clone()).unwrap_err();
    beside(&context, "read", json!({ "path": "f" })).unwrap();
    beside(&context, "write", stale.clone()).unwrap_err();
    std::fs::write(&file, [0xff, 0xfe]).unwrap();
    attempt(&context, "write", stale.clone()).unwrap_err();
    beside(&context, "write", stale.clone()).unwrap_err();
    attempt(&context, "write", stale).unwrap();
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn a_version_no_read_can_show_is_still_told_from_the_next_one() {
    let context = watched("seen-opaque");
    let file = context.cwd.join("f");
    let write = || {
        attempt(
            &context,
            "write",
            json!({ "path": "f", "content": "mine\n" }),
        )
    };
    for (unshowable, says) in [
        ("y".repeat(60_000).into_bytes(), "first line is too long"),
        (vec![0xff, 0xfe, 0, 1], "binary or very large"),
        (vec![b'z'; 9 * 1024 * 1024], "binary or very large"),
    ] {
        write().unwrap();
        std::fs::write(&file, &unshowable).unwrap();
        assert!(write().unwrap_err().contains(says));
        // Someone changes it again before the retry, first in a way that shows in no listing.
        let times = std::fs::metadata(&file).unwrap().modified().unwrap();
        let mut other = unshowable.clone();
        *other.last_mut().unwrap() ^= 1;
        std::fs::write(&file, other).unwrap();
        let opened = std::fs::File::options().write(true).open(&file).unwrap();
        opened.set_modified(times).unwrap();
        drop(opened);
        if cfg!(unix) {
            assert!(write().unwrap_err().contains(says));
        }
        std::fs::write(&file, "new from elsewhere\n").unwrap();
        write().unwrap_err();
        assert_eq!(std::fs::read(&file).unwrap(), b"new from elsewhere\n");
        // Once read, it is the version the model knows.
        attempt(&context, "read", json!({ "path": "f" })).unwrap();
        write().unwrap();
    }
    std::fs::remove_dir_all(&context.cwd).unwrap();
}

#[test]
fn a_partial_read_is_the_version_later_changes_are_told_from() {
    let context = watched("seen-part");
    let file = context.cwd.join("f");
    let write = |content: &str| {
        let args = json!({ "path": "f", "content": content });
        attempt(&context, "write", args)
    };
    let peek = || attempt(&context, "read", json!({ "path": "f", "limit": 1 })).unwrap();
    std::fs::write(&file, "one\ntwo\n").unwrap();
    peek();
    std::fs::write(&file, "one\ntwo\nfrom elsewhere\n").unwrap();
    // Another look at one line does not show the change.
    peek();
    let refused = write("one\n").unwrap_err();
    assert!(refused.contains("+from elsewhere"), "{refused}");
    write("one\n").unwrap();
    std::fs::remove_dir_all(&context.cwd).unwrap();
}
