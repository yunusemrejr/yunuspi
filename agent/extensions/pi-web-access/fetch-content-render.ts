import type { AgentToolResult } from "@yunuspi/coding-agent";
import { Text } from "@yunuspi/tui";
import { normalizeFetchContentParams } from "./fetch-params.ts";
import { clip, ellipsize, progressBar, renderToolError, textOf, type ExtensionTheme } from "./tool-support.ts";
import { formatSeconds } from "./utils.ts";

export function renderFetchCall(args: unknown, theme: ExtensionTheme) {
	const { urlList, options } = normalizeFetchContentParams(args as Parameters<typeof normalizeFetchContentParams>[0]);
	const { prompt, timestamp, frames, model, mode, auth } = options;
	const title = theme.fg("toolTitle", theme.bold("fetch "));
	if (urlList.length === 0) return new Text(title + theme.fg("error", "(no URL)"), 0, 0);
	const lines: string[] = [];
	if (urlList.length === 1) {
		lines.push(title + theme.fg("accent", ellipsize(urlList[0], 60)));
	} else {
		lines.push(title + theme.fg("accent", `${urlList.length} URLs`));
		for (const u of urlList.slice(0, 5)) lines.push(theme.fg("muted", "  " + ellipsize(u, 60)));
		if (urlList.length > 5) lines.push(theme.fg("muted", `  ... and ${urlList.length - 5} more`));
	}
	const option = (label: string, value: string, color: "warning" | "muted" = "warning") =>
		lines.push(theme.fg("dim", `  ${label}: `) + theme.fg(color, value));
	if (mode && mode !== "readable") option("mode", mode);
	if (timestamp) option("timestamp", timestamp);
	if (typeof frames === "number") option("frames", String(frames));
	if (prompt) option("prompt", `"${ellipsize(prompt, 250)}"`, "muted");
	if (model) option("model", model);
	if (auth !== undefined) option("auth", auth === true ? "true" : String(auth));
	return new Text(lines.join("\n"), 0, 0);
}

type FetchDetails = {
	urlCount?: number;
	successful?: number;
	totalChars?: number;
	error?: string;
	title?: string;
	truncated?: boolean;
	responseId?: string;
	phase?: string;
	progress?: number;
	hasImage?: boolean;
	imageCount?: number;
	prompt?: string;
	timestamp?: string;
	frames?: number;
	duration?: number;
	urls?: string[];
};

export function renderFetchResult(
	result: AgentToolResult<unknown>,
	{ expanded, isPartial }: { expanded: boolean; isPartial: boolean },
	theme: ExtensionTheme,
	getSearchContentEnabled: boolean,
) {
	const details = result.details as FetchDetails;

	if (isPartial) {
		return new Text(theme.fg("accent", `[${progressBar(details?.progress ?? 0)}] ${details?.phase || "fetching"}`), 0, 0);
	}

	if (details?.error) {
		const extras: string[] = [];
		if (typeof details.urlCount === "number" || typeof details.successful === "number") {
			extras.push(`urls: ${details.successful ?? 0}/${details.urlCount ?? 0} succeeded`);
		}
		if (details.responseId) extras.push(`response id: ${details.responseId}`);
		if (details.urls && details.urls.length > 0) {
			for (const u of details.urls.slice(0, 8)) extras.push(`  ▸ ${u}`);
			if (details.urls.length > 8) extras.push(`  ... and ${details.urls.length - 8} more`);
		}
		return renderToolError({ error: details.error, extraLines: extras }, expanded, theme);
	}

	if (details?.urlCount === 1) {
		const title = details?.title || "Untitled";
		const imgCount = details?.imageCount ?? (details?.hasImage ? 1 : 0);
		const imageBadge = imgCount > 1
		? theme.fg("accent", ` [${imgCount} images]`)
		: imgCount === 1
			? theme.fg("accent", " [image]")
			: "";
		let statusLine = theme.fg("success", title) + theme.fg("muted", ` (${details?.totalChars ?? 0} chars)`) + imageBadge;
		if (details?.truncated) {
			statusLine += theme.fg("warning", " [truncated]");
		}
		if (typeof details?.duration === "number") {
			statusLine += theme.fg("muted", ` | ${formatSeconds(Math.floor(details.duration))} total`);
		}
		const textContent = textOf(result);
		if (!expanded) return new Text(statusLine + "\n" + theme.fg("dim", clip(textContent, 200)), 0, 0);
		const lines = [statusLine];
		if (details?.prompt) lines.push(theme.fg("dim", `  prompt: "${ellipsize(details.prompt, 250)}"`));
		if (details?.timestamp) lines.push(theme.fg("dim", `  timestamp: ${details.timestamp}`));
		if (typeof details?.frames === "number") lines.push(theme.fg("dim", `  frames: ${details.frames}`));
		lines.push(theme.fg("dim", clip(textContent, 500)));
		return new Text(lines.join("\n"), 0, 0);
	}

	const countColor = (details?.successful ?? 0) > 0 ? "success" : "error";
	const statusLine = theme.fg(countColor, `${details?.successful}/${details?.urlCount} URLs`) + theme.fg("muted", getSearchContentEnabled ? " (content stored)" : " (content fetched)");
	if (!expanded) return new Text(statusLine, 0, 0);
	return new Text(statusLine + "\n" + theme.fg("dim", clip(textOf(result), 500)), 0, 0);
}
