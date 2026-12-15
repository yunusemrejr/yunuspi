# Extension host protocol

`yunuspi-core` (Rust) starts one Node process, the extension host, and talks to it over its standard input and output. The host loads `agent/extensions` with the JavaScript loader and `ExtensionRunner` unchanged and serves everything that stays in JavaScript:

- extensions: event handlers, tools, commands, flags, providers, `ctx.ui`
- the Guardian, which observes agent events before extensions do
- resources: skills, prompt templates, context files, and the system prompt built from them and from tool guidelines
- the input pipeline: extension commands, `input` handlers, prompt-template and `/skill:` expansion
- the model registry: built-in catalog, `models.json`, extension providers, credentials and OAuth refresh, and streaming for wire formats the core does not speak natively

The core owns the session file, the agent loop, retry, overflow and compaction rules, the built-in tools, native streaming (OpenAI completions, Codex responses) and the print and RPC front ends. It is the only writer of the session file.

## Starting

The core runs `node <runtime>/core-rs/host/extension-host.mjs`. `YUNUSPI_EXTENSION_HOST` overrides the script path and `YUNUSPI_NODE_BINARY` the Node binary. The host inherits the core's environment unchanged. Its standard error passes through to the core's.

`--no-extensions` starts no host; the core then uses its own system prompt, `models.json` and its four built-in tools, as in stage 3.

The first message is the core's `hello` request (below). The host answers once every extension has loaded. Extensions share state through `globalThis`, so all of them run in this one process.

## Framing

One JSON object per line, ending in LF only. Three kinds:

```
{"t":"req","id":7,"m":"<method>","p":{...}}     a request; the other side answers once
{"t":"res","id":7,"ok":true,"v":<value>}        the answer
{"t":"res","id":7,"ok":false,"e":"<message>"}
{"t":"note","m":"<method>","p":{...}}           a notice; no answer
```

Both sides send requests. Ids are per sender: the core counts 1, 2, 3; the host counts -1, -2, -3, so an answer always names whose request it was.

Each side applies notices in the order they arrive, before it handles any request that arrived after them. Requests are handled concurrently: a tool that runs for minutes does not hold up a dialog or a hook.

## Session state copy

Extensions read session state synchronously (`ctx.sessionManager.getBranch()`, `pi.getActiveTools()`, `ctx.model`, `ctx.isIdle()` ...). The host keeps a copy, fed by core notices:

| notice | payload | when |
|---|---|---|
| `session` | `{header, entries, leafId, file, id, name?}` | after `hello`, and after the core opens another session (new, resume, fork, switch) |
| `entry` | `{entry}` | each entry the core appends, before any request that follows it |
| `leaf` | `{leafId}` | the leaf moves without an append |
| `state` | any of `{model, thinkingLevel, activeTools, idle, pendingMessages, contextUsage, signalId}` | a value changes |

The core sends these before it calls any hook that could read them.

A write from an extension is applied to the copy at once and sent to the core as a request (`append_entry`, `set_session_name`, `set_label` ...). The host gives a new entry its id; the core sets its parent to the leaf at the moment it appends, writes it, and sends the `entry` notice, which replaces the provisional copy.

## Requests from the core

| method | params | answer |
|---|---|---|
| `hello` | `{protocol: 1, cwd, agentDir, mode: "rpc"\|"print"\|"json", hasUI, desktop, flags, options, sessionFile, version}`; `flags` holds extension flags only, `options` the resource and tool options of the command line: `noSkills, noPromptTemplates, noThemes, noContextFiles, offline, noTools, tools, excludeTools, extensions, mcpConfig, systemPrompt, appendSystemPrompt` | `{tools, commands, providers, flags, errors}` once extensions have loaded |
| `emit` | `{event}` for every event below | the combined result, per the rules of `ExtensionRunner` (table below) |
| `input` | `{text, images?, source, streamingBehavior?, requestId?}` | `{action: "handled"}` or `{action: "continue", text, images?, template?, skill?}`: commands run, `input` handlers chain, templates and `/skill:` expand, all as `AgentSession.prompt` does |
| `system_prompt` | `{tools: [names], reason}` | `{systemPrompt, options}` built by `buildSystemPrompt` with resources and tool guidelines |
| `before_agent_start` | `{prompt, images?, systemPrompt}` | `{messages?, systemPrompt?}` |
| `tool_prepare` | `{name, args}` | the prepared args (only for tools that declared `prepareArguments`) |
| `tool_execute` | `{toolCallId, name, args}` | the tool result `{content, details?, isError?, usage?, terminate?}`; progress comes as `tool_update` notices; the calls of one assistant message overlap unless the tool declares `executionMode: "sequential"`, which runs it alone after the calls before it |
| `models` | `{refresh?: bool}` | `{models, available, errors}`: the composed catalog the JavaScript core shows; `available` lists `{provider, id}` of the models with credentials |
| `auth` | `{provider, modelId}` | `{ok, apiKey?, headers?, baseUrl?, subscription?, error?}`; OAuth tokens are refreshed here; `subscription` is true when the provider is signed in with a flat-rate plan, and the core marks the cost of its native requests with it (responses of `stream` carry the host's own mark, which the core keeps); asked for every request, compaction summaries included |
| `stream` | `{model, context, options}` | the final assistant message; events come as `stream_event` notices with the request id; a compaction summary of such a model is one of these requests, without tools |
| `handlers` | `{event}` | `{has}`: whether any extension handles that event |
| `user_bash` | `{command, excludeFromContext, cwd}` | the first handler result, as `emitUserBash` |
| `shutdown` | `{reason}` | `{}` after `session_shutdown` handlers ran; the host then exits |

Notices from the core: `abort {id}` cancels a request in progress (its signal aborts); `ui_response {uiId, value?|confirmed?|cancelled?}` answers a dialog; `event {event}` for the two observe-only events (below).

### Events

`emit` carries every event of `ExtensionEvent` as the JavaScript core builds it, with the same fields. Functions and signals do not cross the pipe: a request's own abort (`abort {id}`) is the event's `signal`.

| events | how the core uses the answer |
|---|---|
| `tool_call` | `{block, reason, terminate, input}`: `input` is the args after handlers changed them; blocked means the tool does not run |
| `tool_result` | `{content?, details?, isError?, usage?}` replaces those fields |
| `context` | `{messages}` replace the request's messages |
| `before_provider_request` | `{payload}` replaces the request body |
| `before_provider_headers` | `{headers}` replace the headers (`null` removes one) |
| `message_end` | `{message?}`: the core forwards every finished message, with `requestedModel` for a response; a replacement message is not applied yet |
| `session_before_switch`, `_fork`, `_compact`, `_tree` | `{cancel?, ...}` as in JavaScript. The core sends `session_before_switch` (`reason: "new"`) before a `new_session` command and `session_before_compact` with `{preparation, customInstructions, reason, willRetry}` before every compaction, after asking the host with `handlers {event}` (answer `{has}`) whether any extension listens; the host adds `branchEntries` from its own copy of the session, so the branch is not sent again. `session_before_compact` may also answer `{compaction: {summary, firstKeptEntryId, tokensBefore, usage?, details?}}` to supply the summary, and `{preparation: {messagesToSummarize?, turnPrefixMessages?}}` when a handler changed those lists (the host sends them only then) |
| `session_compact`, `session_compact_failed`, `session_abort` | observed: after a compaction `{compactionEntry, fromExtension, reason, willRetry}`; after one that failed or was stopped `{reason, aborted, errorMessage?, willRetry, fromExtension}`; after an `abort` `{reason}` |
| `pi_provider_recovery` | `{decision?, modelChanged}` |
| every other event | ignored; the core still waits for the answer, so handlers finish in order, as they do in JavaScript |

`message_update` and `tool_execution_update` are sent as `event` notices: the stream does not wait for them. They stay in order with everything else on the pipe.

Handler failures follow the JavaScript core: a handler that throws is reported as `extension_error` and skipped, and the other handlers still run. If the host has exited or a hook request fails as a whole, the core does not run the tool, ends the run with an error, and in RPC mode reports it; it does not continue without the safety checks.

## Requests from the host

| method | params | answer |
|---|---|---|
| `append_entry` | `{entry}` (custom, label, session info) | `{}` after it is written |
| `send_message` | `{message, deliverAs?: "steer"\|"followUp"\|"nextTurn", triggerTurn?, deliveryId?}` | `{}` once queued |
| `send_user_message` | `{content, deliverAs?, authored?, userText?}` | `{}` once queued |
| `set_model` | `{provider, modelId}` | `{ok}`; a run in progress answers its next request with the new model and the thinking level the model allows |
| `set_thinking_level` | `{level}` | `{}` |
| `set_active_tools` | `{names, basePrompt?}` | `{}`. The host sends the base prompt it built for the selection. The core applies both together when the set changes and every name matches. It requests a rebuild for a filtered selection or a names-only change. |
| `tools_changed` | `{tools, names?, basePrompt?}` | `{}`. Registration carries the selected names and matching guidelines, including when a tool keeps its name. |
| `abort` | `{}` | `{}` |
| `compact` | `{customInstructions?}` | the compaction result |
| `new_session` / `fork` / `switch_session` / `navigate_tree` | as `commandContextActions` | `{cancelled}` |
| `ui` | `{method, ...}` exactly the `extension_ui_request` fields of `modes/rpc` | the `extension_ui_response` (dialogs) or `{}` |
| `can_deliver` | `{deliveryId}` | never sent: the host answers delivery questions itself, see below |

Notices from the host: `tool_update {toolCallId, partial}`, `stream_event {id, event}`, `ui_closed {uiId}` (the core writes `extension_ui_closed` when `PI_DESKTOP_SESSION=1`), `extension_error {extensionPath, event, error}` (the core writes it to RPC output as today), `shutdown_requested {}`.

### Delivery callbacks

`pi.sendMessage` options can hold `canDeliver`, `onAccepted` and `commitDelivery` functions. The host keeps them under a `deliveryId`. Before the core delivers a held message it sends `emit` with `{type: "delivery_check", deliveryId}`; the host answers `{deliver: bool}` from `canDeliver`, and calls `onAccepted`/`commitDelivery` when the core's `entry` notice for that message arrives.

## Dialogs

`ctx.ui` in the host builds the same `extension_ui_request` objects as `modes/rpc/rpc-mode.js` and sends them as `ui` requests; the core writes them to its RPC output unchanged and routes the matching `extension_ui_response` back. Timeouts and abort stay in the host, as today. In print and JSON mode `hasUI` is false and the host uses the no-op context, so no dialog crosses the pipe.

## Versions

`hello` carries the core version; the host refuses a core whose protocol number it does not know (`"protocol": 1`).
