//! The real `yp-ai` and `yp-tools` behind the loop, against a local server only.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::sync::mpsc::Sender;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use yp_agent::adapter::{AiStream, Auth, Outgoing, Rewrite, builtin_tools};
use yp_agent::{Agent, AgentOptions, Hooks};
use yp_ai::{ApiKey, Client, Options};
use yp_tools::Context;

struct Plain;
impl Hooks for Plain {}

/// Answers each request with the next recorded stream.
fn serve(replies: Vec<Vec<Value>>) -> String {
    serve_seen(replies, std::sync::mpsc::channel().0)
}

/// As [`serve`], and sends each request's head and body, as text, to `seen`.
fn serve_seen(replies: Vec<Vec<Value>>, seen: Sender<String>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for chunks in replies {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut length = 0;
            let mut head = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                head.push_str(&line);
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let _ = seen.send(format!("{head}{}", String::from_utf8_lossy(&body)));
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
        credentials: Arc::new(|_| {
            Box::pin(std::future::ready(Ok(Auth {
                api_key: Some(ApiKey::new("test-key")),
                ..Auth::default()
            })))
        }),
        rewrite: None,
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

/// Replaces the model name in the body, sets one header and removes another.
struct Retarget;

impl Rewrite for Retarget {
    fn rewrite<'a>(
        &'a self,
        mut outgoing: Outgoing,
        _signal: &'a yp_agent::Signal,
    ) -> BoxFuture<'a, Result<Outgoing, String>> {
        outgoing.body["model"] = json!("rewritten");
        outgoing.headers =
            serde_json::from_value(json!({ "x-seen": "yes", "authorization": null })).unwrap();
        Box::pin(std::future::ready(Ok(outgoing)))
    }
}

struct Refuse;

impl Rewrite for Refuse {
    fn rewrite<'a>(
        &'a self,
        _outgoing: Outgoing,
        _signal: &'a yp_agent::Signal,
    ) -> BoxFuture<'a, Result<Outgoing, String>> {
        Box::pin(std::future::ready(Err("no request today".to_owned())))
    }
}

fn plain_model(base_url: &str) -> Value {
    json!({ "id": "m", "name": "m", "api": "openai-completions", "provider": "test",
        "baseUrl": base_url, "reasoning": false, "input": ["text"], "contextWindow": 1000,
        "maxTokens": 100, "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } })
}

fn answering(model: &Value, rewrite: Arc<dyn Rewrite>) -> Agent {
    let stream = AiStream {
        client: Client::new().unwrap(),
        options: Options::default(),
        credentials: Arc::new(|_| {
            Box::pin(std::future::ready(Ok(Auth {
                api_key: Some(ApiKey::new("test-key")),
                ..Auth::default()
            })))
        }),
        rewrite: Some(rewrite),
    };
    Agent::new(AgentOptions::new(
        Arc::new(stream),
        Arc::new(Plain),
        model.clone(),
    ))
}

#[tokio::test]
async fn a_rewrite_changes_the_body_and_headers_that_are_sent() {
    let (seen, requests) = std::sync::mpsc::channel();
    let reply = vec![
        chunk(json!({ "content": "ok" }), Value::Null),
        chunk(json!({}), json!("stop")),
    ];
    let base_url = serve_seen(vec![reply], seen);
    let agent = answering(&plain_model(&base_url), Arc::new(Retarget));
    agent.prompt_text("hi", Vec::new()).await.unwrap();

    let request = requests.recv().unwrap().to_ascii_lowercase();
    assert!(request.contains("x-seen: yes"), "{request}");
    let removed = format!("{}:", "authorization");
    assert!(!request.contains(&removed), "{request}");
    assert!(request.contains("\"model\":\"rewritten\""), "{request}");
    assert_eq!(agent.messages().last().unwrap()["content"][0]["text"], "ok");
}

#[tokio::test]
async fn a_rewrite_that_fails_ends_the_response_without_sending() {
    let (seen, requests) = std::sync::mpsc::channel();
    let base_url = serve_seen(vec![vec![chunk(json!({}), json!("stop"))]], seen);
    let agent = answering(&plain_model(&base_url), Arc::new(Refuse));
    agent.prompt_text("hi", Vec::new()).await.unwrap();

    let last = agent.messages().last().unwrap().clone();
    assert_eq!(last["stopReason"], "error", "{last}");
    assert_eq!(last["errorMessage"], "no request today");
    assert!(requests.try_recv().is_err(), "a request was sent");
}
