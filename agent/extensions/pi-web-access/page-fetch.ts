import type { ExtensionAPI } from "@yunuspi/coding-agent";
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import { generateId, storeFetchedContentResult, type StoredSearchData } from "./storage.ts";
import { errorMessage, type WebEnv } from "./tool-support.ts";
import { runWithProxy } from "./utils.ts";
import type { WebUsageSink } from "./web-usage.ts";

let extractModulePromise: Promise<typeof import("./extract.ts")> | undefined;
export async function fetchAllContent(
	urls: string[],
	signal?: AbortSignal,
	options?: ExtractOptions,
): Promise<ExtractedContent[]> {
	const extractModule = await (extractModulePromise ??= import("./extract.ts"));
	return extractModule.fetchAllContent(urls, signal, options);
}

export function withRegisteredFetchOptions(
	options: ExtractOptions | undefined,
	toolNames: ExtractOptions["toolNames"],
	proxy?: string,
): ExtractOptions {
	return {
		...(options ?? {}),
		toolNames,
		...(proxy !== undefined ? { proxy } : {}),
	};
}

export function stripThumbnails(results: ExtractedContent[]): ExtractedContent[] {
	return results.map(({ thumbnail, frames, ...rest }) => rest);
}

/** Store fetched pages for later retrieval and record them in the session. */
export function publishFetched(pi: ExtensionAPI, id: string, urls: ExtractedContent[]): void {
	const data = { id, type: "fetch", timestamp: Date.now(), urls } satisfies StoredSearchData & { type: "fetch"; urls: ExtractedContent[] };
	pi.appendEntry("web-search-results", storeFetchedContentResult(id, data));
}

const pendingFetches = new Map<string, AbortController>();
let sessionActive = false;

export function setFetchSessionActive(active: boolean): void {
	sessionActive = active;
}

export function abortPendingFetches(): void {
	for (const controller of pendingFetches.values()) {
		controller.abort();
	}
	pendingFetches.clear();
}

export function startBackgroundFetch({ pi, fetchToolNames }: WebEnv, urls: string[], proxy?: string, onUsage?: WebUsageSink): string | null {
	if (urls.length === 0) return null;
	const fetchId = generateId();
	const controller = new AbortController();
	pendingFetches.set(fetchId, controller);
	runWithProxy(proxy, () => fetchAllContent(urls, controller.signal, withRegisteredFetchOptions({ onUsage }, fetchToolNames, proxy)))
		.then((fetched) => {
			if (!sessionActive || !pendingFetches.has(fetchId)) return;
			publishFetched(pi, fetchId, stripThumbnails(fetched));
			const ok = fetched.filter(f => !f.error).length;
			const availability = ok === fetched.length
				? "Full page content now available."
				: ok > 0
					? "Partial page content now available."
					: "No page content was fetched. Stored fetch diagnostics are available.";
			pi.sendMessage(
				{
					customType: "web-search-content-ready",
					content: `Content fetched for ${ok}/${fetched.length} URLs [${fetchId}]. ${availability}`,
					display: true,
				},
				{ triggerTurn: true },
			);
		})
		.catch((err) => {
			if (!sessionActive || !pendingFetches.has(fetchId)) return;
			const message = errorMessage(err);
			const isAbort = (err instanceof Error && err.name === "AbortError") || message.toLowerCase().includes("abort");
			if (!isAbort) {
				pi.sendMessage(
					{
						customType: "web-search-error",
						content: `Content fetch failed [${fetchId}]: ${message}`,
						display: true,
					},
					{ triggerTurn: false },
				);
			}
		})
		.finally(() => { pendingFetches.delete(fetchId); });
	return fetchId;
}
