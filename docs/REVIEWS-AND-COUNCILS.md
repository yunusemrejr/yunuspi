# Reviews, councils, fan-out

Each mechanism has a distinct purpose and reuses an existing launcher. No
parallel review engine exists: the table below is the complete formalization,
and the main agent remains responsible for the session in every case.

| Kind | Purpose | Owner | How to invoke deliberately |
| --- | --- | --- | --- |
| Quality review | Implementation quality and regressions in observed changes; for interfaces also identity (look-alike reuse of an incidentally mentioned site or category-default output is flagged); the interface aspect runs on the taste agent | Quality-review lifecycle with the native runner | `quality_review({action:"review"})`, then `assess` |
| Project review | Architecture, goals, consistency, debt, direction | One bounded advisory helper via the native subagent executor | `subagent` worker with a project-review brief |
| Error review | Likely faults, root causes, failed assumptions, debugging leads | One bounded advisory helper via the native subagent executor | `subagent` worker with an error-review brief |
| Council | Multi-perspective reasoning for genuinely hard questions | Supervisor-mediated council prompt | `prompt-workflow` council, or `prompts/council.md` protocol |
| Fan-out | Separable parallel investigations in one broad task, or competing approaches merged with provenance | Native subagent executor with bounded respawns; merged fragments keep their provenance | `subagent({tasks:[...],async:true})`, then `runs.fuse` to merge competing results |

Findings come back concise: bounded reports with evidence and explicit gaps,
never raw reasoning dumps. The parent verifies, decides and owns changes.

Taste is decided by one agent, `taste` (see [Team](TEAM.md#taste)). Reviewers and the other children report measurable facts about a look, a sound or a voice and never pass or fail work on taste. When a council question touches taste, `taste` sits on the roster and its position stands in the memo on those points; on everything else it is one advisor among the others. The interface aspect of a quality review runs on the taste agent: it looks at the real result and records its verdict, and without a recorded verdict the aspect does not pass.

Interface review reads current implementation before inspecting at most three representative captures. A test log does not qualify as an implementation read. Large native edits and current files changed through commands receive bounded source checks; rendered label dots, icon tiles and accent rails feed the same checkpoint. Unaddressed standing UI policy cues appear as `policyFindings` separately from independent reports and prevent acceptance until repaired/reviewed or explicitly dismissed with evidence. These obligations survive session resume and do not create additional review rounds. New rendered findings invalidate earlier acceptance; source edits invalidate stale rendered cues.

## Session-start disclosure

The first prompt of a session carries one short orientation line naming
native-tool preference and the availability of reviews, councils and fan-out. It appears once per session, costs negligible context and never
repeats. The main agent invokes these workflows deliberately when they fit.

## Automatic behavior and anti-spam

Automatic intervention complements deliberate invocation; it never replaces
it:

- Quality reviews are opt-in: automatic rounds at completion checkpoints run
  only with `PI_LEAN_GATES=on` (two rounds, bounded aspects, strict evidence
  parsing); a deliberate `quality_review` call always works. A review that
  was never dispatched because the executor is off is reported in the tool
  result only — it never becomes open verification debt. A repair round
  re-reviews only the aspects the files changed since the last review would
  select, plus any that did not pass cleanly; a clean pass whose files did not
  change carries forward with a note naming the revision it came from.
- Harness-owned runs (automatic review) are
  not the agent's children: `subagent` status on their ids explains that their
  results arrive in context by themselves, and the background reviewers count
  them separately from agent-launched children.
- A strong stuck pattern — the same fix attempted four or more times, four
  or more consecutive errors with multi-cause or loop evidence — earns at
  most a single bounded *suggestion* naming an error review. Suggestions
  never launch work by themselves.
- Suggestions honor a 30-minute per-kind cooldown, a cap of two per session
  and kind, and suppression for ten minutes after a review ran.

The following never trigger reviews: trivial formatting, linting
or cleanup work; expected transient failures (rate limits, quota, budget);
repeated successful commands; harmless iteration. Deliberate invocation
always stays available regardless of these gates.

Reviewers, councils and other children run on the model of their role (the
session model unless the `team` settings name another); the effort controller
chooses their thinking level. See [Model routing](MODEL-ROUTING.md) and
[Team](TEAM.md).

Short follow-ups such as “keep going” retain the current task. A model,
provider or thinking change is not a new project objective; a genuine task
pivot starts a new scope. Automatic wakes reuse the latest real user direction
and do not reinterpret a completion notice as a user request. Late advice from a cancelled or replaced session is discarded.

Interpretation and effort helpers provide passive advice. They do not change
the main session's model or thinking, interrupt its active turn, or wake it.
An optional second reading of an unclear follow-up is delivered as next-turn
context, leaving the parent responsible for interpretation and action.
