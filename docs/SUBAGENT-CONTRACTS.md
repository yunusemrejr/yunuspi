# Native delegation and independent file checks

Project sessions use native children, parallel `tasks`, or sequential `chain`. The JavaScript `workflowScript` host remains limited to harness maintenance sessions. A denied workflow creates no mission or child and explains the native fallback. Native composites require `async:true`; foreground execution supports one child. If a foreground child reaches launch with its parent cancellation signal already aborted, the executor records a stopped result before context assembly and does not spawn the child, avoiding work that cannot be consumed.

Send the common requirements once, with short assignments per child:

```json
{
  "commonTask": "Preserve the existing page structure and widget behavior. Read relevant guidance before editing. Report remaining verification limits.",
  "tasks": [
    {
      "agent": "worker",
      "task": "Edit the landing page copy in index.html.",
      "acceptance": {
        "files": {
          "scope": ["index.html"],
          "unchanged": ["assets/widget.js"],
          "unchangedScripts": ["index.html"]
        }
      }
    },
    {
      "agent": "worker",
      "task": "Edit only the catalog labels in catalog.html.",
      "acceptance": { "files": { "scope": ["catalog.html"] } }
    }
  ],
  "async": true
}
```

`commonTask` is a nonempty string of at most 48,000 characters. It is expanded once into each native child task, including chain and nested parallel steps. A chain step without a task still receives its preceding output. This reduces repeated text in the parent's tool request; every child still receives the brief, so it does not remove those child input tokens. It does not apply to workflow scripts or management actions.

`acceptance.files` declares exact cwd-relative paths. No filenames or preservation requirements are inferred from task prose or a worker's report. The combined contract accepts up to 32 paths, at most 1 MiB per file and 8 MiB per check. Files must be regular files; symlink paths, invalid UTF-8 HTML, unreadable files and missing required baselines produce explicit failures. No file contents are retained in the baseline, only hashes and bounded structural facts.

- `scope`: require each named file to exist after work. For HTML and static PHP source, preserve the pre-existing H1 count and reject increased orphan/unclosed counts for definite container tags. A fragment with no H1 is allowed. Existing balance defects are compared with the baseline rather than blamed on the new work. PHP code is masked up to `?>` or the end of the file (the closing tag is conventionally omitted), while heredoc and nowdoc template bodies stay visible as HTML; before this, a balanced template after `<?php … <<<'HTML'` was read as an orphan `</div>` and rejected finished work. Successful native `write`/`edit` tool calls outside this scope reject completion.
- `unchanged`: require whole-file bytes to match the pre-launch baseline.
- `unchangedScripts`: require every script block in each named HTML/PHP file, including attributes and inline body bytes, to match the pre-launch baseline.

These independent checks run before native foreground or background completion is accepted. A failing contract changes an otherwise successful worker run to failure even if its prose claims success. The failure remains in the acceptance ledger and completion diagnostics. A mutation task without this contract reports that independent file checks were not requested; worker claims remain unverified. Child structured output is preserved exactly; coverage information is added to delivery metadata/text.

The checks are deliberately bounded. They do not establish full HTML validity, rendered PHP/JavaScript output, accessibility, visual quality or functional correctness. Container counts do not validate DOM nesting. Direct native writes can be attributed to their child tool receipts; shell writes and other concurrent processes cannot. Keep one writer per file and use separate worktrees when changes overlap. A changed protected file fails its contract, but that alone does not prove which process changed it. The checker never executes commands claimed by a worker; separately configured parent verification commands retain their existing policy.

## Inspection of a child's result

The harness inspects every `subagent` result before the session reads it. It reads the child's own session file and adds one line per child to the result text, at most 400 characters each, for example `[Harness inspection: worker] · 3 changed · a.ts · npm test (exit 0) · unsupported: "I pushed"`. The same facts are in `details.inspection`:

- `changed`: full paths of the files the child wrote or edited, including files its own children changed.
- `commands`: the shell commands the child ran, with their exit codes.
- `unsupported`: claims in the child's final report that no command it ran supports (tests passed, build or lint run, pushed, committed, deployed). A claim after a command the harness cannot classify is not flagged.
- `unresolved`: changed files whose full path could not be worked out.
- `inferred`: files taken from a shell command instead of a write or edit call.
- `children`: one entry with the same fields for each child of the call.

Each changed file counts as unchecked in the session until a check runs there. A transcript over 4 MB is read from its end; the line then says `partial transcript` and no claim is flagged. A child whose transcript cannot be read gets `inspection could not run: <reason>`, and its result is delivered unchanged. Inspection runs in every child, so it works at each depth: a grandchild's changed files reach the top, and each level checks the claims of the report it receives. It does not call a model.

## Role, model and what a child knows about the others

Each child has a role (main, helper or legwork) that decides its model; `role` on the call, or on a `tasks` or `chain` item, overrides the agent's own. A child that forks the session (`context:"fork"` on the call) runs on the session model. An agent whose own default is to fork, but whose role model differs from the session's, starts fresh on the role model instead. The capabilities list, the launch line and the activity rows name the role and model of a child only when the model differs from the session's. See [Team](TEAM.md).

A call with the same agent and the same task (whitespace ignored) as a child of this session that is still running is refused once with `already running as <id> since <n> min; its report will arrive; send the call again to run a second one`. The same call sent again runs. A child's brief ends with `Also at work in this session:` and one line per other running child (agent and the first 100 characters of its task, at most four), so children do not repeat each other; children launched together in one `tasks` batch see each other.

On its first turn a child's thinking level is lowered by the decision model only when its assignment is mechanical (find, read, list, extract, run a given command, apply a specified edit); an assignment that needs diagnosis, design, trade-offs or careful checking keeps the launch level. The length of the brief and code in it no longer decide this. The cues for prior failures and critical areas still do.
