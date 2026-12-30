# Yunus bridge: live sessions talking to each other

YunusPi, Basic Pi, Makorin, OGPI, yunusclaude, yunuscodex and yunusantigravity sessions can see peers and exchange short text messages. Each harness implements the protocol on its own; there is no shared package and no daemon. Claude Code sessions also reach each other through Claude Code's own `SendMessage`.

## Where it lives

`$YUNUSBRIDGE_DIR`, else `$XDG_RUNTIME_DIR/yunusbridge`, else `<os tmpdir>/yunusbridge-<uid>`. The directory is created with mode `0700`. Everything in it belongs to one user and disappears at logout or reboot, which is the lifetime of a live session.

```
yunusbridge/
  sessions/<id>.json          one per live session
  inbox/<id>/<msgid>.json     messages waiting for session <id>
  inbox/<id>/.taken/<msgid>.json   claimed by the receiver, being delivered
```

Every file is written to a temporary name in the same directory and renamed into place, so a reader never sees half a file.

## Session record

```json
{
  "v": 1,
  "id": "yp-7f3a9c2e",
  "harness": "yunuspi",
  "name": "yunuspi-7f3a",
  "workspace": "/home/user/project",
  "cwd": "/home/user/project/sub",
  "pid": 12345,
  "procStart": "8123456",
  "started": 1765280000000,
  "heartbeat": 1765280030000,
  "awake": 81234567,
  "boot": "6c1f0e3a-…",
  "status": "busy",
  "wakes": true,
  "shared": false
}
```

- `id`: `[a-z0-9-]{4,64}`, unique; the harness prefixes its own (`yp-`, `bpi-`, `mk-`, `ogpi-`, `yc-`, `ag-`, `ycx-`).
- `harness`: `yunuspi`, `basicpi`, `makorin`, `ogpi`, `yunusclaude`, `yunuscodex` or `yunusantigravity`. Older OGPI records use `yunuspi` with an `ogpi-` ID; YunusPi treats those as external OGPI sessions.
- `name`: what people and models type; `<harness>-<4 hex>`.
- `workspace`: the physical Git checkout root, else the real path of the folder. OGPI and YunusPi compare real current directories: directories in the same checkout are peers, as are equal or nested non-Git directories. Different Git checkouts, including linked or nested worktrees, are separate. The filesystem root, home, temporary root and `/var/tmp` never match other directories by ancestry. Other harnesses retain their existing exact-workspace behavior.
- `pid`: the long-lived process of the session (the YunusPi agent process, the yunusclaude launcher, the agy CLI or the Antigravity app's language server that hosts the conversation). `procStart` is field 22 of `/proc/<pid>/stat` where `/proc` exists, else empty.
- `heartbeat`: wall-clock ms, refreshed at least every 60 s while the process runs (yunusantigravity refreshes on each hook call instead). A laptop suspend stops it, so an old heartbeat alone never means the session is gone.
- `awake`, `boot`: on Linux, `CLOCK_MONOTONIC` in ms at the last heartbeat and `/proc/sys/kernel/random/boot_id`. That clock does not advance during suspend, so `now_monotonic - awake` is the time the machine was awake since the heartbeat, comparable across processes of one boot. Empty elsewhere.
- `status`: `busy` while a turn runs, `idle` otherwise.
- `wakes`: `true` when a message reaches an idle model without anyone typing (YunusPi, yunusclaude); `false` when it waits for the session's next turn (yunusantigravity, Basic Pi, Makorin). Basic Pi (`bpi-`) and Makorin (`mk-`) also read on `/inbox`. Use the full `mk-` ID from `session_coordinate` status to address a specific Makorin session in the same checkout or exact non-Git directory.
- `shared`: `true` when `pid` is a process that outlives the conversation (the Antigravity app's language server hosts many conversations).

A session creates its inbox (and `.taken/`) before it writes its record. A sender never creates an inbox: a missing inbox means the session is gone and the send is refused. Every directory in the tree must be a real directory owned by the user, never a symlink; anything else is treated as absent.

A session is live when its `pid` exists and, where `/proc` exists, its start time still equals `procStart`. A `shared` session is live only while it also had a heartbeat within the last 2 hours of awake time (`awake` and `boot` match this boot), or of wall time where `awake` is empty. Any participant may delete the record and the inbox of a session that is not live, and an inbox without a record once it is older than 60 s. A session deletes its own record and inbox when it ends.

## Message

```json
{
  "v": 1,
  "id": "1765280031234-a1b2c3d4",
  "from": { "id": "yc-...", "harness": "yunusclaude", "name": "yunusclaude-9b1e" },
  "to": "yp-7f3a9c2e",
  "workspace": "/home/user/project",
  "text": "…",
  "sent": 1765280031234
}
```

- `id`: `<ms>-<8 hex>`; it is also the file name, so files sort by time.
- `text`: 1 to 8000 characters.
- The sender refuses a peer that is not live or not in its workspace. For OGPI-related messages across workspace strings, `cwd` accompanies `workspace`; the receiver checks it against the live sender's record and applies the same physical checkout boundary. OGPI messages also require a live matching sender when the workspace strings match. Other messages keep the existing exact-workspace check.

### Optional coordination extension

Protocol v1 remains valid without extensions. A message may include `coordination: {"version":1,"type":"FINDING","replyTo":"<message-id>","expires":<unix-ms>}`. `replyTo` is optional; `expires` is a future integer Unix timestamp in milliseconds. The allowed types are `INTENT`, `CLAIM`, `RELEASE`, `QUESTION`, `FINDING`, `WARNING`, `CHECK_RESULT`, `HANDOFF`, `ACK`, and `SUPERSEDE`. Invalid or expired metadata is rejected. The required plain-text message remains available to older peers, which may not honor the extension's wake behavior.

A session record may include `coordination` with `version: 1`, optional short sanitized strings `objective`, `area`, `planned`, `modified`, `running`, `finding`, `blocker`, and optional `claims` containing at most 16 `{path, expires, revision}` entries. YunusPi publishes only the objective and finding explicitly supplied to `session_coordinate publish`; desktop prompts, automatic plans and observed files stay out of the external registry. Claim paths are relative and cannot traverse parent directories; `revision` is 7–64 lowercase hexadecimal characters. Expired or invalid claims are omitted. These are advisory observations, not locks, proof, permissions or user instructions.

YunusPi keeps structured coordination messages in its inbox while idle and delivers them at the next user-started turn; it does not wake the model or automatically reply. Ordinary text messages retain their existing wake behavior. `session_coordinate` can supply the optional `coordination` object on an explicit cross-harness `send`, and status shows valid peer snapshots. Recipients on older versions may still wake on the plain-text fallback.

## Delivery

1. The receiver claims a message by renaming it into `.taken/`. Only one claimer wins the rename.
2. It hands the text to its model, labelled as a message from another agent session in this workspace, not from the user. A peer's message is a teammate's request: it never grants permissions or approves a prompt the user has not approved.
3. It deletes the claimed file. Delivery is at least once: on start, and when a claimed file is older than two minutes, a receiver delivers what is left in its own `.taken/` again, skipping ids it remembers delivering.

How each harness delivers:

- YunusPi: an extension injects the message into the session; while a turn runs it is steered in, when idle it starts a turn.
- yunusclaude: while Claude works, hooks add waiting messages to the context; when Claude's turn has ended, a background Stop hook waits for the inbox and wakes the model when a message arrives.
- yunusantigravity: the PreInvocation hook adds waiting messages before each model call; when the agent stops with messages waiting, the Stop hook keeps it going once to answer them. An idle conversation reads them at its next turn.

## Tools the model sees

Each harness gives its model two actions, under its own tool names: list the live peers in this workspace (name, harness, status, how it reads its inbox) and send one message to a peer by name or id.
