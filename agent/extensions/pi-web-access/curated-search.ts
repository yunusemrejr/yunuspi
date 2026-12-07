// The web_search summary-review workflow: search while the user curates in the browser.
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@yunuspi/coding-agent";
import { createResultCollector, curatedReturnOptions, curatorCallbacks, requireActive, TIMED_OUT_SUBMISSION, withDomains, type CuratorHost } from "./curator-flow.ts";
import { loadCuratorBootstrap, resolveRequestedProvider, toCuratorProvider } from "./curator-providers.ts";
import { startCuratorServer, type CuratorServerHandle } from "./curator-server.ts";
import { activeCurators, closeCurator, openCuratorWindow, pendingCurates, type PendingCurate } from "./curator-session.ts";
import type { ExtractedContent } from "./extract.ts";
import { search, type SearchProviderSelection } from "./gemini-search.ts";
import { loadConfig, shouldAutoOpenCuratorBrowser } from "./search-config.ts";
import { searchEach } from "./search-each.ts";
import { buildCurationCancelledReturn, buildSearchReturn } from "./search-return.ts";
import type { RecencyFilter } from "./source-check.ts";
import type { QueryResultData } from "./storage.ts";
import { errorMessage, type ToolReturn, type WebEnv } from "./tool-support.ts";
import type { WebUsageSink } from "./web-usage.ts";

type Shortcut = Parameters<ExtensionAPI["registerShortcut"]>[1];

function report(env: WebEnv, pc: PendingCurate, text: string, phase: string, progress: number, extra: Record<string, unknown> = {}): void {
	pc.onUpdate?.({
		content: [{ type: "text", text }],
		details: { phase, progress, curatorUrl: pc.curatorUrl, timeoutSeconds: pc.timeoutSeconds, shortcut: env.curateKey, ...extra },
	});
}

function cancelledReturn(callId: string, pc: PendingCurate, reason: "user" | "stale"): ToolReturn {
	const conn = activeCurators.get(callId)?.getConnectionState();
	return buildCurationCancelledReturn(reason, {
		queries: Array.from(pc.searchResults.values()),
		queryCount: pc.queryList.length,
		browserConnected: conn?.browserConnected,
		lastHeartbeatAgeMs: conn?.lastHeartbeatAgeMs,
		curatorUrl: pc.curatorUrl,
		browserOpenError: pc.browserOpenError,
	});
}

function toolCuratorHost(env: WebEnv, callId: string, pc: PendingCurate, ctx: ExtensionContext, searchAbort: AbortController): CuratorHost {
	const isActive = () => pendingCurates.get(callId) === pc;
	const signal = pc.signal ? AbortSignal.any([pc.signal, searchAbort.signal]) : searchAbort.signal;
	const finishWith = (value: ToolReturn) => {
		pc.finish(value);
		closeCurator(callId);
	};
	return {
		isActive,
		proxy: pc.proxy,
		results: pc.searchResults,
		summaryContext: pc.summaryContext,
		searchProvider: () => pc.searchProvider,
		selectProvider(provider) {
			pc.defaultProvider = provider;
			pc.searchProvider = provider;
		},
		async addSearch(query, provider) {
			const response = await search(query, {
				provider,
				numResults: pc.numResults,
				recencyFilter: pc.recencyFilter,
				domainFilter: pc.domainFilter,
				includeContent: pc.includeContent,
				signal,
				extensionContext: ctx,
				onUsage: pc.onUsage,
			});
			if (isActive() && response.inlineContent) pc.allInlineContent.push(...response.inlineContent);
			return response;
		},
		submit(payload) {
			searchAbort.abort();
			const options = curatedReturnOptions(pc.searchResults, payload, pc.includeContent, pc.allInlineContent);
			finishWith(buildSearchReturn(env, { ...options, proxy: pc.proxy, onUsage: pc.onUsage }));
		},
		cancel(reason) {
			searchAbort.abort();
			if (reason !== "timeout") return finishWith(cancelledReturn(callId, pc, reason));
			const options = curatedReturnOptions(pc.searchResults, TIMED_OUT_SUBMISSION, pc.includeContent, pc.allInlineContent);
			finishWith(buildSearchReturn(env, { ...options, proxy: pc.proxy, onUsage: pc.onUsage }));
		},
		summaryStarted: () => report(env, pc, "Generating summary draft...", "generating-summary", 0.9),
		summaryReady() {
			requireActive(isActive());
			report(env, pc, "Summary draft ready — waiting for approval...", "waiting-for-approval", 1);
		},
	};
}

async function openCuratorBrowser(env: WebEnv, callId: string, pc: PendingCurate, ctx: ExtensionContext, searchesComplete: boolean): Promise<void> {
	if (pendingCurates.get(callId) !== pc) return;
	let handle: CuratorServerHandle | null = null;
	const reportManualOpen = (message: string) => {
		if (!handle) return;
		report(env, pc, `${message}\nOpen manually: ${handle.url}`, "curator-fallback", searchesComplete ? 1 : 0.5, { browserOpenError: pc.browserOpenError });
	};
	try {
		pc.phase = "curating";
		handle = await startCuratorServer(
			{
				queries: pc.queryList,
				sessionToken: randomUUID(),
				timeout: pc.timeoutSeconds,
				availableProviders: pc.availableProviders,
				defaultProvider: pc.defaultProvider,
				searchProvider: toCuratorProvider(pc.searchProvider) ?? "auto",
			},
			curatorCallbacks(toolCuratorHost(env, callId, pc, ctx, new AbortController())),
		);

		if (pendingCurates.get(callId) !== pc) {
			handle.close();
			return;
		}

		activeCurators.set(callId, handle);
		pc.curatorUrl = handle.url;

		for (const [qi, data] of pc.searchResults) {
			const slotIndex = pc.resultSlots.get(qi);
			if (data.error) {
				handle.pushError(qi, data.error, data.provider, { query: data.query, slotIndex });
			} else {
				handle.pushResult(qi, {
					answer: data.answer,
					results: withDomains(data.results),
					provider: data.provider || pc.defaultProvider,
					query: data.query,
					slotIndex,
				});
			}
		}
		if (searchesComplete) handle.searchesDone();

		report(env, pc, searchesComplete ? "Waiting for summary approval in browser..." : "Searches streaming to browser...", "curating", searchesComplete ? 1 : 0.5);

		if (!shouldAutoOpenCuratorBrowser(loadConfig())) {
			reportManualOpen("Search curator is running. Open the curator URL manually.");
			return;
		}
		await openCuratorWindow(env.pi, callId, handle.url);
	} catch (err) {
		const message = errorMessage(err);
		console.error(`Failed to open curator UI: ${message}`);
		if (handle && activeCurators.get(callId) === handle && pendingCurates.get(callId) === pc) {
			pc.browserOpenError = message;
			reportManualOpen("Search curator is running, but the browser did not open automatically.");
		} else if (pendingCurates.get(callId) === pc || (handle && activeCurators.get(callId) === handle)) {
			closeCurator(callId);
		}
	}
}

/** The curate shortcut opens the newest search that is still running. */
export function curateShortcut(env: WebEnv): Shortcut {
	return {
		description: "Review search results",
		handler: async (ctx) => {
			const entry = [...pendingCurates.entries()].at(-1);
			if (!entry) return;
			const [callId, pc] = entry;
			if (pc.phase === "searching") {
				pc.browserPromise = openCuratorBrowser(env, callId, pc, ctx, false);
				ctx.ui.notify("Opening curator — remaining searches will stream in", "info");
			}
		},
	};
}

export async function runCuratedSearch(env: WebEnv, request: {
	callId: string;
	params: { includeContent?: boolean; numResults?: number; domainFilter?: string[]; provider?: SearchProviderSelection; proxy?: string };
	queryList: string[];
	recencyFilter: RecencyFilter | undefined;
	signal: AbortSignal | undefined;
	onUpdate: PendingCurate["onUpdate"];
	ctx: ExtensionContext;
	onUsage: WebUsageSink | undefined;
}): Promise<ToolReturn> {
	const { callId, params, queryList, recencyFilter, signal, onUpdate, ctx, onUsage } = request;
	closeCurator(callId);

	const { promise, resolve } = Promise.withResolvers<ToolReturn>();
	const searchResults = new Map<number, QueryResultData>();
	const resultSlots = new Map<number, number>();
	const allInlineContent: ExtractedContent[] = [];
	const inlineQuery = new Map<ExtractedContent, number>();
	const searchAbort = new AbortController();
	const searchSignal = signal ? AbortSignal.any([signal, searchAbort.signal]) : searchAbort.signal;
	let settled = false;
	const stopped = () => signal?.aborted || settled || searchAbort.signal.aborted;

	const requestedProvider = resolveRequestedProvider(params.provider);
	const bootstrap = await loadCuratorBootstrap(requestedProvider, ctx);

	const finish = (value: ToolReturn) => {
		if (settled) return;
		settled = true;
		searchAbort.abort();
		signal?.removeEventListener("abort", onAbort);
		pendingCurates.delete(callId);
		resolve(value);
	};
	const cancel = (reason: "user" | "stale" = "stale") => {
		if (!settled) finish(cancelledReturn(callId, pc, reason));
	};
	const pc: PendingCurate = {
		phase: "searching",
		onUsage,
		summaryContext: { model: ctx.model, modelRegistry: ctx.modelRegistry, onUsage },
		searchResults,
		resultSlots,
		allInlineContent,
		queryList,
		includeContent: params.includeContent ?? false,
		numResults: params.numResults,
		recencyFilter,
		domainFilter: params.domainFilter,
		availableProviders: bootstrap.availableProviders,
		defaultProvider: bootstrap.defaultProvider,
		searchProvider: requestedProvider,
		timeoutSeconds: bootstrap.timeoutSeconds,
		proxy: params.proxy,
		onUpdate,
		signal,
		finish,
		cancel,
	};

	const onAbort = () => closeCurator(callId);
	pendingCurates.set(callId, pc);
	signal?.addEventListener("abort", onAbort, { once: true });
	pc.browserPromise = openCuratorBrowser(env, callId, pc, ctx, false);

	const collector = createResultCollector(queryList, searchResults, resultSlots);
	await searchEach(queryList, async (query, qi) => {
		if (stopped()) return;
		onUpdate?.({
			content: [{ type: "text", text: `Searching ${qi + 1}/${queryList.length}: "${query}"...` }],
			details: { phase: "searching", progress: qi / queryList.length, currentQuery: query },
		});
		const provider = pc.searchProvider;
		try {
			const response = await search(query, {
				provider,
				numResults: params.numResults,
				recencyFilter,
				domainFilter: params.domainFilter,
				includeContent: params.includeContent,
				signal: searchSignal,
				extensionContext: ctx,
				onUsage,
			});
			if (stopped()) return;
			for (const content of response.inlineContent ?? []) {
				inlineQuery.set(content, qi);
				allInlineContent.push(content);
			}
			collector.add(qi, response, activeCurators.get(callId));
		} catch (err) {
			if (stopped()) return;
			collector.fail(qi, errorMessage(err), toCuratorProvider(provider), activeCurators.get(callId));
		}
	});
	// Searches finish out of order; the report lists them as they were asked.
	const asked = [...searchResults].sort(([a], [b]) => (resultSlots.get(a)! - resultSlots.get(b)!) || a - b);
	searchResults.clear();
	for (const [index, entry] of asked) searchResults.set(index, entry);
	allInlineContent.sort((a, b) => (inlineQuery.get(a) ?? queryList.length) - (inlineQuery.get(b) ?? queryList.length));

	if (stopped()) {
		cancel();
		return promise;
	}

	if ([...searchResults.values()].every(result => result.error)) {
		finish(buildSearchReturn(env, { queryList, results: [...searchResults.values()], urls: [], includeContent: false }));
		await pc.browserPromise;
		closeCurator(callId);
		return promise;
	}

	await pc.browserPromise;
	const curator = activeCurators.get(callId);
	if (curator && !settled) {
		curator.searchesDone();
		if (pc.browserOpenError) {
			report(env, pc, `All searches complete. Open the curator manually: ${pc.curatorUrl}`, "curator-fallback", 1, { browserOpenError: pc.browserOpenError });
		} else {
			report(env, pc, "All searches complete — waiting for summary approval in browser...", "curating", 1);
		}
	}
	return promise;
}
