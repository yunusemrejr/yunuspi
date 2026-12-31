//! A prompt from start to settled: retries, overflow recovery, compaction, queued messages.

use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};
use yp_agent::{Message, Signal, message};
use yp_policy::overflow::{is_context_overflow, is_recoverable_length};
use yp_policy::retry::{FailureKind, RetryEvent, RetryHost, retry_assistant_call};

use super::actions::Run;
use super::fallback::{Journey, cooling_until, provider_health};
use super::record::{Recorder, protocol};
use super::{Session, lock, now_ms};

/// The retry rules' view of the clock, the stop button and the event stream.
pub struct Host<'a> {
    pub stop: &'a Signal,
    pub recorder: Option<&'a Recorder>,
    pub agent_dir: &'a Path,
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

    fn cooldown_until(&self, response: &yp_protocol::Message<'static>) -> Option<f64> {
        let provider = response.provider()?;
        let model = response
            .fields()
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let health = provider_health(self.agent_dir);
        let until = cooling_until(&health, provider, model);
        (until.is_finite() && until > 0.0).then_some(until)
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
                kind,
                reason,
            } => {
                recorder.retry_attempt(attempt);
                recorder.emit(&json!({
                    "type": "auto_retry_start", "attempt": attempt, "maxAttempts": max_attempts,
                    "delayMs": delay_ms, "errorMessage": error, "failureKind": kind.as_str(),
                    "reason": reason, "rateLimited": kind == FailureKind::RateLimit,
                }));
                // A short wait passes unremarked; a long one, or a lost connection, is said once.
                if attempt == 1 && (delay_ms >= 5_000.0 || kind == FailureKind::Connection) {
                    let seconds = (delay_ms / 1000.0).ceil();
                    recorder.notice(
                        "warning",
                        &format!("{reason}, retrying in {seconds} s (attempt {attempt} of {max_attempts})."),
                    );
                }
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
                // The failed run's end may be waiting for another model to be chosen.
                recorder.emit_after_end(record);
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
        self.run_prompt(prompt, stop, true).await
    }

    /// Runs a prompt whose [`Run`] guard was already acquired at admission time.
    pub async fn run_begun_prompt(
        &self,
        _run: Run,
        prompt: Message,
        stop: &Signal,
    ) -> Result<(), String> {
        self.run_prompt(prompt, stop, true).await
    }

    /// `prompt` for a caller that already counts its run as in progress. `extensions_start`
    /// says whether `before_agent_start` runs first: a prompt (`Session::prompt`, a user message
    /// an extension sends) does it, while a custom message with `triggerTurn` goes straight to
    /// the loop, as `sendCustomMessage` does in the JavaScript core
    /// (`_runAgentPrompt`, agent-session.js:1520-1522) and sends the carried prompt.
    pub(super) async fn run_prompt(
        &self,
        prompt: Message,
        stop: &Signal,
        extensions_start: bool,
    ) -> Result<(), String> {
        let mut input = Some(if extensions_start {
            self.start_run(prompt, stop).await?
        } else {
            self.agent.set_system_prompt(self.state.effective_prompt());
            vec![prompt]
        });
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
        // Held messages that came after the last turn ended, before the run is called settled.
        self.recorder.record_held(&self.agent);
        let _settling = self.busy.settle();
        self.recorder.emit(&json!({ "type": "agent_settled" }));
        self.emit_event(json!({ "type": "agent_settled" })).await
    }

    /// The `before_agent_start` hook. The messages the extensions add follow the prompt, as in
    /// the JavaScript core (agent-session.js:1224-1272). The system prompt they set is carried:
    /// it serves this run and the runs the harness starts itself after it, while the base it was
    /// built from stays the base.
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
        // Extensions build on the base, never on the last run's result.
        let carried_before = lock(&self.state.carried_prompt).take();
        let base = lock(&self.state.base_prompt).clone();
        self.agent.set_system_prompt(base.clone());
        let mut params = json!({ "prompt": text.join("\n"), "systemPrompt": base });
        if !images.is_empty() {
            params["images"] = json!(images);
        }
        let reply = port.request("before_agent_start", params);
        let answer = tokio::select! {
            answer = reply => answer,
            // The run that follows sees the stop and ends at once.
            () = stop.aborted() => {
                self.restore_carried(carried_before);
                return Ok(vec![prompt]);
            }
        };
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => {
                self.restore_carried(carried_before);
                return Err(self.state.host_failed("before_agent_start", &error));
            }
        };
        // The base may have changed during the hook (`setActiveTools`); the prompt belongs to
        // the base in force when it was set.
        let base = lock(&self.state.base_prompt).clone();
        let prompt_now = match answer["systemPrompt"].as_str() {
            Some(set) => {
                *lock(&self.state.carried_prompt) = Some(super::CarriedPrompt {
                    base,
                    prompt: set.to_owned(),
                });
                set.to_owned()
            }
            None => base,
        };
        self.agent
            .set_system_prompt(crate::prompt::ensure_owner_rule(&prompt_now));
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

    /// A prompt that never reached the model leaves the previous run's prompt in force.
    fn restore_carried(&self, carried: Option<super::CarriedPrompt>) {
        if carried.is_some() && lock(&self.state.carried_prompt).is_none() {
            *lock(&self.state.carried_prompt) = carried;
        }
        self.agent.set_system_prompt(self.state.effective_prompt());
    }

    /// One run of the loop, repeated while the retry rules ask for it. Without a prompt it
    /// continues the transcript. `true` means the request did not fit the context.
    async fn answer(&self, input: Option<Vec<Message>>, stop: &Signal) -> Result<bool, String> {
        // A failed run's end waits here until it is known whether another model carries on.
        let _ends = self.recorder.hold_ends();
        self.answer_on_routes(input, stop).await
    }

    async fn answer_on_routes(
        &self,
        mut input: Option<Vec<Message>>,
        stop: &Signal,
    ) -> Result<bool, String> {
        let mut host = Host {
            stop,
            recorder: Some(&self.recorder),
            agent_dir: &self.runtime.config.agent_dir,
        };
        let mut first = true;
        // A failure still to be judged by a new series.
        let mut carried = None;
        // Where this message has been; a failure that retries cannot clear moves it on.
        let mut journey = Journey::default();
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
                Ok(response) => {
                    let failed = response.stop_reason() == Some("error");
                    if failed
                        && !stop.is_aborted()
                        && self.route_after_failure(&response, &mut journey).await
                    {
                        // The next try asks the new model for the answer the failed one owed.
                        self.recorder.clear_response();
                        continue;
                    }
                    return Ok(false);
                }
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

#[cfg(test)]
mod tests {
    use super::*;
    use yp_agent::abort_pair;

    #[test]
    fn host_cooldown_until_reads_provider_health_and_fails_open() {
        let dir =
            std::env::temp_dir().join(format!("yunuspi-cooldown-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let (_aborter, stop) = abort_pair();
        let host = Host {
            stop: &stop,
            recorder: None,
            agent_dir: &dir,
        };
        let msg = protocol(&json!({ "role": "assistant", "provider": "openai", "model": "gpt-5" }));
        // Missing file -> fails open.
        assert_eq!(host.cooldown_until(&msg), None);

        // Corrupt JSON -> fails open.
        std::fs::write(dir.join("provider-health.json"), "{not-json").unwrap();
        assert_eq!(host.cooldown_until(&msg), None);

        // Valid provider + model cooldown -> returns max.
        std::fs::write(
            dir.join("provider-health.json"),
            r#"{"providers":{"openai":{"cooldownUntil":1000,"models":{"gpt-5":{"cooldownUntil":2500}}}}}"#,
        )
        .unwrap();
        assert_eq!(host.cooldown_until(&msg), Some(2500.0));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
