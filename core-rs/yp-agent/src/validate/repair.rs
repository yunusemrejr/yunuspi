//! Repairs that save a model turn, and the text of a rejection.

use serde_json::Value;

use super::js;
use super::schema::{self, SchemaError};

/// A `null` for an optional field that does not take one means "not given".
pub(super) fn drop_optional_nulls(value: &mut Value, schema: &Value) {
    match value {
        Value::Array(items) => {
            for (index, item) in items.iter_mut().enumerate() {
                match &schema["items"] {
                    Value::Array(tuple) => {
                        if let Some(sub) = tuple.get(index) {
                            drop_optional_nulls(item, sub);
                        }
                    }
                    every => drop_optional_nulls(item, every),
                }
            }
        }
        Value::Object(fields) => {
            let required = schema["required"].as_array();
            let needed = |key: &str| required.is_some_and(|keys| keys.iter().any(|k| k == key));
            for (key, sub) in schema["properties"].as_object().into_iter().flatten() {
                let unwanted = fields.get(key) == Some(&Value::Null)
                    && !needed(key)
                    && !sub["$ref"].is_string()
                    && !schema::check(sub, &Value::Null);
                if unwanted {
                    fields.shift_remove(key);
                } else if let Some(item) = fields.get_mut(key) {
                    drop_optional_nulls(item, sub);
                }
            }
        }
        _ => {}
    }
}

/// Models often send an array or object as its JSON text; decode it before validating.
pub(super) fn parse_json_containers(args: &mut Value, schema: &Value, failures: &mut Vec<String>) {
    let (Value::Object(fields), Some(properties)) = (args, schema["properties"].as_object()) else {
        return;
    };
    for (key, sub) in properties {
        let kind = sub["type"].as_str().unwrap_or_default();
        let Some(item) = fields.get_mut(key) else {
            continue;
        };
        if matches!(kind, "array" | "object")
            && let Some(text) = item.as_str()
            && text.trim_start().starts_with(['[', '{'])
        {
            match serde_json::from_str::<Value>(text) {
                Ok(parsed) if schema::is_type(&parsed, kind) => *item = parsed,
                Ok(_) => {}
                Err(error) => {
                    let reason = error.to_string();
                    failures.push(format!(
                        "Argument \"{key}\" was sent as a string that is not valid JSON ({}). Send it as a real {kind} value, not a JSON-encoded string, and escape quotes or newlines inside text fields.",
                        js::head(&reason, 80)
                    ));
                }
            }
        }
        if kind == "object" {
            parse_json_containers(item, sub, failures);
        }
    }
}

/// Free-text fields whose length limit is a courtesy.
fn prose(key: &str) -> bool {
    const FIELDS: [&str; 15] = [
        "reason",
        "retryreason",
        "description",
        "summary",
        "detail",
        "note",
        "notes",
        "explanation",
        "rationale",
        "message",
        "why",
        "justification",
        "context",
        "comment",
        "evidence",
    ];
    FIELDS.contains(&key.to_ascii_lowercase().as_str())
}

/// Result-size and wait knobs, served at the nearest allowed value.
fn knob(key: &str) -> bool {
    let named = |prefix: &str| {
        key.strip_prefix(prefix).is_some_and(|rest| {
            rest.starts_with(|c: char| c.is_ascii_uppercase())
                && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
    };
    matches!(
        key,
        "limit" | "topK" | "count" | "timeoutMs" | "waitMs" | "lines" | "depth"
    ) || named("max")
        || named("min")
}

fn repair_one(copy: &mut Value, error: &SchemaError) -> Option<()> {
    let pointer = &error.path;
    let key = pointer.rsplit('/').next().filter(|key| !key.is_empty())?;
    let key = key.replace("~1", "/").replace("~0", "~");
    let value = copy.pointer_mut(pointer)?;
    let limit = error.limit?;
    match error.keyword {
        "maximum" | "minimum" if value.is_number() && knob(&key) => {
            let n = value.as_f64()?;
            let clamped = if error.keyword == "maximum" {
                n.min(limit)
            } else {
                n.max(limit)
            };
            *value = js::number(clamped);
        }
        "maxLength" if limit >= 40.0 && limit.fract() == 0.0 && prose(&key) => {
            let limit = limit as usize;
            if let Some(text) = value.as_str()
                && js::length(text) > limit
            {
                let marker = format!(" … [shortened from {} characters]", js::length(text));
                let kept = js::head(text, limit.saturating_sub(js::length(&marker)));
                *value = format!("{}{marker}", kept.trim_end()).into();
            }
        }
        _ => return None,
    }
    Some(())
}

/// A repaired copy when every failure is mechanical; identifiers and content are untouched.
pub(super) fn trim_overlong(args: &Value, errors: &[SchemaError]) -> Option<Value> {
    let mut copy = args.clone();
    for error in errors {
        repair_one(&mut copy, error)?;
    }
    Some(copy)
}

fn short(text: &str, units: usize) -> String {
    let clean: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    js::head(&clean, units).to_owned()
}

fn dotted(error: &SchemaError) -> String {
    let base = error
        .path
        .strip_prefix('/')
        .unwrap_or(&error.path)
        .replace('/', ".");
    match &error.missing {
        Some(missing) if base.is_empty() => missing.clone(),
        Some(missing) => format!("{base}.{missing}"),
        None if base.is_empty() => "root".to_owned(),
        None => base,
    }
}

pub(super) fn details(errors: &[SchemaError], schema: &Value) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut omitted = false;
    for error in errors {
        if lines.len() >= 6 {
            omitted = true;
            break;
        }
        let line = format!(
            "  - {}: {}",
            short(&dotted(error), 100),
            short(&error.message, 160)
        );
        if !lines.contains(&line) {
            lines.push(line);
        }
    }
    if lines.is_empty() {
        lines.push("Unknown validation error".to_owned());
    }
    if omitted {
        lines.push(
            "  - Additional validation errors omitted; correct the shown fields first.".to_owned(),
        );
    }
    if let Some(properties) = schema["properties"].as_object()
        && !properties.is_empty()
    {
        let fields: Vec<String> = properties
            .keys()
            .take(16)
            .map(|key| Value::from(short(key, 40)).to_string())
            .collect();
        let more = if properties.len() > 16 {
            ", … (see tool schema)"
        } else {
            ""
        };
        lines.push(format!("Top-level fields: {}{more}", fields.join(", ")));
    }
    lines.push(
        "Use the declared tool schema to correct the arguments before retrying. No tool execution occurred."
            .to_owned(),
    );
    lines.join("\n")
}

/// The arguments as received, bounded.
pub(super) fn echo(value: &Value) -> String {
    const SUFFIX: &str = "… [argument echo truncated]";
    let Ok(text) = serde_json::to_string_pretty(&js::normalized(value)) else {
        return "[arguments could not be serialized]".to_owned();
    };
    if js::length(&text) <= 400 {
        return text;
    }
    format!("{}{SUFFIX}", js::head(&text, 400 - js::length(SUFFIX)))
}
