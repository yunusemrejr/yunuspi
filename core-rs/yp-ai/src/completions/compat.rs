//! Per-provider differences: detected from the provider and host, overridden by `compat`.

use serde_json::Value;

use crate::request::Model;

pub(crate) struct Compat {
    pub supports_store: bool,
    pub supports_developer_role: bool,
    pub supports_reasoning_effort: bool,
    pub supports_usage_in_streaming: bool,
    pub supports_finish_reason: bool,
    pub max_tokens_field: String,
    pub requires_tool_result_name: bool,
    pub requires_assistant_after_tool_result: bool,
    pub requires_thinking_as_text: bool,
    pub requires_reasoning_content: bool,
    pub thinking_format: String,
    pub zai_tool_stream: bool,
    pub supports_strict_mode: bool,
    pub cache_control_format: Option<String>,
    pub send_session_affinity_headers: bool,
    pub session_affinity_format: String,
    pub supports_long_cache_retention: bool,
    pub kimi_deferred_tools: bool,
}

pub(crate) fn is_openai_endpoint(model: &Model) -> bool {
    model.url().is_some_and(|url| url.scheme() == "https")
        && matches!(
            model.host().as_str(),
            "api.openai.com" | "us.api.openai.com" | "eu.api.openai.com"
        )
}

impl Compat {
    pub fn of(model: &Model) -> Self {
        let (provider, host, id) = (model.provider(), model.host(), model.id());
        let host = host.as_str();
        let is = |providers: &[&str], hosts: &[&str]| {
            providers.contains(&provider) || hosts.contains(&host)
        };
        let zai = is(&["zai", "zai-coding-cn"], &["api.z.ai", "open.bigmodel.cn"]);
        let together = is(&["together"], &["api.together.ai", "api.together.xyz"]);
        let moonshot = is(
            &["moonshotai", "moonshotai-cn"],
            &["api.moonshot.ai", "api.moonshot.cn"],
        );
        let openrouter = is(&["openrouter"], &["openrouter.ai"]);
        let workers_ai = is(&["cloudflare-workers-ai"], &["api.cloudflare.com"]);
        let ai_gateway = is(&["cloudflare-ai-gateway"], &["gateway.ai.cloudflare.com"]);
        let nvidia = is(&["nvidia"], &["integrate.api.nvidia.com"]);
        let ant_ling = is(&["ant-ling"], &["api.ant-ling.com"]);
        let deepseek = is(&["deepseek"], &["api.deepseek.com"]);
        let grok = is(&["xai"], &["api.x.ai"]);
        let chutes = host == "chutes.ai" || host.ends_with(".chutes.ai");
        let non_standard = nvidia
            || is(&["cerebras"], &["api.cerebras.ai"])
            || grok
            || together
            || chutes
            || deepseek
            || zai
            || moonshot
            || is(&["opencode"], &["opencode.ai"])
            || workers_ai
            || ai_gateway
            || ant_ling;
        let max_tokens =
            chutes || deepseek || moonshot || ai_gateway || together || nvidia || ant_ling || zai;
        let developer_via_openrouter =
            openrouter && (id.starts_with("anthropic/") || id.starts_with("openai/"));
        let thinking = match () {
            () if deepseek => "deepseek",
            () if zai => "zai",
            () if together => "together",
            () if ant_ling => "ant-ling",
            () if openrouter => "openrouter",
            () => "openai",
        };
        let anthropic_cache =
            provider == "openrouter" && (id.starts_with("anthropic/") || id.starts_with("google/"));
        let word = |key: &str, otherwise: &str| {
            model
                .compat(key)
                .and_then(Value::as_str)
                .unwrap_or(otherwise)
                .to_owned()
        };
        let flag = |key: &str, otherwise: bool| model.flag(key, otherwise);
        Self {
            supports_store: flag("supportsStore", !non_standard),
            supports_developer_role: flag(
                "supportsDeveloperRole",
                developer_via_openrouter || (!non_standard && !openrouter),
            ),
            supports_reasoning_effort: flag(
                "supportsReasoningEffort",
                !grok && !zai && !moonshot && !together && !ai_gateway && !nvidia && !ant_ling,
            ),
            supports_usage_in_streaming: flag("supportsUsageInStreaming", true),
            supports_finish_reason: flag("supportsFinishReason", true),
            max_tokens_field: word(
                "maxTokensField",
                if max_tokens {
                    "max_tokens"
                } else {
                    "max_completion_tokens"
                },
            ),
            requires_tool_result_name: flag("requiresToolResultName", false),
            requires_assistant_after_tool_result: flag("requiresAssistantAfterToolResult", false),
            requires_thinking_as_text: flag("requiresThinkingAsText", false),
            requires_reasoning_content: flag(
                "requiresReasoningContentOnAssistantMessages",
                deepseek,
            ),
            thinking_format: word("thinkingFormat", thinking),
            zai_tool_stream: flag("zaiToolStream", false),
            supports_strict_mode: flag(
                "supportsStrictMode",
                !moonshot && !together && !ai_gateway && !nvidia,
            ),
            cache_control_format: model
                .compat("cacheControlFormat")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| anthropic_cache.then(|| "anthropic".to_owned())),
            send_session_affinity_headers: flag(
                "sendSessionAffinityHeaders",
                model.origin() == "https://openrouter.ai",
            ),
            session_affinity_format: word(
                "sessionAffinityFormat",
                if openrouter { "openrouter" } else { "openai" },
            ),
            supports_long_cache_retention: flag(
                "supportsLongCacheRetention",
                is_openai_endpoint(model),
            ),
            kimi_deferred_tools: model
                .compat("deferredToolsMode")
                .is_some_and(|m| m == "kimi"),
        }
    }
}
