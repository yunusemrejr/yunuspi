//! The way the parts of the core that must be `Send` (hooks, listeners, model streams) reach
//! the extension host, which lives on the core's single thread and is not `Send`.
//!
//! Calls go through a channel to one local task that owns the host and hands them to it in the
//! order they were made; the host writes a request when it is called, so that order is the
//! order on the pipe.

use std::collections::HashMap;
use std::future::Future;
use std::rc::Rc;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use yp_host::Host;

/// Where the `stream_event` notices of the requests in flight go, by request id.
type StreamRoutes = Arc<Mutex<HashMap<i64, mpsc::UnboundedSender<Value>>>>;

enum Call {
    Request {
        method: String,
        params: Value,
        reply: oneshot::Sender<Result<Value, String>>,
        /// The request streams: its events go here.
        events: Option<mpsc::UnboundedSender<Value>>,
    },
    Notice {
        method: String,
        params: Value,
    },
}

/// Cloneable, and empty until [`HostPort::attach`] fills it, because the session builds its
/// hooks before the host starts. Without a host (`--no-extensions`, or one that died) requests
/// fail with a reason and notices are dropped.
#[derive(Clone, Default)]
pub struct HostPort {
    calls: Arc<Mutex<Option<mpsc::UnboundedSender<Call>>>>,
    streams: StreamRoutes,
}

impl HostPort {
    /// Starts the task that forwards to `host`. Needs a `LocalSet`.
    pub fn attach(&self, host: Rc<Host>) {
        let (send, receive) = mpsc::unbounded_channel();
        tokio::task::spawn_local(forward(host, receive, self.streams.clone()));
        *self.calls.lock().unwrap_or_else(PoisonError::into_inner) = Some(send);
    }

    pub fn is_attached(&self) -> bool {
        self.calls
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some()
    }

    /// Queues the request now, so it goes out in call order; the answer is the future.
    /// Dropping the future cancels the request on the host.
    pub fn request(
        &self,
        method: &str,
        params: Value,
    ) -> impl Future<Output = Result<Value, String>> + Send + use<> {
        self.call(method, params, None)
    }

    /// A `stream` request: the events the host sends for it arrive on `events` before the
    /// answer settles.
    pub fn stream(
        &self,
        params: Value,
        events: mpsc::UnboundedSender<Value>,
    ) -> impl Future<Output = Result<Value, String>> + Send + use<> {
        self.call("stream", params, Some(events))
    }

    fn call(
        &self,
        method: &str,
        params: Value,
        events: Option<mpsc::UnboundedSender<Value>>,
    ) -> impl Future<Output = Result<Value, String>> + Send + use<> {
        let (reply, answer) = oneshot::channel();
        let queued = self.queue(Call::Request {
            method: method.to_owned(),
            params,
            reply,
            events,
        });
        async move {
            queued?;
            answer
                .await
                .unwrap_or_else(|_| Err("The extension host is gone".to_owned()))
        }
    }

    /// `emit`: an event for the extension handlers, answered with their combined result.
    pub fn emit(&self, event: Value) -> impl Future<Output = Result<Value, String>> + Send + use<> {
        self.request("emit", serde_json::json!({ "event": event }))
    }

    /// Queues a notice; it is dropped when no host is there.
    pub fn notify(&self, method: &str, params: Value) {
        let _ = self.queue(Call::Notice {
            method: method.to_owned(),
            params,
        });
    }

    /// A `stream_event` notice goes to the request it names; one for a request that has ended
    /// is dropped.
    pub fn deliver_stream(&self, params: &Value) {
        let Some(id) = params["id"].as_i64() else {
            return;
        };
        let routes = self.streams.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(events) = routes.get(&id) {
            let _ = events.send(params["event"].clone());
        }
    }

    fn queue(&self, call: Call) -> Result<(), String> {
        let calls = self.calls.lock().unwrap_or_else(PoisonError::into_inner);
        match calls.as_ref() {
            None => Err("No extension host is attached".to_owned()),
            Some(calls) => calls
                .send(call)
                .map_err(|_| "The extension host is gone".to_owned()),
        }
    }
}

/// Removes a stream's route when its request ends.
struct Route {
    streams: StreamRoutes,
    id: i64,
}

impl Drop for Route {
    fn drop(&mut self) {
        let mut routes = self.streams.lock().unwrap_or_else(PoisonError::into_inner);
        routes.remove(&self.id);
    }
}

async fn forward(host: Rc<Host>, mut calls: mpsc::UnboundedReceiver<Call>, streams: StreamRoutes) {
    while let Some(call) = calls.recv().await {
        match call {
            // A host that is gone answers every request with an error and takes no notice.
            Call::Notice { method, params } => drop(host.notify(&method, params)),
            Call::Request {
                method,
                params,
                mut reply,
                events,
            } => {
                let pending = host.request(&method, params);
                // Registered before anything else runs, so no event of this request is missed.
                let route = events.map(|events| {
                    let id = pending.id();
                    streams
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .insert(id, events);
                    Route {
                        streams: streams.clone(),
                        id,
                    }
                });
                tokio::task::spawn_local(async move {
                    let _route = route;
                    let answer = tokio::select! {
                        answer = pending => Some(answer),
                        () = reply.closed() => None,
                    };
                    if let Some(answer) = answer {
                        let _ = reply.send(answer.map_err(|error| error.to_string()));
                    }
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn without_a_host_requests_fail_and_notices_vanish() {
        let port = HostPort::default();
        assert!(!port.is_attached());
        port.notify("entry", json!({}));
        let error = port.request("emit", json!({})).await.unwrap_err();
        assert!(error.contains("No extension host"), "{error}");
    }
}
