/** The memory_search and memory_status tools, with the built-in search used without qmd. */
import { StringEnum, Type } from "@yunuspi/ai";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { getSnapshotMode } from "./context.ts";
import { getExitSummaryTimeoutMs, isExitSummaryEnabled } from "./exit-summary.ts";
import { formatHits, memorySearchFiles, searchMemory, type Reranker } from "./local-search.ts";
import { textResult } from "./preview.ts";
import {
	checkCollection, clampSearchLimit, detectQmd, ensureQmdEmbed, getQmdSearchTimeoutMs, getQmdUpdateMode, isQmdAvailable,
	lastMemoryRecallError, needsEmbeddings, probeEmbeddings, qmdInstallInstructions, qmdResultPath, qmdResultText,
	runQmdSearch, setupQmdCollection, type QmdSearchResult, type SearchMode,
} from "./qmd.ts";
import { ensureDirs, getMemoryInventory, paths, projectDailyDir, projectMemoryFile } from "./store.ts";

interface SearchParams { query: string; mode?: SearchMode; limit?: number; scope?: string }

/** Built-in BM25 memory search with optional local Needle3 reranking. */
async function builtinMemorySearch(params: SearchParams, note?: string) {
	const mode = params.mode ?? "keyword";
	const files = await memorySearchFiles({ memory: paths.memory, scratchpad: paths.scratchpad, project: projectMemoryFile(), projectDaily: projectDailyDir(), dailyRoot: paths.daily }, params.scope === "all" ? "all" : "project");
	let semanticNote = "";
	// Semantic modes were asked for explicitly, so the local model may be
	// started; results never wait more than a few seconds for it.
	const rerank: Reranker = async (query, candidates) => {
		const needle = await import("../lib/needle-runtime.ts");
		const { needlePolicy } = await import("../lib/needle-policy.ts");
		if (!needlePolicy().enabled) { semanticNote = "Semantic reranking is disabled (PI_NEEDLE); keyword order shown."; return undefined; }
		const ready = () => ["healthy", "degraded"].includes(needle.needleHealth().state);
		if (!ready()) {
			needle.needleWarmup();
			const until = Date.now() + 2500;
			while (Date.now() < until && !ready()) await new Promise((r) => setTimeout(r, 100));
		}
		if (!ready()) { semanticNote = "The local semantic model is still warming; keyword order shown. Retry for semantic order."; return undefined; }
		const ranked = await needle.needleRank({ query, candidates, topK: candidates.length });
		return ranked.ok ? ranked.value.ranked.map((r) => r.id) : undefined;
	};
	const found = await searchMemory(files, params.query, { limit: clampSearchLimit(params.limit), mode, rerank });
	const header = [note, found.reranked ? "Reranked with the local Needle3 model." : semanticNote].filter(Boolean).join(" ");
	const base = { engine: "builtin", mode, query: params.query };
	const scope = params.scope ?? "project";
	if (!found.results.length) {
		return textResult(`No results found for "${params.query}" (built-in ${mode} search over ${found.files} memory files).${header ? " " + header : ""} Try other words, or scope:"all" for other projects.`,
			{ ...base, count: 0, files: found.files, scope });
	}
	return textResult(`${header ? header + "\n\n" : ""}${formatHits(found.results)}`,
		{ ...base, count: found.results.length, files: found.files, blocks: found.blocks, reranked: found.reranked, truncated: found.truncated, scope });
}

function formatQmdHit(r: QmdSearchResult, index: number): string {
	const parts = [`### Result ${index + 1}`];
	const filePath = qmdResultPath(r);
	if (filePath) parts.push(`**File:** ${filePath}`);
	if (r.score != null) parts.push(`**Score:** ${r.score}`);
	const text = qmdResultText(r);
	if (text) parts.push(`\n${text}`);
	return parts.join("\n");
}

async function qmdMemorySearch(params: SearchParams) {
	const mode = params.mode ?? "keyword";
	const { results, stderr } = await runQmdSearch(mode, params.query, clampSearchLimit(params.limit));
	const needsEmbed = needsEmbeddings(stderr);
	// Self-heal: any "need embeddings" warning (even with partial results) starts a background embed.
	const embedStarted = needsEmbed ? ensureQmdEmbed() : false;
	const details = { mode, query: params.query, count: results.length };
	if (results.length > 0) return textResult(results.map(formatQmdHit).join("\n\n---\n\n"), { ...details, needsEmbed });
	const none = `No results found for "${params.query}" (mode: ${mode}).`;
	if (!needsEmbed || (mode !== "semantic" && mode !== "deep")) return textResult(none, { ...details, needsEmbed });
	return textResult(
		[
			none,
			"",
			"qmd reports missing vector embeddings for one or more documents.",
			...(embedStarted
				? [
						"Embedding has been started in the background — retry the search shortly.",
						"(The very first embed may take longer while the embedding model downloads.)",
					]
				: ["Run this once, then retry:", "  qmd embed"]),
		].join("\n"),
		{ ...details, needsEmbed: true, embedStarted },
	);
}

function registerSearch(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_search",
		label: "Memory Search",
		description:
			"Search memory across sessions (MEMORY.md, SCRATCHPAD.md, this project's memory and daily logs; scope:'all' adds other projects' logs).\n" +
			"Modes:\n" +
			"- 'keyword' (default, ~30ms): Fast BM25 search. Best for specific terms, dates, names, #tags, [[links]]; tolerates typos.\n" +
			"- 'semantic' (~2s): Meaning-based search. Finds related concepts even with different wording.\n" +
			"- 'deep' (~10s): Hybrid search with reranking. Use when other modes don't find what you need.\n" +
			"Works without qmd: a built-in BM25 index with local Needle3 reranking serves every mode when qmd is missing.\n" +
			"If semantic/deep warns about missing embeddings, embedding starts automatically in the background — retry shortly.\n" +
			"If the first search doesn't find what you need, try rephrasing or switching modes. " +
			"Keyword mode is best for specific terms; semantic mode finds related concepts even with different wording.",
		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
			mode: Type.Optional(
				StringEnum(["keyword", "semantic", "deep"] as const, {
					description: "Search mode. Default: 'keyword'.",
				}),
			),
			limit: Type.Optional(
				Type.Number({ description: "Max results (default: 5)" }),
			),
			scope: Type.Optional(
				StringEnum(["project", "all"] as const, {
					description: "project (default): global memory, this project's memory and daily logs. all: every project's daily logs too (built-in search).",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			// Re-checked on demand in case qmd was installed after session start.
			const available = isQmdAvailable() || (await detectQmd());
			// Built-in search needs no binary: used when qmd is missing, when
			// PI_MEMORY_SEARCH=builtin, and for cross-project scope.
			if (!available || process.env.PI_MEMORY_SEARCH === "builtin" || params.scope === "all") {
				return builtinMemorySearch(params, available ? undefined : "Built-in search (qmd is not installed; it adds embedding search).");
			}
			if (!(await checkCollection("pi-memory")) && !(await setupQmdCollection())) {
				return builtinMemorySearch(params, "The qmd pi-memory collection could not be set up; built-in search used.");
			}
			try {
				return await qmdMemorySearch(params);
			} catch (err) {
				// A broken qmd install must not make memory unsearchable.
				return builtinMemorySearch(params, `qmd failed (${(err instanceof Error ? err.message : String(err)).slice(0, 120)}); built-in search used.`);
			}
		},
	});
}

const mark = (ok: boolean) => (ok ? "✓" : "✗");

function embeddingLines(embeddings: "ready" | "missing" | "unknown"): string[] {
	const symbol = embeddings === "ready" ? "✓" : embeddings === "missing" ? "⚠" : "?";
	const lines = [`- Embeddings (semantic/deep): ${symbol} ${embeddings}`];
	if (embeddings === "missing") {
		lines.push(ensureQmdEmbed()
			? "  - Embedding started in the background — re-run memory_status to confirm."
			: "  - Run `qmd embed` once to enable semantic/deep search.");
	} else if (embeddings === "unknown") {
		lines.push("  - Could not verify within the probe timeout; run a semantic search to confirm.");
	}
	return lines;
}

function registerStatus(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_status",
		label: "Memory Status",
		description:
			"Report the health of the memory system: where files live, what's stored, " +
			"whether qmd search is available, whether the pi-memory collection exists, " +
			"whether embeddings are ready, and the active configuration. " +
			"Use this when search behaves unexpectedly or to confirm setup.",
		parameters: Type.Object({}),
		async execute() {
			ensureDirs();
			const inv = getMemoryInventory();
			const qmdOk = isQmdAvailable() || (await detectQmd());
			const collectionOk = qmdOk && (await checkCollection("pi-memory"));
			const embeddings = collectionOk ? await probeEmbeddings() : "n/a";

			const lines: string[] = [
				"# Memory status",
				"",
				`- Memory dir: ${inv.dir}`,
				`- MEMORY.md: ${inv.longTermChars} chars`,
				`- Scratchpad: ${inv.scratchpadOpen} open / ${inv.scratchpadTotal} total`,
				`- Daily logs: ${inv.dailyCount}${inv.latestDaily ? ` (latest ${inv.latestDaily})` : ""}`,
				"",
				"## Search (qmd)",
				`- qmd available: ${mark(qmdOk)}`,
			];
			if (!qmdOk) {
				lines.push("", qmdInstallInstructions());
			} else {
				lines.push(`- Collection \`pi-memory\`: ${mark(collectionOk)}`);
				if (embeddings !== "n/a") lines.push(...embeddingLines(embeddings));
				else lines.push("  - Run a `memory_search` (auto-creates it) or `qmd collection add` manually.");
			}

			const recallError = lastMemoryRecallError();
			if (recallError) {
				lines.push(
					`- Last recall error: ${recallError.reason} (${new Date(recallError.at).toISOString()})`,
					"  - Recall failures inject nothing; empty results below may mean degraded search, not absent memories.",
				);
			}

			lines.push(
				"",
				"## Configuration",
				`- PI_MEMORY_SNAPSHOT: ${getSnapshotMode()}`,
				`- PI_MEMORY_QMD_UPDATE: ${getQmdUpdateMode()}`,
				`- PI_MEMORY_QMD_SEARCH_TIMEOUT_MS: ${getQmdSearchTimeoutMs()}`,
				`- PI_MEMORY_DIR: ${process.env.PI_MEMORY_DIR ? "set" : "default"}`,
				`- PI_MEMORY_EXIT_SUMMARY: ${isExitSummaryEnabled() ? "enabled" : "disabled"}`,
				`- PI_MEMORY_EXIT_SUMMARY_TIMEOUT_MS: ${getExitSummaryTimeoutMs()}`,
			);

			return textResult(lines.join("\n"), {
				...inv,
				qmd: qmdOk,
				collection: collectionOk,
				embeddings,
				...(recallError ? { recallError } : {}),
				snapshotMode: getSnapshotMode(),
				qmdUpdateMode: getQmdUpdateMode(),
			});
		},
	});
}

export function registerSearchTools(pi: ExtensionAPI) {
	registerSearch(pi);
	registerStatus(pi);
}
