//! The RPC `bash` command: a command the user runs themselves, as `executeBash` in agent-session.js.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};
use yp_tools::Abort;

use super::{Session, State, hooks, lock};

static NEXT_COMMAND: AtomicU64 = AtomicU64::new(0);

/// What `bash-executor.js` hands back: the command's output and how it ended.
/// Tool setup/spawn errors (where `details.failure` is absent) propagate as `Err`.
fn bash_result(
    outcome: Result<yp_tools::Output, yp_tools::ToolError>,
) -> Result<Value, String> {
    let (text, details, failure) = match outcome {
        Ok(output) => {
            let text = output
                .content
                .first()
                .map_or("", |block| block["text"].as_str().unwrap_or_default())
                .to_owned();
            (text, output.details.unwrap_or(Value::Null), None)
        }
        Err(error) => {
            let failure = error
                .details
                .as_ref()
                .and_then(|d| d["failure"].as_str())
                .map(str::to_owned);
            if failure.is_none() {
                return Err(error.message);
            }
            // The tool appends the way the call ended to the output; a user command reports it apart.
            let text = error
                .message
                .rsplit_once("\n\n")
                .map_or("", |(output, _)| output)
                .to_owned();
            (text, error.details.unwrap_or(Value::Null), failure)
        }
    };
    let truncated = details["truncation"]["truncated"] == true;
    let text = match text.rfind("\n\n[Showing") {
        Some(at) if truncated => text[..at].to_owned(),
        _ if text == "(no output)" => String::new(),
        _ => text,
    };
    let cancelled = matches!(
        failure.as_deref(),
        Some("aborted" | "timeout" | "disk-guard")
    );
    let mut result = json!({ "output": text, "cancelled": cancelled, "truncated": truncated });
    if !cancelled && let Some(code) = details["execution"]["exitCode"].as_i64() {
        result["exitCode"] = code.into();
    }
    if let Some(path) = details["fullOutputPath"].as_str() {
        result["fullOutputPath"] = path.into();
    }
    Ok(result)
}

/// Extracts only the newly appended bytes from a rolling bash output snapshot so truncated
/// tails do not re-emit the entire 50 KB buffer on every update.
fn extract_delta<'a>(
    shown: &str,
    shown_total_bytes: u64,
    text: &'a str,
    details: Option<&Value>,
) -> (&'a str, u64) {
    let total_bytes = details
        .and_then(|d| d["truncation"]["totalBytes"].as_u64())
        .unwrap_or(text.len() as u64);
    if let Some(delta) = text.strip_prefix(shown) {
        return (delta, total_bytes.max(shown_total_bytes));
    }
    let new_bytes = total_bytes.saturating_sub(shown_total_bytes);
    if new_bytes == 0 {
        return ("", total_bytes.max(shown_total_bytes));
    }
    if new_bytes as usize >= text.len() {
        return (text, total_bytes);
    }
    let mut cut = text.len() - new_bytes as usize;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    (&text[cut..], total_bytes)
}

struct BashAbortGuard {
    state: Arc<State>,
    number: u64,
}

impl Drop for BashAbortGuard {
    fn drop(&mut self) {
        lock(&self.state.bash_aborts).retain(|(other, _)| *other != self.number);
    }
}

impl State {
    /// Saves a `bashExecution` message. While a run is going it waits for `agent_end`, so it
    /// cannot land between a tool call and its result.
    pub(super) fn note_bash(&self, message: Value, running: bool) -> Result<(), String> {
        if running {
            lock(&self.pending_bash).push(message);
            return Ok(());
        }
        self.append(yp_protocol::NewEntry::Message(super::record::protocol(
            &message,
        )))
    }

    /// Saves what waited for the end of the run.
    pub(super) fn flush_bash(&self) -> Result<(), String> {
        let waiting = std::mem::take(&mut *lock(&self.pending_bash));
        waiting.iter().try_for_each(|message| {
            self.append(yp_protocol::NewEntry::Message(super::record::protocol(
                message,
            )))
        })
    }
}

impl Session {
    /// Runs `command` unless an extension's `user_bash` handler answered with a result of its
    /// own, reports its output as it comes, and saves the outcome.
    pub async fn user_bash(
        &self,
        id: &Value,
        command: &str,
        exclude_from_context: bool,
    ) -> Result<Value, String> {
        let port = &self.runtime.port;
        let handled = if port.is_attached() {
            port.request(
                "user_bash",
                json!({ "command": command, "excludeFromContext": exclude_from_context, "cwd": self.runtime.cwd }),
            )
            .await
            .map_err(|error| format!("The extension host failed on user_bash: {error}"))?
        } else {
            Value::Null
        };
        let result = if handled["result"].is_object() {
            handled["result"].clone()
        } else {
            self.run_bash(id, command).await?
        };
        let message = json!({
            "role": "bashExecution",
            "command": command,
            "output": result["output"],
            "exitCode": result["exitCode"],
            "cancelled": result["cancelled"],
            "truncated": result["truncated"],
            "fullOutputPath": result["fullOutputPath"],
            "timestamp": std::time::UNIX_EPOCH.elapsed().map_or(0, |since| since.as_millis() as u64),
            "excludeFromContext": exclude_from_context,
        });
        let running = self.agent.is_streaming();
        if !running {
            self.agent.append_message(Arc::new(message.clone()));
        }
        self.state.note_bash(message, running)?;
        Ok(result)
    }

    async fn run_bash(&self, id: &Value, command: &str) -> Result<Value, String> {
        let context = hooks::tool_context(&self.runtime, &self.state)();
        let job = yp_tools::prepare("bash", json!({ "command": command }), &context)
            .map_err(|error| error.message)?;
        let abort = Abort::default();
        let number = NEXT_COMMAND.fetch_add(1, Ordering::Relaxed);
        lock(&self.state.bash_aborts).push((number, abort.clone()));
        let _guard = BashAbortGuard {
            state: self.state.clone(),
            number,
        };
        let (recorder, id) = (self.recorder.clone(), id.clone());
        let stop = abort.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let mut shown = String::new();
            let mut shown_total_bytes = 0u64;
            job.run(&stop, &mut |update| {
                // The tool reports what it has so far; the front end gets what is new.
                let text = update
                    .content
                    .first()
                    .and_then(|block| block["text"].as_str())
                    .unwrap_or_default();
                let (delta, total_bytes) =
                    extract_delta(&shown, shown_total_bytes, text, update.details.as_ref());
                if !delta.is_empty() {
                    recorder.emit(
                        &json!({ "type": "bash_execution_update", "id": id, "delta": delta }),
                    );
                }
                shown = text.to_owned();
                shown_total_bytes = total_bytes;
            })
        })
        .await
        .map_err(|error| error.to_string())?;
        bash_result(outcome)
    }

    /// Stops every command `user_bash` is running.
    pub fn abort_bash(&self) {
        for (_, abort) in lock(&self.state.bash_aborts).iter() {
            abort.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bash_result_propagates_setup_and_spawn_errors() {
        let error = yp_tools::ToolError {
            message: "Working directory does not exist: /missing".to_owned(),
            details: None,
        };
        let outcome = bash_result(Err(error));
        assert_eq!(
            outcome.unwrap_err(),
            "Working directory does not exist: /missing"
        );
    }

    #[test]
    fn extract_delta_avoids_reflooding_truncated_rolling_tails() {
        let (d1, bytes1) = extract_delta("", 0, "hello\n", None);
        assert_eq!((d1, bytes1), ("hello\n", 6));

        let (d2, bytes2) = extract_delta("hello\n", bytes1, "hello\nworld\n", None);
        assert_eq!((d2, bytes2), ("world\n", 12));

        // Rolling tail shifted: prefix no longer matches, but only 5 new bytes arrived.
        let truncated_details = json!({ "truncation": { "truncated": true, "totalBytes": 17 } });
        let (d3, bytes3) = extract_delta(
            "hello\nworld\n",
            bytes2,
            "world\n12345",
            Some(&truncated_details),
        );
        assert_eq!((d3, bytes3), ("12345", 17));

        // No new bytes: emit empty delta instead of re-sending the buffer.
        let (d4, bytes4) = extract_delta(
            "world\n12345",
            bytes3,
            "world\n12345",
            Some(&truncated_details),
        );
        assert_eq!((d4, bytes4), ("", 17));
    }
}
