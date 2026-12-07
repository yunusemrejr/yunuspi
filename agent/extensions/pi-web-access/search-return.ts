import type { ExtractedContent } from "./extract.ts";
import { publishFetched, startBackgroundFetch } from "./page-fetch.ts";
import type { SearchResult } from "./perplexity.ts";
import { getSummaryGenerationDeadlineMs } from "./search-config.ts";
import { generateId, storeResult, type QueryResultData, type StoredSearchData } from "./storage.ts";
import { buildDeterministicSummary, generateSummaryDraft, type SummaryGenerationContext, type SummaryMeta } from "./summary-review.ts";
import { textResult, type ToolReturn, type WebEnv } from "./tool-support.ts";
import type { WebUsageOptions } from "./web-usage.ts";

export type SummaryWorkflow = "summary-review" | "auto-summary";

export interface SearchReturnOptions extends WebUsageOptions {
	queryList: string[];
	results: QueryResultData[];
	urls: string[];
	includeContent: boolean;
	inlineContent?: ExtractedContent[];
	curated?: boolean;
	curatedFrom?: number;
	workflow?: SummaryWorkflow;
	approvedSummary?: string;
	summaryMeta?: SummaryMeta;
	proxy?: string;
}

export const uniqueUrls = (results: QueryResultData[]): string[] =>
	[...new Set(results.flatMap((result) => result.results.map((source) => source.url)))];

/** The results at `indices`, in that order, with their distinct source URLs. */
export function selectResults(indices: Iterable<number>, byIndex: Map<number, QueryResultData>) {
	const results = [...indices].flatMap((index) => byIndex.get(index) ?? []);
	return { results, urls: uniqueUrls(results) };
}

function formatSearchSummary(results: SearchResult[], answer: string): string {
	if (results.length === 0) {
		return answer ? `${answer}\n\n---\n\n**Sources:**\nNo sources returned.` : "No matches returned for this query/provider; coverage is incomplete. Try a distinct query or appropriate independent source.";
	}
	let output = answer ? `${answer}\n\n---\n\n**Sources:**\n` : "";
	output += results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n\n");
	return output;
}

function formatQueryHeader(query: string, provider: string | undefined, duplicateQueries: Set<string>): string {
	const suffix = duplicateQueries.has(query) && provider ? ` (${provider})` : "";
	return `## Query: "${query}"${suffix}\n\n`;
}

function hasFullInlineCoverage(urls: string[], inlineContent: ExtractedContent[] | undefined): boolean {
	if (!inlineContent || inlineContent.length === 0) return false;
	const coveredUrls = new Set(inlineContent.map(c => c.url));
	return urls.every(url => coveredUrls.has(url));
}

function normalizeSummaryMeta(meta: SummaryMeta | undefined, summaryText: string): SummaryMeta {
	const estimate = Math.ceil(summaryText.trim().length / 4);
	if (!meta) return { model: null, durationMs: 0, tokenEstimate: estimate, fallbackUsed: false, edited: false };
	return {
		model: meta.model,
		durationMs: Number.isFinite(meta.durationMs) && meta.durationMs >= 0 ? meta.durationMs : 0,
		tokenEstimate: Number.isFinite(meta.tokenEstimate) && meta.tokenEstimate >= 0 ? meta.tokenEstimate : estimate,
		fallbackUsed: meta.fallbackUsed === true,
		fallbackReason: meta.fallbackReason,
		phase: meta.phase,
		edited: meta.edited === true,
	};
}

export function buildCurationCancelledReturn(
	reason: "user" | "stale",
	partial?: {
		queries?: QueryResultData[];
		queryCount?: number;
		browserConnected?: boolean;
		lastHeartbeatAgeMs?: number | null;
		curatorUrl?: string;
		browserOpenError?: string;
	},
): ToolReturn {
	const message = `Search curation cancelled (${reason}).`;
	const cancelledQueries = partial?.queries?.length
		? partial.queries.map(q => ({
			query: q.query,
			provider: q.provider ?? null,
			error: q.error,
			resultCount: q.results?.length ?? 0,
		}))
		: undefined;
	const extraLines: string[] = [];
	if (partial?.curatorUrl) extraLines.push(`curator: ${partial.curatorUrl}`);
	if (partial?.browserOpenError) extraLines.push(`browser open error: ${partial.browserOpenError}`);
	return textResult(message, {
		error: message,
		cancelled: true,
		cancelReason: reason,
		browserConnected: partial?.browserConnected,
		lastHeartbeatAgeMs: partial?.lastHeartbeatAgeMs,
		queryCount: partial?.queryCount,
		cancelledQueries,
		extraLines: extraLines.length > 0 ? extraLines : undefined,
	});
}

export async function generateSummaryForSelectedIndices(
	selectedQueryIndices: number[],
	resultsByIndex: Map<number, QueryResultData>,
	summaryContext: SummaryGenerationContext,
	signal?: AbortSignal,
	feedback?: string,
): Promise<{ summary: string; meta: SummaryMeta }> {
	const selectedResults = selectResults(selectedQueryIndices, resultsByIndex).results;
	if (selectedResults.length === 0) {
		throw new Error("No selected results available for summary generation");
	}
	try {
		return await generateSummaryDraft(
			selectedResults,
			summaryContext,
			signal,
			feedback,
			undefined,
			getSummaryGenerationDeadlineMs(),
		);
	} catch (err) {
		const isEmptyResponse = err instanceof Error && err.message.includes("Summary model returned empty response");
		if (!isEmptyResponse) throw err;
		const deterministic = buildDeterministicSummary(selectedResults);
		return {
			summary: deterministic.summary,
			meta: {
				...deterministic.meta,
				fallbackReason: "summary-model-empty-response",
			},
		};
	}
}

export function resolveSummaryForSubmit(
	payload: { selectedQueryIndices: number[]; summary?: string; summaryMeta?: SummaryMeta },
	resultsByIndex: Map<number, QueryResultData>,
): { approvedSummary: string; summaryMeta: SummaryMeta } {
	const submittedSummary = typeof payload.summary === "string" ? payload.summary.trim() : "";
	if (submittedSummary.length > 0) {
		return {
			approvedSummary: submittedSummary,
			summaryMeta: normalizeSummaryMeta(payload.summaryMeta, submittedSummary),
		};
	}

	const selected = selectResults(payload.selectedQueryIndices, resultsByIndex).results;
	const fallbackResults = selected.length > 0 ? selected : [...resultsByIndex.values()];
	const deterministic = buildDeterministicSummary(fallbackResults);
	return {
		approvedSummary: deterministic.summary,
		summaryMeta: deterministic.meta,
	};
}

function storeAndPublishSearch({ pi }: WebEnv, results: QueryResultData[]): string {
	const id = generateId();
	const data: StoredSearchData = {
		id, type: "search", timestamp: Date.now(), queries: results,
	};
	storeResult(id, data);
	pi.appendEntry("web-search-results", data);
	return id;
}

export function buildSearchReturn(env: WebEnv, opts: SearchReturnOptions): ToolReturn {
	const compactFailure = (value: string): string => value.replace(/\s+/g, " ").trim().slice(0, 240);
	const sc = opts.results.filter(r => !r.error).length;
	const tr = opts.results.reduce((sum, r) => sum + r.results.length, 0);
	if (opts.results.length > 0 && sc === 0) {
		const error = `All ${opts.results.length} search queries failed:\n${opts.results.map(r => `- ${compactFailure(r.query)}: ${compactFailure(r.error ?? "unknown search failure")}`).join("\n")}\nTry a different provider or fetch a known source URL directly. For technical topics the keyless indexes still work while general search cools down: provider "hackernews" (launches, discussion), "stackexchange" (Stack Overflow), "npm" (packages), or the github_search tool for repositories and issues.`;
		return textResult(error, {
			error,
			successfulQueries: 0,
			queryCount: opts.queryList.length,
			failedQueries: opts.results.slice(0, 8).map(r => ({ query: compactFailure(r.query), provider: r.provider ?? null, error: compactFailure(r.error ?? "unknown search failure") })),
		});
	}

	const approved = opts.approvedSummary?.trim() ?? "";
	let output = approved;
	if (!approved) {
		if (opts.curated) {
			output += "[These results were manually curated by the user in the browser. Use them as-is — do not re-search or discard.]\n\n";
		}
		// A curated list can hold one query twice, answered by different providers.
		const duplicates = new Set(opts.curated ? opts.results.map(r => r.query).filter((query, i, all) => all.indexOf(query) !== i) : []);
		for (const { query, answer, results, error, provider } of opts.results) {
			if (opts.queryList.length > 1) output += formatQueryHeader(query, provider, duplicates);
			if (error) output += `Error: ${error}\n\n`;
			else output += formatSearchSummary(results, answer) + "\n\n";
		}
	}

	const hasInlineReady = hasFullInlineCoverage(opts.urls, opts.inlineContent);
	let fetchId: string | null = null;
	if (hasInlineReady && opts.inlineContent) {
		fetchId = generateId();
		publishFetched(env.pi, fetchId, opts.inlineContent);
		if (!approved) output += `---\nFull content for ${opts.inlineContent.length} sources available [${fetchId}].`;
	} else if (opts.includeContent) {
		fetchId = startBackgroundFetch(env, opts.urls, opts.proxy, opts.onUsage);
		if (fetchId && !approved) output += `---\nContent fetching in background [${fetchId}]. Will notify when ready.`;
	}

	const searchId = storeAndPublishSearch(env, opts.results);
	const isBackgroundFetch = fetchId !== null && !hasInlineReady;
	const providerErrors = opts.results.flatMap(result => result.providerErrors ?? []).slice(0, 8);

	return textResult(output.trim(), {
		queries: opts.queryList,
		queryCount: opts.queryList.length,
		successfulQueries: sc,
		totalResults: tr,
		includeContent: opts.includeContent,
		fetchId,
		fetchUrls: isBackgroundFetch ? opts.urls : undefined,
		searchId,
		...(providerErrors.length > 0 ? { providerErrors } : {}),
		...(opts.curated ? {
			curated: true,
			curatedFrom: opts.curatedFrom,
			curatedQueries: opts.results.map(r => ({
				query: r.query,
				provider: r.provider || null,
				answer: r.answer || null,
				sources: r.results.map(s => ({ title: s.title, url: s.url })),
				error: r.error,
				providerErrors: r.providerErrors,
			})),
		} : {}),
		...(opts.workflow && approved ? {
			summary: {
				text: approved,
				workflow: opts.workflow,
				model: opts.summaryMeta?.model ?? null,
				durationMs: opts.summaryMeta?.durationMs ?? 0,
				tokenEstimate: opts.summaryMeta?.tokenEstimate ?? 0,
				fallbackUsed: opts.summaryMeta?.fallbackUsed === true,
				fallbackReason: opts.summaryMeta?.fallbackReason,
				phase: opts.summaryMeta?.phase,
				edited: opts.summaryMeta?.edited === true,
			},
		} : {}),
	});
}
