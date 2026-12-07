import type { AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@yunuspi/coding-agent";
import { Box, Text, type KeyId } from "@yunuspi/tui";
import { Type, type TSchema } from "typebox";
import { StringEnum } from "@yunuspi/ai/compat";
import type { ExtractOptions } from "./extract.ts";
import { RESOLVED_SEARCH_PROVIDERS, SEARCH_PROVIDERS } from "./gemini-search.ts";
import { buildSearchErrorPlan, type SearchErrorDetails } from "./render-search-error.ts";
import type { ToolNames } from "./search-config.ts";
import type { RecencyFilter } from "./source-check.ts";

export type ExtensionTheme = ExtensionContext["ui"]["theme"];
export type ToolReturn = AgentToolResult<Record<string, unknown>>;
export type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

/** What the tools and commands need from this session's registration. */
export interface WebEnv {
	pi: ExtensionAPI;
	toolNames: ToolNames;
	/** Names as registered this session, so fetch failure guidance never points
		* at tools that are disabled or were renamed after init. */
	fetchToolNames: ExtractOptions["toolNames"];
	getSearchContentEnabled: boolean;
	curateKey: KeyId;
}

/** Keeps parameter inference for definitions that index.ts registers. */
export const webTool = <TParams extends TSchema>(definition: ToolDefinition<TParams, any>) => definition;

export const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);
export const isAbortError = (err: unknown): boolean => errorMessage(err).toLowerCase().includes("abort");

export const textResult = (text: string, details: Record<string, unknown>): ToolReturn => ({ content: [{ type: "text", text }], details });
export const errorResult = (message: string, error = message): ToolReturn => textResult(`Error: ${message}`, { error });

export const textOf = (result: AgentToolResult<unknown>): string => result.content.find((c) => c.type === "text")?.text || "";
/** At most `max` characters, the ellipsis included. */
export const ellipsize = (text: string, max: number): string => text.length > max ? text.slice(0, max - 3) + "..." : text;
/** The first `max` characters, then an ellipsis when more follow. */
export const clip = (text: string, max: number): string => text.length > max ? text.slice(0, max) + "..." : text;
export const progressBar = (progress: number): string => "█".repeat(Math.floor(progress * 10)) + "░".repeat(10 - Math.floor(progress * 10));

/** Error and cancel view shared by every renderResult, so Ctrl+O
	* (app.tools.expand) reveals diagnostics instead of a dead-end single line. */
export function renderToolError(details: SearchErrorDetails & { error: string }, expanded: boolean, theme: ExtensionTheme) {
	const plan = buildSearchErrorPlan(details);
	if (!plan) return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
	if (expanded) {
		return new Text(plan.expanded.map((l, i) => i === 0 ? theme.fg("error", l) : theme.fg("toolOutput", l)).join("\n"), 0, 0);
	}
	const box = new Box(1, 0, (t) => theme.bg("toolErrorBg", t));
	box.addChild(new Text(theme.fg("error", plan.expanded[0]), 0, 0));
	for (const line of plan.collapsed) {
		box.addChild(new Text(theme.fg("dim", line), 0, 0));
	}
	if (plan.expandHint) {
		box.addChild(new Text(theme.fg("muted", plan.expandHint), 0, 0));
	}
	return box;
}

export function searchProviderSchema(description: string) {
	return Type.Union([
		StringEnum([...SEARCH_PROVIDERS]),
		Type.Array(StringEnum([...RESOLVED_SEARCH_PROVIDERS]), { minItems: 1 }),
	], { description });
}

export function normalizeRecencyFilter(value: unknown): RecencyFilter | undefined {
	return value === "day" || value === "week" || value === "month" || value === "year"
		? value
		: undefined;
}

export function normalizeQueryList(queryList: unknown[]): string[] {
	return queryList.flatMap((query) => (typeof query === "string" && query.trim()) || []);
}

// Some local models serialize a multi-query list into the single-string `query`
// field as a JSON array (query: "[\"a\", \"b\"]") instead of using the
// `queries` parameter. Forwarding that raw string verbatim makes every backend
// search for the literal array text and return zero results, with no signal to
// the model that its argument shape was wrong. Expand a string that parses as a
// JSON array of strings so each element is searched independently.
function expandQueryString(query: unknown): string[] {
	if (typeof query !== "string") return [];
	const trimmed = query.trim();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			// Only expand an unambiguously string-only array. Mixed or non-string
			// arrays are kept as the literal query so we never silently drop
			// members or collapse them into an empty search.
			if (Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === "string")) {
				return parsed
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0);
			}
		} catch {
			// Not JSON — treat as a literal query string.
		}
	}
	return [query];
}

/** The queries a web_search call asks for, from either parameter. */
export function queriesFrom(input: { query?: unknown; queries?: unknown }): string[] {
	return normalizeQueryList(Array.isArray(input.queries)
		? input.queries
		: (input.query !== undefined ? expandQueryString(input.query) : []));
}
