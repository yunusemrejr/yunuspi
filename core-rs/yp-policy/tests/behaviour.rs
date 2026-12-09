//! Behaviour `docs/RUST-CORE.md` lists to keep, and `tests/provider-error-retry.test.mjs`.

use serde_json::{Value, json};
use yp_policy::compaction::context_messages;
use yp_policy::overflow::is_context_overflow;
use yp_policy::retry::is_retryable_assistant_error;
use yp_protocol::{Message, SessionEntry};

fn failed(error: &str) -> Message<'static> {
    let value =
        json!({"role": "assistant", "stopReason": "error", "errorMessage": error, "content": []});
    Message::new(value.as_object().unwrap().clone())
}

#[test]
fn gateway_and_socket_wordings_are_retried() {
    for error in [
        "upstream_error: upstream SSE stream failed",
        "upstream_stream_read_error",
        "Upstream HTTP/2 stream failed",
        "Unable to forward upstream stream",
        "The upstream provider returned an error",
        "Connection closed.",
        "read ECONNRESET",
        "write EPIPE",
        "connect ETIMEDOUT",
        "The service is temporarily unavailable",
        "server_busy",
        "The servers are currently busy",
        "Selected model is at capacity",
        "slow_down",
        "Request rate increased too quickly",
        "stream disconnected before completion",
        "525 SSL handshake failed",
        "The provider ended the response before it was complete.",
        "websocket_connection_limit_reached",
    ] {
        assert!(is_retryable_assistant_error(&mut failed(error)), "{error}");
    }
    for error in [
        "insufficient_quota: upstream_error",
        "quota exceeded, service temporarily unavailable",
        "Invalid API key",
        "model not found",
    ] {
        assert!(!is_retryable_assistant_error(&mut failed(error)), "{error}");
    }
}

#[test]
fn only_a_real_size_overflow_asks_for_compaction() {
    let overflows = |error| is_context_overflow(&failed(error), None);
    assert!(overflows(r#"413 {"error":{"type":"request_too_large"}}"#));
    assert!(overflows("400 decoded body exceeds 50331648 bytes"));
    assert!(!overflows(
        "plugin_request_too_large: the plugin payload was refused"
    ));
}

#[test]
fn a_call_cut_off_by_a_crash_gets_a_clear_result() {
    let entries: Vec<SessionEntry> = serde_json::from_value(json!([
        {"type": "message", "id": "a", "parentId": null, "message": {"role": "assistant", "content": [
            {"type": "toolCall", "id": "1", "name": "bash", "arguments": {}},
            {"type": "toolCall", "id": "2", "name": "read", "arguments": {}},
        ]}},
        {"type": "custom", "customType": "tool-start-v1", "data": {"toolCallId": "1"}, "id": "b", "parentId": "a"},
    ]))
    .unwrap();
    let messages = context_messages(&entries).unwrap();
    let text = |message: &Message<'_>| message.fields()["content"][0]["text"].clone();
    assert_eq!(messages.len(), 3);
    assert!(
        text(&messages[1])
            .as_str()
            .unwrap()
            .contains("may have taken effect")
    );
    assert!(
        text(&messages[2])
            .as_str()
            .unwrap()
            .contains("Nothing was run")
    );
    assert_eq!(messages[1].fields()["isError"], Value::Bool(true));
}

#[test]
fn a_cyclic_session_is_an_error() {
    let entries: Vec<SessionEntry> = serde_json::from_value(json!([
        {"type": "custom", "id": "a", "parentId": "b"},
        {"type": "custom", "id": "b", "parentId": "a"},
    ]))
    .unwrap();
    assert!(context_messages(&entries).is_err());
}

mod network_retries {
    use super::failed;
    use serde_json::json;
    use yp_policy::retry::{RetryEvent, RetryHost, RetryPolicy, retry_assistant_call};
    use yp_protocol::Message;

    #[derive(Default)]
    struct Recorder {
        delays: Vec<f64>,
    }

    impl RetryHost for Recorder {
        fn now_ms(&self) -> f64 {
            1_000_000.0
        }
        fn aborted(&self) -> bool {
            false
        }
        async fn sleep(&mut self, _delay_ms: f64) {}
        fn on_event(&mut self, event: RetryEvent<'_>) {
            if let RetryEvent::Scheduled { delay_ms, .. } = event {
                self.delays.push(delay_ms);
            }
        }
    }

    const POLICY: RetryPolicy = RetryPolicy {
        enabled: true,
        max_retries: 3,
        network_retries: 6,
        base_delay_ms: 2000.0,
        max_retry_delay_ms: None,
    };

    /// The waits before each retry of a response that fails the same way every time.
    fn waits(response: Message<'static>) -> (Vec<f64>, usize) {
        let mut host = Recorder::default();
        let mut calls = 0;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime
            .block_on(retry_assistant_call(
                async || -> Result<Message<'static>, ()> {
                    calls += 1;
                    Ok(response.clone())
                },
                Some(&POLICY),
                &mut host,
            ))
            .unwrap();
        (host.delays, calls)
    }

    #[test]
    fn a_network_failure_gets_six_retries_doubling_to_a_cap_of_thirty_seconds() {
        for error in [
            "Request timed out.",
            "getaddrinfo EAI_AGAIN api.example.com",
            "Connection error.",
        ] {
            let (delays, calls) = waits(failed(error));
            assert_eq!(
                delays,
                [2000.0, 4000.0, 8000.0, 16000.0, 30000.0, 30000.0],
                "{error}"
            );
            assert_eq!(calls, 7, "{error}");
        }
    }

    #[test]
    fn other_transient_failures_keep_the_ordinary_three() {
        let (delays, calls) = waits(failed("Internal server error"));
        assert_eq!(delays, [2000.0, 4000.0, 8000.0]);
        assert_eq!(calls, 4);
        let answered = json!({
            "role": "assistant", "stopReason": "error", "content": [],
            "errorMessage": "Connection error.",
            "providerRetry": {"status": 502.0},
        });
        let (delays, _) = waits(Message::new(answered.as_object().unwrap().clone()));
        assert_eq!(
            delays.len(),
            3,
            "a response with a status is not a network failure"
        );
    }

    #[test]
    fn a_rejected_request_is_not_retried() {
        let (delays, calls) = waits(failed("invalid_request: unsupported parameter"));
        assert!(delays.is_empty());
        assert_eq!(calls, 1);
    }
}
