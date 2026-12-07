//! One-shot mode: run the prompts, then print the answer (`text`) or every event (`json`).

use std::process::ExitCode;

use serde_json::json;
use yp_agent::abort_pair;

use crate::args::Mode;
use crate::output;
use crate::session::{Report, Session, user_message};

pub async fn run(session: Session, mode: Mode, prompts: Vec<String>) -> Result<ExitCode, String> {
    if mode == Mode::Json {
        session.report_events(Report::Print);
        if let Some(header) = session.header() {
            output::line(&header);
        }
    }
    let (_aborter, stop) = abort_pair();
    for prompt in prompts {
        session.prompt(user_message(&prompt, None), &stop).await?;
    }
    let mut failed = false;
    if let Some(last) = session
        .messages()
        .last()
        .filter(|m| m["role"] == "assistant")
    {
        let reason = last["stopReason"].as_str().unwrap_or_default();
        failed = matches!(reason, "error" | "aborted");
        if mode == Mode::Text {
            if failed {
                match last["errorMessage"].as_str() {
                    Some(error) => eprintln!("{error}"),
                    None => eprintln!("Request {reason}"),
                }
            } else {
                let blocks = last["content"].as_array().into_iter().flatten();
                for text in blocks.filter_map(|block| block["text"].as_str()) {
                    output::write(&format!("{text}\n"));
                }
            }
        }
    }
    if mode == Mode::Json {
        output::line(&json!({ "type": "print_settled", "exitCode": u8::from(failed) }));
    }
    Ok(ExitCode::from(u8::from(failed)))
}
