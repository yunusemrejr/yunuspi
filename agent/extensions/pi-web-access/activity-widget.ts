import type { ExtensionContext } from "@yunuspi/coding-agent";
import { truncateToWidth } from "@yunuspi/tui";
import { activityMonitor, type ActivityEntry } from "./activity.ts";
import type { ExtensionTheme } from "./tool-support.ts";

let visible = false;
let unsubscribe: (() => void) | null = null;

function updateWidget(ctx: ExtensionContext): void {
	const theme = ctx.ui.theme;
	const entries = activityMonitor.getEntries();
	const lines: string[] = [];

	lines.push(theme.fg("accent", "─── Web Search Activity " + "─".repeat(36)));

	if (entries.length === 0) {
		lines.push(theme.fg("muted", "  No activity yet"));
	} else {
		for (const e of entries) {
			lines.push("  " + formatEntryLine(e, theme));
		}
	}

	lines.push(theme.fg("accent", "─".repeat(60)));

	const rateInfo = activityMonitor.getRateLimitInfo();
	const resetMs = rateInfo.oldestTimestamp ? Math.max(0, rateInfo.oldestTimestamp + rateInfo.windowMs - Date.now()) : 0;
	const resetSec = Math.ceil(resetMs / 1000);
	lines.push(
		theme.fg("muted", `Rate: ${rateInfo.used}/${rateInfo.max}`) +
		(resetMs > 0 ? theme.fg("dim", ` (resets in ${resetSec}s)`) : ""),
	);

	ctx.ui.setWidget("web-activity", lines);
}

function formatEntryLine(
	entry: ActivityEntry,
	theme: ExtensionTheme,
): string {
	const typeStr = entry.type === "api" ? "API" : "GET";
	const target =
		entry.type === "api"
			? `"${truncateToWidth(entry.query || "", 28, "")}"`
			: truncateToWidth(entry.url?.replace(/^https?:\/\//, "") || "", 30, "");

	const duration = entry.endTime
		? `${((entry.endTime - entry.startTime) / 1000).toFixed(1)}s`
		: `${((Date.now() - entry.startTime) / 1000).toFixed(1)}s`;

	let statusStr: string;
	let indicator: string;
	if (entry.error) {
		statusStr = "err";
		indicator = theme.fg("error", "✗");
	} else if (entry.status === null) {
		statusStr = "...";
		indicator = theme.fg("warning", "⋯");
	} else if (entry.status === 0) {
		statusStr = "abort";
		indicator = theme.fg("muted", "○");
	} else {
		statusStr = String(entry.status);
		indicator = entry.status >= 200 && entry.status < 300 ? theme.fg("success", "✓") : theme.fg("error", "✗");
	}

	return `${typeStr.padEnd(4)} ${target.padEnd(32)} ${statusStr.padStart(5)} ${duration.padStart(5)} ${indicator}`;
}

function show(ctx: ExtensionContext): void {
	unsubscribe = activityMonitor.onUpdate(() => updateWidget(ctx));
	updateWidget(ctx);
}

export function toggleActivityWidget(ctx: ExtensionContext): void {
	visible = !visible;
	if (visible) {
		show(ctx);
	} else {
		unsubscribe?.();
		unsubscribe = null;
		ctx.ui.setWidget("web-activity", undefined);
	}
}

/** Clear activity for a new session context, or hide the widget when there is none. */
export function resetActivityWidget(ctx?: ExtensionContext): void {
	// Unsubscribe before clear() to avoid callback with stale ctx
	unsubscribe?.();
	unsubscribe = null;
	activityMonitor.clear();
	if (!ctx) visible = false;
	else if (visible) show(ctx);
}
