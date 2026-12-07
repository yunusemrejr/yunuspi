//! Replacing old history with a summary, by the shared compaction rules.

use std::error::Error;

use serde_json::{Value, json};
use yp_agent::Signal;
use yp_ai::{ApiKey, Client, Context, Model, Options, abort_pair, prepare};
use yp_policy::compaction::{
    CompactionOptions, Summarizer, SummaryModel, SummaryRequest, compact, estimate_context_tokens,
    prepare_compaction, should_compact,
};

use super::record::protocol;
use super::run::Host;
use super::{Session, lock, text};
use crate::config::Config;

struct Summaries {
    client: Client,
    model: Value,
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
        let context = Context {
            system_prompt: Some(request.system_prompt.to_owned()),
            messages: vec![json!({
                "role": "user",
                "content": [{ "type": "text", "text": request.prompt }],
                "timestamp": 0,
            })],
            tools: Vec::new(),
        };
        let options = Options {
            api_key: self.key.clone(),
            max_tokens: Some(request.max_tokens),
            reasoning: request.reasoning.map(str::to_owned),
            // A one-off request must not write a prompt cache entry.
            cache_retention: Some("none".to_owned()),
            session_id: Some(self.session_id.clone()),
            retry_owner: Some("session".to_owned()),
            ..Options::default()
        };
        let prepared = prepare(&Model(self.model.clone()), &context, &options);
        let (client, stop) = (self.client.clone(), self.stop.clone());
        async move {
            let prepared = prepared.map_err(|error| error.to_string())?;
            let (_aborter, abort) = abort_pair();
            tokio::select! {
                outcome = client.send(&prepared, abort, |_, _| {}) => Ok(protocol(&outcome.message)),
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
        self.recorder
            .emit(&json!({ "type": "compaction_start", "reason": reason }));
        let outcome = self.summarize(instructions, stop).await;
        let mut end = json!({
            "type": "compaction_end", "reason": reason, "aborted": stop.is_aborted(),
            "willRetry": reason == "overflow" && outcome.is_ok(),
        });
        match &outcome {
            Ok(result) => end["result"] = result.clone(),
            Err(error) if !stop.is_aborted() => {
                end["errorMessage"] = format!("Compaction failed: {error}").into();
            }
            Err(_) => {}
        }
        self.recorder.emit(&end);
        outcome
    }

    async fn summarize(&self, instructions: Option<&str>, stop: &Signal) -> Result<Value, String> {
        let model = lock(&self.state.model).clone();
        let (path, session_id) = {
            let store = lock(&self.state.store);
            let branch = store.branch(None).map_err(|error| error.to_string())?;
            let path: Vec<_> = branch.into_iter().cloned().collect();
            (path, store.session_id().to_owned())
        };
        let window = model["contextWindow"].as_f64();
        let preparation = prepare_compaction(&path, self.compaction, window)
            .map_err(|_| "The session file has a cycle in its history".to_owned())?
            .ok_or("Nothing to compact (session too small)")?;
        let provider = text(&model, "provider");
        let config = &self.runtime.config;
        let keys = config.provider_keys();
        let key = Config::api_key(
            &config.agent_dir,
            &provider,
            keys.get(&provider).map(String::as_str),
        )?;
        let summary_model = SummaryModel {
            id: text(&model, "id"),
            max_tokens: model["maxTokens"].as_f64().unwrap_or_default(),
            context_window: window.unwrap_or_default(),
            reasoning: model["reasoning"] == true,
            provider,
        };
        let mut summaries = Summaries {
            client: self.runtime.client.clone(),
            model,
            key: Some(key),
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
        let mut record = json!({
            "summary": result.summary,
            "firstKeptEntryId": result.first_kept_entry_id,
            "tokensBefore": result.tokens_before,
            "usage": result.usage,
            "details": result.details(),
        });
        self.state.append(result.into_entry())?;
        let messages = self.state.context()?;
        let held: Vec<_> = messages.iter().map(|m| protocol(m)).collect();
        record["estimatedTokensAfter"] = estimate_context_tokens(&held).tokens.into();
        self.agent.set_messages(messages);
        Ok(record)
    }
}
