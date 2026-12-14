# Team

Delegated work does not have to run on the model you chat with. Every subagent has a role, and each role runs on the model you choose for it. With no settings, every role runs on the session's own model, as before.

## Roles

| Role | For | Agents by default |
| --- | --- | --- |
| main | the session's own model | oracle, and any agent you add |
| helper | long stretches that need judgment | worker, reviewer |
| legwork | finding, reading, checks, mechanical edits | scout, researcher, delegate |
| taste | every decision and verdict on how something looks, moves, sounds or reads | taste |
| sublegwork | legwork launched by a legwork child | none; it is the tier a legwork child's own children use |

An agent's role comes from, in order: `role` on the call, `team.roles` in settings, a `role:` line in the agent's own definition, the table above, then main. On a `tasks` or `chain` call, the call's `role` is the default for every item and an item's own `role` wins.

## Settings

Put the block in the agent settings file (`settings.json`). A project's settings file overrides it key by key.

```json
{
  "team": {
    "helper": "provider-a/model-b",
    "legwork": "provider-a/model-c",
    "taste": "inherit",
    "sublegwork": "provider-a/model-f",
    "advisor": "provider-d/model-e",
    "consultant": "openai-codex/latest-astra",
    "roles": { "reviewer": "main" },
    "maxThinking": { "helper": "xhigh", "legwork": "high" },
    "sideCalls": "legwork",
    "free": "on",
    "subscriptionPoints": 3,
    "paidVendors": "block"
  },
  "run": { "softMinutes": 60, "softUsd": 1 }
}
```

- `helper`, `legwork`, `taste`: `"inherit"` (the session's model, the default) or a model, below. Taste has no thinking ceiling: it is a top-tier judge, so give it a model that can see images.
- `sublegwork`: `"inherit"` (the default: the same model as `legwork`) or a model. It applies to a child launched by a legwork child.
- `judge`: the model that reviews a finished task before it counts as done (the reviewers of a completion review run on it). The default is `openai-codex/latest-astra`, the newest Astra on the signed-in ChatGPT account. `"inherit"` keeps the reviewers on their usual route, the helper's. When the judge cannot be used (no login, the quota is spent, the model is not listed, or its route fails to start) the review runs on the usual route and every verdict says it was not judged by the configured judge. The taste verdict does not use it: it stays on `taste`.
- `advisor`, `consultant`: `"off"` (the default) or a model. The consultant is a second model for the same kind of question, below.
- `subscriptionPoints`: how many points of the weekly ChatGPT quota one session may add before helpers on an `openai-codex` model run on the legwork model instead. `8` is the default; `0` never falls back.
- `paidVendors`: `"block"` (the default) or `"allow"`, below.
- `maxThinking`: the highest thinking level a helper or legwork child may use. It joins the session's own ceiling and the agent's caps; the lowest applies.
- `sideCalls`: where the observer's notes and the memory summary at exit run, `"legwork"` or `"session"`. Calls that judge what you allowed always use the session's model.
- `free`: `"on"` (the default) or `"off"`. With it on, legwork children use free OpenRouter models, below.
- `run`: the soft budget of one run, below. `0` switches a limit off.

A value the settings cannot accept stops the launch with one line naming the file and what is accepted. A model that is not available stops it with the setting and the model named. `/team` edits all of this.

A model is `"provider/model-id"`, or `"provider/latest-<tier>"` for the newest model of a tier. A tier is the last word of a model id: `gpt-6.1-terra` is in tier `terra`. `openai-codex/latest-terra` runs `gpt-6.1-terra` today and the next terra model once it is listed, with no settings change. Pro and ultra variants are not part of a tier, so name them in full. A tier with no available model stops the launch with the setting named. `/team` shows what each selector resolves to now.

## Nesting

A child may launch children up to depth 3: the session is depth 0, a helper 1, a legwork child 2, a sublegwork child 3. A child at depth 3 cannot launch. The worker and delegate agents are allowed to nest; other agents are not, unless their definition says so. A child launched by a legwork child runs on `team.sublegwork`.

## Taste

One agent decides taste: `taste`. Every call on how something looks, moves, sounds or reads (interfaces, graphics, type, colour, motion, images, video, 3D, sound, the voice of words people read, the creative direction) is its call. The session's model, workers, reviewers, the advisor and the consultant bring facts and concerns; none of them can call taste work good enough or done.

- **Direction.** A new build, a redesign or an open creative brief starts with taste in direction mode. It reads the request and what exists, studies the best current work live in the browser, writes three directions that differ in kind and records one, with the examples it took from. Builders build to it.
- **Verdict.** After the last change, taste looks at the real result and records PASS, REVISE (with a must-fix list), NOT_TASTE (the change has no look, sound or voice) or BLOCKED (it could not see the result). The verdict is recorded by its own tool, together with what the harness saw it look at; a PASS or REVISE without a look is refused, and the text of its answer counts for nothing. Run it in the foreground: a launch in the background is refused, because only a foreground run lets the harness record the verdict.
- **The gate.** While files judged by taste (pages, styles, UI components, images, SVG, video, audio, slides, documents, 3D; not files under `node_modules`, `test`, `tests` or `fixtures`) have changed since its last PASS or NOT_TASTE, completion stays open. A change counts only when it can alter the result: in component and script files, lines that carry markup, text, strings, styles, colours, units or imports; in stylesheets and markup, anything but comments and whitespace; media files byte for byte. A fixed handler or a formatter run keeps the last verdict current: completing the last task, a deploy or a goal is refused, and the closing note lists the review as open. Repeating the call does not waive it. Your own message does, with "skip the taste review", "waive the taste review", "no taste review" or "ship it as is" (not after "don't" or "never"); the waiver holds until those files change again. After three REVISE rounds over the same files the harness stops sending follow-ups: the open items are reported as not done or put to you, and completion stays refused until you waive it. More than 256 changed files leave the coverage incomplete, which also keeps completion open.
- **Authority.** On taste its verdict stands over every other agent's; your words stand over its. On correctness, security, accessibility minimums, scope, cost and time it is one voice, and the session decides with the advisor.
- **The state of the art.** Taste keeps a dated notebook per field (web, product UI, dashboards, mobile, brand, illustration, motion, 3D, decks, type, colour, sound, copy voice, games) in `taste/notebook.json` in the agent directory: what is strong now, what has become tired or generic, and exemplars, each with the pages it opened. Taste reads the fields its work touches and researches a field again when it is missing or older than 30 days, so its picture of current work moves with the field at the cost of one refresh a month per field. A direction names the one to three fields it draws on, and the harness refuses it while any of them is older than 30 days.

## Delegated work

A child's report and changes are a draft until the session inspects them. With every child result the harness adds one line: the files it changed, the commands it ran with their exit codes, and the claims ("tests pass", "pushed") that nothing it ran supports. Those changes count as unchecked in the session until a check runs there, whatever the child ran itself. The files that deeper children changed are carried up the same way, so a grandchild's edits are unchecked at the top too; each level checks the claims of the report it receives against what its own child ran. A child transcript over 4 MB is read from its end, and the line says it is partial. None of this calls a model. See [Subagent contracts](SUBAGENT-CONTRACTS.md).

## Paid vendors

Claude, GPT and Gemini run only on a subscription login. With `paidVendors` on `"block"`, a request to them through OpenRouter, an API key or any other provider is stopped before it is sent, whoever makes it: the session, a side call, compaction or a child. The message names the route and the reason, and ends with "Set team.paidVendors to allow in /team to permit it." `openai-codex`, `google-gemini-cli` and `google-antigravity` are always subscriptions; `anthropic`, `google` and GitHub Copilot count as one only when the registry reports an OAuth login for them, never for an API key. Open-weight models (`gpt-oss`, `gemma`) and models served from this machine are not affected. A setting that names a blocked route stops the launch, and `/team` does not list blocked routes. Only the global settings file can set `"allow"`; a project file that does is refused.

## Thinking level

Jev may lower thinking on an eligible request or on a fresh child's first assignment. The check takes at most two seconds. It skips cases where every possible result leaves the current level in place, including costly cache misses. Complex work and explicit requests to think carefully use the configured ceiling. A failed or unclear decision also uses the ceiling. Manual thinking selections take precedence.

## Forked children

A call with `context: "fork"` keeps the session's model, because the history the child replays is cached only there. It also keeps the session's thinking level; the role ceiling is for children that start fresh. An agent that forks only by its own default, and whose role runs on another model, starts fresh on its role's model instead.

## What a child is told

A child on another model knows only its brief. The harness adds what a brief tends to leave out: the working notes for delegated work, the index of guides it can read, and, when other children of the session are running, up to four lines under "Also at work in this session:" so that two children do not do the same thing. A launch identical to one still running is refused once with the running child named; sending it again runs it.

## The line with each message

A message from you that starts a run is followed by one line the model cannot get from anywhere else:

`Now: Sat 14 Nov 2026, 16:02 (Europe/Istanbul). Session: $0.034, context 41k of 128k tokens, cache hits 96%. Last run: 12 min, $0.021.`

The facts line and any matching guide hints are stored once. Unknown figures are omitted. Working notes live in the system prompt. Steering joins the current run and shares its cost and time budget.

## Free models

With an OpenRouter key and `team.free` on, a child of the legwork role (scout, researcher, delegate, or any agent set to legwork) starts on the best free OpenRouter model instead of the legwork model, while the account's free requests for the day last. Helper and main children, forked children, and every session without an OpenRouter key are not touched. A free model that is rate limited or fails is rested, and the child moves on to the next free model, and last to the model its role would have used, without starting over.

What counts as usable: a model whose name ends in `:free`, that takes tools, has a context of at least 64k tokens, is not about to be retired, and is in the session's model list. Router aliases such as `openrouter/free` and anything from Anthropic never count.

**Limits.** OpenRouter gives an account a fixed number of free requests a day (shown in `/team` as "973 of 1000 left today") and 20 a minute. Free models are used only while the day's remainder, less 30 for each free child already running, is at least 40, and no more than two children run on free models at once. A model that failed rests 10 minutes, then 20, 40, up to 2 hours; one success clears it.

**How a model is rated.** The first time a model is seen, the session tests it in the background with five short requests (at most 3 models per session start and 60 requests a day): call a tool with the exact path, use a tool's answer and ignore a distractor, answer in strict JSON, predict the output of a tricky JavaScript snippet, and find one line in about 6,000 tokens of logs. A model that fails any of the first three is never used. IQ is the share of those checks, and of the real children that ran on the model, that went well, from 0 to 100; speed is the median output tokens per second of the tests. Children that edit or write files need an IQ of 70, read-only children 50. Among the models that qualify, the pick is 60% IQ and 40% speed relative to the fastest. A model is tested again after 14 days. All of it is kept in `free-models.json` in the agent directory.

**Data.** A free endpoint may keep and use the prompts it receives under its provider's own data policy. Turn `team.free` off, or set the legwork model yourself and keep the session off OpenRouter, for work that must not leave your control.

`/team` shows the state in one line, for example `on · 973 of 1000 left today · 9 usable · next: nvidia/nemotron-3-ultra-550b-a55b:free (IQ 80, 54 tok/s)`, and `off` stops all of it: no requests, no tests, no free children.

## Run budget

A run starts with a request sent while the session is idle. Passing `softMinutes` or `softUsd` (including child costs) adds one note asking the model to focus on finishing and verifying the requested work. At twice a limit it gets one more note. The limits are advisory. Time spent waiting for you and gaps over ten minutes are excluded. `/budget` shows the run, for example `Run: 12 min, $0.021 of 60 min / $1.00`.

## Advisor

When `team.advisor` names a model, the session has a tool `ask_advisor`. It sends one question of at most 1,500 characters, and nothing else, to that model and returns a few lines. Limits: 3 per run, 12 per session, one at a time. Each question is rated by the decision model: an easy one thinks at a lower level, and a question it cannot rate thinks at medium; never above the session's own level. Its cost is recorded under the advisor's model. The tool is added at the next message after an advisor is set and stays for the rest of the session; with the advisor off, a call is refused. Children never have it.

`team.consultant` adds a second tool path for the same question: `ask_advisor` takes `to: "advisor"` or `to: "consultant"`. The consultant answers at most 2 questions per run and 6 per session. On a ChatGPT (`openai-codex`) model it is also refused once the weekly quota has moved `team.subscriptionPoints` points (8 by default) since the session began, and always once the weekly quota is spent. `0` switches the points check off; a spent quota still refuses.

Set `team.consultant` to `openai-codex/latest-astra` to use the newest Astra in the signed-in ChatGPT account's catalog. YunusPi refreshes that catalog before choosing the model and requires a ChatGPT OAuth login, including the existing Codex CLI login. If the catalog cannot be refreshed, the call reports the failure. A response that identifies a different model is rejected. You can set an exact model or turn the consultant off with `/team`.

## /team

`/team` opens a picker for the values above, one row each, and saves to the global settings file. A model row lists one `openai-codex/latest-<tier>` entry per available tier first, labelled with what it resolves to, for example `latest terra → gpt-6.1-terra`, then the exact models. A change applies to children launched from now on. `/team show` prints the current values as plain text, which is also what a session without a screen gets.
