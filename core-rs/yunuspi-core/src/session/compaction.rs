//! Replacing old history with a summary, by the shared compaction rules.

use std::error::Error;

use serde_json::{Value, json};
use yp_agent::Signal;
use yp_agent::adapter::Auth;
use yp_ai::{ApiKey, Client, Context, Model, Options, abort_pair, prepare};
use yp_policy::compaction::{
    CompactionOptions, Preparation, Summarizer, SummaryModel, SummaryRequest, compact,
    estimate_context_tokens, prepare_compaction, should_compact,
};
use yp_protocol::{NewEntry, Usage};

use super::record::protocol;
use super::run::Host;
use super::{Session, host_models, lock, text};
use crate::config::Config;
use crate::port::HostPort;

struct Summaries {
    client: Client,
    port: HostPort,
    model: Value,
    /// From `auth.json` or `models.json`; with a host attached the host is asked with each request.
    key: Option<ApiKey>,
    session_id: String,
    stop: Signal,
}

type Failure = Box<dyn Error + Send + Sync>;

impl Summarizer for Summaries {
    fn summarize(
        &mut self,
        request: &SummaryRequest,
    ) -> impl Future<Output = Result<yp_protocol::Message<'static>, Failure>> + Send {
        let messages = vec![json!({
            "role": "user",
            "content": [{ "type": "text", "text": request.prompt }],
            "timestamp": 0,
        })];
        let system_prompt = request.system_prompt.to_owned();
        let reasoning = request.reasoning.map(str::to_owned);
        let max_tokens = request.max_tokens;
        let (client, port, stop) = (self.client.clone(), self.port.clone(), self.stop.clone());
        let (model, key) = (self.model.clone(), self.key.clone());
        let session_id = self.session_id.clone();
        async move {
            let sent = async {
                if host_models::is_delegated(&port, &model) {
                    let mut options =
                        host_models::request_options(&session_id, reasoning.as_deref());
                    options.insert("maxTokens".to_owned(), json!(max_tokens));
                    // A one-off request must not write a prompt cache entry.
                    options.insert("cacheRetention".to_owned(), json!("none"));
                    let message =
                        host_models::complete(&port, &model, &system_prompt, &messages, options)
                            .await?;
                    return Ok(protocol(&message));
                }
                let auth = if port.is_attached() {
                    host_models::host_auth(&port, &model).await?
                } else {
                    Auth {
                        api_key: key,
                        ..Auth::default()
                    }
                };
                let mut model = Model(model);
                let mut options = Options {
                    max_tokens: Some(max_tokens),
                    reasoning,
                    cache_retention: Some("none".to_owned()),
                    session_id: Some(session_id),
                    retry_owner: Some("session".to_owned()),
                    ..Options::default()
                };
                auth.apply(&mut model, &mut options);
                let context = Context {
                    system_prompt: Some(system_prompt),
                    messages,
                    tools: Vec::new(),
                };
                let prepared = prepare(&model, &context, &options).map_err(|e| e.to_string())?;
                let (_aborter, abort) = abort_pair();
                let outcome = client.send(&prepared, abort, |_, _| {}).await;
                Ok::<_, String>(protocol(&outcome.message))
            };
            tokio::select! {
                outcome = sent => outcome.map_err(Failure::from),
                () = stop.aborted() => Err("Compaction cancelled".into()),
            }
        }
    }
}

impl Session {
    /// Whether automatic compaction is on and the context is nearly full.
    pub(super) fn is_full(&self) -> bool {
        let held: Vec<_> = self.agent.messages().iter().map(|m| protocol(m)).collect();
        let window = lock(&self.state.model)["contextWindow"]
            .as_f64()
            .unwrap_or_default();
        self.compaction.enabled
            && should_compact(
                estimate_context_tokens(&held).tokens,
                window,
                &self.compaction,
            )
    }

    /// `reason` is `manual`, `threshold` or `overflow`.
    pub async fn compact(
        &self,
        reason: &str,
        instructions: Option<&str>,
        stop: &Signal,
    ) -> Result<Value, String> {
        let _compacting = self.busy.compacting();
        self.recorder
            .emit(&json!({ "type": "compaction_start", "reason": reason }));
        let outcome = self.summarize(reason, instructions, stop).await;
        // Stopped or vetoed before anything was saved. A saved compaction stays one even when the
        // stop arrives while the handlers hear of it, and an overflow one is then retried.
        let committed = outcome.is_ok();
        let aborted = !committed
            && (stop.is_aborted() || matches!(&outcome, Err(error) if error == CANCELLED));
        let mut end = json!({
            "type": "compaction_end", "reason": reason, "aborted": aborted,
            "willRetry": reason == "overflow" && committed,
        });
        match &outcome {
            Ok(result) => end["result"] = result.clone(),
            Err(error) if !aborted => {
                end["errorMessage"] = format!("Compaction failed: {error}").into();
            }
            Err(_) => {}
        }
        self.recorder.emit(&end);
        if let Err(error) = &outcome {
            let mut failed = json!({
                "type": "session_compact_failed", "reason": reason, "aborted": aborted,
                "willRetry": false, "fromExtension": false,
            });
            if !aborted {
                failed["errorMessage"] = format!("Compaction failed: {error}").into();
            }
            // A host that cannot be reached has been noted for the run by `emit_answer`.
            let _ = self.emit_event(failed).await;
        }
        outcome
    }

    /// Lets `session_before_compact` handlers veto, add to what is summarized, or supply the
    /// summary: the extension's compaction, when one answered with it.
    async fn ask_before_compact(
        &self,
        preparation: &mut Preparation,
        path: &[yp_protocol::SessionEntry],
        reason: &str,
        instructions: Option<&str>,
        stop: &Signal,
    ) -> Result<Option<ExtensionCompaction>, String> {
        // The lists below can be megabytes: not sent where no handler would read them.
        let probe = tokio::select! {
            probe = self.runtime.port.request("handlers", json!({ "event": "session_before_compact" })) => probe,
            () = stop.aborted() => return Err(CANCELLED.to_owned()),
        };
        if matches!(&probe, Ok(answer) if answer["has"] == false) {
            return Ok(None);
        }
        let settings = preparation.settings;
        let event = json!({
            "type": "session_before_compact",
            "preparation": {
                "firstKeptEntryId": preparation.first_kept_entry_id,
                "messagesToSummarize": preparation.messages_to_summarize,
                "turnPrefixMessages": preparation.turn_prefix_messages,
                "isSplitTurn": preparation.is_split_turn,
                "tokensBefore": preparation.tokens_before,
                "previousSummary": preparation.previous_summary,
                "settings": {
                    "enabled": settings.enabled,
                    "reserveTokens": settings.reserve_tokens,
                    "keepRecentTokens": settings.keep_recent_tokens,
                },
            },
            "customInstructions": instructions,
            "reason": reason,
            "willRetry": reason == "overflow",
        });
        let answer = tokio::select! {
            answer = self.emit_answer(event) => answer?,
            () = stop.aborted() => return Err(CANCELLED.to_owned()),
        };
        if answer["cancel"] == true || stop.is_aborted() {
            return Err(CANCELLED.to_owned());
        }
        // The handlers change `preparation` in place; the host sends back the lists it changed.
        let revised = |key: &str| -> Option<Vec<yp_protocol::Message<'static>>> {
            answer["preparation"][key]
                .as_array()
                .map(|list| list.iter().map(|message| protocol(message)).collect())
        };
        if let Some(messages) = revised("messagesToSummarize") {
            preparation.messages_to_summarize = messages;
        }
        if let Some(messages) = revised("turnPrefixMessages") {
            preparation.turn_prefix_messages = messages;
        }
        let Some(given) = answer["compaction"].as_object() else {
            return Ok(None);
        };
        let summary = given
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let first_kept = given.get("firstKeptEntryId").and_then(Value::as_str);
        let tokens = given.get("tokensBefore").and_then(Value::as_u64);
        let valid = !summary.trim().is_empty()
            && tokens.is_some()
            && first_kept.is_some_and(|id| path.iter().any(|entry| entry.id() == Some(id)));
        if !valid {
            return Err("Invalid compaction result; keeping existing history".to_owned());
        }
        Ok(Some(ExtensionCompaction {
            summary: summary.to_owned(),
            first_kept_entry_id: first_kept.unwrap_or_default().to_owned(),
            tokens_before: tokens.unwrap_or_default(),
            usage: given.get("usage").and_then(Value::as_object).cloned(),
            details: given
                .get("details")
                .filter(|details| !details.is_null())
                .cloned(),
        }))
    }

    async fn summarize(
        &self,
        reason: &str,
        instructions: Option<&str>,
        stop: &Signal,
    ) -> Result<Value, String> {
        let model = lock(&self.state.model).clone();
        let (path, session_id) = {
            let store = lock(&self.state.store);
            let branch = store.branch(None).map_err(|error| error.to_string())?;
            let path: Vec<_> = branch.into_iter().cloned().collect();
            (path, store.session_id().to_owned())
        };
        let window = model["contextWindow"].as_f64();
        let mut preparation = prepare_compaction(&path, self.compaction, window)
            .map_err(|_| "The session file has a cycle in its history".to_owned())?
            .ok_or("Nothing to compact (session too small)")?;
        let supplied = if self.runtime.port.is_attached() {
            self.ask_before_compact(&mut preparation, &path, reason, instructions, stop)
                .await?
        } else {
            None
        };
        let provider = text(&model, "provider");
        let config = &self.runtime.config;
        let port = self.runtime.port.clone();
        // With a host attached it provides the key, as it does for a turn.
        let key = if port.is_attached() {
            None
        } else {
            let keys = config.provider_keys();
            let fallback = keys.get(&provider).map(String::as_str);
            Some(Config::api_key(&config.agent_dir, &provider, fallback)?)
        };
        let summary_model = SummaryModel {
            id: text(&model, "id"),
            max_tokens: model["maxTokens"].as_f64().unwrap_or_default(),
            context_window: window.unwrap_or_default(),
            reasoning: model["reasoning"] == true,
            provider,
        };
        let (mut record, entry) = match supplied {
            Some(given) => given.into_parts(),
            None => {
                let mut summaries = Summaries {
                    client: self.runtime.client.clone(),
                    port,
                    model,
                    key,
                    session_id,
                    stop: stop.clone(),
                };
                let thinking = lock(&self.state.thinking).clone();
                let options = CompactionOptions {
                    custom_instructions: instructions,
                    thinking_level: Some(&thinking),
                };
                let mut host = Host {
                    stop,
                    recorder: None,
                    agent_dir: &self.runtime.config.agent_dir,
                };
                let result = compact(
                    preparation,
                    &summary_model,
                    options,
                    &mut summaries,
                    self.retry.as_ref(),
                    &mut host,
                )
                .await
                .map_err(|error| error.to_string())?;
                let record = json!({
                    "summary": result.summary,
                    "firstKeptEntryId": result.first_kept_entry_id,
                    "tokensBefore": result.tokens_before,
                    "usage": result.usage,
                    "details": result.details(),
                });
                (record, result.into_entry())
            }
        };
        let from_extension = matches!(
            &entry,
            NewEntry::Compaction {
                from_hook: Some(true),
                ..
            }
        );
        // The entry is written when this returns. `None` is a session with no host: there is
        // nobody to tell, so no `session_compact` is sent. A write that failed is the `?`.
        let saved = self.state.append_saved(entry, None)?;
        // The entry is saved, but callers must know when live memory could not be rebuilt
        // so they never continue with stale pre-compaction messages.
        match self.state.context() {
            Ok(messages) => {
                let held: Vec<_> = messages.iter().map(|m| protocol(m)).collect();
                record["estimatedTokensAfter"] = estimate_context_tokens(&held).tokens.into();
                self.agent.set_messages(messages);
            }
            Err(error) => {
                let message = format!(
                    "The compaction is saved, but the conversation could not be rebuilt from it: {error}"
                );
                self.recorder.notice("error", &message);
                return Err(message);
            }
        }
        if let Some(saved) = saved {
            // A host that cannot be reached has been noted for the run by `emit_answer`.
            let _ = self
                .emit_event(json!({
                    "type": "session_compact", "compactionEntry": saved,
                    "fromExtension": from_extension, "reason": reason,
                    "willRetry": reason == "overflow",
                }))
                .await;
        }
        Ok(record)
    }
}

/// The error of a compaction a handler or a stop ended, which the front ends see as aborted.
const CANCELLED: &str = "Compaction cancelled";

/// A compaction an extension made in place of the default one.
struct ExtensionCompaction {
    summary: String,
    first_kept_entry_id: String,
    tokens_before: u64,
    usage: Option<serde_json::Map<String, Value>>,
    details: Option<Value>,
}

impl ExtensionCompaction {
    /// The result the front ends are told, and the entry that records it.
    fn into_parts(self) -> (Value, NewEntry) {
        let record = json!({
            "summary": self.summary,
            "firstKeptEntryId": self.first_kept_entry_id,
            "tokensBefore": self.tokens_before,
            "usage": self.usage,
            "details": self.details,
        });
        let entry = NewEntry::Compaction {
            summary: self.summary,
            first_kept_entry_id: self.first_kept_entry_id,
            tokens_before: self.tokens_before,
            details: self.details,
            usage: self.usage.map(Usage::new),
            from_hook: Some(true),
        };
        (record, entry)
    }
}
