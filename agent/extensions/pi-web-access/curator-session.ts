import { platform } from "node:os";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import type { CuratorProvider } from "./curator-providers.ts";
import type { CuratorServerHandle } from "./curator-server.ts";
import { getGlimpseOpen, openInBrowser, openInGlimpse, type GlimpseWindow } from "./curator-window.ts";
import type { ExtractedContent } from "./extract.ts";
import type { ProviderAvailability, SearchProviderSelection } from "./gemini-search.ts";
import type { RecencyFilter } from "./source-check.ts";
import type { QueryResultData } from "./storage.ts";
import type { SummaryGenerationContext } from "./summary-review.ts";
import { errorMessage, type ToolReturn } from "./tool-support.ts";
import type { WebUsageOptions } from "./web-usage.ts";

export interface PendingCurate extends WebUsageOptions {
	phase: "searching" | "curating";
	summaryContext: SummaryGenerationContext;
	searchResults: Map<number, QueryResultData>;
	resultSlots: Map<number, number>;
	allInlineContent: ExtractedContent[];
	queryList: string[];
	includeContent: boolean;
	numResults?: number;
	recencyFilter?: RecencyFilter;
	domainFilter?: string[];
	availableProviders: ProviderAvailability;
	defaultProvider: CuratorProvider;
	searchProvider: SearchProviderSelection;
	timeoutSeconds: number;
	proxy?: string;
	curatorUrl?: string;
	onUpdate: ((update: { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }) => void) | undefined;
	signal: AbortSignal | undefined;
	finish: (value: ToolReturn) => void;
	cancel: (reason?: "user" | "stale") => void;
	browserPromise?: Promise<void>;
	browserOpenError?: string;
}

// Live curator sessions, keyed by tool call id (or the command's own id).
export const pendingCurates = new Map<string, PendingCurate>();
export const activeCurators = new Map<string, CuratorServerHandle>();
const glimpseWins = new Map<string, GlimpseWindow>();

export function closeCurator(callId?: string): void {
	if (callId !== undefined) {
		const win = glimpseWins.get(callId);
		glimpseWins.delete(callId);
		try { win?.close(); } catch {}
		pendingCurates.get(callId)?.cancel("stale");
		pendingCurates.delete(callId);
		const curator = activeCurators.get(callId);
		activeCurators.delete(callId);
		try { curator?.close(); } catch {}
		return;
	}

	for (const win of glimpseWins.values()) {
		try { win.close(); } catch {}
	}
	glimpseWins.clear();
	for (const pc of pendingCurates.values()) {
		try { pc.cancel("stale"); } catch {}
	}
	pendingCurates.clear();
	for (const curator of activeCurators.values()) {
		try { curator.close(); } catch {}
	}
	activeCurators.clear();
}

/** Show the curator in a Glimpse window on macOS, else in the browser. Throws when neither opens. */
export async function openCuratorWindow(pi: ExtensionAPI, callId: string, url: string): Promise<void> {
	const open = platform() === "darwin" ? await getGlimpseOpen() : null;
	if (open) {
		try {
			const win = openInGlimpse(open, url, "Search Curator");
			glimpseWins.set(callId, win);
			win.on("closed", () => {
				if (glimpseWins.get(callId) === win) {
					glimpseWins.delete(callId);
					closeCurator(callId);
				}
			});
			return;
		} catch (err) {
			console.error(`Failed to open Glimpse curator window: ${errorMessage(err)}`);
			glimpseWins.delete(callId);
		}
	}
	await openInBrowser(pi, url);
}
