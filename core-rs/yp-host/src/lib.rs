//! The pipe to the extension host, a Node process the core starts and talks to in JSON lines
//! (`docs/EXTENSION-HOST.md`).
//!
//! [`Host::spawn`] must run inside a `tokio::task::LocalSet` on a current-thread runtime:
//! the reader, the writer and the handler's futures are local tasks.

mod frame;
mod host;
mod pipe;

pub use host::{Handler, Host, HostError, Launch, LocalFuture, Reply, kill_running_hosts};
