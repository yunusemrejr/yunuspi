//! The session the front end serves now (RPC replaces it on `new_session`), and the task that
//! carries the extension host's requests to it.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use tokio::sync::Notify;

use crate::host::{Incoming, Link};
use crate::rpc_ui::UiRelay;
use crate::session::Session;

pub struct Current {
    session: RefCell<Rc<Session>>,
    closing: Cell<bool>,
    closed: Notify,
    ui: UiRelay,
}

impl Current {
    pub fn new(session: Session) -> Rc<Self> {
        Rc::new(Self {
            session: RefCell::new(Rc::new(session)),
            closing: Cell::new(false),
            closed: Notify::new(),
            ui: UiRelay::default(),
        })
    }

    pub fn get(&self) -> Rc<Session> {
        self.session.borrow().clone()
    }

    pub fn set(&self, session: Rc<Session>) {
        *self.session.borrow_mut() = session;
    }

    /// The dialogs and notices extensions send to the RPC client.
    pub fn ui(&self) -> &UiRelay {
        &self.ui
    }

    /// An extension asked to end the session; the front end stops once the run is done.
    fn request_close(&self) {
        self.closing.set(true);
        self.closed.notify_one();
    }

    pub fn is_closing(&self) -> bool {
        self.closing.get()
    }

    pub async fn close_requested(&self) {
        if !self.closing.get() {
            self.closed.notified().await;
        }
    }
}

/// Starts the task that hands the host's requests to the session in arrival order: each
/// request's first step runs before the next one is taken, the rest runs beside them.
pub fn serve_host(current: &Rc<Current>, link: &Link) {
    let Some(mut incoming) = link.take_incoming() else {
        return;
    };
    let current = current.clone();
    tokio::task::spawn_local(async move {
        while let Some(call) = incoming.recv().await {
            match call {
                Incoming::Notice { method, params } => match method.as_str() {
                    "shutdown_requested" => current.request_close(),
                    "ui_closed" => current.ui().closed(&params),
                    "extension_error" => current.ui().error(&params),
                    _ => {}
                },
                // Written now, so the lines keep the host's order; the answer comes later.
                Incoming::Request {
                    method,
                    params,
                    reply,
                } if method == "ui" => {
                    let answer = current.ui().request(params);
                    tokio::task::spawn_local(async move {
                        let _ = reply.send(answer.await);
                    });
                }
                Incoming::Request {
                    method,
                    params,
                    reply,
                } => {
                    let work = current.get().act(&method, params);
                    tokio::task::spawn_local(async move {
                        let _ = reply.send(work.await);
                    });
                }
            }
        }
    });
}
