# Session cost accounting

The footer's `total` covers recorded main responses, delegated runs and auxiliary usage across the session, including model switches and retries. Desktop shows the saved total when you open history, and refreshes it when a child or helper records usage after a turn. Run `/cost` for a breakdown by provider/model and main, child or auxiliary work.

Open the desktop context panel for route subtotals and named tool counts. Decision attempts include failed provider calls. Decision responses can include cache hits, which require no new request. A missing price leaves the amount incomplete. Counts reflect the receipts available to the session.

- `$…`: provider-reported charges, or an attested zero-activity run.
- `$~…`: includes estimates derived from response usage and model rates.
- `+?`: the total is partial because a child is pending, usage is missing or a price is unknown.
- `$?`: no usable metered cost is available.
- `sub` / `(sub)`: recorded subscription usage, excluded from marginal API charges.

Amounts use USD. Sub-dollar and sub-microdollar amounts retain enough precision to avoid displaying nonzero usage as zero. Selecting a subscription model does not relabel earlier API work. New session responses retain the native provider/auth subscription classification; historical OpenAI Codex responses remain recognized.

## Pricing and provider evidence

Each priced response stores its provider, model, selected token rates, applicable context threshold and estimate coverage. Session history is summed from those response records, so switching models or refreshing a catalog does not reprice earlier work.

The shared calculator selects the highest applicable context tier using input plus cache reads and writes. Token buckets are disjoint; reasoning already included in output is not billed again. One-hour cache writes retain the native separate rate. Missing or malformed rates yield partial estimates; all-zero placeholder metadata is not proof that a route is free.

OpenAI service-tier pricing uses the effective returned tier. Both `fast` and `priority` are recognized. Model-specific factors replace the old blanket multiplier; applicable regional processing adds its documented uplift. Unsupported tier/model combinations remain partial. These rules apply only to official OpenAI endpoints, across both Chat Completions and Responses. The schedule was checked against [OpenAI pricing](https://developers.openai.com/api/docs/pricing) on September 12, 2026; token base rates continue to come from the model catalog/configuration.

For official OpenRouter routes, the returned account charge takes precedence over catalog multiplication, including zero charges. A confirmed BYOK request adds its separately billed upstream cost when the response supplies it. If the upstream cost is missing, the gateway charge is shown with `+?`. DeepInfra's returned estimate is marked as a provider estimate. Other providers retain their configured rate schedules, including the existing direct DeepSeek time-based pricing. [OpenRouter usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting) · [OpenRouter BYOK billing](https://openrouter.ai/docs/guides/overview/auth/byok)

Official DeepSeek Chat Completions, Responses, and Messages use the same direct API rate schedule and billed search, fetch, and image search counters. Time-based estimates use provider creation time when present, with dispatch time as the fallback. Weekday rate windows use UTC, and published 2026–2027 holiday dates use China Standard Time. A missing holiday calendar leaves the possible peak-rate difference partial. The adapters retain usage from terminal streaming errors when DeepSeek supplies it. [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/) · [DeepSeek web tool billing](https://api-docs.deepseek.com/guides/web_tools/#usage-and-billing)

Hosted Web Access records each submission separately so a failed first route and its fallback can both contribute charges. Perplexity Sonar supplies a total in USD and Datalab's final conversion charge is reported in cents. OpenAI web search records the published search-call fee as a partial estimate when it has evidence of completed search calls. Gemini token usage and Voyage reranking token usage are retained when available, with the USD amount marked unknown when the request does not report it. [Perplexity cost metadata](https://community.perplexity.ai/t/cost-information-now-included-in-api-response-json/833) · [Datalab conversion SDK](https://documentation.datalab.to/docs/welcome/sdk/conversion.md) · [OpenAI pricing](https://developers.openai.com/api/docs/pricing) · [Gemini usage metadata](https://ai.google.dev/api/generate-content) · [Voyage reranker usage](https://docs.voyageai.com/docs/reranker)

## Delegated work

Child runners include billed failed attempts, compactions and usage-bearing tool responses. A child on a role model is billed at that model's rates and appears under its own provider/model in `/cost`; the advisor's answers and the observer's notes are recorded as auxiliary usage under the model that ran them. Compact reported/estimated/unknown/subscription facts and per-model subtotals survive attempt aggregation, detached completion and replay. Fan-out does not receive invented flat surcharges: their actual model calls contribute usage.

Nested run identities are retained in accounting receipts. Repeated status, workflow, step and completion snapshots count a physical child once. Inclusive parent totals do not add descendants twice. Later provider billing can correct an estimate for the same recorded turn, including a correction to zero; stale estimates cannot replace that billing evidence.

Managed `bg_run` agent commands contribute their captured YunusPi usage when they finish, including hosted and nested work. Their durable task receipt is attached to the owning session and can be recovered on reopen. Status and wait results never add another charge. Shell work outside the managed process and runs with incomplete captures remain partial.

Native compaction and branch summaries persist a pending receipt for each attempt and settle it when the response arrives. A committed summary preserves its usage for consumers and links it to those receipts so retries and split summaries count once. A request stopped at the local payload gate contributes a confirmed zero if the runtime can prove no dispatch was possible. Once dispatch is possible, missing provider usage keeps the total partial.

Supported transports with session admission submit one inference attempt at a time. Main turns and native summaries retry through the session policy, which honors the provider's minimum wait within `retry.provider.maxRetryDelayMs` when the transport exposes it. Scoped extension calls retain their own fallback policy. Standalone SDK calls keep their transport retry configuration.

## Limits and activation

Restart Pi and resume the session to load updated core adapters/footer code. Existing history benefits from improved aggregation, but missing historical rates, lost child evidence and unrecorded charges cannot be reconstructed. This change does not rewrite old session files or make paid inference probes.

Reconciling the total against an invoice requires billing records for external tools without usage receipts, hosted storage or containers, discounts, credits, taxes and subscription fees. ElevenLabs receipts retain its request ID and billed units when present. Set `ELEVENLABS_USD_PER_1000_BILLING_UNITS` to the applicable account rate in the private environment to include a USD estimate from those units. Requests with positive units and no rate remain partial. Configured or cached catalogs can be stale. New pricing schedules require refreshed metadata or a matching adapter update. [ElevenLabs billing](https://elevenlabs.io/docs/overview/administration/billing) · [ElevenLabs API usage headers](https://elevenlabs.io/docs/api-reference/introduction)

Offline regression coverage includes model switches, long-context thresholds, hourly cache writes, malformed/missing rates, effective service tiers, nested/deduplicated children, retries, compactions, subscriptions, replay and billing corrections. Synthetic provider streams exercise installed API adapters without contacting model providers.

## Budgets and checkpoints

Economy mode is off unless a budget is set (`/budget <usd>` or `PI_COST_BUDGET_USD`); past it, tool output and routine thinking shrink and work carries on. Context folding and tool-output caps are cache hygiene and do not depend on it.

Time and money never ask the model to wrap up. Each run, and each goal, has course checkpoints (`run.softMinutes`, `run.softUsd`; spend checkpoints double). A checkpoint asks the decision model whether the run is on track, off track or looping; its own cost counts as session spend. On track shows one line in the interface; off track steers the model back to the request; looping pauses a goal. A goal also has a hard spend ceiling (`run.hardUsd`, default $25) measured from when the goal was set.

A cold resume folds the history only when reading it once at the route's uncached input price (`model.cost.input` per 1M tokens) would cost more than $0.05, or when it exceeds the window fraction. Cheaper histories stay whole.

## Context and traffic controls

Unchanged project and skill guidance keeps its original position during tool continuations, preserving the reusable request prefix. Utility tools share one guidance entry while retaining their individual schemas. Structured tool JSON loses only insignificant whitespace; numeric spellings and string contents remain intact. HTTP responses default to a 16 KiB body limit, report truncation, and accept an explicit larger `maxBytes` when needed.

Measured per-turn schema tax (0.9.1): lazy discovery narrows 122 registered extension tools to 23 always-on core tools plus host built-ins, about 43,000 description and schema characters (~11k tokens) with another ~3,700 in prompt guidelines. The weight is delegation, background-task and todo contract text; trimming it would trade behavior for tokens, so it stays. Tool-result `details` never reach providers — only `content` text and images are serialized. `video_frames` with `contactSheet:true` collapses up to 12 vision attachments into one tiled image.

Offline sessions and subagents do not automatically refresh the model catalog. Regression tests intercept provider requests to check request counts and payload preservation without paid inference. Character and byte reductions in fixtures are not measurements of billed token savings.
