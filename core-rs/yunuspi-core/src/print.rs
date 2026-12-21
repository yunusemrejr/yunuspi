//! One-shot mode: run the prompts, then print the answer (`text`) or every event (`json`).

use std::io::{BufRead, IsTerminal, Read};
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::Duration;

use serde_json::json;
use yp_agent::abort_pair;

use crate::args::Mode;
use crate::current::Current;
use crate::output;
use crate::session::{Origin, Report, Routed, user_message};

pub async fn run(current: &Current, mode: Mode, prompts: Vec<String>) -> Result<ExitCode, String> {
    let session = current.get();
    if mode == Mode::Json {
        session.report_events(Report::Print);
        if let Some(header) = session.header() {
            output::line(&header);
        }
    }
    let mut prompts = prompts;
    if let Some(piped) = piped_input(!prompts.is_empty())? {
        match prompts.first_mut() {
            Some(first) => first.insert_str(0, &piped),
            None => prompts.push(piped),
        }
    }
    let (_aborter, stop) = abort_pair();
    for prompt in prompts {
        if current.is_closing() {
            break;
        }
        let Routed::Continue {
            text,
            images,
            request_id,
        } = session
            .route_input(
                &prompt,
                None,
                Origin {
                    source: "print",
                    ..Origin::default()
                },
            )
            .await?
        else {
            continue;
        };
        let message = user_message(&text, images.as_ref());
        session.expect_request(&message, request_id.as_deref());
        session.prompt(message, &stop).await?;
    }
    // A run an extension started (a command that sent a message) is part of this one.
    session.idle().await;
    let mut failed = false;
    if let Some(last) = session.run_response() {
        let reason = last["stopReason"].as_str().unwrap_or_default();
        failed = matches!(reason, "error" | "aborted");
        if mode == Mode::Text {
            if failed {
                match last["errorMessage"].as_str() {
                    Some(error) => eprintln!("{error}"),
                    None => eprintln!("Request {reason}"),
                }
            } else {
                let answer = answer_text(&last);
                if let Some(prior) = session.before_verification() {
                    let original = answer_text(&prior);
                    if !original.is_empty() && answer != original {
                        output::write(&format!("{original}\n"));
                    }
                }
                if !answer.is_empty() {
                    output::write(&format!("{answer}\n"));
                }
            }
        }
    }
    if mode == Mode::Json {
        output::line(&json!({ "type": "print_settled", "exitCode": u8::from(failed) }));
    }
    Ok(ExitCode::from(u8::from(failed)))
}

fn answer_text(message: &serde_json::Value) -> String {
    message["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// How long a run that already has a prompt waits for the first piped byte.
const STDIN_GRACE: Duration = Duration::from_secs(3);

/// What was piped in. An open pipe that stays silent must not hang a run that has a prompt.
fn piped_input(has_prompt: bool) -> Result<Option<String>, String> {
    if std::io::stdin().is_terminal() {
        return Ok(None);
    }
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let started = input.fill_buf().map(|_| ());
        // A closed channel means the wait is over and nobody wants the text.
        let _ = send.send(started.map(|()| None));
        let mut bytes = Vec::new();
        let read = input.read_to_end(&mut bytes);
        let _ = send.send(read.map(|_| Some(bytes)));
    });
    let lost = |_| "Reading standard input failed".to_owned();
    let started = if has_prompt {
        match receive.recv_timeout(STDIN_GRACE) {
            Ok(started) => started,
            Err(_) => {
                eprintln!(
                    "No input arrived on stdin within 3s, so YunusPi continues with the prompt from the command line. Redirect stdin from /dev/null to skip this wait."
                );
                return Ok(None);
            }
        }
    } else {
        receive.recv().map_err(lost)?
    };
    started.map_err(|error| error.to_string())?;
    let bytes = receive
        .recv()
        .map_err(lost)?
        .map_err(|error| error.to_string())?
        .unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes).trim().to_owned();
    Ok((!text.is_empty()).then_some(text))
}
