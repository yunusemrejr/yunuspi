import type { ExtensionAPI, ExtensionContext } from "@yunuspi/coding-agent";
import { researchOffline } from "../lib/research-scope.ts";
import { resetActivityWidget, toggleActivityWidget } from "./activity-widget.ts";
import { curateShortcut } from "./curated-search.ts";
import { closeCurator } from "./curator-session.ts";
import { fetchContentTool } from "./fetch-content-tool.ts";
import { getContentTool } from "./get-content-tool.ts";
import { clearCloneCache } from "./github-extract.ts";
import { registerGithubSearch } from "./github-search.ts";
import { abortPendingFetches, setFetchSessionActive } from "./page-fetch.ts";
import { registerResearchJobs } from "./research-jobs.ts";
import { DEFAULT_SHORTCUTS, isCommandEnabled, isToolEnabled, loadConfigForExtensionInit, resolveToolNames, type ToolNames } from "./search-config.ts";
import { registerSeoToolkit } from "./seo-toolkit.ts";
import { sourceCheckTool } from "./source-check-tool.ts";
import { clearResults, restoreFromSession } from "./storage.ts";
import type { WebEnv } from "./tool-support.ts";
import { installGlobalProxyFetch } from "./utils.ts";
import { curatorCommand, googleAccountCommand, searchResultsCommand } from "./web-commands.ts";
import { registerWebProbe } from "./web-probe.ts";
import { webSearchTool } from "./web-search-tool.ts";
import { websearchCommand } from "./websearch-command.ts";

export type { ProviderAvailability } from "./gemini-search.ts";
export { resolveCuratorDefaultProvider, type CuratorProvider } from "./curator-providers.ts";
export { getSummaryGenerationDeadlineMs, resolveWorkflow } from "./search-config.ts";

const DEFAULT_TOOL_NAMES: ToolNames = {
	webSearch: "web_search",
	sourceCheck: "source_check",
	fetchContent: "fetch_content",
	getSearchContent: "get_search_content",
};

function joinToolNames(names: string[]): string {
	if (names.length === 0) return "stored content";
	if (names.length === 1) return names[0];
	if (names.length === 2) return `${names[0]} or ${names[1]}`;
	return `${names.slice(0, -1).join(", ")}, or ${names[names.length - 1]}`;
}

function handleSessionChange(ctx: ExtensionContext): void {
	abortPendingFetches();
	closeCurator();
	clearCloneCache();
	setFetchSessionActive(true);
	restoreFromSession(ctx);
	resetActivityWidget(ctx);
}

export default function (pi: ExtensionAPI) {
	const initConfig = loadConfigForExtensionInit();
	installGlobalProxyFetch();
	const toolNames = resolveToolNames(initConfig, DEFAULT_TOOL_NAMES);
	// Keep cached reads and cancellation available under a user research limit.
	const remoteTools = new Set([toolNames.webSearch, toolNames.fetchContent, toolNames.sourceCheck,
		"web_probe", "seo_toolkit", "github_search", "web_research"]);
	pi.on("tool_call", (event, ctx) => {
		if (!remoteTools.has(event.toolName)) return;
		if (event.toolName === "web_research" && event.input.action !== "start") return;
		if (researchOffline(ctx)) return { block: true, reason: "Web research is restricted. Use local sources and identify any evidence you could not check." };
	});
	const webSearchEnabled = isToolEnabled(initConfig, "webSearch");
	const sourceCheckEnabled = isToolEnabled(initConfig, "sourceCheck");
	const fetchContentEnabled = isToolEnabled(initConfig, "fetchContent");
	if (fetchContentEnabled) {
		registerWebProbe(pi);
		registerSeoToolkit(pi);
		registerGithubSearch(pi);
	}
	const getSearchContentEnabled = isToolEnabled(initConfig, "getSearchContent");
	const env: WebEnv = {
		pi,
		toolNames,
		fetchToolNames: {
			...(webSearchEnabled ? { webSearch: toolNames.webSearch } : {}),
			...(fetchContentEnabled ? { fetchContent: toolNames.fetchContent } : {}),
		},
		getSearchContentEnabled,
		curateKey: initConfig.shortcuts?.curate || DEFAULT_SHORTCUTS.curate,
	};

	pi.registerShortcut(env.curateKey, curateShortcut(env));
	pi.registerShortcut(initConfig.shortcuts?.activity || DEFAULT_SHORTCUTS.activity, {
		description: "Toggle web search activity",
		handler: async (ctx) => toggleActivityWidget(ctx),
	});

	pi.on("session_start", async (_event, ctx) => handleSessionChange(ctx));
	pi.on("session_tree", async (_event, ctx) => handleSessionChange(ctx));

	pi.on("session_shutdown", () => {
		setFetchSessionActive(false);
		abortPendingFetches();
		closeCurator();
		clearCloneCache();
		clearResults();
		resetActivityWidget();
	});

	if (webSearchEnabled) registerResearchJobs(pi);
	if (webSearchEnabled) pi.registerTool(webSearchTool(env));
	if (sourceCheckEnabled) pi.registerTool(sourceCheckTool(env));
	if (fetchContentEnabled) pi.registerTool(fetchContentTool(env));
	if (getSearchContentEnabled) {
		const storedContentSources = joinToolNames([
			...(webSearchEnabled ? [toolNames.webSearch] : []),
			...(sourceCheckEnabled ? [toolNames.sourceCheck] : []),
			...(fetchContentEnabled ? [toolNames.fetchContent] : []),
		]);
		const searchQueryDescription = webSearchEnabled
			? `Get content for this query (${toolNames.webSearch})`
			: "Get content for a stored search query";
		pi.registerTool(getContentTool(env, initConfig, storedContentSources, searchQueryDescription));
	}

	if (isCommandEnabled(initConfig, "websearch")) pi.registerCommand("websearch", websearchCommand(env));
	if (isCommandEnabled(initConfig, "curator")) pi.registerCommand("curator", curatorCommand(env));
	if (isCommandEnabled(initConfig, "google-account")) pi.registerCommand("google-account", googleAccountCommand(env));
	if (isCommandEnabled(initConfig, "search")) pi.registerCommand("search", searchResultsCommand());
}
