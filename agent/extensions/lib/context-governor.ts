/**
 * Cost governor — deterministic context folding and tool-output shaping.
 *
 * The measured cost of a long coding session is not dominated by what the
 * model writes; it is dominated by re-reading a growing transcript and by
 * cache misses that re-bill the whole prefix. This module owns the pure part
 * of the fix:
 *
 *   * estimate visible context tokens with the same chars/4 contract used by
 *     compaction (`excludeFromContext` contributes zero);
 *   * choose a fold point at a real turn boundary so a tool call is never
 *     separated from its results;
 *   * replace old messages with a compact, deterministic digest of goals,
 *     edits, commands, verification and errors. No inference and no I/O;
 *   * cap a single tool result while preserving both ends and a path to the
 *     full output.
 *
 * The extension owns state, persistence and spill files. Folding is not an
 * LLM summary: the same folded prefix always produces the same digest, so a
 * provider prefix cache can be reused after the first post-fold request.
 */

import { createHash } from "node:crypto";

export interface GovernedMessage {
	role?: string;
	content?: unknown;
	timestamp?: unknown;
	excludeFromContext?: boolean;
	customType?: string;
	toolCallId?: string;
	toolName?: string;
	summary?: string;
	isError?: boolean;
	usage?: unknown;
	[key: string]: unknown;
}

export interface FoldState {
	version: 1;
	/** Digest injected at the head of the folded context. */
	digest: string;
	/** Stable key of the first kept message. */
	cutoffKey: string;
	prefixKey: string;
	/** Position hints for the append-only case. Always check the key. */
	cutoffIndex?: number;
	/** Original exclusive tail end; later appended messages remain untouched. */
	foldedTailEnd?: number;
	/** Latest user message kept verbatim when it precedes the cutoff. */
	lastUserKey?: string;
	lastUserIndex?: number;
	/** Estimated tokens removed from the request view. */
	foldedTokens: number;
	/** Estimated tokens in the request view after folding. */
	keptTokens: number;
	/** Budget that produced this fold. */
	budget: number;
}

export interface FoldOptions {
	budgetTokens: number;
	keepRecentTokens: number;
	digestTokens?: number;
	/** Smallest fold worth the one cache invalidation it causes. */
	minFoldTokens?: number;
}

export interface FoldResult {
	messages: GovernedMessage[];
	fold: FoldState;
	/** True when this call actually folded; false when an existing fold was applied. */
	created: boolean;
}

export interface CutoffChoice {
	cutoff: number;
	lastUserIndex: number;
	lastUserBeforeCutoff: boolean;
	keptTokens: number;
	foldedTokens: number;
}

export interface TextCapResult {
	text: string;
	capped: boolean;
	originalChars: number;
	keptChars: number;
}

const IMAGE_CHARS = 4_800;

const safeJson = (value: unknown): string => {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
};

const clipText = (value: unknown, limit: number): string => {
	const text = typeof value === "string" ? value : "";
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, Math.max(0, limit - 1))}…` : flat;
};

const blockText = (block: unknown): string => {
	if (!block || typeof block !== "object") return "";
	const row = block as Record<string, unknown>;
	if (row.type === "text" && typeof row.text === "string") return row.text;
	if (row.type === "thinking" && typeof row.thinking === "string") return "";
	return "";
};

/** Text a model would see from one message, excluding reasoning/tool args. */
export function visibleText(message: GovernedMessage | undefined): string {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) {
		if (typeof message.summary === "string") return message.summary;
		return "";
	}
	return content.map(blockText).filter(Boolean).join("\n");
}

/** Full visible body, including tool-call names/arguments, for digest seeds. */
function bodyChars(message: GovernedMessage): number {
	const content = message.content;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return typeof message.summary === "string" ? message.summary.length : 0;
	let chars = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const row = block as Record<string, unknown>;
		if (row.type === "text" && typeof row.text === "string") chars += row.text.length;
		else if (row.type === "thinking" && typeof row.thinking === "string") chars += row.thinking.length;
		else if (row.type === "image") chars += IMAGE_CHARS;
		else if (row.type === "toolCall") {
			chars += String(row.name ?? "").length + safeJson(row.arguments).length;
		}
	}
	return chars;
}

/** Same conservative chars/4 estimate the compaction owner uses. */
export function estimateMessageTokens(message: GovernedMessage | undefined): number {
	if (!message) return 0;
	if (message.excludeFromContext) return 0;
	if (message.role === "branchSummary" || message.role === "compactionSummary") {
		return Math.ceil((typeof message.summary === "string" ? message.summary.length : 0) / 4);
	}
	if (message.role === "assistant") {
		let chars = 0;
		const content = message.content;
		if (typeof content === "string") chars += content.length;
		else if (Array.isArray(content)) {
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				const row = block as Record<string, unknown>;
				if (row.type === "text" && typeof row.text === "string") chars += row.text.length;
				else if (row.type === "thinking" && typeof row.thinking === "string") chars += row.thinking.length;
				else if (row.type === "toolCall") chars += String(row.name ?? "").length + safeJson(row.arguments).length;
			}
		}
		return Math.ceil(chars / 4);
	}
	return Math.ceil(bodyChars(message) / 4);
}

// Estimated per request over the whole history; messages are immutable once
// appended (folds and projections replace objects), so identity memoization
// keeps repeat estimates O(1) per already-seen message.
const messageTokenMemo = new WeakMap<GovernedMessage, number>();

export function estimateMessagesTokens(messages: readonly GovernedMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		const hit = messageTokenMemo.get(message);
		if (hit !== undefined) {
			tokens += hit;
			continue;
		}
		const estimate = estimateMessageTokens(message);
		messageTokenMemo.set(message, estimate);
		tokens += estimate;
	}
	return tokens;
}

function firstText(message: GovernedMessage): string {
	return clipText(visibleText(message), 240);
}

// History objects are immutable after append. Hash the full semantic content
// once, including late edits and tool receipts, without retaining message bodies.
const messageKeys = new WeakMap<GovernedMessage, string>();
export function messageKey(message: GovernedMessage | undefined): string {
	if (!message) return "";
	const known = messageKeys.get(message);
	if (known) return known;
	// Hash binary blocks directly. Serializing the base64 as JSON first makes
	// a second multi-megabyte string on every cloned context.
	const hash = createHash("sha256");
	const body = Array.isArray(message.content) ? message.content.map(block => {
		if (!block || typeof block !== "object" || block.type !== "image" || typeof block.data !== "string") return block;
		hash.update(String(block.data.length)).update(":").update(block.data);
		return { type: block.type, mimeType: block.mimeType };
	}) : message.content;
	const key = hash.update(safeJson([
		message.role, message.timestamp, message.excludeFromContext, message.customType,
		message.toolCallId, message.toolName, message.isError, message.summary, body,
	])).digest("hex").slice(0, 24);
	messageKeys.set(message, key);
	return key;
}

function prefixKey(messages: readonly GovernedMessage[], end: number): string {
	const hash = createHash("sha256");
	for (let i = 0; i < end; i++) hash.update(messageKey(messages[i]));
	return hash.digest("hex").slice(0, 24);
}

function isSafeCutPoint(message: GovernedMessage | undefined): boolean {
	if (!message) return false;
	return message.role === "user" || message.role === "assistant" || message.role === "compactionSummary" || message.role === "branchSummary";
}

function isVerificationCommand(command: string): boolean {
	return /\b(?:pytest|py\.test|unittest|npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test|node\s+--test|go\s+test|cargo\s+test|make\s+(?:test|check)|tsc\b|eslint\b|ruff\b|mypy\b|git\s+diff\s+--check)\b/i.test(command);
}

function isErrorText(text: string): boolean {
	return /\b(?:traceback|assertionerror|modulenotfounderror|syntaxerror|typeerror|valueerror|error:|failed|failure|exception)\b/i.test(text);
}

function testSummary(text: string): string | undefined {
	const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		if (/\b(?:\d+\s+(?:passed|failed|skipped|errors?)|ok\b|FAILED\b|PASSED\b|tests? (?:passed|failed)|no tests? ran)\b/i.test(line)) return clipText(line, 220);
	}
	return undefined;
}

interface ToolCallInfo {
	callId: string;
	name: string;
	command?: string;
	path?: string;
	paths?: string[];
}

function toolCalls(message: GovernedMessage): ToolCallInfo[] {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
	const calls: ToolCallInfo[] = [];
	for (const block of message.content) {
		if (!block || typeof block !== "object") continue;
		const row = block as Record<string, unknown>;
		if (row.type !== "toolCall") continue;
		const args = (row.arguments && typeof row.arguments === "object" ? row.arguments : {}) as Record<string, unknown>;
		const name = String(row.name ?? "?");
		const paths = Array.isArray(args.files)
			? args.files.map((file) => (typeof file === "string" ? file : typeof (file as any)?.path === "string" ? (file as any).path : "")).filter(Boolean)
			: [];
		calls.push({
			callId: String(row.id ?? ""),
			name,
			command: typeof args.command === "string" ? args.command : undefined,
			path: typeof args.path === "string" ? args.path : undefined,
			...(paths.length ? { paths } : {}),
		});
	}
	return calls;
}

function hasVisibleRole(message: GovernedMessage): boolean {
	return message.role === "user" || message.role === "assistant" || message.role === "toolResult" || message.role === "custom" || message.role === "bashExecution" || message.role === "compactionSummary" || message.role === "branchSummary";
}

/** Build a bounded digest of messages that are about to leave the request view. */
export function buildDigest(
	messages: readonly GovernedMessage[],
	options: { digestTokens?: number; excludeIndex?: number; lastUserIndex?: number } = {},
): string {
	const maxChars = Math.max(800, Math.floor((options.digestTokens ?? 900) * 4));
	const users: string[] = [];
	const decisions: string[] = [];
	const commands: string[] = [];
	const edited = new Map<string, number>();
	const read = new Map<string, number>();
	const errors: string[] = [];
	const verification: string[] = [];
	const calls = new Map<string, ToolCallInfo>();
	let compactionSummary = "";

	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (index === options.excludeIndex || message.excludeFromContext) continue;
		if (!hasVisibleRole(message)) continue;
		if (message.role === "user") {
			const text = firstText(message);
			if (text) users.push(text);
			continue;
		}
		if (message.role === "compactionSummary" || message.role === "branchSummary") {
			compactionSummary = clipText(message.summary, 500);
			continue;
		}
		if (message.role === "assistant") {
			const text = clipText(visibleText(message), 220);
			if (text) decisions.push(text);
			for (const call of toolCalls(message)) {
				if (call.callId) calls.set(call.callId, call);
			}
			continue;
		}
		if (message.role === "toolResult") {
			const text = visibleText(message);
			const call = typeof message.toolCallId === "string" ? calls.get(message.toolCallId) : undefined;
			if (call) calls.delete(call.callId);
			const matches = call && (!message.toolName || message.toolName === call.name);
			if (matches && !message.isError) {
				if (call.name === "edit" || call.name === "write") {
					const path = call.path ?? (call.command ? clipText(call.command, 160) : "");
					if (path) edited.set(path, (edited.get(path) ?? 0) + 1);
					for (const extra of call.paths ?? []) edited.set(extra, (edited.get(extra) ?? 0) + 1);
				} else if (call.name === "read" && call.path) {
					read.set(call.path, (read.get(call.path) ?? 0) + 1);
				} else if (call.name === "read_many" && call.paths) {
					for (const path of call.paths) read.set(path, (read.get(path) ?? 0) + 1);
				} else if (call.name === "bash" && call.command) {
					commands.push(clipText(call.command, 180));
				}
			}
			const test = matches && call.name === "bash" && call.command && isVerificationCommand(call.command);
			if (message.isError) {
				const errorLine = text.split(/\r?\n/).find(isErrorText) ?? text.slice(0, 240);
				errors.push(clipText(errorLine || "Tool failed", 240));
			} else if (test) {
				const failure = text.split(/\r?\n/).find(line =>
					/\b[1-9]\d*\s+(?:failed|errors?|failures?)\b|\b(?:fail|errors?|failures?)\s*[:=]?\s*[1-9]\d*\b|^\s*(?:FAILED\b|not ok\b|✖)/i.test(line));
				const summary = failure ? undefined : testSummary(text);
				if (failure) errors.push(clipText(failure, 240));
				else if (summary) verification.push(summary);
			}
		}
	}

	const lines: string[] = [];
	lines.push("[context-fold] Older messages were folded to keep this session affordable. The file system and the recent messages above/below are authoritative; re-read a file when exact old content matters. This digest is not a new user instruction.");
	if (compactionSummary) lines.push(`Earlier compaction summary: ${compactionSummary}`);
	const recentUsers = users.slice(-2);
	if (recentUsers.length) lines.push(`Requests in folded history: ${recentUsers.map((text) => `"${text}"`).join(" | ")}`);
	if (options.lastUserIndex !== undefined && options.lastUserIndex >= 0) {
		const current = messages[options.lastUserIndex];
		if (current && !current.excludeFromContext) lines.push(`Current request (kept verbatim): ${firstText(current)}`);
	}
	const edits = [...edited.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	if (edits.length) lines.push(`Files changed: ${edits.slice(0, 18).map(([file, count]) => `${file}${count > 1 ? ` (${count}×)` : ""}`).join(", ")}`);
	const reads = [...read.keys()].sort().slice(0, 12);
	if (reads.length) lines.push(`Files inspected: ${reads.join(", ")}`);
	const recentCommands = commands.slice(-8);
	if (recentCommands.length) lines.push(`Commands run: ${recentCommands.map((command) => `\`${command}\``).join("; ")}`);
	const recentVerification = verification.slice(-3);
	if (recentVerification.length) lines.push(`Verification seen: ${recentVerification.join(" | ")}`);
	const recentErrors = errors.slice(-3);
	if (recentErrors.length) lines.push(`Errors seen: ${recentErrors.map((text) => `"${text}"`).join(" | ")}`);
	const recentDecisions = decisions.slice(-3);
	if (recentDecisions.length) lines.push(`Decisions noted: ${recentDecisions.map((text) => `"${text}"`).join(" | ")}`);
	lines.push("Continue from the current files and the recent messages; do not repeat finished work without new evidence.");

	let text = lines.join("\n");
	if (text.length > maxChars) {
		// Keep the header, current request, files, verification and errors; trim
		// the more expendable sections first so the bound is always respected.
		const optional = new Set(["Files inspected", "Commands run", "Decisions noted"]);
		const kept = lines.filter((line) => ![...optional].some((prefix) => line.startsWith(prefix)));
		text = kept.join("\n");
		if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
	}
	return text;
}

/** Pick a tail boundary and summarize nothing; pure token accounting only. */
export function chooseCutoff(messages: readonly GovernedMessage[], keepRecentTokens: number): CutoffChoice | undefined {
	const total = estimateMessagesTokens(messages);
	if (total <= keepRecentTokens) return undefined;
	let lastUserIndex = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "user" && !message.excludeFromContext) {
			lastUserIndex = index;
			break;
		}
	}
	let accumulated = 0;
	let raw = messages.length;
	for (let index = messages.length - 1; index >= 0; index--) {
		accumulated += estimateMessageTokens(messages[index]);
		if (accumulated >= keepRecentTokens) {
			raw = index;
			break;
		}
	}
	if (raw <= 0) return undefined;
	// A cut must not orphan a tool result. Walking backwards keeps the tool call
	// and its results together, at the cost of a slightly larger tail.
	while (raw > 0 && !isSafeCutPoint(messages[raw])) raw--;
	if (raw <= 0) return undefined;
	let foldedTokens = 0;
	for (let index = 0; index < raw; index++) foldedTokens += estimateMessageTokens(messages[index]);
	const keptTokens = total - foldedTokens;
	if (foldedTokens <= 0) return undefined;
	return {
		cutoff: raw,
		lastUserIndex,
		lastUserBeforeCutoff: lastUserIndex >= 0 && lastUserIndex < raw,
		keptTokens,
		foldedTokens,
	};
}

function digestMessage(digest: string): GovernedMessage {
	return {
		role: "custom",
		customType: "context-fold",
		content: digest,
		display: false,
		timestamp: 0,
	};
}

const isSupersedableReminder = (message: GovernedMessage | undefined): boolean =>
	message?.role === "custom" &&
	message.customType === "reminders" &&
	message.display !== true &&
	!(message.details && typeof message.details === "object" && "reminderDelivery" in (message.details as Record<string, unknown>));

/** Prune only hidden ambient reminder steers in the original folded tail; manual reminders and appended steers remain stable. */
export function pruneFoldedTailReminders(tail: readonly GovernedMessage[], cutoff: number, foldEnd?: number): GovernedMessage[] {
	if (foldEnd === undefined) return [...tail];
	const end = Math.max(0, Math.min(tail.length, foldEnd - cutoff));
	let latest = -1;
	for (let i = 0; i < end; i++) {
		if (isSupersedableReminder(tail[i])) latest = i;
	}
	return tail.filter((message, i) => i >= end || i === latest || !isSupersedableReminder(message));
}

/**
 * Apply a stored fold to a message list. Returns undefined when the cutoff
 * message can no longer be found (branch rewrite/fork), so the caller can
 * fold from the new history instead of guessing.
 */
export function applyFold(messages: readonly GovernedMessage[], fold: FoldState): GovernedMessage[] | undefined {
	const cutoff = fold.cutoffIndex;
	if (cutoff === undefined || cutoff < 1 || cutoff >= messages.length ||
		messageKey(messages[cutoff]) !== fold.cutoffKey || prefixKey(messages, cutoff) !== fold.prefixKey) return undefined;
	const view: GovernedMessage[] = [digestMessage(fold.digest)];
	if (fold.lastUserKey) {
		const lastUser = fold.lastUserIndex;
		if (lastUser === undefined || lastUser >= cutoff || messageKey(messages[lastUser]) !== fold.lastUserKey) return undefined;
		view.push(messages[lastUser]!);
	}
	view.push(...pruneFoldedTailReminders(messages.slice(cutoff), cutoff, fold.foldedTailEnd));
	return view;
}

/** Create a fold from the current history, or return undefined when it is already small enough. */
export function createFold(messages: readonly GovernedMessage[], options: FoldOptions): FoldResult | undefined {
	const total = estimateMessagesTokens(messages);
	if (total <= options.budgetTokens) return undefined;
	const choice = chooseCutoff(messages, Math.max(1, options.keepRecentTokens));
	if (!choice) return undefined;
	const digest = buildDigest(messages.slice(0, choice.cutoff), {
		digestTokens: options.digestTokens,
		excludeIndex: choice.lastUserBeforeCutoff ? choice.lastUserIndex : undefined,
		lastUserIndex: choice.lastUserBeforeCutoff ? choice.lastUserIndex : undefined,
	});
	const cutoffMessage = messages[choice.cutoff]!;
	const lastUserMessage = choice.lastUserBeforeCutoff ? messages[choice.lastUserIndex] : undefined;
	const digestTokens = Math.ceil(digest.length / 4);
	// A last user message before the cutoff is kept verbatim, so its tokens are
	// not part of the folded region even though they sit before the boundary.
	const lastUserTokens = lastUserMessage ? estimateMessageTokens(lastUserMessage) : 0;
	const foldedTokens = Math.max(0, choice.foldedTokens - lastUserTokens);
	if (foldedTokens <= digestTokens) {
		// A single oversized turn can swallow the entire tail allowance. Try
		// the next complete turn before giving up, never an orphan result.
		const next = messages.findIndex((message, index) => index > choice.cutoff && isSafeCutPoint(message));
		if (next < 0) return undefined;
		const smaller = estimateMessagesTokens(messages.slice(next));
		if (!smaller || smaller >= options.keepRecentTokens) return undefined;
		return createFold(messages, { ...options, keepRecentTokens: smaller });
	}
	if (foldedTokens < (options.minFoldTokens ?? 0)) return undefined;
	const keptTokens = Math.max(0, total - foldedTokens) + digestTokens;
	const fold: FoldState = {
		version: 1,
		digest,
		cutoffKey: messageKey(cutoffMessage),
		prefixKey: prefixKey(messages, choice.cutoff),
		cutoffIndex: choice.cutoff,
		foldedTailEnd: messages.length,
		...(lastUserMessage ? { lastUserKey: messageKey(lastUserMessage), lastUserIndex: choice.lastUserIndex } : {}),
		foldedTokens,
		keptTokens,
		budget: options.budgetTokens,
	};
	const keptTail = pruneFoldedTailReminders(messages.slice(choice.cutoff), choice.cutoff, fold.foldedTailEnd);
	const view: GovernedMessage[] = [digestMessage(digest), ...(lastUserMessage ? [lastUserMessage] : []), ...keptTail];
	return { messages: view, fold, created: true };
}

/** Cap a single text while retaining both ends; the marker should name the full-output path. */
/**
 * A file read over its budget keeps whole lines from the top and names the line to continue from. A cut out of the
 * middle leaves the offsets to guess, and a model that has to guess pages the file with shell commands instead.
 * Not capped when no line ends inside the budget: the caller cuts such a read like any other text.
 */
export function capReadText(text: string, maxChars: number, firstLine = 1): TextCapResult {
	const whole = { text, capped: false, originalChars: text.length, keptChars: text.length };
	if (!Number.isFinite(maxChars) || maxChars < 200 || text.length <= maxChars) return whole;
	const own = /\n\n\[(?:Showing lines \d+-\d+ of (\d+)|(\d+) more lines in file)[^\]\n]*\]\s*$/.exec(text);
	const body = own ? text.slice(0, own.index) : text;
	if (body.length <= maxChars) return whole;
	const cut = body.lastIndexOf("\n", maxChars);
	if (cut <= 0) return whole;
	const kept = body.slice(0, cut);
	const last = firstLine + kept.split("\n").length - 1;
	const total = own?.[1] ? Number(own[1]) : firstLine - 1 + body.split("\n").length + (own?.[2] ? Number(own[2]) : 0);
	const capped = `${kept}\n\n[Showing lines ${firstLine}-${last} of ${total}; the rest of this read was left out to keep the context small. Use offset=${last + 1} to continue.]`;
	if (capped.length >= text.length) return whole;
	return { text: capped, capped: true, originalChars: text.length, keptChars: capped.length };
}

export function capText(text: string, maxChars: number, marker: string): TextCapResult {
	if (!Number.isFinite(maxChars) || maxChars < 200 || text.length <= maxChars) {
		return { text, capped: false, originalChars: text.length, keptChars: text.length };
	}
	const budget = Math.max(120, maxChars - marker.length);
	const head = Math.max(60, Math.floor(budget * 0.62));
	const tail = Math.max(60, budget - head);
	const capped = `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
	return { text: capped, capped: true, originalChars: text.length, keptChars: capped.length };
}

