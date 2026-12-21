/**
 * Cached prefix-replay compaction across all four provider wire formats.
 *
 * Standard compaction serializes history into a standalone cold prompt (0% prompt cache hit).
 * Instead, keep the exact last eligible provider request payload in memory and append a
 * concise checkpoint summary instruction byte-for-byte on top of the cached prefix, turning
 * compaction into a high-cache-hit reply across:
 *   - openai-completions (DeepSeek, OpenAI, Kimi, MiniMax, xAI, Mistral, OpenRouter DeepSeek/Mistral)
 *   - anthropic-messages
 *   - openai-responses / azure-openai-responses / openai-codex-responses
 *   - google-generative-ai / google-vertex
 *
 * Returns undefined on any ineligibility (`overflow`, `context_edit`, anchor mismatch, tool call,
 * invalid headings, abort, or `PI_CACHED_COMPACTION=off`) to fall back cleanly to standard compaction.
 */
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { textOf } from "./lib/basics.ts";
import { getHarnessConfigValue } from "./lib/harness-config.ts";

const TIMEOUT_MS = 120_000;
const BASE_COMPACT_TOKENS = 6144;
const REASONING_COMPACT_TOKENS = 12288;
const MIN_COMPACT_ANSWER = 2048;
const MIN_THINKING_BUDGET = 1024;
const MAX_RECAP_CHARS = 48_000;

const CACHED_OPENAI_COMPAT_PROVIDERS = new Set(["deepseek", "openai", "kimi-coding", "minimax", "xai", "mistral"]);

function isDeepSeekModel(model: any): boolean {
	const id = String(model?.id ?? "").toLowerCase();
	const provider = String(model?.provider ?? "").toLowerCase();
	return provider === "deepseek" || id.includes("deepseek");
}

function isCachedOpenRouter(model: any): boolean {
	if (model?.provider !== "openrouter") return false;
	const id = String(model?.id ?? "").toLowerCase();
	return id.includes("deepseek") || id.includes("mistral");
}

function forcesToolCall(p: any): boolean {
	const tc = p?.tool_choice;
	if (typeof tc === "string") return tc === "required" || tc === "any";
	if (tc && typeof tc === "object") return tc.type !== "auto" && tc.type !== "none";
	const mode = p?.config?.toolConfig?.functionCallingConfig?.mode;
	return mode === "ANY";
}

export function isReplayablePayload(model: any, p: any): boolean {
	if (!model || !p || typeof p !== "object" || forcesToolCall(p)) return false;
	switch (model.api) {
		case "openai-completions":
			return (CACHED_OPENAI_COMPAT_PROVIDERS.has(model.provider) || isCachedOpenRouter(model) || isDeepSeekModel(model)) &&
				p.model === model.id && Array.isArray(p.messages) && p.messages.length > 1 &&
				p.messages[0]?.role === "system" && p.stream === true;
		case "anthropic-messages":
			return p.model === model.id && Array.isArray(p.messages) && p.messages.length > 0 && p.stream === true;
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses":
			return !p.previous_response_id && p.model === model.id && Array.isArray(p.input) && p.input.length > 0 && p.stream === true;
		case "google-generative-ai":
		case "google-vertex":
			return (!p.model || p.model === model.id) && Array.isArray(p.contents) && p.contents.length > 0;
		default:
			return false;
	}
}

export function replayLimitFor(model: any): number {
	const target = model?.reasoning ? REASONING_COMPACT_TOKENS : BASE_COMPACT_TOKENS;
	const cap = Number(model?.maxTokens);
	return Number.isFinite(cap) && cap > 0 ? Math.min(cap, target) : target;
}

/** Build a provider-native replay payload that keeps the cached prefix byte-identical. */
export function buildReplayPayload(model: any, payload: any, instruction: string, limit: number, freshPayload?: any): any {
	switch (model?.api) {
		case "openai-completions": {
			const tokenField = "max_completion_tokens" in payload ? "max_completion_tokens" : "max_tokens";
			// Keep tools and tool_choice byte-identical so KV cache prefix stays warm.
			return {
				...payload,
				[tokenField]: limit,
				messages: [...payload.messages, { role: "user", content: instruction }],
			};
		}
		case "anthropic-messages": {
			const thinking = payload.thinking;
			const thinkingBudget = thinking?.type === "enabled" && typeof thinking.budget_tokens === "number" ? thinking.budget_tokens : 0;
			const desired = thinkingBudget > 0 ? Math.max(limit, thinkingBudget + MIN_COMPACT_ANSWER) : limit;
			const capped = Number(model?.maxTokens) > 0 ? Math.min(Number(model.maxTokens), desired) : desired;
			const msgs = [...payload.messages];
			const tail = msgs[msgs.length - 1];
			if (tail?.role === "user") {
				const content = Array.isArray(tail.content)
					? [...tail.content, { type: "text", text: instruction }]
					: [{ type: "text", text: String(tail.content ?? "") }, { type: "text", text: instruction }];
				msgs[msgs.length - 1] = { ...tail, content };
			} else {
				msgs.push({ role: "user", content: [{ type: "text", text: instruction }] });
			}
			const next: any = { ...payload, max_tokens: capped, messages: msgs };
			if (thinkingBudget > 0 && capped - thinkingBudget < MIN_COMPACT_ANSWER) {
				const shrunk = capped - MIN_COMPACT_ANSWER;
				if (shrunk >= MIN_THINKING_BUDGET) next.thinking = { ...thinking, budget_tokens: shrunk };
				else delete next.thinking;
			}
			return next;
		}
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses": {
			const next: any = { ...payload, input: [...payload.input, { role: "user", content: instruction }] };
			if (model?.api !== "openai-codex-responses" && model?.compat?.supportsMaxOutputTokens !== false) {
				next.max_output_tokens = limit;
			}
			return next;
		}
		case "google-generative-ai":
		case "google-vertex": {
			const contents = [...payload.contents];
			const tail = contents[contents.length - 1];
			if (tail?.role === "user" && Array.isArray(tail.parts)) {
				contents[contents.length - 1] = { ...tail, parts: [...tail.parts, { text: instruction }] };
			} else {
				contents.push({ role: "user", parts: [{ text: instruction }] });
			}
			const thinkingConfig = payload.config?.thinkingConfig;
			const thinkingBudget = typeof thinkingConfig?.thinkingBudget === "number" && thinkingConfig.thinkingBudget > 0
				? thinkingConfig.thinkingBudget : 0;
			const desired = thinkingBudget > 0 ? Math.max(limit, thinkingBudget + MIN_COMPACT_ANSWER) : limit;
			const capped = Number(model?.maxTokens) > 0 ? Math.min(Number(model.maxTokens), desired) : desired;
			const config: any = payload.config ? { ...payload.config, maxOutputTokens: capped } : { maxOutputTokens: capped };
			// Replace or remove any stale abortSignal carried over from the earlier turn.
			if (freshPayload?.config?.abortSignal) {
				config.abortSignal = freshPayload.config.abortSignal;
			} else {
				delete config.abortSignal;
			}
			if (thinkingBudget > 0 && capped - thinkingBudget < MIN_COMPACT_ANSWER) {
				const shrunk = capped - MIN_COMPACT_ANSWER;
				if (shrunk >= MIN_THINKING_BUDGET) {
					config.thinkingConfig = { ...thinkingConfig, thinkingBudget: shrunk };
				} else {
					delete config.thinkingConfig;
				}
			}
			return { ...payload, config, contents };
		}
		default:
			return payload;
	}
}

function compactToolText(text: string, tight = false): string {
	const edge = tight ? 350 : 1000;
	if (text.length <= (tight ? 800 : 2400)) return text;
	const splits = (i: number) => /[\uD800-\uDBFF]/.test(text[i - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[i] ?? "");
	const headEnd = edge + (splits(edge) ? 1 : 0);
	const tailStart = text.length - edge - (splits(text.length - edge) ? 1 : 0);
	const omitted = tailStart - headEnd;
	return omitted > 120
		? `${text.slice(0, headEnd)}\n[...omitted ${omitted} chars from toolResult for cached recap...]\n${text.slice(tailStart)}`
		: text;
}

export function unreplayedRecap(
	entries: any[],
	fromIndex: number,
	toIndex: number,
	maxRecapChars = MAX_RECAP_CHARS,
): string | undefined {
	const build = (compactTools: boolean | "tight"): string | undefined => {
		const lines: string[] = [];
		let total = 0;
		for (let i = fromIndex; i < toIndex; i++) {
			const m = entries[i]?.type === "message" ? entries[i].message : undefined;
			if (!m) continue;
			const trimTool = compactTools && m.role === "toolResult" && !m.isError;
			const parts: string[] = [];
			if (typeof m.content === "string" && m.content.trim()) {
				const raw = m.content.trim();
				parts.push(trimTool ? compactToolText(raw, compactTools === "tight") : raw);
			} else if (Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
						const raw = b.text.trim();
						parts.push(trimTool ? compactToolText(raw, compactTools === "tight") : raw);
					} else if (b?.type === "toolCall" && b.name) {
						const rawArgs = JSON.stringify(b.arguments ?? {});
						const argLimit = compactTools === "tight" ? 120 : 300;
						const shown = rawArgs.length > argLimit ? `${rawArgs.slice(0, argLimit)}…[omitted ${rawArgs.length - argLimit} chars]` : rawArgs;
						parts.push(`[toolCall ${b.name}: ${shown}]`);
					}
				}
			}
			if (!parts.length) continue;
			const label = m.role === "toolResult" && m.toolName ? `toolResult(${m.toolName})` : String(m.role ?? "message");
			const chunk = `${label}: ${parts.join("\n")}`;
			total += (lines.length ? 2 : 0) + chunk.length;
			if (total > maxRecapChars) return undefined;
			lines.push(chunk);
		}
		return lines.length ? lines.join("\n\n") : undefined;
	};
	return build(false) ?? build(true) ?? build("tight");
}

const COMPACT_INSTRUCTION = `Stop working on the task for this one reply. Do not call tools and do not continue the conversation. Write a compact checkpoint summary of everything above that replaces any earlier summary. Another model will continue the work from this summary and the most recent messages, without access to the rest.

Reply with the summary only, in this exact format:

## Goal
[The user's current request and any active goal, quoted word for word when short. Add earlier requests that still apply.]

## Constraints & Preferences
- [Requirements, limits and preferences the user stated, or "(none)"]

## Progress
### Done
- [x] [Completed work, with file paths]

### In Progress
- [ ] [Current work]

### Blocked
- [What prevents progress, or "(none)"]

## Key Decisions
- **[Decision]**: [Reason]

## Next Steps
1. [What to do next, in order]

## Critical Context
- [Exact paths, names, commands, error messages, check results and data needed to continue, or "(none)"]

State only what the conversation shows. Mark unverified results as unverified. Consolidate superseded steps and earlier summaries into the current state. Keep the whole summary to 350 words (about 3,200 characters) or fewer. Skip repeated logs and inventories of read or modified files, which the harness adds separately; never include or copy <read-files> or <modified-files> tags.`;

type TrackedFiles = { readFiles: string[]; modifiedFiles: string[] };

export function carryFileLists(fileOps: any, entries: any[]): TrackedFiles {
	const last = entries.filter((e) => e?.type === "compaction").at(-1);
	const saved = last?.fromHook && last.details?.yunuspiCompact ? last.details : undefined;
	const list = (value: unknown) => Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
	const modified = new Set(list(saved?.modifiedFiles));
	for (const p of [...(fileOps?.edited ?? []), ...(fileOps?.written ?? [])]) { modified.delete(p); modified.add(p); }
	const read = new Set(list(saved?.readFiles));
	for (const p of fileOps?.read ?? []) { read.delete(p); read.add(p); }
	return { readFiles: [...read].filter((p) => !modified.has(p) && !/^\/tmp\//.test(p)).slice(-30), modifiedFiles: [...modified] };
}

export function stripEchoedFileTags(text: string): string {
	return text.replace(/\n*<(?:read|modified)-files>[\s\S]*?<\/(?:read|modified)-files>/g, "").trimEnd();
}

function formatTrackedFileTags({ readFiles, modifiedFiles }: TrackedFiles): string {
	const tag = (name: string, files: string[]) => files.length ? `\n\n<${name}>\n${[...files].sort().join("\n")}\n</${name}>` : "";
	return tag("read-files", readFiles) + tag("modified-files", modifiedFiles);
}

const REQUIRED_HEADINGS = ["Goal", "Constraints & Preferences", "Progress", "Key Decisions", "Next Steps", "Critical Context"];

export function validateSummaryStructure(text: string): { ok: true; startIndex: number } | { ok: false; headingCount: number } {
	const check = (hs: RegExpMatchArray[]) => hs.length === REQUIRED_HEADINGS.length && hs.every((m, i) =>
		m[1].trim().replace(/[\s:;,.!?]+$/g, "").toLowerCase() === REQUIRED_HEADINGS[i].toLowerCase() &&
		text.slice(m.index! + m[0].length, hs[i + 1]?.index ?? text.length).trim().length > 0,
	);
	let headings = [...text.matchAll(/^## (?!#)\s*\*{0,2}([^\r\n]*?)\*{0,2}\s*$/gm)];
	if (check(headings)) return { ok: true, startIndex: headings[0].index! };
	const h3 = [...text.matchAll(/^### (?!#)\s*\*{0,2}([^\r\n]*?)\*{0,2}\s*$/gm)];
	if (check(h3)) return { ok: true, startIndex: h3[0].index! };
	return { ok: false, headingCount: headings.length };
}

export default function cachedCompactionExtension(pi: ExtensionAPI) {
	const isEnabled = () => {
		try { return getHarnessConfigValue<boolean>("context.cached_compaction") !== false; }
		catch { return (process.env.PI_CACHED_COMPACTION ?? "").toLowerCase() !== "off"; }
	};

	let contextLeaf: string | null | undefined;
	let last: { contextLeaf?: string | null; provider: string; api: string; payload: any; id: string; baseUrl: string } | undefined;
	let compacting = false;
	const reset = () => { last = undefined; contextLeaf = undefined; compacting = false; };

	pi.on("agent_start", () => { compacting = false; });
	pi.on("context", (_ev, ctx) => { contextLeaf = ctx?.sessionManager?.getLeafId?.(); });
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (compacting || !isEnabled()) return;
		const p = payload as any;
		last = ctx?.model && isReplayablePayload(ctx.model, p)
			? { contextLeaf, provider: ctx.model.provider, api: ctx.model.api, payload: p, baseUrl: ctx.model.baseUrl, id: ctx.model.id }
			: undefined;
	});
	for (const event of ["session_start", "session_tree", "model_select", "session_compact", "session_compact_failed"] as const) {
		pi.on(event as any, reset);
	}

	pi.on("session_before_compact", async (event: any, ctx: any) => {
		if (!isEnabled()) return;
		const request = last;
		if (event.signal?.aborted) { compacting = false; return; }
		compacting = true;
		try {
			const model = ctx?.model;
			if (!request || !model || event.reason === "overflow" ||
				model.provider !== request.provider || model.api !== request.api ||
				model.baseUrl !== request.baseUrl || model.id !== request.id ||
				(request.payload.model !== undefined && request.payload.model !== model.id)) return;

			const { preparation, branchEntries, customInstructions, signal } = event;
			if (!preparation || !Array.isArray(branchEntries)) return;
			const editIndex = branchEntries.findLastIndex((entry: any) => entry?.type === "context_edit");
			if (editIndex >= 0 && (!request.contextLeaf || branchEntries.findIndex((entry: any) => entry?.id === request.contextLeaf) < editIndex)) return;

			const kept = branchEntries.findIndex((e: any) => e?.id === preparation.firstKeptEntryId);
			const reply = branchEntries.findLastIndex((e: any) => e?.type === "message" && e.message?.role === "assistant");
			if (kept < 0) return;

			let recap = "";
			if (reply < kept) {
				if (reply < 0) return;
				const maxRecapChars = model.contextWindow ? Math.min(MAX_RECAP_CHARS, Math.max(12_000, Math.floor(model.contextWindow * 0.25))) : MAX_RECAP_CHARS;
				const extracted = unreplayedRecap(branchEntries, reply, kept, maxRecapChars);
				if (!extracted) return;
				recap = `\n\nMost recent turn(s) after the cached prefix (include in your summary):\n${extracted}`;
			}

			const instruction = `${COMPACT_INSTRUCTION}${recap}${customInstructions ? `\n\nAdditional focus: ${customInstructions}` : ""}`;
			const limit = replayLimitFor(model);
			if (typeof ctx?.modelRegistry?.completeSimple !== "function") return;
			let replayed = false;
			const combinedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
			const response = await ctx.modelRegistry.completeSimple(
				model,
				{ messages: [{ role: "user", content: instruction, timestamp: Date.now() }] } as any,
				{
					signal: combinedSignal,
					maxRetries: 0,
					maxTokens: limit,
					sessionId: request.payload.session_id ?? request.payload.prompt_cache_key ?? ctx?.sessionManager?.getSessionId?.(),
					onPayload: (freshPayload: any) => {
						replayed = true;
						return buildReplayPayload(model, request.payload, instruction, limit, freshPayload);
					},
				} as any,
			);
			const text = textOf(response?.content).trim();
			const structure = validateSummaryStructure(text);
			const hasToolCall = Array.isArray(response?.content) && response.content.some((part: any) => part?.type === "toolCall");
			if (signal?.aborted || !replayed || response?.stopReason !== "stop" || hasToolCall || !structure.ok) {
				if (!signal?.aborted) {
					const reason = !replayed ? "not_replayed" : response?.stopReason !== "stop" ? `stop_${response?.stopReason}` : hasToolCall ? "tool_call" : `headings_${structure.ok ? 6 : structure.headingCount}`;
					pi.appendEntry?.("yunuspi-compact-fallback", { reason, stopReason: response?.stopReason, outputTokens: response?.usage?.output ?? 0, model: `${model.provider}/${model.id}` });
				}
				return;
			}
			const files = carryFileLists(preparation.fileOps, branchEntries);
			return {
				compaction: {
					summary: stripEchoedFileTags(text.slice(structure.startIndex)) + formatTrackedFileTags(files),
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: { ...files, yunuspiCompact: 1 },
					usage: response.usage,
				},
			};
		} catch (err: any) {
			if (!event.signal?.aborted) {
				pi.appendEntry?.("yunuspi-compact-fallback", { reason: "error", error: String(err?.message ?? err).slice(0, 200), model: `${ctx?.model?.provider}/${ctx?.model?.id}` });
			}
		} finally {
			compacting = false;
		}
	});
}
