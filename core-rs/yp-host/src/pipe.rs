//! The three local tasks around the child: reader, writer and supervisor.

use std::process::ExitStatus;
use std::rc::Rc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::timeout;

use crate::frame::{Frame, parse, trim};
use crate::host::Inner;

/// How long after the process exits its last words may still arrive. A grandchild that kept
/// the pipe open must not keep the requests waiting.
const DRAIN: Duration = Duration::from_millis(500);
/// How long after the host closed its output we wait to learn how it ended.
const EXIT_WAIT: Duration = Duration::from_millis(200);

/// Reads lines until the host closes its output (`Ok`) or breaks the protocol (`Err`).
pub(crate) async fn read(
    inner: Rc<Inner>,
    stdout: ChildStdout,
    ended: oneshot::Sender<Result<(), String>>,
) {
    let _ = ended.send(read_lines(&inner, stdout).await);
}

async fn read_lines(inner: &Rc<Inner>, stdout: ChildStdout) -> Result<(), String> {
    let mut reader = BufReader::new(stdout);
    let mut line = Vec::new();
    // Dropping the set cancels host calls still running when the reader stops.
    let mut calls = JoinSet::new();
    loop {
        while calls.try_join_next().is_some() {}
        line.clear();
        let read = reader
            .read_until(b'\n', &mut line)
            .await
            .map_err(|error| format!("reading from the host failed: {error}"))?;
        if read == 0 {
            return Ok(());
        }
        let text = trim(&line);
        if text.is_empty() {
            continue;
        }
        let frame = parse(text).map_err(|error| {
            let shown = String::from_utf8_lossy(&text[..text.len().min(80)]).into_owned();
            format!("the host wrote a line that is not a frame: {error}: {shown}")
        })?;
        if inner.is_gone() {
            return Ok(());
        }
        match frame {
            Frame::Answer { id, result } => inner.settle(id, result),
            Frame::Notice { method, params } => inner.handler.notice(method, params),
            Frame::Request { id, method, params } => {
                let guard = Answer {
                    inner: inner.clone(),
                    id,
                    sent: false,
                };
                let call = inner.handler.request(method, params);
                calls.spawn_local(async move {
                    let result = call.await;
                    guard.send(result);
                });
            }
        }
    }
}

/// Makes sure a host request is answered once, even if its handler panics.
struct Answer {
    inner: Rc<Inner>,
    id: i64,
    sent: bool,
}

impl Answer {
    fn send(mut self, result: Result<Value, String>) {
        self.sent = true;
        self.inner.answer(self.id, result);
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        if !self.sent {
            let reason = "the core ended the request without an answer".to_string();
            self.inner.answer(self.id, Err(reason));
        }
    }
}

/// Writes the queued lines in order; ends when the queue closes (the host is gone or dropped).
pub(crate) async fn write(
    inner: Rc<Inner>,
    mut stdin: ChildStdin,
    mut lines: mpsc::UnboundedReceiver<Vec<u8>>,
) {
    while let Some(line) = lines.recv().await {
        if let Err(error) = stdin.write_all(&line).await {
            inner.fail(format!("writing to the host failed: {error}"), true);
            return;
        }
    }
}

/// Owns the child. When the host ends in any way, fails what waits and kills what is left.
pub(crate) async fn supervise(
    inner: Rc<Inner>,
    mut child: Child,
    mut reader_ended: oneshot::Receiver<Result<(), String>>,
    pipes: [AbortHandle; 2],
) {
    let reason = tokio::select! {
        status = child.wait() => {
            // What the host wrote just before it exited may still be in the pipe.
            let _ = timeout(DRAIN, &mut reader_ended).await;
            format!("the host exited ({})", describe(status))
        }
        ended = &mut reader_ended => match ended {
            Ok(Err(reason)) => reason,
            Ok(Ok(())) => match timeout(EXIT_WAIT, child.wait()).await {
                Ok(status) => format!("the host closed its output and exited ({})", describe(status)),
                Err(_) => "the host closed its output".to_string(),
            },
            Err(_) => "the reader of the host's output stopped".to_string(),
        },
    };
    inner.fail(reason, true);
    for pipe in pipes {
        pipe.abort();
    }
    // `child` is dropped here and kills the process if it still runs.
}

fn describe(status: std::io::Result<ExitStatus>) -> String {
    match status {
        Ok(status) => status.to_string(),
        Err(error) => format!("status unknown: {error}"),
    }
}
