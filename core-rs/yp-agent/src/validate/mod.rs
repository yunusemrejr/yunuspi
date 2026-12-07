//! Checking a tool call's arguments, with the coercions and repairs of
//! `core/ai/src/utils/validation.js`.

mod coerce;
mod convert;
mod js;
mod repair;
mod schema;

use serde_json::Value;

use crate::tool::ToolDefinition;

/// The arguments the tool runs with, or the message the model gets instead.
/// `received` is what the model sent, echoed back on failure.
pub fn validate_arguments(
    tool: &ToolDefinition,
    args: &Value,
    received: &Value,
) -> Result<Value, String> {
    let schema = &tool.parameters;
    let mut args = args.clone();
    repair::drop_optional_nulls(&mut args, schema);
    let mut json_failures = Vec::new();
    repair::parse_json_containers(&mut args, schema, &mut json_failures);
    if tool.typebox {
        args = convert::convert(args, schema);
    }
    let args = coerce::coerce(args, schema);
    let errors = schema::errors(schema, &args);
    if errors.is_empty() {
        return Ok(args);
    }
    if let Some(repaired) = repair::trim_overlong(&args, &errors)
        && schema::check(schema, &repaired)
    {
        return Ok(repaired);
    }
    let mut details = repair::details(&schema::errors(schema, &args), schema);
    for failure in json_failures {
        details.push('\n');
        details.push_str(&failure);
    }
    Err(format!(
        "Validation failed for tool \"{}\":\n{details}\n\nReceived arguments:\n{}",
        tool.name,
        repair::echo(received)
    ))
}
