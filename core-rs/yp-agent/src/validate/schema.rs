//! The JSON Schema keywords tool schemas use, with TypeBox's error order and wording.
//! `format`, `$ref`, `if`, `contains`, `prefixItems`, `propertyNames`, dependencies and
//! `unevaluated*` are not enforced.

use regex::Regex;
use serde_json::{Map, Value};

use super::js;

/// TypeBox stops collecting here.
const MAX_ERRORS: usize = 8;

pub(super) struct SchemaError {
    pub keyword: &'static str,
    /// A JSON pointer into the arguments.
    pub path: String,
    pub message: String,
    pub limit: Option<f64>,
    /// The first missing property of a `required` error.
    pub missing: Option<String>,
}

fn error(keyword: &'static str, path: &str, message: impl Into<String>) -> SchemaError {
    SchemaError {
        keyword,
        path: path.to_owned(),
        message: message.into(),
        limit: None,
        missing: None,
    }
}

pub(super) fn errors(schema: &Value, value: &Value) -> Vec<SchemaError> {
    let mut found = Vec::new();
    walk(schema, value, "", &mut found);
    found.truncate(MAX_ERRORS);
    found
}

pub(super) fn check(schema: &Value, value: &Value) -> bool {
    errors(schema, value).is_empty()
}

pub(super) fn types(schema: &Value) -> Vec<&str> {
    match &schema["type"] {
        Value::String(name) => vec![name],
        Value::Array(names) => names.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

pub(super) fn is_type(value: &Value, name: &str) -> bool {
    match name {
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|n| n.fract() == 0.0),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "null" => value.is_null(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => false,
    }
}

fn same(left: &Value, right: &Value) -> bool {
    js::normalized(left) == js::normalized(right)
}

fn matches(pattern: &str, text: &str) -> bool {
    // A pattern this engine cannot read must not reject every call.
    Regex::new(pattern).map_or(true, |regex| regex.is_match(text))
}

fn limit(schema: &Value, keyword: &'static str) -> Option<f64> {
    schema.get(keyword).and_then(Value::as_f64)
}

fn bounded(keyword: &'static str, path: &str, bound: f64, message: String) -> SchemaError {
    SchemaError {
        limit: Some(bound),
        ..error(keyword, path, message)
    }
}

fn walk(schema: &Value, value: &Value, path: &str, found: &mut Vec<SchemaError>) {
    if schema == &Value::Bool(false) {
        found.push(error("boolean", path, "schema is false"));
        return;
    }
    let names = types(schema);
    if !names.is_empty() && !names.iter().any(|name| is_type(value, name)) {
        let message = if schema["type"].is_string() {
            format!("must be {}", names[0])
        } else {
            format!("must be either {}", names.join(" or "))
        };
        found.push(error("type", path, message));
    }
    match value {
        Value::Object(fields) => object(schema, fields, path, found),
        Value::Array(items) => array(schema, items, path, found),
        Value::String(text) => string(schema, text, path, found),
        Value::Number(n) => numeric(schema, n.as_f64().unwrap_or_default(), path, found),
        _ => {}
    }
    general(schema, value, path, found);
}

fn object(schema: &Value, fields: &Map<String, Value>, path: &str, found: &mut Vec<SchemaError>) {
    let missing: Vec<&str> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|key| !fields.contains_key(*key))
        .collect();
    if let Some(first) = missing.first() {
        let message = format!("must have required properties {}", missing.join(", "));
        found.push(SchemaError {
            missing: Some((*first).to_owned()),
            ..error("required", path, message)
        });
    }
    let properties = schema["properties"].as_object();
    let patterns = schema["patternProperties"].as_object();
    let declared = |key: &str| {
        properties.is_some_and(|known| known.contains_key(key))
            || patterns.is_some_and(|known| known.keys().any(|pattern| matches(pattern, key)))
    };
    if let Some(extra) = schema.get("additionalProperties") {
        let refused = fields
            .iter()
            .any(|(key, item)| !declared(key) && !check(extra, item));
        if refused {
            let message = "must not have additional properties";
            found.push(error("additionalProperties", path, message));
        }
    }
    for (pattern, sub) in patterns.into_iter().flatten() {
        for (key, item) in fields.iter().filter(|(key, _)| matches(pattern, key)) {
            walk(sub, item, &format!("{path}/{key}"), found);
        }
    }
    for (key, sub) in properties.into_iter().flatten() {
        if let Some(item) = fields.get(key) {
            walk(sub, item, &format!("{path}/{key}"), found);
        }
    }
    for (keyword, over, word) in [
        ("minProperties", false, "fewer"),
        ("maxProperties", true, "more"),
    ] {
        if let Some(bound) = limit(schema, keyword)
            && ((over && fields.len() as f64 > bound) || (!over && (fields.len() as f64) < bound))
        {
            let message = format!("must not have {word} than {} properties", js::number(bound));
            found.push(bounded(keyword, path, bound, message));
        }
    }
}

fn array(schema: &Value, items: &[Value], path: &str, found: &mut Vec<SchemaError>) {
    for (index, item) in items.iter().enumerate() {
        let sub = match &schema["items"] {
            Value::Array(tuple) => tuple.get(index),
            Value::Null => None,
            every => Some(every),
        };
        if let Some(sub) = sub {
            walk(sub, item, &format!("{path}/{index}"), found);
        }
    }
    let count = items.len() as f64;
    if let Some(bound) = limit(schema, "maxItems")
        && count > bound
    {
        let message = format!("must not have more than {} items", js::number(bound));
        found.push(bounded("maxItems", path, bound, message));
    }
    if let Some(bound) = limit(schema, "minItems")
        && count < bound
    {
        let message = format!("must not have fewer than {} items", js::number(bound));
        found.push(bounded("minItems", path, bound, message));
    }
    let repeated = || {
        items
            .iter()
            .enumerate()
            .any(|(at, item)| items[..at].iter().any(|before| same(before, item)))
    };
    if schema["uniqueItems"] == true && repeated() {
        found.push(error("uniqueItems", path, "must not have duplicate items"));
    }
}

fn string(schema: &Value, text: &str, path: &str, found: &mut Vec<SchemaError>) {
    let count = js::graphemes(text) as f64;
    if let Some(bound) = limit(schema, "maxLength")
        && count > bound
    {
        let message = format!("must not have more than {} characters", js::number(bound));
        found.push(bounded("maxLength", path, bound, message));
    }
    if let Some(bound) = limit(schema, "minLength")
        && count < bound
    {
        let message = format!("must not have fewer than {} characters", js::number(bound));
        found.push(bounded("minLength", path, bound, message));
    }
    if let Some(pattern) = schema["pattern"].as_str()
        && !matches(pattern, text)
    {
        let message = format!("must match pattern \"{pattern}\"");
        found.push(error("pattern", path, message));
    }
}

fn numeric(schema: &Value, n: f64, path: &str, found: &mut Vec<SchemaError>) {
    type Holds = fn(f64, f64) -> bool;
    let bounds: [(&'static str, &str, Holds); 4] = [
        ("exclusiveMaximum", "<", |n, bound| n < bound),
        ("exclusiveMinimum", ">", |n, bound| n > bound),
        ("maximum", "<=", |n, bound| n <= bound),
        ("minimum", ">=", |n, bound| n >= bound),
    ];
    for (keyword, comparison, holds) in bounds {
        if let Some(bound) = limit(schema, keyword)
            && !holds(n, bound)
        {
            let message = format!("must be {comparison} {}", js::number(bound));
            found.push(bounded(keyword, path, bound, message));
        }
    }
    if let Some(step) = limit(schema, "multipleOf")
        && (n / step - (n / step).round()).abs() > 1e-10
    {
        let message = format!("must be multiple of {}", js::number(step));
        found.push(error("multipleOf", path, message));
    }
}

fn general(schema: &Value, value: &Value, path: &str, found: &mut Vec<SchemaError>) {
    if let Some(wanted) = schema.get("const")
        && !same(wanted, value)
    {
        found.push(error("const", path, "must be equal to constant"));
    }
    if let Some(options) = schema["enum"].as_array()
        && !options.iter().any(|option| same(option, value))
    {
        let message = "must be equal to one of the allowed values";
        found.push(error("enum", path, message));
    }
    if let Some(not) = schema.get("not")
        && check(not, value)
    {
        found.push(error("not", path, "must not be valid"));
    }
    for sub in schema["allOf"].as_array().into_iter().flatten() {
        walk(sub, value, path, found);
    }
    for (keyword, message) in [
        ("anyOf", "must match a schema in anyOf"),
        ("oneOf", "must match exactly one schema in oneOf"),
    ] {
        let Some(options) = schema[keyword].as_array() else {
            continue;
        };
        let mut failures = Vec::new();
        let mut passed = 0;
        for option in options {
            let before = failures.len();
            walk(option, value, path, &mut failures);
            passed += usize::from(failures.len() == before);
        }
        let holds = if keyword == "anyOf" {
            passed > 0
        } else {
            passed == 1
        };
        if !holds {
            if passed == 0 {
                found.append(&mut failures);
            }
            found.push(error(keyword, path, message));
        }
    }
}
