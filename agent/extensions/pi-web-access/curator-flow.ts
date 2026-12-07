// Behaviour shared by the two ways a curator is opened: the web_search tool and /websearch.
import { normalizeProviderInput, type CuratorProvider } from "./curator-providers.ts";
import type { CuratorSearchEntry, CuratorServerCallbacks, CuratorServerHandle, IndexedCuratorSearchEntry } from "./curator-server.ts";
import type { ExtractedContent } from "./extract.ts";
import type { AttributedSearchResponse, ResolvedSearchProvider, SearchProviderSelection } from "./gemini-search.ts";
import { rewriteSearchQuery } from "./query-rewrite.ts";
import { saveConfig } from "./search-config.ts";
import { generateSummaryForSelectedIndices, resolveSummaryForSubmit, selectResults, type SearchReturnOptions } from "./search-return.ts";
import type { QueryResultData } from "./storage.ts";
import type { SummaryGenerationContext } from "./summary-review.ts";
import { errorMessage } from "./tool-support.ts";
import { runWithProxy } from "./utils.ts";

function extractDomain(url: string): string {
	try { return new URL(url).hostname; }
	catch { return url; }
}

export const withDomains = (results: Array<{ title: string; url: string; snippet?: string }>) =>
	results.map(source => ({ ...source, domain: extractDomain(source.url) }));

function toCuratorSearchEntries(response: AttributedSearchResponse): CuratorSearchEntry[] {
	const providerResponses = response.provider === "all" && response.providerResponses?.length
		? response.providerResponses
		: [response];
	const entries: CuratorSearchEntry[] = providerResponses.map(result => ({
		answer: result.answer,
		results: withDomains(result.results),
		provider: result.provider,
	}));
	for (const failure of response.providerErrors ?? []) {
		entries.push({
			answer: "",
			results: [],
			provider: failure.provider,
			error: failure.error,
		});
	}
	return entries;
}

function indexedCuratorEntryToQueryResult(entry: IndexedCuratorSearchEntry): QueryResultData {
	return {
		query: entry.query,
		answer: entry.answer,
		results: entry.results.map(source => ({
			title: source.title,
			url: source.url,
			snippet: source.snippet ?? "",
		})),
		error: entry.error ?? null,
		provider: entry.provider,
	};
}

/** Records responses under stable result indices and mirrors them into an open curator. */
export function createResultCollector(queries: string[], results: Map<number, QueryResultData>, slots = new Map<number, number>()) {
	let nextIndex = queries.length;
	return {
		add(queryIndex: number, response: AttributedSearchResponse, curator: CuratorServerHandle | undefined): void {
			toCuratorSearchEntries(response).forEach((entry, entryIndex) => {
				const index = entryIndex === 0 ? queryIndex : nextIndex++;
				const slot = { query: queries[queryIndex], slotIndex: queryIndex };
				results.set(index, indexedCuratorEntryToQueryResult({ ...entry, queryIndex: index, query: slot.query }));
				slots.set(index, queryIndex);
				if (entry.error) curator?.pushError(index, entry.error, entry.provider, slot);
				else curator?.pushResult(index, { ...entry, ...slot });
			});
		},
		fail(queryIndex: number, error: string, provider: CuratorProvider | undefined, curator: CuratorServerHandle | undefined): void {
			results.set(queryIndex, { query: queries[queryIndex], answer: "", results: [], error, provider });
			slots.set(queryIndex, queryIndex);
			curator?.pushError(queryIndex, error, provider, { query: queries[queryIndex], slotIndex: queryIndex });
		},
	};
}

type SubmitPayload = Parameters<CuratorServerCallbacks["onSubmit"]>[0];

/** An idle curator submits everything with a generated summary. */
export const TIMED_OUT_SUBMISSION: SubmitPayload = { selectedQueryIndices: [] };

export function curatedReturnOptions(
	results: Map<number, QueryResultData>,
	payload: SubmitPayload,
	includeContent: boolean,
	inlineContent: ExtractedContent[] = [],
): SearchReturnOptions {
	const picked = selectResults(payload.selectedQueryIndices.length > 0 ? payload.selectedQueryIndices : results.keys(), results);
	const inline = inlineContent.filter(c => picked.urls.includes(c.url));
	return {
		queryList: picked.results.map(r => r.query),
		results: picked.results,
		urls: picked.urls,
		includeContent,
		inlineContent: inline.length > 0 ? inline : undefined,
		curated: true,
		curatedFrom: results.size,
		...(payload.rawResults ? {} : { workflow: "summary-review" as const, ...resolveSummaryForSubmit(payload, results) }),
	};
}

export interface CuratorHost {
	isActive(): boolean;
	proxy?: string;
	results: Map<number, QueryResultData>;
	summaryContext: SummaryGenerationContext;
	searchProvider(): SearchProviderSelection;
	selectProvider(provider: ResolvedSearchProvider | "all"): void;
	addSearch(query: string, provider: SearchProviderSelection): Promise<AttributedSearchResponse>;
	submit(payload: SubmitPayload): void;
	cancel(reason: Parameters<CuratorServerCallbacks["onCancel"]>[0]): void;
	summaryStarted?(): void;
	summaryReady?(): void;
}

export function requireActive(active: boolean): void {
	if (!active) throw new Error("Curator session is no longer active.");
}

function resolveCuratorSearchProvider(requested: unknown, current: SearchProviderSelection): SearchProviderSelection {
	const normalized = normalizeProviderInput(requested);
	if (!normalized || normalized === "auto") return current;
	if (normalized === "all" && Array.isArray(current)) return current;
	return normalized;
}

export function curatorCallbacks(host: CuratorHost): CuratorServerCallbacks {
	return {
		async onSummarize(selectedQueryIndices, signal, feedback) {
			return runWithProxy(host.proxy, async () => {
				requireActive(host.isActive());
				host.summaryStarted?.();
				const draft = await generateSummaryForSelectedIndices(selectedQueryIndices, host.results, host.summaryContext, signal, feedback);
				host.summaryReady?.();
				return draft;
			});
		},
		onSubmit(payload) {
			if (host.isActive()) host.submit(payload);
		},
		onCancel(reason) {
			if (host.isActive()) host.cancel(reason);
		},
		onProviderChange(provider) {
			if (!host.isActive()) return;
			const normalized = normalizeProviderInput(provider);
			if (!normalized || normalized === "auto" || Array.isArray(normalized)) return;
			host.selectProvider(normalized);
			try {
				saveConfig({ provider: normalized });
			} catch (err) {
				console.error(`Failed to persist default provider: ${errorMessage(err)}`);
			}
		},
		async onAddSearch(query, provider) {
			return runWithProxy(host.proxy, async () => {
				requireActive(host.isActive());
				const response = await host.addSearch(query, resolveCuratorSearchProvider(provider, host.searchProvider()));
				requireActive(host.isActive());
				return toCuratorSearchEntries(response);
			});
		},
		onAddSearchResults(entries) {
			if (!host.isActive()) return;
			for (const entry of entries) host.results.set(entry.queryIndex, indexedCuratorEntryToQueryResult(entry));
		},
		async onRewriteQuery(query, signal) {
			return runWithProxy(host.proxy, async () => {
				requireActive(host.isActive());
				return rewriteSearchQuery(query, host.summaryContext, signal);
			});
		},
	};
}
