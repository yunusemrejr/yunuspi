# YunusPi

<p align="center">
  <img src="desktop/renderer/assets/rat.svg" alt="YunusPi: a rat biting a pie marked with pi" width="200">
</p>

**An independent coding agent, now in a desktop workspace.**

Open a project, start a conversation, and give the rat something to work on. YunusPi runs your selected model with coding, browser, research and media tools, persistent project memory, and optional subagents. Its Electron interface keeps the conversation clear, tool activity compact, and details available when useful.

Run multiple sessions across projects, or work together in the same checkout with automatic peer awareness and overlapping-edit safeguards. Sessions keep separate histories, drafts, models and goals. Close, archive, restore, export or delete them from the session menu.

[Desktop guide](docs/DESKTOP.md) · [Install](docs/INSTALL.md) · `yunuspi --gui`

![The "How YunusPi works" view: the agent loop drawn as a pie, with every extension as a scallop of its crust](docs/assets/architecture.png)

The desktop has a map of itself. Press **Architecture** in the sidebar (or `Ctrl+Shift+A`, or type `/architecture`) to see the agent loop, every extension and the files behind each part, follow one request step by step, and compare how the processes run on Linux and Windows.

Research, code and ML · [Media creation](docs/MEDIA-CREATION.md) · [Public-site SEO](docs/SITE-SEO.md) · [Install](docs/INSTALL.md) · [Capability inventory](docs/CAPABILITIES.md) · [Platform support](docs/PLATFORMS.md) · [Tools, skills and reminders](docs/GUIDANCE-AND-DIAGNOSTICS.md) · [Model routing](docs/MODEL-ROUTING.md) · [Release/versioning](docs/PUBLISHING.md) · [Security](docs/SECURITY.md)

Pi 0.85.1 is the historical origin; YunusPi Core starts its own lineage at 0.1.0. Installation builds repository-owned source, and updates accept only explicitly selected YunusPi source. Use `yunuspi --core-info` to inspect the active identity. [Core ownership](docs/CORE-OWNERSHIP.md) · [Manual upstream ports](UPSTREAM-PORTING.md)

Sessions combine one independent observer, project memory, local inference and bounded subagents. Design, browser, media and coding tools share evidence and lifecycle controls; the capability index exposes their entry points when needed. [What changed](CHANGELOG.md) · [Intelligence architecture](docs/MICRO-INTELLIGENCE.md) · [Session observer](docs/SESSION-OBSERVER.md) · [Sessions and recovery](docs/SESSIONS-AND-RECOVERY.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Session coordination](docs/ACTION-PLANS.md) · [Adaptive execution](docs/ADAPTIVE-EXECUTION.md) · [Competence control](docs/COMPETENCE-CONTROL.md) · [Development pipelines](docs/TASK-PIPELINES.md)


## How a session works

Start `yunuspi` in your project directory, choose an available model, and describe the work normally. You do not need to select a workflow or browse a catalog before every task.

- **One command for work that matters.** `/goal <what you want done>` gives the session a definition of done and keeps it working until each part has evidence. A goal adopts the standards its work calls for on its own (interface design, slop removal, bug hunting, 3D, video, anatomy figures, web research, operating a website), so there is no second command to remember. [Goals](docs/GOAL.md)
- **Judgment in every session.** Every model gets the same short working notes: find the goal behind the words, look before building, miss nothing that was asked, make visual work for its audience, check the real result, report plainly. Put your own in `NOTES.md` in the agent directory to replace them; `PI_WORKING_NOTES=0` removes them, and a `SYSTEM.md` that replaces the whole system prompt replaces the notes with it.
- **Start small.** Main sessions expose core editing, inspection, coordination and quality tools. Specialized tool schemas and the full skill catalog stay out of the initial model context.
- **Discover when useful.** The agent can browse capability groups, search short descriptions, and load selected tools or read a relevant skill. Direct search and activation are also available; browsing is optional.
- **No ambient advice.** The harness adds no orientation note, capability hints or plan-every-request nudges to your prompts. The agent finds tools and skills when it needs them.
- **Keep responsibility clear.** The agent chooses its approach. Safety hooks enforce access and mutation boundaries; a command that publishes, deploys, sends or deletes beyond the project runs when your own words asked for it and otherwise waits for you ([Security](docs/SECURITY.md)); quality checks track evidence. A suggestion, a tool call or agreement between subagents is not proof that the work is correct.

Enabled tools become available at the next model turn within the same request; discovery batches schema changes once after the current tool batch. Within an uninterrupted session, selected tools stay available. Resuming an old session restores a small recent tool set plus tools needed for unfinished calls, instead of carrying every historical discovery forward. Explicit tool selections and child-agent limits retain their authority.

Use `/reminder <text>` to give the agent a recurring instruction. The full text is sent immediately, then repeated every five minutes at the next active turn boundary. Reminders survive compaction and resume. `/reminder list` shows them; `/reminder clear` stops them. Periodic reminders do not restart completed work while the session is idle.

The composer shows the selected model and thinking level. Expand a tool row for its output, or open the Workbench for activity and session context. Usage comes from the existing core accounting. [Desktop interface](docs/DESKTOP.md)

### Discovery in practice

These are agent tool calls, not terminal commands:

```js
// Search short previews without loading full tool schemas.
tool_search({ query: "browser screenshots" })

// Enable a tool after choosing it. This does not execute it.
tool_search({ names: ["browser_session"] })

// Find a workflow without reading the entire skill collection.
skill_review({ action: "search", query: "voxel scene" })

// Explore how harness abilities fit together, one small page at a time.
tool_search({ kind: "capabilities", query: "memory" })
tool_search({ kind: "capabilities", id: "memory-notes", detail: true })

// Inspect live extension commands and prompt workflows without running them.
tool_search({ kind: "commands", group: "extension", limit: 3 })
```

`tool_search({})` and `skill_review({action:"browse"})` show compact groups. Results are paginated, with three matches by default. Use `tool_search` with `detail:true` to inspect bounded tool inputs, action choices and guidance; enable the chosen tools and use them on the next model turn. Skills are optional guides and docs, including files with mandatory wording. They never block tool use. See [skill routing and source checks](docs/SKILLS-AND-CHECKS.md).

The capability index explains entry points, supported options, related abilities and source references for model selection, subagents, fan-out, reviews, hooks, safety boundaries, project graphs, plans, background work and memory. Detailed records appear only when requested. Memory retrieval and future-session notes are separate from live-session coordination; sessions sharing a checkout can inspect advisory objectives, file scopes and handoff notes, without acquiring locks or control over one another.

## What the harness offers

| Area | Available capabilities |
| --- | --- |
| Understand and change code | Symbol, AST and language-server inspection; scoped context; batch edits; syntax diagnostics; review evidence; snapshots. [Source checks](docs/SKILLS-AND-CHECKS.md) |
| Keep code clean | Git review and blame with risk flags for added lines, a commit guard for secrets and conflict markers, and the goal check's audit and syntax steps on changed files. [Code quality](docs/CODE-QUALITY.md) |
| Audit for defects | Static security, backend, efficiency and UI-source audits that run after every edit and as a goal-check step on changed files, and SVG analysis (clipped art, theming, bloat, icon-set consistency) with a verified lossless optimizer. [Static audits](docs/CODE-AUDIT.md) |
| Verify interface quality | Interface edits stage responsive, visual, interaction and SVG checks automatically. Current 320px/mobile/tablet/desktop pixels, complete rubric judgments and keyboard/task results feed completion; stale, unseen or incomplete evidence stays open. [UI and art direction](docs/ART-DIRECTION.md) |
| Build from a design | Full-resolution asset cutting from mockups and screenshots, vision-model reading of reference images, and the mockup-to-code workflow with rendered comparison. [Design studio](docs/DESIGN-STUDIO.md) |
| Engineer responsive and animated UI | Autonomous task, follow-up and goal routing; live forward/backward scroll inspection; touch, orientation and breakpoint captures; shared role/token consistency across routes. Evidence stays specific to the current source and captured states. [UI engineering](docs/UI-ENGINEERING.md) |
| Remember a project | Persistent project intelligence, dependency graphs, historical decisions, checkpoints and retrievable memory. [Project intelligence](docs/PROJECT-INTELLIGENCE.md) |
| Share work | Bounded subagents, parallel tasks, fan-out for separate investigations or competing approaches, and failure recovery. [Model routing](docs/MODEL-ROUTING.md) · [Reviews and councils](docs/REVIEWS-AND-COUNCILS.md) |
| Manage longer tasks | Background jobs, dependency-aware action plans and verification records. [Action plans](docs/ACTION-PLANS.md) |
| Work with the web | Search, source-ranked research, GitHub repository, issue and code search with repository fact sheets, rendered-page reading, isolated browser tabs, DOM references, screenshots, console JavaScript, forms and human verification help. Both browser tools support localhost previews. [Browser workflows](docs/ISOLATION-AND-WEB.md) |
| Learn from what exists | Open-ended building, improving and comparison tasks automatically stage and brief a bounded look at comparable products and open-source projects, compared with the local project and ending in adopt, adapt, reject or watch decisions. [Prior-art scouting](docs/PRIOR-ART.md) |
| Reach people by email | One `agentmail` tool sends and reads mail through AgentMail with an environment-provided key, bounded recipients, compact inbox previews and opt-in message bodies. [Email and outreach](docs/EMAIL.md) |
| Create and analyze artifacts | Skills for documents, research, ML, Blender (one `blender` tool), CAD, 3D work, video and audio. Films are made from code with the cinetic skill (Remotion, three.js for 3D, Blender footage or GLB assets where they fit), narrated with ElevenLabs, a `/models` speech route or local Piper, and checked from rendered frames and a listen pass on the master; action-follow browser takes, independent image/video/speech/music/SFX choices in `/models`, budget preflight for hosted images, instrument music, headless Blender scenes and renders, and media tools for frames, measurements and audio mixes. [Skills](agent/skills/) · [Video studio](docs/VIDEO-STUDIO.md) · [3D studio](docs/3D-STUDIO.md) |
| Inspect and experiment | Structured-data and API tools, local utility MCP tools, and disposable sandboxes with resource limits. [Utility tools](agent/extensions/lib/utility-mcp/README.md) · [Sandboxes](docs/SANDBOXES.md) |

Some capabilities need additional software or provider access. Browser rendering requires its browser runtime; media processing needs tools such as FFmpeg, and text extraction needs Tesseract. Optional local preprocessing requires a separately installed model environment. Model weights, paid subscriptions and credentials are not bundled.

## Context, cost and automatic support

The harness uses bounded results, source selection, reusable evidence and recoverable compaction to reduce repeated or irrelevant material sent to the model. Automatic compaction starts only at or above 80% of the selected model's full context window. `session_self {view:"context"}` reports `contextWindowPercent` and `compactionTrigger`; output and safety reservations remain separate headroom diagnostics. A provider overflow below 80% is surfaced as an error without an automatic summary; manual compaction remains available. Compaction distinguishes old usage counters from the current retained context, avoiding repeated compaction caused by stale measurements. [Context selection and ranking](docs/LOCAL-INTELLIGENCE.md)

The main session keeps your selected model. Each subagent has a role (main, helper or legwork) and runs on the model the `team` settings give that role; with no `team` block every subagent runs on the session model. Its thinking level is chosen per run by the effort controller, up to the session ceiling. Automatic support follows task, subtask and todo evidence. Direct tasks skip routine reviewers; uncertainty, consequence and unresolved failures raise support. Councils and reviews retain their capacity, budget, access and evidence conditions. [Routing controls](docs/MODEL-ROUTING.md)

YunusPi keeps the tool definitions and instructions together so a follow-up can reuse the previous prompt. DeepSeek routes, including the direct API and OpenRouter, normally keep history until about 80% of the context window. Other models can retain more history after a measured cache hit, within the window and pricing limits. `PI_CONTEXT_BUDGET` sets an explicit threshold. Folding keeps the latest request and a recent tail verbatim and uses a deterministic digest at a safe tool boundary. `read_many` batches two to six independent file inspections into one request. Bash/search output over `PI_TOOL_RESULT_MAX` keeps both ends and a full-output spill. `/budget` reports spend, cache-hit rate, likely causes of substantial cache misses, context and cap savings, and `/budget <usd|off|reset>` sets a soft budget; at `PI_COST_BUDGET_USD` the harness tightens tool caps, and only in economy mode lowers routine tool-continuation thinking from the configured ceiling while deep, judgment, error and large-change turns keep it. It never stops the task or skips verification; `/budget off` restores the configured level and `PI_ADAPTIVE_EFFORT=off` disables the effort step-down. `PI_CONTEXT_GOVERNOR=off` disables it. [Guidance and diagnostics](docs/GUIDANCE-AND-DIAGNOSTICS.md)

Less context does not guarantee a particular bill. Providers differ in tokenization, caching and pricing, and retries or extra agents still cost resources. `/cost` shows recorded and estimated usage with coverage limits. [Cost accounting](docs/COST-ACCOUNTING.md)

## See what is happening

`/turns` lists the current branch’s prompts, newest first. Pick a turn to see the final reply and tool counts, search with `/turns compiler`, or open `/turns #3` directly. It works across compaction without sending another model request or changing your session.

Short terminal activity labels show tool actions without adding their display details to model context. The compact footer prioritizes active work and warnings; expanded details include named tool counts and the cumulative Guardian, ranking, hook and hint counters. Model-list warnings link to `/catalog-status`, which explains the full status and can refresh the selected provider.

`/metrics` shows grouped failures, recovery clues, repeated output, large context contributors and review evidence gaps. Agents can inspect efficiency through `session_self({view:"efficiency"})`.

Reviews retain usable reports when budgets run out or source changes mid-review, with incomplete and stale evidence labeled explicitly. Unavailable independent review is an evidence gap, not proof that the user's task is unfinished. Idle checks do not add unrelated work from sibling sessions to a completed task.

![Metrics panel with grouped failures and context traffic](docs/assets/metrics-demo.png)

`/graph` opens the project graph for source, dependencies, changes and decisions.

![Project graph showing the checkout component and its dependencies](docs/assets/graph-demo.png)

Both screenshots use synthetic fixtures. [Screenshot provenance](docs/SCREENSHOTS.md) · [Metrics guide](docs/SESSION-METRICS.md)

## Install and maintain

Follow the [installation guide](docs/INSTALL.md) for prerequisites, the installer preview, dependency setup, the owned YunusPi core, source verification and provider login. The full harness targets Linux. Windows 10 and 11 install natively with Git for Windows and Node.js (commands run without the Linux sandbox there; WSL2 gives the isolated runtime). macOS installs natively on Intel and Apple Silicon with Node.js (commands run under a Seatbelt write guard; a Linux VM gives the full sandbox). Nothing is signed or notarized. [What is tested on each system](docs/PLATFORMS.md). A fresh install brings the desktop app, 33 skills and the tool set; `yunuspi doctor` lists the optional programs that are missing and the line that installs each.

This is a standalone source distribution with six owned runtime packages under `core/` and maintained extensions. Upstream Pi releases have no automatic effect. Stop active YunusPi sessions before installation or updates. Existing installations require an explicit backup step. Use the documented update path so compatibility checks run before a new core is activated. [Core updates and recovery](docs/CORE-UPDATES.md)

Use the Git commit SHA to identify an exact build. The default branch tracks ongoing work. [GitHub Releases](https://github.com/yunusemrejr/yunuspi/releases) provide versioned source snapshots and change notes. [Versioning policy](docs/PUBLISHING.md#source-identity)

The public repository contains reusable code and clean configuration examples. Accounts, sessions, memories, private settings and local model environments stay on your machine. Private harness backups can contain credentials; never publish them or conversation exports. [Public release procedure](docs/PUBLISHING.md)

## Verification and license

Use `npm run test:quick` for routine development checks; add specific test paths after `--` to cover the behavior being edited. `npm test` runs every public regression test. Both build the owned core first, run up to eight files at once on a local machine (two cores stay free) and four on CI, and use disposable temp roots to avoid slow sandbox setup in a busy system temp directory.

A push to `main` runs the quick checks on the minimum supported Node version: the public-safety scan, version consistency, changed-source parsing and the short test catalogue plus changed tests. The complete suite runs as six parallel `shard` jobs weekly and through **Run workflow**, never on a push. [Testing details](docs/TESTING.md)

Installed structural checks and live provider availability are separate checks; passing local tests does not establish every provider's behavior or model output quality.

Custom code is MIT licensed. Vendored components retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md). External models and applications have separate terms.


### Unattended approvals

Launch with `yunuspi --unattended` (or set `YUNUSPI_APPROVAL_MODE=unattended` in the launch environment). Existing permissions and native safeguards stay in force. The filesystem, commit guard and subagent permission/management gates skip requests that require approval instead of waiting for a dialog or asking a model. Existing approved paths and local safety checks still work; nowhere does this option grant new access. Launch with `yunuspi --interactive-approvals` to override an inherited unattended setting.

Keep model selection separate: Settings → Team → Decision model chooses the bounded workflow advisor. Neither DeepSeek nor GPT Luna is called to clear a blocked unattended action. Use a sandbox when leaving a session unattended.


### DeepSeek cache efficiency

The official DeepSeek Chat Completions route sends the same tools in stable order, without changing schemas or conversation history. On a quick same-model reopen, the governor preserves a recently measured high-hit prefix. Old, changed-model, child or tree-switch histories do not inherit that assumption. The provider controls actual cache retention, so a warm candidate is not a guaranteed hit. Cache-loss diagnostics attribute the actual provider response and its price basis where available.

### Yunpowers

When the local `yunpowers` launcher is installed, YunusPi exposes a `yunpowers` tool with `search` (query, optional limit up to 20, default 3) and `get` (numeric id, optional character offset from `next_offset`). For visual design requests the local Yunpowers integration can also select a bundled creative exercise by fixed topic. It covers concept development, art direction, case studies, industry-specific design, comparison and experiments. The automatic lookup receives no free-form prompt text. Other recognized topics trigger a local search before the first response. The model receives a short excerpt from one unedited built-in guide. Only fixed topic words enter automatic searches. Verify untrusted results against current evidence. Set `YUNPOWERS_BIN` to select a launcher explicitly.

### Yunwiki

When `yunreadyuse` is installed, the `yunreadyuse` tool searches its dynamic catalog of read-only scripts for file comparisons, counts, Git, data and public research. Search with `action: "search"` and `q`, describe a result by `name`, then run it with its described `args`. The session workspace bounds file access; public lookups require an explicit `network: true` and the session's web permissions. The CLI provides the same catalog with `yunreadyuse search "compare files"`. Set `YUNREADYUSE_BIN` to select an executable.

The `yunwiki` tool reads the offline reference wiki installed at `~/.local/bin/yunwiki`. It is read-only and returns JSON for practical entries on software engineering, computer science, AI/ML, harness engineering, AI slop, mathematics, physics, design, hardware, networking, security, data centers, cloud and IT operations. Search with `q` (optional `category`, `sort` of `relevance`, `title`, `updated` or `size`, `limit` 1 to 20 default 5, and `offset`), read with `ref` (`slug` for summary and outline, `slug#section` for one section, `slug#*` for the whole entry), browse with `list` (`"categories"` or a category id), or call it with no arguments for a short brief from `stats` and `categories`. Set `YUNWIKI_BIN` to select a launcher explicitly.

## Local references and browser retries

When Yunpowers is available, specific requests such as slow SQL queries, schema migrations, prompt caching and PDF reports select one bundled guide by title. Automatic searches use fixed vocabulary and exclude personal entries. Use the returned number to read further. Check the guidance against the actual project.

Use one task tab per destination. Keep its ID across steps and retries. Inspect it before reopening, including after a timeout or tool switch. Reuse it for verification, reload only when needed, and open a second copy only for intentional comparison. Use isolated headless checks for local previews and disable server auto-open. Preserve unrelated and unsaved tabs.
