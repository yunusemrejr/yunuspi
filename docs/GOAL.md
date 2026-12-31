# Goals

`/goal <what you want done>` is for the tasks that matter. It gives the session a real definition of done and keeps it working until each part has evidence, without you re-prompting.

```
/goal Make the exporter handle unicode filenames, add regression tests and update the docs
/goal                # progress and evidence per criterion
/goal criteria unicode names survive round trip; docs mention the flag
/goal pause | resume | retry | done | clear | help
/goal resume pick up from the logo end card   # resume with a note for the agent
```

**Subcommands are safe to type.** A bare subcommand never becomes a goal: `/goal resume` (or `continue`) resumes this session's goal, or says there is none and starts nothing. With a goal in the session, `/goal resume <words>` resumes it and hands your words to the agent as a note; without one, the same words start a new goal. `stop` means `clear`, `show` and `progress` mean the status view, and `/goal help` lists every form. In the terminal, `/goal ` offers the subcommands as completions.

**Seeing the goal.** The footer status reads `goal ◎ 2/6` while active, `⏸` paused and `⚠` stalled (waiting for `/goal retry`). Reopening a session with an unfinished goal says so once ("Goal … is still open in this session"), so a resumed or updated session never hides one. The desktop shows the same state as a goal bar above the composer (open, running, paused or stalled, with Resume or Retry), even before the session's runtime starts. It draws the kickoff as a goal card (your words, any standards you named, the criteria, the full brief folded away) and each automatic continuation as a "Goal continuing on its own · step n of 6" row.

## What happens

1. The goal text becomes numbered criteria (`C1`…): your list items and directives, plus a mandatory `V` criterion that the result was checked end to end against the real artifact. The `goal` tool is staged for the session.
   - The goal text is your prompt, not a harness message. It reaches intent analysis, design-direction guidance, the Guardian's constraint tracking, the requirement ledger, task state and memory exactly like a typed prompt, and it is kept as you typed it (line breaks included, up to 20,000 characters). Only the harness's own continuations count as synthetic input.
2. Each delivered steering message or amendment adds an ordered step (`S1`, `S2`, …) and reopens verification. Later corrections take precedence. The agent can add steps. Only your `/goal criteria` command can replace open general criteria. Settled results and steering stay on the branch. The reminder shows a compact batch and the latest steering. Use `/goal status` to see the whole checklist after compaction or restart.
3. Record up to twelve results per call. Use `met` for earlier batches and finish the last batch with `goal({action:"complete", results:[{id:"C1", evidence:"Exporter diff inspected: unicode filenames preserved"}, {id:"V", evidence:"npm test: 14 passed, exit 0"}]})` records criterion evidence and checks completion together. Include a result for each criterion shown by the goal; no preliminary `status` or `check` call is needed. A bare "done" is refused. `met` and `waive` accept the same `results` batch or the existing single `id`/`evidence` form. A batch validates before changing any criterion; an individual result can use `status:"waived"` with its reason. `criteria` adds steps; `blocked` reports that only you can unblock the work.
4. Open criteria need their own result before completion. Files changed after the last passing check need fresh verification. For Markdown and reStructuredText edits, inspect the final diff as part of the end-to-end check. A reasoned retry can waive an advisory gap already reported. Repeated attempts cannot waive a failed check, an unverified write, a syntax or static audit finding, a protected review or a missing requested root README. Use `/goal done` only when you choose to close unfinished work. The final report names each waived check.
   - What counts as a passing check is decided by the command, not by the tool. `npm`, `pnpm`, `yarn` and `bun` scripts, the bare runners (`vitest`, `jest`, `eslint`, `tsc`, `biome`, `pytest`, `tox`, `mypy`, `ruff`, `phpunit`), the usual build tools (`make`, `just`, `mvn`, `gradlew`, `cargo`, `go`, `dotnet`, `composer`, `swift`) and `deno`/`python -m`/`node --test` all count, but only in command position — a filename or a commit message that names one does not.
   - A suite started with `bg_run` does not count yet. It returns a task id immediately, so the debt clears when the background task reports `completed` with a zero exit; a failed or killed run verifies nothing.
5. Optional goal diagnostics show open criteria and current test, review, and integrity receipts. The static check inspects changed source files for high-severity audit findings and syntax errors, with a ten-second budget. It reuses results for identical file contents and reports partial checks as unknown. Intermediate deliverable previews stay in the transcript rather than gating completion.
6. On a settled run, the harness continues open work once at a time and waits when a background task or child will resume it. It closes a fully verified goal automatically. Additions and corrections to the goal keep it moving. A separate task leaves the goal open and suspends its automatic continuation until you resume it.


Known focused test commands can run directly. The project-test owner adopts current execution receipts automatically; `project_tests inspect` and `assess` are for unclear setup, a deliberately different verification scope, or an explicit exception. Non-check shell calls retain their result-time source scan without a redundant pre-command scan. Actual verification commands still capture source identity before execution and invalidate passes if files change during the check.

## Standards a goal adopts on its own

A goal needs no second command for the kind of work it is. The kickoff ends with eight standards in one line each, and the agent adopts the ones the work calls for:

| Standard | Adopted for | What it insists on |
| --- | --- | --- |
| `design` | building or redesigning an interface, page, deck or other visual surface | a direction chosen from the subject and its audience, real content, the rendered result looked at on phone, tablet and desktop |
| `noslop` | removing AI slop and clutter from an existing interface, copy or codebase | subtraction first: made-up labels, decorative pills, fake state, stock phrases, dead and duplicate code gone, and nothing real broken |
| `nobug` | hunting and fixing bugs in existing code | a recorded baseline, a repro before each fix, the smallest root-cause change, nothing masked |
| `3d` | real 3D assets or scenes | real geometry, materials and light, checked on rendered stills from several angles |
| `video` | a finished video or film | a production plan first, one pipeline, frames from the final file looked at, sound in step with picture |
| `anatomy` | a figure or film that shows a real object's parts or how a mechanism works | the subject built from real parts with one of the bundled anatomy skills, its own checks clean |
| `research` | an answer or report built from sources found on the web | primary sources read, not snippets; each claim next to its source and date; gaps named |
| `browser` | operating a live website | the page read before acting; up to but not through pay, send or publish unless told; logins handed to you |

Adoption is one call, `goal({action:"adopt", items:["design","research"]})`. It returns each standard in full, adds its checks to the goal's criteria and readies its tools. A standard can be adopted later when the work turns out to need it, and a goal that fits none adopts none, so a small fix carries no extra text. A film or a 3D scene started without its standard gets it at the first render or Blender call, with a notice. `/goal` lists the standards in force, and the desktop goal card shows the ones named when the goal started.

The standards are written in `agent/extensions/lib/presets.ts`. The guides they point to (`ui-design`, `cinetic`, `media`, `anatomy`, `anatomy-reveal`, `iso-glow`, `browser`, `research`) are also indexed in every session's working notes, so a plain prompt without `/goal` reaches them too. [ANTI-SLOP-CHECKLIST.md](ANTI-SLOP-CHECKLIST.md) remains the detailed rule set for websites and [ANATOMY.md](ANATOMY.md) describes the two anatomy skills.

**3D films.** When `video` is in force together with `3d` or `anatomy`, the goal gains one film paragraph naming a single lead skill: `anatomy-reveal` for an object taken apart, `anatomy` for how something works, `cinetic` otherwise. The 3D scene is driven from the film's one timeline, Blender only builds GLB assets for it, and transitions follow motion. In a goal that makes a video, `noslop` and `nobug` judge the picture and the encoded file (every on-screen element does a job; sync, dropped frames, clipping, aspect) instead of auditing a codebase.

### Insisting on a standard

To require a standard instead of leaving the choice to the agent, name it. The five shortcut commands from earlier releases still work when typed, alone or chained, though menus no longer list them:

```
/goal build a portfolio site for my bakery /noslop /3d
/noslop                       # the whole codebase, user-visible surfaces first
/nobug the checkout flow      # one area, pipeline or output, deeply
/anatomy /video a 10-second 1:1 reveal film of a Moka pot
/3d                           # no assignment: fix this project's 3D work
```

A shortcut is a goal with that standard already in force: same persisted state, same `goal` tool, same completion check. Several on one line start one goal. The user's own requirements stay its first criteria, then each named standard's core checks in the order written (three for one, two each for two, one each for three to five), then the end-to-end check. Tokens must stand alone: paths, file names and code spans (`src/3d/scene.ts`, `/video.mp4`, `` `/noslop` ``) stay part of the text. A bare shortcut typed while a goal is active or paused joins that goal, and repeating one already in force changes nothing. With no assignment, `/3d`, `/video` and `/anatomy` survey the current project for work of their kind; if there is none, the session says so, waives those checks with that reason, and stops. A goal or shortcut started while a turn is running is queued instead of rejected.

A mistyped command (`/nobugs`, or a typo inside a chain) is never dropped or sent as text: the terminal puts the correction in the editor and Enter sends it, and the desktop asks "Did you mean /nobug?" with the fix focused. Submitting the original again sends it as typed; an unknown bare command still never reaches the model. The matcher is `core/coding-agent/src/core/command-correction.js`. An extension registers its own chainable command with `chainable: true`, and one that should work without being listed with `hidden: true`.

## Loop safety


- A settled criterion or passing check on a newer revision counts as progress. Rewording the same evidence does not. Work can continue past 40 rounds while progress continues.
- After two continuations without progress the harness checks the course. A looping verdict pauses work. With no judge, the next attempt must change strategy. Three stalls without a judge or six despite favorable judgments leave a resumable checkpoint. Use `/goal retry` after resolving the cause.
- A cut-off answer or unknown error gets one continuation. A transient outage can receive two retries for the same error or three across changing errors. Billing and credential failures need attention immediately. Reasoning that consumed the entire output without text or a tool call has its own recovery path, with up to two retries per message at lower effort.
- Spend is counted from when the goal was set and kept across continuations, resumes and restarts. A course check runs at $5 of goal spend and again at $10, $20 and so on (`run.softUsd`), and every `run.softMinutes` of active time. An on-track check is one line in the interface and nothing in the transcript; a looping verdict pauses the goal. Also checked early: five tool errors in a row, the same failing call three times, $2 spent without progress. At `run.hardUsd` ($25, 0 is off) the goal pauses whatever the verdict; `/goal resume` raises that ceiling by a full step.
- `/goal resume` sends a short message: the goal marker and text, the open criteria, the standards in force by name and your note.
- An interrupt pauses the goal (`/goal resume` continues); queued user messages never trigger a continuation.
- `PI_GOAL=0` disables the system. Any failure inside it leaves the session running as if no goal existed.

Earlier goal trackers were retired because they inferred goals automatically. This one exists only when you ask for it.
