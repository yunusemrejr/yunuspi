# Sessions and recovery

The command line and the desktop keep separate session stores. Both are on your machine and stay out of the public checkout.

## Where sessions live

The command line stores JSONL transcripts under `~/.pi/agent/sessions/`, in a folder named for the working directory. Set `PI_CODING_AGENT_DIR` to move the agent directory, `PI_CODING_AGENT_SESSION_DIR` to move the session store, or pass `--session-dir <dir>` for one run; the flag wins over the environment variable. `--no-session` starts an ephemeral session.

The desktop keeps its workspace in Electron's user-data folder (normally `~/.config/YunusPi` on Linux). **Settings → Workspace data → Open folder** opens it. `workspace.json` holds project and session metadata; `transcripts/<session-id>/` holds the core JSONL. Global credentials and harness state stay in `~/.pi/agent`. Importing a terminal session copies it under a new desktop identity and leaves the original in place. See the [desktop guide](DESKTOP.md).

## Continue or resume

```sh
yunuspi --continue "What did we discuss?"
yunuspi --resume
yunuspi --session <path|id>
yunuspi --fork <path|id>
```

`--continue` (`-c`) picks up the previous session, `--resume` (`-r`) lets you select one, `--session` uses a specific transcript path or part of its UUID, and `--fork` copies one into a new session. `--session-id` uses an exact project session ID, creating it if missing. `yunuspi --help` lists them all.

### Choosing the right transcript

`--session` first looks for an exact ID in this project, then a unique prefix. If several IDs match, type more characters. If two copies have the same ID, choose the file explicitly with `--session ./history.jsonl`. Use `--fork <path|id>` to bring a conversation from another project into this one. A custom session directory limits the search to that directory.

The working directory and ID come from the transcript header. This keeps projects such as `a-b` and `a/b` separate even when their encoded folder names coincide. ID lookup reads at most the first 4 MiB of each candidate. For an unusually long or damaged header, inspect the file before opening it by path. Desktop sessions keep their dedicated transcript folder when a project moves.

For large desktop histories the reader can keep up to four more pages ready, within a 1 MiB serialized budget. A change to the transcript or page size invalidates those previews.

## What reaches disk during a turn

The first prompt is saved when it is sent, before any tool runs. Before each tool starts, a `tool-start-v1` marker is written. In a parallel batch each result is saved as soon as that tool finishes, in completion order, rather than waiting for the whole batch. These records let a later load reconstruct a turn that stopped part way through.

## After a crash or a kill

A tool call without a saved result is closed at its place in the history. The agent is told one of three things:

- The call had started: "This call started and the session stopped before its result was saved. It may have taken effect." The agent is told to check the real state (the file, the process or the remote side) before running it again.
- The call had not started: "Nothing was run. Call it again if it is still needed."
- The session is older and has no markers: "The outcome is unknown; check before retrying."

The desktop marks a turn that was running when the app or its worker stopped as **Interrupted** and offers **Continue turn**. Queued messages and the draft are kept, and no tool is rerun on its own. A transcript whose last line was cut off loads up to that line; the cut bytes are kept in a private side file. A session from a newer YunusPi is refused with a message that says to update.

The harness cannot know whether an effect outside the session completed. It records what it knows and leaves the check to the agent.

## Stopped, paused, interrupted and failed

Stopping ends the current turn; it stays stopped until you continue it. A paused goal has no automatic continuations until you resume it with `/goal resume`; an interruption pauses the goal. The desktop labels a turn Stopped, Paused, Interrupted or Failed so the state is visible before you decide what to do next. A stopped turn is not a paused goal, and neither one means the work failed.

## Switching models mid-session

Changing the main model keeps the conversation history, progress and earlier tool results. `/cost` reports recorded and estimated usage by scope (main, child, auxiliary) and model, and earlier responses are not repriced when a catalog changes. Children run on their role's model, which is the session model unless a `team` block sets another; see [model routing](MODEL-ROUTING.md) and [cost accounting](COST-ACCOUNTING.md).
