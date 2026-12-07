//! Adding the usage of two summary calls, with the cost evidence of `session-accounting.js`.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::SummaryModel;
use crate::js::num;

/// `core/ai/src/utils/flat-plan.js`.
static FLAT_PLAN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|-)(?:token-plan|step-plan|coding-plan)(?:-|$)|^kimi-coding$|^streamlake-kat-coding(?:-|$)")
        .expect("the built-in pattern compiles")
});

/// Whether a provider is paid by a flat plan, whatever a request would cost.
pub fn is_flat_plan(provider: &str) -> bool {
    FLAT_PLAN.is_match(provider)
}

struct Evidence {
    reported: f64,
    estimated: f64,
    unknown: bool,
    subscription: bool,
    seen: bool,
    estimated_usage: bool,
}

fn amount(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|n| *n >= 0.0)
}

fn evidence(usage: &Map<String, Value>, provider: &str) -> Evidence {
    let nothing = Evidence {
        reported: 0.0,
        estimated: 0.0,
        unknown: false,
        subscription: false,
        seen: false,
        estimated_usage: false,
    };
    let details = usage.get("costDetails").filter(|d| !d.is_null());
    if let Some(details) = details {
        let flag = |key: &str| details.get(key).and_then(Value::as_bool);
        if let (Some(reported), Some(estimated), Some(unknown), Some(subscription), Some(seen)) = (
            amount(details.get("reported")),
            amount(details.get("estimated")),
            flag("unknown"),
            flag("subscription"),
            flag("seen"),
        ) {
            return Evidence {
                reported,
                estimated,
                unknown,
                subscription,
                seen,
                estimated_usage: flag("estimatedUsage") == Some(true) || estimated > 0.0,
            };
        }
    }
    if usage.get("dispatchOutcome").and_then(Value::as_str) == Some("not-dispatched") {
        return Evidence {
            seen: true,
            ..nothing
        };
    }
    let cost = usage.get("cost");
    let field = |key: &str| cost.and_then(|cost| cost.get(key));
    if provider == "openai-codex"
        || FLAT_PLAN.is_match(provider)
        || field("billing").and_then(Value::as_str) == Some("subscription")
    {
        return Evidence {
            subscription: true,
            ..nothing
        };
    }
    let total = match cost {
        Some(Value::Number(_)) => amount(cost),
        _ => amount(field("total")),
    };
    let source = field("source").and_then(Value::as_str);
    let reported = source == Some("provider-reported");
    let provided = reported || source == Some("provider-estimate");
    // BYOK bills the upstream provider on top of the routed total.
    let byok = reported && field("byok") == Some(&Value::Bool(true)) && provider == "openrouter";
    let upstream = amount(field("upstreamInferenceCost")).filter(|_| byok);
    let complete = field("complete").and_then(Value::as_bool);
    let seen = total.filter(|n| *n > 0.0 || provided || complete == Some(true));
    let counted = seen.unwrap_or(0.0);
    Evidence {
        reported: if reported { counted } else { 0.0 } + upstream.unwrap_or(0.0),
        estimated: if reported { 0.0 } else { counted },
        unknown: seen.is_none()
            || (!reported && complete == Some(false))
            || details.is_some()
            || (byok && upstream.is_none()),
        subscription: false,
        seen: seen.is_some() || upstream.is_some(),
        estimated_usage: seen.is_some() && !reported,
    }
}

fn merged(left: &Evidence, right: &Evidence) -> Value {
    json!({
        "reported": num(left.reported + right.reported),
        "estimated": num(left.estimated + right.estimated),
        "unknown": left.unknown || right.unknown,
        "subscription": left.subscription || right.subscription,
        "seen": left.seen || right.seen,
        "estimatedUsage": left.estimated_usage
            || right.estimated_usage
            || left.estimated > 0.0
            || right.estimated > 0.0,
    })
}

pub(super) fn combine(
    first: &Map<String, Value>,
    second: &Map<String, Value>,
    model: &SummaryModel,
) -> Map<String, Value> {
    let number = |value: Option<&Value>| value.and_then(Value::as_f64).unwrap_or(f64::NAN);
    let sum = |key: &str| num(number(first.get(key)) + number(second.get(key)));
    let cost = |key: &str| {
        let of = |usage: &Map<String, Value>| number(usage.get("cost").and_then(|c| c.get(key)));
        num(of(first) + of(second))
    };
    let mut out = Map::new();
    let receipts = |usage: &Map<String, Value>| usage.get("summaryReceiptIds")?.as_array().cloned();
    if let (Some(mut ids), Some(more)) = (receipts(first), receipts(second)) {
        ids.extend(more);
        out.insert("summaryReceiptIds".into(), ids.into());
    }
    for key in ["input", "output", "cacheRead", "cacheWrite"] {
        out.insert(key.into(), sum(key));
    }
    for key in ["cacheWrite1h", "reasoning"] {
        if first.contains_key(key) || second.contains_key(key) {
            let or_zero =
                |usage: &Map<String, Value>| usage.get(key).and_then(Value::as_f64).unwrap_or(0.0);
            out.insert(key.into(), num(or_zero(first) + or_zero(second)));
        }
    }
    out.insert("totalTokens".into(), sum("totalTokens"));
    let evidence = |usage| evidence(usage, &model.provider);
    out.insert(
        "costDetails".into(),
        merged(&evidence(first), &evidence(second)),
    );
    out.insert(
        "cost".into(),
        json!({
            "provider": model.provider,
            "model": model.id,
            "input": cost("input"),
            "output": cost("output"),
            "cacheRead": cost("cacheRead"),
            "cacheWrite": cost("cacheWrite"),
            "total": cost("total"),
        }),
    );
    out
}
