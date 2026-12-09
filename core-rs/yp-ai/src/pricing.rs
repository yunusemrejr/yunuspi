//! USD cost of one response, priced when it arrives (`models.js` `calculateCost`,
//! `utils/deepseek-pricing.js`, `api/openrouter-usage.js`). Rates are per million tokens.

use serde_json::{Map, Value, json};

use crate::js::{self, num};
use crate::request::Model;

const BUCKETS: [&str; 4] = ["input", "output", "cacheRead", "cacheWrite"];

fn amount(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
}

/// Replaces `usage.cost` with the catalog estimate.
pub(crate) fn calculate_cost(model: &Model, usage: &mut Value, request_at: Option<f64>) {
    let request_at = request_at.unwrap_or_else(js::now_ms);
    let empty = json!({});
    let catalog = model
        .0
        .get("cost")
        .filter(|c| c.is_object())
        .unwrap_or(&empty);
    let expired = catalog
        .get("validUntil")
        .is_some_and(|until| amount(Some(until)).is_none_or(|until| request_at >= until));
    let base = if expired {
        catalog.get("afterExpiry").unwrap_or(&empty)
    } else {
        catalog
    };
    let tokens = |key: &str| amount(usage.get(key));
    let mut complete = BUCKETS.iter().all(|key| tokens(key).is_some());
    let input_tokens: f64 = BUCKETS
        .iter()
        .filter(|key| **key != "output")
        .filter_map(|key| tokens(key))
        .sum();
    let mut rates = base.clone();
    let mut threshold = -1.0;
    for tier in base["tiers"].as_array().into_iter().flatten() {
        let Some(above) = amount(tier.get("inputTokensAbove")) else {
            complete = false;
            continue;
        };
        if input_tokens > above && above > threshold {
            rates = base.clone();
            for (key, value) in tier.as_object().into_iter().flatten() {
                js::set(&mut rates, key, value.clone());
            }
            threshold = above;
        }
    }
    let writes = tokens("cacheWrite").unwrap_or(0.0);
    let long_tokens = tokens("cacheWrite1h");
    let long_write = long_tokens.map_or(0.0, |n| n.min(writes));
    if usage.get("cacheWrite1h").is_some() && long_tokens.is_none_or(|n| n > writes) {
        complete = false;
    }
    let mut cost = [0.0_f64; 4];
    for (index, key) in BUCKETS.iter().enumerate() {
        let count = if *key == "cacheWrite" {
            writes - long_write
        } else {
            tokens(key).unwrap_or(0.0)
        };
        let missing = base["missing"].as_array();
        if count > 0.0 && missing.is_some_and(|m| m.iter().any(|name| name == key)) {
            complete = false;
        }
        match amount(rates.get(*key)) {
            Some(rate) => cost[index] = count * rate / 1e6,
            None if count > 0.0 => complete = false,
            None => {}
        }
    }
    let mut long_rate = None;
    if long_write > 0.0 {
        long_rate = rates
            .get("cacheWrite1h")
            .filter(|v| !v.is_null())
            .map_or_else(
                || amount(rates.get("input")).map(|input| input * 2.0),
                |v| amount(Some(v)),
            );
        match long_rate {
            Some(rate) => cost[3] += long_write * rate / 1e6,
            None => complete = false,
        }
        let derived = rates.get("cacheWrite1h").is_none_or(Value::is_null);
        let input_missing = base["missing"]
            .as_array()
            .is_some_and(|m| m.iter().any(|name| name == "input"));
        if derived && input_missing {
            complete = false;
        }
    }
    let mut total: f64 = cost.iter().sum();
    let priced = BUCKETS
        .iter()
        .any(|key| amount(rates.get(*key)).is_some_and(|rate| rate != 0.0));
    if !priced && long_rate.is_none_or(|rate| rate == 0.0) && base["knownFree"] != true {
        complete = false;
    }
    if !total.is_finite() {
        total = 0.0;
        complete = false;
    }
    let mut published: Map<String, Value> = BUCKETS
        .iter()
        .filter_map(|key| amount(rates.get(*key)).map(|rate| ((*key).to_owned(), num(rate))))
        .collect();
    if let Some(rate) = long_rate {
        published.insert("cacheWrite1h".to_owned(), num(rate));
    }
    let mut result = json!({
        "input": num(cost[0]), "output": num(cost[1]), "cacheRead": num(cost[2]),
        "cacheWrite": num(cost[3]), "total": num(total), "source": "estimate", "complete": complete,
        "provider": model.provider(), "model": model.id(), "rates": published,
    });
    if expired {
        js::set(&mut result, "priceBasis", "catalog-price-expired");
    }
    if threshold >= 0.0 {
        js::set(&mut result, "inputTokensAbove", num(threshold));
    }
    js::set(usage, "cost", result);
}

pub(crate) fn is_direct_deepseek(model: &Model) -> bool {
    model.provider() == "deepseek" && model.origin() == "https://api.deepseek.com"
}

/// Whether a request time must be recorded because the price depends on it.
pub(crate) fn tracks_price_time(model: &Model) -> bool {
    is_direct_deepseek(model) || model.0["cost"].get("validUntil").is_some()
}

/// A provider's `created` field, in seconds, as milliseconds.
pub(crate) fn created_ms(value: &Value) -> Option<f64> {
    js::count(Some(value))
        .filter(|n| *n > 0.0 && *n < 8_640_000_000_000.0)
        .map(|n| n * 1000.0)
}

fn deepseek_rate(id: &str, at: f64) -> Option<[f64; 4]> {
    const FLASH: [f64; 4] = [0.3, 1.2, 0.006, 0.0];
    const PRO: [f64; 4] = [1.32, 3.96, 0.044, 0.0];
    const PRO_AT_FLASH_FROM: f64 = 1_789_358_400_000.0; // 2026-09-14T04:00:00Z
    const PRO_RESTORED: f64 = 1_794_268_800_000.0; // 2026-11-10T00:00:00Z
    match id {
        "deepseek-v4-pro" => Some(if (PRO_AT_FLASH_FROM..PRO_RESTORED).contains(&at) {
            FLASH
        } else {
            PRO
        }),
        "deepseek-flash" | "deepseek-v4-flash" | "deepseek-v4-flash-vision-exp" => Some(FLASH),
        _ => None,
    }
}

/// Year and `month * 100 + day` of a day counted from 1970-01-01.
fn civil(days: i64) -> (i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month * 100 + day)
}

fn pricing_period(at: f64) -> &'static str {
    let seconds = (at / 1000.0).floor() as i64;
    let weekday = (seconds.div_euclid(86_400) + 4).rem_euclid(7);
    let hour = seconds.rem_euclid(86_400) / 3600;
    if weekday == 0 || weekday == 6 || hour < 1 || (4..6).contains(&hour) || hour >= 10 {
        return "off-peak";
    }
    let (year, day) = civil((seconds + 8 * 3600).div_euclid(86_400));
    let holidays: &[(i64, i64)] = match year {
        2026 => &[
            (101, 103),
            (215, 223),
            (404, 406),
            (501, 505),
            (619, 621),
            (925, 927),
            (1001, 1007),
        ],
        2027 => &[
            (101, 103),
            (205, 213),
            (403, 405),
            (501, 505),
            (609, 609),
            (915, 915),
            (1001, 1007),
        ],
        _ => return "unknown",
    };
    if holidays
        .iter()
        .any(|&(first, last)| (first..=last).contains(&day))
    {
        "off-peak"
    } else {
        "peak"
    }
}

/// Time-of-day rates and billed web calls of the direct DeepSeek API.
pub(crate) fn apply_deepseek(
    model: &Model,
    usage: &mut Value,
    reported: &Value,
    at: Option<f64>,
    partial: bool,
) {
    if !is_direct_deepseek(model) {
        return;
    }
    let at = at.unwrap_or_else(js::now_ms);
    let cost = &mut usage["cost"];
    let published = deepseek_rate(model.id(), at).is_some_and(|rate| {
        BUCKETS
            .iter()
            .zip(rate)
            .all(|(key, rate)| js::number(&cost["rates"], key) == Some(rate))
    });
    let tiered = model.0["cost"]["tiers"]
        .as_array()
        .is_some_and(|t| !t.is_empty());
    if published && cost["priceBasis"] != "catalog-price-expired" && !tiered {
        let period = pricing_period(at);
        let factor = if period == "peak" { 1.0 } else { 0.5 };
        for key in BUCKETS {
            cost[key] = num(js::number(cost, key).unwrap_or(0.0) * factor);
            cost["rates"][key] = num(js::number(&cost["rates"], key).unwrap_or(0.0) * factor);
        }
        cost["total"] = num(js::number(cost, "total").unwrap_or(0.0) * factor);
        cost["priceBasis"] = format!("deepseek-{period}-2026-11-16").into();
        if period == "unknown" {
            cost["complete"] = false.into();
        }
    }
    if let Some(meters) = reported.get("server_tool_use") {
        if let Some(meters) = meters.as_object() {
            let mut web = Map::new();
            let mut calls = 0.0;
            for (key, value) in meters.iter().filter(|(key, _)| key.starts_with("tool_")) {
                let billed = matches!(
                    key.as_str(),
                    "tool_search" | "tool_fetch" | "tool_image_search"
                );
                match js::count(Some(value)).filter(|_| billed) {
                    Some(count) => {
                        web.insert(key.clone(), value.clone());
                        calls += count;
                    }
                    None if value.as_f64() != Some(0.0) => cost["complete"] = false.into(),
                    None => {}
                }
            }
            let fee = calls * (0.75 / 1000.0);
            cost["serverToolUse"] = web.into();
            cost["serverToolCost"] = num(fee);
            cost["total"] = num(js::number(cost, "total").unwrap_or(0.0) + fee);
        } else {
            cost["complete"] = false.into();
        }
    }
    if partial {
        cost["complete"] = false.into();
    }
}

/// What OpenRouter has reported so far for one response.
#[derive(Default)]
pub(crate) struct Receipt {
    router: Option<f64>,
    byok: Option<bool>,
    upstream: Option<f64>,
}

pub(crate) fn is_openrouter_billing(model: &Model) -> bool {
    model.provider() == "openrouter"
        && [
            "https://openrouter.ai",
            "https://us.openrouter.ai",
            "https://eu.openrouter.ai",
        ]
        .iter()
        .any(|origin| model.base_url().trim_end_matches('/') == format!("{origin}/api/v1"))
}

pub(crate) fn apply_openrouter(usage: &mut Value, raw: &Value, receipt: &mut Receipt) {
    receipt.router = amount(raw.get("cost")).or(receipt.router);
    receipt.byok = raw["is_byok"].as_bool().or(receipt.byok);
    receipt.upstream = if receipt.byok == Some(false) {
        None
    } else {
        amount(raw["cost_details"].get("upstream_inference_cost")).or(receipt.upstream)
    };
    let byok = receipt.byok == Some(true);
    if receipt.router.is_none() && !byok {
        return;
    }
    let cost = &mut usage["cost"];
    cost["estimatedTotal"] = cost["total"].clone();
    cost["total"] = num(receipt.router.unwrap_or(0.0));
    cost["source"] = "provider-reported".into();
    cost["complete"] = (receipt.router.is_some() && (!byok || receipt.upstream.is_some())).into();
    if byok {
        cost["byok"] = true.into();
        if let Some(upstream) = receipt.upstream {
            cost["upstreamInferenceCost"] = num(upstream);
        }
    }
    if receipt.router.is_none() {
        usage["costDetails"] = json!({
            "reported": num(receipt.upstream.unwrap_or(0.0)), "estimated": 0, "unknown": true,
            "subscription": false, "seen": receipt.upstream.is_some(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_hourly_write_priced_from_a_missing_input_rate_is_partial() {
        // A catalog writes 0 for a price it does not know and lists the bucket in `missing`.
        let cost = json!({"input": 0, "output": 6, "cacheRead": 0.2, "cacheWrite": 2.5, "missing": ["input"]});
        let usage = || json!({"input": 0, "output": 10, "cacheRead": 0, "cacheWrite": 100, "cacheWrite1h": 50});
        let derived = Model(json!({"provider": "p", "id": "m", "cost": cost}));
        let mut priced = usage();
        calculate_cost(&derived, &mut priced, Some(0.0));
        assert_eq!(priced["cost"]["complete"], false);

        let mut published = derived.0.clone();
        published["cost"]["cacheWrite1h"] = json!(4);
        let mut priced = usage();
        calculate_cost(&Model(published), &mut priced, Some(0.0));
        assert_eq!(priced["cost"]["complete"], true);
    }

    #[test]
    fn deepseek_periods_follow_the_china_calendar() {
        // Monday 2026-12-07 02:00 and 05:00 UTC; Saturday; National Day; a year without a table.
        assert_eq!(pricing_period(1_796_608_800_000.0), "peak");
        assert_eq!(pricing_period(1_796_619_600_000.0), "off-peak");
        assert_eq!(pricing_period(1_796_436_000_000.0), "off-peak");
        assert_eq!(pricing_period(1_790_820_000_000.0), "off-peak");
        assert_eq!(pricing_period(1_859_508_000_000.0), "unknown");
        assert_eq!(civil(0), (1970, 101));
    }
}
