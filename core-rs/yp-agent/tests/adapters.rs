//! The real `yp-ai` and `yp-tools` behind the loop, against a local server only.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::Arc;

use serde_json::{Value, json};
use yp_agent::adapter::{AiStream, builtin_tools};
use yp_agent::{Agent, AgentOptions, Hooks};
use yp_ai::{ApiKey, Client, Options};
use yp_tools::Context;

struct Plain;
impl Hooks for Plain {}

/// Answers each request with the next recorded stream.
fn serve(replies: Vec<Vec<Value>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for chunks in replies {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
            }
            reader.read_exact(&mut vec![0; length]).unwrap();
            let mut body: String = chunks.iter().map(|c| format!("data: {c}\n\n")).collect();
            body.push_str("data: [DONE]\n\n");
            let head =
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n";
            write!(socket, "{head}content-length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    format!("http://{address}/v1")
}

fn chunk(delta: Value, finish: Value) -> Value {
    json!({ "id": "r", "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }] })
}

#[tokio::test]
async fn a_tool_call_runs_and_its_result_goes_back_to_the_model() {
    let dir = std::env::temp_dir().join(format!("yp-agent-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let call = json!({ "tool_calls": [{ "index": 0, "id": "c1", "type": "function",
        "function": { "name": "write", "arguments": "{\"path\":\"a.txt\",\"content\":\"hi\"}" } }] });
    let base_url = serve(vec![
        vec![
            chunk(call, Value::Null),
            chunk(json!({}), json!("tool_calls")),
        ],
        vec![
            chunk(json!({ "content": "done" }), Value::Null),
            chunk(json!({}), json!("stop")),
        ],
    ]);
    let model = json!({ "id": "m", "name": "m", "api": "openai-completions", "provider": "test",
        "baseUrl": base_url, "reasoning": false, "input": ["text"], "contextWindow": 1000,
        "maxTokens": 100, "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } });
    let stream = AiStream {
        client: Client::new().unwrap(),
        options: Options::default(),
        credentials: Arc::new(|_| Some(ApiKey::new("test-key"))),
    };
    let mut options = AgentOptions::new(Arc::new(stream), Arc::new(Plain), model);
    let cwd = dir.clone();
    options.tools = builtin_tools(&["write"], move || Context::new(&cwd, &cwd)).unwrap();
    let agent = Agent::new(options);
    agent.prompt_text("write it", Vec::new()).await.unwrap();

    let messages = agent.messages();
    let roles: Vec<&str> = messages
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect();
    assert_eq!(
        roles,
        ["user", "assistant", "toolResult", "assistant"],
        "{messages:?}"
    );
    assert_eq!(messages[2]["isError"], false);
    assert_eq!(messages[3]["content"][0]["text"], "done");
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "hi");
    std::fs::remove_dir_all(dir).unwrap();
}
