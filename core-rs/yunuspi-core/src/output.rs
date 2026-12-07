//! Standard output as JSON lines, split on LF only.

use std::io::Write;

use serde_json::Value;
use yp_agent::AgentEvent;

/// Writes one record. A reader that has gone away ends the program.
pub fn line(value: &Value) {
    write(&format!("{value}\n"));
}

pub fn write(text: &str) {
    let mut out = std::io::stdout().lock();
    if out
        .write_all(text.as_bytes())
        .and_then(|()| out.flush())
        .is_err()
    {
        yp_tools::kill_running_commands();
        std::process::exit(1);
    }
}

/// An agent event as `json-event.js` puts it on the wire: updates carry no partial message.
pub fn json_event(event: &AgentEvent) -> Value {
    let AgentEvent::MessageUpdate {
        event: delta,
        message,
    } = event
    else {
        return event.to_json();
    };
    let mut delta = delta.clone();
    if delta["type"] == "toolcall_start" {
        let index = delta["contentIndex"].as_u64().unwrap_or_default() as usize;
        let call = &message["content"][index];
        delta["id"] = call["id"].clone();
        delta["toolName"] = call["name"].clone();
    }
    serde_json::json!({
        "type": "message_update", "usage": message["usage"], "assistantMessageEvent": delta,
    })
}
