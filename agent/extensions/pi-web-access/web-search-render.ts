import type { AgentToolResult } from "@yunuspi/coding-agent";
import { Box, Text } from "@yunuspi/tui";
import type { CancelledQueryDetail, SearchErrorDetails } from "./render-search-error.ts";
import type { SummaryWorkflow } from "./search-return.ts";
import { clip, ellipsize, progressBar, renderToolError, textOf, type ExtensionTheme } from "./tool-support.ts";

type QueryDetail = {
	query: string;
	provider: string | null;
	answer: string | null;
	sources: Array<{ title: string; url: string }>;
	error: string | null;
};

type SearchDetails = {
	queryCount?: number;
	successfulQueries?: number;
	totalResults?: number;
	error?: string;
	fetchId?: string;
	fetchUrls?: string[];
	phase?: string;
	progress?: number;
	currentQuery?: string;
	curated?: boolean;
	curatedFrom?: number;
	curatedQueries?: QueryDetail[];
	cancelled?: boolean;
	cancelReason?: string;
	browserConnected?: boolean;
	lastHeartbeatAgeMs?: number | null;
	cancelledQueries?: CancelledQueryDetail[];
	curatorUrl?: string;
	browserOpenError?: string;
	timeoutSeconds?: number;
	shortcut?: string;
	summary?: {
		text: string;
		workflow: SummaryWorkflow;
		model: string | null;
		durationMs: number;
		tokenEstimate: number;
		fallbackUsed: boolean;
		fallbackReason?: string;
		phase?: "summary-model" | "deterministic-fallback";
		edited?: boolean;
	};
};

function renderProgress(details: SearchDetails, theme: ExtensionTheme, curateKey: string) {
	const phase = details?.phase;
	if (phase === "curator-fallback" || phase === "curating" || phase === "waiting-for-approval" || phase === "generating-summary") {
		let lines: string[];
		if (phase === "curator-fallback") {
			lines = [theme.fg("warning", "Open the search curator manually:")];
			if (details.curatorUrl) lines.push(theme.fg("muted", `  ${details.curatorUrl}`));
			if (details.browserOpenError) lines.push(theme.fg("dim", `  auto-open failed: ${details.browserOpenError}`));
		} else {
			lines = [theme.fg("accent", phase === "generating-summary"
				? "generating summary draft..."
				: phase === "waiting-for-approval"
					? "summary draft ready; approve in browser..."
					: "waiting for summary approval in browser...")];
			if (details.curatorUrl) lines.push(theme.fg("muted", `  ${details.curatorUrl}`));
		}
		const timeout = typeof details.timeoutSeconds === "number" ? details.timeoutSeconds : undefined;
		const shortcut = typeof details.shortcut === "string" ? details.shortcut : curateKey;
		lines.push(theme.fg("dim", timeout ? `  auto-submits after ${timeout}s idle; ${shortcut} reopens` : `  ${shortcut} reopens`));
		return new Text(lines.join("\n"), 0, 0);
	}
	const bar = progressBar(details?.progress ?? 0);
	const label = phase === "searching" ? ellipsize(details.currentQuery || "", 40) : phase || "searching";
	return new Text(theme.fg("accent", `[${bar}] ${label}`), 0, 0);
}

function summaryLines(summary: NonNullable<SearchDetails["summary"]>, theme: ExtensionTheme): string[] {
	const metaParts = [
		summary.model ? `model=${summary.model}` : "model=deterministic",
		`duration=${summary.durationMs}ms`,
		`tokens~${summary.tokenEstimate}`,
		summary.fallbackUsed ? "fallback=true" : "fallback=false",
		summary.phase ? `phase=${summary.phase}` : "",
		summary.edited ? "edited=true" : "edited=false",
		summary.fallbackReason ? `reason=${summary.fallbackReason}` : "",
	];
	return [
		"",
		theme.fg("accent", `── Summary (${summary.workflow}) ` + "─".repeat(32)),
		"",
		...summary.text.split("\n").map((line) => `  ${line}`),
		"",
		theme.fg("dim", "  " + metaParts.filter(Boolean).join(" · ")),
	];
}

function curatedLines(queries: QueryDetail[], from: number, theme: ExtensionTheme): string[] {
	const lines = ["", theme.fg("accent", `── Curated Results (${queries.length} of ${from} queries kept) ` + "─".repeat(24))];
	for (const cq of queries) {
		lines.push("");
		const providerLabel = cq.provider ? ` (${cq.provider})` : "";
		lines.push(theme.fg("accent", `  "${ellipsize(cq.query, 65)}"${providerLabel}`));

		if (cq.error) {
			lines.push(theme.fg("error", `  ${cq.error}`));
		} else if (cq.answer) {
			lines.push("", ...cq.answer.split("\n").map((line) => `  ${line}`));
		}

		if (cq.sources.length > 0) {
			lines.push("");
			for (const s of cq.sources) {
				const domain = s.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
				lines.push(theme.fg("muted", `  ▸ ${ellipsize(s.title, 50)}`) + theme.fg("dim", ` · ${domain}`));
			}
		}
	}
	lines.push("");
	return lines;
}

function collapsedPreview(result: AgentToolResult<unknown>, details: SearchDetails, theme: ExtensionTheme): Text[] {
	const summary = details?.summary?.text?.trim() || "";
	if (summary) return [new Text(theme.fg("dim", ellipsize(summary, 120)), 0, 0)];
	const curated = details?.curatedQueries;
	if (curated?.length) {
		const rows = curated.slice(0, 3).map((cq) => {
			const suffix = cq.error ? theme.fg("error", " (error)") : theme.fg("dim", ` · ${cq.sources?.length ?? 0} sources`);
			return new Text(theme.fg("accent", `  "${ellipsize(cq.query, 55)}"`) + suffix, 0, 0);
		});
		if (curated.length > 3) rows.push(new Text(theme.fg("dim", `  ... and ${curated.length - 3} more`), 0, 0));
		return rows;
	}
	const firstContentLine = textOf(result).split("\n").find(l => {
		const t = l.trim();
		return t && !t.startsWith("[") && !t.startsWith("#") && !t.startsWith("---");
	});
	const fallbackLine = (firstContentLine?.trim() || "").replace(/\*\*/g, "");
	return fallbackLine ? [new Text(theme.fg("dim", ellipsize(fallbackLine, 120)), 0, 0)] : [];
}

export function renderSearchResult(
	result: AgentToolResult<unknown>,
	{ expanded, isPartial }: { expanded: boolean; isPartial: boolean },
	theme: ExtensionTheme,
	curateKey: string,
) {
	const details = result.details as SearchDetails;
	if (isPartial) return renderProgress(details, theme, curateKey);
	// Expandable diagnostics: which queries completed, per-query errors, browser
	// connection state, cancel reason. See render-search-error.ts.
	if (details?.error) return renderToolError(details as SearchErrorDetails & { error: string }, expanded, theme);

	const queryInfo = details?.queryCount === 1 ? "" : `${details?.successfulQueries}/${details?.queryCount} queries, `;
	let statusLine = theme.fg("success", `${queryInfo}${details?.totalResults ?? 0} sources`);
	if (details?.curated && details?.curatedFrom) {
		statusLine += theme.fg("muted", ` (${details.queryCount}/${details.curatedFrom} queries curated)`);
	}
	if (details?.fetchId && details?.fetchUrls) {
		statusLine += theme.fg("muted", ` (fetching ${details.fetchUrls.length} URLs)`);
	} else if (details?.fetchId) {
		statusLine += theme.fg("muted", " (content ready)");
	}

	// Build expanded lines first so collapsed view can reference total count
	const lines = [statusLine];
	if (details?.summary?.text) lines.push(...summaryLines(details.summary, theme));

	const queryDetails = details?.curatedQueries;
	if (queryDetails?.length) {
		lines.push(...curatedLines(queryDetails, details.curatedFrom ?? queryDetails.length, theme));
	} else {
		for (const line of clip(textOf(result), 500).split("\n")) lines.push(theme.fg("dim", line));
	}

	if (details?.fetchUrls && details.fetchUrls.length > 0) {
		if (details.curated) {
			lines.push(theme.fg("muted", `Fetching ${details.fetchUrls.length} URLs in background`));
		} else {
			lines.push(theme.fg("muted", "Fetching:"));
			for (const u of details.fetchUrls.slice(0, 5)) lines.push(theme.fg("dim", "  " + ellipsize(u, 60)));
			if (details.fetchUrls.length > 5) lines.push(theme.fg("dim", `  ... and ${details.fetchUrls.length - 5} more`));
		}
	}

	if (expanded) return new Text(lines.join("\n"), 0, 0);

	const box = new Box(1, 0);
	box.addChild(new Text(statusLine, 0, 0));
	const preview = collapsedPreview(result, details, theme);
	for (const row of preview) box.addChild(row);
	const moreLines = Math.max(0, lines.length - 1 - preview.length);
	if (moreLines > 0) {
		box.addChild(new Text(theme.fg("muted", `\n... (${moreLines} more lines, ${lines.length} total, ctrl+o to expand)`), 0, 0));
	}
	return box;
}
