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
    use yp_policy::retry::{
        FailureKind, RetryEvent, RetryHost, RetryPolicy, describe_failure, failure_kind,
        retry_assistant_call,
    };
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
        cooldown_delay_ms: 25_000.0,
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

    fn answered(status: f64, error: &str) -> Message<'static> {
        let reply = json!({
            "role": "assistant", "stopReason": "error", "content": [], "errorMessage": error,
            "provider": "cerebras", "model": "qwen-3.8-27b", "providerRetry": {"status": status},
        });
        Message::new(reply.as_object().unwrap().clone())
    }

    #[test]
    fn a_stream_cut_while_the_answer_arrives_gets_the_network_series() {
        let cut = json!({
            "role": "assistant", "stopReason": "error", "content": [], "errorMessage": "terminated",
            "providerRetry": {"responseBodyInterrupted": true, "status": 200.0},
        });
        let (delays, calls) = waits(Message::new(cut.as_object().unwrap().clone()));
        assert_eq!(delays, [2000.0, 4000.0, 8000.0, 16000.0, 30000.0, 30000.0]);
        assert_eq!(calls, 7);
        for text in [
            "terminated",
            "Connection closed.",
            "write EPIPE",
            "stream disconnected before completion",
        ] {
            assert_eq!(
                failure_kind(&failed(text)),
                FailureKind::Connection,
                "{text}"
            );
        }
    }

    #[test]
    fn what_waiting_does_not_fix_is_named_and_not_retried() {
        let cases = [
            (
                402.0,
                "402 status code (no body)",
                FailureKind::Payment,
                "Cerebras refused: payment required (402)",
            ),
            (
                401.0,
                "401 invalid api key",
                FailureKind::Credentials,
                "Cerebras rejected the key or sign-in (401)",
            ),
            (
                403.0,
                "403 forbidden",
                FailureKind::Credentials,
                "Cerebras rejected the key or sign-in (403)",
            ),
            (
                404.0,
                "404 No endpoints found for qwen",
                FailureKind::ModelUnavailable,
                "Cerebras has no route for qwen-3.8-27b (404)",
            ),
            (
                429.0,
                "429 insufficient_quota",
                FailureKind::Payment,
                "Cerebras refused: payment required (429)",
            ),
        ];
        for (status, error, kind, plain) in cases {
            let reply = answered(status, error);
            assert_eq!(failure_kind(&reply), kind, "{error}");
            assert!(kind.needs_other_route());
            assert_eq!(describe_failure(&reply), plain);
            let (delays, calls) = waits(reply);
            assert!(delays.is_empty() && calls == 1, "{error} was retried");
        }
    }

    #[test]
    fn a_wait_that_helps_is_not_an_account_problem() {
        let limited = answered(
            429.0,
            "429: Provider returned error ... temporarily rate-limited upstream. Please retry shortly",
        );
        assert_eq!(failure_kind(&limited), FailureKind::RateLimit);
        assert!(!limited_needs_route(&limited));
        assert!(FailureKind::RateLimit.may_switch_when_exhausted());
        assert!(!FailureKind::Connection.may_switch_when_exhausted());
        assert_eq!(
            failure_kind(&answered(503.0, "503 unavailable")),
            FailureKind::RateLimit
        );
        assert_eq!(
            failure_kind(&answered(500.0, "internal error")),
            FailureKind::Server
        );
        assert_eq!(
            failure_kind(&answered(400.0, "400 status code (no body)")),
            FailureKind::Other
        );
    }

    #[test]
    fn the_status_is_not_overruled_by_words_the_body_quotes() {
        // An invalid request is about the request: no other account or route fixes it.
        for body in [
            "permission denied: unknown model",
            "invalid_request_error: forbidden",
            "The model foo does not exist",
        ] {
            assert_eq!(
                failure_kind(&answered(400.0, body)),
                FailureKind::Other,
                "{body}"
            );
        }
        assert_eq!(
            failure_kind(&answered(422.0, "model not found")),
            FailureKind::Other
        );
        // Billing is reported under 400 by some providers and under 429 by others.
        assert_eq!(
            failure_kind(&answered(400.0, "Your credit balance is too low")),
            FailureKind::Payment
        );
        assert_eq!(
            failure_kind(&answered(429.0, "insufficient_quota")),
            FailureKind::Payment
        );
        // A wait or a server fault stays one, whatever else its body says.
        assert_eq!(
            failure_kind(&answered(500.0, "unauthorized upstream")),
            FailureKind::Server
        );
        assert_eq!(
            failure_kind(&answered(429.0, "forbidden")),
            FailureKind::RateLimit
        );
        // Too large an input is for compaction, never for another model.
        assert_eq!(
            failure_kind(&answered(413.0, "request_too_large")),
            FailureKind::Other
        );
        // With no status the words decide.
        let silent = json!({ "role": "assistant", "stopReason": "error", "content": [], "errorMessage": "Unauthorized" });
        assert_eq!(
            failure_kind(&Message::new(silent.as_object().unwrap().clone())),
            FailureKind::Credentials
        );
    }

    fn limited_needs_route(message: &Message<'static>) -> bool {
        failure_kind(message).needs_other_route()
    }

    #[test]
    fn a_rate_limit_waits_the_configured_cooldown_not_a_fixed_twenty_five_seconds() {
        let policy = RetryPolicy {
            cooldown_delay_ms: 40.0,
            ..POLICY
        };
        let mut host = Recorder::default();
        let mut calls = 0;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime
            .block_on(retry_assistant_call(
                async || -> Result<Message<'static>, ()> {
                    calls += 1;
                    let ok = json!({ "role": "assistant", "stopReason": "stop", "content": [{ "type": "text", "text": "ok" }] });
                    Ok(if calls == 1 { answered(429.0, "429 slow down") } else { Message::new(ok.as_object().unwrap().clone()) })
                },
                Some(&policy),
                &mut host,
            ))
            .unwrap();
        assert_eq!(host.delays.first(), Some(&40.0));
    }
}
