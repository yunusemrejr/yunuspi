# Rust core

The agent core moves from JavaScript to Rust. Extensions stay in TypeScript and run on Node.

The JavaScript core in `core/` serves every install until stage 5. A stage counts as done when its gate passes on Linux, macOS and Windows.

## Processes

```
desktop / CLI  <-- JSONL RPC -->  yunuspi-core (Rust)  <-- JSONL -->  extension host (Node)
```

`yunuspi-core` owns the session file, the agent loop, model streaming, the built-in tools, and the print and RPC front ends. There is no Rust terminal UI: the front ends are the desktop app and the command line.

The extension host loads `agent/extensions` as it is today. The core starts one per session.

## Extension calls that read host state synchronously

Extensions call `sessionManager.getBranch()`, `getEntries()`, `pi.getActiveTools()`, `pi.getThinkingLevel()` and `pi.appendEntry()` and expect an answer on the same stack.

The host therefore keeps a copy of that state:

- The core sends every new entry and setting change to the host before it calls any hook that could read it.
- Reads are served from the copy.
- A write from an extension is applied to the copy at once and sent to the core on the same ordered pipe. The core is the only writer of the session file.

Hooks that can block or rewrite (`tool_call`, `context`, `before_provider_request`, `tool_result`, `input`) are request and reply. If the host dies or a `tool_call` hook fails, the tool does not run.

The libraries extensions import (`@yunuspi/ai`, `@yunuspi/agent-core`, `@yunuspi/tui`, `@yunuspi/coding-agent`) remain as a JavaScript package used only inside the host.

## Compatibility

- Session files: version 3 JSONL, nine entry types, mode 0600, append with rollback of a partial line. Old sessions open unchanged, and the JavaScript core opens sessions written by Rust.
- RPC: the commands and events in `core/coding-agent/src/modes/rpc/`, split on LF only.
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
- the transient provider wordings that are retried, and the two that ask for compaction (`tests/provider-error-retry.test.mjs`)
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
| 5 | launchers and installer use the Rust binary; the JavaScript core is deleted | clean install and upgrade on all three systems |

Stage 3 is done: the desktop app completes a prompt with a read call on `yunuspi-core`. `node core-rs/tests/desktop-gate.mjs` repeats that check on a private X display with a fake model server, pointing `YUNUSPI_NODE_BINARY` at a shim, so the app needs no change. `yp-agent`, `yp-policy` and the binary are compared with the JavaScript core in `core-rs/tests/`.

The binary starts only with `--no-extensions`, because the command safety gates are extensions, and no launcher uses it. Everyday use still needs:

- extensions (safety checks, slash commands, skills, subagents): stage 4
- the built-in model catalog, account sign-in refresh and Auto (models come from `models.json` only; Codex has not run end to end)
- the guardian, `!command` keys, project settings and saved trust, cost figures, summary usage receipts and HTML export
- closing a session that still has queued messages (refused today)

The remaining providers move between stages 4 and 5. Until then a model on one of them keeps the install on the JavaScript core.

Anthropic's subscription is not used in YunusPi (owner's decision), and the Anthropic messages format is not ported; Kimi Coding and MiniMax speak it and stay on the JavaScript core. Stage 2 also lacks the Codex WebSocket transport and zstd request compression, constrained sampling and grammar tools, hosted-tool metering, and the payload and response callbacks. Retry and overflow classification, host failover, provider speeds, model aliases and the shared cooldown belong to the layers above and come with stage 3.

## Building

Installs are made from source, so from stage 5 an install needs a Rust toolchain.
