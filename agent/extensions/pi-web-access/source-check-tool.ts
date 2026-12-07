import { StringEnum } from "@yunuspi/ai/compat";
import { Type } from "typebox";
import { resolveRequestedProvider } from "./curator-providers.ts";
import type { ExtractedContent } from "./extract.ts";
import { search } from "./gemini-search.ts";
import { verifyClaim } from "./jev-judgments.ts";
import { fetchAllContent, withRegisteredFetchOptions } from "./page-fetch.ts";
import type { SearchResult } from "./perplexity.ts";
import { buildResearchArtifact, SOURCE_CHECK_LIMITS, storeResearchArtifact, withClaimAssessment, type ResearchArtifact } from "./source-check.ts";
import { errorMessage, errorResult, isAbortError, normalizeQueryList, normalizeRecencyFilter, searchProviderSchema, textResult, webTool, type WebEnv } from "./tool-support.ts";
import { runWithProxy } from "./utils.ts";
import { bindWebUsage } from "./web-usage.ts";

function formatSourceCheckResult(artifact: ResearchArtifact, getSearchContentTool: string | null): string {
	const assessment = artifact.claims?.[0];
	const lines = [`# Source check: ${artifact.query}`, ""];
	if (assessment) {
		lines.push(`**Status:** ${assessment.status}${assessment.candidate_passages ? " (lexical retrieval; semantic verdict unverified)" : ` (confidence ${assessment.confidence.toFixed(2)})`}`);
		lines.push(`**Rationale:** ${assessment.rationale}`);
		if (assessment.supporting_passages.length > 0) lines.push(`**Supporting passages:** ${assessment.supporting_passages.join(", ")}`);
		if (assessment.contradicting_passages.length > 0) lines.push(`**Contradicting passages:** ${assessment.contradicting_passages.join(", ")}`);
		if (assessment.candidate_passages?.length) lines.push(`**Candidate passages to inspect:** ${assessment.candidate_passages.join(", ")}`);
		lines.push("");
	}
	if (artifact.sources.length > 0) {
		lines.push("## Sources");
		for (const source of artifact.sources) lines.push(`${source.rank}. [URL-type hint: ${source.quality}] ${source.title}\n   ${source.url}`);
		lines.push("");
	}
	if (artifact.errors?.length) lines.push(`Search errors: ${artifact.errors.map((entry) => `${entry.query}: ${entry.error}`).join("; ")}`);
	if (artifact.limitations?.length) lines.push(`Evidence limits: ${artifact.limitations.join(" ")}`);
	lines.push(getSearchContentTool
		? `Artifact responseId: ${artifact.id} (retrievable via ${getSearchContentTool}).`
		: `Artifact responseId: ${artifact.id}. Content retrieval is not registered.`);
	return lines.join("\n");
	return lines.join("\n");
}

export function sourceCheckTool(env: WebEnv) {
	const { pi } = env;
	return webTool({
		name: env.toolNames.sourceCheck,
		label: "Source Check",
		description: "Retrieve bounded source evidence and exact passage citations for a claim. Keyword matching identifies candidates; inspect qualifications before concluding support or contradiction.",
		promptSnippet: "Find exact source passages for claim review; lexical matches are not verified conclusions.",
		parameters: Type.Object({
			claim: Type.String({ maxLength: SOURCE_CHECK_LIMITS.query, description: "The complete assertion to check against web sources." }),
			queries: Type.Optional(Type.Array(Type.String({ maxLength: SOURCE_CHECK_LIMITS.query }), { maxItems: 8, description: "Search queries (default: the claim)." })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Results per query (default: 5, max: 20)." })),
			fetchContent: Type.Optional(Type.Boolean({ description: "Fetch up to 5 result pages for exact passage extraction." })),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"], { description: "Filter by recency." })),
			domainFilter: Type.Optional(Type.Array(Type.String(), { description: "Limit to domains; prefix with - to exclude." })),
			provider: Type.Optional(searchProviderSchema("Search provider or non-empty list of providers to search simultaneously; all fans out to available general providers")),
			proxy: Type.Optional(Type.String({
				description: "http(s) proxy URL (e.g. http://host:port) used for every outbound request in this call (search APIs and result-page fetches). Empty string forces direct access.",
			})),
		}),
		async execute(_callId, params, signal, _onUpdate, ctx) {
			const onUsage = ctx ? bindWebUsage(pi, ctx, "source_check") : undefined;
			const proxy = typeof params.proxy === "string" ? params.proxy : undefined;
			return runWithProxy(proxy, async () => {
				const claim = typeof params.claim === "string" ? params.claim.trim() : "";
				if (!claim) return errorResult("'claim' is required.", "Missing claim");

				const requestedQueries = Array.isArray(params.queries) ? normalizeQueryList(params.queries) : [];
				const queries = (requestedQueries.length > 0 ? requestedQueries : [claim]).slice(0, 8);
				const numResults = typeof params.numResults === "number" && Number.isFinite(params.numResults)
			? Math.min(20, Math.max(1, Math.floor(params.numResults)))
			: 5;
				const domainFilter = Array.isArray(params.domainFilter)
			? params.domainFilter.filter((domain): domain is string => typeof domain === "string")
			: undefined;
				const recencyFilter = normalizeRecencyFilter(params.recencyFilter);
				const resultsByUrl = new Map<string, SearchResult>();
				const summaries: string[] = [];
				const errors: Array<{ query: string; error: string }> = [];
				let provider: string | undefined;


				for (const query of queries) {
					if (signal?.aborted) break;
					try {
						const response = await search(query, {
							provider: resolveRequestedProvider(params.provider),
							numResults,
							recencyFilter,
							domainFilter,
							signal,
							extensionContext: ctx,
							onUsage,
						});
						if (signal?.aborted) break;
						provider ??= response.provider;
						if (response.answer) summaries.push(`${query}: ${response.answer}`);
						for (const result of response.results) {
							if (!resultsByUrl.has(result.url)) resultsByUrl.set(result.url, result);
						}
					} catch (err) {
						if (signal?.aborted || isAbortError(err)) break;
						errors.push({ query, error: errorMessage(err).slice(0, 1000) });
					}
				}

				const results = [...resultsByUrl.values()].slice(0, 20).map((result, index) => ({ ...result, rank: index + 1 }));
				let fetched: ExtractedContent[] = [];
				if (params.fetchContent && results.length > 0) {
					const urls = results.slice(0, 5).map((result) => result.url);
					try {
						fetched = await fetchAllContent(urls, signal, withRegisteredFetchOptions({ onUsage }, env.fetchToolNames, proxy));
					} catch (err) {
						if (signal?.aborted || isAbortError(err)) throw err;
						fetched = urls.map((url) => ({ url, title: "", content: "", error: errorMessage(err) }));
					}
				}
				const artifact = withClaimAssessment(buildResearchArtifact({
					query: claim,
					provider,
					summary: summaries.length > 0 ? summaries.join("\n\n") : undefined,
					results,
					fetched,
					recency: recencyFilter,
					domainFilter,
				}), [claim]);
				const jev = await verifyClaim(artifact, claim, pi, signal);
				if (errors.length > 0) artifact.errors = errors;
				storeResearchArtifact(artifact);
				pi.appendEntry("web-search-results", {
					id: artifact.id,
					type: "research",
					timestamp: artifact.timestamp,
					artifact,
				});
				return textResult(
					formatSourceCheckResult(artifact, env.getSearchContentEnabled ? env.toolNames.getSearchContent : null) + (jev ? `\n\n${jev}` : ""),
					{ responseId: artifact.id, artifact, sourceCount: artifact.sources.length, passageCount: artifact.passages.length, ...(jev ? { jev } : {}) },
				);
			});
		},
	});
}
