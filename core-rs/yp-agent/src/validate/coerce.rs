//! Coercion by plain JSON Schema.

use serde_json::{Map, Value};

use super::{js, schema};

fn primitive(value: &Value, name: &str) -> Option<Value> {
    let number = |n: f64| Some(js::number(n));
    match (name, value) {
        ("number" | "integer", Value::Null) => number(0.0),
        ("number" | "integer", Value::Bool(flag)) => number(f64::from(u8::from(*flag))),
        ("number" | "integer", Value::String(text)) if !text.trim().is_empty() => {
            js::parse_number(text)
                .filter(|n| name == "number" || n.fract() == 0.0)
                .and_then(number)
        }
        ("boolean", Value::Null) => Some(false.into()),
        ("boolean", Value::String(text)) => text.parse::<bool>().ok().map(Value::Bool),
        ("boolean", Value::Number(n)) => match n.as_f64() {
            Some(1.0) => Some(true.into()),
            Some(0.0) => Some(false.into()),
            _ => None,
        },
        ("string", Value::Null) => Some("".into()),
        ("string", Value::Number(_) | Value::Bool(_)) => Some(js::string(value).into()),
        ("null", Value::String(text)) if text.is_empty() => Some(Value::Null),
        ("null", Value::Number(n)) if n.as_f64() == Some(0.0) => Some(Value::Null),
        ("null", Value::Bool(false)) => Some(Value::Null),
        _ => None,
    }
}

fn union(value: Value, options: &[Value]) -> Value {
    if options.iter().any(|option| schema::check(option, &value)) {
        return value;
    }
    for option in options {
        let coerced = coerce(value.clone(), option);
        if schema::check(option, &coerced) {
            return coerced;
        }
    }
    value
}

fn object(fields: &mut Map<String, Value>, schema: &Value) {
    let properties = schema["properties"].as_object();
    let extra = Some(&schema["additionalProperties"]).filter(|extra| extra.is_object());
    for (key, item) in fields.iter_mut() {
        if let Some(sub) = properties.and_then(|known| known.get(key)).or(extra) {
            *item = coerce(item.take(), sub);
        }
    }
}

fn array(items: &mut [Value], schema: &Value) {
    for (index, item) in items.iter_mut().enumerate() {
        let sub = match &schema["items"] {
            Value::Array(tuple) => tuple.get(index),
            every => Some(every).filter(|every| every.is_object()),
        };
        if let Some(sub) = sub {
            *item = coerce(item.take(), sub);
        }
    }
}

pub(super) fn coerce(mut value: Value, schema: &Value) -> Value {
    for nested in schema["allOf"].as_array().into_iter().flatten() {
        value = coerce(value, nested);
    }
    for keyword in ["anyOf", "oneOf"] {
        if let Some(options) = schema[keyword].as_array() {
            value = union(value, options);
        }
    }
    let names = schema::types(schema);
    let matches_member = names.len() > 1 && names.iter().any(|name| schema::is_type(&value, name));
    if !matches_member && let Some(coerced) = names.iter().find_map(|name| primitive(&value, name))
    {
        value = coerced;
    }
    match &mut value {
        Value::Object(fields) if names.contains(&"object") => object(fields, schema),
        Value::Array(items) if names.contains(&"array") => array(items, schema),
        _ => {}
    }
    value
}
