# Session log

Every session writes a compressed log of what happened in it: each model call, tool call, decision, harness message, slow hook and error, with timings, sizes and costs. It is the first place to look when a session was slow, expensive, stuck or wrong.

The transcript holds the conversation. The session log holds the facts around it, in a form small enough to keep for weeks and safe enough to read without care: it never stores prompts, file contents, commands or arguments.

## Where it is

```
<agent dir>/logs/health/<session id>-<segment>.jsonl.gz
```

`<agent dir>` is `~/.pi/agent` unless `PI_CODING_AGENT_DIR` says otherwise. One line is one event, gzip-compressed JSON. A session that restarts or is resumed adds a segment. A subagent is a session of its own and writes its own file.

The desktop app keeps a separate plain-text `diagnostics.log` for the window itself (crashes, hangs, failed loads). A hang or a lost renderer is logged with the renderer's memory, free memory, swap and load at that moment.

## Reading it

```bash
node ~/.pi/agent/scripts/read-health-log.mjs                    # event counts of the latest session
node ~/.pi/agent/scripts/read-health-log.mjs 3f2a --summary     # where the time, money and errors went
node ~/.pi/agent/scripts/read-health-log.mjs 3f2a --timeline    # one line per event, oldest first
node ~/.pi/agent/scripts/read-health-log.mjs 3f2a --timeline --all   # including the frequent kinds
node ~/.pi/agent/scripts/read-health-log.mjs 3f2a --events      # the raw events, one JSON object per line
```

The first argument is any part of a session id; without it the newest session is read.

`--summary` answers the usual questions in one screen: wall time and how it splits between model calls, tools and waiting; calls, tokens, cache share and cost per model; the slowest tools and hooks; every error with its count; decisions per site; quiet stretches of 45 seconds or more.

## What an event looks like

```json
{"v":2,"t":"2026-12-09T10:40:36.512Z","kind":"inference.end","provider":"deepseek","model":"deepseek-flash","outcome":"toolUse","inputTokens":2912,"outputTokens":418,"cacheRead":265472,"costUsd":0.00119,"costSource":"estimate","costComplete":true,"waitMs":812,"durationMs":6240}
```

`v` is the format version, `t` the time in UTC, `kind` the event. Everything else belongs to the kind.

| Kind | When | Main fields |
|---|---|---|
| `session.start`, `session.end` | A session or segment begins and ends | `mode`, `core` (rust or js), `node`, `platform`, `provider`, `model`, `thinking`, `child` |
| `user.message` | The user sends a message | `chars` |
| `inference.end` | A model call finishes, fails or is aborted | `provider`, `model`, `outcome`, token counts, `cacheRead`, `cacheWrite`, `costUsd`, `costSource`, `costComplete`, `waitMs` (to the first output), `durationMs`, `error` |
| `tool.call`, `tool.result` | A tool starts and returns | `tool`, `chars`, `durationMs`, `isError`, `error` |
| `notice` | The harness adds a message to the conversation (a checkpoint, a gate refusal, a reminder) | `type`, `chars`, `shown` |
| `goal.state` | A goal starts, changes status, settles a criterion or stalls | `status`, `from`, `criteria`, `settled`, `nudges`, `stalls`, `activeMs` |
| `ml.jev.used`, `ml.jev.skipped` | The decision model answers or is skipped | `site`, `route`, `durationMs`, `cached`, `answers` (what each question came to), `reason` |
| `hook.slow`, `hook.error` | An extension hook took 250 ms or more, or threw | `hook`, `owner`, `durationMs` |
| `model.change`, `thinking.change` | The model or the reasoning effort changes | `provider`, `model`, `from`, `to`, `source` |
| `ml.memory.embed-stopped` | The memory index embedding was stopped | `count`, `reason` (timeout or shutdown), `durationMs` |
| `compaction` | The conversation is folded | `reason`, `tokensBefore` |
| `proc` | The process stalled or its memory moved | `rssMb`, `heapMb`, `lagMs` (how long the event loop was blocked) |

Extensions add kinds of their own through the same sink (`ml.*` for the small models, `skill.*`, subagent stages, effort changes). The reader lists whatever it finds.

## What is kept and what is not

An event keeps numbers, booleans and short labels (a tool name, a model id, a reason code). Free text is kept only under `error` and `detail`, cut to 300 characters, with credentials redacted and paths reduced to their last part (`[path]/run.sh`). A field whose name looks like a credential (`password`, `token`, `apiKey`) is dropped whatever it holds, and so is any value that looks like a key or a hash.

Files older than 45 days are removed, and so are near-empty ones (a session that was opened and closed) after 2 days. The check runs at most once a day, when a session starts.

## Adding an event

An extension records through the shared sink and does not open the file itself:

```ts
import { sessionObservability } from './lib/session-observability.ts';

sessionObservability()[Symbol.for('yunus-pi.health.v1')]?.('queue.drain', { waiting: 3, durationMs: 41, reason: 'idle' });
```

Use a short dotted kind, camelCase field names, numbers for anything measurable and a fixed set of labels for anything else. Put prose only in `error` or `detail`. The writer never blocks the session: when the disk is slow it counts what it had to drop and says so in a `log.loss` event.

See also [session metrics](SESSION-METRICS.md) for the figures shown in the app and [cost accounting](COST-ACCOUNTING.md) for how `costUsd` is computed.
