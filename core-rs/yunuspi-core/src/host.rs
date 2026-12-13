//! The extension host: a Node process this core starts and talks to (`docs/EXTENSION-HOST.md`).
//!
//! Everything here runs on the core's `LocalSet`. This piece starts the host, says `hello` and
//! says `shutdown`; the host's notices queue for the pieces that act on them.

use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::{Rc, Weak};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use yp_host::{Handler, Host, Launch, LocalFuture};

use crate::args::{Args, Mode};
use crate::port::HostPort;
use crate::session::{Session, ToolRoutes};

/// How long extensions may take to load before the start fails.
const HELLO_WAIT: Duration = Duration::from_secs(60);
/// How long the host may take to run its `session_shutdown` handlers.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(5);
/// The version of the pipe protocol this core speaks.
const PROTOCOL: u32 = 1;

/// A call from the host that the session acts on, in the order it arrived.
pub enum Incoming {
    /// A notice the session or the front end may act on.
    Notice { method: String, params: Value },
    Request {
        method: String,
        params: Value,
        reply: oneshot::Sender<Result<Value, String>>,
    },
}

/// What the handler learns that the session reads.
struct Shared {
    /// Set before our own `shutdown`, so the host ending afterwards is not a death.
    closing: Cell<bool>,
    death: RefCell<Option<String>>,
}

struct HostHandler {
    /// For the pieces that answer a host request by asking the host something.
    host: RefCell<Weak<Host>>,
    incoming: mpsc::UnboundedSender<Incoming>,
    shared: Rc<Shared>,
    /// Where `tool_update` notices go: straight to the call that is running.
    routes: ToolRoutes,
    /// Where `stream_event` notices go.
    port: HostPort,
}

impl Handler for HostHandler {
    fn request(&self, method: String, params: Value) -> LocalFuture<Result<Value, String>> {
        // Queued now, so the session handles requests and notices in the order they arrived.
        let (reply, answer) = oneshot::channel();
        let queued = self.incoming.send(Incoming::Request {
            method,
            params,
            reply,
        });
        Box::pin(async move {
            queued.map_err(|_| "The session has ended".to_owned())?;
            answer
                .await
                .unwrap_or_else(|_| Err("The session has ended".to_owned()))
        })
    }

    fn notice(&self, method: String, params: Value) {
        if method == "tool_update" {
            return self.routes.deliver(&params);
        }
        if method == "stream_event" {
            return self.port.deliver_stream(&params);
        }
        // The receiver lives as long as the link, which outlives the host's pipe.
        let _ = self.incoming.send(Incoming::Notice { method, params });
    }

    fn gone(&self, reason: &str) {
        if !self.shared.closing.get() {
            eprintln!("The extension host stopped: {reason}");
            *self.shared.death.borrow_mut() = Some(reason.to_owned());
        }
    }
}

/// A running host and what it answered to `hello`.
pub struct Link {
    host: Rc<Host>,
    shared: Rc<Shared>,
    /// `{tools, commands, providers, flags, errors}`, as the host sent it.
    hello: Value,
    incoming: RefCell<Option<mpsc::UnboundedReceiver<Incoming>>>,
}

impl Link {
    /// The host itself, for the task behind the [`HostPort`].
    pub fn handle(&self) -> Rc<Host> {
        self.host.clone()
    }

    /// What the host sends, for the one task that acts on it.
    pub fn take_incoming(&self) -> Option<mpsc::UnboundedReceiver<Incoming>> {
        self.incoming.borrow_mut().take()
    }

    /// The tools the extensions registered, as the host described them.
    pub fn tools(&self) -> &[Value] {
        self.hello["tools"].as_array().map_or(&[], Vec::as_slice)
    }

    /// Why the host died, if it did before our `shutdown`.
    #[expect(dead_code, reason = "the host-death piece reads this")]
    pub fn death(&self) -> Option<String> {
        self.shared.death.borrow().clone()
    }

    /// Lets extensions run their `session_shutdown` handlers. The host is killed when the link
    /// is dropped, so a host that stays silent only costs the wait. The request goes through
    /// `port`, behind the notices queued before it.
    pub async fn shutdown(&self, port: &HostPort) {
        self.shared.closing.set(true);
        let reply = port.request("shutdown", json!({ "reason": "quit" }));
        match timeout(SHUTDOWN_WAIT, reply).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => eprintln!("The extension host did not shut down cleanly: {error}"),
            Err(_) => eprintln!(
                "The extension host did not shut down within {} s; stopping it",
                SHUTDOWN_WAIT.as_secs()
            ),
        }
    }
}

/// Where the host script is when `YUNUSPI_EXTENSION_HOST` does not say: next to an installed
/// `runtime/rust/yunuspi-core`, or beside the `target/<profile>/` of a build.
fn default_script() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    let dir = exe.parent().map(PathBuf::from).unwrap_or_default();
    let installed = dir.join("../core-rs/host/extension-host.mjs");
    let built = dir.join("../../host/extension-host.mjs");
    if built.is_file() && !installed.is_file() {
        built
    } else {
        installed
    }
}

/// The `hello` request: where and how the session runs, and every flag the line carried.
fn hello(args: &Args, session: &Session) -> Value {
    let host = &args.host;
    let mut options = Map::new();
    for (name, on) in [
        ("noSkills", host.no_skills),
        ("noPromptTemplates", host.no_prompt_templates),
        ("noThemes", host.no_themes),
        ("noContextFiles", host.no_context_files),
        ("offline", host.offline),
        ("noTools", host.no_tools),
    ] {
        options.insert(name.to_owned(), on.into());
    }
    options.insert("tools".to_owned(), json!(host.tools));
    options.insert("excludeTools".to_owned(), json!(host.exclude_tools));
    options.insert("extensions".to_owned(), json!(host.extensions));
    options.insert("mcpConfig".to_owned(), json!(host.mcp_config));
    options.insert("systemPrompt".to_owned(), json!(host.system_prompt));
    // A list, as the resource loader takes it; none given is null, which lets it look for APPEND_SYSTEM.md.
    options.insert(
        "appendSystemPrompt".to_owned(),
        if host.append_system_prompt.is_empty() {
            Value::Null
        } else {
            json!(host.append_system_prompt)
        },
    );
    json!({
        "protocol": PROTOCOL,
        "cwd": session.cwd(),
        "agentDir": session.agent_dir(),
        "mode": match args.mode {
            Mode::Rpc => "rpc",
            Mode::Text => "print",
            Mode::Json => "json",
        },
        "hasUI": args.mode == Mode::Rpc,
        "desktop": std::env::var("PI_DESKTOP_SESSION").is_ok_and(|value| value == "1"),
        "flags": host.flags,
        "options": options,
        "sessionFile": session.file(),
        "version": env!("CARGO_PKG_VERSION"),
    })
}

/// Starts the host and waits for it to load the extensions. Needs a `LocalSet`.
pub async fn start(args: &Args, session: &Session) -> Result<Rc<Link>, String> {
    let launch = Launch::from_env(default_script());
    if !launch.script.is_file() {
        return Err(format!(
            "The extension host script {} does not exist. Set YUNUSPI_EXTENSION_HOST to it, or pass --no-extensions to run without extensions and their command-safety checks.",
            launch.script.display()
        ));
    }
    let (send, receive) = mpsc::unbounded_channel();
    let shared = Rc::new(Shared {
        closing: Cell::new(false),
        death: RefCell::new(None),
    });
    let handler = Rc::new(HostHandler {
        host: RefCell::new(Weak::new()),
        incoming: send,
        shared: shared.clone(),
        routes: session.tool_routes(),
        port: session.port(),
    });
    let host = Rc::new(Host::spawn(&launch, handler.clone()).map_err(|error| error.to_string())?);
    *handler.host.borrow_mut() = Rc::downgrade(&host);
    let reply = host.request("hello", hello(args, session));
    let answer = match timeout(HELLO_WAIT, reply).await {
        Ok(Ok(answer)) if answer.is_object() => answer,
        Ok(Ok(other)) => {
            return Err(format!(
                "The extension host answered hello with {other}, not an object"
            ));
        }
        Ok(Err(error)) => return Err(format!("The extension host failed to start: {error}")),
        Err(_) => {
            return Err(format!(
                "The extension host did not answer hello within {} s",
                HELLO_WAIT.as_secs()
            ));
        }
    };
    Ok(Rc::new(Link {
        host,
        shared,
        hello: answer,
        incoming: RefCell::new(Some(receive)),
    }))
}
