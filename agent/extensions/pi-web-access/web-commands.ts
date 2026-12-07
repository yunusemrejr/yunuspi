// /curator, /google-account and /search.
import { getActiveGoogleEmail, getGeminiWebAvailabilityDiagnostic, getGeminiWebAvailabilityDiagnosticDetails, isGeminiWebAvailable } from "./gemini-web.ts";
import { isBrowserCookieAccessAllowed } from "./gemini-web-config.ts";
import { loadConfigForExtensionInit, resolveWorkflow, saveConfig, WEB_SEARCH_CONFIG_PATH, type WebSearchWorkflow } from "./search-config.ts";
import { deleteResult, getAllResults, type StoredSearchData } from "./storage.ts";
import { ellipsize, errorMessage, type Command, type WebEnv } from "./tool-support.ts";

const WORKFLOW_ARGS = new Map<string, WebSearchWorkflow>([
	["on", "summary-review"],
	["off", "none"],
	["none", "none"],
	["summary-review", "summary-review"],
	["auto-summary", "auto-summary"],
]);

export function curatorCommand({ pi, toolNames }: WebEnv): Command {
	return {
		description: "Toggle or configure the search curator workflow",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const newWorkflow = arg
				? WORKFLOW_ARGS.get(arg)
				: resolveWorkflow(loadConfigForExtensionInit().workflow, true) === "none" ? "summary-review" : "none";
			if (!newWorkflow) {
				ctx.ui.notify(`Unknown option: ${arg}. Use on, off, summary-review, or auto-summary.`, "error");
				return;
			}

			try {
				saveConfig({ workflow: newWorkflow });
			} catch (err) {
				ctx.ui.notify(`Failed to save config: ${errorMessage(err)}`, "error");
				return;
			}

			const label = newWorkflow === "none"
		? `Curator disabled — ${toolNames.webSearch} will return raw results`
		: newWorkflow === "auto-summary"
			? `Auto-summary enabled — ${toolNames.webSearch} will generate a summary without opening the curator`
			: `Curator enabled — ${toolNames.webSearch} will open curator and auto-generate a summary draft`;
			pi.sendMessage({
				customType: "curator-config",
				content: [{ type: "text", text: label }],
				display: true,
				details: { workflow: newWorkflow },
			}, { triggerTurn: false, deliverAs: "followUp" });
		},
	};
}

export function googleAccountCommand({ pi }: WebEnv): Command {
	const reply = (text: string, details: Record<string, unknown>) => {
		pi.sendMessage({
			customType: "google-account",
			content: [{ type: "text", text }],
			display: true,
			details,
		}, { triggerTurn: true, deliverAs: "followUp" });
	};
	return {
		description: "Show the active Google account for Gemini Web",
		handler: async () => {
			if (!isBrowserCookieAccessAllowed()) {
				reply(`Gemini Web browser cookie access is disabled. Set allowBrowserCookies: true in ${WEB_SEARCH_CONFIG_PATH} to enable it.`, { available: false, cookieAccessAllowed: false });
				return;
			}

			const cookies = await isGeminiWebAvailable();
			if (!cookies) {
				const diagnostic = getGeminiWebAvailabilityDiagnostic();
				const diagnosticDetails = getGeminiWebAvailabilityDiagnosticDetails();
				const attempted = (diagnosticDetails?.attempts ?? [])
					.map(({ browser, profile, status }) => `${browser}/${profile} (${status})`)
					.join(", ");
				const text = diagnostic
					? `Gemini Web is unavailable: ${diagnostic}${attempted ? ` Attempted browser profiles: ${attempted}.` : ""}`
					: "Gemini Web is unavailable. Sign into gemini.google.com in a supported Chromium-based browser.";
				reply(text, { available: false, cookieAccessAllowed: true, diagnostic, cookieDiagnostic: diagnosticDetails });
				return;
			}

			const email = await getActiveGoogleEmail(cookies);
			const text = email
				? `Active Google account: ${email}`
				: "Gemini Web is available, but the active Google account could not be determined.";
			reply(text, { available: true, email: email ?? null });
		},
	};
}

function ageMinutes(result: StoredSearchData): number {
	return Math.floor((Date.now() - result.timestamp) / 60000);
}

function listLabel(r: StoredSearchData): string {
	const age = ageMinutes(r);
	const ageStr = age < 60 ? `${age}m ago` : `${Math.floor(age / 60)}h ago`;
	if (r.type === "search" && r.queries) {
		const query = r.queries[0]?.query || "unknown";
		return `[${r.id.slice(0, 6)}] "${query}" (${r.queries.length} queries) - ${ageStr}`;
	}
	if (r.type === "fetch" && (r.urls || r.urlMetadata)) {
		return `[${r.id.slice(0, 6)}] ${(r.urls ?? r.urlMetadata ?? []).length} URLs fetched - ${ageStr}`;
	}
	return `[${r.id.slice(0, 6)}] ${r.type} - ${ageStr}`;
}

function resultInfo(selected: StoredSearchData): string {
	let info = `ID: ${selected.id}\nType: ${selected.type}\nAge: ${ageMinutes(selected)}m\n\n`;
	if (selected.type === "search" && selected.queries) {
		info += "Queries:\n";
		const queries = selected.queries.slice(0, 10);
		for (const q of queries) {
			info += `- "${q.query}" (${q.results.length} results)\n`;
		}
		if (selected.queries.length > 10) {
			info += `... and ${selected.queries.length - 10} more\n`;
		}
	}
	if (selected.type === "fetch" && (selected.urls || selected.urlMetadata)) {
		info += "URLs:\n";
		const urlItems = selected.urls ?? selected.urlMetadata ?? [];
		for (const u of urlItems.slice(0, 10)) {
			const contentLength = "content" in u ? u.content.length : u.contentLength;
			info += `- ${ellipsize(u.url, 50)} (${u.error || `${contentLength} chars`})\n`;
		}
		if (urlItems.length > 10) {
			info += `... and ${urlItems.length - 10} more\n`;
		}
	}
	return info;
}

export function searchResultsCommand(): Command {
	return {
		description: "Browse stored web search results",
		handler: async (_args, ctx) => {
			const results = getAllResults();

			if (results.length === 0) {
				ctx.ui.notify("No stored search results", "info");
				return;
			}

			// Picked by position: several ids can share the six characters a label shows.
			const labels = results.map(listLabel);
			const choice = await ctx.ui.select("Stored Search Results", labels);
			if (!choice) return;

			const selected = results[labels.indexOf(choice)];
			if (!selected) return;

			const actions = ["View details", "Delete"];
			const action = await ctx.ui.select(`Result ${selected.id.slice(0, 6)}`, actions);

			if (action === "Delete") {
				deleteResult(selected.id);
				ctx.ui.notify(`Deleted ${selected.id.slice(0, 6)}`, "info");
			} else if (action === "View details") {
				ctx.ui.notify(resultInfo(selected), "info");
			}
		},
	};
}
