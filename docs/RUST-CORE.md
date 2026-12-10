# Rust core

The agent core moves from JavaScript to Rust. Extensions stay in TypeScript and run on Node.

An install with a Rust toolchain runs `yunuspi-core` for the command line (`-p`, `--mode`) and for every desktop session. The JavaScript core in `core/` stays installed: the extension host is built on it, and `YUNUSPI_CORE=js` runs it instead. A stage counts as done when its gate passes on Linux, macOS and Windows.

## Processes

```
desktop / CLI  <-- JSONL RPC -->  yunuspi-core (Rust)  <-- JSONL -->  extension host (Node)
```

`yunuspi-core` owns the session file, the agent loop, model streaming, the built-in tools, and the print and RPC front ends. There is no Rust terminal UI: the front ends are the desktop app and the command line.

The extension host (`core-rs/host/`) loads `agent/extensions` as it is today. The core starts one per session; `--no-extensions` starts none. The protocol between them is in [EXTENSION-HOST.md](EXTENSION-HOST.md).

## Extension calls that read host state synchronously

Extensions call `sessionManager.getBranch()`, `getEntries()`, `pi.getActiveTools()`, `pi.getThinkingLevel()` and `pi.appendEntry()` and expect an answer on the same stack.

The host therefore keeps a copy of that state:

- The core sends every new entry and setting change to the host before it calls any hook that could read it.
- Reads are served from the copy.
- A write from an extension is applied to the copy at once and sent to the core on the same ordered pipe. The core is the only writer of the session file.

Hooks that can block or rewrite (`tool_call`, `context`, `before_provider_request`, `tool_result`, `input`) are request and reply. A handler that throws is reported and skipped, as in the JavaScript core. If the host has exited or a hook request fails as a whole, the tool does not run and the run ends with an error.

The libraries extensions import (`@yunuspi/ai`, `@yunuspi/agent-core`, `@yunuspi/tui`, `@yunuspi/coding-agent`) remain as a JavaScript package used only inside the host.

## Compatibility

- Session files: version 3 JSONL, nine entry types, mode 0600, append with rollback of a partial line. Old sessions open unchanged, and the JavaScript core opens sessions written by Rust.
- RPC: the commands and events in `core/coding-agent/src/modes/rpc/`, split on LF only.
- Queued messages the desktop app sent through `prompt` are saved when it closes a session (`clear_queue` with a `recoveryId`), in `<session folder>/.queue-recovery/` as the JavaScript core writes them; a saved message sent again (`recoveryMessageId`) is delivered once.
- Command-line flags, `PI_CODING_AGENT_DIR`, settings and credential files.

## Behaviour to keep

The taste agent and its verdicts, child-result inspection, the done checks, bearings and slow-command memory are extensions. They run unchanged in the host, and stage 4 passes only with their tests green.

These live in the core and move to Rust, each with a test:

- the working notes sent in every session (`core/coding-agent/src/core/working-notes.js`)
- the system prompt carried into turns the harness starts itself, so the provider cache holds
- `tool-start-v1` written before a tool runs, parallel results saved as each finishes, the first user message saved at once, and a clear result for a call cut off by a crash
- OpenRouter host failover, provider speeds, rate-limit waits and the model-id aliases
- dialogs that close on timeout (`extension_ui_closed`) and the approval wait in session metrics
- messages delivered during a run reaching the next request of that run
- the active tools, the system prompt, the model and the thinking level read at every request of a run, so a tool an extension activates, or a model it selects, is used from the next request
- within one assistant message, `bash`, `write`, `edit` and `powershell` run alone and in the order given, while the read-only built-ins (`read`, `grep`, `find`, `ls`) and extension tools overlap; an extension tool that declares `executionMode: "sequential"` runs alone too
- the transient provider wordings that are retried, and the two that ask for compaction (`tests/provider-error-retry.test.mjs`)
- a later failure in a run gets the full retry budget again; a lost connection keeps retrying for about four and a half minutes (`retry.networkMaxRetries`, default 12) and says so; a cut stream retries the same request without keeping the partial answer
- a failure waiting cannot fix (payment, credits, a refused key, a missing model, a rate limit retries did not clear) moves the same message to another model with credentials that is not cooling, fits the context and, for account faults, sits on another provider; at most three switches a run, each with one notice, and the desktop keeps the turn open meanwhile (`core-rs/session/fallback.rs`, `core-rs/tests/core-retry-fallback.test.mjs`)
- searches ignoring the user's ripgrep config (`rg --no-config`)

This list is a start. Before a module is replaced, its git history and tests are read, and every behaviour found there gets a Rust test.

## Crates

All under `core-rs/`.

| Crate | Holds |
|---|---|
| `yp-protocol` | message, session entry and RPC types |
| `yp-session` | the session store |
| `yp-ai` | model streaming |
| `yp-tools` | read, write, edit, bash, powershell, grep, find, ls |
| `yp-agent` | the agent loop, queues, tool argument validation |
| `yp-policy` | retry, overflow, backoff and compaction rules |
| `yp-host` | the extension host bridge |
| `yunuspi-core` | the binary: print and RPC modes |

## Stages

| Stage | Work | Gate |
|---|---|---|
| 1 | `yp-protocol`, `yp-session` | every session file on a real install reads and re-serialises to the same JSON; appended files open in the JavaScript core |
| 2 | `yp-ai`: OpenAI completions, Codex responses, Anthropic messages | recorded provider streams give the same messages, tool calls and usage as the JavaScript core |
| 3 | `yp-tools`, `yp-agent`, `yunuspi-core` | the desktop app completes a prompt with tool calls against the Rust binary |
| 4 | `yp-host` and the extension host | the extension tests that go through the core pass, command safety first |
| 5 | launchers and installer use the Rust binary; the JavaScript core stays as the host's library and the `YUNUSPI_CORE=js` rollback | clean install and upgrade on all three systems |

Stage 3 is done: the desktop app completes a prompt with a read call on `yunuspi-core`. `node core-rs/tests/desktop-gate.mjs` repeats that check on a private X display with a fake model server, pointing `YUNUSPI_NODE_BINARY` at a shim, so the app needs no change. `yp-agent`, `yp-policy` and the binary are compared with the JavaScript core in `core-rs/tests/`.

Stage 4 is done when the real `agent/extensions` run through the core: they load without errors, the command safety extensions block what they block on the JavaScript core, extension tools, commands, prompt templates and skills work in print and RPC mode, dialogs reach the desktop, and a subagent child runs on the Rust core. `core-rs/tests/core-host*.test.mjs` and `extension-host.test.mjs` hold the protocol tests. The model catalog, keys and sign-in refresh come from the host, and wire formats `yp-ai` does not speak (Anthropic messages for Kimi Coding and MiniMax, Google, Responses) stream through it, so every configured provider works on the Rust core.

Still on the JavaScript core only: extensions that open, fork, switch or navigate sessions themselves (none of the bundled extensions does).

HTML export (`--export <session.jsonl> [page.html]` and the `export_html` command) is served by `yp-export`. The template, its two stylesheets and scripts and the two bundled libraries stay in `core/coding-agent/src/core/export-html/` and are compiled into the binary with `include_str!` (the installer copies `core/` beside `core-rs/`, so the relative path resolves in the checkout and in the install; a rebuild picks up a change). Redaction (`redact.rs`), JSON number and key order (`json.rs`), the file write (`write.rs`) and both built-in themes and `<agent>/themes/<name>.json` (`theme.rs`) follow the JavaScript core, and `core-rs/tests/export-parity.test.mjs` compares the pages byte for byte. What differs: a project's `.pi/settings.json` theme is not read (the Rust core reads the global settings only), themes registered by extensions are not available, a lone surrogate in a session file exports as U+FFFD, and, as in the JavaScript core, custom tools are not pre-rendered (the template renders them).

Anthropic's subscription is not used in YunusPi (owner's decision). Stage 2 also lacks the Codex WebSocket transport and zstd request compression, constrained sampling and grammar tools, hosted-tool metering, and the payload and response callbacks. Retry and overflow classification, host failover, provider speeds, model aliases and the shared cooldown belong to the layers above and come with stage 3.

## Building

Installs are made from source. With `--install-deps` the installer builds the binary with `cargo build --release --locked` into `<agent>/runtime/rust/yunuspi-core` (`.exe` on Windows), using the toolchain pinned in `core-rs/rust-toolchain.toml` and a dependency cache under the user cache folder. Without cargo the install completes on the JavaScript core and prints how to install Rust with rustup.

A launch picks its core from `YUNUSPI_CORE` (`rust` or `js`), else from `<agent>/runtime/default-core`, which the installer writes as `rust` only when it built the binary, else `js`. The Rust core serves print mode, `--mode` and the desktop's session workers; `--version`, `--help` and opening the desktop go through the JavaScript CLI. A chosen Rust core whose binary is missing prints one line and runs the JavaScript core. `YUNUSPI_EXTENSION_HOST` and `YUNUSPI_NODE_BINARY` override the host script and the Node binary.
