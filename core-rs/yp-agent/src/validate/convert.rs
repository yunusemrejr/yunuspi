//! TypeBox's `Value.Convert`, which applies to schemas built with TypeBox. The kind is
//! read from the JSON Schema keywords.

use serde_json::Value;

use super::{js, schema};

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(flag) => Some(f64::from(u8::from(*flag))),
        Value::Number(n) => n.as_f64(),
        Value::String(text) => {
            js::parse_number(text).or_else(|| match text.to_lowercase().as_str() {
                "false" => Some(0.0),
                "true" => Some(1.0),
                _ => None,
            })
        }
        _ => None,
    }
}

fn boolean(value: &Value) -> Option<bool> {
    match value {
        Value::Null => Some(false),
        Value::Bool(flag) => Some(*flag),
        Value::Number(n) => match n.as_f64() {
            Some(0.0) => Some(false),
            Some(1.0) => Some(true),
            _ => None,
        },
        Value::String(text) => match text.to_lowercase().as_str() {
            "false" | "0" => Some(false),
            "true" | "1" => Some(true),
            _ => None,
        },
        _ => None,
    }
}

fn string(value: &Value) -> Option<String> {
    match value {
        Value::Array(_) | Value::Object(_) => None,
        scalar => Some(js::string(scalar)),
    }
}

fn null(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => true,
        Value::Number(n) => n.as_f64() == Some(0.0),
        Value::String(text) => matches!(
            text.to_lowercase().as_str(),
            "undefined" | "null" | "" | "0"
        ),
        _ => false,
    }
}

/// `value` as the literal `wanted`, if it converts to exactly that.
fn literal(value: Value, wanted: &Value) -> Value {
    let converted = match wanted {
        Value::Bool(_) => boolean(&value).map(Value::Bool),
        Value::Number(_) => number(&value).map(js::number),
        Value::String(_) => string(&value).map(Value::String),
        _ => None,
    };
    match converted {
        Some(converted) if converted == *wanted => converted,
        _ => value,
    }
}

fn union(value: Value, options: &[Value]) -> Value {
    if options.iter().any(|option| schema::check(option, &value)) {
        return value;
    }
    options
        .iter()
        .map(|option| convert(value.clone(), option))
        .find(|candidate| {
            options
                .iter()
                .any(|option| schema::check(option, candidate))
        })
        .unwrap_or(value)
}

pub(super) fn convert(value: Value, schema: &Value) -> Value {
    if let Some(options) = schema["anyOf"].as_array() {
        return union(value, options);
    }
    if let Some(wanted) = schema.get("const") {
        return literal(value, wanted);
    }
    if let Some(options) = schema["enum"].as_array() {
        let literals: Vec<Value> = options
            .iter()
            .map(|option| serde_json::json!({ "const": option }))
            .collect();
        return union(value, &literals);
    }
    match schema["type"].as_str() {
        Some("array") => {
            let items = match value {
                Value::Array(items) => items,
                single => vec![single],
            };
            items
                .into_iter()
                .map(|item| convert(item, &schema["items"]))
                .collect()
        }
        Some("object") => object(value, schema),
        Some("boolean") => boolean(&value).map_or(value, Value::Bool),
        Some("number") => number(&value).map_or(value, js::number),
        Some("integer") => number(&value).map_or(value, |n| js::number(n.trunc())),
        Some("string") => string(&value).map_or(value, Value::String),
        Some("null") if null(&value) => Value::Null,
        _ => value,
    }
}

fn object(mut value: Value, schema: &Value) -> Value {
    if let Value::Object(fields) = &mut value {
        let properties = schema["properties"].as_object();
        let extra = Some(&schema["additionalProperties"]).filter(|extra| extra.is_object());
        for (key, item) in fields.iter_mut() {
            if let Some(sub) = properties.and_then(|known| known.get(key)).or(extra) {
                *item = convert(item.take(), sub);
            }
        }
    }
    value
}
