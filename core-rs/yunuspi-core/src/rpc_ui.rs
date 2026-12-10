//! What extensions show through `ctx.ui`, relayed between the extension host and the RPC client.
//!
//! The host builds the `extension_ui_request` objects of `modes/rpc/rpc-mode.js` and sends each
//! as a `ui` request. The core writes the object to RPC output unchanged. A dialog waits for the
//! client's `extension_ui_response`, which becomes the answer; every other request is answered
//! at once, as the JavaScript core does not wait for them either.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::future::Future;

use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::output;

type Answer = Result<Value, String>;

/// The methods whose request waits for the client.
const DIALOGS: [&str; 4] = ["select", "confirm", "input", "editor"];

#[derive(Default)]
pub struct UiRelay {
    /// Whether RPC output carries these; in print and JSON mode nothing crosses.
    rpc: Cell<bool>,
    /// Dialogs on screen, by request id.
    open: RefCell<HashMap<String, oneshot::Sender<Answer>>>,
    /// Whether the client's input has ended, so no answer can come.
    input_ended: Cell<bool>,
}

impl UiRelay {
    pub fn set_rpc(&self, on: bool) {
        self.rpc.set(on);
    }

    /// A `ui` request from the host. The line is written now, so lines keep the host's order;
    /// the future is the answer for the host.
    pub fn request(&self, params: Value) -> impl Future<Output = Answer> + use<> {
        let dialog = DIALOGS.contains(&params["method"].as_str().unwrap_or_default());
        // No client to ask: a dialog is declined, the rest has nobody to tell.
        let declined = dialog && (!self.rpc.get() || self.input_ended.get());
        let waiting = (self.rpc.get() && !declined)
            .then(|| self.relay(&params))
            .flatten();
        async move {
            match waiting {
                Some(answer) => answer
                    .await
                    .unwrap_or_else(|_| Ok(json!({ "cancelled": true }))),
                None if declined => Ok(json!({ "cancelled": true })),
                None => Ok(json!({})),
            }
        }
    }

    /// Writes the request; for a dialog, remembers where its answer goes.
    fn relay(&self, params: &Value) -> Option<oneshot::Receiver<Answer>> {
        output::line(params);
        let method = params["method"].as_str().unwrap_or_default();
        let id = params["id"].as_str()?;
        if !DIALOGS.contains(&method) {
            return None;
        }
        let (reply, answer) = oneshot::channel();
        self.open.borrow_mut().insert(id.to_owned(), reply);
        Some(answer)
    }

    /// The client's `extension_ui_response`; an unknown or late id is dropped.
    pub fn answer(&self, response: &Value) {
        let Some(id) = response["id"].as_str() else {
            return;
        };
        if let Some(reply) = self.open.borrow_mut().remove(id) {
            let _ = reply.send(Ok(response.clone()));
        }
    }

    /// The client's input ended: the dialogs on screen are answered as dismissed, and later ones
    /// are declined without being shown, so no handler waits for a reply that cannot come.
    pub fn input_ended(&self) {
        self.input_ended.set(true);
        for (_, reply) in self.open.borrow_mut().drain() {
            let _ = reply.send(Ok(json!({ "cancelled": true })));
        }
    }

    /// The host's `ui_closed` notice: a dialog ended by timeout or abort. The app is told so it
    /// can remove the dialog.
    pub fn closed(&self, params: &Value) {
        let Some(id) = params["uiId"].as_str() else {
            return;
        };
        if let Some(reply) = self.open.borrow_mut().remove(id) {
            let _ = reply.send(Ok(json!({ "cancelled": true })));
        }
        if self.rpc.get() && std::env::var("PI_DESKTOP_SESSION").is_ok_and(|value| value == "1") {
            output::line(&json!({ "type": "extension_ui_closed", "id": id }));
        }
    }

    /// The host's `extension_error` notice: an event on RPC output, a line on standard error
    /// in the other modes.
    pub fn error(&self, params: &Value) {
        if self.rpc.get() {
            output::line(&json!({
                "type": "extension_error",
                "extensionPath": params["extensionPath"],
                "event": params["event"],
                "error": params["error"],
            }));
        } else {
            let path = params["extensionPath"].as_str().unwrap_or_default();
            let error = params["error"].as_str().unwrap_or_default();
            eprintln!("Extension error ({path}): {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn outside_rpc_a_dialog_is_declined_and_the_rest_answered() {
        let relay = UiRelay::default();
        let dialog = relay
            .request(json!({ "type": "extension_ui_request", "id": "a", "method": "select" }))
            .await;
        assert_eq!(dialog, Ok(json!({ "cancelled": true })));
        let notify = relay
            .request(json!({ "type": "extension_ui_request", "id": "b", "method": "notify" }))
            .await;
        assert_eq!(notify, Ok(json!({})));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_closed_dialog_ends_with_cancelled() {
        let relay = UiRelay::default();
        relay.set_rpc(true);
        let dialog = relay.request(
            json!({ "type": "extension_ui_request", "id": "a", "method": "confirm", "title": "t" }),
        );
        relay.closed(&json!({ "uiId": "a" }));
        assert_eq!(dialog.await, Ok(json!({ "cancelled": true })));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_end_of_input_dismisses_the_open_dialogs_and_declines_later_ones() {
        let relay = UiRelay::default();
        relay.set_rpc(true);
        let open = relay.request(json!({ "id": "a", "method": "confirm", "title": "t" }));
        relay.input_ended();
        assert_eq!(open.await, Ok(json!({ "cancelled": true })));
        let later = relay.request(json!({ "id": "b", "method": "select", "options": ["x"] }));
        assert_eq!(later.await, Ok(json!({ "cancelled": true })));
        assert!(relay.open.borrow().is_empty());
        let notify = relay.request(json!({ "id": "c", "method": "notify" }));
        assert_eq!(notify.await, Ok(json!({})));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_clients_response_answers_the_dialog() {
        let relay = UiRelay::default();
        relay.set_rpc(true);
        let dialog = relay.request(json!({ "id": "a", "method": "select", "options": ["x"] }));
        relay.answer(&json!({ "type": "extension_ui_response", "id": "zzz", "value": "no" }));
        relay.answer(&json!({ "type": "extension_ui_response", "id": "a", "value": "x" }));
        let answer = dialog.await.unwrap();
        assert_eq!(answer["value"], "x");
    }
}
