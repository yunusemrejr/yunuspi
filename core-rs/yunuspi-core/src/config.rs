//! Settings, models and credentials from the agent directory. Keys stay inside [`ApiKey`],
//! which does not print.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use yp_ai::{ApiKey, LEVELS};

/// The wire formats `yp-ai` speaks; others stream through the extension host.
pub const SUPPORTED_APIS: [&str; 2] = ["openai-completions", "openai-codex-responses"];

pub struct Config {
    pub agent_dir: PathBuf,
    pub settings: Value,
    providers: Map<String, Value>,
}

/// The models that `--provider` and `--model` (or one `provider/id` id) name, best match first.
/// `<id>:<level>`, the shorthand `--model` takes. A colon that is part of an id (`:free`) is
/// not one.
pub fn split_level(id: &str) -> Option<(&str, &str)> {
    id.rsplit_once(':')
        .filter(|(base, level)| !base.is_empty() && LEVELS.contains(level))
}

pub fn not_found(provider: Option<&str>, id: Option<&str>) -> String {
    let provider = provider.unwrap_or("*");
    let id = id.unwrap_or("*");
    let bare = id
        .strip_prefix(provider)
        .and_then(|rest| rest.strip_prefix('/'))
        .unwrap_or(id);
    format!("Model not found: {provider}/{bare}")
}

/// The models that `--provider` and `--model` name, best match first. An id as typed wins;
/// failing that, a `:level` suffix is set aside (see [`split_level`]).
pub fn matching<'a>(
    models: &'a [Value],
    provider: Option<&str>,
    id: Option<&str>,
) -> Vec<&'a Value> {
    let found = named(models, provider, id);
    match id.and_then(split_level) {
        Some((base, _)) if found.is_empty() => named(models, provider, Some(base)),
        _ => found,
    }
}

/// Mirrors `resolveCliModel` in core/coding-agent/src/core/model-resolver.js (matchCliModel,
/// lines 413-570): names compare without regard to case; with no provider, a first segment that
/// is a provider means that provider (`zai/glm-5` is provider `zai`), with the whole text as an id
/// the second choice; ids with slashes of their own (`qwen/q1` of `openrouter`) match as they are;
/// with a provider, an id that repeats it (`fake/m1`) loses the prefix. A retired id the host
/// lists under `aliases` names the model that replaced it.
fn named<'a>(models: &'a [Value], provider: Option<&str>, id: Option<&str>) -> Vec<&'a Value> {
    let is = |value: &Value, wanted: &str| {
        value
            .as_str()
            .is_some_and(|held| held.eq_ignore_ascii_case(wanted))
    };
    let known = |name: &str| models.iter().any(|model| is(&model["provider"], name));
    let called = |model: &Value, wanted: &str| {
        is(&model["id"], wanted)
            || model["aliases"]
                .as_array()
                .is_some_and(|old| old.iter().any(|old| is(old, wanted)))
    };
    let in_provider = |name: &str, wanted: Option<&str>| {
        models
            .iter()
            .filter(|model| is(&model["provider"], name))
            .filter(|model| wanted.is_none_or(|wanted| called(model, wanted)))
            .collect::<Vec<_>>()
    };
    // The whole text as an id of any provider, or as `provider/id`.
    let raw = |whole: &str| {
        models
            .iter()
            .filter(|model| {
                called(model, whole)
                    || whole.split_once('/').is_some_and(|(name, rest)| {
                        is(&model["provider"], name) && called(model, rest)
                    })
            })
            .collect::<Vec<_>>()
    };
    match (provider, id) {
        (None, None) => models.iter().collect(),
        (Some(name), None) => in_provider(name, None),
        (Some(name), Some(id)) => {
            let exact = in_provider(name, Some(id));
            let stripped = id
                .split_once('/')
                .filter(|(prefix, _)| prefix.eq_ignore_ascii_case(name))
                .map(|(_, rest)| in_provider(name, Some(rest)));
            if exact.is_empty() {
                stripped.unwrap_or_default()
            } else {
                exact
            }
        }
        (None, Some(id)) => match id.split_once('/') {
            Some((name, rest)) if known(name) => {
                let mut found = in_provider(name, Some(rest));
                found.extend(raw(id));
                found
            }
            _ => raw(id),
        },
    }
}

/// A JSON file of the agent directory; absent means empty.
fn read(path: &Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        // The parser's message could quote the file, which may hold keys.
        Ok(text) => {
            serde_json::from_str(&text).map_err(|_| format!("{} is not valid JSON", path.display()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(error) => Err(format!("Cannot read {}: {error}", path.display())),
    }
}

fn agent_dir() -> Result<PathBuf, String> {
    let set = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    if let Some(dir) = set("PI_CODING_AGENT_DIR") {
        return std::path::absolute(dir).map_err(|error| error.to_string());
    }
    let home = set("HOME")
        .or_else(|| set("USERPROFILE"))
        .ok_or("Neither PI_CODING_AGENT_DIR nor HOME is set")?;
    Ok(PathBuf::from(home).join(".pi").join("agent"))
}

/// `$NAME` and `${NAME}` from the environment, `$$` and `$!` literally.
fn expand(template: &str) -> Result<String, String> {
    if template.starts_with('!') {
        return Err("a key that is a shell command (!...) is not supported yet".to_owned());
    }
    let mut out = String::new();
    let mut rest = template;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        if let Some(literal) = rest.chars().next().filter(|c| matches!(c, '$' | '!')) {
            out.push(literal);
            rest = &rest[1..];
            continue;
        }
        let braced = rest.strip_prefix('{').and_then(|r| r.split_once('}'));
        let (name, after) = braced.unwrap_or_else(|| {
            let end = rest
                .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .unwrap_or(rest.len());
            rest.split_at(end)
        });
        if name.is_empty() {
            out.push('$');
            continue;
        }
        // The name stays out of the message: it may be part of a literal key with a `$`.
        let value = std::env::var(name)
            .ok()
            .filter(|value| !value.is_empty())
            .ok_or("an environment variable the key refers to is not set")?;
        out.push_str(&value);
        rest = after;
    }
    out.push_str(rest);
    Ok(out)
}

/// A model of `models.json` with the defaults the JavaScript core fills in.
fn complete(provider: &str, config: &Value, entry: &Value) -> Value {
    let id = entry["id"].as_str().unwrap_or_default();
    let mut model = json!({
        "id": id, "name": id, "api": config["api"], "provider": provider,
        "baseUrl": config["baseUrl"], "reasoning": false, "input": ["text"],
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
        "contextWindow": 128_000, "maxTokens": 16_384,
    });
    for source in [config, entry] {
        for key in ["compat", "headers"] {
            if let Some(Value::Object(fields)) = source.get(key) {
                if !model[key].is_object() {
                    model[key] = json!({});
                }
                for (name, value) in fields {
                    model[key][name] = value.clone();
                }
            }
        }
    }
    for (key, value) in entry.as_object().into_iter().flatten() {
        if !matches!(key.as_str(), "compat" | "headers") {
            model[key] = value.clone();
        }
    }
    model
}

impl Config {
    pub fn load() -> Result<Self, String> {
        let agent_dir = agent_dir()?;
        let settings = read(&agent_dir.join("settings.json"))?;
        let providers = match read(&agent_dir.join("models.json"))?.get_mut("providers") {
            Some(Value::Object(providers)) => std::mem::take(providers),
            _ => Map::new(),
        };
        Ok(Self {
            agent_dir,
            settings,
            providers,
        })
    }

    fn models(&self) -> impl Iterator<Item = Value> {
        self.providers.iter().flat_map(|(provider, config)| {
            let entries = config["models"].as_array().into_iter().flatten();
            entries.map(move |entry| complete(provider, config, entry))
        })
    }

    /// The models that can be used: a supported API and a key.
    pub fn available_models(&self) -> Vec<Value> {
        let keys = self.provider_keys();
        self.models()
            .filter(|model| {
                let provider = model["provider"].as_str().unwrap_or_default();
                let fallback = keys.get(provider).map(String::as_str);
                SUPPORTED_APIS.contains(&model["api"].as_str().unwrap_or_default())
                    && Self::api_key(&self.agent_dir, provider, fallback).is_ok()
            })
            .collect()
    }

    /// The named model, else the first of the provider, else the first of all.
    pub fn model(&self, provider: Option<&str>, id: Option<&str>) -> Result<Value, String> {
        let models: Vec<Value> = self.models().collect();
        let model = matching(&models, provider, id)
            .first()
            .map(|model| (*model).clone())
            .ok_or_else(|| not_found(provider, id))?;
        let api = model["api"].as_str().unwrap_or_default();
        if !SUPPORTED_APIS.contains(&api) {
            return Err(format!(
                "Model {}/{} uses the {api:?} API, which yunuspi-core does not support (only {}).",
                model["provider"].as_str().unwrap_or_default(),
                model["id"].as_str().unwrap_or_default(),
                SUPPORTED_APIS.join(" and ")
            ));
        }
        Ok(model)
    }

    /// The key for a provider: `auth.json` first, then `models.json`. Read on every
    /// request, so a login made meanwhile counts.
    pub fn api_key(
        agent_dir: &Path,
        provider: &str,
        fallback: Option<&str>,
    ) -> Result<ApiKey, String> {
        let auth = read(&agent_dir.join("auth.json"))?;
        let stored = &auth[provider];
        let about = |error: String| format!("No usable key for {provider}: {error}");
        match stored["type"].as_str() {
            Some("api_key") => {
                let key = stored["key"]
                    .as_str()
                    .ok_or_else(|| about("auth.json has no key".into()))?;
                expand(key).map(ApiKey::new).map_err(about)
            }
            Some("oauth") => {
                let expired = stored["expires"].as_f64().is_some_and(|at| {
                    std::time::UNIX_EPOCH
                        .elapsed()
                        .is_ok_and(|now| now.as_millis() as f64 >= at)
                });
                let access = stored["access"]
                    .as_str()
                    .filter(|_| !expired)
                    .ok_or_else(|| {
                        about("the login has expired and yunuspi-core cannot refresh it yet".into())
                    })?;
                Ok(ApiKey::new(access))
            }
            _ => {
                let template = fallback.ok_or_else(|| about("none is configured".into()))?;
                expand(template).map(ApiKey::new).map_err(about)
            }
        }
    }

    /// Whether a provider is signed in with an account instead of a key.
    pub fn uses_oauth(agent_dir: &Path, provider: &str) -> bool {
        read(&agent_dir.join("auth.json")).is_ok_and(|auth| auth[provider]["type"] == "oauth")
    }

    /// The `apiKey` templates of `models.json`, by provider.
    pub fn provider_keys(&self) -> HashMap<String, String> {
        self.providers
            .iter()
            .filter_map(|(name, config)| {
                Some((name.clone(), config["apiKey"].as_str()?.to_owned()))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_expand_without_leaking_into_errors() {
        assert_eq!(expand("a$$b$!c$").unwrap(), "a$b!c$");
        let path = std::env::var("PATH").unwrap();
        assert_eq!(expand("sk-${PATH}").unwrap(), format!("sk-{path}"));
        let error = expand("sk-live$YP_NOT_SET_SECRETPART").unwrap_err();
        assert!(!error.contains("SECRETPART"), "{error}");
        assert!(expand("!security find-key").is_err());
    }

    #[test]
    fn model_names_resolve_as_the_command_line_of_the_javascript_core_does() {
        let models = vec![
            json!({ "provider": "fake", "id": "m1" }),
            json!({ "provider": "openrouter", "id": "qwen/q1" }),
            json!({ "provider": "gateway", "id": "fake/m2" }),
        ];
        let found = |provider, id| {
            matching(&models, provider, id)
                .first()
                .map(|model| format!("{}:{}", model["provider"], model["id"]))
        };
        let want = |text: &str| Some(text.to_owned());
        assert_eq!(found(Some("fake"), Some("m1")), want("\"fake\":\"m1\""));
        assert_eq!(
            found(Some("fake"), Some("fake/m1")),
            want("\"fake\":\"m1\"")
        );
        assert_eq!(found(None, Some("fake/m1")), want("\"fake\":\"m1\""));
        assert_eq!(
            found(Some("OpenRouter"), Some("qwen/q1")),
            want("\"openrouter\":\"qwen/q1\"")
        );
        assert_eq!(
            found(None, Some("openrouter/qwen/q1")),
            want("\"openrouter\":\"qwen/q1\"")
        );
        assert_eq!(
            found(None, Some("qwen/q1")),
            want("\"openrouter\":\"qwen/q1\"")
        );
        // A first segment that is a provider wins; the whole text as an id is the second choice.
        assert_eq!(
            found(None, Some("fake/m2")),
            want("\"gateway\":\"fake/m2\"")
        );
        assert_eq!(found(Some("fake"), None), want("\"fake\":\"m1\""));
        assert_eq!(found(Some("nobody"), Some("m1")), None);
        assert_eq!(found(None, Some("nope")), None);
    }

    /// Subagents launch as `--provider <p> --model <p>/<id>:<level>`; before 0.69.1 that failed with
    /// "Model not found: openai-codex/openai-codex/gpt-6-astra:high".
    #[test]
    fn a_child_launch_names_its_model_with_provider_prefix_and_level() {
        let models = vec![json!({ "provider": "deepseek", "id": "deepseek-flash" })];
        let id = |provider, id| {
            matching(&models, provider, id)
                .first()
                .map(|model| model["id"].as_str().unwrap_or_default().to_owned())
        };
        assert_eq!(
            id(Some("deepseek"), Some("deepseek/deepseek-flash:high")),
            Some("deepseek-flash".to_owned())
        );
        assert_eq!(id(Some("deepseek"), Some("deepseek/gone:high")), None);
        assert_eq!(
            not_found(Some("deepseek"), Some("deepseek/gone:high")),
            "Model not found: deepseek/gone:high"
        );
    }

    #[test]
    fn unsupported_apis_are_named() {
        let providers = json!({ "p": { "api": "anthropic-messages", "models": [{ "id": "m" }] } });
        let config = Config {
            agent_dir: PathBuf::new(),
            settings: json!({}),
            providers: providers.as_object().cloned().unwrap_or_default(),
        };
        let error = config.model(Some("p"), None).unwrap_err();
        assert!(error.contains("anthropic-messages"), "{error}");
    }
}
