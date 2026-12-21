//! A route that cannot answer, and the model the run goes on with instead.
//!
//! The retry rules (`yp_policy::retry`) wait out what time fixes. What is left when they give up
//! is a route whose account has no funds, whose key is refused, which does not serve the model,
//! or which stays rate-limited or down. The message the person sent is still unanswered, so the
//! run continues on another model that has credentials, is not cooling down, fits the
//! conversation, and says in one notice what failed and what it switched to.

use std::path::Path;

use serde_json::{Value, json};
use yp_policy::compaction::estimate_context_tokens;
use yp_policy::retry::{FailureKind, describe_failure, failure_kind};

use super::record::protocol;
use super::{Session, lock, now_ms, text};

/// Models tried one after another for one message; a failure of the last one stops the run.
const MAX_SWITCHES: usize = 3;
/// Tokens the conversation needs beside what it holds, so the reply fits too.
const HEADROOM_TOKENS: f64 = 8_000.0;

/// A model by provider and id.
pub(super) type Route = (String, String);

/// Where one message has been: the routes that failed it, the providers whose account turned it
/// away, and how many times it moved to another model.
#[derive(Default)]
pub(super) struct Journey {
    failed: Vec<Route>,
    refused: Vec<String>,
    switches: usize,
}

impl Journey {
    /// A route failed the message. A refused key or an account without funds turns away every
    /// model of that provider for the rest of the run; a model that is down or limited does not.
    fn fail(&mut self, route: Route, kind: FailureKind) {
        if matches!(kind, FailureKind::Payment | FailureKind::Credentials)
            && !self.refused.contains(&route.0)
        {
            self.refused.push(route.0.clone());
        }
        if !self.failed.contains(&route) {
            self.failed.push(route);
        }
    }

    /// Only moves that happened count; a candidate that could not be selected costs none.
    fn may_switch(&self) -> bool {
        self.switches < MAX_SWITCHES
    }

    fn allows(&self, route: &Route) -> bool {
        !self.failed.contains(route) && !self.refused.contains(&route.0)
    }
}

pub(super) fn route_of(model: &Value) -> Route {
    (text(model, "provider"), text(model, "id"))
}

/// The model's own name without a provider path, so one model is recognised under every provider.
fn leaf(id: &str) -> String {
    id.rsplit('/').next().unwrap_or(id).to_lowercase()
}

/// A consistent snapshot per selection, even for a catalog with thousands of routes.
pub(super) fn provider_health(agent_dir: &Path) -> Value {
    let file = std::env::var_os("PI_PROVIDER_STATE_FILE")
        .map_or_else(|| agent_dir.join("provider-health.json"), Into::into);
    std::fs::read(file)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or(Value::Null)
}

fn enabled_id(entry: &str) -> &str {
    crate::config::split_level(entry).map_or(entry, |(id, _)| id)
}

/// A missing price must not win a tie against an explicitly free route.
fn price(model: &Value) -> f64 {
    let cost = &model["cost"];
    match (cost["input"].as_f64(), cost["output"].as_f64()) {
        (Some(input), Some(output)) if input >= 0.0 && output >= 0.0 => input + output,
        _ => f64::INFINITY,
    }
}

pub(super) fn cooling_until(state: &Value, provider: &str, id: &str) -> f64 {
    let entry = &state["providers"][provider];
    let route = entry["cooldownUntil"].as_f64().unwrap_or(0.0);
    let model = entry["models"][id]["cooldownUntil"].as_f64().unwrap_or(0.0);
    route.max(model)
}

fn has_images(messages: &[std::sync::Arc<Value>]) -> bool {
    messages.iter().any(|message| {
        message["content"]
            .as_array()
            .is_some_and(|parts| parts.iter().any(|part| part["type"] == "image"))
    })
}

impl Session {
    /// The models that could carry on, best first: the same model on another provider, the
    /// default model, the models the person enabled in their order, then the rest by window and
    /// price. Never a route that failed the message, a provider whose account turned it away,
    /// one cooling down, one whose window is too small for the conversation. After a limit or a
    /// server fault another model of the same provider is the last choice, not excluded.
    fn fallback_candidates(&self, from: &Value, journey: &Journey) -> Vec<Value> {
        let Ok(models) = self.available_models() else {
            return Vec::new();
        };
        let held = self.agent.messages();
        let protocol_held: Vec<_> = held.iter().map(|message| protocol(message)).collect();
        let needed = estimate_context_tokens(&protocol_held).tokens + HEADROOM_TOKENS;
        let images = has_images(&held);
        let now = now_ms() as f64;
        let settings = &self.runtime.config.settings;
        let health = provider_health(&self.runtime.config.agent_dir);
        let from_provider = text(from, "provider");
        let from_leaf = leaf(&text(from, "id"));
        let reasoning = from["reasoning"] == true;
        let default = (
            text(settings, "defaultProvider"),
            text(settings, "defaultModel"),
        );
        let enabled: Vec<&str> = settings["enabledModels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(enabled_id)
            .collect();

        let mut ranked: Vec<(f64, f64, f64, Value)> = models
            .into_iter()
            .filter(|model| {
                let route = route_of(model);
                let window = model["contextWindow"].as_f64().unwrap_or(0.0);
                model["refused"].is_null()
                    && model["api"] != "pending"
                    && !route.0.is_empty()
                    && !route.1.is_empty()
                    && journey.allows(&route)
                    && window >= needed
                    && (!images
                        || model["input"]
                            .as_array()
                            .is_some_and(|kinds| kinds.iter().any(|kind| kind == "image")))
                    && cooling_until(&health, &route.0, &route.1) <= now
            })
            .map(|model| {
                let (provider, id) = route_of(&model);
                let name = format!("{provider}/{id}");
                let mut rank = if leaf(&id) == from_leaf {
                    0.0
                } else if (provider.as_str(), id.as_str())
                    == (default.0.as_str(), default.1.as_str())
                {
                    10.0
                } else if let Some(at) = enabled
                    .iter()
                    .position(|entry| *entry == name || *entry == id)
                {
                    20.0 + at.min(100) as f64
                } else {
                    200.0
                };
                if reasoning && model["reasoning"] != true {
                    rank += 5.0;
                }
                if provider == from_provider {
                    rank += 50.0;
                }
                let window = -model["contextWindow"].as_f64().unwrap_or(0.0);
                (rank, window, price(&model), model)
            })
            .collect();
        ranked.sort_by(|a, b| {
            a.0.total_cmp(&b.0)
                .then(a.1.total_cmp(&b.1))
                .then(a.2.total_cmp(&b.2))
        });
        ranked.into_iter().map(|(.., model)| model).collect()
    }

    /// Called with the response a run ended on when it is an error the retries could not clear.
    /// Switches to another model and returns true when the same message can go on; otherwise
    /// tells the person what failed and what they can do, and returns false.
    pub(super) async fn route_after_failure(
        &self,
        response: &yp_protocol::Message<'static>,
        journey: &mut Journey,
    ) -> bool {
        let kind = failure_kind(response);
        if kind == FailureKind::Other {
            return false;
        }
        let why = describe_failure(response);
        let from = lock(&self.state.model).clone();
        let from_name = format!("{}/{}", text(&from, "provider"), text(&from, "id"));
        journey.fail(route_of(&from), kind);
        if kind.may_switch_when_exhausted() && journey.may_switch() {
            for next in self.fallback_candidates(&from, journey) {
                let route = route_of(&next);
                let (provider, id) = route.clone();
                if self.switch_model(&provider, &id, "fallback").await.is_err() {
                    journey.failed.push(route);
                    continue;
                }
                journey.switches += 1;
                // The run goes on: its end is not the end of the turn.
                self.recorder.go_on_elsewhere(&why);
                let to_name = format!("{provider}/{id}");
                let note = format!(
                    "{why}. Switched from {from_name} to {to_name} to answer your message."
                );
                self.say(
                    &note,
                    "warning",
                    json!({ "from": from_name, "to": to_name, "reason": why }),
                );
                return true;
            }
        }
        self.recorder.release_ends();
        let provider = text(&from, "provider");
        let advice = match kind {
            FailureKind::Connection => {
                "Nothing was lost: check the network, then send \"continue\" to try again."
                    .to_owned()
            }
            FailureKind::RateLimit | FailureKind::Server => format!(
                "Wait a little and send \"continue\", or pick another model with /model. {from_name} is still the current model."
            ),
            _ => format!(
                "Add credits or a key for {provider}, enable another model with a key, or pick one with /model."
            ),
        };
        let reason = if kind == FailureKind::Connection {
            format!("{why} and did not come back after the retries")
        } else {
            format!("{why}, and no other model with credentials fits this conversation right now")
        };
        self.say(
            &format!("{reason}. {advice}"),
            "error",
            json!({ "from": from_name, "reason": why }),
        );
        false
    }

    /// A notice the person sees, kept in the session beside the conversation and out of what the
    /// model is sent.
    fn say(&self, text: &str, tone: &str, details: Value) {
        self.recorder.notice(tone, text);
        let kept = json!({
            "customType": "route-fallback", "content": text, "display": true,
            "details": details, "excludeFromContext": true,
        });
        if let Err(error) = self.recorder.save_custom(&kept) {
            eprintln!("The route notice was not saved: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_suffixes_and_unknown_prices_survive_fallback_ranking() {
        assert_eq!(enabled_id("vendor/model:free:high"), "vendor/model:free");
        assert_eq!(enabled_id("vendor/model:free"), "vendor/model:free");
        let zero = json!({"cost": {"input": 0, "output": 0}});
        let known = json!({"cost": {"input": 1.0, "output": 2.5}});
        assert!(price(&zero) < price(&known));
        assert!(price(&known) < price(&json!({"cost": {"input": 0}})));
    }

    #[test]
    fn cooldown_combines_account_and_route_limits_without_penalising_siblings() {
        let snapshot = json!({"providers": {"p": {"cooldownUntil": 20,
            "models": {"busy": {"cooldownUntil": 50}, "ok": {"cooldownUntil": 10}}}}});
        assert_eq!(cooling_until(&snapshot, "p", "busy"), 50.);
        assert_eq!(cooling_until(&snapshot, "p", "ok"), 20.);
        assert_eq!(cooling_until(&snapshot, "other", "busy"), 0.);
    }

    fn route(provider: &str, id: &str) -> Route {
        (provider.to_owned(), id.to_owned())
    }

    #[test]
    fn candidates_that_could_not_be_selected_cost_no_switch() {
        let mut journey = Journey::default();
        for id in ["a", "b", "c", "d", "e"] {
            journey.failed.push(route("p", id));
        }
        assert!(journey.may_switch());
        journey.switches = MAX_SWITCHES;
        assert!(!journey.may_switch());
    }

    #[test]
    fn an_account_fault_turns_the_provider_away_for_the_whole_run_a_limit_only_the_route() {
        let mut journey = Journey::default();
        journey.fail(route("a", "x"), FailureKind::Credentials);
        journey.fail(route("b", "y"), FailureKind::RateLimit);
        journey.fail(route("c", "z"), FailureKind::ModelUnavailable);
        assert!(
            !journey.allows(&route("a", "other")),
            "a refused key refuses every model of the provider"
        );
        assert!(!journey.allows(&route("b", "y")));
        assert!(
            journey.allows(&route("b", "other")),
            "a limit on one model leaves the provider's others"
        );
        assert!(journey.allows(&route("c", "other")));
    }
}
