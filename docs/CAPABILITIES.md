# Capability inventory

> Generated from the sanitized public source tree by `agent/scripts/generate-capabilities-doc.mjs`. This is a source inventory: it records literal registrations and named dynamic owners, while runtime availability still depends on the host, configuration, permissions, and optional dependencies.

The inventory is intentionally maintainable from two public authorities: the extension manifest and the static capability catalog. The generated JSON beside this file is the machine-readable form. No session, private configuration, credential, or live registry data is read.

**Source authority:** [`agent/extensions/manifest.json`](../agent/extensions/manifest.json) (shipped files and tombstones); [`agent/extensions/lib/harness-capabilities.ts`](../agent/extensions/lib/harness-capabilities.ts) (capability records).

## Contents

- [Capability catalog](#capability-catalog)
- [Static tool and command registrations](#static-tool-and-command-registrations)
- [MCP and wrapper service owners](#mcp-and-wrapper-service-owners)
- [Extension source inventory](#extension-source-inventory)
- [Skills](#skills)
- [Migration test fixtures](#migration-test-fixtures)
- [Public documentation](#public-documentation)
- [Retired source markers](#retired-source-markers)

## Capability catalog

Each record below is copied from `HARNESS_CAPABILITIES`. Catalog tool names are pointers to entrypoints; the registration inventory later in this file is the independent source scan.

### async

#### background-tasks

Track explicit shell jobs in the local background registry, receive durable completion notifications and inspect bounded output by task id.

**Entrypoints:** `bg_run`, `bg_status`, `bg_logs`, `bg_kill`, `background-task-notification`

**Catalog tool pointers:** `bg_run`, `bg_status`, `bg_logs`, `bg_kill`

**Commands:** `/bg`, `/tasks`, `/bg-clear`, `/logs`, `/kill`

**Options:**

- `name`: Short task name.
- `command`: Shell command to start.
- `isAgent`: Whether the command launches an LLM/agent process.
- `description`: Optional task context.
- `timeoutSeconds`: Positive task timeout.
- `notifyOnCompletion`: Deliver the durable terminal notification.
- `triggerOnCompletion`: Request an agent wake for a finite task or explicitly opted-in service.
- `taskId`: Task id or unambiguous prefix for status/logs/kill.
- `maxBytes|tail`: Bound and direction for log reads.

**Related records:** `subagent-dispatch`, `session-coordination`, `quick-commands`

**Source:** [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts), [`agent/extensions/pi-background-tasks/src/core/registry.ts`](../agent/extensions/pi-background-tasks/src/core/registry.ts), [`agent/extensions/pi-background-tasks/src/core/completion-wake.ts`](../agent/extensions/pi-background-tasks/src/core/completion-wake.ts)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

#### subagent-intercom

Coordinate a child with its supervisor through explicit decision, interview or progress messages and deliver grouped run receipts; targets are run/session scoped and completed children may be unreachable.

**Entrypoints:** `contact_supervisor`, `subagent_supervisor`, `subagent:result-intercom`, `intercomBridge`

**Catalog tool pointers:** `contact_supervisor`, `subagent_supervisor`

**Options:**

- `reason`: Child-to-supervisor message kind. Values: `need_decision`, `interview_request`, `progress_update`.
- `message`: Bounded question, update or reply text.
- `interview`: Structured supervisor questions for interview_request.
- `action`: Parent supervisor operation. Values: `list`, `send`, `ask`, `reply`, `pending`, `status`.
- `to|replyTo`: Explicit intercom target or pending request id.
- `intercomBridge.mode`: Child bridge activation mode. Values: `off`, `fork-only`, `always`.
- `intercomBridge.resultDelivery`: Deliver grouped completion receipts to an acknowledged intercom listener.
- `PI_INTERCOM_SESSION_ID|PI_SUBAGENT_INTERCOM_SESSION_NAME`: Optional target identity used by the native bridge.
- `PI_INTERCOM_ASK_TIMEOUT_MS`: Native supervisor reply wait bound.

**Related records:** `subagent-dispatch`, `session-coordination`, `background-tasks`

**Source:** [`agent/extensions/pi-subagents/src/intercom/intercom-bridge.ts`](../agent/extensions/pi-subagents/src/intercom/intercom-bridge.ts), [`agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts`](../agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts), [`agent/extensions/pi-subagents/src/intercom/result-intercom.ts`](../agent/extensions/pi-subagents/src/intercom/result-intercom.ts), [`agent/extensions/pi-subagents/src/shared/types.ts`](../agent/extensions/pi-subagents/src/shared/types.ts)

**Documentation:** [`docs/SUBAGENT-CONTRACTS.md`](SUBAGENT-CONTRACTS.md)

### commands

#### hook-guidance

Attach one deterministic workflow reminder to the first matching tool result (including deploy-then-verify-live and render-the-first-interface hooks); each firing shows a visible Hook line and reaches the observer. Hooks annotate and recover without blocking or changing authority. The first file-tool touch of a subdirectory with its own AGENTS.md or CLAUDE.md appends that file once.

**Entrypoints:** `tool_call`, `tool_result`, `session_start`, `session_compact`

**Options:**

- `PI_SESSION_HOOKS`: Disable this annotation surface when set to off. Values: `on`, `off`.
- `PI_NESTED_INSTRUCTIONS`: Disable only the subdirectory AGENTS.md/CLAUDE.md delivery when set to off. Values: `on`, `off`.
- `tool_call`: Match the tool name and input before execution.
- `tool_result`: Annotate the corresponding success or failure once.

**Related records:** `quick-commands`, `safety-bounds`

**Source:** [`agent/extensions/session-hooks.ts`](../agent/extensions/session-hooks.ts), [`agent/extensions/lib/session-hooks.ts`](../agent/extensions/lib/session-hooks.ts)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

#### cost-governor

Keep long sessions affordable with stable prompt prefixes, batched file reads and recoverable tool output. DeepSeek keeps history near the model window. Other routes can keep more history after measured cache hits. A soft spending budget tightens tool output and routine thinking.

**Entrypoints:** `cost-governor`, `/budget`, `read_many`

**Catalog tool pointers:** `read_many`

**Commands:** `/budget`

**Options:**

- `read_many.files`: Two to six independent paths with optional offset/limit; one request instead of one read per file.
- `/budget`: Report session spend, cache hit rate, current context budget, fold count, tool caps and adaptive effort state.
- `/budget <usd|off|reset>`: Set the soft budget for this session; economy mode lowers caps and routine effort, it does not stop the task.
- `PI_CONTEXT_GOVERNOR`: Set to off to disable folding, tool caps and the budget.
- `PI_CONTEXT_BUDGET|PI_CONTEXT_KEEP`: Set the fold threshold and recent tail. Defaults are 80% of the window for DeepSeek and 100,000 tokens elsewhere, subject to window limits and measured reuse. The tail defaults to 20,000 tokens.
- `PI_TOOL_RESULT_MAX`: Bash/search result cap in characters; default 24000.
- `PI_COST_BUDGET_USD`: Soft USD budget that turns on economy mode when spend passes it; unset by default (economy off). Goals are watched by course checks and run.hardUsd instead.
- `PI_ADAPTIVE_EFFORT`: Set to off to keep the configured thinking level in economy mode.
- `PIJEV_EFFORT`: Set to off to disable Jev-backed per-turn thinking-level routing. Jev may only lower effort below the configured ceiling, never to off, and only when the cache miss fits the switch budget.

**Related records:** `quick-commands`, `context-diagnostics`, `micro-intelligence`

**Source:** [`agent/extensions/cost-governor.ts`](../agent/extensions/cost-governor.ts), [`agent/extensions/lib/context-governor.ts`](../agent/extensions/lib/context-governor.ts), [`agent/extensions/lib/prefix-reuse.ts`](../agent/extensions/lib/prefix-reuse.ts), [`agent/extensions/lib/effort-policy.mjs`](../agent/extensions/lib/effort-policy.mjs)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

#### quick-commands

Use the installed slash-command surface for session controls, model/provider routing, plans, reminders, project graph, observations and background work.

**Entrypoints:** `pi.getCommands`, `registerCommand`

**Commands:** `/cost`, `/budget`, `/self`, `/metrics`, `/obs`, `/effort`, `/reminder`, `/goal`, `/graph`, `/provider`, `/models`, `/todos`, `/memory-prime`, `/bg`, `/tasks`, `/bg-clear`, `/logs`, `/kill`, `/subagents`, `/run`, `/subagents-doctor`, `/subagents-inspect-rpc`, `/subagents-refine`, `/subagents-fleet`, `/subagents-detach`, `/subagents-stop`, `/subagents-steer`, `/subagents-watchdog`, `/prompt-workflow`, `/google-account`, `/sys-prompt`, `/used`, `/errors`, `/commands`, `/guardian`, `/observer-book`, `/team`

**Options:**

- `pi.getCommands()`: Read the live command registry; command availability can depend on loaded extensions and configuration.
- `/self`: Current-session diagnostics.
- `/cost|/metrics|/obs`: Session accounting, metrics and observations.
- `/sys-prompt|/used|/errors|/commands|/models`: Separate-window popups: system prompt, session usage, detailed errors, command list, graphical model routing.
- `/guardian on|off|status|stats|debug`: Guardian supervision for this session only; on by default, off stops analysis and intervention.
- `/effort`: Thinking control alias owned by the extension.
- `/graph`: Open the project intelligence viewer.
- `/todos`: Show the hierarchical action plan.

**Related records:** `tool-catalog`, `context-diagnostics`, `todo-planning`, `background-tasks`

**Source:** [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts), [`agent/extensions/model-routing-config.ts`](../agent/extensions/model-routing-config.ts), [`agent/extensions/team-command.ts`](../agent/extensions/team-command.ts), [`agent/extensions/lib/session-telemetry.ts`](../agent/extensions/lib/session-telemetry.ts), [`agent/extensions/thinking.ts`](../agent/extensions/thinking.ts), [`agent/extensions/project-intelligence.ts`](../agent/extensions/project-intelligence.ts), [`agent/extensions/rpiv-todo/todo.ts`](../agent/extensions/rpiv-todo/todo.ts), [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

### communication

#### agentmail-email

Send and read email through AgentMail (outreach and inbox triage) with an environment-provided API key: inbox discovery, bounded sends with a required subject, compact inbox listing, full-text search, and single-message reads.

**Entrypoints:** `agentmail`

**Catalog tool pointers:** `agentmail`

**Options:**

- `AGENTMAIL_API_KEY`: Required environment variable; read at call time and never persisted, logged or echoed.
- `AGENTMAIL_INBOX_ID`: Default sender inbox (usually the sending address) used when a call omits inboxId.
- `AGENTMAIL_BASE_URL`: Optional endpoint override, for example another AgentMail region.
- `to|cc|bcc|replyTo|subject|text|html|labels`: Send fields; a subject and a text or html body are required, and CR/LF is rejected.
- `inboxId|limit|pageToken|from|to|subject|labels|ascending|includeSpam|includeTrash`: Inbox listing scope and filters; list rows stay compact and carry a preview, and nextPageToken pages through every page.
- `q|before|after`: Full-text search query with optional ISO timestamp bounds; rows carry per-field match highlights.
- `includeHtml`: Opt-in HTML body on a single-message read.

**Related records:** `web-and-media`, `safety-bounds`

**Source:** [`agent/extensions/agentmail.ts`](../agent/extensions/agentmail.ts), [`agent/extensions/http-tools.ts`](../agent/extensions/http-tools.ts)

**Documentation:** [`docs/EMAIL.md`](EMAIL.md)

### coordination

#### session-coordination

See peer activity in the same checkout, reserve paths, and check whether an addressed peer message was accepted across projects. Each session keeps its own goals and permissions.

**Entrypoints:** `session_coordinate`, `sibling-bridge`, `todo-plan-changed`, `session-peer-message`

**Catalog tool pointers:** `session_coordinate`

**Options:**

- `action`: Coordination operation. Values: `status`, `publish`, `clear`, `prepare_check`, `send`, `receipt`, `claim`, `release`.
- `scope`: Default checkout discovery; all explicitly lists independent roots across projects. Values: `checkout`, `all`.
- `to|recipientEpoch|message`: Send 1–2000 characters of untrusted peer advice to the full session ID and current epoch from status. Atomic inbox delivery is visible, does not wake idle inference, and never merges goals. Stale/absent recipients and full inboxes return errors.
- `messageId`: Sender-only receipt lookup: queued, accepted, unconfirmed after recipient exit, or unknown after expiry.
- `objective`: Bounded objective text, up to 240 characters.
- `note`: Bounded handoff note, up to 500 characters.
- `files`: Claim 1–32 paths inside this physical checkout for 30 minutes; release selected paths or omit files to release all. prepare_check takes 1–8 regular input files <=256 KiB each.
- `checkName|command`: Name and exact next authorized bash command to observe. This tool never executes it; freshness covers declared inputs only.
- `PI_SIBLING_STALE_WRITES`: Disable stale-read write blocking when set to off.
- `coordinationRoot`: Canonical same-checkout identity joins nested paths and symlink aliases.

**Related records:** `todo-planning`, `background-tasks`, `safety-bounds`

**Source:** [`agent/extensions/siblings.ts`](../agent/extensions/siblings.ts), [`agent/extensions/lib/sibling-state.ts`](../agent/extensions/lib/sibling-state.ts), [`agent/extensions/rpiv-todo/state/plan.ts`](../agent/extensions/rpiv-todo/state/plan.ts)

**Documentation:** [`docs/ACTION-PLANS.md`](ACTION-PLANS.md)

### diagnostics

#### context-diagnostics

Inspect selected-model full-window context occupancy and 80% automatic compaction threshold alongside separate runtime, failure, efficiency and past-session diagnostics.

**Entrypoints:** `session_self`, `self`, `cost`, `metrics`, `sys-prompt`, `used`, `errors`, `commands`

**Catalog tool pointers:** `session_self`

**Commands:** `/self`, `/cost`, `/metrics`, `/sys-prompt`, `/used`, `/errors`, `/commands`

**Options:**

- `view`: Session diagnostic view. Values: `session`, `context`, `runtime`, `failures`, `efficiency`.
- `scope`: Past-session audit scope. Values: `workspace`, `all`.
- `contextWindow`: Selected model's full context window.
- `contextWindowPercent`: Current tokens divided by full context window.
- `compactionTrigger`: Inclusive automatic threshold at 80% of full window.
- `usablePercent`: Separate output/safety headroom pressure diagnostic.

**Related records:** `memory-retrieval`, `quick-commands`, `quality-review`

**Source:** [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts), [`agent/extensions/lib/session-signals.ts`](../agent/extensions/lib/session-signals.ts), [`agent/extensions/lib/session-audit.ts`](../agent/extensions/lib/session-audit.ts), [`agent/extensions/lib/session-telemetry.ts`](../agent/extensions/lib/session-telemetry.ts)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

### discovery

#### skill-catalog

Browse and search installed SKILL.md workflows with bounded group and query pages; inspect or defer a tracked skill when a file route requests it.

**Entrypoints:** `skill_review`, `skills`

**Catalog tool pointers:** `skill_review`, `skills`

**Options:**

- `action`: Operation to perform. Values: `browse`, `search`, `inspect`, `defer`.
- `group`: Capability group id from browse.
- `query`: Case-insensitive name or description query.
- `skill`: Skill name or file path for inspect/defer.
- `reason`: Task-specific rationale required for defer.
- `limit`: Page size, 1–8.
- `offset`: Metadata page offset.

**Related records:** `tool-catalog`, `workflow-orchestration`

**Source:** [`agent/extensions/lib/skill-relevance.ts`](../agent/extensions/lib/skill-relevance.ts), [`agent/extensions/lib/capability-groups.ts`](../agent/extensions/lib/capability-groups.ts), [`agent/extensions/yunskills.ts`](../agent/extensions/yunskills.ts), [`agent/extensions/lib/yunskills.ts`](../agent/extensions/lib/yunskills.ts), [`agent/extensions/lib/local-cli.ts`](../agent/extensions/lib/local-cli.ts)

**Documentation:** [`docs/SKILLS-AND-CHECKS.md`](SKILLS-AND-CHECKS.md)

#### yunwiki

Search and read the offline semantic reference wiki (yunwiki) with live pack brief, curated prompt auto-surfacing, and selective section reads (slug#section, slug#a,b, slug#*).

**Entrypoints:** `yunwiki`

**Catalog tool pointers:** `yunwiki`

**Options:**

- `q`: Natural-language or keyword search query (typos ok).
- `ref`: Entry or section reference: slug, slug#section, slug#a,b, or slug#*.
- `list`: Browse "categories" or a category id.
- `category`: Limit search hits to one category id.
- `sort`: Result ordering. Values: `relevance`, `title`, `updated`, `size`.
- `limit`: Hits or entries per call, 1–20.
- `offset`: Pagination offset.

**Related records:** `skill-catalog`, `tool-catalog`

**Source:** [`agent/extensions/yunwiki.ts`](../agent/extensions/yunwiki.ts), [`agent/extensions/lib/local-cli.ts`](../agent/extensions/lib/local-cli.ts)

**Documentation:** [`docs/SKILLS-AND-CHECKS.md`](SKILLS-AND-CHECKS.md)

#### yunreadyuse

Discover and run read-only scripts for workspace comparisons, counts, Git, data and explicitly permitted public research.

**Entrypoints:** `yunreadyuse`

**Catalog tool pointers:** `yunreadyuse`

**Options:**

- `action`: Search, list, describe or run a script.
- `q`: Search words.
- `name`: Script name returned by discovery.
- `args`: Arguments returned by describe.
- `cwd`: Absolute workspace directory.
- `network`: Explicitly enable permitted public lookups.

**Related records:** `tool-catalog`

**Source:** [`agent/extensions/utility-tools.ts`](../agent/extensions/utility-tools.ts), [`agent/extensions/lib/yunreadyuse-client.ts`](../agent/extensions/lib/yunreadyuse-client.ts)

**Documentation:** [`docs/SKILLS-AND-CHECKS.md`](SKILLS-AND-CHECKS.md)

#### tool-catalog

Preview active tool schemas by group or query, then explicitly enable selected names while preserving the host's original authority.

**Entrypoints:** `tool_search`

**Catalog tool pointers:** `tool_search`

**Options:**

- `group`: Tool capability group id.
- `query`: Name or description search text.
- `names`: Exact tool names to enable, up to 8.
- `enable`: Enable query matches only when true.
- `limit`: Preview page size, 1–8.
- `offset`: Preview page offset.

**Related records:** `skill-catalog`, `quick-commands`

**Source:** [`agent/extensions/lib/tool-discovery.ts`](../agent/extensions/lib/tool-discovery.ts), [`agent/extensions/lib/capability-groups.ts`](../agent/extensions/lib/capability-groups.ts)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

### engineering

#### source-intelligence

Inspect bounded syntax, advisory code-noise patterns, task-ranked AST context and Git structure without executing project code; output limits and omitted coverage remain visible.

**Entrypoints:** `context_slice`, `git_info`

**Catalog tool pointers:** `context_slice`, `git_info`

**Options:**

- `paths`: Explicit source files for context_slice.
- `task`: Task identifiers used to rank context_slice results.
- `maxChars`: AST and response bounds.
- `path`: Source path for syntax or Git inspection.
- `action`: Git inspection operation; review is pre-commit risk evidence and blame summarizes line history. Values: `scope`, `status`, `diff`, `log`, `show`, `branch`, `review`, `blame`.
- `range`: blame line range such as 40,80 or 40,+20.

**Related records:** `quality-review`, `project-intelligence`, `safety-bounds`, `code-quality`

**Source:** [`agent/extensions/lib/source-check.ts`](../agent/extensions/lib/source-check.ts), [`agent/extensions/lib/code-noise.mjs`](../agent/extensions/lib/code-noise.mjs), [`agent/extensions/pi-lens/context-tools.ts`](../agent/extensions/pi-lens/context-tools.ts), [`agent/extensions/git-tools.ts`](../agent/extensions/git-tools.ts)

**Documentation:** [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)

#### code-quality

Measure duplication, code slop, prose quality and complexity without installing anything or running project code. Token clone detection (renamed clones included) across a tree or only the files changed against a revision, placeholder and debug-leftover patterns, swallowed errors, dead and unused code, stock AI-sounding prose with replacements and readability, per-function complexity, import-graph structure (cycles, orphans, hotspots, oversized files, undeclared and unused dependencies); edits automatically get high-precision hints when a new block repeats nearby or bounded cross-directory code. baseline combines source slop/security/backend/UI cues, DRY groups and structure in one call. Advisory evidence with file:line, not a quality score.

**Catalog tool pointers:** `git_info`, `lsp_diagnostics`, `lens_diagnostics`

**Options:**

- `operation`: Measurement to run. Values: `baseline`, `duplicates`, `slop`, `prose`, `complexity`, `structure`.
- `paths`: Files or directories inside the workspace; default is the workspace root.
- `changed|base`: Focus on files changed against a revision plus untracked files.
- `mode|minTokens|minLines`: Clone matching: renamed (identifiers and literals ignored) or exact, and size thresholds.

**Related records:** `source-intelligence`, `quality-review`

**Source:** [`agent/extensions/lib/code-quality.ts`](../agent/extensions/lib/code-quality.ts), [`agent/extensions/lib/code-structure.ts`](../agent/extensions/lib/code-structure.ts), [`agent/extensions/lib/source-check.ts`](../agent/extensions/lib/source-check.ts), [`agent/extensions/git-tools.ts`](../agent/extensions/git-tools.ts)

**Documentation:** [`docs/CODE-QUALITY.md`](CODE-QUALITY.md)

#### static-audits

Audit source and SVG files with local deterministic rules after every edit and as a step of the goal completion check. Security (injection, secrets, deserialization, TLS, CORS, cookies, JWT, path traversal, SSRF), backend (timeouts, N+1 queries, mass assignment, error leaks, blocking calls), efficiency, coding patterns and UI source, in JS/TS, Python, Go, PHP, shell, CSS, HTML and config files. High-severity findings and unparseable changed files reopen the goal until fixed or waived. svg_inspect (action review) scores an SVG for clipped art, theming, bloat, accessibility and active content, and writes a verified lossless optimized copy. Findings never become automatic approvals.

**Entrypoints:** `svg_inspect`

**Catalog tool pointers:** `svg_inspect`

**Options:**

- `svg_inspect.action`: inspect measures, review scores with fixes, matrix rasterizes sizes. Values: `inspect`, `review`, `matrix`.
- `svg_inspect.kind`: review: override icon/logo/illustration inference. Values: `icon`, `logo`, `illustration`.
- `svg_inspect.optimize|precision|outputDir`: review: write verified lossless copies into a fresh git-ignored folder; the original is untouched.

**Related records:** `code-quality`, `quality-review`, `design-studio`

**Source:** [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts), [`agent/extensions/lib/code-audit.ts`](../agent/extensions/lib/code-audit.ts), [`agent/extensions/lib/svg-analysis.ts`](../agent/extensions/lib/svg-analysis.ts), [`agent/extensions/lib/source-check.ts`](../agent/extensions/lib/source-check.ts), [`agent/extensions/lib/small-tools.ts`](../agent/extensions/lib/small-tools.ts)

**Documentation:** [`docs/CODE-AUDIT.md`](CODE-AUDIT.md)

#### rendered-design-review

Collect rendered typography, spacing, surface effects, solid-color text contrast, overflow, motion and bounded placeholder/adjacent-label repetition, animated status pills, copy density, font proliferation, heavy border panels and quantified-claim evidence candidates. Compare viewport/state screenshots using design skills; intentional repetition is allowed, with no aesthetic score or compliance claim.

**Catalog tool pointers:** `render_see`, `browser_session`

**Options:**

- `source`: Local HTML or HTTP(S) page, inspected in the existing isolated browser.
- `width|height|colorScheme|reducedMotion`: Explicit responsive/theme/motion test condition.
- `output`: text for measurements; both includes pixels for vision-capable models. Values: `text`, `both`.

**Related records:** `web-and-media`, `source-intelligence`

**Source:** [`agent/extensions/render-and-wait.ts`](../agent/extensions/render-and-wait.ts), [`agent/scripts/render-design-state.mjs`](../agent/scripts/render-design-state.mjs), [`agent/scripts/render-noise-state.mjs`](../agent/scripts/render-noise-state.mjs)

**Documentation:** [`docs/ASYNC-AND-STUDIO.md`](ASYNC-AND-STUDIO.md)

#### bounded-operations

Search explicit workspace roots and local Maildir/mbox exports with scan limits, source hashes and stale-page rejection.

**Entrypoints:** `workspace_search`

**Catalog tool pointers:** `workspace_search`

**Options:**

- `root|path`: Explicit workspace-contained root or local mail export; hidden content is opt-in.
- `query|mode|kind`: Literal content/path or mail-field search; bounded and paginated.
- `snapshot|message_hash`: Current snapshot identity required for continuation or reading mail.

**Related records:** `source-intelligence`, `memory-evidence`, `safety-bounds`

**Source:** [`agent/extensions/utility-tools.ts`](../agent/extensions/utility-tools.ts), [`agent/extensions/lib/utility-mcp/local_operations.py`](../agent/extensions/lib/utility-mcp/local_operations.py)

**Documentation:** [`docs/ASYNC-AND-STUDIO.md`](ASYNC-AND-STUDIO.md)

### memory

#### memory-retrieval

Read durable global/project notes, scratchpad and daily logs; search prior memory with qmd keyword, semantic or deep modes and check search health.

**Entrypoints:** `memory_read`, `memory_search`, `memory_status`, `memory-prime`

**Catalog tool pointers:** `memory_read`, `memory_search`, `memory_status`

**Commands:** `/memory-prime`

**Options:**

- `target`: Memory read target. Values: `long_term`, `project`, `scratchpad`, `daily`, `list`.
- `date`: Daily log date in YYYY-MM-DD form.
- `query`: Prior-memory search text.
- `mode`: qmd search mode. Values: `keyword`, `semantic`, `deep`.
- `limit`: Search result bound.
- `scope`: Memory priming scope. Values: `project`, `global`.
- `on|off`: Control selective memory priming, enabled by default with project/task relevance checks.

**Related records:** `memory-notes`, `memory-evidence`, `context-diagnostics`

**Source:** [`agent/extensions/pi-memory/index.ts`](../agent/extensions/pi-memory/index.ts), [`agent/extensions/pi-memory/priming.ts`](../agent/extensions/pi-memory/priming.ts)

**Documentation:** [`docs/LOCAL-INTELLIGENCE.md`](LOCAL-INTELLIGENCE.md)

#### memory-notes

Record future-session notes, project-scoped decisions and checklist state, with recoverable forget/restore operations and bounded compaction handoffs.

**Entrypoints:** `memory_write`, `scratchpad`, `memory_forget`, `memory_restore`

**Catalog tool pointers:** `memory_write`, `scratchpad`, `memory_forget`, `memory_restore`

**Options:**

- `target`: Write target. Values: `long_term`, `project`, `daily`.
- `content`: Markdown note to append.
- `mode`: Write mode; append is the supported mode. Values: `append`.
- `action`: Scratchpad or restore operation.
- `match`: Case-insensitive memory_forget match.
- `recoveryId`: Recovery record id for memory_restore.
- `text`: Scratchpad item or substring.

**Related records:** `memory-retrieval`, `memory-evidence`, `todo-planning`

**Source:** [`agent/extensions/pi-memory/index.ts`](../agent/extensions/pi-memory/index.ts), [`agent/extensions/pi-memory/priming.ts`](../agent/extensions/pi-memory/priming.ts), [`agent/extensions/pi-memory/mutation.ts`](../agent/extensions/pi-memory/mutation.ts)

**Documentation:** [`docs/LOCAL-INTELLIGENCE.md`](LOCAL-INTELLIGENCE.md)

#### memory-evidence

Keep small verbatim project observations with SHA256 provenance and retrieve unchanged evidence from the active session branch; inferred claims and unattributed URLs are rejected.

**Entrypoints:** `handoff_capsule`

**Catalog tool pointers:** `handoff_capsule`

**Options:**

- `action`: Evidence cache operation. Values: `put`, `query`.
- `source`: Local project source path or attributable source id.
- `quote`: Verbatim observation to cache.
- `query`: Evidence relevance query.
- `claims`: Up to 12 quotations/interpretations with explicit source excerpts and optional expected hashes; matches establish provenance, never real-world truth.
- `goal`: Goal used to build a handoff capsule.
- `items`: Bounded context items for scoring or capsule extraction.
- `maxChars`: Capsule output bound; default 2200.

**Related records:** `memory-notes`, `memory-retrieval`, `context-diagnostics`

**Source:** [`agent/extensions/pi-memory/context-tools.ts`](../agent/extensions/pi-memory/context-tools.ts), [`agent/extensions/pi-memory/context-salience.ts`](../agent/extensions/pi-memory/context-salience.ts)

**Documentation:** [`docs/LOCAL-INTELLIGENCE.md`](LOCAL-INTELLIGENCE.md)

### models

#### agent-model-management

List executable agents and their capabilities and inspect or edit scoped definitions. Each agent has a role (main, helper or legwork) that runs on the model set with /team, the session's model unless set; its thinking level starts at the session ceiling and Jev steps it down once, from the brief.

**Entrypoints:** `subagent`, `action:list`, `action:get`, `action:create`, `action:update`

**Catalog tool pointers:** `subagent`

**Commands:** `/subagents`, `/subagents-doctor`

**Options:**

- `action`: Management operation. Values: `list`, `get`, `create`, `update`, `delete`, `eject`, `disable`, `enable`, `reset`.
- `agent`: Agent name or alias.
- `agentScope`: Definition scope. Values: `user`, `project`, `both`.
- `capabilities`: Include compact executable capability rows for list.
- `config`: Agent config object or JSON for create/update.
- `skill`: Declared child skill name(s).

**Related records:** `subagent-dispatch`, `provider-routing`, `skill-catalog`

**Source:** [`agent/extensions/pi-subagents/src/agents/agent-management.ts`](../agent/extensions/pi-subagents/src/agents/agent-management.ts), [`agent/extensions/pi-subagents/src/extension/schemas.ts`](../agent/extensions/pi-subagents/src/extension/schemas.ts), [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts)

**Documentation:** [`docs/SUBAGENT-CONTRACTS.md`](SUBAGENT-CONTRACTS.md)

#### free-models

Legwork children run on the best measured free OpenRouter model while the account's daily free requests last, and fall back through the next ones to the role's own model. Models are scored by a short probe and by their children's results; /team shows what is usable now and team.free turns it off.

**Entrypoints:** `team.free`, `/team`, `legwork role`

**Commands:** `/team`

**Options:**

- `team.free`: Use free OpenRouter models for legwork children. Values: `on`, `off`.

**Related records:** `agent-model-management`, `provider-routing`

**Source:** [`agent/extensions/free-models.ts`](../agent/extensions/free-models.ts), [`agent/extensions/lib/free-models.ts`](../agent/extensions/lib/free-models.ts), [`agent/extensions/pi-subagents/src/runs/shared/session-model.ts`](../agent/extensions/pi-subagents/src/runs/shared/session-model.ts)

**Documentation:** [`docs/TEAM.md`](TEAM.md)

#### provider-routing

Inspect and persist OpenRouter provider selection pins for the selected model, with soft order, hard only, metric sorting or raw routing JSON.

**Entrypoints:** `provider`, `models.json providers.openrouter.modelOverrides`

**Commands:** `/provider`

**Options:**

- `subcommand`: Provider command operation. Values: `list`, `status`, `order`, `only`, `sort`, `clear`, `reset`, `json`.
- `model`: Optional selected or provider/model target.
- `tag`: Exact endpoint tag returned by the live endpoint listing.
- `sort key`: Endpoint metric used by sort. Values: `price`, `latency`, `throughput`, `uptime`.
- `json.only|order|ignore`: Endpoint tag arrays in raw routing JSON.
- `json.allow_fallbacks`: Boolean fallback policy in raw routing JSON.

**Related records:** `agent-model-management`

**Source:** [`agent/extensions/provider-cmd.ts`](../agent/extensions/provider-cmd.ts), [`agent/extensions/pi-subagents/src/runs/shared/openrouter-endpoints.ts`](../agent/extensions/pi-subagents/src/runs/shared/openrouter-endpoints.ts)

**Documentation:** [`docs/MODEL-ROUTING.md`](MODEL-ROUTING.md)

#### local-intelligence

Local ML/statistical evidence ranking, context scoring and extractive handoffs; optional Kompress SLM paragraph selection. Automatic helpers run only when configured and eligible; discovery neither loads models nor starts inference.

**Entrypoints:** `handoff_capsule`, `session_self`

**Catalog tool pointers:** `handoff_capsule`, `session_self`

**Options:**

- `handoff_capsule`: Prepare a short extractive handoff instead of copying an entire session.
- `automatic preprocessing`: Optional local SLM selects original paragraphs; unavailable workers preserve source text. No direct inference tool is implied.

**Related records:** `memory-evidence`, `context-diagnostics`, `skill-catalog`

**Source:** [`agent/extensions/lib/local-intelligence.mjs`](../agent/extensions/lib/local-intelligence.mjs), [`agent/extensions/lib/mini-preprocessor.ts`](../agent/extensions/lib/mini-preprocessor.ts), [`agent/extensions/pi-memory/context-tools.ts`](../agent/extensions/pi-memory/context-tools.ts)

**Documentation:** [`docs/LOCAL-INTELLIGENCE.md`](LOCAL-INTELLIGENCE.md)

#### micro-intelligence

Shared Needle3, Kompress and Jev helpers for discovery ranking, source selection, prompt analysis, evidence triage and one conservative per-turn thinking-level decision; deterministic owners retain safety and completion authority.

**Entrypoints:** `micro_status`

**Catalog tool pointers:** `micro_status`

**Options:**

- `PI_MICRO_INTELLIGENCE`: Set to off to disable the lifecycle extension; routing, eligibility, safety and truth stay with existing owners.
- `PI_NEEDLE`: Set to off to disable Needle re-ranking, or PI_NEEDLE_SHADOW=1 to measure without applying.
- `PI_JEV`: Set to off to disable remote Jev calls. When enabled, bounded task/request excerpts (maximum 32768 characters) may be sent to OpenRouter.
- `PI_RERANK_MODEL|VOYAGE_API_KEY`: Configure remote memory refinement after Needle; unavailable remote inference retains local order.

**Related records:** `local-intelligence`, `tool-catalog`, `skill-catalog`, `context-diagnostics`

**Source:** [`agent/extensions/micro-intelligence.ts`](../agent/extensions/micro-intelligence.ts), [`agent/extensions/lib/needle-runtime.ts`](../agent/extensions/lib/needle-runtime.ts), [`agent/extensions/lib/jev-client.ts`](../agent/extensions/lib/jev-client.ts), [`agent/extensions/lib/micro-intelligence/metrics.ts`](../agent/extensions/lib/micro-intelligence/metrics.ts)

**Documentation:** [`docs/MICRO-INTELLIGENCE.md`](MICRO-INTELLIGENCE.md)

### orchestration

#### subagent-dispatch

Launch one child, native parallel tasks or a sequential chain with explicit context, model, skills, output and acceptance controls.

**Entrypoints:** `subagent`, `bg_wait`, `runs.run`, `runs.all`, `runs.steer`, `runs.status`

**Catalog tool pointers:** `subagent`, `bg_wait`

**Commands:** `/run`, `/subagents`, `/subagents-stop`, `/subagents-steer`, `/subagents-detach`

**Options:**

- `agent`: Named child agent for one-child execution or management.
- `task`: Optional one-child prompt.
- `tasks`: 1–64 native parallel child objects.
- `chain`: 1–64 sequential child objects; previous output can flow forward.
- `commonTask`: Shared brief for native tasks or chain.
- `async`: Run composite or child work in the background.
- `context`: Child context mode. Values: `fresh`, `fork`, `profile`.
- `model`: Explicit provider/id route with optional :thinking suffix.
- `thinking`: Thinking level for supported control actions.
- `skill`: Child skill name, names, or false.
- `cwd`: Execution project working directory (workdir).
- `worktree`: Use managed per-child Git isolation.
- `output`: Inline output path or false.
- `timeoutMs`: Positive execution timeout.
- `acceptance`: Structured completion contract.
- `gate`: Host gate command, mutually exclusive with acceptance.

**Related records:** `workflow-orchestration`, `agent-model-management`, `background-tasks`, `fanout-execution`

**Source:** [`agent/extensions/pi-subagents/src/extension/index.ts`](../agent/extensions/pi-subagents/src/extension/index.ts), [`agent/extensions/pi-subagents/src/extension/schemas.ts`](../agent/extensions/pi-subagents/src/extension/schemas.ts), [`agent/extensions/pi-subagents/src/extension/public-execution.ts`](../agent/extensions/pi-subagents/src/extension/public-execution.ts), [`agent/extensions/pi-subagents/src/intercom/result-intercom.ts`](../agent/extensions/pi-subagents/src/intercom/result-intercom.ts)

**Documentation:** [`docs/SUBAGENT-CONTRACTS.md`](SUBAGENT-CONTRACTS.md)

#### workflow-orchestration

Run extension-owned review/run-ci resources or repeatable prompt workflows with bounded arguments and explicit foreground/background flags.

**Entrypoints:** `subagent`, `workflow`, `workflowScript`, `workflowScriptPath`, `prompt-workflow`

**Catalog tool pointers:** `subagent`

**Commands:** `/prompt-workflow`

**Options:**

- `workflow`: Named resource; currently review or run-ci. Values: `review`, `run-ci`.
- `args.task`: Required non-empty task for review.
- `args.command`: run-ci command. Values: `npm test`, `npm run typecheck`.
- `args.timeoutMs`: run-ci timeout, 1–86400000.
- `workflowScript`: Inline filesystem-free workflow body for supported maintenance sessions.
- `workflowScriptPath`: Workflow file path relative to request cwd.
- `async`: Background execution flag.
- `--fork`: Prompt-workflow child context override.
- `--fresh`: Prompt-workflow fresh-context override.
- `--bg|--async`: Prompt-workflow background flag.
- `--subagent`: Prompt-workflow agent override.

**Related records:** `subagent-dispatch`, `prompt-workflows`, `quality-review`

**Source:** [`agent/extensions/pi-subagents/src/workflows/workflow-resources.ts`](../agent/extensions/pi-subagents/src/workflows/workflow-resources.ts), [`agent/extensions/pi-subagents/src/extension/public-execution.ts`](../agent/extensions/pi-subagents/src/extension/public-execution.ts), [`agent/extensions/pi-subagents/src/extension/schemas.ts`](../agent/extensions/pi-subagents/src/extension/schemas.ts), [`agent/extensions/pi-subagents/src/slash/prompt-workflows.ts`](../agent/extensions/pi-subagents/src/slash/prompt-workflows.ts)

**Documentation:** [`docs/SUBAGENT-CONTRACTS.md`](SUBAGENT-CONTRACTS.md)

#### prompt-workflows

Discover package, user and project Markdown prompt workflows, substitute positional arguments and optionally chain their outputs.

**Entrypoints:** `prompt-workflow`, `getPromptDirectories`, `discoverPromptWorkflows`

**Commands:** `/prompt-workflow`

**Options:**

- `list`: List discovered prompt workflows.
- `$ARGUMENTS|$@`: Substitute all runtime arguments in a prompt body.
- `$1..$N`: Substitute one positional runtime argument.
- `${N:-fallback}`: Use a fallback when a positional argument is absent.
- `chain`: Frontmatter workflow names joined by ' -> '.
- `--fork`: Run with fork context.
- `--fresh`: Run with fresh context.
- `--bg|--async`: Run the workflow in the background.
- `--subagent`: Override the declared agent.

**Related records:** `workflow-orchestration`, `subagent-dispatch`

**Source:** [`agent/extensions/pi-subagents/src/slash/prompt-workflows.ts`](../agent/extensions/pi-subagents/src/slash/prompt-workflows.ts), [`agent/extensions/pi-subagents/src/shared/prompt-resources.ts`](../agent/extensions/pi-subagents/src/shared/prompt-resources.ts)

**Documentation:** [`docs/SUBAGENT-CONTRACTS.md`](SUBAGENT-CONTRACTS.md)

#### fanout-execution

Fan-out (formerly swarm and fusion): run separable investigations or competing approaches as parallel children, preserve each outcome, failure and acceptance evidence, and merge outputs deterministically with provenance (duplicate, complementary and conflicting sections stay visible for parent review).

**Entrypoints:** `subagent.tasks`, `runs.all`, `runs.recover`, `runs.fuse`, `runs.fuseFragments`, `todo.execution:fanout`

**Catalog tool pointers:** `subagent`, `todo`

**Options:**

- `tasks`: Parallel child array with agent/task and per-child options.
- `commonTask`: Shared brief injected into every child.
- `concurrency`: Positive native task concurrency.
- `async`: Keep the composite running without blocking the parent.
- `runs.recover`: Build a bounded respawn plan for failed fan-out members.
- `runs.fuse`: Merge text outputs or ```fragment blocks from a completed run set.
- `fragments[].kind`: Fragment classification. Values: `duplicate`, `complementary`, `conflict`.
- `execution`: Todo execution annotation. Values: `fanout`.

**Related records:** `subagent-dispatch`, `todo-planning`, `agent-model-management`, `quality-review`

**Source:** [`agent/extensions/pi-subagents/src/runs/shared/fanout.ts`](../agent/extensions/pi-subagents/src/runs/shared/fanout.ts), [`agent/extensions/pi-subagents/src/workflows/scripted-workflow.ts`](../agent/extensions/pi-subagents/src/workflows/scripted-workflow.ts), [`agent/extensions/rpiv-todo/tool/types.ts`](../agent/extensions/rpiv-todo/tool/types.ts)

**Documentation:** [`docs/MODEL-ROUTING.md`](MODEL-ROUTING.md)

### planning

#### todo-planning

Maintain a durable hierarchical plan with dependencies, execution annotations, file scopes and evidence-backed completion.

**Entrypoints:** `todo`, `todos`

**Catalog tool pointers:** `todo`

**Commands:** `/todos`

**Options:**

- `action`: Plan mutation. Values: `create`, `update`, `list`, `get`, `delete`, `clear`, `batch`.
- `view`: List projection. Values: `tree`, `frontier`.
- `execution`: Native orchestration annotation. Values: `self`, `subagent`, `fanout`.
- `parentId|blockedBy`: Hierarchy and dependency ids.
- `files`: Explicit relative paths in a task scope.
- `acceptance|evidence`: Completion contract and observed verification.
- `refs`: Project fact, observation or source references.
- `operations`: Atomic create/update/delete batch, up to 32.

**Related records:** `session-coordination`, `fanout-execution`, `memory-notes`

**Source:** [`agent/extensions/rpiv-todo/todo.ts`](../agent/extensions/rpiv-todo/todo.ts), [`agent/extensions/rpiv-todo/tool/types.ts`](../agent/extensions/rpiv-todo/tool/types.ts), [`agent/extensions/rpiv-todo/state/plan.ts`](../agent/extensions/rpiv-todo/state/plan.ts)

**Documentation:** [`docs/ACTION-PLANS.md`](ACTION-PLANS.md)

#### goal-tracking

Set a /goal with numbered criteria backed by observed evidence. Finish in one complete call with a results batch; check is optional diagnostics. A fully verified settled goal closes without a bookkeeping model turn. Content-bound static checks reuse identical files; plain documentation updates do not create test debt. Criteria and verification survive resume and compaction. Open work uses bounded, stall-aware continuations; an interrupt pauses the goal.

**Entrypoints:** `goal`, `goal-anchor`

**Catalog tool pointers:** `goal`

**Commands:** `/goal`

**Options:**

- `action`: Evidence and lifecycle step. Values: `status`, `met`, `waive`, `criteria`, `blocked`, `complete`.
- `id|evidence`: Criterion id and what was observed (command and result, file and line, screenshot finding).
- `PI_GOAL`: Disable the goal system when set to 0. Values: `0`.

**Related records:** `todo-planning`, `session-coordination`

**Source:** [`agent/extensions/goal.ts`](../agent/extensions/goal.ts), [`agent/extensions/lib/goal-state.ts`](../agent/extensions/lib/goal-state.ts), [`agent/extensions/lib/completion-gate.ts`](../agent/extensions/lib/completion-gate.ts)

**Documentation:** [`docs/GOAL.md`](GOAL.md)

### project

#### project-intelligence

Query and maintain project-scoped architecture and dependency evidence, inspect versions and impact, or open the live graph viewer.

**Entrypoints:** `project_intel`, `graph`, `project_intelligence`

**Catalog tool pointers:** `project_intel`

**Commands:** `/graph`

**Options:**

- `action`: Graph operation. Values: `query`, `impact`, `inspect`, `update`, `record`, `retract`, `refresh`, `health`, `history`.
- `query|focus`: Search text or exact entity key.
- `direction`: Impact traversal direction. Values: `incoming`, `outgoing`, `both`.
- `hops`: Traversal depth, 0–6.
- `limit`: Candidate bound, 1–40.
- `maxChars`: Response bound, 400–6000.
- `types|relations`: Entity or relationship filters.
- `expectedVersion`: Required optimistic version for updates.

**Related records:** `quality-review`, `todo-planning`, `source-intelligence`

**Source:** [`agent/extensions/project-intelligence.ts`](../agent/extensions/project-intelligence.ts), [`agent/extensions/lib/project-intelligence/query.mjs`](../agent/extensions/lib/project-intelligence/query.mjs), [`agent/extensions/lib/project-intelligence/store.mjs`](../agent/extensions/lib/project-intelligence/store.mjs)

**Documentation:** [`docs/PROJECT-INTELLIGENCE.md`](PROJECT-INTELLIGENCE.md)

### review

#### quality-review

Run or inspect bounded read-only aspect reviews, then accept or block only with retained independent evidence and explicit rationale.

**Entrypoints:** `quality_review`, `quality-review-followup`

**Catalog tool pointers:** `quality_review`

**Options:**

- `action`: Review lifecycle operation. Values: `inspect`, `review`, `assess`.
- `disposition`: Assessment outcome. Values: `accepted`, `blocked`.
- `reason`: Evidence-based assessment rationale, 20–1200 characters.
- `dismissals`: Blocking finding ids with concrete dismissal reasons.

**Related records:** `project-intelligence`, `source-intelligence`

**Source:** [`agent/extensions/lib/quality-review.ts`](../agent/extensions/lib/quality-review.ts), [`agent/extensions/lib/quality-review-signals.ts`](../agent/extensions/lib/quality-review-signals.ts)

**Documentation:** [`docs/RECOVERY-AND-TESTING.md`](RECOVERY-AND-TESTING.md)

#### review-coordination

Coordinate distinct review kinds (quality, project, error) with trivial-work suppression, stuck-signal gating and cooldowns; the main agent stays the invoker.

**Entrypoints:** `review-coordinator`, `quality_review`, `prompt-workflow council`, `subagent worker briefs`

**Catalog tool pointers:** `quality_review`, `subagent`

**Options:**

- `kind`: Review kind with a distinct purpose and owner. Values: `quality`, `project`, `error`, `council`, `fanout`.
- `isTrivialChangeRequest`: Formatting/lint/trivial-cleanup suppression for automatic checks.
- `evaluateStuckSignal`: Strong stuck-pattern detection with transient exclusion.
- `shouldSuggestReview`: Cooldown, session-cap and recent-run gating for suggestions.

**Related records:** `quality-review`, `subagent-dispatch`

**Source:** [`agent/extensions/lib/review-coordinator.ts`](../agent/extensions/lib/review-coordinator.ts)

**Documentation:** [`docs/REVIEWS-AND-COUNCILS.md`](REVIEWS-AND-COUNCILS.md)

#### session-observer

Periodic independent reviewer that talks to the main agent about the live session, grounded in the Observer Book: 58 doctrine chapters (engineering, design, color, typography, web, media, operations, science, marketing, communication and more) selected by deterministic session triggers, plus per-project margin notes it keeps; advisory only, never authority.

**Entrypoints:** `agent_start`, `agent_settled`, `/observer-book`

**Commands:** `/observer-book`

**Options:**

- `/observer-book [toc|read <id>|margins [clear]|on|off]`: Read the book and its current selection, manage this project's margin notes, or disable the book for this session.
- `PI_OBSERVER_BOOK`: Set to off to review without the book.
- `PI_OBSERVER_BOOK_DIR`: Directory of extra user chapters (default ~/.pi/settings/observer-book); off disables user chapters.
- `PI_OBSERVER_MARGINS|PI_OBSERVER_MARGINS_DIR`: Disable margin notes or relocate their per-project store (default under the agent memory directory).
- `PI_SESSION_OBSERVER`: Set to off to disable periodic observation entirely; the observer runs on the session model.

**Related records:** `quality-review`, `review-coordination`, `micro-intelligence`, `session-coordination`

**Source:** [`agent/extensions/session-observer.ts`](../agent/extensions/session-observer.ts), [`agent/extensions/lib/session-observer.ts`](../agent/extensions/lib/session-observer.ts), [`agent/extensions/lib/observer-book.ts`](../agent/extensions/lib/observer-book.ts)

**Documentation:** [`docs/SESSION-OBSERVER.md`](SESSION-OBSERVER.md)

### safety

#### safety-bounds

Inspect host/session dependencies with bash before guarded operations; run disposable experiments with path, process, resource and authority boundaries. Recognized connectivity, power and session-destructive shell commands are blocked; unavailable isolation fails closed.

**Entrypoints:** `sandbox_run`, `filesystem-safety`, `harness:mutation-preflight`

**Catalog tool pointers:** `sandbox_run`, `git_info`

**Options:**

- `command`: Inline sandbox Bash script.
- `files[].path`: Relative disposable destination.
- `files[].content|source`: Exactly one inline fixture or project source.
- `timeoutMs`: Sandbox execution timeout, 1000–120000.
- `background`: Opt in to the existing background-task owner for disposable experiments; completion arrives without polling.
- `maxOutputBytes`: Sandbox output bound, 1024–65536.
- `PI_WRITE_DEGENERATION`: Disable the repeated-write degeneration heuristic only when set to 0. Values: `0`.
- `PI_SIBLING_STALE_WRITES`: Restore advisory-only sibling write behavior when off.

**Related records:** `session-coordination`, `subagent-dispatch`, `quick-commands`

**Source:** [`agent/extensions/sandbox.ts`](../agent/extensions/sandbox.ts), [`agent/extensions/filesystem-safety.ts`](../agent/extensions/filesystem-safety.ts), [`agent/extensions/lib/host-operation-safety.ts`](../agent/extensions/lib/host-operation-safety.ts), [`agent/extensions/siblings.ts`](../agent/extensions/siblings.ts)

**Documentation:** [`docs/SECURITY.md`](SECURITY.md)

### web_media

#### site-seo

Proactive public-site SEO: route purpose and content planning, built HTML inspection, bounded same-origin robots/sitemap/link-graph/canonical/status/hreflang/schema/media/cache audits, and synchronized public sitemap/index, llms.txt, feed and entity-graph generation. Public website/content work stages the tools automatically; private apps remain excluded. Raw, rendered, editorial, factual, freshness and performance evidence remain distinct.

**Entrypoints:** `seo_toolkit`

**Catalog tool pointers:** `seo_toolkit`, `web_probe`, `web_search`, `fetch_content`, `render_see`, `browser_session`

**Options:**

- `action`: Plan, inspect raw built HTML, audit served pages, generate discovery artifacts, or page an existing snapshot. Values: `plan`, `inspect`, `audit`, `discovery`, `report`.
- `scope`: Public/private/unknown intent; private scope performs no network/generation.
- `pages`: Reviewed canonical route purpose, query intent and real dates.
- `maxPages|offset|view|resultId`: Bounded crawl and paginated evidence; report reuses session snapshots without refetching.
- `path|html|url|canonicalOrigin`: Built HTML source or served public URL and canonical origin.

**Related records:** `web-and-media`, `workflow-orchestration`, `source-intelligence`

**Source:** [`agent/extensions/pi-web-access/seo-toolkit.ts`](../agent/extensions/pi-web-access/seo-toolkit.ts), [`agent/extensions/pi-web-access/seo-document.ts`](../agent/extensions/pi-web-access/seo-document.ts), [`agent/extensions/pi-web-access/seo-audit.ts`](../agent/extensions/pi-web-access/seo-audit.ts), [`agent/extensions/pi-web-access/seo-discovery.ts`](../agent/extensions/pi-web-access/seo-discovery.ts), [`agent/extensions/lib/seo-policy.ts`](../agent/extensions/lib/seo-policy.ts), [`agent/extensions/lib/task-pipelines.ts`](../agent/extensions/lib/task-pipelines.ts), [`agent/extensions/lib/session-hooks.ts`](../agent/extensions/lib/session-hooks.ts)

**Documentation:** [`docs/SITE-SEO.md`](SITE-SEO.md)

#### web-and-media

Search and read web sources, operate browser tabs with DOM refs, screenshots, console JavaScript and condition waits, ask for CAPTCHA help, and analyze local media through bounded tools.

**Entrypoints:** `web_search`, `source_check`, `fetch_content`, `get_search_content`, `web_research`, `web_probe`, `github_search`, `browser_session`, `chrome`, `render_see`, `media_info`, `video_frames`, `audio_analyze`, `music_compose`

**Catalog tool pointers:** `web_search`, `source_check`, `fetch_content`, `get_search_content`, `web_research`, `web_probe`, `github_search`, `browser_session`, `chrome`, `render_see`, `media_info`, `video_frames`, `audio_analyze`, `music_compose`

**Commands:** `/websearch`, `/search`, `/curator`, `/google-account`

**Options:**

- `query|queries`: One or several search angles.
- `provider`: Configured search route or explicit provider list.
- `fallbackProviders`: Research routes tried after an empty or failed preceding route.
- `sourceUrls`: Known HTTP sources for bounded background research.
- `readPages`: Research source page bound, 0–8.
- `recencyFilter|domainFilter`: Search narrowing filters.
- `workflow`: Search workflow. Values: `none`, `summary-review`, `auto-summary`.
- `url|urls`: Web or local source targets.
- `mode`: Fetch mode. Values: `readable`, `raw`, `answer`.
- `github_search.action`: GitHub operation: ranked repository search over several angles, a project's user requests by reactions, code search (token), or one repository's fact sheet. Values: `repos`, `issues`, `code`, `repo`.
- `action`: Browser or media operation selected by the tool schema.
- `session|tab|ref|frame`: Reuse owned browser handles and fresh DOM targets, including popup tabs and iframe ids.
- `kind|state|timeoutMs`: Browser waits or verification: exact text, element state or a boolean page predicate. verify executes predicates once and charges the script action budget.
- `query|offset|maxChars|limit`: Find controls by words with find (optional role and limit); search and paginate rendered text with read (offset and maxChars).
- `reason`: request_help asks the user about a blocking verification challenge with a screenshot.
- `path|times|count|width|height`: Local media and frame bounds.

**Related records:** `source-intelligence`, `safety-bounds`, `background-tasks`

**Source:** [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts), [`agent/extensions/pi-web-access/research-jobs.ts`](../agent/extensions/pi-web-access/research-jobs.ts), [`agent/extensions/pi-web-access/web-probe.ts`](../agent/extensions/pi-web-access/web-probe.ts), [`agent/extensions/pi-web-access/github-search.ts`](../agent/extensions/pi-web-access/github-search.ts), [`agent/extensions/pi-web-access/github-rest.ts`](../agent/extensions/pi-web-access/github-rest.ts), [`agent/extensions/lib/browser-session.ts`](../agent/extensions/lib/browser-session.ts), [`agent/extensions/yunuschrome.ts`](../agent/extensions/yunuschrome.ts), [`agent/extensions/lib/yunuschrome.ts`](../agent/extensions/lib/yunuschrome.ts), [`agent/extensions/lib/workspace-page.ts`](../agent/extensions/lib/workspace-page.ts), [`agent/extensions/render-and-wait.ts`](../agent/extensions/render-and-wait.ts), [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts)

**Documentation:** [`docs/ISOLATION-AND-WEB.md`](ISOLATION-AND-WEB.md)

#### desktop-control

Capture and operate the approved local Linux desktop. X11 covers window listing, focus, screenshots and input; on Wayland it only covers XWayland windows. The Wayland screenshot portal does not inject input.

**Entrypoints:** `computer_use`

**Catalog tool pointers:** `computer_use`

**Options:**

- `action`: Inspect availability, look at the desktop, or send input after approval. Values: `status`, `screenshot`, `windows`, `focus`, `move`, `click`, `drag`, `scroll`, `type`, `key`, `wait`, `batch`.
- `window|region`: Capture a window or rectangle; coordinates use the latest scaled screenshot.
- `steps|screenshot`: Run 1–10 ordered input steps, with an optional final screenshot.

**Related records:** `web-and-media`, `safety-bounds`

**Source:** [`agent/extensions/computer-use.ts`](../agent/extensions/computer-use.ts), [`agent/extensions/lib/computer-use.ts`](../agent/extensions/lib/computer-use.ts), [`agent/scripts/computer-use-portal.py`](../agent/scripts/computer-use-portal.py), [`agent/scripts/computer-use-input.py`](../agent/scripts/computer-use-input.py)

**Documentation:** [`docs/COMPUTER-USE.md`](COMPUTER-USE.md)

#### creative-studio

Author editable local 3D scenes and fixed-clock animations, render H.264 video and posters, compose clip transitions and mix local audio. Three.js studio/clay/toon/wireframe styles, keyframes, camera and lights; no hosted generation or model calls.

**Entrypoints:** `audio_mix`

**Catalog tool pointers:** `audio_mix`, `music_compose`, `media_info`, `video_frames`, `audio_analyze`

**Options:**

- `scene`: Versioned declarative objects, materials, camera, lights and keyframes; inspect the live schema for bounds.
- `outputDir`: Fresh workspace artifact directory; originals preserved.
- `path`: Local scene or media source, never a URL.
- `clips|tracks`: Explicit bounded timeline and audio inputs, with decode verification.

**Related records:** `web-and-media`, `background-tasks`

**Source:** [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts), [`agent/extensions/lib/media-timeline.ts`](../agent/extensions/lib/media-timeline.ts)

**Documentation:** [`docs/ASYNC-AND-STUDIO.md`](ASYNC-AND-STUDIO.md)

#### video-studio

One film engine and the tools around any footage: video_project scaffolds, checks and equips cinetic's Remotion starter (one timeline.ts for picture, cues and sound; three.js ready), video_render renders stills, previews and the motion-blurred master through its scripts, narration_tts speaks with ElevenLabs, a configured speech model or local Piper, audio_generate makes music and effects, video_browser records real website takes, and video_qa checks a master's picture, loudness, sync and transcript.

**Entrypoints:** `video_project`, `video_render`, `video_qa`, `narration_tts`, `video_browser`, `audio_generate`

**Catalog tool pointers:** `video_project`, `video_render`, `video_qa`, `narration_tts`, `video_browser`, `audio_generate`, `video_frames`, `media_info`, `audio_analyze`, `audio_mix`, `music_compose`

**Options:**

- `action`: video_project: status, install (Python tools for render and QA scripts), init (scaffold and install a film), check (TypeScript, lint-film, beat grid). Values: `status`, `install`, `init`, `check`.
- `mode`: video_render: stills with a contact sheet, preview through render.sh, or the motion-blurred final. Values: `stills`, `preview`, `final`.
- `dir`: Film folder inside the workspace (src/timeline.ts).
- `backend`: narration_tts: auto, elevenlabs or piper. Values: `auto`, `elevenlabs`, `piper`.

**Related records:** `creative-studio`, `web-and-media`, `background-tasks`, `3d-studio`

**Source:** [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts), [`agent/extensions/lib/film.ts`](../agent/extensions/lib/film.ts), [`agent/extensions/lib/video-studio.ts`](../agent/extensions/lib/video-studio.ts), [`agent/extensions/lib/video-review-evidence.ts`](../agent/extensions/lib/video-review-evidence.ts), [`agent/extensions/lib/video-color-evidence.ts`](../agent/extensions/lib/video-color-evidence.ts), [`agent/extensions/lib/media-model-routing.ts`](../agent/extensions/lib/media-model-routing.ts), [`agent/extensions/lib/video-browser.ts`](../agent/extensions/lib/video-browser.ts), [`agent/scripts/video-render.mjs`](../agent/scripts/video-render.mjs), [`agent/skills/cinetic/SKILL.md`](../agent/skills/cinetic/SKILL.md)

**Documentation:** [`docs/VIDEO-STUDIO.md`](VIDEO-STUDIO.md)

#### 3d-studio

Headless Blender as one tool with actions: setup (pinned local 5.2.2 LTS install and engine report), run (agent-authored bpy scripts), inspect (scene summary), render (bounded still/preview/animation with contact sheets; EEVEE headless, Cycles CPU). Every process is guarded, niced and memory-watched.

**Entrypoints:** `blender`

**Catalog tool pointers:** `blender`, `video_frames`, `media_info`

**Options:**

- `blend`: Local .blend file; renders and exports never modify it.
- `code|script`: Inline bpy Python or a .py path run with --factory-startup; print YUNUSPI_RESULT {json} to return data.
- `mode`: Render still frames, a quarter-resolution preview or a from/to animation with mp4 and contact sheet. Values: `still`, `preview`, `animation`.
- `format`: Geometry export or a nerfstudio transforms.json dataset (with init.ply seed points) for splat training. Values: `glb`, `gltf`, `obj`, `ply`, `stl`, `usd`, `fbx`, `abc`, `blend`, `dataset`.
- `dataset|path`: COLMAP or transforms.json dataset to train; a splat PLY to preview.
- `action`: status/install for both engines; check validates a dataset and prints the command.

**Related records:** `video-studio`, `creative-studio`, `web-and-media`, `background-tasks`

**Source:** [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts), [`agent/extensions/lib/blender-studio.ts`](../agent/extensions/lib/blender-studio.ts), [`agent/extensions/lib/guarded-process.ts`](../agent/extensions/lib/guarded-process.ts), [`agent/scripts/blender-studio.py`](../agent/scripts/blender-studio.py)

**Documentation:** [`docs/3D-STUDIO.md`](3D-STUDIO.md)

#### office-and-deliverables

Read, build, verify and render Office files with no office suite, and open any produced file before calling it done. office_doc reads docx, xlsx, pptx and OpenDocument into structured content with findings (damaged packages, unreplaced placeholders, uncalculated or error formulas, post-2007 functions stored without the _xlfn. prefix, numbers stored as text, empty slides), builds docx, xlsx and pptx decks from declarative specs (a deck is laid out and measured for the model: type sizes chosen to fit, long lists and tables continue on numbered follow-on slides) with real styles, list numbering, repeating table headers, frozen panes, number formats and calculated formula results (about 100 functions including SUMIF, COUNTIF, VLOOKUP, INDEX/MATCH, XLOOKUP, TEXT and DATE, checked against LibreOffice), renders PDF and PNG pages through LibreOffice, and converts between formats with LibreOffice (office_doc convert: docx, xlsx, pptx, pdf, odt, csv per sheet, txt, html, and the legacy doc, xls, ppt, rtf, which the read tool and office_doc read also open by converting them). deliverable_check inspects PDFs, images, SVG, video, audio, CSV, JSON, HTML, Markdown and archives for measurable defects. A tracker notices final-product files that scripts wrote, lists unopened ones once in the answer footer and wakes the model at most twice per distinct set to check them. For documents the session itself produced (docx, pptx, odt, odp, pdf) the checks also compare the specifics they state (emails, phone numbers, links, greeting and signature names, rooms and addresses, dates, times, amounts) with the user's words, tool output and the input files the session referenced, and warn about contact data, names and places that appeared nowhere, so a made-up room or phone number is caught instead of delivered. The native read tool no longer returns raw bytes for binary files: a PDF reads as page text (offset is the page), an Office file as structured text, and an archive, SQLite database or media file as its entries, schema or streams.

**Entrypoints:** `office_doc`, `deliverable_check`

**Catalog tool pointers:** `office_doc`, `deliverable_check`, `render_see`, `video_frames`, `audio_analyze`

**Options:**

- `action`: office_doc operation. Values: `read`, `verify`, `build`, `render`, `convert`.
- `spec`: build content: docx {title, blocks:[heading|paragraph|bullets|numbered|table|image|quote|code|pagebreak], page, font, header, footer}, xlsx {sheets:[{name, columns, rows, totals, freeze, filter}]} (strings starting with = are formulas) or pptx {title, size, font, accent, dark, footer, slides:[{title, subtitle, bullets, numbered, columns, image, table, quote, text, notes}]}.
- `to`: convert: the format to write (docx, xlsx, pptx, pdf, odt, ods, odp, doc, xls, ppt, rtf, txt, html, csv); outPath chooses the destination inside the workspace, overwrite:true replaces an existing file.
- `pdfPath`: render: also save the PDF at this path inside the workspace and check it; with pages 0 the Office file becomes a checked PDF in one call.
- `paths`: deliverable_check files (1 to 8, relative to the working directory or absolute).
- `PI_DELIVERABLES`: Set to off to disable the unopened-file tracker and its follow-ups; the tools stay available. Values: `on`, `off`.
- `PI_SPECIFICS`: Set to off to stop comparing the specifics of documents this session produced (contact data, names, rooms, dates, times, amounts) with what the session was told or showed. Values: `on`, `off`.
- `PI_BINARY_READ`: Set to off to restore the raw read of binary files. By default read shows a PDF as page text, an Office file as structured text, and an archive, database or media file as what it contains. Values: `on`, `off`.

**Related records:** `creative-studio`, `video-studio`, `quality-review`, `background-tasks`

**Source:** [`agent/extensions/deliverables.ts`](../agent/extensions/deliverables.ts), [`agent/extensions/lib/office-read.ts`](../agent/extensions/lib/office-read.ts), [`agent/extensions/lib/office-build.ts`](../agent/extensions/lib/office-build.ts), [`agent/extensions/lib/sheet-formula.ts`](../agent/extensions/lib/sheet-formula.ts), [`agent/extensions/lib/office-zip.ts`](../agent/extensions/lib/office-zip.ts), [`agent/extensions/lib/xml-lite.ts`](../agent/extensions/lib/xml-lite.ts), [`agent/extensions/lib/office-render.ts`](../agent/extensions/lib/office-render.ts), [`agent/extensions/lib/binary-read.ts`](../agent/extensions/lib/binary-read.ts), [`agent/extensions/lib/specifics.ts`](../agent/extensions/lib/specifics.ts), [`agent/extensions/lib/pptx-build.ts`](../agent/extensions/lib/pptx-build.ts), [`agent/extensions/lib/deliverable-inspect.ts`](../agent/extensions/lib/deliverable-inspect.ts), [`agent/extensions/lib/deliverable-ledger.ts`](../agent/extensions/lib/deliverable-ledger.ts)

**Documentation:** [`docs/OFFICE-AND-DELIVERABLES.md`](OFFICE-AND-DELIVERABLES.md)

#### ui-engineering

Autonomous UI engineering through the existing adaptive pipeline and creative direction owners. ui_explore covers touch/DPR/orientation and breakpoint neighbors with explicit bounded coverage. Main prompts, short follow-ups, goals and observed source changes refresh the relevant tools and evidence stages. Prepared code, measured drift and screenshots never establish interaction or artistic approval.

**Entrypoints:** `ui_explore`

**Catalog tool pointers:** `creative_direct`, `ui_explore`, `render_see`, `visual_review`, `browser_session`, `asset_register`, `blender`, `image_generate`

**Related records:** `design-studio`, `art-direction`, `3d-studio`, `source-intelligence`, `task-pipelines`

**Source:** [`agent/extensions/design-studio.ts`](../agent/extensions/design-studio.ts), [`agent/scripts/ui-motion-runtime.mjs`](../agent/scripts/ui-motion-runtime.mjs), [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts), [`agent/extensions/lib/creative-qa.ts`](../agent/extensions/lib/creative-qa.ts), [`agent/extensions/adaptive-workflows.ts`](../agent/extensions/adaptive-workflows.ts), [`agent/extensions/lib/task-pipelines.ts`](../agent/extensions/lib/task-pipelines.ts)

**Documentation:** [`docs/UI-ENGINEERING.md`](UI-ENGINEERING.md)

#### design-studio

Turn design references into code. image_understand uses the selected vision model with hashed crop/scale evidence; image_crop cuts and keys assets at source resolution; render_see compares the build against the reference at the same width. Pixel measurements and model observations remain evidence, not design intent.

**Entrypoints:** `image_understand`, `image_crop`

**Catalog tool pointers:** `image_understand`, `image_crop`, `render_see`

**Options:**

- `path|url`: Local image, or an http(s) image downloaded once through the SSRF-guarded fetcher and kept locally.
- `scale|referenceScale`: Reference pixel ratio (2 for @2x exports); inferred from common export widths.
- `ocr`: Attach recognized copy to text blocks with local Tesseract.
- `map|blocks|kinds`: Target assets by design-map block ids or kinds.
- `key|trim|format`: Edge-connected background keying with de-fringing, trimming, and PNG/JPEG/WebP selection.
- `source|candidate|region`: Build to compare: an HTML path or URL rendered at the reference width (long pages in slices) or a screenshot; optional reference region.
- `op`: Procedural plate to synthesize: solid, linear-gradient, checker, noise or grid. Values: `solid`, `linear-gradient`, `checker`, `noise`, `grid`.
- `outputDir`: Artifacts default to the git-ignored .pi/design folder in the workspace.

**Related records:** `rendered-design-review`, `web-and-media`

**Source:** [`agent/extensions/design-studio.ts`](../agent/extensions/design-studio.ts), [`agent/extensions/lib/design-studio.ts`](../agent/extensions/lib/design-studio.ts), [`agent/extensions/lib/image-analysis.ts`](../agent/extensions/lib/image-analysis.ts), [`agent/extensions/lib/image-understand.ts`](../agent/extensions/lib/image-understand.ts), [`agent/scripts/render-capture.mjs`](../agent/scripts/render-capture.mjs)

**Documentation:** [`docs/DESIGN-STUDIO.md`](DESIGN-STUDIO.md)

#### art-direction

Close the creative loop around one shared direction. creative_direct owns the structured brief (intent, focal hierarchy, visual bounds, avoid-list, motion and audio character); visual_review captures real renders and records revision-sensitive rubric verdicts; ui_explore renders the viewport/state matrix with DOM facts; media_info motion measures bounded decoded video frames; svg_inspect measures geometry and set consistency; asset_register keeps provenance, roles and reuse search and inspects contained glTF/GLB dependencies, meshes and animation metadata; image_generate briefs and calls the native OpenRouter or configured OpenAI-compatible backend with review routing. Blocking verdicts hold the completion gate.

**Entrypoints:** `creative_direct`, `visual_review`, `ui_explore`, `svg_inspect`, `asset_register`, `image_generate`

**Catalog tool pointers:** `creative_direct`, `visual_review`, `ui_explore`, `svg_inspect`, `asset_register`, `image_generate`, `render_see`

**Options:**

- `action`: Direction set/get/brief/status/clear; review run/record/status; SVG inspect/matrix; asset register/get/search/usage; image status/brief/generate/edit.
- `direction`: Structured brief object: intent, hierarchy.primary, visual, avoid, motion, audio, references.
- `source|sources`: Local HTML/SVG path or http(s) URL.
- `viewports|states|devices|breakpoints`: Narrow 320px/mobile/tablet/desktop plus touch/DPR/orientation profiles and breakpoint neighbors. The 12-capture bound covers widths before variants and reports omitted cells.
- `detail`: ui_explore and visual_review run return compact text with full measurements in report; true includes typography/spacing inline. Findings and coverage remain inline either way.
- `runId|entrypoint`: Record a matching current visual capture by runId, which can recover its source in this session; entrypoint binds served/compiled URL evidence to its workspace HTML. Every rubric section and delivered vision evidence are required.
- `PI_UI_VERIFICATION`: Default on: UI edits stage native QA, SVG saves get structural review, missing/stale evidence feeds completion, with at most two automatic follow-ups. off is an explicit opt-out.
- `verdict`: Recorded rubric sections with PASS/WARN/FAIL/UNKNOWN plus evidence lines; UNKNOWN stays open, FAIL blocks completion.
- `role`: Asset purpose: hero-focal, editorial-support, diagram, texture, icon, illustration, background, product-shot, avatar.
- `prompt|negative|aspect|size|seed`: Generation brief: prompt plus direction/role constraints; configured backend required.

**Related records:** `design-studio`, `rendered-design-review`, `creative-studio`, `video-studio`

**Source:** [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts), [`agent/extensions/lib/creative-direction.ts`](../agent/extensions/lib/creative-direction.ts), [`agent/extensions/lib/creative-qa.ts`](../agent/extensions/lib/creative-qa.ts), [`agent/extensions/lib/creative-evidence.ts`](../agent/extensions/lib/creative-evidence.ts), [`agent/extensions/lib/svg-inspect.ts`](../agent/extensions/lib/svg-inspect.ts), [`agent/extensions/lib/asset-registry.ts`](../agent/extensions/lib/asset-registry.ts), [`agent/extensions/lib/gltf-inspect.ts`](../agent/extensions/lib/gltf-inspect.ts), [`agent/extensions/lib/video-motion.ts`](../agent/extensions/lib/video-motion.ts), [`agent/extensions/lib/image-generate.ts`](../agent/extensions/lib/image-generate.ts), [`agent/scripts/render-capture.mjs`](../agent/scripts/render-capture.mjs)

**Documentation:** [`docs/ART-DIRECTION.md`](ART-DIRECTION.md)

## Static tool and command registrations

Tool names come from literal registrations and source-owned factory definitions, catalogs and constants. Command names come from literal `registerCommand` calls. Computed registration names are listed as owners below; they are not guessed. Use `tool_search` for the authoritative live registry and activation state.

### Native core tools

`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`. Extensions can wrap or replace these; explicit tool selections still apply.

### Stable extension tools

- `ask_advisor` — [`agent/extensions/advisor.ts`](../agent/extensions/advisor.ts) (line 378; literal)
- `ask_user` — [`agent/extensions/ask-user.ts`](../agent/extensions/ask-user.ts) (line 58; literal)
- `asset_register` — [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) (line 702; factory)
- `audio_analyze` — [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts) (line 161; factory)
- `audio_generate` — [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) (line 105; factory)
- `audio_mix` — [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts) (line 169; factory)
- `bash` — [`agent/extensions/managed-bash.ts`](../agent/extensions/managed-bash.ts) (line 865; sdk-factory)
- `bg_kill` — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 906; literal)
- `bg_logs` — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 863; literal)
- `bg_run` — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 771; literal)
- `bg_status` — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 835; literal)
- `bg_wait` — [`agent/extensions/pi-subagents/src/runs/background/wait-tool.ts`](../agent/extensions/pi-subagents/src/runs/background/wait-tool.ts) (line 25; definition)
- `blender_inspect` — [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts) (line 54; factory)
- `blender_render` — [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts) (line 58; factory)
- `blender_run` — [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts) (line 50; factory)
- `blender_setup` — [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts) (line 46; factory)
- `browser_session` — [`agent/extensions/lib/browser-session.ts`](../agent/extensions/lib/browser-session.ts) (line 300; literal)
- `checkpoint_read` — [`agent/extensions/checkpoints.ts`](../agent/extensions/checkpoints.ts) (line 234; literal)
- `chrome` — [`agent/extensions/yunuschrome.ts`](../agent/extensions/yunuschrome.ts) (line 6; literal)
- `computer_use` — [`agent/extensions/computer-use.ts`](../agent/extensions/computer-use.ts) (line 11; literal)
- `contact_supervisor` — [`agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts`](../agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts) (line 301; definition)
- `context_slice` — [`agent/extensions/pi-lens/context-tools.ts`](../agent/extensions/pi-lens/context-tools.ts) (line 8; definition)
- `creative_direct` — [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) (line 533; factory)
- `deliverable_check` — [`agent/extensions/deliverables.ts`](../agent/extensions/deliverables.ts) (line 135; literal)
- `fetch_content` — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 30; configured-default)
- `flag_raise` — [`agent/extensions/antisabotage-flags.ts`](../agent/extensions/antisabotage-flags.ts) (line 117; literal)
- `flag_vote` — [`agent/extensions/antisabotage-flags.ts`](../agent/extensions/antisabotage-flags.ts) (line 173; literal)
- `get_search_content` — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 31; configured-default)
- `git_info` — [`agent/extensions/git-tools.ts`](../agent/extensions/git-tools.ts) (line 399; literal)
- `github_search` — [`agent/extensions/pi-web-access/github-search.ts`](../agent/extensions/pi-web-access/github-search.ts) (line 421; literal)
- `handoff_capsule` — [`agent/extensions/pi-memory/context-tools.ts`](../agent/extensions/pi-memory/context-tools.ts) (line 8; literal)
- `http_request` — [`agent/extensions/http-tools.ts`](../agent/extensions/http-tools.ts) (line 497; literal)
- `image_crop` — [`agent/extensions/design-studio.ts`](../agent/extensions/design-studio.ts) (line 49; factory)
- `image_generate` — [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) (line 748; factory)
- `image_understand` — [`agent/extensions/design-studio.ts`](../agent/extensions/design-studio.ts) (line 29; factory)
- `media_info` — [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts) (line 159; factory)
- `memory_forget` — [`agent/extensions/pi-memory/tools-forget.ts`](../agent/extensions/pi-memory/tools-forget.ts) (line 26; literal)
- `memory_read` — [`agent/extensions/pi-memory/tools-read.ts`](../agent/extensions/pi-memory/tools-read.ts) (line 21; literal)
- `memory_restore` — [`agent/extensions/pi-memory/tools-forget.ts`](../agent/extensions/pi-memory/tools-forget.ts) (line 113; literal)
- `memory_search` — [`agent/extensions/pi-memory/tools-search.ts`](../agent/extensions/pi-memory/tools-search.ts) (line 87; literal)
- `memory_status` — [`agent/extensions/pi-memory/tools-search.ts`](../agent/extensions/pi-memory/tools-search.ts) (line 153; literal)
- `memory_write` — [`agent/extensions/pi-memory/tools-write.ts`](../agent/extensions/pi-memory/tools-write.ts) (line 34; literal)
- `micro_status` — [`agent/extensions/micro-intelligence.ts`](../agent/extensions/micro-intelligence.ts) (line 430; literal)
- `monid` — [`agent/extensions/monid.ts`](../agent/extensions/monid.ts) (line 195; literal)
- `music_compose` — [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts) (line 166; factory)
- `narration_tts` — [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) (line 101; factory)
- `obs_read` — [`agent/extensions/pi-observations.ts`](../agent/extensions/pi-observations.ts) (line 650; literal)
- `office_doc` — [`agent/extensions/deliverables.ts`](../agent/extensions/deliverables.ts) (line 170; literal)
- `process` — [`agent/extensions/managed-bash.ts`](../agent/extensions/managed-bash.ts) (line 985; literal)
- `project_intel` — [`agent/extensions/lib/project-intelligence-impl.ts`](../agent/extensions/lib/project-intelligence-impl.ts) (line 688; literal)
- `project_tests` — [`agent/extensions/lib/project-tests.ts`](../agent/extensions/lib/project-tests.ts) (line 986; literal)
- `quality_review` — [`agent/extensions/lib/quality-review.ts`](../agent/extensions/lib/quality-review.ts) (line 867; literal)
- `read_many` — [`agent/extensions/cost-governor.ts`](../agent/extensions/cost-governor.ts) (line 340; literal)
- `render_see` — [`agent/extensions/render-and-wait.ts`](../agent/extensions/render-and-wait.ts) (line 258; literal)
- `sandbox_run` — [`agent/extensions/sandbox.ts`](../agent/extensions/sandbox.ts) (line 58; literal)
- `scratchpad` — [`agent/extensions/pi-memory/tools-write.ts`](../agent/extensions/pi-memory/tools-write.ts) (line 112; literal)
- `seo_toolkit` — [`agent/extensions/pi-web-access/seo-toolkit.ts`](../agent/extensions/pi-web-access/seo-toolkit.ts) (line 45; literal)
- `session_coordinate` — [`agent/extensions/siblings.ts`](../agent/extensions/siblings.ts) (line 1086; literal)
- `session_self` — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1224; literal)
- `session_stop` — [`agent/extensions/checkpoints.ts`](../agent/extensions/checkpoints.ts) (line 389; literal)
- `skill_review` — [`agent/extensions/lib/skill-review.ts`](../agent/extensions/lib/skill-review.ts) (line 94; literal)
- `skills` — [`agent/extensions/yunskills.ts`](../agent/extensions/yunskills.ts) (line 12; literal)
- `source_check` — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 29; configured-default)
- `sqlite_probe` — [`agent/extensions/lib/utility-mcp/catalog.mjs`](../agent/extensions/lib/utility-mcp/catalog.mjs) (line 13; catalog)
- `structured_output` — [`agent/extensions/pi-subagents/src/runs/shared/subagent-prompt-runtime.ts`](../agent/extensions/pi-subagents/src/runs/shared/subagent-prompt-runtime.ts) (line 903; literal)
- `subagent` — [`agent/extensions/pi-subagents/src/extension/fanout-child.ts`](../agent/extensions/pi-subagents/src/extension/fanout-child.ts) (line 179; definition)
- `subagent` — [`agent/extensions/pi-subagents/src/extension/index.ts`](../agent/extensions/pi-subagents/src/extension/index.ts) (line 816; definition)
- `subagent_supervisor` — [`agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts`](../agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts) (line 22; constant)
- `svg_inspect` — [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) (line 667; factory)
- `task_pipeline` — [`agent/extensions/lib/adaptive-workflows-impl.ts`](../agent/extensions/lib/adaptive-workflows-impl.ts) (line 550; literal)
- `task_state` — [`agent/extensions/task-state.ts`](../agent/extensions/task-state.ts) (line 203; literal)
- `taste_notes` — [`agent/extensions/taste.ts`](../agent/extensions/taste.ts) (line 534; literal)
- `taste_verdict` — [`agent/extensions/taste.ts`](../agent/extensions/taste.ts) (line 498; literal)
- `todo` — [`agent/extensions/rpiv-todo/tool/types.ts`](../agent/extensions/rpiv-todo/tool/types.ts) (line 12; constant)
- `tool_search` — [`agent/extensions/lib/tool-discovery.ts`](../agent/extensions/lib/tool-discovery.ts) (line 599; literal)
- `ui_explore` — [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) (line 637; factory)
- `video_browser` — [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) (line 113; factory)
- `video_frames` — [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts) (line 160; factory)
- `video_project` — [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) (line 81; factory)
- `video_qa` — [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) (line 97; factory)
- `video_render` — [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) (line 90; factory)
- `visual_review` — [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) (line 580; factory)
- `wait_for` — [`agent/extensions/lib/small-tools.ts`](../agent/extensions/lib/small-tools.ts) (line 369; literal)
- `web_probe` — [`agent/extensions/pi-web-access/web-probe.ts`](../agent/extensions/pi-web-access/web-probe.ts) (line 275; literal)
- `web_research` — [`agent/extensions/pi-web-access/research-jobs.ts`](../agent/extensions/pi-web-access/research-jobs.ts) (line 74; literal)
- `web_search` — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 28; configured-default)
- `workspace_search` — [`agent/extensions/lib/utility-mcp/catalog.mjs`](../agent/extensions/lib/utility-mcp/catalog.mjs) (line 11; catalog)
- `yuncomponents` — [`agent/extensions/yun-reference.ts`](../agent/extensions/yun-reference.ts) (line 33; literal)
- `yuncontext` — [`agent/extensions/yuncontext.ts`](../agent/extensions/yuncontext.ts) (line 169; literal)
- `yuncontext_record` — [`agent/extensions/yuncontext.ts`](../agent/extensions/yuncontext.ts) (line 187; literal)
- `yunpowers` — [`agent/extensions/yunpowers.ts`](../agent/extensions/yunpowers.ts) (line 64; literal)
- `yunreadyuse` — [`agent/extensions/utility-tools.ts`](../agent/extensions/utility-tools.ts) (line 18; literal)
- `yunusnotes` — [`agent/extensions/yun-reference.ts`](../agent/extensions/yun-reference.ts) (line 17; literal)

### Dynamic tool owners

- [`agent/extensions/agentmail.ts`](../agent/extensions/agentmail.ts) — registerTool() receives a computed or indirect definition; the runtime name is not inferred (lines 978)
- [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts) — registration passes names through a local factory; literal factory call sites are enumerated; known tools: `asset_register`, `creative_direct`, `image_generate`, `svg_inspect`, `ui_explore`, `visual_review` (lines 497)
- [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts) — registration passes names through a local factory; literal factory call sites are enumerated; known tools: `blender_inspect`, `blender_render`, `blender_run`, `blender_setup` (lines 63)
- [`agent/extensions/design-studio.ts`](../agent/extensions/design-studio.ts) — registerTool() receives a computed or indirect definition; the runtime name is not inferred; known tools: `image_crop`, `image_understand` (lines 19)
- [`agent/extensions/managed-bash.ts`](../agent/extensions/managed-bash.ts) — registration receives the SDK createBashToolDefinition() for the active cwd; known tools: `bash`, `process` (lines 868)
- [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts) — registration passes names through a local factory; literal factory call sites are enumerated; known tools: `audio_analyze`, `audio_mix`, `media_info`, `music_compose`, `video_frames` (lines 149)
- [`agent/extensions/pi-lens/context-tools.ts`](../agent/extensions/pi-lens/context-tools.ts) — registration loops over definitions; literal definition names are enumerated; known tools: `context_slice` (lines 10)
- [`agent/extensions/pi-subagents/src/extension/fanout-child.ts`](../agent/extensions/pi-subagents/src/extension/fanout-child.ts) — registration receives the source-owned subagent definition; known tools: `subagent` (lines 192)
- [`agent/extensions/pi-subagents/src/extension/index.ts`](../agent/extensions/pi-subagents/src/extension/index.ts) — registration receives the source-owned subagent definition; known tools: `subagent` (lines 867)
- [`agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts`](../agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts) — registration receives source-owned supervisor tool definitions; known tools: `contact_supervisor`, `subagent_supervisor` (lines 309, 654)
- [`agent/extensions/pi-subagents/src/runs/background/wait-tool.ts`](../agent/extensions/pi-subagents/src/runs/background/wait-tool.ts) — registration receives the source-owned primaryTool definition; known tools: `bg_wait` (lines 31)
- [`agent/extensions/pi-vector-memory.ts`](../agent/extensions/pi-vector-memory.ts) — registerTool() receives a computed or indirect definition; the runtime name is not inferred (lines 658)
- [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) — registration uses configurable toolNames; checked-in defaults are enumerated; known tools: `fetch_content`, `get_search_content`, `source_check`, `web_search` (lines 101, 102, 103, 113)
- [`agent/extensions/rpiv-todo/todo.ts`](../agent/extensions/rpiv-todo/todo.ts) — registration uses the source-owned TOOL_NAME constant; known tools: `todo` (lines 126)
- [`agent/extensions/taste.ts`](../agent/extensions/taste.ts) — registerTool() receives a computed or indirect definition; the runtime name is not inferred; known tools: `taste_notes`, `taste_verdict` (lines 461)
- [`agent/extensions/utility-tools.ts`](../agent/extensions/utility-tools.ts) — registration loops over the static TOOLS catalog; catalog names are enumerated; known tools: `sqlite_probe`, `workspace_search`, `yunreadyuse` (lines 68)
- [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts) — registration passes names through a local factory; literal factory call sites are enumerated; known tools: `audio_generate`, `narration_tts`, `video_browser`, `video_project`, `video_qa`, `video_render` (lines 44)

### Literal slash commands

- /antisabotage — [`agent/extensions/antisabotage-flags.ts`](../agent/extensions/antisabotage-flags.ts) (line 233)
- /bg — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 646)
- /bg-clear — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 680)
- /budget — [`agent/extensions/cost-governor.ts`](../agent/extensions/cost-governor.ts) (line 1248)
- /catalog-status — [`agent/extensions/live-models.ts`](../agent/extensions/live-models.ts) (line 1911)
- /commands — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1192)
- /cost — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1078)
- /curator — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 117)
- /decision — [`agent/extensions/team-command.ts`](../agent/extensions/team-command.ts) (line 585)
- /effort — [`agent/extensions/thinking.ts`](../agent/extensions/thinking.ts) (line 49)
- /errors — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1178)
- /export-json — [`agent/extensions/session-export-json.ts`](../agent/extensions/session-export-json.ts) (line 72)
- /flag — [`agent/extensions/antisabotage-flags.ts`](../agent/extensions/antisabotage-flags.ts) (line 248)
- /goal — [`agent/extensions/goal.ts`](../agent/extensions/goal.ts) (line 680)
- /google-account — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 118)
- /graph — [`agent/extensions/lib/project-intelligence-impl.ts`](../agent/extensions/lib/project-intelligence-impl.ts) (line 804)
- /harness-backup — [`agent/extensions/harness-backup.ts`](../agent/extensions/harness-backup.ts) (line 37)
- /hook-audit — [`agent/extensions/lib/session-telemetry.ts`](../agent/extensions/lib/session-telemetry.ts) (line 86)
- /kill — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 735)
- /lens-allow-edit — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 114186)
- /lens-context-toggle — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113890)
- /lens-drift — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113947)
- /lens-health — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113982)
- /lens-map — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113959)
- /lens-perf — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 114101)
- /lens-tdi — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113915)
- /lens-toggle — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113883)
- /lens-tools — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 114120)
- /lens-widget-toggle — [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) (line 113897)
- /local-models — [`agent/extensions/live-models.ts`](../agent/extensions/live-models.ts) (line 1893)
- /logs — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 703)
- /memory-prime — [`agent/extensions/pi-memory/priming.ts`](../agent/extensions/pi-memory/priming.ts) (line 222)
- /metrics — [`agent/extensions/lib/session-telemetry.ts`](../agent/extensions/lib/session-telemetry.ts) (line 67)
- /ml — [`agent/extensions/ml-engine.ts`](../agent/extensions/ml-engine.ts) (line 94)
- /models — [`agent/extensions/model-routing-config.ts`](../agent/extensions/model-routing-config.ts) (line 211)
- /obs — [`agent/extensions/pi-observations.ts`](../agent/extensions/pi-observations.ts) (line 726)
- /observer-book — [`agent/extensions/lib/session-observer-impl.ts`](../agent/extensions/lib/session-observer-impl.ts) (line 524)
- /project-memory — [`agent/extensions/pi-vector-memory.ts`](../agent/extensions/pi-vector-memory.ts) (line 682)
- /prompt-workflow — [`agent/extensions/pi-subagents/src/slash/prompt-workflows.ts`](../agent/extensions/pi-subagents/src/slash/prompt-workflows.ts) (line 257)
- /provider — [`agent/extensions/provider-cmd.ts`](../agent/extensions/provider-cmd.ts) (line 821)
- /provider-health — [`agent/extensions/provider-gate.ts`](../agent/extensions/provider-gate.ts) (line 522)
- /question — [`agent/extensions/question.ts`](../agent/extensions/question.ts) (line 103)
- /reminder — [`agent/extensions/reminders.ts`](../agent/extensions/reminders.ts) (line 1295)
- /run — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 825)
- /search — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 119)
- /self — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1120)
- /subagent-cost — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 865)
- /subagents — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 818)
- /subagents-detach — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 943)
- /subagents-doctor — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 872)
- /subagents-fleet — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 909)
- /subagents-inspect-rpc — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 879)
- /subagents-refine — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 896)
- /subagents-steer — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 1011)
- /subagents-stop — [`agent/extensions/pi-subagents/src/slash/slash-commands.ts`](../agent/extensions/pi-subagents/src/slash/slash-commands.ts) (line 955)
- /subagents-watchdog — [`agent/extensions/pi-subagents/src/watchdog/register-main.ts`](../agent/extensions/pi-subagents/src/watchdog/register-main.ts) (line 218)
- /sys-prompt — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1145)
- /task-state — [`agent/extensions/task-state.ts`](../agent/extensions/task-state.ts) (line 275)
- /tasks — [`agent/extensions/pi-background-tasks/src/extension.ts`](../agent/extensions/pi-background-tasks/src/extension.ts) (line 672)
- /team — [`agent/extensions/team-command.ts`](../agent/extensions/team-command.ts) (line 612)
- /turns — [`agent/extensions/session-turns.ts`](../agent/extensions/session-turns.ts) (line 73)
- /used — [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts) (line 1158)
- /vanilla — [`agent/extensions/antisabotage-flags.ts`](../agent/extensions/antisabotage-flags.ts) (line 218)
- /websearch — [`agent/extensions/pi-web-access/index.ts`](../agent/extensions/pi-web-access/index.ts) (line 116)

### Dynamic command owners

- [`agent/extensions/goal.ts`](../agent/extensions/goal.ts) — registerCommand() receives a computed name (lines 694)
- [`agent/extensions/rpiv-todo/todo.ts`](../agent/extensions/rpiv-todo/todo.ts) — registerCommand() receives a computed name (lines 187)

## MCP and wrapper service owners

This section reports source owners with explicit MCP or wrapper/adapter/client evidence. It names files and evidence only; it does not claim that a service is running or that every dynamically exposed tool is available.

- [`agent/extensions/checkpoints.ts`](../agent/extensions/checkpoints.ts) — `wrapper/adapter`
- [`agent/extensions/cost-governor.ts`](../agent/extensions/cost-governor.ts) — `wrapper/adapter`
- [`agent/extensions/filesystem-safety.ts`](../agent/extensions/filesystem-safety.ts) — `wrapper/adapter`
- [`agent/extensions/goal.ts`](../agent/extensions/goal.ts) — `wrapper/adapter`
- [`agent/extensions/http-tools.ts`](../agent/extensions/http-tools.ts) — `wrapper/adapter`
- [`agent/extensions/lib/code-audit.ts`](../agent/extensions/lib/code-audit.ts) — `wrapper/adapter`
- [`agent/extensions/lib/decision-models.ts`](../agent/extensions/lib/decision-models.ts) — `wrapper/adapter`
- [`agent/extensions/lib/guarded-process.ts`](../agent/extensions/lib/guarded-process.ts) — `wrapper/adapter`
- [`agent/extensions/lib/harness-capabilities.ts`](../agent/extensions/lib/harness-capabilities.ts) — `MCP`
- [`agent/extensions/lib/image-generate.ts`](../agent/extensions/lib/image-generate.ts) — `wrapper/adapter`
- [`agent/extensions/lib/jev-client.ts`](../agent/extensions/lib/jev-client.ts) — `wrapper/adapter`
- [`agent/extensions/lib/local-models.ts`](../agent/extensions/lib/local-models.ts) — `wrapper/adapter`
- [`agent/extensions/lib/project-intelligence-impl.ts`](../agent/extensions/lib/project-intelligence-impl.ts) — `wrapper/adapter`
- [`agent/extensions/lib/project-intelligence/client.mjs`](../agent/extensions/lib/project-intelligence/client.mjs) — `wrapper/adapter`
- [`agent/extensions/lib/tool-discovery.ts`](../agent/extensions/lib/tool-discovery.ts) — `wrapper/adapter`
- [`agent/extensions/lib/utility-client.ts`](../agent/extensions/lib/utility-client.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/lib/utility-mcp/catalog.mjs`](../agent/extensions/lib/utility-mcp/catalog.mjs) — `MCP`
- [`agent/extensions/lib/utility-mcp/files.mjs`](../agent/extensions/lib/utility-mcp/files.mjs) — `MCP`
- [`agent/extensions/lib/utility-mcp/server.mjs`](../agent/extensions/lib/utility-mcp/server.mjs) — `MCP`
- [`agent/extensions/lib/utility-mcp/worker.mjs`](../agent/extensions/lib/utility-mcp/worker.mjs) — `MCP`
- [`agent/extensions/lib/yunreadyuse-client.ts`](../agent/extensions/lib/yunreadyuse-client.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/lib/yunskills.ts`](../agent/extensions/lib/yunskills.ts) — `MCP`
- [`agent/extensions/live-models.ts`](../agent/extensions/live-models.ts) — `wrapper/adapter`
- [`agent/extensions/micro-intelligence.ts`](../agent/extensions/micro-intelligence.ts) — `wrapper/adapter`
- [`agent/extensions/model-routing-config.ts`](../agent/extensions/model-routing-config.ts) — `wrapper/adapter`
- [`agent/extensions/monid.ts`](../agent/extensions/monid.ts) — `MCP`
- [`agent/extensions/pi-background-tasks/src/core/registry.ts`](../agent/extensions/pi-background-tasks/src/core/registry.ts) — `wrapper/adapter`
- [`agent/extensions/pi-lens/dist/index.js`](../agent/extensions/pi-lens/dist/index.js) — `MCP`, `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/agents/agent-management.ts`](../agent/extensions/pi-subagents/src/agents/agent-management.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/agents/agent-serializer.ts`](../agent/extensions/pi-subagents/src/agents/agent-serializer.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/agents/agents.ts`](../agent/extensions/pi-subagents/src/agents/agents.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/agents/runtime-agent-registry.ts`](../agent/extensions/pi-subagents/src/agents/runtime-agent-registry.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/api/preflight.ts`](../agent/extensions/pi-subagents/src/api/preflight.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/inspectors/herdr/client.ts`](../agent/extensions/pi-subagents/src/inspectors/herdr/client.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/background/async-execution.ts`](../agent/extensions/pi-subagents/src/runs/background/async-execution.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/background/async-resume.ts`](../agent/extensions/pi-subagents/src/runs/background/async-resume.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/background/run-status.ts`](../agent/extensions/pi-subagents/src/runs/background/run-status.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/background/subagent-runner.ts`](../agent/extensions/pi-subagents/src/runs/background/subagent-runner.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/foreground/attempt-launch.ts`](../agent/extensions/pi-subagents/src/runs/foreground/attempt-launch.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/foreground/attempt-outcome.ts`](../agent/extensions/pi-subagents/src/runs/foreground/attempt-outcome.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/foreground/execution.ts`](../agent/extensions/pi-subagents/src/runs/foreground/execution.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/acceptance.ts`](../agent/extensions/pi-subagents/src/runs/shared/acceptance.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/shared/claude-code-adapter.ts`](../agent/extensions/pi-subagents/src/runs/shared/claude-code-adapter.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/shared/codex-exec-adapter.ts`](../agent/extensions/pi-subagents/src/runs/shared/codex-exec-adapter.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/shared/completion-guard.ts`](../agent/extensions/pi-subagents/src/runs/shared/completion-guard.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/cursor-agent-adapter.ts`](../agent/extensions/pi-subagents/src/runs/shared/cursor-agent-adapter.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/shared/dynamic-fanout.ts`](../agent/extensions/pi-subagents/src/runs/shared/dynamic-fanout.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/external-cli-contract.ts`](../agent/extensions/pi-subagents/src/runs/shared/external-cli-contract.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/external-cli-runner.ts`](../agent/extensions/pi-subagents/src/runs/shared/external-cli-runner.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/runs/shared/mcp-config-sources.ts`](../agent/extensions/pi-subagents/src/runs/shared/mcp-config-sources.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/mcp-direct-tool-allowlist.ts`](../agent/extensions/pi-subagents/src/runs/shared/mcp-direct-tool-allowlist.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/mcp-direct-tool-grant.ts`](../agent/extensions/pi-subagents/src/runs/shared/mcp-direct-tool-grant.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/parallel-utils.ts`](../agent/extensions/pi-subagents/src/runs/shared/parallel-utils.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/pi-args.ts`](../agent/extensions/pi-subagents/src/runs/shared/pi-args.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/session-model.ts`](../agent/extensions/pi-subagents/src/runs/shared/session-model.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/single-output.ts`](../agent/extensions/pi-subagents/src/runs/shared/single-output.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/runs/shared/tool-availability.ts`](../agent/extensions/pi-subagents/src/runs/shared/tool-availability.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/shared/launch-contract.ts`](../agent/extensions/pi-subagents/src/shared/launch-contract.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/shared/package-source.ts`](../agent/extensions/pi-subagents/src/shared/package-source.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/shared/types.ts`](../agent/extensions/pi-subagents/src/shared/types.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/slash/delegation-adapters.ts`](../agent/extensions/pi-subagents/src/slash/delegation-adapters.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/slash/subagents-admin.ts`](../agent/extensions/pi-subagents/src/slash/subagents-admin.ts) — `MCP`
- [`agent/extensions/pi-subagents/src/watchdog/lsp-diagnostics.ts`](../agent/extensions/pi-subagents/src/watchdog/lsp-diagnostics.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/workflows/scripted-workflow.ts`](../agent/extensions/pi-subagents/src/workflows/scripted-workflow.ts) — `wrapper/adapter`
- [`agent/extensions/pi-subagents/src/workflows/workflow-receipt.ts`](../agent/extensions/pi-subagents/src/workflows/workflow-receipt.ts) — `MCP`
- [`agent/extensions/pi-web-access/web-probe.ts`](../agent/extensions/pi-web-access/web-probe.ts) — `wrapper/adapter`
- [`agent/extensions/utility-tools.ts`](../agent/extensions/utility-tools.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/yuncontext.ts`](../agent/extensions/yuncontext.ts) — `MCP`, `wrapper/adapter`
- [`agent/extensions/yunpowers.ts`](../agent/extensions/yunpowers.ts) — `MCP`
- [`agent/extensions/yunwiki.ts`](../agent/extensions/yunwiki.ts) — `MCP`

## Extension source inventory

The manifest is the source of truth for the shipped extension, library, fork, support-file, dependency, and folded-marker lists.

### Extensions

- [`agent/extensions/adaptive-workflows.ts`](../agent/extensions/adaptive-workflows.ts)
- [`agent/extensions/advisor.ts`](../agent/extensions/advisor.ts)
- [`agent/extensions/agent-context-tools.ts`](../agent/extensions/agent-context-tools.ts)
- [`agent/extensions/agentmail.ts`](../agent/extensions/agentmail.ts)
- [`agent/extensions/antisabotage-flags.ts`](../agent/extensions/antisabotage-flags.ts)
- [`agent/extensions/art-direction.ts`](../agent/extensions/art-direction.ts)
- [`agent/extensions/ask-user.ts`](../agent/extensions/ask-user.ts)
- [`agent/extensions/blender-studio.ts`](../agent/extensions/blender-studio.ts)
- [`agent/extensions/cached-compaction.ts`](../agent/extensions/cached-compaction.ts)
- [`agent/extensions/check-gate.ts`](../agent/extensions/check-gate.ts)
- [`agent/extensions/checkpoints.ts`](../agent/extensions/checkpoints.ts)
- [`agent/extensions/compaction-user-words.ts`](../agent/extensions/compaction-user-words.ts)
- [`agent/extensions/computer-use.ts`](../agent/extensions/computer-use.ts)
- [`agent/extensions/continuation-notice.ts`](../agent/extensions/continuation-notice.ts)
- [`agent/extensions/cost-governor.ts`](../agent/extensions/cost-governor.ts)
- [`agent/extensions/deliverables.ts`](../agent/extensions/deliverables.ts)
- [`agent/extensions/design-studio.ts`](../agent/extensions/design-studio.ts)
- [`agent/extensions/filesystem-safety.ts`](../agent/extensions/filesystem-safety.ts)
- [`agent/extensions/free-models.ts`](../agent/extensions/free-models.ts)
- [`agent/extensions/git-tools.ts`](../agent/extensions/git-tools.ts)
- [`agent/extensions/goal.ts`](../agent/extensions/goal.ts)
- [`agent/extensions/harness-backup.ts`](../agent/extensions/harness-backup.ts)
- [`agent/extensions/health-log.ts`](../agent/extensions/health-log.ts)
- [`agent/extensions/http-tools.ts`](../agent/extensions/http-tools.ts)
- [`agent/extensions/keep-awake.ts`](../agent/extensions/keep-awake.ts)
- [`agent/extensions/live-models.ts`](../agent/extensions/live-models.ts)
- [`agent/extensions/managed-bash.ts`](../agent/extensions/managed-bash.ts)
- [`agent/extensions/media-tools.ts`](../agent/extensions/media-tools.ts)
- [`agent/extensions/micro-intelligence.ts`](../agent/extensions/micro-intelligence.ts)
- [`agent/extensions/ml-engine.ts`](../agent/extensions/ml-engine.ts)
- [`agent/extensions/model-config.ts`](../agent/extensions/model-config.ts)
- [`agent/extensions/model-routing-config.ts`](../agent/extensions/model-routing-config.ts)
- [`agent/extensions/monid.ts`](../agent/extensions/monid.ts)
- [`agent/extensions/needed-check.ts`](../agent/extensions/needed-check.ts)
- [`agent/extensions/pi-observations.ts`](../agent/extensions/pi-observations.ts)
- [`agent/extensions/pi-vector-memory.ts`](../agent/extensions/pi-vector-memory.ts)
- [`agent/extensions/project-intelligence.ts`](../agent/extensions/project-intelligence.ts)
- [`agent/extensions/provider-cmd.ts`](../agent/extensions/provider-cmd.ts)
- [`agent/extensions/provider-gate.ts`](../agent/extensions/provider-gate.ts)
- [`agent/extensions/question.ts`](../agent/extensions/question.ts)
- [`agent/extensions/reminders.ts`](../agent/extensions/reminders.ts)
- [`agent/extensions/render-and-wait.ts`](../agent/extensions/render-and-wait.ts)
- [`agent/extensions/sandbox.ts`](../agent/extensions/sandbox.ts)
- [`agent/extensions/session-export-json.ts`](../agent/extensions/session-export-json.ts)
- [`agent/extensions/session-facts.ts`](../agent/extensions/session-facts.ts)
- [`agent/extensions/session-hooks.ts`](../agent/extensions/session-hooks.ts)
- [`agent/extensions/session-observer.ts`](../agent/extensions/session-observer.ts)
- [`agent/extensions/session-signals.ts`](../agent/extensions/session-signals.ts)
- [`agent/extensions/session-turns.ts`](../agent/extensions/session-turns.ts)
- [`agent/extensions/siblings.ts`](../agent/extensions/siblings.ts)
- [`agent/extensions/task-state.ts`](../agent/extensions/task-state.ts)
- [`agent/extensions/taste.ts`](../agent/extensions/taste.ts)
- [`agent/extensions/team-command.ts`](../agent/extensions/team-command.ts)
- [`agent/extensions/thinking.ts`](../agent/extensions/thinking.ts)
- [`agent/extensions/utility-tools.ts`](../agent/extensions/utility-tools.ts)
- [`agent/extensions/video-studio.ts`](../agent/extensions/video-studio.ts)
- [`agent/extensions/yun-reference.ts`](../agent/extensions/yun-reference.ts)
- [`agent/extensions/yuncontext.ts`](../agent/extensions/yuncontext.ts)
- [`agent/extensions/yunpowers.ts`](../agent/extensions/yunpowers.ts)
- [`agent/extensions/yunskills.ts`](../agent/extensions/yunskills.ts)
- [`agent/extensions/yunuschrome.ts`](../agent/extensions/yunuschrome.ts)
- [`agent/extensions/yunwiki.ts`](../agent/extensions/yunwiki.ts)

### Libraries

- [`agent/extensions/lib/activity-indicators.ts`](../agent/extensions/lib/activity-indicators.ts)
- [`agent/extensions/lib/adaptive-execution.ts`](../agent/extensions/lib/adaptive-execution.ts)
- [`agent/extensions/lib/adaptive-workflows-impl.ts`](../agent/extensions/lib/adaptive-workflows-impl.ts)
- [`agent/extensions/lib/antisabotage-flags.ts`](../agent/extensions/lib/antisabotage-flags.ts)
- [`agent/extensions/lib/approval.ts`](../agent/extensions/lib/approval.ts)
- [`agent/extensions/lib/ask-user.ts`](../agent/extensions/lib/ask-user.ts)
- [`agent/extensions/lib/asset-registry.ts`](../agent/extensions/lib/asset-registry.ts)
- [`agent/extensions/lib/assurance-output.ts`](../agent/extensions/lib/assurance-output.ts)
- [`agent/extensions/lib/audio-studio.ts`](../agent/extensions/lib/audio-studio.ts)
- [`agent/extensions/lib/authored-review.ts`](../agent/extensions/lib/authored-review.ts)
- [`agent/extensions/lib/awake-clock.ts`](../agent/extensions/lib/awake-clock.ts)
- [`agent/extensions/lib/bash-routing.ts`](../agent/extensions/lib/bash-routing.ts)
- [`agent/extensions/lib/basics.ts`](../agent/extensions/lib/basics.ts)
- [`agent/extensions/lib/bearings.ts`](../agent/extensions/lib/bearings.ts)
- [`agent/extensions/lib/binary-read.ts`](../agent/extensions/lib/binary-read.ts)
- [`agent/extensions/lib/blender-studio.ts`](../agent/extensions/lib/blender-studio.ts)
- [`agent/extensions/lib/browser-session.ts`](../agent/extensions/lib/browser-session.ts)
- [`agent/extensions/lib/cache-sentinel.ts`](../agent/extensions/lib/cache-sentinel.ts)
- [`agent/extensions/lib/capability-groups.ts`](../agent/extensions/lib/capability-groups.ts)
- [`agent/extensions/lib/capability-health.ts`](../agent/extensions/lib/capability-health.ts)
- [`agent/extensions/lib/captions.ts`](../agent/extensions/lib/captions.ts)
- [`agent/extensions/lib/catalog-cache-lock.ts`](../agent/extensions/lib/catalog-cache-lock.ts)
- [`agent/extensions/lib/check-evidence.ts`](../agent/extensions/lib/check-evidence.ts)
- [`agent/extensions/lib/checkpoint-files.ts`](../agent/extensions/lib/checkpoint-files.ts)
- [`agent/extensions/lib/child-inspection.ts`](../agent/extensions/lib/child-inspection.ts)
- [`agent/extensions/lib/ci-awareness.ts`](../agent/extensions/lib/ci-awareness.ts)
- [`agent/extensions/lib/code-audit.ts`](../agent/extensions/lib/code-audit.ts)
- [`agent/extensions/lib/code-guidance-signals.ts`](../agent/extensions/lib/code-guidance-signals.ts)
- [`agent/extensions/lib/code-lexical-mask.ts`](../agent/extensions/lib/code-lexical-mask.ts)
- [`agent/extensions/lib/code-quality.ts`](../agent/extensions/lib/code-quality.ts)
- [`agent/extensions/lib/code-structure.ts`](../agent/extensions/lib/code-structure.ts)
- [`agent/extensions/lib/codex-usage.ts`](../agent/extensions/lib/codex-usage.ts)
- [`agent/extensions/lib/cold-resume.ts`](../agent/extensions/lib/cold-resume.ts)
- [`agent/extensions/lib/command-consequence.ts`](../agent/extensions/lib/command-consequence.ts)
- [`agent/extensions/lib/command-intent.ts`](../agent/extensions/lib/command-intent.ts)
- [`agent/extensions/lib/compact-tool-json.ts`](../agent/extensions/lib/compact-tool-json.ts)
- [`agent/extensions/lib/compaction-policy.ts`](../agent/extensions/lib/compaction-policy.ts)
- [`agent/extensions/lib/competence-store.ts`](../agent/extensions/lib/competence-store.ts)
- [`agent/extensions/lib/completion-check.ts`](../agent/extensions/lib/completion-check.ts)
- [`agent/extensions/lib/completion-gate.ts`](../agent/extensions/lib/completion-gate.ts)
- [`agent/extensions/lib/computer-use.ts`](../agent/extensions/lib/computer-use.ts)
- [`agent/extensions/lib/context-anchor.ts`](../agent/extensions/lib/context-anchor.ts)
- [`agent/extensions/lib/context-governor.ts`](../agent/extensions/lib/context-governor.ts)
- [`agent/extensions/lib/context-limits.ts`](../agent/extensions/lib/context-limits.ts)
- [`agent/extensions/lib/context-provenance.ts`](../agent/extensions/lib/context-provenance.ts)
- [`agent/extensions/lib/continuation-notice.ts`](../agent/extensions/lib/continuation-notice.ts)
- [`agent/extensions/lib/cost-evidence.ts`](../agent/extensions/lib/cost-evidence.ts)
- [`agent/extensions/lib/cost-states.ts`](../agent/extensions/lib/cost-states.ts)
- [`agent/extensions/lib/course-check.ts`](../agent/extensions/lib/course-check.ts)
- [`agent/extensions/lib/creative-direction.ts`](../agent/extensions/lib/creative-direction.ts)
- [`agent/extensions/lib/creative-evidence.ts`](../agent/extensions/lib/creative-evidence.ts)
- [`agent/extensions/lib/creative-qa.ts`](../agent/extensions/lib/creative-qa.ts)
- [`agent/extensions/lib/decision-models.ts`](../agent/extensions/lib/decision-models.ts)
- [`agent/extensions/lib/decision-route-holds.ts`](../agent/extensions/lib/decision-route-holds.ts)
- [`agent/extensions/lib/declined-evidence.ts`](../agent/extensions/lib/declined-evidence.ts)
- [`agent/extensions/lib/deliverable-inspect.ts`](../agent/extensions/lib/deliverable-inspect.ts)
- [`agent/extensions/lib/deliverable-ledger.ts`](../agent/extensions/lib/deliverable-ledger.ts)
- [`agent/extensions/lib/delivery-review.ts`](../agent/extensions/lib/delivery-review.ts)
- [`agent/extensions/lib/design-direction.ts`](../agent/extensions/lib/design-direction.ts)
- [`agent/extensions/lib/design-studio.ts`](../agent/extensions/lib/design-studio.ts)
- [`agent/extensions/lib/diagnostic-provenance.ts`](../agent/extensions/lib/diagnostic-provenance.ts)
- [`agent/extensions/lib/disk-guard.ts`](../agent/extensions/lib/disk-guard.ts)
- [`agent/extensions/lib/durable-fs.ts`](../agent/extensions/lib/durable-fs.ts)
- [`agent/extensions/lib/edit-recovery.ts`](../agent/extensions/lib/edit-recovery.ts)
- [`agent/extensions/lib/effort-judge.ts`](../agent/extensions/lib/effort-judge.ts)
- [`agent/extensions/lib/effort-policy.mjs`](../agent/extensions/lib/effort-policy.mjs)
- [`agent/extensions/lib/elevenlabs.ts`](../agent/extensions/lib/elevenlabs.ts)
- [`agent/extensions/lib/execution-evidence.ts`](../agent/extensions/lib/execution-evidence.ts)
- [`agent/extensions/lib/film.ts`](../agent/extensions/lib/film.ts)
- [`agent/extensions/lib/free-models.ts`](../agent/extensions/lib/free-models.ts)
- [`agent/extensions/lib/git-authority.ts`](../agent/extensions/lib/git-authority.ts)
- [`agent/extensions/lib/git-traffic.ts`](../agent/extensions/lib/git-traffic.ts)
- [`agent/extensions/lib/gltf-inspect.ts`](../agent/extensions/lib/gltf-inspect.ts)
- [`agent/extensions/lib/goal-state.ts`](../agent/extensions/lib/goal-state.ts)
- [`agent/extensions/lib/guard-readiness.ts`](../agent/extensions/lib/guard-readiness.ts)
- [`agent/extensions/lib/guarded-process.ts`](../agent/extensions/lib/guarded-process.ts)
- [`agent/extensions/lib/harness-activity.ts`](../agent/extensions/lib/harness-activity.ts)
- [`agent/extensions/lib/harness-capabilities.ts`](../agent/extensions/lib/harness-capabilities.ts)
- [`agent/extensions/lib/harness-config.ts`](../agent/extensions/lib/harness-config.ts)
- [`agent/extensions/lib/harness-notice.ts`](../agent/extensions/lib/harness-notice.ts)
- [`agent/extensions/lib/health-log.ts`](../agent/extensions/lib/health-log.ts)
- [`agent/extensions/lib/heavy-work.ts`](../agent/extensions/lib/heavy-work.ts)
- [`agent/extensions/lib/helper-usage.ts`](../agent/extensions/lib/helper-usage.ts)
- [`agent/extensions/lib/hook-ledger.ts`](../agent/extensions/lib/hook-ledger.ts)
- [`agent/extensions/lib/host-operation-safety.ts`](../agent/extensions/lib/host-operation-safety.ts)
- [`agent/extensions/lib/image-analysis.ts`](../agent/extensions/lib/image-analysis.ts)
- [`agent/extensions/lib/image-compaction.ts`](../agent/extensions/lib/image-compaction.ts)
- [`agent/extensions/lib/image-generate.ts`](../agent/extensions/lib/image-generate.ts)
- [`agent/extensions/lib/image-understand.ts`](../agent/extensions/lib/image-understand.ts)
- [`agent/extensions/lib/intent-context.ts`](../agent/extensions/lib/intent-context.ts)
- [`agent/extensions/lib/intervention-control.ts`](../agent/extensions/lib/intervention-control.ts)
- [`agent/extensions/lib/intervention-intents.ts`](../agent/extensions/lib/intervention-intents.ts)
- [`agent/extensions/lib/intervention-registry.ts`](../agent/extensions/lib/intervention-registry.ts)
- [`agent/extensions/lib/intervention-session.ts`](../agent/extensions/lib/intervention-session.ts)
- [`agent/extensions/lib/intervention-shared.ts`](../agent/extensions/lib/intervention-shared.ts)
- [`agent/extensions/lib/jev-client.ts`](../agent/extensions/lib/jev-client.ts)
- [`agent/extensions/lib/jev-fusion.ts`](../agent/extensions/lib/jev-fusion.ts)
- [`agent/extensions/lib/lean-policy.ts`](../agent/extensions/lib/lean-policy.ts)
- [`agent/extensions/lib/local-cli.ts`](../agent/extensions/lib/local-cli.ts)
- [`agent/extensions/lib/local-installs.ts`](../agent/extensions/lib/local-installs.ts)
- [`agent/extensions/lib/local-intelligence.mjs`](../agent/extensions/lib/local-intelligence.mjs)
- [`agent/extensions/lib/local-models.ts`](../agent/extensions/lib/local-models.ts)
- [`agent/extensions/lib/machine-facts.ts`](../agent/extensions/lib/machine-facts.ts)
- [`agent/extensions/lib/media-model-routing.ts`](../agent/extensions/lib/media-model-routing.ts)
- [`agent/extensions/lib/media-process.ts`](../agent/extensions/lib/media-process.ts)
- [`agent/extensions/lib/media-timeline.ts`](../agent/extensions/lib/media-timeline.ts)
- [`agent/extensions/lib/media-work.ts`](../agent/extensions/lib/media-work.ts)
- [`agent/extensions/lib/memory-guard.ts`](../agent/extensions/lib/memory-guard.ts)
- [`agent/extensions/lib/memory-redaction.ts`](../agent/extensions/lib/memory-redaction.ts)
- [`agent/extensions/lib/metrics-panel.ts`](../agent/extensions/lib/metrics-panel.ts)
- [`agent/extensions/lib/mini-preprocessor.ts`](../agent/extensions/lib/mini-preprocessor.ts)
- [`agent/extensions/lib/model-competence.ts`](../agent/extensions/lib/model-competence.ts)
- [`agent/extensions/lib/model-directory.ts`](../agent/extensions/lib/model-directory.ts)
- [`agent/extensions/lib/model-facts.ts`](../agent/extensions/lib/model-facts.ts)
- [`agent/extensions/lib/model-routing-metrics.ts`](../agent/extensions/lib/model-routing-metrics.ts)
- [`agent/extensions/lib/model-tiers.ts`](../agent/extensions/lib/model-tiers.ts)
- [`agent/extensions/lib/moments.ts`](../agent/extensions/lib/moments.ts)
- [`agent/extensions/lib/music-score.ts`](../agent/extensions/lib/music-score.ts)
- [`agent/extensions/lib/needed.ts`](../agent/extensions/lib/needed.ts)
- [`agent/extensions/lib/needle-assets.mjs`](../agent/extensions/lib/needle-assets.mjs)
- [`agent/extensions/lib/needle-embedding-cache.mjs`](../agent/extensions/lib/needle-embedding-cache.mjs)
- [`agent/extensions/lib/needle-policy.ts`](../agent/extensions/lib/needle-policy.ts)
- [`agent/extensions/lib/needle-runtime.ts`](../agent/extensions/lib/needle-runtime.ts)
- [`agent/extensions/lib/needle-types.ts`](../agent/extensions/lib/needle-types.ts)
- [`agent/extensions/lib/needle-worker.mjs`](../agent/extensions/lib/needle-worker.mjs)
- [`agent/extensions/lib/observation-retrieval.ts`](../agent/extensions/lib/observation-retrieval.ts)
- [`agent/extensions/lib/observer-book.ts`](../agent/extensions/lib/observer-book.ts)
- [`agent/extensions/lib/observer-journal.ts`](../agent/extensions/lib/observer-journal.ts)
- [`agent/extensions/lib/office-build.ts`](../agent/extensions/lib/office-build.ts)
- [`agent/extensions/lib/office-read.ts`](../agent/extensions/lib/office-read.ts)
- [`agent/extensions/lib/office-render.ts`](../agent/extensions/lib/office-render.ts)
- [`agent/extensions/lib/office-zip.ts`](../agent/extensions/lib/office-zip.ts)
- [`agent/extensions/lib/ollama-chat.ts`](../agent/extensions/lib/ollama-chat.ts)
- [`agent/extensions/lib/output-distiller.ts`](../agent/extensions/lib/output-distiller.ts)
- [`agent/extensions/lib/output-overrun.ts`](../agent/extensions/lib/output-overrun.ts)
- [`agent/extensions/lib/owner-recall.ts`](../agent/extensions/lib/owner-recall.ts)
- [`agent/extensions/lib/pace.ts`](../agent/extensions/lib/pace.ts)
- [`agent/extensions/lib/path-safety.ts`](../agent/extensions/lib/path-safety.ts)
- [`agent/extensions/lib/popup-theme.ts`](../agent/extensions/lib/popup-theme.ts)
- [`agent/extensions/lib/pptx-build.ts`](../agent/extensions/lib/pptx-build.ts)
- [`agent/extensions/lib/prefix-reuse.ts`](../agent/extensions/lib/prefix-reuse.ts)
- [`agent/extensions/lib/presets.ts`](../agent/extensions/lib/presets.ts)
- [`agent/extensions/lib/prior-art.ts`](../agent/extensions/lib/prior-art.ts)
- [`agent/extensions/lib/process-owner.ts`](../agent/extensions/lib/process-owner.ts)
- [`agent/extensions/lib/project-identity.ts`](../agent/extensions/lib/project-identity.ts)
- [`agent/extensions/lib/project-intelligence-impl.ts`](../agent/extensions/lib/project-intelligence-impl.ts)
- [`agent/extensions/lib/project-memory-context.ts`](../agent/extensions/lib/project-memory-context.ts)
- [`agent/extensions/lib/project-memory-embedder.ts`](../agent/extensions/lib/project-memory-embedder.ts)
- [`agent/extensions/lib/project-memory-index.ts`](../agent/extensions/lib/project-memory-index.ts)
- [`agent/extensions/lib/project-memory-retrieve.ts`](../agent/extensions/lib/project-memory-retrieve.ts)
- [`agent/extensions/lib/project-profile.ts`](../agent/extensions/lib/project-profile.ts)
- [`agent/extensions/lib/project-tests.ts`](../agent/extensions/lib/project-tests.ts)
- [`agent/extensions/lib/project-vector-store.ts`](../agent/extensions/lib/project-vector-store.ts)
- [`agent/extensions/lib/prompt-analysis-runtime.ts`](../agent/extensions/lib/prompt-analysis-runtime.ts)
- [`agent/extensions/lib/prompt-interpretation.ts`](../agent/extensions/lib/prompt-interpretation.ts)
- [`agent/extensions/lib/provider-refusal.ts`](../agent/extensions/lib/provider-refusal.ts)
- [`agent/extensions/lib/quality-refinement.ts`](../agent/extensions/lib/quality-refinement.ts)
- [`agent/extensions/lib/quality-review-owner.ts`](../agent/extensions/lib/quality-review-owner.ts)
- [`agent/extensions/lib/quality-review-signals.ts`](../agent/extensions/lib/quality-review-signals.ts)
- [`agent/extensions/lib/quality-review.ts`](../agent/extensions/lib/quality-review.ts)
- [`agent/extensions/lib/question.ts`](../agent/extensions/lib/question.ts)
- [`agent/extensions/lib/reckless-guard.ts`](../agent/extensions/lib/reckless-guard.ts)
- [`agent/extensions/lib/reminders-state.ts`](../agent/extensions/lib/reminders-state.ts)
- [`agent/extensions/lib/render-queue.ts`](../agent/extensions/lib/render-queue.ts)
- [`agent/extensions/lib/request-compat.ts`](../agent/extensions/lib/request-compat.ts)
- [`agent/extensions/lib/requirement-ledger.ts`](../agent/extensions/lib/requirement-ledger.ts)
- [`agent/extensions/lib/research-evidence.ts`](../agent/extensions/lib/research-evidence.ts)
- [`agent/extensions/lib/research-scope.ts`](../agent/extensions/lib/research-scope.ts)
- [`agent/extensions/lib/resume-snapshot.ts`](../agent/extensions/lib/resume-snapshot.ts)
- [`agent/extensions/lib/review-coordinator.ts`](../agent/extensions/lib/review-coordinator.ts)
- [`agent/extensions/lib/review-judge.ts`](../agent/extensions/lib/review-judge.ts)
- [`agent/extensions/lib/reviewer-board.ts`](../agent/extensions/lib/reviewer-board.ts)
- [`agent/extensions/lib/rpc-report.ts`](../agent/extensions/lib/rpc-report.ts)
- [`agent/extensions/lib/seatbelt-profile.ts`](../agent/extensions/lib/seatbelt-profile.ts)
- [`agent/extensions/lib/self-mutation-guard.ts`](../agent/extensions/lib/self-mutation-guard.ts)
- [`agent/extensions/lib/self-review.ts`](../agent/extensions/lib/self-review.ts)
- [`agent/extensions/lib/seo-policy.ts`](../agent/extensions/lib/seo-policy.ts)
- [`agent/extensions/lib/session-audit.ts`](../agent/extensions/lib/session-audit.ts)
- [`agent/extensions/lib/session-cost.ts`](../agent/extensions/lib/session-cost.ts)
- [`agent/extensions/lib/session-diagnostics.ts`](../agent/extensions/lib/session-diagnostics.ts)
- [`agent/extensions/lib/session-errors.ts`](../agent/extensions/lib/session-errors.ts)
- [`agent/extensions/lib/session-export-json.ts`](../agent/extensions/lib/session-export-json.ts)
- [`agent/extensions/lib/session-hooks.ts`](../agent/extensions/lib/session-hooks.ts)
- [`agent/extensions/lib/session-metrics.ts`](../agent/extensions/lib/session-metrics.ts)
- [`agent/extensions/lib/session-observability.ts`](../agent/extensions/lib/session-observability.ts)
- [`agent/extensions/lib/session-observer-impl.ts`](../agent/extensions/lib/session-observer-impl.ts)
- [`agent/extensions/lib/session-observer.ts`](../agent/extensions/lib/session-observer.ts)
- [`agent/extensions/lib/session-popup-files.ts`](../agent/extensions/lib/session-popup-files.ts)
- [`agent/extensions/lib/session-pressure.ts`](../agent/extensions/lib/session-pressure.ts)
- [`agent/extensions/lib/session-report.ts`](../agent/extensions/lib/session-report.ts)
- [`agent/extensions/lib/session-signals.ts`](../agent/extensions/lib/session-signals.ts)
- [`agent/extensions/lib/session-spend.ts`](../agent/extensions/lib/session-spend.ts)
- [`agent/extensions/lib/session-stop.ts`](../agent/extensions/lib/session-stop.ts)
- [`agent/extensions/lib/session-sys-prompt.ts`](../agent/extensions/lib/session-sys-prompt.ts)
- [`agent/extensions/lib/session-tail.ts`](../agent/extensions/lib/session-tail.ts)
- [`agent/extensions/lib/session-telemetry.ts`](../agent/extensions/lib/session-telemetry.ts)
- [`agent/extensions/lib/sheet-formula.ts`](../agent/extensions/lib/sheet-formula.ts)
- [`agent/extensions/lib/shell-watch.ts`](../agent/extensions/lib/shell-watch.ts)
- [`agent/extensions/lib/sibling-state.ts`](../agent/extensions/lib/sibling-state.ts)
- [`agent/extensions/lib/skill-relevance.ts`](../agent/extensions/lib/skill-relevance.ts)
- [`agent/extensions/lib/skill-review.ts`](../agent/extensions/lib/skill-review.ts)
- [`agent/extensions/lib/skill-routing.ts`](../agent/extensions/lib/skill-routing.ts)
- [`agent/extensions/lib/skill-telemetry.ts`](../agent/extensions/lib/skill-telemetry.ts)
- [`agent/extensions/lib/slop-guidance-signals.ts`](../agent/extensions/lib/slop-guidance-signals.ts)
- [`agent/extensions/lib/slow-commands.ts`](../agent/extensions/lib/slow-commands.ts)
- [`agent/extensions/lib/small-tools.ts`](../agent/extensions/lib/small-tools.ts)
- [`agent/extensions/lib/snapshot-writer.ts`](../agent/extensions/lib/snapshot-writer.ts)
- [`agent/extensions/lib/source-check.ts`](../agent/extensions/lib/source-check.ts)
- [`agent/extensions/lib/specifics.ts`](../agent/extensions/lib/specifics.ts)
- [`agent/extensions/lib/stable-tool-order.ts`](../agent/extensions/lib/stable-tool-order.ts)
- [`agent/extensions/lib/stall-core.ts`](../agent/extensions/lib/stall-core.ts)
- [`agent/extensions/lib/svg-analysis.ts`](../agent/extensions/lib/svg-analysis.ts)
- [`agent/extensions/lib/svg-check.ts`](../agent/extensions/lib/svg-check.ts)
- [`agent/extensions/lib/svg-inspect.ts`](../agent/extensions/lib/svg-inspect.ts)
- [`agent/extensions/lib/system-pressure.ts`](../agent/extensions/lib/system-pressure.ts)
- [`agent/extensions/lib/task-pipelines.ts`](../agent/extensions/lib/task-pipelines.ts)
- [`agent/extensions/lib/taste-directions.ts`](../agent/extensions/lib/taste-directions.ts)
- [`agent/extensions/lib/taste-ledger.ts`](../agent/extensions/lib/taste-ledger.ts)
- [`agent/extensions/lib/taste-notebook.ts`](../agent/extensions/lib/taste-notebook.ts)
- [`agent/extensions/lib/team.ts`](../agent/extensions/lib/team.ts)
- [`agent/extensions/lib/token-budget.ts`](../agent/extensions/lib/token-budget.ts)
- [`agent/extensions/lib/tool-discovery.ts`](../agent/extensions/lib/tool-discovery.ts)
- [`agent/extensions/lib/tool-schema.ts`](../agent/extensions/lib/tool-schema.ts)
- [`agent/extensions/lib/ui-doctrine.ts`](../agent/extensions/lib/ui-doctrine.ts)
- [`agent/extensions/lib/user-words.ts`](../agent/extensions/lib/user-words.ts)
- [`agent/extensions/lib/utility-client.ts`](../agent/extensions/lib/utility-client.ts)
- [`agent/extensions/lib/vendor-policy.ts`](../agent/extensions/lib/vendor-policy.ts)
- [`agent/extensions/lib/video-art.ts`](../agent/extensions/lib/video-art.ts)
- [`agent/extensions/lib/video-browser.ts`](../agent/extensions/lib/video-browser.ts)
- [`agent/extensions/lib/video-color-evidence.ts`](../agent/extensions/lib/video-color-evidence.ts)
- [`agent/extensions/lib/video-listen.ts`](../agent/extensions/lib/video-listen.ts)
- [`agent/extensions/lib/video-motion.ts`](../agent/extensions/lib/video-motion.ts)
- [`agent/extensions/lib/video-review-evidence.ts`](../agent/extensions/lib/video-review-evidence.ts)
- [`agent/extensions/lib/video-segments.ts`](../agent/extensions/lib/video-segments.ts)
- [`agent/extensions/lib/video-studio.ts`](../agent/extensions/lib/video-studio.ts)
- [`agent/extensions/lib/wire-warmth.ts`](../agent/extensions/lib/wire-warmth.ts)
- [`agent/extensions/lib/work-state.ts`](../agent/extensions/lib/work-state.ts)
- [`agent/extensions/lib/workspace-page.ts`](../agent/extensions/lib/workspace-page.ts)
- [`agent/extensions/lib/workspace-write-lease.ts`](../agent/extensions/lib/workspace-write-lease.ts)
- [`agent/extensions/lib/worktree-checkpoint.ts`](../agent/extensions/lib/worktree-checkpoint.ts)
- [`agent/extensions/lib/xml-lite.ts`](../agent/extensions/lib/xml-lite.ts)
- [`agent/extensions/lib/yunreadyuse-client.ts`](../agent/extensions/lib/yunreadyuse-client.ts)
- [`agent/extensions/lib/yunskills-active.ts`](../agent/extensions/lib/yunskills-active.ts)
- [`agent/extensions/lib/yunskills.ts`](../agent/extensions/lib/yunskills.ts)
- [`agent/extensions/lib/yunusbridge.ts`](../agent/extensions/lib/yunusbridge.ts)
- [`agent/extensions/lib/yunuschrome.ts`](../agent/extensions/lib/yunuschrome.ts)

### Local forks

- [`agent/extensions/pi-background-tasks`](../agent/extensions/pi-background-tasks) — package `pi-background-tasks`
- [`agent/extensions/pi-lens`](../agent/extensions/pi-lens) — package `pi-lens`
- [`agent/extensions/pi-memory`](../agent/extensions/pi-memory) — package `pi-memory`
- [`agent/extensions/pi-subagents`](../agent/extensions/pi-subagents) — package `pi-subagents`
- [`agent/extensions/pi-web-access`](../agent/extensions/pi-web-access) — package `pi-web-access`
- [`agent/extensions/rpiv-todo`](../agent/extensions/rpiv-todo) — package `@juicesharp/rpiv-todo`

### Manifest support files

- [`agent/extensions/lib/micro-intelligence/advisory.ts`](../agent/extensions/lib/micro-intelligence/advisory.ts)
- [`agent/extensions/lib/micro-intelligence/evidence.ts`](../agent/extensions/lib/micro-intelligence/evidence.ts)
- [`agent/extensions/lib/micro-intelligence/health.ts`](../agent/extensions/lib/micro-intelligence/health.ts)
- [`agent/extensions/lib/micro-intelligence/intent.ts`](../agent/extensions/lib/micro-intelligence/intent.ts)
- [`agent/extensions/lib/micro-intelligence/jev-decisions.ts`](../agent/extensions/lib/micro-intelligence/jev-decisions.ts)
- [`agent/extensions/lib/micro-intelligence/metrics.ts`](../agent/extensions/lib/micro-intelligence/metrics.ts)
- [`agent/extensions/lib/micro-intelligence/rerank.ts`](../agent/extensions/lib/micro-intelligence/rerank.ts)
- [`agent/extensions/lib/micro-intelligence/retrieval.ts`](../agent/extensions/lib/micro-intelligence/retrieval.ts)
- [`agent/extensions/lib/micro-intelligence/review.ts`](../agent/extensions/lib/micro-intelligence/review.ts)
- [`agent/extensions/lib/micro-intelligence/span-sensor.ts`](../agent/extensions/lib/micro-intelligence/span-sensor.ts)
- [`agent/extensions/lib/micro-intelligence/status.ts`](../agent/extensions/lib/micro-intelligence/status.ts)
- [`agent/extensions/lib/project-intelligence/client.mjs`](../agent/extensions/lib/project-intelligence/client.mjs)
- [`agent/extensions/lib/project-intelligence/continuity.mjs`](../agent/extensions/lib/project-intelligence/continuity.mjs)
- [`agent/extensions/lib/project-intelligence/discovery-parsers.mjs`](../agent/extensions/lib/project-intelligence/discovery-parsers.mjs)
- [`agent/extensions/lib/project-intelligence/discovery.mjs`](../agent/extensions/lib/project-intelligence/discovery.mjs)
- [`agent/extensions/lib/project-intelligence/heartbeat.mjs`](../agent/extensions/lib/project-intelligence/heartbeat.mjs)
- [`agent/extensions/lib/project-intelligence/identity.mjs`](../agent/extensions/lib/project-intelligence/identity.mjs)
- [`agent/extensions/lib/project-intelligence/privacy.mjs`](../agent/extensions/lib/project-intelligence/privacy.mjs)
- [`agent/extensions/lib/project-intelligence/query.mjs`](../agent/extensions/lib/project-intelligence/query.mjs)
- [`agent/extensions/lib/project-intelligence/store.mjs`](../agent/extensions/lib/project-intelligence/store.mjs)
- [`agent/extensions/lib/project-intelligence/viewer-assets/app.js`](../agent/extensions/lib/project-intelligence/viewer-assets/app.js)
- [`agent/extensions/lib/project-intelligence/viewer-assets/cytoscape.min.js`](../agent/extensions/lib/project-intelligence/viewer-assets/cytoscape.min.js)
- [`agent/extensions/lib/project-intelligence/viewer-server.mjs`](../agent/extensions/lib/project-intelligence/viewer-server.mjs)
- [`agent/extensions/lib/project-intelligence/viewer.mjs`](../agent/extensions/lib/project-intelligence/viewer.mjs)
- [`agent/extensions/lib/project-intelligence/worker.mjs`](../agent/extensions/lib/project-intelligence/worker.mjs)
- [`agent/extensions/lib/utility-mcp/catalog.mjs`](../agent/extensions/lib/utility-mcp/catalog.mjs)
- [`agent/extensions/lib/utility-mcp/files.mjs`](../agent/extensions/lib/utility-mcp/files.mjs)
- [`agent/extensions/lib/utility-mcp/local_operations.py`](../agent/extensions/lib/utility-mcp/local_operations.py)
- [`agent/extensions/lib/utility-mcp/probe.py`](../agent/extensions/lib/utility-mcp/probe.py)
- [`agent/extensions/lib/utility-mcp/server.mjs`](../agent/extensions/lib/utility-mcp/server.mjs)
- [`agent/extensions/lib/utility-mcp/worker.mjs`](../agent/extensions/lib/utility-mcp/worker.mjs)
- [`agent/extensions/pi-background-tasks/src/core/completion-wake.ts`](../agent/extensions/pi-background-tasks/src/core/completion-wake.ts)
- [`agent/extensions/pi-lens/context-code.mjs`](../agent/extensions/pi-lens/context-code.mjs)
- [`agent/extensions/pi-lens/context-lsp.mjs`](../agent/extensions/pi-lens/context-lsp.mjs)
- [`agent/extensions/pi-lens/context-tools.ts`](../agent/extensions/pi-lens/context-tools.ts)
- [`agent/extensions/pi-lens/semantic-radar/fuzzy-identifiers.mjs`](../agent/extensions/pi-lens/semantic-radar/fuzzy-identifiers.mjs)
- [`agent/extensions/pi-lens/semantic-radar/neural-ranker.mjs`](../agent/extensions/pi-lens/semantic-radar/neural-ranker.mjs)
- [`agent/extensions/pi-lens/semantic-radar/rank-features.mjs`](../agent/extensions/pi-lens/semantic-radar/rank-features.mjs)
- [`agent/extensions/pi-lens/semantic-radar/reuse-ranker-model.json`](../agent/extensions/pi-lens/semantic-radar/reuse-ranker-model.json)
- [`agent/extensions/pi-memory/context-salience.ts`](../agent/extensions/pi-memory/context-salience.ts)
- [`agent/extensions/pi-memory/context-tools.ts`](../agent/extensions/pi-memory/context-tools.ts)
- [`agent/extensions/pi-memory/mutation.ts`](../agent/extensions/pi-memory/mutation.ts)
- [`agent/extensions/pi-memory/priming.ts`](../agent/extensions/pi-memory/priming.ts)
- [`agent/extensions/pi-memory/project-identity.ts`](../agent/extensions/pi-memory/project-identity.ts)
- [`agent/extensions/pi-subagents/src/runs/shared/common-task.ts`](../agent/extensions/pi-subagents/src/runs/shared/common-task.ts)
- [`agent/extensions/pi-subagents/src/runs/shared/file-verification.ts`](../agent/extensions/pi-subagents/src/runs/shared/file-verification.ts)
- [`agent/extensions/pi-subagents/src/shared/progress-evidence.ts`](../agent/extensions/pi-subagents/src/shared/progress-evidence.ts)
- [`agent/extensions/rpiv-todo/state/plan.ts`](../agent/extensions/rpiv-todo/state/plan.ts)
- [`agent/scripts/asr-listen.py`](../agent/scripts/asr-listen.py)
- [`agent/scripts/auto-update.sh`](../agent/scripts/auto-update.sh)
- [`agent/scripts/blender-studio.py`](../agent/scripts/blender-studio.py)
- [`agent/scripts/browser-diagnostics.mjs`](../agent/scripts/browser-diagnostics.mjs)
- [`agent/scripts/browser-markers.mjs`](../agent/scripts/browser-markers.mjs)
- [`agent/scripts/browser-page-tools.mjs`](../agent/scripts/browser-page-tools.mjs)
- [`agent/scripts/browser-session-lease.mjs`](../agent/scripts/browser-session-lease.mjs)
- [`agent/scripts/browser-session-runner.mjs`](../agent/scripts/browser-session-runner.mjs)
- [`agent/scripts/compatibility/hook-lifecycle-integrity-test.mjs`](../agent/scripts/compatibility/hook-lifecycle-integrity-test.mjs)
- [`agent/scripts/computer-use-input.py`](../agent/scripts/computer-use-input.py)
- [`agent/scripts/computer-use-portal.py`](../agent/scripts/computer-use-portal.py)
- [`agent/scripts/core-update.mjs`](../agent/scripts/core-update.mjs)
- [`agent/scripts/harness-readonly-exec.py`](../agent/scripts/harness-readonly-exec.py)
- [`agent/scripts/lib/core-compatibility.mjs`](../agent/scripts/lib/core-compatibility.mjs)
- [`agent/scripts/lib/owned-core.mjs`](../agent/scripts/lib/owned-core.mjs)
- [`agent/scripts/lib/paragraph_selector.py`](../agent/scripts/lib/paragraph_selector.py)
- [`agent/scripts/mini-preprocessor.py`](../agent/scripts/mini-preprocessor.py)
- [`agent/scripts/music-soundfont.py`](../agent/scripts/music-soundfont.py)
- [`agent/scripts/narrate.py`](../agent/scripts/narrate.py)
- [`agent/scripts/pi-launch.sh`](../agent/scripts/pi-launch.sh)
- [`agent/scripts/process-owner.sh`](../agent/scripts/process-owner.sh)
- [`agent/scripts/render-capture.mjs`](../agent/scripts/render-capture.mjs)
- [`agent/scripts/render-design-state.mjs`](../agent/scripts/render-design-state.mjs)
- [`agent/scripts/render-noise-state.mjs`](../agent/scripts/render-noise-state.mjs)
- [`agent/scripts/render-page-state.mjs`](../agent/scripts/render-page-state.mjs)
- [`agent/scripts/repair-harness-hardlinks.py`](../agent/scripts/repair-harness-hardlinks.py)
- [`agent/scripts/sandbox-runner.py`](../agent/scripts/sandbox-runner.py)
- [`agent/scripts/skill-mirrors.mjs`](../agent/scripts/skill-mirrors.mjs)
- [`agent/scripts/systemd/pi-mini-preprocessor.service`](../agent/scripts/systemd/pi-mini-preprocessor.service)
- [`agent/scripts/transaction.mjs`](../agent/scripts/transaction.mjs)
- [`agent/scripts/ui-motion-runtime.mjs`](../agent/scripts/ui-motion-runtime.mjs)
- [`agent/scripts/video-browser.mjs`](../agent/scripts/video-browser.mjs)
- [`agent/scripts/video-render.mjs`](../agent/scripts/video-render.mjs)
- [`agent/scripts/workspace-facts.mjs`](../agent/scripts/workspace-facts.mjs)

### Folded markers

- `extensions/pi-lens/dist/index.js` — pi-lens exact-repeat mark dedup (bundle; per-module copies deleted in fork trim) (marker `PI_LENS_MARK_DEDUP`)
- `extensions/pi-memory/store.ts` — pi-memory project scope (marker `PROJECT_SCOPE`)
- `extensions/pi-subagents/src/runs/background/subagent-runner.ts` — subagent background runner inference gate (marker `PI_SUBAGENT_PRESSURE`)
- `extensions/pi-subagents/src/runs/foreground/execution.ts` — subagent foreground inference gate (marker `PI_SUBAGENT_PRESSURE`)

### Vendored runtime dependencies

- `@ast-grep/cli`
- `@ast-grep/napi`
- `@mozilla/readability`
- `@xmldom/xmldom`
- `acorn`
- `defuddle`
- `jiti`
- `js-yaml`
- `linkedom`
- `minimatch`
- `p-limit`
- `pidusage`
- `playwright`
- `three`
- `turndown`
- `typebox`
- `undici`
- `unpdf`
- `vscode-jsonrpc`
- `web-tree-sitter`
- `yaml`

### Extension packages

- _None recorded in the manifest/source tree._

## Skills

The exporter includes 35 public skill directories. This list is a path inventory; skill contents remain in their linked `SKILL.md` files.

- `3d-cad` — [`agent/skills/3d-cad/SKILL.md`](../agent/skills/3d-cad/SKILL.md)
- `anatomy` — [`agent/skills/anatomy/SKILL.md`](../agent/skills/anatomy/SKILL.md)
- `anatomy-reveal` — [`agent/skills/anatomy-reveal/SKILL.md`](../agent/skills/anatomy-reveal/SKILL.md)
- `api-security` — [`agent/skills/api-security/SKILL.md`](../agent/skills/api-security/SKILL.md)
- `audio` — [`agent/skills/audio/SKILL.md`](../agent/skills/audio/SKILL.md)
- `browser` — [`agent/skills/browser/SKILL.md`](../agent/skills/browser/SKILL.md)
- `build` — [`agent/skills/build/SKILL.md`](../agent/skills/build/SKILL.md)
- `cinetic` — [`agent/skills/cinetic/SKILL.md`](../agent/skills/cinetic/SKILL.md)
- `copywriting` — [`agent/skills/copywriting/SKILL.md`](../agent/skills/copywriting/SKILL.md)
- `create` — [`agent/skills/create/SKILL.md`](../agent/skills/create/SKILL.md)
- `data-science` — [`agent/skills/data-science/SKILL.md`](../agent/skills/data-science/SKILL.md)
- `delivery-review` — [`agent/skills/delivery-review/SKILL.md`](../agent/skills/delivery-review/SKILL.md)
- `engineering` — [`agent/skills/engineering/SKILL.md`](../agent/skills/engineering/SKILL.md)
- `frontend` — [`agent/skills/frontend/SKILL.md`](../agent/skills/frontend/SKILL.md)
- `git-github` — [`agent/skills/git-github/SKILL.md`](../agent/skills/git-github/SKILL.md)
- `growth-finance` — [`agent/skills/growth-finance/SKILL.md`](../agent/skills/growth-finance/SKILL.md)
- `harness-self-maintenance` — [`agent/skills/harness-self-maintenance/SKILL.md`](../agent/skills/harness-self-maintenance/SKILL.md)
- `iso-glow` — [`agent/skills/iso-glow/SKILL.md`](../agent/skills/iso-glow/SKILL.md)
- `linux-ops` — [`agent/skills/linux-ops/SKILL.md`](../agent/skills/linux-ops/SKILL.md)
- `media` — [`agent/skills/media/SKILL.md`](../agent/skills/media/SKILL.md)
- `ml` — [`agent/skills/ml/SKILL.md`](../agent/skills/ml/SKILL.md)
- `networking` — [`agent/skills/networking/SKILL.md`](../agent/skills/networking/SKILL.md)
- `office-documents` — [`agent/skills/office-documents/SKILL.md`](../agent/skills/office-documents/SKILL.md)
- `operate` — [`agent/skills/operate/SKILL.md`](../agent/skills/operate/SKILL.md)
- `painterly-canvas` — [`agent/skills/painterly-canvas/SKILL.md`](../agent/skills/painterly-canvas/SKILL.md)
- `research` — [`agent/skills/research/SKILL.md`](../agent/skills/research/SKILL.md)
- `research-writing` — [`agent/skills/research-writing/SKILL.md`](../agent/skills/research-writing/SKILL.md)
- `scrolltide` — [`agent/skills/scrolltide/SKILL.md`](../agent/skills/scrolltide/SKILL.md)
- `signature-experience` — [`agent/skills/signature-experience/SKILL.md`](../agent/skills/signature-experience/SKILL.md)
- `svg-images` — [`agent/skills/svg-images/SKILL.md`](../agent/skills/svg-images/SKILL.md)
- `systems-languages` — [`agent/skills/systems-languages/SKILL.md`](../agent/skills/systems-languages/SKILL.md)
- `ui-design` — [`agent/skills/ui-design/SKILL.md`](../agent/skills/ui-design/SKILL.md)
- `uncommon-web` — [`agent/skills/uncommon-web/SKILL.md`](../agent/skills/uncommon-web/SKILL.md)
- `web-motion` — [`agent/skills/web-motion/SKILL.md`](../agent/skills/web-motion/SKILL.md)
- `yunuschrome` — [`agent/skills/yunuschrome/SKILL.md`](../agent/skills/yunuschrome/SKILL.md)

## Migration test fixtures

The historical core transforms were deleted after the owned-core migration (see PATCH-MIGRATION.md). Runtime behavior is owned directly in `runtime/core/*/src` and `extensions/`; no transform catalogue remains.

- _None recorded in the manifest/source tree._

## Public documentation

- [`docs/3D-STUDIO.md`](3D-STUDIO.md)
- [`docs/ACTION-PLANS.md`](ACTION-PLANS.md)
- [`docs/ADAPTIVE-EXECUTION.md`](ADAPTIVE-EXECUTION.md)
- [`docs/ANATOMY.md`](ANATOMY.md)
- [`docs/ANTI-SLOP-CHECKLIST.md`](ANTI-SLOP-CHECKLIST.md)
- [`docs/ART-DIRECTION.md`](ART-DIRECTION.md)
- [`docs/ASYNC-AND-STUDIO.md`](ASYNC-AND-STUDIO.md)
- [`docs/AUTONOMOUS-ORCHESTRATION.md`](AUTONOMOUS-ORCHESTRATION.md)
- [`docs/BRIDGE.md`](BRIDGE.md)
- [`docs/CODE-AUDIT.md`](CODE-AUDIT.md)
- [`docs/CODE-QUALITY.md`](CODE-QUALITY.md)
- [`docs/COMPETENCE-CONTROL.md`](COMPETENCE-CONTROL.md)
- [`docs/COMPUTER-USE.md`](COMPUTER-USE.md)
- [`docs/CORE-OWNERSHIP.md`](CORE-OWNERSHIP.md)
- [`docs/CORE-UPDATES.md`](CORE-UPDATES.md)
- [`docs/COST-ACCOUNTING.md`](COST-ACCOUNTING.md)
- [`docs/DESIGN-STUDIO.md`](DESIGN-STUDIO.md)
- [`docs/DESKTOP.md`](DESKTOP.md)
- [`docs/EMAIL.md`](EMAIL.md)
- [`docs/ENGINEERING-RELIABILITY.md`](ENGINEERING-RELIABILITY.md)
- [`docs/EXTENSION-HOST.md`](EXTENSION-HOST.md)
- [`docs/GOAL.md`](GOAL.md)
- [`docs/GUARDIAN-INTELLIGENCE.md`](GUARDIAN-INTELLIGENCE.md)
- [`docs/GUIDANCE-AND-DIAGNOSTICS.md`](GUIDANCE-AND-DIAGNOSTICS.md)
- [`docs/INFERENCE-CACHING.md`](INFERENCE-CACHING.md)
- [`docs/INSTALL.md`](INSTALL.md)
- [`docs/INTENT.md`](INTENT.md)
- [`docs/ISOLATION-AND-WEB.md`](ISOLATION-AND-WEB.md)
- [`docs/LOCAL-INTELLIGENCE.md`](LOCAL-INTELLIGENCE.md)
- [`docs/LOCAL-MODELS.md`](LOCAL-MODELS.md)
- [`docs/MEDIA-CREATION.md`](MEDIA-CREATION.md)
- [`docs/MEDIA-PREFLIGHT.md`](MEDIA-PREFLIGHT.md)
- [`docs/MICRO-INTELLIGENCE.md`](MICRO-INTELLIGENCE.md)
- [`docs/MODEL-ROUTING.md`](MODEL-ROUTING.md)
- [`docs/OBSERVER-BOOK.md`](OBSERVER-BOOK.md)
- [`docs/OFFICE-AND-DELIVERABLES.md`](OFFICE-AND-DELIVERABLES.md)
- [`docs/ORCHESTRATION-EVIDENCE.md`](ORCHESTRATION-EVIDENCE.md)
- [`docs/PATCH-MIGRATION.md`](PATCH-MIGRATION.md)
- [`docs/PLATFORMS.md`](PLATFORMS.md)
- [`docs/PRIOR-ART.md`](PRIOR-ART.md)
- [`docs/PROJECT-INTELLIGENCE.md`](PROJECT-INTELLIGENCE.md)
- [`docs/PUBLISHING.md`](PUBLISHING.md)
- [`docs/RECOVERY-AND-TESTING.md`](RECOVERY-AND-TESTING.md)
- [`docs/REVIEWS-AND-COUNCILS.md`](REVIEWS-AND-COUNCILS.md)
- [`docs/RUST-CORE.md`](RUST-CORE.md)
- [`docs/SANDBOXES.md`](SANDBOXES.md)
- [`docs/SCREENSHOTS.md`](SCREENSHOTS.md)
- [`docs/SECURITY.md`](SECURITY.md)
- [`docs/SESSION-LOG.md`](SESSION-LOG.md)
- [`docs/SESSION-METRICS.md`](SESSION-METRICS.md)
- [`docs/SESSION-OBSERVER.md`](SESSION-OBSERVER.md)
- [`docs/SESSION-ORCHESTRATION.md`](SESSION-ORCHESTRATION.md)
- [`docs/SESSIONS-AND-RECOVERY.md`](SESSIONS-AND-RECOVERY.md)
- [`docs/SITE-SEO.md`](SITE-SEO.md)
- [`docs/SKILLS-AND-CHECKS.md`](SKILLS-AND-CHECKS.md)
- [`docs/STARTUP.md`](STARTUP.md)
- [`docs/STRUCTURE.md`](STRUCTURE.md)
- [`docs/SUBAGENT-CONTRACTS.md`](SUBAGENT-CONTRACTS.md)
- [`docs/TASK-PIPELINES.md`](TASK-PIPELINES.md)
- [`docs/TASK-STATE-GRAPH.md`](TASK-STATE-GRAPH.md)
- [`docs/TEAM.md`](TEAM.md)
- [`docs/TERMINAL-INTERFACE.md`](TERMINAL-INTERFACE.md)
- [`docs/TESTING.md`](TESTING.md)
- [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md)
- [`docs/UI-ENGINEERING.md`](UI-ENGINEERING.md)
- [`docs/VECTOR-MEMORY.md`](VECTOR-MEMORY.md)
- [`docs/VIDEO-STUDIO.md`](VIDEO-STUDIO.md)

## Retired source markers

The manifest tombstones retired names so the inventory can explain historical references without presenting them as available capabilities.

- `*-auto-models.ts` — retired 2026-08-31: the 7 provider auto-catalog extensions (openrouter, baseten, cerebras, friendli, lmstudio, orcarouter, together) — superseded by native pi-ai catalogs + static models.json; backups/provider-cleanup-20260831/. SUPERSEDED AGAIN 2026-08-31 by extensions/live-models.ts (single live-catalog extension for openrouter/orcarouter/together/friendli — native catalog lacks orcarouter entirely; live lists merged over the store)
- `a-speech-fix.ts` — retired 2026-08-31: speech-to-text misdecoding rewriter (input-hook mapping/fuzzy corrector) removed at user direction; its config speech-fix.json deleted with it; both moved to backups/retired-extensions/
- `ambient-frames.ts` — retired 2026-10-10: fixed-camera RGB atmosphere had no tool after video_ambient was removed. Do not recreate
- `anthropic-attribution.ts` — retired 2026-12-08: Removed with the /claude-cache command: it re-signed requests to the first-party Anthropic provider as Claude Code (version strings, beta headers, session ids) and YunusPi does not use the Anthropic subscription. Minimax and Kimi Coding use the built-in anthropic-messages stream directly.
- `auto-apply-extensions.sh` — retired 2026-09-01: sole consumer of the PI_AUTOUPDATE banner trigger; removed with it (auto-update.sh also no longer runs pi update --extensions)
- `auto-recover.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `auto-update-extensions.mjs` — retired 2026-09-01: dormant: settings.packages=[] since the 2026-08-31 fork completion — session-start auto-apply of npm extension updates had nothing to apply; extensions are local forks updated via git; moved to backups/retired-patches/
- `bash-router.ts` — retired 2026-10-10: annotation hook that nudged bash commands toward dedicated tools; the nudges duplicated tool descriptions and tool_search. The pure classifier stays in lib/bash-routing.ts for guidance and test detection. Do not recreate
- `bulk-edit.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). bulk_edit tool removed: 4 calls in 30 days; the edit tool with several edits[] entries covers the same work. Do not recreate.
- `capabilities.ts` — retired 2026-09-02: user direction: one-time per-session delegation/parallelism awareness message removed permanently (no backup) — the toolkit reachability is already evident from the tool list itself. Do not recreate
- `colab.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). colab tool and google-colab-cli helper removed: 0 calls in 30 days; its helpers, skill folder and pipeline/routing entries deleted with it. Do not recreate.
- `config/llm_preferences.example.json` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `context-composition.json` — retired 2026-08-31: orphan of deleted pi-context-router; no writer/reader since 2026-08-12
- `context-mode` — retired 2026-09-01: user direction: context/knowledge-base system removed entirely — ctx_* MCP-bridge tools, 8 ctx skills, CM_PREWARM folded marker, ctx group in tool-loader, ctx overrides/excludes, drift-prompt mention; ~/.pi/context-mode/ state archived to ~/.pi/backups/retired-context-mode-state-20260901; fork moved to backups/retired-extensions/context-mode. Do not recreate
- `context-profile.ts` — retired 2026-10-10: 0 uses in 45 days of sessions; context diagnostics live in session_self. Do not recreate
- `desktop-session.ts` — retired 2026-10-10: 1 use in 45 days; Xvfb/xdotool via bash is enough. Do not recreate
- `docs/LLM-PREFERENCES.md` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `DOCTRINE.md` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `expert-director.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `fs-organize.ts` — retired 2026-10-10: 0 uses; file organization is plain bash guidance in the linux-ops skill. Do not recreate
- `governor-core.ts` — retired 2026-09-02: user direction: governor policy core removed with governor.ts (see that tombstone) — no broker remains; each extension owns its own injection gating. Do not recreate
- `governor.ts` — retired 2026-09-02: user direction: injection-budget broker removed permanently (no backup) — governor.ts + lib/governor-core.ts, /gov /why commands, governance tool, ~/.pi/governor policy/state all deleted. reminders/checkpoints/siblings now inject directly with their own hysteresis/dedup. Do not recreate
- `greybeard` — retired 2026-09-01: user direction: Greybeard standards engine removed entirely — fork (standards dir, skills, /greybeard commands, code-intent JIT banner) deleted; shared detectCodeIntent heuristic removed from tool-loader.ts; fork moved to backups/retired-extensions/greybeard. Do not recreate
- `harness-config.json` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `last-model.ts` — retired 2026-10-10: merged into model-config.ts (one model bookkeeping extension). Do not recreate
- `lib/artifact-checks.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). value_convert helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/bulk-edit.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). bulk_edit helper removed with the bulk_edit tool (4 calls in 30 days). Do not recreate.
- `lib/colab-auth.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). colab auth helper removed with the colab tool (0 calls in 30 days). Do not recreate.
- `lib/colab-jobs.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). colab job helper removed with the colab tool (0 calls in 30 days). Do not recreate.
- `lib/colab.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). colab helper removed with the colab tool (0 calls in 30 days). Do not recreate.
- `lib/data-query.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). data_query helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/double.ts` — retired 2026-10-19: Twin-stream reconciliation mode removed 2026-10-19 at the user's direction: it was useless. Its command, environment flag, messages, runner and tests are gone. Do not recreate
- `lib/expert-brief.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `lib/expert-convergence.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `lib/expert-critics.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `lib/expert-doctrine.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `lib/expert-domains.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `lib/expert-taste.ts` — retired 2026-10-19: Expert Director domain-excellence layer removed 2026-10-19: retired by default since the lean-gates wave, 13 tool calls across all recorded sessions, ~137KB of doctrine/critics/taste code imported on every boot. detectTaskType (its one live consumer path) moved into lib/prior-art.ts. Quality routing stays with quality_review, the design-direction protocol and skills.
- `lib/film-blend.ts` — retired 2026-10-19: Boost briefs cut to short standards in lib/presets.ts: chained boosts produced a 21k-character kickoff whose /noslop and /nobug briefs audited a codebase during a video job and whose film blend cast three skills as a crew.
- `lib/guidance-topics-domains.ts` — retired 2026-10-19: Ambient capability hints, first-prompt orientation and topic routing removed: they injected unrelated advice into the agent context (an alt-text hint during a video render, ui_explore at 320px for a Remotion file, harness-preservation notes in user projects).
- `lib/guidance-topics-systems.ts` — retired 2026-10-19: Ambient capability hints, first-prompt orientation and topic routing removed: they injected unrelated advice into the agent context (an alt-text hint during a video render, ui_explore at 320px for a Remotion file, harness-preservation notes in user projects).
- `lib/guidance-topics.ts` — retired 2026-10-19: Ambient capability hints, first-prompt orientation and topic routing removed: they injected unrelated advice into the agent context (an alt-text hint during a video render, ui_explore at 320px for a Remotion file, harness-preservation notes in user projects).
- `lib/harness-orientation.ts` — retired 2026-10-19: Ambient capability hints, first-prompt orientation and topic routing removed: they injected unrelated advice into the agent context (an alt-text hint during a video render, ui_explore at 320px for a Remotion file, harness-preservation notes in user projects).
- `lib/media-sync.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/micro-intelligence/micro-task.ts` — retired 2026-10-19: micro_task removed: zero calls in 30 days of sessions, yet it was always active and its schema described synthetic qualification runs and Jev/Kev batches the agent never needed.
- `lib/micro-intelligence/micro-worker.ts` — retired 2026-10-19: micro_task removed: zero calls in 30 days of sessions, yet it was always active and its schema described synthetic qualification runs and Jev/Kev batches the agent never needed.
- `lib/micro-intelligence/model-qual-lab.ts` — retired 2026-10-19: Model qualification for helper roles (micro-worker, skill router, coding child, observer, reviewer, fallback) removed with role routing: every role runs on the session model.
- `lib/micro-intelligence/router-shadow.ts` — retired 2026-10-19: Automatic helper and per-role model routing removed 2026-10-19: subagents, reviewers, the observer and prompt analysis run on the session model, and subagents start only when the main model calls the tool. Measured: automatic assist fanout launched 2-3 child sessions on other providers for a five-call task, all of which failed after 40-110 s.
- `lib/model-routing-store.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `lib/motion-inspect.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). motion_inspect helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/motion-library.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/noslop.ts` — retired 2026-10-19: Boost briefs cut to short standards in lib/presets.ts: chained boosts produced a 21k-character kickoff whose /noslop and /nobug briefs audited a codebase during a video job and whose film blend cast three skills as a crew.
- `lib/numeric-checks.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). math_check helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/observer-model-evidence.ts` — retired 2026-10-19: Automatic helper and per-role model routing removed 2026-10-19: subagents, reviewers, the observer and prompt analysis run on the session model, and subagents start only when the main model calls the tool. Measured: automatic assist fanout launched 2-3 child sessions on other providers for a five-call task, all of which failed after 40-110 s.
- `lib/relevant-guidance.ts` — retired 2026-10-19: Ambient capability hints, first-prompt orientation and topic routing removed: they injected unrelated advice into the agent context (an alt-text hint during a video render, ui_explore at 320px for a Remotion file, harness-preservation notes in user projects).
- `lib/scope-deliberation.ts` — retired 2026-10-19: Automatic helper and per-role model routing removed 2026-10-19: subagents, reviewers, the observer and prompt analysis run on the session model, and subagents start only when the main model calls the tool. Measured: automatic assist fanout launched 2-3 child sessions on other providers for a five-call task, all of which failed after 40-110 s.
- `lib/scoped-snapshots.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). snapshot store removed with workdir_snapshot (0 calls in 30 days). Do not recreate.
- `lib/service-probe.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). service-detail helper removed with the sys_probe tool (0 calls in 30 days). Do not recreate.
- `lib/shot-scene.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/skill-discovery-controller.ts` — retired 2026-10-19: Automatic helper and per-role model routing removed 2026-10-19: subagents, reviewers, the observer and prompt analysis run on the session model, and subagents start only when the main model calls the tool. Measured: automatic assist fanout launched 2-3 child sessions on other providers for a five-call task, all of which failed after 40-110 s.
- `lib/skill-discovery.ts` — retired 2026-10-19: Automatic helper and per-role model routing removed 2026-10-19: subagents, reviewers, the observer and prompt analysis run on the session model, and subagents start only when the main model calls the tool. Measured: automatic assist fanout launched 2-3 child sessions on other providers for a five-call task, all of which failed after 40-110 s.
- `lib/svg-render.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). svg_render helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/sys-probe.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). sys_probe helper removed with the sys_probe tool (0 calls in 30 days). Do not recreate.
- `lib/utility-mcp/local-reference.mjs` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). reference evidence helper for web_asset_check removed with it. Do not recreate.
- `lib/utility-mcp/net.mjs` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). net_probe and ssh_plan helpers removed: tools had no real use in 30 days (636 session logs). Do not recreate.
- `lib/utility-mcp/package.mjs` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). package_probe helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/utility-mcp/system-probe.mjs` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). local system diagnosis helper removed with sys_probe (0 calls in 30 days). Do not recreate.
- `lib/utility-mcp/web-assets.mjs` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). web_asset_check helper removed: tool had no real use in 30 days (636 session logs). Do not recreate.
- `lib/video-assets.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/video-compose.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/video-derive.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/video-looks.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/video-production-flow.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/video-publish.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lib/video-shot.ts` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `lichtfeld-studio.ts` — retired 2026-10-02: LichtFeld Studio needs an NVIDIA GPU (CUDA 12.8+, compute 7.5+) and could not run on the AMD-only development machine; replaced by lib/splat-studio.ts driving Brush (Apache-2.0, wgpu/Vulkan, works on integrated AMD/Intel GPUs) with splat_setup/splat_train/splat_preview. Do not recreate
- `local-lm-assets.mjs` — retired 2026-10-14: user direction 2026-10-14: no automatic local language model. Removed the Qwen3.5-0.8B llama.cpp service and every caller (Smol line selection, skill-relevance gate, mutation pre-screen step, discovery chooser); Kompress, Needle and Jev remain. scripts/install.mjs stops the unit and deletes local-models/qwen3.5-0.8b. Do not recreate
- `local-lm.ts` — retired 2026-10-14: user direction 2026-10-14: no automatic local language model. Removed the Qwen3.5-0.8B llama.cpp service and every caller (Smol line selection, skill-relevance gate, mutation pre-screen step, discovery chooser); Kompress, Needle and Jev remain. scripts/install.mjs stops the unit and deletes local-models/qwen3.5-0.8b. Do not recreate
- `long-prompt-offload.ts` — retired 2026-08-31: long-prompt offload system removed per user direction — long prompts now pass through the normal input path verbatim (no file offload, ORIENTATION map, or discovery pre-pass); ~/.pi/prompt-offload/ deleted
- `loop.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `media-pipeline.ts` — retired 2026-10-10: media_pipeline tool removed; lib/media-pipeline.ts batch orchestrator had no production caller left (audio_mix and music_compose remain standalone). Do not recreate
- `micro-agents.ts` — retired 2026-09-02: user direction: single-model read-only micro-agent swarm (micro_agent/micro_status/micro_wait/micro_kill tools, /micro-agent command, micro-agents.json config, agent/micro-runs/ state) removed permanently (no backup) — pi-subagents + pi-background-tasks cover the capability. Do not recreate
- `micro-intelligence/coordinator.ts` — retired 2026-09-19: Removed unused duplicate caches and write-only evidence ledger; helper owners retain their production caches and metrics.
- `minify-system-prompt.mjs` — retired 2026-09-02: user direction: system-prompt minification (intro + tool-catalog snippet dedupe) removed permanently (no backup) — saving prompt bytes no longer worth patching pi core and altering tool-catalog presentation. Do not recreate
- `ml-lab.ts` — retired 2026-10-10: 0 uses; ML training is plain bash/python guidance in the ml skill. Do not recreate
- `openrouter-provider.ts` — retired 2026-08-31: provider routing redundant with native catalogs + suffix selectors; backups/provider-cleanup-20260831/. SUPERSEDED AGAIN 2026-08-31 by extensions/provider-cmd.ts (/provider + /or-provider slash command: interactive pick, order/only/sort/list/status/clear/json, persists providers.openrouter.modelOverrides[].compat.openRouterRouting)
- `pi-agent-extensions.ts` — retired 2026-08-12: todo duty moved to the rpiv-todo fork
- `pi-cache-optimizer.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `pi-capabilities.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `pi-context-router.ts` — retired 2026-08-12: task classifier (doctrine/memory/goal/todo/gov injection, context budgets); 2026-08-12 refactor — do not recreate
- `pi-evaluator.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `pi-fff` — retired 2026-09-01: user direction: fffind/ffgrep (fuzzy find/grep via @ff-labs/fff-node, native libfff_c.so through ffi-rs) removed ENTIRELY — fork source DELETED with NO backup retained (user: no rollback ability wanted), FFF_DEFER session_start-defer folded marker removed, vendored node_modules (@ff-labs/fff-node + ffi-rs + @yuuang/ffi-rs-linux-x64-gnu native platform binding) deleted with it, ~/.pi/agent/fff/ runtime state (frecency/history index) deleted, harness-backup vendored-deps machinery removed. Do not recreate
- `pi-goal` — retired 2026-08-31: goal-tracker extension removed; todo duty is the rpiv-todo fork. Not to be confused with pi-goals.ts (older, also deleted 2026-08-12)
- `pi-goals.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate (distinct from pi-goal)
- `pi-hermes-memory.ts` — retired 2026-08-12: superseded by the pi-memory fork
- `pi-local-lm.service` — retired 2026-10-14: user direction 2026-10-14: no automatic local language model. Removed the Qwen3.5-0.8B llama.cpp service and every caller (Smol line selection, skill-relevance gate, mutation pre-screen step, discovery chooser); Kompress, Needle and Jev remain. scripts/install.mjs stops the unit and deletes local-models/qwen3.5-0.8b. Do not recreate
- `pi-mcp-adapter.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `pi-orchestrator.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `pi-smol-preprocessor.service` — retired 2026-09-25: SmolLM2-135M-Instruct (Q2_K) chose lines at chance level on harness data (skill-relevance AUC 0.53) and almost never ran (eligibility gates rejected nearly every offer; its 250ms take-wait missed ~1s inference). Replaced by the shared local language model Qwen3.5-0.8B (pi-local-lm.service, lib/local-lm.ts, lib/local-lm-assets.mjs): AUC 0.88. local-lm-assets.mjs install retires the old unit and weights. Do not recreate
- `pi-subagents.ts` — retired 2026-08-12: extension file superseded by npm:pi-subagents (the package name stays live)
- `pi-subagents/src/runs/shared/child-route-requirements.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/free-route-evidence.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/llm-preferences.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/model-economy.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/model-exclusions.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/model-quality.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/model-research.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/model-selection.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-subagents/src/runs/shared/route-decision-record.ts` — retired 2026-10-19: Autonomous model selection, model ranking and research, price-capped economy selection and the llm_preferences override removed 2026-10-19: the session model runs everything and subagents always inherit it. Do not recreate.
- `pi-tinyfish.ts` — retired 2026-08-31: web_search/web_fetch overlap with npm:pi-web-access; moved to backups/retired-extensions/
- `pi-ux.ts` — retired 2026-09-01: user direction: UX-discipline extension removed — ux_audit tool, UX banner injection, nearestPassingFg folded marker, ux group in tool-loader all deleted; shared detectUiIntent heuristic removed from tool-loader.ts; moved to backups/retired-extensions/pi-ux.ts. Do not recreate
- `ponytail` — retired 2026-08-31: pilot/ponytail governor-predecessor experiment; scrubbed. (Sibling codename "pilot" deliberately NOT tombstoned — too generic a token for word-boundary matching.)
- `pressure-journal.mjs` — retired 2026-09-01: patch module folded into retry-429-policy.mjs (single owner per file: both edited pi-ai retry.js/retryAssistantCall and that pairing broke once); moved to backups/retired-patches/
- `project-memory-consolidate.ts` — retired 2026-10-10: project_memory consolidate action removed; lib/project-memory-consolidate.ts had no production caller left. Do not recreate
- `reasoning-aids.ts` — retired 2026-10-10: coverage_select/decision_frontier/dependency_plan had 0 uses; reasoning is the model's job. Do not recreate
- `repo-recon.json` — retired 2026-08-31: orphan of deleted pi-context-router; backup backups/repo-recon.json.20260831.bak
- `research-toolkit.ts` — retired 2026-10-10: 0 uses; web_research/fetch_content/web_search cover it. Do not recreate
- `retry-policy.ts` — retired 2026-12-08: Nothing imported it: pi-subagents keeps its own inlined cooldown constants and rate-limit pattern in runs/shared/provider-health.ts.
- `scene-model.mjs` — retired 2026-10-10: scene studio runtime had no tool after scene_create/scene_render were removed. Do not recreate
- `scene-runtime.mjs` — retired 2026-10-10: scene studio runtime had no tool after scene_create/scene_render were removed. Do not recreate
- `scene-studio.ts` — retired 2026-10-10: scene_create and scene_render tools removed; lib/scene-studio.ts had no production caller left. Do not recreate
- `scoped-snapshots.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). workdir_snapshot tool removed: 0 calls in 30 days; edit with explicit paths and Git instead. Do not recreate.
- `scripts/colab-auth-browser.mjs` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). colab browser-auth script removed with the colab tool (0 calls in 30 days). Do not recreate.
- `scripts/compatibility/atomic-edit-preflight-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/automatic-compaction-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/autonomous-recovery-test.mjs` — retired 2026-10-19: Automatic helper and per-role model routing removed 2026-10-19: subagents, reviewers, the observer and prompt analysis run on the session model, and subagents start only when the main model calls the tool. Measured: automatic assist fanout launched 2-3 child sessions on other providers for a five-call task, all of which failed after 40-110 s.
- `scripts/compatibility/harness-load-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/live-models-refresh-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/provider-cache-wire-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/retry-lifecycle-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/session-recovery-guidance-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/skill-pack-routing-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/summary-recovery-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/tool-integrity-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/compatibility/utility-mcp-loader-test.mjs` — retired 2026-10-19: Offline compatibility scripts that no runner executed after the core updater became a stub; three had failed unnoticed since the skill consolidation. The one a unit test runs (hook-lifecycle-integrity-test.mjs) stays.
- `scripts/run-model-qual-lab.mjs` — retired 2026-10-19: Model qualification for helper roles (micro-worker, skill router, coding child, observer, reviewer, fallback) removed with role routing: every role runs on the session model.
- `session-bridge.ts` — retired 2026-08-31: cross-session awareness + bridge tool removed at user direction; backups/retired-extensions/session-bridge.ts; data dir ~/.pi/session-bridge deleted (residual files from still-running sessions queued for cleanup). SUPERSEDED 2026-08-31 by extensions/siblings.ts — user-directed reinstatement, leaner: one-shot join notice + voluntary md board; no bridge tool, no tool-result annotations
- `session-reviewer.ts` — retired 2026-08-31: review channel superseded by checkpoints; references scrubbed
- `session-watchmaker.ts` — retired 2026-10-10: merged into session-observer.ts: one background reviewer now judges quality, intent and time (time-ledger row); the watchmaker role, scratchpad memos, /watchmaker command and its model role were removed. Do not recreate
- `skills/code-first-video` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `skills/motion-approaches` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `skills/remotion-video` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `skills/video-editing` — retired 2026-10-19: The two video pipelines were merged: cinetic's Remotion starter is the one film engine behind video_project and video_render; the video.json compositor, its looks, Blender shot plates, stock asset search, sync audit, scene synthesis and motion example library went with it.
- `smol-extraction.ts` — retired 2026-10-14: user direction 2026-10-14: no automatic local language model. Removed the Qwen3.5-0.8B llama.cpp service and every caller (Smol line selection, skill-relevance gate, mutation pre-screen step, discovery chooser); Kompress, Needle and Jev remain. scripts/install.mjs stops the unit and deletes local-models/qwen3.5-0.8b. Do not recreate
- `smol-preprocessor.ts` — retired 2026-10-14: user direction 2026-10-14: no automatic local language model. Removed the Qwen3.5-0.8B llama.cpp service and every caller (Smol line selection, skill-relevance gate, mutation pre-screen step, discovery chooser); Kompress, Needle and Jev remain. scripts/install.mjs stops the unit and deletes local-models/qwen3.5-0.8b. Do not recreate
- `subagent-tool-description.md` — retired 2026-09-02: runtime-orphaned custom tool-description file (its toolDescriptionMode: 'custom' loader retired with the tool-desc-overrides seam 2026-09-02). Delegation posture folded into the pi-subagents fork's DEFAULT_SUBAGENT_TOOL_DESCRIPTION + SUBAGENT_TOOL_PROMPT_GUIDELINES (src/extension/tool-description.ts), which now own the subagent tool prompt; file moved to backups/retired-extensions/. Do not recreate
- `sys-probe.ts` — retired 2026-10-19: user-directed removal of zero or near-zero use tools (2026-10-19 sweep of 636 session logs, last 30 days). sys_probe tool removed: 0 calls in 30 days; bash ps/ss/systemctl remain available. Do not recreate.
- `telemetry.json` — retired 2026-08-31: orphan of deleted pi-context-router; nothing wrote or read it since 2026-08-12
- `thinking-control.ts` — retired 2026-08-31: full /effort alias + dynamic thinking control superseded by minimal extensions/thinking.ts (2026-08-31, same session); pi-native /thinking stays authoritative for native level-setting
- `timeout-guard.ts` — retired 2026-10-10: merged into managed-bash.ts: the bash tool owner now injects the default timeout. Do not recreate
- `tool-desc-overrides.mjs` — retired 2026-09-02: user direction: tool-description override seam (SDK agent-session.js + bundle chunk __piOverrideTools builder) removed permanently (no backup) — patch module, tool-description-overrides.json config, and bench/tool-overrides-test.mjs all deleted. Do not recreate
- `tool-loader.ts` — retired 2026-09-01: user direction: default pi tool exposure restored. Its reason to exist was the oversized tool/skill surface of context-mode + greybeard + pi-ux, all retired 2026-09-01; gating 6 groups (files/intel/web/memory/delegate/bg) behind `load_tools` no longer pays for itself. Removed: load_tools + skills catalogue tools, session_start group deactivation, turn_end settle re-apply, drift warning, JIT skills/pi-docs prompt strips, deferred-skill path tracking. Consequence (accepted): every registered tool schema ships every turn (~86KB at 15 extensions) and the skills/pi-docs prompt blocks are no longer stripped. File moved to backups/retired-extensions/tool-loader.ts. Do not recreate
- `ultimate-pi.ts` — retired 2026-08-12: 2026-08-12 refactor — do not recreate
- `video-ambient.mjs` — retired 2026-10-10: worker script of lib/video-ambient.ts, retired with it. Do not recreate
- `video-ambient.ts` — retired 2026-10-10: video_ambient tool removed; lib/video-ambient.ts native ambient renderer had no production caller left. Do not recreate
- `video-generate.ts` — retired 2026-10-10: hosted video generation had no tool after video_generate was removed. Do not recreate
