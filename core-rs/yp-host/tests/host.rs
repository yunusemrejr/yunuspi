//! The pipe against a fake host written in Node (`tests/fixtures/fake-host.mjs`).

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio::task::LocalSet;
use tokio::time::{sleep, timeout};
use yp_host::{Handler, Host, HostError, Launch, LocalFuture};

/// Records what the host did to the core and answers its calls.
#[derive(Default)]
struct Recorder {
    seen: RefCell<Vec<String>>,
    gone: RefCell<Vec<String>>,
    changed: Notify,
}

impl Recorder {
    fn push(&self, line: String) {
        self.seen.borrow_mut().push(line);
        self.changed.notify_waiters();
    }

    async fn wait_for(&self, wanted: impl Fn(&[String]) -> bool) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if wanted(&self.seen.borrow()) {
                return;
            }
            changed.await;
        }
    }
}

impl Handler for Recorder {
    fn request(&self, method: String, params: Value) -> LocalFuture<Result<Value, String>> {
        self.push(format!("request {method}"));
        Box::pin(async move {
            match (method.as_str(), params["name"].as_str()) {
                ("ask_core", _) => Ok(json!({ "core_saw": params })),
                ("after_ticks", _) => Ok(Value::Null),
                // The first host call is answered last.
                ("slow_core", Some("first")) => {
                    sleep(Duration::from_millis(300)).await;
                    Ok(json!("first"))
                }
                ("slow_core", _) => Ok(json!("second")),
                _ => Err(format!("no such method {method}")),
            }
        })
    }

    fn notice(&self, method: String, params: Value) {
        self.push(format!("note {method} {params}"));
    }

    fn gone(&self, reason: &str) {
        self.gone.borrow_mut().push(reason.to_string());
        self.changed.notify_waiters();
    }
}

fn launch() -> Launch {
    Launch {
        node: std::env::var_os("YUNUSPI_NODE_BINARY").unwrap_or_else(|| "node".into()),
        script: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-host.mjs"),
    }
}

/// Runs a test body with a started host, failing instead of hanging.
async fn with_host<F, Fut>(body: F)
where
    F: FnOnce(Rc<Host>, Rc<Recorder>) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let recorder = Rc::new(Recorder::default());
    LocalSet::new()
        .run_until(async {
            let host = Rc::new(Host::spawn(&launch(), recorder.clone()).expect("node starts"));
            timeout(Duration::from_secs(20), body(host, recorder))
                .await
                .expect("the test hung");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn answers_match_their_requests() {
    with_host(|host, _| async move {
        let (a, b, c) = (
            host.request("echo", json!({ "n": 1 })),
            host.request("echo", json!({ "n": 2 })),
            host.request("fail", json!({})),
        );
        assert_eq!((a.id(), b.id(), c.id()), (1, 2, 3));
        // Awaiting out of order is fine: the ids pair them.
        assert_eq!(c.await, Err(HostError::Failed("refused".into())));
        assert_eq!(b.await.unwrap(), json!({ "n": 2 }));
        assert_eq!(a.await.unwrap(), json!({ "n": 1 }));
        assert_eq!(host.request("nothing", json!({})).id(), 4);
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn the_handler_answers_a_request_from_the_host() {
    with_host(|host, recorder| async move {
        let answer = host.request("ask", json!({ "q": "?" })).await.unwrap();
        assert_eq!(answer, json!({ "core_saw": { "q": "?" } }));
        assert_eq!(*recorder.seen.borrow(), ["request ask_core"]);
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_handler_error_becomes_ok_false() {
    with_host(|host, _| async move {
        // The fake host passes the core's answer through, error included.
        let error = host.request("ask_unknown", json!({})).await.unwrap_err();
        assert_eq!(
            error,
            HostError::Failed("unknown method ask_unknown".into())
        );
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn notices_arrive_in_order_before_the_request_behind_them() {
    with_host(|host, recorder| async move {
        assert_eq!(
            host.request("burst", json!({})).await.unwrap(),
            json!("done")
        );
        let seen = recorder.seen.borrow();
        let expected: Vec<String> = (1..=50)
            .map(|n| format!("note tick {{\"n\":{n}}}"))
            .chain(["request after_ticks".to_string()])
            .collect();
        assert_eq!(*seen, expected);
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn host_requests_run_concurrently() {
    with_host(|host, recorder| async move {
        host.request("slow_calls", json!({})).await.unwrap();
        // "second" was answered while "first" was still sleeping.
        let seen = recorder.seen.borrow();
        let answered: Vec<_> = seen
            .iter()
            .filter(|line| line.starts_with("note answered"))
            .collect();
        assert_eq!(answered.len(), 2);
        assert!(answered[0].contains("second"), "{answered:?}");
        assert!(answered[1].contains("first"), "{answered:?}");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn dropping_a_request_sends_abort_and_abort_sends_the_notice() {
    with_host(|host, recorder| async move {
        let id = {
            let request = host.request("never", json!({}));
            let id = request.id();
            // Not polled to an answer: dropped at the end of this block.
            drop(request);
            id
        };
        recorder
            .wait_for(|seen| seen.contains(&format!("note aborted {{\"id\":{id}}}")))
            .await;

        let second = host.request("never", json!({}));
        host.abort(second.id());
        recorder
            .wait_for(|seen| seen.contains(&format!("note aborted {{\"id\":{}}}", second.id())))
            .await;
        // An aborted request is still waiting for its answer; dropping it then aborts again.
        drop(second);
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn an_answered_request_is_not_aborted_when_dropped() {
    with_host(|host, recorder| async move {
        let request = host.request("echo", json!(1));
        assert_eq!(request.await.unwrap(), json!(1));
        // A later round trip proves the host saw everything written before it.
        host.request("echo", json!(2)).await.unwrap();
        assert!(recorder.seen.borrow().is_empty());
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_crash_fails_every_pending_request_and_all_later_ones() {
    with_host(|host, recorder| async move {
        let waiting = host.request("never", json!({}));
        let crash = host.request("crash", json!({}));
        for reply in [waiting, crash] {
            match reply.await {
                Err(HostError::Gone(reason)) => assert!(reason.contains("exit"), "{reason}"),
                other => panic!("{other:?}"),
            }
        }
        assert!(!host.is_alive());
        assert!(matches!(
            host.request("echo", json!({})).await,
            Err(HostError::Gone(_))
        ));
        assert!(host.notify("x", json!({})).is_err());
        sleep(Duration::from_millis(100)).await;
        assert_eq!(recorder.gone.borrow().len(), 1);
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn the_last_answer_before_an_exit_is_still_delivered() {
    with_host(|host, recorder| async move {
        assert_eq!(
            host.request("last_words", json!({})).await.unwrap(),
            json!("bye")
        );
        recorder
            .wait_for(|_| !recorder.gone.borrow().is_empty())
            .await;
        assert!(!host.is_alive());
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn an_unparseable_line_is_the_end_of_the_host() {
    with_host(|host, recorder| async move {
        match host.request("garbage", json!({})).await {
            Err(HostError::Gone(reason)) => assert!(reason.contains("not a frame"), "{reason}"),
            other => panic!("{other:?}"),
        }
        assert_eq!(recorder.gone.borrow().len(), 1);
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn an_exit_does_not_wait_for_a_grandchild_holding_the_pipe() {
    with_host(|host, _| async move {
        // Separate cold Node startup from the actual drain. The grandchild
        // acknowledges through the inherited handle, then holds it for 15 s.
        assert_eq!(
            host.request("hold_output", json!({})).await.unwrap(),
            json!("holding")
        );
        let started = Instant::now();
        let error = host.request("crash", json!({})).await.unwrap_err();
        assert!(matches!(error, HostError::Gone(_)), "{error:?}");
        // Failure must arrive before the grandchild closes its handle.
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "{:?}",
            started.elapsed()
        );
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
#[cfg_attr(
    windows,
    ignore = "on Windows a Node process cannot release its own stdout pipe: the pipe ends only when it exits"
)]
async fn a_host_that_closes_its_output_is_gone_even_if_it_runs() {
    with_host(|host, _| async move {
        let error = host.request("close_output", json!({})).await.unwrap_err();
        assert!(matches!(error, HostError::Gone(_)), "{error:?}");
        assert!(!host.is_alive());
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn the_core_writes_lf_and_reads_crlf() {
    with_host(|host, _| async move {
        assert_eq!(
            host.request("crlf", json!({})).await.unwrap(),
            json!("crlf")
        );
        assert_eq!(
            host.request("carriage_return", json!({})).await.unwrap(),
            json!(false)
        );
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn dropping_the_host_fails_waiting_requests_and_kills_the_process() {
    let recorder = Rc::new(Recorder::default());
    LocalSet::new()
        .run_until(async {
            let host = Host::spawn(&launch(), recorder.clone()).unwrap();
            let waiting = host.request("never", json!({}));
            drop(host);
            let error = timeout(Duration::from_secs(5), waiting)
                .await
                .unwrap()
                .unwrap_err();
            assert!(matches!(error, HostError::Gone(_)), "{error:?}");
            assert!(recorder.gone.borrow().is_empty());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_missing_node_binary_is_a_spawn_error() {
    LocalSet::new()
        .run_until(async {
            let launch = Launch {
                node: "no-such-node-binary".into(),
                script: "host.mjs".into(),
            };
            let error = Host::spawn(&launch, Rc::new(Recorder::default()))
                .err()
                .unwrap();
            assert!(matches!(error, HostError::Spawn(_)), "{error:?}");
        })
        .await;
}
