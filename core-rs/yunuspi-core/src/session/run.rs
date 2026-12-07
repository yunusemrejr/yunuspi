//! A prompt from start to settled: retries, overflow recovery, compaction, queued messages.

use std::time::Duration;

use serde_json::{Value, json};
use yp_agent::{Message, Signal, message};
use yp_policy::overflow::{is_context_overflow, is_recoverable_length};
use yp_policy::retry::{RetryEvent, RetryHost, retry_assistant_call};

use super::record::{Recorder, protocol};
use super::{Session, lock, now_ms};

/// The retry rules' view of the clock, the stop button and the event stream.
pub struct Host<'a> {
    pub stop: &'a Signal,
    pub recorder: Option<&'a Recorder>,
}

impl RetryHost for Host<'_> {
    fn now_ms(&self) -> f64 {
        std::time::UNIX_EPOCH
            .elapsed()
            .map_or(0.0, |since| since.as_millis() as f64)
    }

    fn aborted(&self) -> bool {
        self.stop.is_aborted()
    }

    fn sleep(&mut self, delay_ms: f64) -> impl Future<Output = ()> + Send {
        let stop = self.stop.clone();
        let delay = Duration::from_millis(delay_ms.max(0.0) as u64);
        async move {
            // Either way the wait is over; `aborted` tells which.
            let _ = tokio::time::timeout(delay, stop.aborted()).await;
        }
    }

    fn on_event(&mut self, event: RetryEvent<'_>) {
        // Retries of a summary request are not retries of the conversation.
        let Some(recorder) = self.recorder else {
            return;
        };
        match event {
            RetryEvent::Scheduled {
                attempt,
                max_attempts,
                delay_ms,
                error,
            } => {
                recorder.retry_attempt(attempt);
                recorder.emit(&json!({
                    "type": "auto_retry_start", "attempt": attempt, "maxAttempts": max_attempts,
                    "delayMs": delay_ms, "errorMessage": error,
                }));
            }
            // The recorder announces success with the response itself.
            RetryEvent::AttemptStart | RetryEvent::Finished { success: true, .. } => {}
            RetryEvent::Finished {
                attempt,
                final_error,
                ..
            } => {
                recorder.retry_attempt(0);
                let mut record =
                    json!({ "type": "auto_retry_end", "success": false, "attempt": attempt });
                if let Some(error) = final_error {
                    record["finalError"] = error.into();
                }
                recorder.emit(&record);
            }
        }
    }
}

enum Halt {
    Failed(String),
    /// The request did not fit; compaction answers that, a retry cannot.
    Overflow,
    /// A failure that follows a good response starts a new retry series.
    Restart(yp_protocol::Message<'static>),
}

impl Session {
    pub async fn prompt(&self, prompt: Message, stop: &Signal) -> Result<(), String> {
        let _run = self.busy.begin();
        self.run_prompt(prompt, stop).await
    }

    /// `prompt` for a caller that already counts its run as in progress.
    pub(super) async fn run_prompt(&self, prompt: Message, stop: &Signal) -> Result<(), String> {
        let mut input = Some(self.start_run(prompt, stop).await?);
        let mut recovered = false;
        loop {
            let overflowed = self.answer(input.take(), stop).await?;
            if stop.is_aborted() {
                break;
            }
            // As in the JavaScript core, nothing compacts below the window threshold.
            if overflowed {
                if !self.is_full() {
                    break;
                }
                if recovered {
                    self.recorder.emit(&json!({
                        "type": "compaction_end", "reason": "overflow", "aborted": false,
                        "willRetry": false,
                        "errorMessage": "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
                    }));
                    break;
                }
                recovered = true;
                // A failure is reported by `compaction_end`.
                if self.compact("overflow", None, stop).await.is_err() {
                    break;
                }
                // Compaction reloads the branch, which still ends with the failure.
                self.drop_failed_response();
                continue;
            }
            if self.is_full() {
                let _reported = self.compact("threshold", None, stop).await;
            }
            if !self.agent.has_queued_messages() {
                break;
            }
        }
        self.recorder.emit(&json!({ "type": "agent_settled" }));
        self.emit_event(json!({ "type": "agent_settled" })).await
    }

    /// The `before_agent_start` hook. The messages the extensions add follow the prompt, as in
    /// the JavaScript core, and the system prompt they set serves this run only.
    async fn start_run(&self, prompt: Message, stop: &Signal) -> Result<Vec<Message>, String> {
        let port = &self.runtime.port;
        if !port.is_attached() {
            return Ok(vec![prompt]);
        }
        let blocks = prompt["content"].as_array().map_or(&[][..], Vec::as_slice);
        let text: Vec<&str> = blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect();
        let images: Vec<&Value> = blocks
            .iter()
            .filter(|block| block["type"] == "image")
            .collect();
        let base = lock(&self.state.base_prompt).clone();
        let mut params = json!({ "prompt": text.join("\n"), "systemPrompt": base });
        if !images.is_empty() {
            params["images"] = json!(images);
        }
        let reply = port.request("before_agent_start", params);
        let answer = tokio::select! {
            answer = reply => answer.map_err(|error| self.state.host_failed("before_agent_start", &error))?,
            // The run that follows sees the stop and ends at once.
            () = stop.aborted() => return Ok(vec![prompt]),
        };
        self.agent
            .set_system_prompt(answer["systemPrompt"].as_str().map_or(base, str::to_owned));
        let mut messages = vec![prompt];
        let held = std::mem::take(&mut *lock(&self.next_turn));
        for message in held {
            if self.delivery_wanted(&message["deliveryId"]).await {
                messages.push(message);
            }
        }
        let added = answer["messages"].as_array().map_or(&[][..], Vec::as_slice);
        messages.extend(added.iter().map(|added| {
            let mut custom = json!({
                "role": "custom",
                "customType": added["customType"],
                "content": added["content"],
                "display": added["display"],
                "details": added["details"],
                "timestamp": now_ms(),
            });
            if added["excludeFromContext"] == true {
                custom["excludeFromContext"] = true.into();
            }
            if !added["deliveryId"].is_null() {
                custom["deliveryId"] = added["deliveryId"].clone();
            }
            message(custom)
        }));
        Ok(messages)
    }

    /// One run of the loop, repeated while the retry rules ask for it. Without a prompt it
    /// continues the transcript. `true` means the request did not fit the context.
    async fn answer(&self, mut input: Option<Vec<Message>>, stop: &Signal) -> Result<bool, String> {
        let mut host = Host {
            stop,
            recorder: Some(&self.recorder),
        };
        let mut first = true;
        // A failure still to be judged by a new series.
        let mut carried = None;
        loop {
            let mut runs = 0;
            let produce = async || {
                if let Some(failure) = carried.take() {
                    runs += 1;
                    return Ok(failure);
                }
                let previous = self.recorder.response();
                self.recorder.clear_response();
                let run = match input.take() {
                    Some(prompt) => self.agent.prompt(prompt).await,
                    None => {
                        let request = if first {
                            None
                        } else {
                            self.drop_failed_response();
                            previous.and_then(|(_, request)| request)
                        };
                        self.agent.continue_run(request).await
                    }
                };
                first = false;
                runs += 1;
                run.map_err(|error| Halt::Failed(error.to_string()))?;
                // A tool that was blocked or a result that was kept only because the host
                // stopped answering: the run is not a success.
                if let Some(error) = lock(&self.state.host_error).take() {
                    return Err(Halt::Failed(error));
                }
                if let Some(error) = lock(&self.state.save_error).clone() {
                    return Err(Halt::Failed(format!(
                        "The session could not be saved: {error}"
                    )));
                }
                let response = self.recorder.response();
                let response =
                    response.map_or_else(|| protocol(&json!({})), |(held, _)| protocol(&held));
                let (window, max_output) = {
                    let model = lock(&self.state.model);
                    (model["contextWindow"].as_f64(), model["maxTokens"].as_f64())
                };
                let error = response.stop_reason() == Some("error");
                if (error && is_context_overflow(&response, window))
                    || is_recoverable_length(&response, max_output.unwrap_or_default())
                {
                    return Err(Halt::Overflow);
                }
                if error && runs > 1 && self.recorder.answered() {
                    return Err(Halt::Restart(response));
                }
                Ok(response)
            };
            match retry_assistant_call(produce, self.retry.as_ref(), &mut host).await {
                Err(Halt::Restart(failure)) => carried = Some(failure),
                Err(Halt::Overflow) => return Ok(true),
                Err(Halt::Failed(error)) => return Err(error),
                Ok(_) => return Ok(false),
            }
        }
    }

    /// The failed response stays in the file and leaves the context.
    fn drop_failed_response(&self) {
        let mut messages = self.agent.messages();
        if messages
            .last()
            .is_some_and(|held| held["role"] == "assistant")
        {
            messages.pop();
            self.agent.set_messages(messages);
        }
    }
}
