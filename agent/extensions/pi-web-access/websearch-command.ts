import { randomUUID } from "node:crypto";
import { createResultCollector, curatedReturnOptions, curatorCallbacks, TIMED_OUT_SUBMISSION } from "./curator-flow.ts";
import { loadCuratorBootstrap, normalizeProviderInput, toCuratorProvider, type CuratorBootstrap } from "./curator-providers.ts";
import { startCuratorServer, type CuratorServerHandle } from "./curator-server.ts";
import { activeCurators, closeCurator, openCuratorWindow } from "./curator-session.ts";
import { search, type SearchProviderSelection } from "./gemini-search.ts";
import { loadConfig, shouldAutoOpenCuratorBrowser, WEB_SEARCH_CONFIG_PATH } from "./search-config.ts";
import { buildSearchReturn, type SearchReturnOptions } from "./search-return.ts";
import type { QueryResultData } from "./storage.ts";
import type { SummaryGenerationContext } from "./summary-review.ts";
import { errorMessage, normalizeQueryList, type Command, type WebEnv } from "./tool-support.ts";
import { bindWebUsage } from "./web-usage.ts";

export function websearchCommand(env: WebEnv): Command {
	const { pi } = env;
	return {
		description: "Open web search curator",
		handler: async (args, ctx) => {
			const onUsage = bindWebUsage(pi, ctx, "web_search");
			const sessionToken = randomUUID();
			const commandCallId = `cmd:${sessionToken}`;
			closeCurator(commandCallId);

			const queries = normalizeQueryList(args.trim().split(","));

			let bootstrap: CuratorBootstrap;
			try {
				bootstrap = await loadCuratorBootstrap(undefined, ctx);
			} catch (err) {
				ctx.ui.notify(`Failed to load web search config: ${errorMessage(err)}`, "error");
				return;
			}
			const commandConfig = loadConfig();
			const rawSearchProvider = normalizeProviderInput(
				commandConfig.searchProvider ?? commandConfig.provider ?? "auto",
				`provider in ${WEB_SEARCH_CONFIG_PATH}`,
			) ?? "auto";
			let currentSearchProvider: SearchProviderSelection = Array.isArray(rawSearchProvider)
				? rawSearchProvider
				: rawSearchProvider === "auto" ? "auto" : bootstrap.defaultProvider;
			const summaryContext: SummaryGenerationContext = { model: ctx.model, modelRegistry: ctx.modelRegistry, onUsage };

			ctx.ui.notify("Opening web search curator...", "info");

			const collected = new Map<number, QueryResultData>();
			const searchAbort = new AbortController();
			let aborted = false;
			let commandHandle: CuratorServerHandle | null = null;
			const isCommandActive = () => commandHandle !== null && activeCurators.get(commandCallId) === commandHandle;
			const stop = () => {
				aborted = true;
				searchAbort.abort();
			};
			const sendFollowUp = (options: SearchReturnOptions) => {
				const { content, details } = buildSearchReturn(env, options);
				pi.sendMessage({ customType: "web-search-results", content, display: true, details }, { triggerTurn: true, deliverAs: "followUp" });
			};
			const runSearch = (query: string, provider: SearchProviderSelection) =>
				search(query, { provider, signal: searchAbort.signal, extensionContext: ctx, onUsage });

			try {
				const handle = await startCuratorServer(
					{
						queries,
						sessionToken,
						timeout: bootstrap.timeoutSeconds,
						availableProviders: bootstrap.availableProviders,
						defaultProvider: bootstrap.defaultProvider,
						searchProvider: toCuratorProvider(currentSearchProvider) ?? "auto",
					},
					curatorCallbacks({
						// Callbacks can arrive before the server handle is returned.
						isActive: () => !commandHandle || isCommandActive(),
						results: collected,
						summaryContext,
						searchProvider: () => currentSearchProvider,
						selectProvider(provider) {
							currentSearchProvider = provider;
						},
						addSearch: runSearch,
						submit(payload) {
							stop();
							sendFollowUp(curatedReturnOptions(collected, payload, false));
							closeCurator(commandCallId);
						},
						cancel(reason) {
							stop();
							if (reason === "timeout") sendFollowUp(curatedReturnOptions(collected, TIMED_OUT_SUBMISSION, false));
							closeCurator(commandCallId);
						},
					}),
				);

				commandHandle = handle;
				activeCurators.set(commandCallId, handle);
				if (!shouldAutoOpenCuratorBrowser(loadConfig())) {
					ctx.ui.notify(`Search curator is running. Open manually: ${handle.url}`, "info");
				} else {
					try {
						await openCuratorWindow(pi, commandCallId, handle.url);
					} catch (err) {
						console.error(`Failed to open curator UI: ${errorMessage(err)}`);
						ctx.ui.notify(`Search curator is running, but the browser did not open automatically. Open manually: ${handle.url}`, "info");
					}
				}

				// Runs in the background so the command returns while results stream in.
				(async () => {
					const collector = createResultCollector(queries, collected);
					for (let qi = 0; qi < queries.length; qi++) {
						if (aborted || !isCommandActive()) break;
						const provider = currentSearchProvider;
						try {
							const response = await runSearch(queries[qi], provider);
							if (aborted || !isCommandActive()) break;
							collector.add(qi, response, handle);
						} catch (err) {
							if (aborted || !isCommandActive()) break;
							collector.fail(qi, errorMessage(err), toCuratorProvider(provider), handle);
						}
					}
					if (!aborted && isCommandActive()) handle.searchesDone();
				})();
			} catch (err) {
				closeCurator(commandCallId);
				ctx.ui.notify(`Failed to open curator: ${errorMessage(err)}`, "error");
			}
		},
	};
}
