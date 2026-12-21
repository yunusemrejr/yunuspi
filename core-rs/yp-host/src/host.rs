//! The handle on the host process: requests out, answers and host calls in.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::OsString;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::rc::Rc;
#[cfg(unix)]
use std::sync::{Mutex, PoisonError};
use std::task::{Context, Poll};

use serde_json::{Value, json};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;

use crate::frame::{Frame, encode};
use crate::pipe;

#[cfg(unix)]
static HOST_PGIDS: Mutex<Vec<libc::pid_t>> = Mutex::new(Vec::new());

#[cfg(unix)]
fn register_pgid(pgid: libc::pid_t) {
    HOST_PGIDS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push(pgid);
}

#[cfg(unix)]
fn unregister_pgid(pgid: libc::pid_t) {
    HOST_PGIDS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .retain(|&other| other != pgid);
}

#[cfg(unix)]
fn kill_process_group(pgid: libc::pid_t) {
    if pgid > 0 {
        // SAFETY: sending SIGKILL to our child's dedicated process group (`-pgid`).
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
}

/// Kills every running extension host process group, for signal-exit cleanup.
pub fn kill_running_hosts() {
    #[cfg(unix)]
    {
        let pgids = std::mem::take(
            &mut *HOST_PGIDS
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        for pgid in pgids {
            kill_process_group(pgid);
        }
    }
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum HostError {
    #[error("{0}")]
    Spawn(String),
    /// The host is not there, or was not there when the request was made.
    #[error("the extension host is gone: {0}")]
    Gone(String),
    /// The host answered `ok: false`.
    #[error("{0}")]
    Failed(String),
}

/// A future that is not `Send`: handlers run on the core's single thread.
pub type LocalFuture<T> = Pin<Box<dyn Future<Output = T>>>;

/// What the binary does with the host's calls. Runs inside the `LocalSet` of [`Host::spawn`].
pub trait Handler {
    /// Called in arrival order, after every earlier notice was applied. The future then runs
    /// concurrently with other requests; its result is the answer, sent exactly once (a
    /// handler that panics or is dropped answers `ok: false`).
    fn request(&self, method: String, params: Value) -> LocalFuture<Result<Value, String>>;
    /// Called in arrival order, before the next line is read, so it must not block.
    fn notice(&self, method: String, params: Value);
    /// Once, when the host can no longer be reached. Not called when the [`Host`] is dropped.
    fn gone(&self, reason: &str);
}

/// What to run: `node <script>`.
#[derive(Debug, Clone)]
pub struct Launch {
    pub node: OsString,
    pub script: PathBuf,
}

impl Launch {
    /// `YUNUSPI_NODE_BINARY` or `node`, `YUNUSPI_EXTENSION_HOST` or `default_script`.
    pub fn from_env(default_script: impl Into<PathBuf>) -> Self {
        let set = |name| std::env::var_os(name).filter(|value| !value.is_empty());
        Launch {
            node: set("YUNUSPI_NODE_BINARY").unwrap_or_else(|| "node".into()),
            script: set("YUNUSPI_EXTENSION_HOST").map_or_else(|| default_script.into(), Into::into),
        }
    }
}

type Waiter = oneshot::Sender<Result<Value, HostError>>;

struct State {
    next_id: i64,
    pending: HashMap<i64, Waiter>,
    /// Why the host is gone, once it is.
    gone: Option<String>,
    /// Lines for the writer task, in call order; `None` once the host is gone.
    lines: Option<mpsc::UnboundedSender<Vec<u8>>>,
}

pub(crate) struct Inner {
    state: RefCell<State>,
    pub(crate) handler: Rc<dyn Handler>,
}

impl Inner {
    pub(crate) fn is_gone(&self) -> bool {
        self.state.borrow().gone.is_some()
    }

    fn gone_error(&self) -> HostError {
        let reason = self.state.borrow().gone.clone();
        HostError::Gone(reason.unwrap_or_else(|| "the pipe closed".into()))
    }

    fn queue(&self, frame: Frame) -> Result<(), HostError> {
        let line = encode(frame);
        let sent = match &self.state.borrow().lines {
            Some(lines) => lines.send(line).is_ok(),
            None => false,
        };
        if sent { Ok(()) } else { Err(self.gone_error()) }
    }

    pub(crate) fn answer(&self, id: i64, result: Result<Value, String>) {
        // A host that is gone cannot read the answer.
        let _ = self.queue(Frame::Answer { id, result });
    }

    /// The host's answer to one of our requests; one for a request we gave up on is dropped.
    pub(crate) fn settle(&self, id: i64, result: Result<Value, String>) {
        let waiter = self.state.borrow_mut().pending.remove(&id);
        if let Some(waiter) = waiter {
            let _ = waiter.send(result.map_err(HostError::Failed));
        }
    }

    /// The host cannot be reached any more: fail everything waiting, once.
    pub(crate) fn fail(&self, reason: String, tell_handler: bool) {
        let (pending, lines) = {
            let mut state = self.state.borrow_mut();
            if state.gone.is_some() {
                return;
            }
            state.gone = Some(reason.clone());
            (std::mem::take(&mut state.pending), state.lines.take())
        };
        // Closing the queue lets the writer end and close the host's stdin.
        drop(lines);
        for waiter in pending.into_values() {
            let _ = waiter.send(Err(HostError::Gone(reason.clone())));
        }
        if tell_handler {
            self.handler.gone(&reason);
        }
    }
}

/// The running host. Dropping it kills the process and its process group.
pub struct Host {
    inner: Rc<Inner>,
    tasks: [AbortHandle; 3],
    #[cfg(unix)]
    pgid: Option<libc::pid_t>,
}

impl Host {
    /// Starts the host. Needs a `LocalSet`.
    pub fn spawn(launch: &Launch, handler: Rc<dyn Handler>) -> Result<Host, HostError> {
        let mut command = Command::new(&launch.node);
        // Extensions under a folder whose package.json has no "type" would print a reparse warning per file.
        command
            .arg("--disable-warning=MODULE_TYPELESS_PACKAGE_JSON")
            .arg(&launch.script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        #[cfg(unix)]
        // SAFETY: `setsid` is async-signal-safe and puts the host and any grandchildren in their
        // own process group so `Host::drop` and signal exit can reap the whole tree.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|error| {
            HostError::Spawn(format!(
                "cannot start {} {}: {error}",
                launch.node.to_string_lossy(),
                launch.script.display()
            ))
        })?;
        #[cfg(unix)]
        let pgid = child
            .id()
            .and_then(|id| libc::pid_t::try_from(id).ok())
            .filter(|&id| id > 0);
        #[cfg(unix)]
        if let Some(pgid) = pgid {
            register_pgid(pgid);
        }
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            #[cfg(unix)]
            if let Some(pgid) = pgid {
                unregister_pgid(pgid);
                kill_process_group(pgid);
            }
            return Err(HostError::Spawn("the host has no pipes".into()));
        };
        let (lines, queue) = mpsc::unbounded_channel();
        let inner = Rc::new(Inner {
            state: RefCell::new(State {
                next_id: 1,
                pending: HashMap::new(),
                gone: None,
                lines: Some(lines),
            }),
            handler,
        });
        let (ended, reader_ended) = oneshot::channel();
        let reader = tokio::task::spawn_local(pipe::read(inner.clone(), stdout, ended));
        let writer = tokio::task::spawn_local(pipe::write(inner.clone(), stdin, queue));
        let supervisor = tokio::task::spawn_local(pipe::supervise(
            inner.clone(),
            child,
            reader_ended,
            [reader.abort_handle(), writer.abort_handle()],
        ));
        Ok(Host {
            inner,
            tasks: [
                reader.abort_handle(),
                writer.abort_handle(),
                supervisor.abort_handle(),
            ],
            #[cfg(unix)]
            pgid,
        })
    }

    pub fn is_alive(&self) -> bool {
        !self.inner.is_gone()
    }

    /// Writes the request now, so requests and notices go out in the order they were called.
    /// Dropping the [`Reply`] before the answer cancels the request on the host.
    pub fn request(&self, method: &str, params: Value) -> Reply {
        let (waiter, answer) = oneshot::channel();
        let id = {
            let mut state = self.inner.state.borrow_mut();
            let id = state.next_id;
            state.next_id += 1;
            match &state.gone {
                Some(reason) => {
                    let _ = waiter.send(Err(HostError::Gone(reason.clone())));
                }
                None => {
                    state.pending.insert(id, waiter);
                }
            }
            id
        };
        let frame = Frame::Request {
            id,
            method: method.to_string(),
            params,
        };
        if let Err(error) = self.inner.queue(frame) {
            let waiter = self.inner.state.borrow_mut().pending.remove(&id);
            if let Some(waiter) = waiter {
                let _ = waiter.send(Err(error));
            }
        }
        Reply {
            id,
            answer,
            inner: self.inner.clone(),
            settled: false,
        }
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), HostError> {
        self.inner.queue(Frame::Notice {
            method: method.to_string(),
            params,
        })
    }

    /// Tells the host to cancel request `id`. The request still gets its answer.
    pub fn abort(&self, id: i64) {
        // Nothing to cancel on a host that is gone.
        let _ = self.notify("abort", json!({ "id": id }));
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.inner.fail("the host was closed".into(), false);
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take() {
            unregister_pgid(pgid);
            kill_process_group(pgid);
        }
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// The answer to one request.
pub struct Reply {
    id: i64,
    answer: oneshot::Receiver<Result<Value, HostError>>,
    inner: Rc<Inner>,
    settled: bool,
}

impl Reply {
    /// The id to give [`Host::abort`].
    pub fn id(&self) -> i64 {
        self.id
    }
}

impl Future for Reply {
    type Output = Result<Value, HostError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        match Pin::new(&mut this.answer).poll(cx) {
            Poll::Ready(result) => {
                this.settled = true;
                Poll::Ready(result.unwrap_or_else(|_| Err(this.inner.gone_error())))
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for Reply {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        let unanswered = self
            .inner
            .state
            .borrow_mut()
            .pending
            .remove(&self.id)
            .is_some();
        if unanswered {
            // The host may be gone by now; then there is nothing to cancel.
            let _ = self.inner.queue(Frame::Notice {
                method: "abort".into(),
                params: json!({ "id": self.id }),
            });
        }
    }
}
