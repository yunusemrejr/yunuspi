/**
 * Cost governor — keep long sessions affordable without changing the work.
 *
 * Three measured costs dominate a long DeepSeek session:
 *   1. a growing request prefix that is re-read on every step;
 *   2. full-prefix cache misses after a resume, model switch or a changing
 *      request head (each one re-bills the whole transcript);
 *   3. unbounded tool output that is paid once as input and then again as
 *      cache-read context on every later step.
 *
 * This extension owns one policy for all three:
 *   * fold old history at a stable turn boundary into a deterministic digest
 *     when the request view grows past a budget, and re-fold only when the
 *     tail has grown materially — so the provider prefix stays cacheable;
 *   * cap a single bash/search result while keeping both ends and a spill of
 *     the full output for exact follow-up;
 *   * an optional soft USD budget (off unless the user sets one) that switches to
 *     economy mode (smaller context budget, smaller tool cap, one concise
 *     instruction) instead of stopping work. How much a run may spend is not
 *     decided here: course checks and the goal ceiling own that (lib/course-check.ts);
 *   * recovery from a reply that spent its whole output limit on reasoning.
 *
 * No inference, no extra model call, no background task. Folding is lossless
 * for the durable session and the file system; only the request projection is
 * smaller. `/budget` reports the current policy and spend.
 *
 * Cache-first: a mid-session rewrite invalidates the provider's prefix cache,
 * so a DeepSeek route (any provider serving a DeepSeek model) folds only near
 * the model window, never at a flat 100k. A cold resume trims the first call;
 * a very recent measured same-route hit keeps its prefix intact. Other routes
 * keep the original budget.
 *
 * Kill switches:
 *   PI_CONTEXT_GOVERNOR=off          disable folding, caps and budget
 *   PI_CONTEXT_BUDGET=<tokens>       explicit fold threshold (overrides cache-first)
 *   PI_CONTEXT_KEEP=<tokens>         recent tail kept verbatim (default 20000)
 *   PI_TOOL_RESULT_MAX=<chars>       per-result cap (default 24000)
 *   PI_TURN_TOOL_RESULT_MAX=<chars>  aggregate turn target (default 48000)
 *   PI_COST_BUDGET_USD=<amount|off>  soft budget for economy mode (default: off)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { createReadToolDefinition } from "@yunuspi/coding-agent";
import { clampThinkingLevel, isFlatPlanProvider } from "@yunuspi/ai";
import { Type } from "typebox";
import {
	assignmentExcerpt,
	classifyEffortRequest,
	createEffortController,
	effortLevelForTier,
	effortMissTokens,
	gateEffortSwitch,
	levelRank,
} from "./lib/effort-policy.mjs";
import { isProviderPolicyRefusal, formatProviderRefusalGuidance } from "./lib/provider-refusal.ts";
import { classifyExecution, thinkingChangeBreaksPromptCache } from "./lib/adaptive-execution.ts";
import { sessionObservability } from "./lib/session-observability.ts";
import { createCacheSentinel, describeCacheMisses } from "./lib/cache-sentinel.ts";
import { cacheProfileFor } from "./lib/lean-policy.ts";
import { loadHarnessConfig } from "./lib/harness-config.ts";
import { jevEnabled } from "./lib/jev-client.ts";
import { askEffortJudge } from "./lib/effort-judge.ts";
import type { DecisionTier } from "./lib/team.ts";
import { askTypedDecision } from "./lib/micro-intelligence/jev-decisions.ts";
import { warmPrefix, warmHistoryLimit, type WarmPrefix } from "./lib/prefix-reuse.ts";
import { foldOnColdResume } from "./lib/cold-resume.ts";
import { isReasoningOverrun, lowerThinking, MAX_OVERRUN_RECOVERIES, OVERRUN_FOLLOW_UP, overrunNotice } from "./lib/output-overrun.ts";
import { ownBrief } from "./pi-subagents/src/runs/shared/session-siblings.ts";
import {
	applyFold,
	capReadText,
	capText,
	createFold,
	estimateMessagesTokens,
	type FoldState,
	type GovernedMessage,
} from "./lib/context-governor.ts";

const FOLD_ENTRY = "context-fold-v1";
const NOTICE_TYPE = "cost-governor-notice";
/** Whole-state snapshot of the Jev effort router (ceiling/manual/auto), so a
 * reopened session can restore the user's ceiling instead of inheriting an
 * automatic step-down as if it were a manual choice. */
const EFFORT_ENTRY = "jev-effort-v1";
/** One typed judgment per human turn may take at most this long; a slow judge
 * fails open to the configured ceiling rather than delaying the request. */
const EFFORT_JUDGE_TIMEOUT_MS = 2000;
/** Below a low ceiling there is no eligible graded step down. */
const EFFORT_MIN_CEILING_RANK = levelRank("low");

const DEFAULT_CONTEXT_BUDGET = 100_000;
const DEEPSEEK_WINDOW_FRACTION = 0.8;
const OTHER_WINDOW_FRACTION = 0.5;
const DEFAULT_KEEP_RECENT = 20_000;
const DEFAULT_DIGEST_TOKENS = 900;
const DEFAULT_TOOL_MAX = 24_000;
const MIN_FOLD_GROWTH = 12_000;
const HYSTERESIS = 8_000;
/** Economy mode is opt-in: /budget <usd> or PI_COST_BUDGET_USD turns it on. */
const DEFAULT_BUDGET_USD = 0;
const ECONOMY_CONTEXT_BUDGET = 60_000;
/** Fold target of a cold resume whose history costs real money to re-read (lib/cold-resume.ts). */
const RESUME_CONTEXT_BUDGET = 60_000;
const WARM_RESUME_LIMIT_MS = 10 * 60_000;
const READ_MANY_MAX_FILES = 6;
const READ_MANY_TOTAL_CHARS = 64_000;
const READ_MANY_FILE_CHARS = 24_000;
const ECONOMY_TOOL_MAX = 10_000;
const TEXT_HEAVY_TOOLS = new Set(["git_info", "fetch_content", "ui_explore", "browser_session"]);
const TEXT_HEAVY_TOOL_MAX = 16_000;

const enabled = () => String(process.env.PI_CONTEXT_GOVERNOR ?? "").toLowerCase() !== "off";

/** Jev effort routing: on by default, and off whenever the judge itself is
 * disabled. `PIJEV_EFFORT=off` keeps the deterministic economy policy only. */
const jevEffortEnabled = (): boolean => {
	const own = String(process.env.PIJEV_EFFORT ?? "").toLowerCase();
	if (own === "off" || own === "0" || own === "false" || own === "no") return false;
	return jevEnabled();
};

const positiveInt = (value: string | undefined, fallback: number, min: number, max: number): number => {
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
};

const positiveUsd = (value: string | undefined, fallback: number): number => {
	if (value === undefined || value === "") return fallback;
	if (/^(?:off|none|disabled)$/i.test(value)) return 0;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const harnessFileEntry = (key: string): unknown => {
	try {
		const loaded = loadHarnessConfig();
		const entry = loaded.entries[key];
		return entry && entry.source === "file" ? entry.value : undefined;
	} catch { return undefined; }
};

const configuredContextBudget = (): number | undefined => {
	const raw = process.env.PI_CONTEXT_BUDGET;
	if (raw !== undefined && raw !== "") return positiveInt(raw, DEFAULT_CONTEXT_BUDGET, 8_000, 900_000);
	const fromFile = harnessFileEntry("context.budget_tokens");
	return typeof fromFile === "number" ? positiveInt(String(fromFile), DEFAULT_CONTEXT_BUDGET, 8_000, 900_000) : undefined;
};
const keepRecent = () => {
	const raw = process.env.PI_CONTEXT_KEEP;
	if (raw !== undefined && raw !== "") return positiveInt(raw, DEFAULT_KEEP_RECENT, 2_000, 200_000);
	const fromFile = harnessFileEntry("context.keep_recent_tokens");
	return typeof fromFile === "number" ? positiveInt(String(fromFile), DEFAULT_KEEP_RECENT, 2_000, 200_000) : DEFAULT_KEEP_RECENT;
};
const toolResultMax = () => {
	const raw = process.env.PI_TOOL_RESULT_MAX;
	if (raw !== undefined && raw !== "") return positiveInt(raw, DEFAULT_TOOL_MAX, 1_000, 400_000);
	const fromFile = harnessFileEntry("context.tool_result_max_chars");
	return typeof fromFile === "number" ? positiveInt(String(fromFile), DEFAULT_TOOL_MAX, 1_000, 400_000) : DEFAULT_TOOL_MAX;
};
const defaultBudgetUsd = () => {
	const raw = process.env.PI_COST_BUDGET_USD;
	if (raw !== undefined && raw !== "") return positiveUsd(raw, DEFAULT_BUDGET_USD);
	const fromFile = harnessFileEntry("cost.soft_budget_usd");
	return typeof fromFile === "number" && Number.isFinite(fromFile) && fromFile >= 0 ? fromFile : DEFAULT_BUDGET_USD;
};

/** Automatic prefix-cache routes: the model id catches DeepSeek served by
 *  DeepInfra, Alibaba, OpenRouter and other provider aliases. */
const cacheFirstRoute = (model: any): boolean => {
	const provider = String(model?.provider ?? "").toLowerCase();
	const id = String(model?.id ?? "").toLowerCase();
	return provider.includes("deepseek") || id.includes("deepseek");
};

interface Totals {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	cost: number;
	inputCost: number;
	outputCost: number;
	cacheCost: number;
	lastPromptTokens: number;
}

const emptyTotals = (): Totals => ({
	turns: 0,
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	reasoning: 0,
	cost: 0,
	inputCost: 0,
	outputCost: 0,
	cacheCost: 0,
	lastPromptTokens: 0,
});

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

const fmtTokens = (value: number): string => {
	if (!Number.isFinite(value) || value <= 0) return "0";
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
	return String(Math.round(value));
};

const fmtUsd = (value: number): string => {
	if (!Number.isFinite(value) || value <= 0) return "$0";
	if (value < 0.0001) return `$${value.toExponential(2)}`;
	return `$${value.toFixed(4)}`;
};

const flat = (value: unknown, limit = 1_200): string =>
	String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, limit);

function usageTotals(usage: any, provider: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; cost: number; inputCost: number; outputCost: number; cacheCost: number } {
	const input = num(usage?.input);
	const output = num(usage?.output);
	const cacheRead = num(usage?.cacheRead);
	const cacheWrite = num(usage?.cacheWrite);
	const reasoning = num(usage?.reasoning);
	const billed = usage?.cost;
	const cost = billed && typeof billed === "object" && billed.billing !== "subscription" && !isFlatPlanProvider(provider) ? billed : {};
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		reasoning,
		cost: num(cost.total),
		inputCost: num(cost.input),
		outputCost: num(cost.output),
		cacheCost: num(cost.cacheRead) + num(cost.cacheWrite),
	};
}

function addUsage(totals: Totals, usage: any, provider: unknown): void {
	const row = usageTotals(usage, provider);
	totals.turns += 1;
	totals.input += row.input;
	totals.output += row.output;
	totals.cacheRead += row.cacheRead;
	totals.cacheWrite += row.cacheWrite;
	totals.reasoning += row.reasoning;
	totals.cost += row.cost;
	totals.inputCost += row.inputCost;
	totals.outputCost += row.outputCost;
	totals.cacheCost += row.cacheCost;
	totals.lastPromptTokens = row.input + row.cacheRead + row.cacheWrite;
}

function isFoldState(value: unknown): value is FoldState {
	if (!value || typeof value !== "object") return false;
	const row = value as Record<string, unknown>;
	return row.version === 1 && typeof row.digest === "string" && typeof row.cutoffKey === "string" && typeof row.foldedTokens === "number";
}

function spillDir(ctx: any): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
	let id = "session";
	try {
		id = String(ctx?.sessionManager?.getSessionId?.() ?? "session").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80) || "session";
	} catch {
		/* a private spill directory does not depend on a session id */
	}
	return path.join(agentDir, "context-spill", id);
}

/** Exact line delta for repeated complete command output. */
export function repeatedOutputDelta(previous: string, current: string): string | undefined {
 if (previous.length < 1800 || current.length < 1800) return;
 const old = previous.split("\n"), next = current.split("\n");
 let start = 0, end = 0;
 while (start < Math.min(old.length, next.length) && old[start] === next[start]) start++;
 while (end < Math.min(old.length, next.length) - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
 const body = next.slice(Math.max(0, start - 2), Math.min(next.length, next.length - end + 2)).join("\n");
 const summary = previous === current ? "Identical output." : `After ${start} unchanged lines, replaced ${old.length - start - end} lines with ${next.length - start - end}. ${end} trailing lines unchanged.`;
 const result = `[Context governor] Same command. ${summary}\n${body}`;
 return result.length + 800 < current.length ? result : undefined;
}

function writeSpill(text: string, ctx: any): string | undefined {
	try {
		const dir = spillDir(ctx);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const hash = createHash("sha256").update(text).digest("hex").slice(0, 20);
		const file = path.join(dir, `${hash}.txt`);
		if (!fs.existsSync(file)) fs.writeFileSync(file, text, { mode: 0o600 });
		return file;
	} catch {
		return undefined;
	}
}

/**
 * Deterministic Tier-0/1 fast-path for effort routing.
 * Returns `"easy"` only for short, single-shot, bounded mechanical requests
 * with zero failures and no code blocks or multi-item lists, allowing
 * `judgeEffort()` to step down without an auxiliary model round-trip.
 */
export function deterministicFastEffortTier(
	prompt: string,
	options?: { failures?: number; fastPathEnabled?: boolean },
): "easy" | undefined {
	if (options?.fastPathEnabled === false) return undefined;
	if (options?.fastPathEnabled === undefined) {
		const flag = String(process.env.PI_EFFORT_FAST_PATH ?? "").trim().toLowerCase();
		if (flag === "0" || flag === "off" || flag === "false" || flag === "no") return undefined;
	}
	if (typeof prompt !== "string") return undefined;
	if (/^(?: {4}|\t)/m.test(prompt)) return undefined;
	const trimmed = prompt.trim();
	if (!trimmed || trimmed.length > 420) return undefined;
	if ((options?.failures ?? 0) !== 0) return undefined;
	if (trimmed.includes("```") || trimmed.includes("~~~")) return undefined;
	if (/\n\s*(?:[-*+]|\d+[.)])\s+/.test(trimmed)) return undefined;
	const profile = classifyExecution({ task: trimmed, scope: "task" });
	if (profile.tier === "direct" && profile.reasons.includes("bounded mechanical work")) return "easy";
	return undefined;
}

export default function costGovernorExtension(pi: ExtensionAPI): void {
	if (!enabled()) return;

	// Batched independent inspection: one model request instead of one per file.
	// The individual read tool remains the owner of path safety, image handling
	// and its own truncation; this tool only batches calls and bounds the sum.
	pi.registerTool({
		name: "read_many",
		label: "Read several files",
		description: "Read two to six independent files in one call instead of one read per turn. A capped file says where to continue with read offset/limit.",
		promptSnippet: "Read several independent files in one turn",
		promptGuidelines: [
			"Use read_many for two to six independent file inspections; use read for one file or a long specific range.",
		],
		parameters: Type.Object({
			files: Type.Array(Type.Object({
				path: Type.String({ minLength: 1, maxLength: 4096 }),
				offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based first line." })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Maximum lines." })),
			}), { minItems: 2, maxItems: READ_MANY_MAX_FILES }),
		}),
		async execute(toolCallId: string, input: any, signal: any, _onUpdate: any, ctx: any) {
			const files = Array.isArray(input?.files) ? input.files.slice(0, READ_MANY_MAX_FILES) : [];
			if (files.length < 2) return { content: [{ type: "text", text: "read_many requires two to six files; use read for one file." }], isError: true };
			const readTool = createReadToolDefinition(ctx?.cwd || process.cwd());
			const sections: string[] = [];
			const images: any[] = [];
			const details: any[] = [];
			let total = 0;
			let failed = 0;
			for (let index = 0; index < files.length; index++) {
				if (signal?.aborted) throw new Error("Operation aborted");
				const spec = files[index] || {};
				const requested = typeof spec.path === "string" ? spec.path.slice(0, 4096) : "";
				if (!requested) {
					failed += 1;
					sections.push(`### <missing path>\nERROR: path is required`);
					details.push({ path: "", error: "path is required" });
					continue;
				}
				const budget = Math.min(READ_MANY_FILE_CHARS, READ_MANY_TOTAL_CHARS - total);
				if (budget < 1000) {
					sections.push(`### ${requested}\n[read_many aggregate budget exhausted; continue with read path="${requested}"]`);
					details.push({ path: requested, chars: 0, skipped: true });
					continue;
				}
				try {
					const result = await readTool.execute(`${toolCallId}:${index}`, {
						path: requested,
						...(Number.isSafeInteger(spec.offset) && spec.offset > 0 ? { offset: spec.offset } : {}),
						...(Number.isSafeInteger(spec.limit) && spec.limit > 0 ? { limit: Math.min(2000, spec.limit) } : {}),
					}, signal, undefined, ctx);
					if (signal?.aborted) throw new Error("Operation aborted");
					const text = (result?.content || []).filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n");
					const resultImages = (result?.content || []).filter((part: any) => part?.type === "image");
					let content = text;
					let truncated = result?.details?.truncation?.truncated === true;
					if (content.length > budget) {
						const spill = writeSpill(content, ctx);
						const marker = `\n\n[... read_many capped this file at ${budget} chars; full output: ${spill ?? "unavailable"}. Continue with read path="${requested}" offset=...]\n\n`;
						content = capText(content, budget, marker).text;
						truncated = true;
					}
					total += content.length;
					sections.push(`### ${requested}\n${content}`);
					images.push(...resultImages);
					details.push({ path: requested, chars: content.length, truncated, ...(result?.details?.fullOutputPath ? { fullOutputPath: result.details.fullOutputPath } : {}) });
				} catch (error) {
					if (signal?.aborted) throw new Error("Operation aborted");
					failed += 1;
					const message = error instanceof Error ? error.message : String(error);
					sections.push(`### ${requested}\nERROR: ${message.slice(0, 300)}`);
					details.push({ path: requested, error: message.slice(0, 300) });
				}
			}
			return {
				content: [{ type: "text", text: sections.join("\n\n") }, ...images],
				details: { files: details, totalChars: total },
				...(failed === files.length ? { isError: true } : {}),
			};
		},
	});

	let fold: FoldState | undefined;
	let totals = emptyTotals();
	const sentinel = createCacheSentinel();
	let foldCount = 0;
	let foldedTotalTokens = 0;
	let toolCaps = 0;
	let toolCharsSaved = 0;
	let turnToolResultChars = 0;
	const outputBaselines = new Map<string, string>();
	let lastModelKey = "";
	let budgetUsd = defaultBudgetUsd();
	let budgetOverride: number | undefined;
	let economy = false;
	let noticeLevel = 0;
	let resumed = false;
	let warm: WarmPrefix | undefined;
	let initialized = false;
	let effortCeiling: string | undefined;
	let effort: ReturnType<typeof createEffortController> | undefined;
	let effortManual = false;
	let effortInitialized = false;
	let assignmentJudged = false;
	let effortAuto: string | undefined;
	/** Who applied `effortAuto`: economy step-downs restore at the next human
	 * turn; a Jev decision is re-judged at the next turn instead. */
	let effortAutoSource: "economy" | "jev" | "fast-path" | "restore" | "overrun" | "routine" | undefined;
	let effortNoticeSent = false;
	let lastUserText = "";
	/** Level used for the current turn's requests, and the prompt size last seen
	 * at each level (the prefix that level's cache already carries). */
	let effortLevelUsed: string | undefined;
	const effortMarks = new Map<string, number>();
	const markExpiry = new Map<string, number>();
	const invalidatePrefix = () => {
		warm = undefined;
		effortMarks.clear();
		markExpiry.clear();
	};
	const lifetime = (model: any) => Math.min(WARM_RESUME_LIMIT_MS,
		cacheProfileFor(String(model?.provider ?? ""), String(model?.id ?? "")).ttlSeconds * 1000);
	const markLevel = (level: string, tokens: number, expires: number) => {
		effortMarks.set(level, tokens);
		markExpiry.set(level, expires);
	};
	/** No provider cache exists yet for this session/route/prefix (start, a
	 * compaction, or a route switch), so a level change re-reads nothing that was
	 * already paid for; the cache gate only applies to a warm prefix. */
	let effortCacheCold = true;
	let effortTurnErrors = 0;
	let routineSteppedDown = false;
	let refusalNoticedInRun = false;
	/** Reasoning-overrun recoveries used in this human turn. */
	let overrunRecoveries = 0;
	const effortPending: string[] = [];
	const isAdaptiveEffortEnabled = (): boolean => {
		try {
			return loadHarnessConfig().entries["cost.adaptive_effort"]?.value !== false;
		} catch {
			return String(process.env.PI_ADAPTIVE_EFFORT ?? "").toLowerCase() !== "off";
		}
	};

	const currentBudget = (): number => (budgetOverride !== undefined ? budgetOverride : budgetUsd);

	const effectiveContextBudget = (model: any, historyTokens?: () => number): number => {
		const window = num(model?.contextWindow);
		const cacheFirst = cacheFirstRoute(model);
		const explicit = configuredContextBudget();
		let warmLimit = economy || cacheFirst || explicit !== undefined ? 0 : warmHistoryLimit(model, warm, keepRecent(), Date.now());
		let configured = explicit
			?? (cacheFirst && window > 0 ? Math.floor(window * DEEPSEEK_WINDOW_FRACTION) : DEFAULT_CONTEXT_BUDGET);
		// Economy mode keeps rewriting the prefix cheap on other routes; on a
		// cache-first route a rewrite costs more than it saves, so only the
		// tool cap and effort policy change there.
		if (economy && !cacheFirst) configured = Math.min(configured, ECONOMY_CONTEXT_BUDGET);
		// Reuse a recent receipt only for the history it could cover.
		// A cheap cold resume still keeps the full context.
		if (resumed && historyTokens) {
			const history = historyTokens();
			const covered = cacheFirst && warm && warm.expires > Date.now() && warm.route === JSON.stringify([model.provider, model.id])
				? warm.tokens + 16_000 : warmLimit;
			if (history > covered && foldOnColdResume(history, model)) {
				configured = Math.min(configured, RESUME_CONTEXT_BUDGET);
				warmLimit = 0;
			}
		}
		if (window <= 0) return configured;
		// Never fold a small window down to something that cannot hold the
		// recent turn plus a digest. The measured limit can extend the
		// ordinary half-window budget while preserving generation space.
		const cap = Math.max(12_000, Math.floor(window * (cacheFirst ? DEEPSEEK_WINDOW_FRACTION : OTHER_WINDOW_FRACTION)));
		return Math.max(warmLimit, Math.min(configured, cap));
	};

	const effectiveKeep = (budget: number): number => Math.max(4_000, Math.min(keepRecent(), Math.floor(budget / 2)));

	const effectiveToolMax = (toolName: string): number => {
		const base = economy ? Math.min(toolResultMax(), ECONOMY_TOOL_MAX) : toolResultMax();
		if (toolName === "grep" || toolName === "find" || toolName === "ls") return Math.min(base, 10_000);
		// Measured uncapped text-heavy tools: ui_explore reached 60KB, git_info
		// 32KB and fetch_content 30KB in real sessions. They are capped like a
		// read; image blocks survive and oversized text spills to a file.
		if (TEXT_HEAVY_TOOLS.has(toolName)) return Math.min(base, TEXT_HEAVY_TOOL_MAX);
		return base;
	};

	const notify = (ctx: any, text: string) => {
		try {
			if (ctx?.hasUI && typeof ctx.ui?.notify === "function") ctx.ui.notify(text, "info");
			else if (typeof console !== "undefined") console.log(text);
		} catch {
			/* a cost notice must never break a turn */
		}
	};

	const reset = () => {
		fold = undefined;
		totals = emptyTotals();
		sentinel.reset();
		foldCount = 0;
		foldedTotalTokens = 0;
		toolCaps = 0;
		toolCharsSaved = 0;
		turnToolResultChars = 0;
		lastModelKey = "";
		budgetOverride = undefined;
		economy = false;
		noticeLevel = 0;
		resumed = false;
		initialized = false;
		effortCeiling = undefined;
		effort = undefined;
		effortManual = false;
		effortInitialized = false;
		effortAuto = undefined;
		effortAutoSource = undefined;
		effortNoticeSent = false;
		lastUserText = "";
		effortLevelUsed = undefined;
		invalidatePrefix();
		effortCacheCold = true;
		effortTurnErrors = 0;
		routineSteppedDown = false;
		routineSteppedDown = false;
		refusalNoticedInRun = false;
		overrunRecoveries = 0;
		effortPending.length = 0;
	};

	const initEffort = () => {
		let level = "high";
		try {
			const current = pi.getThinkingLevel();
			if (typeof current === "string") level = current;
		} catch {
			/* a host without a thinking selector keeps the default */
		}
		effortCeiling = level;
		effort = createEffortController({ level, floor: "high", maxStepDown: 2, stepDownAfter: 1, enabled: isAdaptiveEffortEnabled() });
		effortManual = false;
		effortInitialized = true;
		effortAuto = undefined;
		effortAutoSource = undefined;
		effortNoticeSent = false;
	};

	const validLevel = (level: unknown): string | undefined => (typeof level === "string" && levelRank(level) >= 0 ? level : undefined);

	/** Append the durable effort state so a reopened session restores the user's
	 * ceiling and never mistakes an automatic step-down for a manual choice. */
	const persistEffort = () => {
		if (!effortInitialized || !effortCeiling) return;
		try {
			pi.appendEntry(EFFORT_ENTRY, {
				version: 1,
				ceiling: effortCeiling,
				autoLevel: effortAuto,
				manual: effortManual,
				updatedAt: Date.now(),
			});
		} catch {
			/* persistence is useful, not required for this turn */
		}
	};

	/** The level a route really runs: the core clamps one its model lacks. */
	const levelInForce = (level: string, model: any): string => (model ? clampThinkingLevel(model, level as any) : level);

	const applyEffort = (level: string | undefined, ctx?: any, reason?: string, source: "economy" | "jev" | "fast-path" | "restore" | "overrun" | "routine" = "economy") => {
		if (!level) return;
		let current = "";
		try {
			current = String(pi.getThinkingLevel());
		} catch {
			return;
		}
		// A level the model lacks is already in force as its clamp: nothing to set, persist or announce.
		const forced = levelInForce(level, ctx?.model);
		if (current === forced) {
			effortLevelUsed = current;
			effortAuto = level === effortCeiling ? undefined : level;
			effortAutoSource = effortAuto ? source : undefined;
			return;
		}
		effortPending.push(forced);
		try {
			// Marked automatic so the front end keeps the user's level for the next start, not this step.
			pi.setThinkingLevel(level as any, { automatic: true });
			effortAuto = level === effortCeiling ? undefined : level;
			effortAutoSource = effortAuto ? source : undefined;
			effortLevelUsed = forced;
			const detail = reason ?? (level === effortCeiling ? "economy mode restored" : "economy mode");
			try { sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.("effort.change", { from: current, to: level, reason: detail }); } catch { /* visibility only */ }
			persistEffort();
			if (ctx && source === "economy" && effortCeiling && level !== effortCeiling && !effortNoticeSent) {
				effortNoticeSent = true;
				notify(ctx, `Routine tool steps now run at ${level} thinking to save cost; harder steps keep ${effortCeiling}. PI_ADAPTIVE_EFFORT=off turns this off.`);
			}
		} catch {
			const index = effortPending.lastIndexOf(forced);
			if (index >= 0) effortPending.splice(index, 1);
		}
	};

	const restoreEffort = (ctx?: any) => {
		if (effortAuto && effortCeiling) applyEffort(effortCeiling, ctx, "configured thinking level restored", "restore");
		effortAuto = undefined;
		effortAutoSource = undefined;
	};

	const restore = (ctx: any, permitWarmResume = false) => {
		reset();
		let latest: FoldState | undefined;
		let lastResponse: any;
		let savedEffort: Record<string, unknown> | undefined;
		const entries = (() => {
			try {
				return ctx?.sessionManager?.getBranch?.() ?? [];
			} catch {
				return [];
			}
		})();
		for (const entry of entries) {
			if (entry?.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
				addUsage(totals, entry.message.usage, entry.message.provider);
				lastResponse = entry.message;
			}
			if (entry?.type === "compaction" || (entry?.type === "custom" && entry.customType === FOLD_ENTRY)) lastResponse = undefined;
			if (entry?.type === "custom" && entry.customType === FOLD_ENTRY && isFoldState(entry.data)) latest = entry.data;
			if (entry?.type === "custom" && entry.customType === EFFORT_ENTRY && entry.data?.version === 1) savedEffort = entry.data;
		}
		if (latest) {
			fold = latest;
			foldCount = 1;
			foldedTotalTokens = Math.max(0, latest.foldedTokens);
		}
		resumed = totals.turns > 0;
		// A quick same-route reopen need not re-bill a known warm prefix. Never
		// assume warmth after a fork, a tree/compaction rewrite, or a route switch.
		const route = ctx?.model;
		if (permitWarmResume && process.env.PI_SUBAGENT_CHILD !== "1") {
			warm = warmPrefix(route, lastResponse, Date.now(), lifetime(route));
			if (warm) {
				effortCacheCold = false;
				try { markLevel(String(pi.getThinkingLevel()), warm.tokens, warm.expires); } catch {}
			}
		}
		initialized = true;
		if (currentBudget() > 0 && totals.cost >= currentBudget()) economy = true;
		initEffort();
		// A reopened session restores the human's ceiling from the saved snapshot
		// instead of inheriting the level the router last auto-selected. Applies
		// on session start/switch/tree, where the prefix is already cold.
		const savedCeiling = validLevel(savedEffort?.ceiling);
		const savedAuto = validLevel(savedEffort?.autoLevel);
		if (savedCeiling) {
			effortCeiling = savedCeiling;
			effort = createEffortController({ level: savedCeiling, floor: "high", maxStepDown: 2, stepDownAfter: 1, enabled: isAdaptiveEffortEnabled() });
			effortManual = savedEffort?.manual === true;
			let current: string | undefined;
			try { current = String(pi.getThinkingLevel()); } catch { current = undefined; }
			effortAuto = !effortManual && savedAuto && current === savedAuto ? savedAuto : undefined;
			effortAutoSource = effortAuto ? "jev" : undefined;
			if (effortAuto && effortCeiling) {
				invalidatePrefix(); // Reapplying the chosen effort can change provider wire state.
				effortCacheCold = true;
				applyEffort(effortCeiling, ctx, "session restored at the configured level", "restore");
			}
		}
	};

	pi.on("session_start", (_event, ctx) => restore(ctx, true));
	pi.on("session_switch", () => { turnToolResultChars = 0; outputBaselines.clear(); });
	pi.on("agent_start", () => { turnToolResultChars = 0; });
	pi.on("turn_start", () => { turnToolResultChars = 0; });
	pi.on("session_tree", (_event, ctx) => { outputBaselines.clear(); restore(ctx); });
	pi.on("session_compact", () => {
		outputBaselines.clear();
		fold = undefined;
		foldCount = 0;
		foldedTotalTokens = 0;
		// The rewritten prefix has no provider cache: a level change is free.
		invalidatePrefix();
		effortCacheCold = true;
	});
	pi.on("session_shutdown", () => {
		// Never persist the economy step-down as the user's chosen level.
		restoreEffort();
	});
	pi.on("model_select", (_event: any, ctx: any) => {
		// A smaller window can make the cached view illegal; re-evaluate the
		// fold against the new effective budget on the next request.
		invalidatePrefix();
		effortCacheCold = true;
		effortTurnErrors = 0;
		routineSteppedDown = false;
		if (!effortInitialized || effortManual) return;
		// The configured ceiling stays the human's: a route lacking it runs its clamp
		// (applyEffort compares against that), and switching back restores the full level.
		// A route switch remaps the level. An automatic step-down belongs to the
		// old route; return to the human's ceiling instead of carrying it over.
		if (effortAuto && effortCeiling) applyEffort(effortCeiling, ctx, "model changed; configured level restored", "restore");
		try { effortLevelUsed = String(pi.getThinkingLevel()); } catch { effortLevelUsed = undefined; }
	});
	pi.on("input", (event: any, ctx: any) => {
		if (event?.source === "extension") return;
		routineSteppedDown = false;
		if (!effortInitialized) return;
		const text = typeof event?.originalText === "string" ? event.originalText : event?.text;
		if (typeof text === "string" && text.trim()) lastUserText = text.slice(0, 8_000);
		effort?.reset();
		effortTurnErrors = 0;
		overrunRecoveries = 0;
		// A new human turn starts from the configured level for an economy
		// step-down. A Jev decision is re-judged in before_agent_start instead:
		// pre-restoring it would move the level twice and break the prefix cache.
		if (effortAuto && effortCeiling && effortAutoSource !== "jev" && effortAutoSource !== "fast-path") applyEffort(effortCeiling, ctx, "configured thinking level restored", "restore");
		// The prompt the run will judge is the text this handler sees unless a later handler rewrites it; then the run asks directly.
		try { startEffortPrefetch(event, typeof event?.text === "string" ? event.text : "", ctx); } catch { dropEffortPrefetch(); }
	});
	pi.on("thinking_level_select", (event: any) => {
		const pending = effortPending.indexOf(String(event?.level ?? ""));
		if (pending >= 0) {
			effortPending.splice(pending, 1);
			return;
		}
		if (!effortInitialized) return;
		// A restored automatic level is not a human override; the router owns it.
		if (effortAuto && String(event?.level ?? "") === effortAuto) return;
		// The initial level selection is the ceiling, not a manual override.
		if (totals.turns === 0) {
			effortCeiling = String(event.level);
			effort = createEffortController({ level: effortCeiling, floor: "high", maxStepDown: 2, stepDownAfter: 1, enabled: isAdaptiveEffortEnabled() });
			persistEffort();
			return;
		}
		// A human selection or another controller wins; the effort policy stays
		// out of the way for the rest of this session.
		effortManual = true;
		effortCeiling = String(event.level);
		effort = createEffortController({ level: effortCeiling, floor: "high", maxStepDown: 2, stepDownAfter: 1, enabled: isAdaptiveEffortEnabled() });
		effortAuto = undefined;
		effortAutoSource = undefined;
		persistEffort();
	});
	/**
	 * One conservative Jev decision per human turn. Jev may only step *down*
	 * from the configured ceiling when both typed scores say the request is
	 * simple and not deep; an ambiguous answer, a failure, a goal round or a
	 * step whose cache miss is too expensive keeps the ceiling. Never `off`.
	 * Economy mode keeps its own deterministic policy; the cache gate protects
	 * a warm DeepSeek prefix exactly like the economy step-down does.
	 */
	/** What the judge would be asked this turn, or undefined when this turn never asks it. Pure: the first request of a turn is
	 * held to the same gates whether they are read at input (to start the question early) or at the start of the run. */
	const effortStart = (prompt: string, ctx: any): { ceiling: string; model: any; current: string } | undefined => {
		if (!effort || !effortCeiling || !jevEffortEnabled() || effortManual || economy) return undefined;
		const model = ctx?.model;
		// A child launches at the ceiling its role allows and steps down here
		// like a main-session turn, judged on its assignment.
		if (model?.reasoning === false) return undefined;
		if (!prompt.trim()) return undefined;
		if (levelRank(effortCeiling) < EFFORT_MIN_CEILING_RANK) return undefined;
		let current = "";
		try { current = String(pi.getThinkingLevel()); } catch { return undefined; }
		if (levelRank(current) < 0) return undefined;
		return { ceiling: effortCeiling, model, current };
	};
	/** The levels the judge can move to, and whether the cache budget lets any of them happen. */
	const effortGates = (prompt: string, systemChars: number, { ceiling, model, current }: { ceiling: string; model: any; current: string }) => {
		const flat = prompt.replace(/\s+/g, " ").trim();
		const shortPlain = flat.length <= 400;
		const onOff = !!model && levelInForce("minimal", model) !== "off" && levelInForce("minimal", model) === levelInForce("high", model);
		const targetFor = (tier: "easy" | "moderate") => levelInForce(
			tier === "easy" && onOff ? "off" : effortLevelForTier(tier, ceiling, { shortPlain }),
			model,
		);
		const promptTokens = Math.ceil((prompt.length + systemChars) / 3.5);
		const contextTokens = Math.max(totals.lastPromptTokens, promptTokens);
		const cacheBreaking = !effortCacheCold && thinkingChangeBreaksPromptCache(model);
		const missTokens = (target: string) => (markExpiry.get(target) ?? 0) > Date.now()
			? effortMissTokens(target, effortMarks, contextTokens) : contextTokens;
		const gateFor = (target: string) => cacheBreaking ? gateEffortSwitch(target, current, missTokens(target)) : { level: target };
		const targets = [targetFor("easy"), targetFor("moderate")];
		return {
			flat, shortPlain, targetFor, gateFor, missTokens, targets,
			heldAtCeiling: current === levelInForce(ceiling, model) && targets.every(target => gateFor(target).level === current),
		};
	};
	type EffortAnswer = Awaited<ReturnType<typeof askTypedDecision>>;
	const askEffortTier = (ctx: any, assignment: boolean, prompt: string, flat: string, signal?: AbortSignal): Promise<EffortAnswer> => {
		const deadline = AbortSignal.timeout(EFFORT_JUDGE_TIMEOUT_MS);
		const decisionTier: DecisionTier = process.env.PI_SUBAGENT_CHILD !== "1" ? "main"
			: Number(process.env.PI_SUBAGENT_PARENT_DEPTH || "1") >= 2 ? "subsubagent" : "subagent";
		return askTypedDecision(
			assignment ? "assignment-tier" : "effort-tier",
			{ state: { request: assignment ? assignmentExcerpt(prompt) : flat.slice(0, 3000) } },
			{
				judge: (site, state, questions, options) => askEffortJudge(ctx, site, state, questions, {
					pi,
					tier: decisionTier,
					signal: options?.signal,
					timeoutMs: EFFORT_JUDGE_TIMEOUT_MS,
				}),
				signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
			},
		);
	};
	/**
	 * The judge's question about a typed message starts when the message arrives, so the answer is usually in by the
	 * time the run starts instead of beginning after every earlier before_agent_start handler has finished. It is the
	 * same call, state and deadline as the direct ask, and it is used only when the run's own gates ask the same
	 * question about the same text; otherwise it is cancelled and the run asks directly.
	 */
	let effortPrefetch: { flat: string; ceiling: string; model: unknown; controller: AbortController; answer: Promise<EffortAnswer> } | undefined;
	let lastSystemChars = 0;
	const dropEffortPrefetch = (): void => {
		effortPrefetch?.controller.abort();
		effortPrefetch = undefined;
	};
	const startEffortPrefetch = (event: any, text: string, ctx: any): void => {
		dropEffortPrefetch();
		// A child judges its brief when it starts. A steering or queued message, a command and a skill never start a run of their own text.
		if (process.env.PI_SUBAGENT_CHILD === "1" || event?.streamingBehavior || text.trimStart().startsWith("/")) return;
		if (typeof ctx?.isIdle !== "function" || !ctx.isIdle() || ctx.signal !== undefined) return;
		const start = effortStart(text, ctx);
		if (!start) return;
		const kind = classifyEffortRequest(text, { assignment: false }).kind;
		if (kind === "ceiling" || kind === "inherit") return;
		if (deterministicFastEffortTier(text, { failures: effortTurnErrors }) === "easy") return;
		const gates = effortGates(text, lastSystemChars, start);
		if (gates.heldAtCeiling) return;
		const controller = new AbortController();
		const answer = askEffortTier(ctx, false, text, gates.flat, controller.signal);
		void answer.catch(() => { /* the run that takes it sees the same failure */ });
		effortPrefetch = { flat: gates.flat, ceiling: start.ceiling, model: start.model, controller, answer };
	};
	const takeEffortPrefetch = (flat: string, ceiling: string, model: unknown, signal?: AbortSignal): Promise<EffortAnswer> | undefined => {
		const held = effortPrefetch;
		effortPrefetch = undefined;
		if (!held) return undefined;
		if (held.flat !== flat || held.ceiling !== ceiling || held.model !== model) { held.controller.abort(); return undefined; }
		// An aborted run stops the question exactly as it stops the direct ask.
		const stop = () => held.controller.abort(signal?.reason);
		if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
		const release = () => signal?.removeEventListener("abort", stop);
		void held.answer.then(release, release);
		return held.answer;
	};
	const judgeEffort = async (event: any, ctx: any): Promise<void> => {
		// A subagent judges its assignment once, on its first turn: later turns
		// are follow-ups to work already under way, not a new assignment.
		const assignment = process.env.PI_SUBAGENT_CHILD === "1";
		if (assignment) {
			if (assignmentJudged) return;
			assignmentJudged = true;
		}
		if (!effortInitialized) initEffort();
		lastSystemChars = String(event?.systemPrompt ?? "").length;
		if (event?.signal?.aborted) { dropEffortPrefetch(); return; }
		// A forked or resumed child replays history that is cached at its launch level: it keeps that level.
		if (assignment && resumed) return;
		// The judge reads what the caller wrote; the task context and sibling lines the harness appends are not the assignment.
		const raw = typeof event?.prompt === "string" ? event.prompt : "";
		const prompt = assignment ? ownBrief(raw) : raw;
		const start = effortStart(prompt, ctx);
		if (!start) { dropEffortPrefetch(); return; }
		const { ceiling, model, current } = start;
		effortLevelUsed = current;
		// The cache budget limits optional demotions. The configured level
		// still applies when this task needs it, even on a warm route.
		const restoreCeiling = (message: string): void => {
			applyEffort(ceiling, ctx, message, "jev");
		};
		const classification = classifyEffortRequest(prompt, { assignment });
		if (classification.kind === "ceiling") {
			restoreCeiling(`jev effort kept at the ceiling · ${classification.reasons[0] ?? "no easy evidence"}`);
			return;
		}
		if (classification.kind === "inherit") return;
		const gates = effortGates(prompt, String(event?.systemPrompt ?? "").length, start);
		const { flat, shortPlain, targetFor, gateFor, targets } = gates;
		const reportHeld = (target: string) => {
			try {
				sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.("effort.held", {
					to: current,
					reason: `jev step to ${target} would re-read ~${Math.round(gates.missTokens(target))} tokens uncached`,
				});
			} catch { /* visibility only */ }
		};
		if (gates.heldAtCeiling) {
			dropEffortPrefetch();
			const held = targets.find(target => target !== current);
			if (held) reportHeld(held);
			return;
		}
		if (deterministicFastEffortTier(prompt, { failures: effortTurnErrors }) === "easy") {
			dropEffortPrefetch();
			const target = targetFor("easy");
			const gate = gateFor(target);
			if (target !== current && gate.level === current) reportHeld(target);
			if (gate.level === current) return;
			applyEffort(gate.level, ctx, "fast-path: bounded mechanical request", "fast-path");
			return;
		}
		const judged = await (takeEffortPrefetch(flat, ceiling, model, event?.signal)
			?? askEffortTier(ctx, assignment, prompt, flat, event?.signal));
		if (event?.signal?.aborted || effortManual || economy || ceiling !== effortCeiling
			|| ctx?.model !== model || String(pi.getThinkingLevel()) !== current) return;
		const verdictTier = judged.verdict?.tier;
		const tier = judged.ok && (verdictTier === "easy" || verdictTier === "moderate") ? verdictTier : undefined;
		if (!tier) {
			restoreCeiling(`jev effort ${String(judged.reason ?? "abstained")}; configured level kept`);
			return;
		}
		const target = targetFor(tier);
		const gate = gateFor(target);
		if (target !== current && gate.level === current) reportHeld(target);
		if (gate.level === current) return;
		applyEffort(gate.level, ctx, `jev: ${tier} request${shortPlain ? " (short)" : ""}`, "jev");
	};
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (routineSteppedDown && effortCeiling && !effortManual && !economy) {
			applyEffort(effortCeiling, ctx, "new turn; configured level restored", "routine");
		}
		routineSteppedDown = false;
		refusalNoticedInRun = false;
		try { await judgeEffort(event, ctx); } catch { /* a judge must never delay or break the request */ }
	});
	pi.on("turn_end", (event: any, ctx: any) => {
		const message = event?.message;
		if (message?.role === "assistant" && !refusalNoticedInRun && isProviderPolicyRefusal({ stopReason: message?.stopReason, errorMessage: message?.errorMessage })) {
			refusalNoticedInRun = true;
			try { sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.("provider.refusal", { provider: ctx?.model?.provider }); } catch { /* visibility only */ }
			notify(ctx, formatProviderRefusalGuidance(ctx?.model?.provider));
		}
		if (!isAdaptiveEffortEnabled() || effortManual || !effort || !effortCeiling) return;
		// Where a thinking change re-bills the cached prefix (Anthropic, Qwen templates, DeepSeek) the step-down costs more than it saves.
		if (thinkingChangeBreaksPromptCache(ctx?.model)) return;
		if (message?.role !== "assistant") return;
		const calls = Array.isArray(message.content) ? message.content.filter((block: any) => block?.type === "toolCall") : [];
		const tools = calls.map((call: any) => String(call.name ?? "")).filter(Boolean);
		const paths = new Set<string>();
		for (const call of calls) {
			const name = String(call?.name ?? "");
			const args = call?.arguments && typeof call.arguments === "object" ? call.arguments : {};
			if (name === "edit" || name === "write") {
				if (typeof args.path === "string") paths.add(args.path);
				if (Array.isArray(args.files)) for (const file of args.files) if (typeof file === "string") paths.add(file);
				if (Array.isArray(args.edits)) for (const edit of args.edits) if (typeof edit?.path === "string") paths.add(edit.path);
			}
		}
		const errors = (Array.isArray(event?.toolResults) ? event.toolResults : []).filter((result: any) => result?.isError === true).length;
		const advice = effort.advise({ tools, errors, files: paths.size, userText: lastUserText });
		if (!economy) {
			if (errors !== 0 || paths.size !== 0 || advice.difficulty !== "routine" || !advice.mechanical) effort.reset();
			if (errors === 0 && paths.size === 0 && advice.difficulty === "routine" && advice.mechanical && advice.streak >= 2) {
				const stepped = lowerThinking(effortCeiling);
				let currentLevel = effortCeiling;
				try {
					if (typeof pi.getThinkingLevel === "function") currentLevel = String(pi.getThinkingLevel());
				} catch { /* keep ceiling fallback */ }
				if (stepped && stepped !== "minimal" && stepped !== "off" && levelRank(stepped) < levelRank(currentLevel)) {
					applyEffort(stepped, ctx, "routine mechanical read streak", "routine");
					routineSteppedDown = true;
					return;
				}
				return;
			}
			if (routineSteppedDown) {
				applyEffort(effortCeiling, ctx, "routine streak ended; ceiling restored", "routine");
				routineSteppedDown = false;
			}
			return;
		}
		const desired = advice.difficulty === "routine" && advice.mechanical ? advice.level : effortCeiling;
		if (desired && desired !== effortCeiling) applyEffort(desired, ctx, "economy mode", "economy");
		else if (effortAuto && effortCeiling) applyEffort(effortCeiling, ctx, "economy mode restored", "economy");
	});

	const maybeEconomy = (ctx: any): boolean => {
		const budget = currentBudget();
		if (budget <= 0 || economy) return false;
		if (totals.cost < budget) return false;
		economy = true;
		noticeLevel = 1;
		notify(ctx, `Spend is ${fmtUsd(totals.cost)}, past the ${fmtUsd(budget)} budget you set. Work carries on with smaller tool output and shorter routine thinking.`);
		return true;
	};

	// Observation only: fingerprint the outgoing request so a cache miss can be named, never alter it.
	pi.on("before_provider_request", (event: any, ctx: any) => {
		try {
			const provider = String(event?.model?.provider ?? ctx?.model?.provider ?? ""), id = String(event?.model?.id ?? ctx?.model?.id ?? "");
			sentinel.request(event?.payload, `${provider}/${id}`, Date.now(), cacheProfileFor(provider, id).ttlSeconds * 1000);
		} catch {
			/* diagnostics never break a request */
		}
		return undefined;
	});

	/** A reply that spent the whole output limit on reasoning ended the turn empty: think one step lower and ask for the next step. The next human turn restores the configured level. */
	const recoverOverrun = (ctx: any) => {
		overrunRecoveries += 1;
		let lowered: string | undefined;
		try {
			const next = lowerThinking(String(pi.getThinkingLevel()));
			if (next && effortInitialized) {
				applyEffort(next, ctx, "reply used the whole output limit on reasoning", "overrun");
				routineSteppedDown = false;
				lowered = String(pi.getThinkingLevel());
			}
		} catch { /* the follow-up alone still asks for an answer */ }
		notify(ctx, overrunNotice(lowered));
		// The model gets the instruction; the transcript shows only the notice above.
		void Promise.resolve(pi.sendMessage({ customType: "output-overrun", content: OVERRUN_FOLLOW_UP, display: false }, { deliverAs: "followUp" }))
			.catch((error: unknown) => notify(ctx, `Could not ask the model to continue (${error instanceof Error ? error.message : String(error)}).`));
	};

	pi.on("message_end", (event: any, ctx: any) => {
		const message = event?.message;
		if (message?.role !== "assistant" || !message.usage) return;
		try {
			const cost = message.usage.cost?.rates ?? ctx?.model?.cost;
			const premium = Math.max(0, num(cost?.input) - num(cost?.cacheRead));
			const miss = sentinel.response(message.usage, premium, Date.now(), message.usage.cacheReadReported === true);
			if (miss && miss.rebilledTokens >= 20_000) pi.appendEntry?.("cache-miss-v1", { ...miss, route: `${message.provider ?? ""}/${message.model ?? ""}` });
		} catch {
			/* diagnostics never break a turn */
		}
		const previousPrompt = totals.lastPromptTokens;
		addUsage(totals, message.usage, message.provider);
		const now = Date.now();
		const model = ctx?.model;
		const ttl = lifetime(model);
		// An eviction or a shortened prefix invalidates alternate effort
		// baselines. An error cannot establish a new one.
		if (message.stopReason !== "error" && message.stopReason !== "aborted" && totals.lastPromptTokens > 0 &&
			(!message.provider || message.provider === model?.provider) && (!message.model || message.model === model?.id)) {
			if (totals.lastPromptTokens < previousPrompt || (message.usage.cacheReadReported === true &&
				num(message.usage.cacheRead) < previousPrompt / 2)) invalidatePrefix();
			warm = warmPrefix(model, message, now, ttl, now);
			if (effortLevelUsed) markLevel(effortLevelUsed, totals.lastPromptTokens, now + ttl);
			effortCacheCold = false;
		}
		const modelKey = `${message.provider ?? ""}/${message.model ?? ""}`;
		if (modelKey !== lastModelKey) lastModelKey = modelKey;
		if (isReasoningOverrun(message) && overrunRecoveries < MAX_OVERRUN_RECOVERIES) recoverOverrun(ctx);
		const activated = maybeEconomy(ctx);
		if (!activated && economy && noticeLevel === 1 && totals.cost >= currentBudget() * 2) {
			noticeLevel = 2;
			notify(ctx, `Spend is ${fmtUsd(totals.cost)}, more than twice the ${fmtUsd(currentBudget())} budget you set. Work carries on with the same limits.`);
		}
	});

	const withNotice = (messages: GovernedMessage[]): GovernedMessage[] => {
		if (!economy && noticeLevel === 0) return messages;
		const notice = noticeLevel > 0
			? `[cost-governor] Economy mode, set by the user: batch independent reads, searches and test runs; do not re-read unchanged files or repeat a passing check; keep reasoning on routine tool continuations brief. Continue the task and verify it; do not stop early.`
			: undefined;
		if (!notice) return messages;
		const already = messages.some((message) => message.role === "custom" && message.customType === NOTICE_TYPE);
		if (already) return messages;
		return [...messages, { role: "custom", customType: NOTICE_TYPE, content: notice, display: false, timestamp: 0 }];
	};

	pi.on("context", (event: any, ctx: any) => {
		if (!initialized) restore(ctx);
		const messages = event.messages as GovernedMessage[];
		// A resumed receipt describes the projected request, not the much larger
		// original transcript behind a persisted fold.
		const view = fold && applyFold(messages, fold);
		if (view) outputBaselines.clear();
		if (fold && !view) {
			invalidatePrefix();
			fold = undefined;
		}
		let estimated: number | undefined;
		const historyTokens = () => estimated ??= estimateMessagesTokens(view ?? messages);
		const budget = effectiveContextBudget(ctx?.model, historyTokens);
		resumed = false;
		const keep = effectiveKeep(budget);
		const digestTokens = budget < 40_000 ? 500 : DEFAULT_DIGEST_TOKENS;

		if (fold && view) {
			const viewTokens = historyTokens();
			const tailGrew = viewTokens > budget + HYSTERESIS;
			if (!tailGrew) {
				const result = withNotice(view);
				return { messages: result };
			}
			const next = createFold(messages, { budgetTokens: budget, keepRecentTokens: keep, digestTokens });
			if (next && next.fold.foldedTokens >= fold.foldedTokens + Math.min(MIN_FOLD_GROWTH, Math.max(1, Math.floor(budget / 4)))) {
				invalidatePrefix();
				fold = next.fold;
				foldCount += 1;
				foldedTotalTokens += next.fold.foldedTokens;
				try {
					pi.appendEntry(FOLD_ENTRY, { ...next.fold, at: Date.now() });
				} catch {
					/* persistence is useful, not required for this turn */
				}
				const result = withNotice(next.messages);
				return { messages: result };
			}
			const result = withNotice(view);
			return { messages: result };
		}

		const total = historyTokens();
		if (total <= budget) {
			return undefined;
		}
		const result = createFold(messages, { budgetTokens: budget, keepRecentTokens: keep, digestTokens });
		if (!result) {
			return undefined;
		}
		invalidatePrefix();
		outputBaselines.clear();
		fold = result.fold;
		foldCount += 1;
		foldedTotalTokens += result.fold.foldedTokens;
		try {
			pi.appendEntry(FOLD_ENTRY, { ...result.fold, at: Date.now() });
		} catch {
			/* persistence is useful, not required for this turn */
		}
		return { messages: withNotice(result.messages) };
	});

	pi.on("tool_result", async (event: any, ctx: any) => {
		// A burst of tool errors means the judged-simple turn was harder than
		// it looked: restore the ceiling at once (a step up never waits on the
		// prompt cache, because quality outranks it).
		if (event?.isError === true && !effortManual && !economy) {
			effortTurnErrors += 1;
			effort?.reset();
			if (routineSteppedDown && effortCeiling) {
				applyEffort(effortCeiling, ctx, "tool error; configured level restored", "routine");
				routineSteppedDown = false;
			}
			if (effortTurnErrors >= 2 && effortAuto && effortCeiling && effortAuto !== effortCeiling) {
				applyEffort(effortCeiling, ctx, `${effortTurnErrors} tool errors; configured level restored`, "jev");
			}
		}
		const perResultCap = effectiveToolMax(String(event?.toolName ?? ""));
		const base = economy ? Math.min(toolResultMax(), ECONOMY_TOOL_MAX) : toolResultMax();
		const turnMax = positiveInt(process.env.PI_TURN_TOOL_RESULT_MAX, Math.max(base * 2, economy ? 20_000 : 48_000), 1_000, 8_000_000);
		const remaining = turnMax - turnToolResultChars;
		const cap = Math.min(perResultCap, Math.max(2_000, remaining));
		const tightened = cap < perResultCap;
		const content = Array.isArray(event.content) ? event.content : [];
		const textBlocks = content.filter((part: any) => part?.type === "text" && typeof part.text === "string");
		if (!textBlocks.length) return undefined;
		const fullText = textBlocks.map((part: any) => part.text).join("\n\n");
		// A baseline is usable only when the complete preceding output was shown.
		const command = event?.input?.command;
		const eligible = event?.toolName === "bash" && !event.isError && typeof command === "string" &&
			!/^\s*(?:cat|bat|nl|head|tail|sed\s+-n|git\s+(?:diff|show|log)|diff|jq)\b/.test(command) &&
			content.length === 1 && textBlocks.length === 1 && fullText.length >= 1800 && fullText.length <= Math.min(cap, 64000) && !fullText.includes("Full output:");
		if (eligible) {
			const key = JSON.stringify([ctx?.cwd, event.input]);
			const previous = outputBaselines.get(key);
			const delta = previous && repeatedOutputDelta(previous, fullText);
			if (delta) {
				const file = writeSpill(fullText, ctx);
				if (file) {
					const brief = `${delta}\n[Full output: ${file}]`;
					if (brief.length + 800 < fullText.length) {
						outputBaselines.set(key, fullText);
						toolCharsSaved += fullText.length - brief.length;
						turnToolResultChars += brief.length;
						return { content: [{ type: "text", text: brief }], details: event.details };
					}
				}
			}
			if (outputBaselines.size >= 16) outputBaselines.delete(outputBaselines.keys().next().value!);
			outputBaselines.set(key, fullText);
		} else if (event?.toolName === "bash") outputBaselines.clear();
		// Leave image/structured Read results and any provider metadata alone.
		if ((["read", "read_many"].includes(String(event?.toolName ?? "")) && textBlocks.length !== content.length) || fullText.length <= cap) {
			turnToolResultChars += fullText.length;
			return undefined;
		}
		if (event?.toolName === "read" && !tightened) {
			const first = Number(event.input?.offset);
			const lines = capReadText(fullText, cap, Number.isSafeInteger(first) && first > 0 ? first : 1);
			if (lines.capped) {
				toolCaps += 1;
				toolCharsSaved += fullText.length - lines.text.length;
				turnToolResultChars += lines.text.length;
				return { content: [{ type: "text", text: lines.text }], details: event.details };
			}
		}
		let fullPath: string | undefined = typeof event.details?.fullOutputPath === "string" ? event.details.fullOutputPath : undefined;
		if (!fullPath) {
			try { fullPath = writeSpill(fullText, ctx); } catch { /* keep the preview bounded even if capture fails */ }
		}
		const captureNotice = fullPath
			? `Full output: ${fullPath} — use read with offset/limit if the exact content is needed.`
			: "Capture error: full output could not be spilled; re-run a narrower command.";
		const marker = `\n\n[... context governor: ${fullText.length - cap > 0 ? fullText.length - cap : fullText.length} chars omitted from this ${event.toolName} result to protect the context budget. ${captureNotice}]\n\n`;
		const capped = capText(fullText, cap, marker);
		if (!capped.capped) return undefined;
		toolCaps += 1;
		toolCharsSaved += fullText.length - capped.text.length;
		turnToolResultChars += capped.text.length;
		const otherBlocks = content.filter((part: any) => part?.type !== "text" || typeof part.text !== "string");
		return { content: [...otherBlocks, { type: "text", text: capped.text }], details: fullPath ? { ...(event.details ?? {}), fullOutputPath: fullPath } : event.details };
	});

	pi.registerCommand("budget", {
		description: "Show session spend, cache efficiency and cost-governor status; /budget <usd|off|reset> sets an optional economy-mode budget (off by default)",
		handler: async (args: string, ctx: any) => {
			const arg = String(args ?? "").trim();
			if (arg) {
				if (/^(?:off|none|disabled)$/i.test(arg)) {
					budgetOverride = 0;
					economy = false;
					noticeLevel = 0;
					restoreEffort(ctx);
					notify(ctx, "Budget off for this session. The configured thinking level is back; context and tool-output limits are unchanged.");
					return;
				}
				if (/^(?:reset|default)$/i.test(arg)) {
					budgetOverride = undefined;
					budgetUsd = defaultBudgetUsd();
					economy = totals.cost >= budgetUsd && budgetUsd > 0;
					noticeLevel = economy ? 1 : 0;
					if (!economy) restoreEffort(ctx);
					notify(ctx, `Budget reset to ${budgetUsd > 0 ? fmtUsd(budgetUsd) : "off"}.`);
					return;
				}
				const parsed = Number(arg);
				if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
					notify(ctx, "Usage: /budget [<usd>|off|reset]");
					return;
				}
				budgetOverride = parsed;
				economy = parsed > 0 && totals.cost >= parsed;
				noticeLevel = economy ? 1 : 0;
				if (!economy) restoreEffort(ctx);
				notify(ctx, `Budget set to ${parsed > 0 ? fmtUsd(parsed) : "off"} for this session. Past it, work carries on with smaller tool output and shorter routine thinking.`);
				return;
			}
			const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
			const hit = prompt > 0 ? (totals.cacheRead / prompt) * 100 : 0;
			const budget = currentBudget();
			const status = budget > 0 ? `${fmtUsd(totals.cost)} / ${fmtUsd(budget)} (${Math.min(999, Math.round((totals.cost / budget) * 100))}%)` : `${fmtUsd(totals.cost)} / off`;
			// The live run (time and spend since the user's last message) is owned by
			// session-facts.ts; each extension has its own module copy, so it is read
			// from the shared symbol rather than imported.
			const runState = (globalThis as any)[Symbol.for("yunus-pi.run.v1")];
			const liveRun = typeof runState === "function" ? runState(ctx) : undefined;
			const runCaps: string = liveRun?.budget ?? "";
			const runLine = liveRun ? `Run: ${liveRun.minutes} min, ${liveRun.usd === undefined ? "$?" : `$${liveRun.usd.toFixed(3)}`}${runCaps ? ` of ${runCaps}` : ""}` : undefined;
			const contextBudget = effectiveContextBudget(ctx?.model);
			const policy = cacheFirstRoute(ctx?.model) ? "cache-first, fold only near the window"
				: contextBudget > DEFAULT_CONTEXT_BUDGET && !configuredContextBudget() ? "warm prefix retained" : "fold at budget";
			const lines = [
				`Cost governor · ${status}${economy ? " · economy mode" : ""}`,
				...(runLine ? [runLine] : []),
				`Model: ${ctx?.model?.provider ?? "?"}/${ctx?.model?.id ?? "?"} · window ${fmtTokens(num(ctx?.model?.contextWindow))} · context ${fmtTokens(totals.lastPromptTokens)}`,
				`Turns: ${totals.turns} · input ${fmtTokens(totals.input)} · output ${fmtTokens(totals.output)} · cache read ${fmtTokens(totals.cacheRead)} (${hit.toFixed(1)}% hit) · reasoning ${fmtTokens(totals.reasoning)}`,
				describeCacheMisses(sentinel.summary(), fmtTokens, fmtUsd),
				`Cost split: input ${fmtUsd(totals.inputCost)} · output ${fmtUsd(totals.outputCost)} · cache ${fmtUsd(totals.cacheCost)} · total ${fmtUsd(totals.cost)}`,
				`Context: budget ${fmtTokens(contextBudget)} · ${policy} · keep ${fmtTokens(effectiveKeep(contextBudget))} · folds ${foldCount} (${fmtTokens(foldedTotalTokens)} folded)`,
				`Tool caps: ${toolCaps} result(s), ${fmtTokens(Math.round(toolCharsSaved / 4))} estimated tokens kept out of the request`,
				`Adaptive effort: ${isAdaptiveEffortEnabled() ? "economy-only" : "off"}${effortAuto ? ` · auto ${effortAuto}${effortAutoSource ? ` (${effortAutoSource})` : ""}` : ""}${effortManual ? " · manual override" : ""} · ceiling ${effortCeiling ?? "?"}`,
				`Jev effort: ${jevEffortEnabled() ? "on · up to one decision per eligible request" : "off"}${effortLevelUsed ? ` · current turn ${effortLevelUsed}` : ""}${effortMarks.size ? ` · levels seen ${[...effortMarks.keys()].join(", ")}` : ""}`,
				"Policy: DeepSeek routes (any provider) are cache-first and fold only near the window so the automatic prefix cache stays warm; other routes can retain a recently cached prefix within the effective budget. Folding is deterministic at a stable boundary; bash/search output is capped with a full-output spill; an optional budget (off by default) tightens caps and, in economy mode only, lowers routine tool-continuation thinking while deep/error/large-change turns keep the configured ceiling. Outside economy mode Jev may lower the level once per human turn only when both typed scores say the request is simple and the cache miss fits the switch budget; ambiguous answers, goal rounds and tool-error bursts keep the configured ceiling. /budget off restores the configured level, PI_CONTEXT_GOVERNOR=off disables the governor, PI_ADAPTIVE_EFFORT=off disables economy thinking, PIJEV_EFFORT=off disables Jev effort routing.",
			];
			notify(ctx, lines.join("\n"));
		},
	});
}
