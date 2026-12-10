//! Runs the cases of `tests/policy-parity.test.mjs`: a JSON array on stdin, one result each.

use std::collections::VecDeque;
use std::io::{Read, Write};

use serde_json::{Map, Value, json};
use yp_policy::compaction::*;
use yp_policy::overflow::{is_context_overflow, is_recoverable_length};
use yp_policy::provider_retry::*;
use yp_policy::retry::*;
use yp_protocol::{Message, SessionEntry, Usage};

type Error = Box<dyn std::error::Error + Send + Sync>;

fn message(value: &Value) -> Message<'static> {
    Message::new(value.as_object().cloned().unwrap_or_default())
}

fn plain(message: &Message<'_>) -> Value {
    Value::Object(message.fields().clone())
}

fn all(messages: &[Message<'_>]) -> Value {
    messages.iter().map(plain).collect()
}

#[derive(Default)]
struct Host {
    now: f64,
    abort_at: Option<f64>,
    cooldown: Vec<Option<f64>>,
    events: Vec<Value>,
}

impl RetryHost for Host {
    fn now_ms(&self) -> f64 {
        self.now
    }

    fn aborted(&self) -> bool {
        self.abort_at.is_some_and(|at| at <= self.now)
    }

    async fn sleep(&mut self, delay_ms: f64) {
        let end = self.now + delay_ms;
        self.now = self.abort_at.map_or(end, |at| at.clamp(self.now, end));
    }

    fn cooldown_until(&self, response: &Message<'static>) -> Option<f64> {
        let call = response.fields().get("call")?.as_u64()?;
        *self.cooldown.get(usize::try_from(call).ok()?)?
    }

    fn on_event(&mut self, event: RetryEvent<'_>) {
        self.events.push(match event {
            RetryEvent::Scheduled {
                attempt,
                max_attempts,
                delay_ms,
                error,
                ..
            } => json!(["scheduled", attempt, max_attempts, delay_ms, error]),
            RetryEvent::AttemptStart => json!(["start"]),
            RetryEvent::Finished {
                success,
                attempt,
                final_error,
            } => json!(["finished", success, attempt, final_error]),
        });
    }
}

/// Answers each request with the next scripted response and records what was asked.
struct Script {
    responses: VecDeque<Value>,
    requests: Vec<Value>,
}

impl Summarizer for Script {
    async fn summarize(&mut self, request: &SummaryRequest) -> Result<Message<'static>, Error> {
        self.requests.push(json!({
            "system": request.system_prompt,
            "prompt": request.prompt,
            "maxTokens": request.max_tokens,
            "reasoning": request.reasoning,
        }));
        let response = self.responses.pop_front().ok_or("no scripted response")?;
        Ok(message(&response))
    }
}

fn script(case: &Value) -> Script {
    let responses = case["responses"].as_array().cloned().unwrap_or_default();
    Script {
        responses: responses.into(),
        requests: Vec::new(),
    }
}

fn model(case: &Value) -> SummaryModel {
    let model = &case["model"];
    SummaryModel {
        provider: model["provider"].as_str().unwrap_or_default().to_owned(),
        id: model["id"].as_str().unwrap_or_default().to_owned(),
        max_tokens: model["maxTokens"].as_f64().unwrap_or(0.0),
        context_window: model["contextWindow"].as_f64().unwrap_or(0.0),
        reasoning: model["reasoning"] == true,
    }
}

fn headers(value: &Value) -> Vec<(&str, &str)> {
    let pairs = value.as_object().into_iter().flatten();
    pairs
        .filter_map(|(name, value)| Some((name.as_str(), value.as_str()?)))
        .collect()
}

fn classify(case: &Value) -> Value {
    let mut subject = message(&case["message"]);
    let window = case["window"].as_f64();
    let overflow = is_context_overflow(&subject, window);
    let recoverable = is_recoverable_length(&subject, case["desired"].as_f64().unwrap_or(0.0));
    let cooldown = uses_provider_cooldown(&subject);
    let max = case["maxDelay"].as_f64();
    let delay = assistant_retry_delay(&subject, 2000.0, max);
    let cooling = assistant_cooldown_retry_delay(
        &subject,
        case["attempt"].as_u64().unwrap_or(0) as u32,
        max,
        case["until"].as_f64(),
        case["windowUntil"].as_f64().unwrap_or(f64::INFINITY),
        1_000_000.0,
    );
    let retryable = is_retryable_assistant_error(&mut subject);
    json!({
        "overflow": overflow, "recoverable": recoverable, "cooldown": cooldown,
        "delay": delay, "cooldownDelay": cooling, "retryable": retryable, "after": plain(&subject),
        "failure": failure_kind(&subject).as_str(), "describe": describe_failure(&subject),
    })
}

fn transport(case: &Value) -> Value {
    let headers = headers(&case["headers"]);
    let now = case["now"].as_f64().unwrap_or(0.0);
    let status = case["status"].as_u64().map(|status| status as u16);
    let mut subject = message(&json!({"role": "assistant"}));
    capture_retry_advice(&mut subject, status, &headers, now);
    let wait = request_retry_delay_ms(
        &headers,
        case["index"].as_u64().unwrap_or(0) as u32,
        case["maxDelay"].as_f64(),
        "boom",
        now,
        0.5,
    );
    let retried = is_retryable_request(status, &headers);
    json!({
        "retryAfter": read_retry_after_ms(&headers, now),
        "advice": plain(&subject),
        "retried": retried,
        "wait": retried.then(|| match wait {
            Ok(ms) => json!(ms),
            Err(error) => json!(error.to_string()),
        }),
    })
}

async fn retry_loop(case: &Value) -> Result<Value, Error> {
    let responses = case["responses"].as_array().ok_or("responses")?;
    let policy = case["policy"].as_object().map(|policy| RetryPolicy {
        enabled: policy.get("enabled") == Some(&Value::Bool(true)),
        max_retries: policy
            .get("maxRetries")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
        network_retries: 0,
        base_delay_ms: policy
            .get("baseDelayMs")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        max_retry_delay_ms: policy.get("maxRetryDelayMs").and_then(Value::as_f64),
        cooldown_delay_ms: 25_000.0,
    });
    let mut host = Host {
        now: 1_000_000.0,
        abort_at: case["abortAt"].as_f64(),
        cooldown: responses.iter().map(|r| r["until"].as_f64()).collect(),
        events: Vec::new(),
    };
    let mut calls = 0;
    let result = retry_assistant_call(
        async || {
            let mut response: Map<String, Value> =
                responses[calls.min(responses.len() - 1)]["message"]
                    .as_object()
                    .cloned()
                    .ok_or("message")?;
            response.insert("call".into(), calls.min(responses.len() - 1).into());
            calls += 1;
            Ok::<_, Error>(Message::new(response))
        },
        policy.as_ref(),
        &mut host,
    )
    .await?;
    Ok(json!({"result": plain(&result), "calls": calls, "events": host.events, "now": host.now}))
}

fn entries(case: &Value) -> Result<Vec<SessionEntry>, Error> {
    Ok(serde_json::from_value(case["entries"].clone())?)
}

async fn compaction(case: &Value) -> Result<Value, Error> {
    let entries = entries(case)?;
    let number = |key: &str, default: f64| case["settings"][key].as_f64().unwrap_or(default);
    let defaults = CompactionSettings::default();
    let settings = CompactionSettings {
        enabled: case["settings"]["enabled"] != false,
        reserve_tokens: number("reserveTokens", defaults.reserve_tokens),
        keep_recent_tokens: number("keepRecentTokens", defaults.keep_recent_tokens),
    };
    let window = case["window"].as_f64();
    let messages = context_messages(&entries)?;
    let estimate = estimate_context_tokens(&messages);
    let cut = find_cut_point(&entries, 0, entries.len(), settings.keep_recent_tokens);
    let mut out = json!({
        "messages": all(&messages),
        "estimates": messages.iter().map(estimate_tokens).collect::<Vec<_>>(),
        "estimate": {
            "tokens": estimate.tokens, "usageTokens": estimate.usage_tokens,
            "trailingTokens": estimate.trailing_tokens, "lastUsageIndex": estimate.last_usage_index,
        },
        "shouldCompact": should_compact(estimate.tokens, window.unwrap_or(0.0), &settings),
        "lastUsage": last_assistant_usage(&entries).map(Usage::into_fields),
        "cut": {
            "firstKeptEntryIndex": cut.first_kept_entry_index,
            "turnStartIndex": cut.turn_start_index.map_or(-1, |i| i as i64),
            "isSplitTurn": cut.is_split_turn,
        },
        "llm": all(&convert_to_llm(&messages)),
        "serialized": serialize_conversation(&convert_to_llm(&messages)),
    });
    let Some(preparation) = prepare_compaction(&entries, settings, window)? else {
        out["preparation"] = Value::Null;
        return Ok(out);
    };
    out["preparation"] = json!({
        "firstKeptEntryId": preparation.first_kept_entry_id,
        "messagesToSummarize": all(&preparation.messages_to_summarize),
        "turnPrefixMessages": all(&preparation.turn_prefix_messages),
        "isSplitTurn": preparation.is_split_turn,
        "tokensBefore": preparation.tokens_before,
        "previousSummary": preparation.previous_summary,
        "fileLists": preparation.file_ops.lists(),
        "settings": [preparation.settings.reserve_tokens, preparation.settings.keep_recent_tokens],
    });
    let mut script = script(case);
    let options = CompactionOptions {
        custom_instructions: case["instructions"].as_str(),
        thinking_level: case["thinking"].as_str(),
    };
    let result = compact(
        preparation,
        &model(case),
        options,
        &mut script,
        None,
        &mut Host::default(),
    )
    .await;
    out["requests"] = script.requests.into();
    match result {
        Ok(result) => {
            out["result"] = json!({
                "summary": result.summary, "firstKeptEntryId": result.first_kept_entry_id,
                "tokensBefore": result.tokens_before, "usage": result.usage, "details": result.details(),
            });
            let entry = SessionEntry::new("new", Some("leaf"), "t", result.into_entry());
            out["entry"] = serde_json::to_value(entry)?;
        }
        Err(error) => out["error"] = error.to_string().into(),
    }
    Ok(out)
}

async fn branch(case: &Value) -> Result<Value, Error> {
    let entries = entries(case)?;
    let (collected, ancestor) = collect_entries_for_branch_summary(
        &entries,
        case["oldLeaf"].as_str(),
        case["target"].as_str().ok_or("target")?,
    )?;
    let prepared = prepare_branch_entries(&collected, case["budget"].as_f64().unwrap_or(0.0));
    let mut script = script(case);
    let options = BranchOptions {
        custom_instructions: case["instructions"].as_str(),
        replace_instructions: case["replace"] == true,
        reserve_tokens: case["reserve"].as_f64(),
    };
    let outcome = generate_branch_summary(
        &collected,
        &model(case),
        options,
        &mut script,
        None,
        &mut Host::default(),
    )
    .await;
    let outcome = match outcome {
        Ok(BranchOutcome::Nothing) => json!({"summary": "No content to summarize"}),
        Ok(BranchOutcome::Aborted) => json!({"aborted": true}),
        Ok(BranchOutcome::Summary {
            summary,
            usage,
            read_files,
            modified_files,
        }) => json!({
            "summary": summary, "usage": usage,
            "readFiles": read_files, "modifiedFiles": modified_files,
        }),
        Err(error) => json!({"error": error.to_string()}),
    };
    Ok(json!({
        "ids": collected.iter().map(|e| e.id()).collect::<Vec<_>>(),
        "ancestor": ancestor,
        "messages": all(&prepared.messages),
        "totalTokens": prepared.total_tokens,
        "fileLists": prepared.file_ops.lists(),
        "requests": script.requests,
        "outcome": outcome,
    }))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let cases: Vec<Value> = serde_json::from_str(&input)?;
    let mut results = Vec::new();
    for case in &cases {
        results.push(match case["op"].as_str() {
            Some("classify") => classify(case),
            Some("transport") => transport(case),
            Some("retry") => retry_loop(case).await?,
            Some("compaction") => compaction(case).await?,
            Some("branch") => branch(case).await?,
            _ => return Err("unknown op".into()),
        });
    }
    std::io::stdout().write_all(serde_json::to_string(&results)?.as_bytes())?;
    Ok(())
}
