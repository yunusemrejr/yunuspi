import { StringEnum } from "@yunuspi/ai/compat";
import { Text } from "@yunuspi/tui";
import { Type } from "typebox";
import { findContent, type FindMode } from "./content-find.ts";
import type { ExtractedContent } from "./extract.ts";
import { getMaxInlineContentChars, type WebSearchConfig } from "./search-config.ts";
import { getResearchArtifact } from "./source-check.ts";
import { getResult, type QueryResultData } from "./storage.ts";
import { clip, errorMessage, renderToolError, textOf, textResult, webTool, type ExtensionTheme, type ToolReturn, type WebEnv } from "./tool-support.ts";

function normalizeFindQueries(value: string | string[]): string[] {
	const queries = (Array.isArray(value) ? value : [value]).map(query => query.trim()).filter(Boolean);
	if (queries.length === 0) throw new Error("findText must contain at least one non-empty string");
	return queries;
}

interface GetSearchContentParams {
	responseId: string;
	query?: string;
	queryIndex?: number;
	url?: string;
	urlIndex?: number;
	offset?: number;
	limit?: number;
	findText?: string | string[];
	findMode?: FindMode;
}

type RawGetSearchContentParams = Omit<GetSearchContentParams, "findMode"> & { findMode?: unknown };

function normalizeFindMode(value: unknown): FindMode | undefined {
	if (value === undefined) return undefined;
	if (value === "exact" || value === "case-insensitive" || value === "fuzzy") return value;
	throw new Error('findMode must be "exact", "case-insensitive", or "fuzzy"');
}

function normalizeGetSearchContentParams(params: RawGetSearchContentParams): GetSearchContentParams {
	const normalized: GetSearchContentParams = { ...params, findMode: normalizeFindMode(params.findMode) };

	if (normalized.query?.trim() === "") delete normalized.query;
	if (normalized.url?.trim() === "") delete normalized.url;

	if (normalized.findText !== undefined) {
		delete normalized.offset;
		delete normalized.limit;
	}

	return normalized;
}

function formatInputValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") return Number.isNaN(value) ? "NaN" : String(value);
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return String(value);
	}
}

function formatFullResults(queryData: QueryResultData): string {
	let output = `## Results for: "${queryData.query}"\n\n`;
	if (queryData.answer) {
		output += `${queryData.answer}\n\n---\n\n`;
	}
	for (const r of queryData.results) {
		output += `### ${r.title}\n${r.url}\n\n`;
	}
	return output;
}

/** Passages matching findText; `subject` names the searched content in a failure. */
function findPassages(content: string, params: GetSearchContentParams, subject: string, details: Record<string, unknown>, errorDetails: Record<string, unknown>, heading = ""): ToolReturn {
	const findMode = params.findMode ?? "case-insensitive";
	try {
		const { text, ...findDetails } = findContent(content, normalizeFindQueries(params.findText!), findMode);
		return textResult(heading + text, { ...details, findMode, ...findDetails });
	} catch (err) {
		const error = errorMessage(err);
		return textResult(
			`Unable to find ${formatInputValue(params.findText)} in ${subject} for responseId ${formatInputValue(params.responseId)}: ${error}. Check findText and use a supported findMode.`,
			{ error, ...errorDetails },
		);
	}
}

/** The requested character slice, or the reply explaining why the range is invalid. */
function sliceContent(content: string, params: GetSearchContentParams, maxLimit: number, subject: string, rangeSubject: string) {
	const offset = params.offset ?? 0;
	const limit = params.limit ?? maxLimit;
	if (!Number.isInteger(offset) || offset < 0) {
		return { invalid: textResult(`Invalid offset: received ${formatInputValue(offset)} for ${subject}; offset must be a non-negative integer. Use 0 or a larger integer.`, { error: "Invalid offset", offset }) };
	}
	if (!Number.isInteger(limit) || limit <= 0 || limit > maxLimit) {
		return { invalid: textResult(`Invalid limit: received ${formatInputValue(limit)} for ${subject}; limit must be an integer from 1 to ${maxLimit}. Use a value in that range.`, { error: "Invalid limit", limit, maxLimit }) };
	}
	if (offset > content.length) {
		return { invalid: textResult(`Offset ${offset} is out of range for ${rangeSubject}. Received offset ${offset}; valid range is 0-${content.length}. Use an offset within that range.`, { error: "Offset out of range", offset, contentLength: content.length }) };
	}
	const endOffset = Math.min(offset + limit, content.length);
	const text = content.slice(offset, endOffset);
	const hasMore = endOffset < content.length;
	return {
		text,
		offset,
		endOffset,
		hasMore,
		details: { offset, limit, returnedChars: text.length, nextOffset: hasMore ? endOffset : null, truncated: hasMore },
	};
}

function researchContent(params: GetSearchContentParams, maxLimit: number, sources: string): ToolReturn {
	const responseId = formatInputValue(params.responseId);
	const artifact = getResearchArtifact(params.responseId);
	if (!artifact) {
		return textResult(`Error: stored research artifact for responseId ${responseId} was not found. Use a responseId returned by ${sources}.`, { error: "Artifact not found", responseId: params.responseId });
	}
	const serialized = JSON.stringify(artifact, null, 2);
	const details = { responseId: artifact.id, type: "research", contentLength: serialized.length };
	if (params.findText !== undefined) {
		return findPassages(serialized, params, "research artifact", details, { responseId: params.responseId, type: "research" });
	}
	const slice = sliceContent(serialized, params, maxLimit, `responseId ${responseId}`, `responseId ${responseId}`);
	return slice.invalid ?? textResult(slice.text, { ...details, ...slice.details });
}

function queryContent(params: GetSearchContentParams, queries: QueryResultData[]): ToolReturn {
	const responseId = formatInputValue(params.responseId);
	const indexed = () => queries.map((q, i) => `${i}: "${q.query}"`).join(", ") || "none";
	let queryData: QueryResultData | undefined;

	if (params.query !== undefined) {
		queryData = queries.find((q) => q.query === params.query);
		if (!queryData) {
			const available = queries.map((q) => `"${q.query}"`).join(", ");
			return textResult(`Query ${formatInputValue(params.query)} was not found for responseId ${responseId}. Received query=${formatInputValue(params.query)}. Available queries: ${available || "none"}. Use one of the available queries or queryIndex.`, { error: "Query not found" });
		}
	} else if (params.queryIndex !== undefined) {
		queryData = queries[params.queryIndex];
		if (!queryData) {
			return textResult(`Query index ${formatInputValue(params.queryIndex)} is out of range for responseId ${responseId}. Received queryIndex=${formatInputValue(params.queryIndex)}; valid indexes are 0-${queries.length - 1}. Available queries: ${indexed()}. Use one of the available indexes.`, { error: "Index out of range" });
		}
	} else {
		return textResult(`Specify query or queryIndex for responseId ${responseId}. Available queries: ${indexed()}.`, { error: "No query specified" });
	}

	if (queryData.error) {
		return textResult(`Error retrieving query ${formatInputValue(queryData.query)} from responseId ${responseId}: ${queryData.error}. Check the stored search result and retry with another query or queryIndex if needed.`, { error: queryData.error, query: queryData.query });
	}

	const fullResults = formatFullResults(queryData);
	const details = { query: queryData.query, resultCount: queryData.results.length };
	if (params.findText !== undefined) {
		return findPassages(fullResults, params, `query ${formatInputValue(queryData.query)}`, details, { query: queryData.query });
	}
	return textResult(fullResults, details);
}

function urlContent(params: GetSearchContentParams, urls: ExtractedContent[], maxLimit: number, toolName: string): ToolReturn {
	const responseId = formatInputValue(params.responseId);
	const indexed = () => urls.map((u, i) => `${i}: ${u.url}`).join("\n  ") || "  none";
	let urlData: ExtractedContent | undefined;
	let selectedUrlIndex = -1;

	if (params.url !== undefined) {
		selectedUrlIndex = urls.findIndex((u) => u.url === params.url);
		urlData = urls[selectedUrlIndex];
		if (!urlData) {
			const available = urls.map((u) => u.url).join("\n  ");
			return textResult(`URL ${formatInputValue(params.url)} was not found for responseId ${responseId}. Received url=${formatInputValue(params.url)}. Available URLs:\n  ${available || "  none"}\nUse one of the available URLs or urlIndex.`, { error: "URL not found" });
		}
	} else if (params.urlIndex !== undefined) {
		selectedUrlIndex = params.urlIndex;
		urlData = urls[selectedUrlIndex];
		if (!urlData) {
			return textResult(`URL index ${formatInputValue(params.urlIndex)} is out of range for responseId ${responseId}. Received urlIndex=${formatInputValue(params.urlIndex)}; valid indexes are 0-${urls.length - 1}. Available URLs:\n  ${indexed()}\nUse one of the available indexes.`, { error: "Index out of range" });
		}
	} else {
		return textResult(`Specify url or urlIndex for responseId ${responseId}. Available URLs:\n  ${indexed()}`, { error: "No URL specified" });
	}

	const url = formatInputValue(urlData.url);
	if (urlData.error) {
		return textResult(`Error retrieving URL ${url} from responseId ${responseId}: ${urlData.error}. Check the stored fetch result and retry with another URL or urlIndex if needed.`, { error: urlData.error, url: urlData.url });
	}

	const heading = `# ${urlData.title || urlData.url}\n\n`;
	const details = { url: urlData.url, title: urlData.title, contentLength: urlData.content.length };
	if (params.findText !== undefined) {
		return findPassages(urlData.content, params, `URL ${url}`, details, { url: urlData.url }, heading);
	}

	const slice = sliceContent(urlData.content, params, maxLimit, `URL ${url}`, `URL ${url} in responseId ${responseId}`);
	if (slice.invalid) return slice.invalid;
	let text = heading + slice.text;
	if (slice.hasMore || slice.offset > 0) {
		text += `\n\n---\nShowing chars ${slice.offset}-${slice.endOffset} of ${urlData.content.length}.`;
		if (slice.hasMore) {
			text += ` Use ${toolName}({ responseId: "${params.responseId}", urlIndex: ${selectedUrlIndex}, offset: ${slice.endOffset}, limit: ${slice.details.limit} }) for the next slice.`;
		}
	}
	return textResult(text, { ...details, ...slice.details });
}

function renderContentCall(args: unknown, theme: ExtensionTheme) {
	const { responseId, query, queryIndex, url, urlIndex, offset, findText } = args as {
		responseId: string;
		query?: string;
		queryIndex?: number;
		url?: string;
		urlIndex?: number;
		offset?: number;
		findText?: string | string[];
	};
	let target = "";
	if (query) target = `query="${query}"`;
	else if (queryIndex !== undefined) target = `queryIndex=${queryIndex}`;
	else if (url) target = url.length > 30 ? url.slice(0, 27) + "..." : url;
	else if (urlIndex !== undefined) target = `urlIndex=${urlIndex}`;
	if (offset !== undefined) target += target ? ` @ ${offset}` : `offset=${offset}`;
	if (findText !== undefined) {
		const queries = Array.isArray(findText) ? findText : [findText];
		target += `${target ? " · " : ""}find ${queries.length}`;
	}
	return new Text(theme.fg("toolTitle", theme.bold("get_content ")) + theme.fg("accent", target || responseId.slice(0, 8)), 0, 0);
}

function renderContentResult(result: ToolReturn, { expanded }: { expanded: boolean }, theme: ExtensionTheme) {
	const details = result.details as {
		error?: string;
		query?: string;
		url?: string;
		title?: string;
		resultCount?: number;
		contentLength?: number;
		offset?: number;
		returnedChars?: number;
		nextOffset?: number | null;
		matchCount?: number;
		returnedMatches?: number;
	};

	if (details?.error) {
		const extras: string[] = [];
		if (details.query) extras.push(`query: ${details.query}`);
		if (details.url) extras.push(`url: ${details.url}`);
		else if (details.title) extras.push(`resource: ${details.title}`);
		return renderToolError({ error: details.error, extraLines: extras }, expanded, theme);
	}

	let statusLine: string;
	if (typeof details?.matchCount === "number") {
		statusLine = theme.fg("success", details?.title || details?.query || "Content") + theme.fg("muted", ` (${details.matchCount} matches, ${details.returnedMatches ?? 0} shown)`);
	} else if (details?.query) {
		statusLine = theme.fg("success", `"${details.query}"`) + theme.fg("muted", ` (${details.resultCount} results)`);
	} else {
		const start = details?.offset ?? 0;
		const returned = details?.returnedChars ?? details?.contentLength ?? 0;
		const end = start + returned;
		const slice = details?.nextOffset !== undefined || start > 0
			? `, showing ${start}-${end}`
			: "";
		statusLine = theme.fg("success", details?.title || "Content") + theme.fg("muted", ` (${details?.contentLength ?? 0} chars${slice})`);
	}

	if (!expanded) {
		return new Text(statusLine, 0, 0);
	}

	return new Text(statusLine + "\n" + theme.fg("dim", clip(textOf(result), 500)), 0, 0);
}

export function getContentTool(env: WebEnv, config: WebSearchConfig, storedContentSources: string, searchQueryDescription: string) {
	const { toolNames } = env;
	const maxInlineContentChars = getMaxInlineContentChars(config);
	return webTool({
		name: toolNames.getSearchContent,
		label: "Get Search Content",
		description: `Retrieve bounded content slices or find matching passages in a previous ${storedContentSources} call.`,
		promptSnippet:
			`Use after ${storedContentSources} to retrieve stored content via responseId. Use findText to locate passages without paging through the full content.`,
		parameters: Type.Object({
			responseId: Type.String({ description: `The responseId from ${storedContentSources}` }),
			query: Type.Optional(Type.String({ description: searchQueryDescription })),
			queryIndex: Type.Optional(Type.Integer({ minimum: 0, description: "Get content for query at index" })),
			url: Type.Optional(Type.String({ description: "Get content for this URL" })),
			urlIndex: Type.Optional(Type.Integer({ minimum: 0, description: "Get content for URL at index" })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset for fetched URL content slices (default 0). Ignored when findText is supplied." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: maxInlineContentChars, description: "Maximum characters to return for fetched URL content slices (default and max are set by maxInlineContentChars). Ignored when findText is supplied." })),
			findText: Type.Optional(Type.Union([
				Type.String({ minLength: 1, maxLength: 500 }),
				Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 10 }),
			], { description: "Text or texts to find in the selected stored content. When supplied, offset and limit are ignored." })),
			findMode: Type.Optional(StringEnum(["exact", "case-insensitive", "fuzzy"], { description: "Matching mode for findText (default: case-insensitive). Requires findText." })),
		}),

		async execute(_toolCallId, rawParams): Promise<ToolReturn> {
			const params = normalizeGetSearchContentParams(rawParams);
			if (params.findMode !== undefined && params.findText === undefined) {
				return textResult(`findMode ${formatInputValue(params.findMode)} requires findText; provide findText or omit findMode.`, { error: "findMode requires findText" });
			}
			const data = getResult(params.responseId);
			if (!data) {
				return textResult(`Error: No stored results for responseId ${formatInputValue(params.responseId)}. Use a responseId returned by ${storedContentSources}.`, { error: "Not found", responseId: params.responseId });
			}
			if (data.type === "research") return researchContent(params, maxInlineContentChars, storedContentSources);
			if (data.type === "search" && data.queries) return queryContent(params, data.queries);
			if (data.type === "fetch" && data.urls) return urlContent(params, data.urls, maxInlineContentChars, toolNames.getSearchContent);
			return textResult(`Invalid stored data for responseId ${formatInputValue(params.responseId)}: received type ${formatInputValue(data.type)}. Use a responseId returned by ${storedContentSources}.`, { error: "Invalid data" });
		},

		renderCall: renderContentCall,
		renderResult: (result, options, theme) => renderContentResult(result as ToolReturn, options, theme),
	});
}
