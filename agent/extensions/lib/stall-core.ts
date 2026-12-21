/**
 * Bounded repeat-loop evidence. reminders.ts owns delivery/caps/lifecycle;
 * pi-observations.ts owns exact output dedup, not a second intervention loop.
 * Long answers, reasoning speed and model names are not loop signals.
 */
import { createHash } from "node:crypto";
import { getHarnessConfigValue } from "./harness-config.ts";
import type { ToolResultEvent } from "@yunuspi/coding-agent";

const LOOP_REPEATS = 3;
const LOOP_WINDOW_TURNS = 6;
const LOOP_MAX_CALLS = 16;
const OBSERVATION_TOOLS = new Set([
	"read", "grep", "find", "ls", "symbol_search", "module_report",
	"read_symbol", "read_enclosing", "project_report", "lsp_diagnostics",
	"lens_diagnostics", "ast_grep_search", "ast_grep_outline", "ast_grep_dump",
	"checkpoint_read", "obs_read", "session_self", "web_probe",
	"context_slice", "handoff_capsule",
]);

// Incomplete evidence must never generate a nudge. Bound serialization too:
// comparing only a prefix would turn changed tails into false repeats.
function loopFingerprint(value: unknown): string | undefined {
	let chars = 32_768;
	let nodes = 2_048;
	try {
		const text = JSON.stringify(value, (key, item) => {
			chars -= key.length + (typeof item === "string" ? item.length : 0);
			if (--nodes < 0 || chars < 0) throw new Error("loop sample too large");
			if (item && typeof item === "object") {
				const keys = Object.keys(item);
				if (keys.length > nodes) throw new Error("loop sample too wide");
				if (!Array.isArray(item)) {
					// JSON keys are strings; lexical order is intentional.
					return Object.fromEntries(keys.sort().map((k) => [k, item[k]]));
				}
			}
			return item;
		});
		if (text === undefined || text.length > 32_768) return undefined;
		return createHash("sha256").update(text).digest("hex");
	} catch {
		return undefined; // Cyclic, unsupported or oversize tool data: abstain.
	}
}

const GUARD_PREFIX = "[strategy-change-required]";
const PASSIVE_TOOLS = new Set(["process", "wait", "wait_agent", "sleep", "clock", "subagent", "bg_wait"]);
/** Waiting and status polls repeat legitimately while work runs elsewhere. */
export const isPassiveCall = (event: Pick<ToolResultEvent, "toolName" | "input">): boolean => {
	const action = event.input?.action;
	return PASSIVE_TOOLS.has(event.toolName) || action === "status" || action === "wait" || action === "poll";
};

function queryShape(event: Pick<ToolResultEvent, "toolName" | "input">) {
	const input = event.input;
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	const query = input.query;
	// Fuzzy grouping is deliberately restricted to plain words. Never tokenize
	// regexes, paths, flags, quoted literals, identifiers or numeric boundaries.
	if (typeof query !== "string" || query.length > 512 || !/^[A-Za-z ]+$/.test(query)) return;
	const words = query.trim().split(/ +/);
	if (words.length < 4 || words.length > 32) return;
	const {query: _query, ...rest} = input;
	const scope = loopFingerprint([event.toolName, rest, words.filter(word => /^(?:not|no|without|except|exclude|never)$/i.test(word))]);
	if (!scope) return;
	return {scope, words: new Set(words)};
}
function similarQuery(a: ReturnType<typeof queryShape>, b: ReturnType<typeof queryShape>): boolean {
	if (!a || !b || a.scope !== b.scope) return false;
	let overlap = 0;
	for (const word of a.words) if (b.words.has(word)) overlap++;
	return overlap / new Set([...a.words, ...b.words]).size >= 0.8;
}

function semanticLoopGuardEnabled(): boolean {
	if (process.env.PI_SEMANTIC_LOOP_GUARD === "off") return false;
	if (process.env.PI_SEMANTIC_LOOP_GUARD === "on") return true;
	try { return getHarnessConfigValue<boolean>("guards.semantic_loop") !== false; }
	catch { return true; }
}

/** Four repeated single-query turns or exact observation cycles gate only seen inputs. */
function createStrategyGuard() {
	type Sample = {key: string; result: string; name: string; shape: ReturnType<typeof queryShape>};
	let cluster: {anchor: Sample; variants: Set<string>; count: number} | undefined;
	let pending: Sample[] = [], progressed = false;
	// Exact cycles catch alternating inspections and repeated parallel batches.
	// ponytail: at most three turns per cycle, four repeats, sixteen calls/turn.
	const cyclePending = new Map<string, string>();
	const cycleTurns: {key: string; samples: Map<string, string>}[] = [];
	let cycleBlocked = new Map<string, string>(), cyclePeriod = 0;
	const clearCycles = () => {cyclePending.clear(); cycleTurns.length = 0; cycleBlocked.clear(); cyclePeriod = 0;};
	const refused = new Set<string>();
	return {
		record(event: ToolResultEvent) {
			if (progressed || !semanticLoopGuardEnabled()) return;
			const key = loopFingerprint([event.toolName, event.input]);
			if (key && refused.has(key) && event.isError && event.content.some(c => c.type === "text" && c.text.includes(GUARD_PREFIX))) return;
			const action = event.input?.action;
			const eligible = !isPassiveCall(event) && (event.isError || OBSERVATION_TOOLS.has(event.toolName) || event.toolName === "todo" && (action === "get" || action === "list"));
			const evidenceHash = event.details?.piObservation?.resultHash ?? event.details?.observationResultHash;
			const result = key && eligible && event.content.every(c => c.type === "text")
				? typeof evidenceHash === "string" && /^[a-f0-9]{64}$/.test(evidenceHash)
					? evidenceHash
					: loopFingerprint(["result", null, {content: event.content, isError: event.isError === true, details: event.details ?? null}])
				: undefined;
			if (!key || !result || cyclePending.has(key) && cyclePending.get(key) !== result) {
				cluster = undefined; pending = []; progressed = true; refused.clear(); clearCycles(); return;
			}
			if (cycleTurns.some(turn => turn.samples.has(key) && turn.samples.get(key) !== result) ||
				cycleBlocked.size && cycleBlocked.get(key) !== result) {clearCycles(); refused.clear();}
			cyclePending.set(key, result);
			if (cyclePending.size > LOOP_MAX_CALLS) {
				cluster = undefined; pending = []; progressed = true; refused.clear(); clearCycles(); return;
			}
			const sample = {key, result, name: event.toolName, shape: queryShape(event)};
			const anchor = pending[0] ?? cluster?.anchor;
			if (anchor && (anchor.result !== result || anchor.key !== key && !similarQuery(anchor.shape, sample.shape))) {
				// A new result, changed range/path or genuinely new strategy is progress.
				cluster = undefined; pending = []; refused.clear();
			}
			if (!pending.some(value => value.key === key)) pending.push(sample);
			if (pending.length > LOOP_MAX_CALLS) {cluster = undefined; pending = []; progressed = true; refused.clear();}
		},
		finishTurn() {
			if (!progressed && cyclePending.size) {
				const key = loopFingerprint([...cyclePending].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))!;
				cycleTurns.push({key, samples: new Map(cyclePending)});
				if (cycleTurns.length > 12) cycleTurns.shift();
				for (let period = 1; period <= 3; period++) {
					const repeated = cycleTurns.slice(-period * 4);
					if (repeated.length !== period * 4 || !repeated.every((turn, i) => turn.key === repeated[i % period].key)) continue;
					cycleBlocked = new Map(repeated.slice(-period).flatMap(turn => [...turn.samples]));
					cyclePeriod = period;
					break;
				}
			}
			cyclePending.clear();
			if (!progressed && pending.length) {
				const anchor = pending[0];
				if (!cluster) cluster = {anchor, variants: new Set(), count: 0};
				cluster.count++;
				for (const sample of pending) cluster.variants.add(sample.key);
				if (cluster.variants.size > LOOP_MAX_CALLS) cluster = undefined;
			}
			pending = []; progressed = false;
		},
		block(event: Pick<ToolResultEvent, "toolName" | "input">): string | undefined {
			if (!semanticLoopGuardEnabled() || !cycleBlocked.size && (!cluster || cluster.count < 4)) return;
			const key = loopFingerprint([event.toolName, event.input]);
			// Similarity helps group evidence but NEVER blocks an untried variant.
			if (!key) return;
			const count = cluster && cluster.count >= 4 && cluster.variants.has(key) ? cluster.count : 0;
			if (!count && !cycleBlocked.has(key)) return;
			refused.add(key);
			const evidence = count ? `${count} completed tool turns` : `a ${cyclePeriod}-turn observation cycle repeated four times`;
			return `${GUARD_PREFIX} ${event.toolName} repeated an unchanged result across ${evidence}. This already-tried input is paused for this run. Use the existing evidence, choose a different query/range/tool, or report the blocker. Do not make a cosmetic edit merely to reset the guard. A new user instruction resets it.`;
		},
	};
}

// Consecutive identical-call chain (dsh-style repeat-check). Independent of the
// result-aware loop evidence above: any tool counts, results are not identity.
const REPEAT_GENTLE_AT = 3;
const REPEAT_DETAILED_AT = new Set([5, 8]);
const REPEAT_MAX_CANONICAL_CHARS = 64 * 1024;
const REPEAT_PREVIEW_CHARS = 500;
// Session-wide failure repeats: identical failing bash calls separated by other
// work. Numbers are masked so timings and ids do not split one running failure.
const FAILURE_NOTICE_AT = new Set([3, 6, 10]);
const FAILURE_MAX_KEYS = 64;
const FAILURE_QUOTE_CHARS = 200;

/** Canonical JSON with object keys sorted recursively; arrays keep order. */
function canonicalInput(input: unknown): string | undefined {
	let budget = REPEAT_MAX_CANONICAL_CHARS;
	const spend = (n: number) => {
		budget -= n;
		if (budget < 0) throw new Error("repeat input too large");
	};
	const active = new Set<object>();
	const canon = (value: unknown): unknown => {
		if (!value || typeof value !== "object") {
			spend(typeof value === "string" ? value.length + 2 : 1);
			return value;
		}
		if (active.has(value)) throw new Error("repeat input is cyclic");
		spend(2);
		active.add(value);
		try {
			if (Array.isArray(value)) return value.map((item) => canon(item));
			return Object.fromEntries(
				Object.keys(value).sort().map((key) => {
					spend(key.length + 3);
					return [key, canon((value as Record<string, unknown>)[key])];
				}),
			);
		} finally {
			active.delete(value);
		}
	};
	try {
		const text = JSON.stringify(canon(input ?? null));
		return text !== undefined && text.length <= REPEAT_MAX_CANONICAL_CHARS ? text : undefined;
	} catch {
		return undefined; // Cyclic, oversize, or non-JSON input: abstain.
	}
}

function repeatNoticeText(toolName: string, canonical: string, count: number): string | undefined {
	if (count === REPEAT_GENTLE_AT) {
		return "[repeat-check] You are repeating the exact same tool call with identical arguments. " +
			"Carefully analyze the previous result before calling again: if the task is not complete, " +
			"try a different approach or different arguments instead of repeating the call.";
	}
	if (!REPEAT_DETAILED_AT.has(count)) return undefined;
	const preview = canonical.length > REPEAT_PREVIEW_CHARS
		? `${canonical.slice(0, REPEAT_PREVIEW_CHARS)}… (+${canonical.length - REPEAT_PREVIEW_CHARS} more chars)`
		: canonical;
	return "[repeat-check] Repeated tool call detected:\n" +
		`- tool: ${toolName}\n` +
		`- consecutive_calls: ${count}\n` +
		`- arguments: ${preview}\n` +
		"The repeated calls are not making progress. Do not call this tool with these exact arguments again. " +
		"Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered.";
}

function commandText(input: Record<string, unknown> | undefined): string | undefined {
	const command = input?.command;
	if (typeof command !== "string") return undefined;
	const collapsed = command.replace(/\s+/g, " ").trim();
	return collapsed || undefined;
}

function resultText(event: Pick<ToolResultEvent, "content">): string {
	return event.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function bashFailed(event: Pick<ToolResultEvent, "isError" | "details">): boolean {
	if (event.isError === true) return true;
	const details = event.details as
		| { exitCode?: unknown; execution?: { exitCode?: unknown } }
		| undefined;
	const code = details?.exitCode ?? details?.execution?.exitCode;
	return typeof code === "number" && code !== 0;
}

function failureNoticeText(count: number, output: string): string {
	let text = `[repeat-check] This exact command has now failed ${count} times with the same output, not necessarily in a row. ` +
		"Running it again will not change that. Read the error, change the command or the files it reads, or report the blocker.";
	if (count === 6 || count === 10) {
		const lines = output.split(/\r?\n/).filter((line) => line.trim());
		const last = lines.at(-1)?.trim();
		if (last) text += `\nLast output line: ${last.slice(0, FAILURE_QUOTE_CHARS)}`;
	}
	return text;
}

const CHURN_MAX_FILES = 256;
const CHURN_MAX_STATES = 30;
const CHURN_BACK_ALERT = 2;
const EDIT_MISMATCH_ALERT = 2;

export function createLoopTracker() {
	const strategy = createStrategyGuard();
	type Sample = { key: string; result: string; name: string; error: boolean };
	const pending = new Map<string, Sample>();
	const recent = new Map<string, Sample & { count: number; turn: number }>();
	let turn = 0;
	let progressed = false;
	let repeatChain: { name: string; canonical: string; count: number } | undefined;
	const failureCounts = new Map<string, number>();
	const fileStates = new Map<string, { last: string; seen: Set<string>; back: number }>();
	const editMismatches = new Map<string, number>();
	return {
		nudged: false,
		block: (event: Pick<ToolResultEvent, "toolName" | "input">) => strategy.block(event),
		/** Hash post-edit file content to catch A -> B -> A -> B churn/rollback loops.
		 * Identical no-op re-saves do not count as oscillation. */
		fileStateNotice(filePath: string, content: string): string | undefined {
			const key = filePath.trim();
			if (!key) return undefined;
			const hash = createHash("sha256").update(content).digest("hex");
			let state = fileStates.get(key);
			if (!state) {
				if (fileStates.size >= CHURN_MAX_FILES) {
					const oldest = fileStates.keys().next().value;
					if (oldest !== undefined) fileStates.delete(oldest);
				}
				fileStates.set(key, { last: hash, seen: new Set([hash]), back: 0 });
				return undefined;
			}
			// Refresh LRU position
			fileStates.delete(key);
			fileStates.set(key, state);
			if (state.last === hash) return undefined; // no-op identical save
			state.last = hash;
			if (state.seen.has(hash)) {
				state.back++;
				if (state.back >= CHURN_BACK_ALERT) {
					return `[loop-check] ${key} returned to a previous content state ${state.back} times (edit-rollback churn). ` +
						"Stop oscillating between versions; inspect the failing check or root cause before editing again.";
				}
				return undefined;
			}
			state.seen.add(hash);
			if (state.seen.size > CHURN_MAX_STATES) {
				const first = state.seen.values().next().value;
				if (first !== undefined) state.seen.delete(first);
			}
			return undefined;
		},
		/** Track consecutive failed `edit` mismatches per file without an intervening `read`. */
		editMismatchNotice(event: { toolName: string; path?: string; isError?: boolean; text?: string }): string | undefined {
			const key = event.path?.trim();
			if (!key) return undefined;
			if (event.toolName === "read") {
				editMismatches.delete(key);
				return undefined;
			}
			if (event.toolName === "write" && !event.isError) {
				editMismatches.delete(key);
				return undefined;
			}
			if (event.toolName !== "edit") return undefined;
			if (!event.isError) {
				editMismatches.delete(key);
				return undefined;
			}
			const text = event.text ?? "";
			const isMismatch = /could not find|did not match|exact text|not found in|multiple occurrences|found \d+ occurrences/i.test(text);
			if (!isMismatch) return undefined;
			const count = (editMismatches.get(key) ?? 0) + 1;
			editMismatches.delete(key);
			editMismatches.set(key, count);
			if (editMismatches.size > CHURN_MAX_FILES) {
				const oldest = editMismatches.keys().next().value;
				if (oldest !== undefined) editMismatches.delete(oldest);
			}
			if (count >= EDIT_MISMATCH_ALERT) {
				return `[loop-check] edit failed to match ${key} ${count} times in a row without re-reading it. ` +
					"Read the target line range first so your oldText matches the live file exactly.";
			}
			return undefined;
		},
		record(event: ToolResultEvent) {
			strategy.record(event);
			if (this.nudged || progressed) return;
			// Successful actions/waits invalidate old observations. Bash is only
			// eligible with exact-repeat evidence supplied by pi-observations.
			const todoRead = event.toolName === "todo" &&
				(event.input?.action === "list" || event.input?.action === "get");
			const eligible = event.isError || todoRead || OBSERVATION_TOOLS.has(event.toolName) ||
				(event.toolName === "bash" && event.details?.deduplicated === true);
			const key = eligible ? loopFingerprint([event.toolName, event.input]) : undefined;
			const result = key && event.content.every((c) => c.type === "text")
				? loopFingerprint([event.isError, event.content, event.details]) : undefined;
			if (!key || !result || (pending.has(key) && pending.get(key)?.result !== result)) {
				recent.clear();
				pending.clear();
				progressed = true;
				return;
			}
			// Parallel siblings did not see each other's results: count once/turn.
			pending.set(key, { key, result, name: event.toolName, error: event.isError });
			const oldest = pending.keys().next().value;
			if (pending.size > LOOP_MAX_CALLS && oldest !== undefined) pending.delete(oldest);
		},
		/** Updates the consecutive identical-call chain; returns a [repeat-check] text at 3, 5 and 8.
		 * Passive waits and status polls neither count nor break the chain. */
		repeatNotice(event: Pick<ToolResultEvent, "toolName" | "input">): string | undefined {
			if (isPassiveCall(event)) return undefined;
			const canonical = canonicalInput(event.input);
			if (canonical === undefined) {
				repeatChain = undefined;
				return undefined;
			}
			const prev = repeatChain;
			const count = prev && prev.name === event.toolName && prev.canonical === canonical ? prev.count + 1 : 1;
			repeatChain = { name: event.toolName, canonical, count };
			return repeatNoticeText(event.toolName, canonical, count);
		},
		/** Session-wide failed-command evidence, independent of consecutive order.
		 * Numbers and whitespace are masked; passive polls neither count nor clear. */
		failureNotice(event: Pick<ToolResultEvent, "toolName" | "input" | "isError" | "content" | "details">): string | undefined {
			if (event.toolName !== "bash" || isPassiveCall(event)) return undefined;
			const command = commandText(event.input);
			if (!command) return undefined;
			const prefix = `${command}\u0000`;
			if (!bashFailed(event)) {
				for (const key of failureCounts.keys()) if (key.startsWith(prefix)) failureCounts.delete(key);
				return undefined;
			}
			const output = resultText(event);
			const fingerprint = loopFingerprint(output.replace(/\d+(?:\.\d+)?/g, "#"));
			if (!fingerprint) return undefined;
			const key = `${prefix}${fingerprint}`;
			const count = (failureCounts.get(key) ?? 0) + 1;
			failureCounts.delete(key);
			failureCounts.set(key, count);
			const oldest = failureCounts.keys().next().value;
			if (failureCounts.size > FAILURE_MAX_KEYS && oldest !== undefined) failureCounts.delete(oldest);
			return FAILURE_NOTICE_AT.has(count) ? failureNoticeText(count, output) : undefined;
		},
		finishTurn(): string | undefined {
			strategy.finishTurn();
			turn++;
			let repeated: (Sample & { count: number }) | undefined;
			for (const [key, old] of recent) {
				if (turn - old.turn >= LOOP_WINDOW_TURNS) recent.delete(key);
			}
			for (const sample of pending.values()) {
				const old = recent.get(sample.key);
				const count = old?.result === sample.result ? old.count + 1 : 1;
				recent.delete(sample.key);
				recent.set(sample.key, { ...sample, count, turn });
				const oldest = recent.keys().next().value;
				if (recent.size > LOOP_MAX_CALLS && oldest !== undefined) recent.delete(oldest);
				if (count >= LOOP_REPEATS && !repeated) repeated = { ...sample, count };
			}
			pending.clear();
			progressed = false;
			if (!repeated || this.nudged) return undefined;
			return `[loop-check] ${repeated.name} returned the same ${repeated.error ? "error" : "result"} for identical inputs on ${repeated.count} tool turns. ` +
				"If repetition is intentional, continue. Otherwise use the evidence already gathered, change the query/input, or report the blocker. " +
				"Do not edit just to show progress or skip required checks.";
		},
	};
}

/** Strong local repetition evidence only; never classify by duration/token count. */
export function repeatedReasoningNotice(message: any): string | undefined {
	if (process.env.PI_REASONING_STEERING === "off" || !Array.isArray(message?.content)) return;
	let length = 0;
	const texts: string[] = [];
	for (const block of message.content) {
		if (block.type !== "thinking" || typeof block.thinking !== "string") continue;
		length += block.thinking.length;
		if (length > 128_000 || block.thinking.includes("```")) return;
		texts.push(block.thinking);
	}
	if (length < 2_000) return;
	const paragraphs = texts.join("\n\n").split(/\n\s*\n/);
	if (paragraphs.length > 256) return;
	const counts = new Map<string, { count: number; length: number }>();
	let normalizedLength = 0;
	for (const paragraph of paragraphs) {
		const text = paragraph.replace(/\s+/g, " ").trim();
		normalizedLength += text.length;
		if (text.length < 200 || text.length > 8_192) continue;
		const key = createHash("sha256").update(text).digest("hex");
		const entry = counts.get(key) ?? { count: 0, length: text.length };
		entry.count++;
		counts.set(key, entry);
	}
	// Four exact copies dominating the trace is stronger evidence than a
	// repeated phrase in a proof or a model reviewing a legitimate alternative.
	const redundant = [...counts.values()].filter(e => e.count >= 4)
		.reduce((sum,e) => sum + (e.count - 1) * e.length, 0);
	if (redundant < 1_500 || redundant < normalizedLength * 0.6) return;
	return "[reasoning-check] Long reasoning passages repeated at least four times and dominated this turn. " +
		"Preserve the user's goal and constraints. Use the evidence already gathered; choose the smallest useful check or implementation step, then verify it. " +
		"If ready, answer; if blocked, state the missing fact. Do not restart the analysis or invent certainty. Continue deeper reasoning only when it resolves a specific remaining uncertainty.";
}

/** One recovery request only; never invent unsupported provider fields. */
export function reduceRepeatedReasoningBudget(payload: any): any {
	if (process.env.PI_REASONING_BUDGET_ADAPT === "off" || !payload || typeof payload !== "object") return payload;
	const reduced = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 1024 ? Math.max(1024, Math.floor(n / 2)) : undefined;
	let next = payload;
	for (const [outer, inner] of [["thinking", "budget_tokens"], ["reasoning", "max_tokens"]]) {
		const value = reduced(payload[outer]?.[inner]);
		if (value !== undefined) next = { ...next, [outer]: { ...payload[outer], [inner]: value } };
	}
	const value = reduced(payload.thinking_token_budget);
	if (value !== undefined) next = { ...next, thinking_token_budget: value };
	return next;
}
