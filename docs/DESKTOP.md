# YunusPi desktop

YunusPi now opens an Electron workspace. The rat, conversation and composer stay central; tool output and diagnostics expand when needed. Linux is the supported desktop target. The renderer follows the system’s light or dark appearance and reduced-motion preference.

After [installation](INSTALL.md), open **YunusPi** from the Linux application launcher, or run `yunuspi` in a terminal. `yunuspi --gui` explicitly opens the desktop. A positional prompt in an interactive terminal opens as a draft. Automation continues to use `yunuspi --print "task"` or `yunuspi --mode rpc`; neither needs a graphical session.

For development in the public checkout:

```sh
npm ci --ignore-scripts
npm run build:core
npm run setup:desktop
npm start
```

The explicit setup downloads the exact Electron version in the lockfile and verifies its upstream distribution checksum. npm lifecycle scripts remain disabled. Offline installation reuses the matching Electron distribution already installed in the source checkout. Never add `--no-sandbox` to a normal launcher.

## Layout

The window is a field of crust gold (black cherry in the dark appearance) with the conversation laid on it as a sheet. Each request you send cuts a numbered slice: its number and your words head the slice, and the agent’s work, notices and answer sit under it. A rail of those numbers at the right edge of the sheet jumps to any slice of a long session, and the top bar names the slice in view. The dock under the sheet holds the composer, the model, a four-wedge thinking control and a small pie beside the token count that fills as the model’s context is used. The workbench drawer stands on the field next to the sheet. Colours keep one job each: blackberry is what you ask and press, crust is the agent’s own work, lilac is models and thinking, teal is files and saved routes, and green, red and amber only mean state.

## Projects and sessions

Open a project folder, then use **New session** or the plus beside its name. Multiple sessions can run in the same project or in different projects. Each conversation gets its own core worker, model selection, thinking level, draft and transcript. Switching sessions keeps running turns alive. Browsing saved conversations reads the existing session transcript without starting a worker. Model controls and submitted work start the harness only when needed. Workers that have accepted a task or restored a transcript stay resident until explicitly closed, because jobs or schedules may continue beyond a model turn. Only explicitly closing a session stops its worker. This also protects project schedules that may arm during startup. Up to eight resident workers are supported.

The sidebar lists each project with its number of sessions. A session row has two lines: the title, and under it when the session last changed; a mark in front shows its state. The top bar names the open project and session, and an empty window offers the most recent sessions to return to. **Settings** has its sections on the left and the chosen one on the right; **Models** holds the provider saved for each model and, for an OpenRouter model, its upstream (see [One provider for one model](MODEL-ROUTING.md#one-provider-for-one-model)). The composer shows the thinking level as a small meter beside the model.

Press **Ctrl K** (**⌘ K** on macOS) to find a session. Type words in any order to match project names and session titles. Use quotes for a phrase. For example, `project:"client app" is:working login` finds running sessions whose project matches “client app” and whose title or project also contains “login”. Search uses local metadata and leaves messages and drafts out of the index.

- `id:abc` matches the start of a session ID.
- `is:working`, `is:attention` and `is:finished` find active turns, sessions needing input and completed replies you haven't seen yet.
- `is:open` and `is:closed` filter by session state. Open **Archive** to search archived items.

Use **↓** and **↑** to browse matches. **Enter** selects the first match from the field or the focused row. **Escape** clears the search. Press it again to leave search without stopping a turn.

The session menu supports rename, close, archive, export and delete. Close stops the worker and retains the conversation. Archive also removes it from the usual list; the Archive view restores it. Delete requires confirmation and removes that desktop transcript and draft. Shared project memory and project files remain. Imported terminal sessions are copied under a new desktop identity; their original files are retained. A whole project can be archived from its row menu: it leaves the sidebar with all its sessions, its running sessions stop (after confirmation if one is working), and each session keeps its own state, so restoring the project from Archive brings back exactly what was there. Opening the project's folder again also restores it.

Same-project sessions use the existing canonical-checkout coordination layer. Root sessions publish a bounded, redacted initial objective, plans and recent writes. Peers receive advisory context at normal agent boundaries. Overlapping direct edits require a fresh read. These are not locks: shell tools, external editors and other writers can still race; use separate worktrees for conflicting changes. Sessions keep independent goals and never automatically merge instructions or wake idle model inference.

## Working in a conversation

Enter sends a request; Shift Enter inserts a line break. During a running turn, Enter steers it (the agent reads the message at its next step) and Alt Enter queues a follow-up for after the turn; the stop control remains available. The model and thinking controls use the existing core registry. Existing provider credentials are reused; Settings can add an API key through the locked harness credential store without exposing stored keys to the renderer. **Settings → Team** sets the model for the helper, legwork and advisor roles from the models your providers offer; "Same as the session" keeps a role on the session's model, and a change applies to subagents launched from then on. See [team](TEAM.md).

Closing a desktop session saves queued messages with their images. Open **Recovered messages** after reopening the session to review and send each message. The composer keeps its current draft.

Images can be chosen, dropped or pasted, up to six images and 10 MiB total. What the agent does between two things you read (its tool calls, the harness lines, the short lines it writes on the way) folds into one work block with a summary line, such as "ran 3 commands, edited 2 files, read 5 files" and how long it took; the answer stays outside. Open the block for its compact status rows, and expand a row for its bounded output or image results. One or two tool calls are shown as plain rows. Markdown code blocks and tables scroll within their own bounds. The composer stays fixed while the conversation scrolls. Reading older messages suspends automatic following; **Latest** returns to the bottom. History loads in pages with a byte budget, and larger previews point out truncation while the complete core transcript remains on disk.

The Workbench shows tool activity, the project, peer sessions, extension widgets and measured session usage. Commands and skills remain discoverable through the harness. RPC-aware extension selection, confirmation, input and editor dialogs appear as native HTML dialogs, with keyboard focus contained while open. Legacy terminal-only custom component factories are not rendered by the desktop; maintained session/subagent/background controls use their RPC alternatives.


An empty session offers **Set a goal** first; it puts `/goal ` in the composer. Typing `/` opens the command menu with `/goal` at the top: it is the one command a task needs, since a goal adopts the standards its work calls for. Other commands follow, then skills once two letters are typed. The shortcut commands for one standard (`/noslop`, `/nobug`, `/3d`, `/video`, `/anatomy`) are not listed; they still work when typed, and typing `/` and a letter after one lists an extension's own chainable commands that can join it under **Standards**. Arrow keys move, Enter or Tab inserts and Escape closes. Before a command is sent, it is checked against the session's real command list. A near miss opens "Did you mean …?", where Enter applies the correction and sends it. An unknown command, or a terminal-only one such as `/tree` or `/llama`, is explained and never sent to the model. `/new` and `/name` work here as in the terminal.

While you type a command, the composer marks each command token where it stands: a recognized command is tinted, a near miss gets an amber underline, and a token that matches no command (`/autonomy`) gets a red one. One line under the text says what Enter will do, for example "/3d + /video → one goal for your task", "Resumes the goal (2 of 6 criteria settled) with a fresh continuation budget", "This session has no goal to resume; nothing will start" or "Starts a new goal; it replaces the current one". A token that is not a command would reach the model as plain words, so the first Enter says so and the second sends as typed. The sent bubble keeps those marks and that reading.

The conversation shows what the harness does: extension notices (goal set, continuing, stalled, achieved, cost and effort notes) stay in the transcript instead of fading toasts; harness lines (Jev and Kev judgements with their caller, automatic effort changes or the decision to hold effort for the prompt cache, skill reads, Guardian verdicts) collapse into one quiet "Harness" row per run that expands to every line; a goal kickoff is a goal card; and the goal bar above the composer shows an unfinished goal (open, running, paused or stalled) with Resume or Retry, read from the saved transcript before the session's runtime starts.
## How YunusPi works

The **Architecture** button in the sidebar, `Ctrl+Shift+A`, `/architecture` or the link on the welcome screen opens a full-window map. The command is handled by the window and is never sent to the model.

- **The pie** shows the agent loop as the filling and every bundled extension as one scallop of the crust. Select a part for what it does and which files implement it, or use the chips to light one subsystem.
- **One ask** follows a single request through twelve steps. It plays by itself; the arrow keys step through it and Space pauses.
- **Layers** stacks the desktop and command-line front ends over the core packages they share.
- **Where it runs** draws the processes with one request travelling between them, and lists what differs between the Linux and Windows installs.

The content lives in `desktop/renderer/architecture/map-data.mjs`. `tests/architecture-map.test.mjs` fails when an extension is missing from the map or a named file no longer exists. With reduced motion turned on, nothing moves and the request trip is written out as a list.

## Data and updates

The desktop keeps a short log of its own trouble in `diagnostics.log` in the user-data folder: each start with the Electron and Node versions, uncaught errors, a window that stops responding, a renderer that exits and renderer errors. Keys, tokens and the home folder are removed before a line is written, and the file is rotated once at 512 KiB.

The desktop workspace lives in Electron’s user-data folder (normally `~/.config/YunusPi` on Linux). **Settings → Workspace data → Open folder** opens the actual location. `workspace.json` stores project/session metadata; `transcripts/<session-id>/` holds core JSONL. Atomic metadata commits, coalesced draft writes and recoverable deletion protect against interrupted saves. Failed saves keep the draft in memory and report the error. Quit stops workers and flushes pending drafts.

Global harness credentials, tools, skills and existing state remain in `~/.pi/agent`. Project notes and source-linked vector indexes keep their existing owners and SQLite transaction/WAL behavior. The desktop does not create a competing memory database. Rebuildable vector indexes are retrieval aids, not authoritative session history.

Quit the desktop before a state-preserving harness update. The installer rejects active desktop/core owners, backs up the prior installation, and records managed GUI source hashes alongside agent/core hashes. Updates remain blocked while a process uses the installed Electron runtime, including after a launcher crash. GUI data lives outside the runtime and survives replacement. See [publishing](PUBLISHING.md) for release identity and rollback.

### After a crash or an update

The desktop reopens the sessions that were open. If a turn was running when the app or its worker stopped, it is marked "The last turn was interrupted." Select **Continue turn** to continue with the saved context. Queued messages and the draft are kept. A tool call whose result was never recorded is closed as "outcome unknown" and is not run again by itself.

If the last line of a transcript was cut off, the transcript loads up to that line and the cut bytes are kept in a private side file next to it. After an update, the session shows "YunusPi updated from X to Y." An older build refuses a session file from a newer YunusPi with a clear message.

If the window's renderer stops, the window reloads once and reattaches to the running sessions. A second failure shows "YunusPi window did not recover."

## Verification

`npm run test:desktop` runs real Electron and the owned RPC core against an isolated loopback provider: simultaneous sessions, project separation, drafts, tools, dialogs, history paging, scrolling, window sizes, appearance, archive/restore, shutdown and renderer isolation. It does not spend provider credits or certify live-provider inference. Unit checks cover failed saves, crash recovery, framing, cancellation, update ownership, preview budgets and concurrent project-memory writers. Public CI verifies Linux; native Windows/macOS desktop support is not claimed.
