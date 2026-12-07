import { StringEnum, type ImageContent, type TextContent } from "@yunuspi/ai/compat";
import { Type } from "typebox";
import { resolveAuthFetchProfile, type AuthFetchProfile } from "./auth-fetch.ts";
import type { ExtractedContent } from "./extract.ts";
import { renderFetchCall, renderFetchResult } from "./fetch-content-render.ts";
import { normalizeFetchContentParams } from "./fetch-params.ts";
import { screenFetched } from "./jev-judgments.ts";
import { fetchAllContent, publishFetched, stripThumbnails, withRegisteredFetchOptions } from "./page-fetch.ts";
import { answerFromPage } from "./page-query.ts";
import { getMaxInlineContentChars } from "./search-config.ts";
import { generateId } from "./storage.ts";
import { errorMessage, errorResult, textResult, webTool, type ToolReturn, type WebEnv } from "./tool-support.ts";
import { runWithProxy } from "./utils.ts";
import { bindWebUsage, type WebUsageSink } from "./web-usage.ts";

function initialContentSlice(content: string, maxChars: number): {
	text: string;
	endOffset: number;
	totalBytes: number;
	totalLines: number;
	shownBytes: number;
	shownLines: number;
} {
	let endOffset = Math.min(content.length, maxChars);
	if (endOffset < content.length) {
		const lineBreak = content.lastIndexOf("\n", endOffset);
		if (lineBreak >= Math.floor(maxChars * 0.8)) endOffset = lineBreak + 1;
	}
	const text = content.slice(0, endOffset);
	return {
		text,
		endOffset,
		totalBytes: Buffer.byteLength(content),
		totalLines: content.length === 0 ? 0 : content.split("\n").length,
		shownBytes: Buffer.byteLength(text),
		shownLines: text.length === 0 ? 0 : text.split("\n").length,
	};
}

type FetchOptions = ReturnType<typeof normalizeFetchContentParams>["options"];

/** The first rule the options break, as [message, error]. */
function optionConflict(mode: string, options: FetchOptions): [string, string] | undefined {
	if (mode === "answer" && !options.prompt) return ["mode answer requires prompt.", "mode answer requires prompt"];
	if (mode === "raw" && (options.forceClone === true || options.timestamp || options.frames || options.prompt || options.model)) {
		return ["mode raw cannot be combined with forceClone, prompt, timestamp, frames, or model.", "Incompatible raw mode options"];
	}
	if (mode === "answer" && options.model) {
		return ["model cannot be combined with mode answer; answer mode uses the current session model.", "model is incompatible with mode answer"];
	}
	if (mode === "answer" && options.auth !== undefined) return ["auth cannot be combined with mode answer.", "auth cannot be combined with mode answer"];
}

async function answerEachPage(results: ExtractedContent[], question: string, ctx: Parameters<typeof answerFromPage>[1], signal: AbortSignal | undefined, onUsage: WebUsageSink | undefined) {
	return Promise.all(results.map(async result => {
		if (result.error) return result;
		if (result.thumbnail || result.mimeType?.startsWith("image/")) {
			return { ...result, error: "Page answer requires textual fetched content" };
		}
		try {
			const answer = await answerFromPage({ question, pageText: result.content, sourceUrl: result.url }, ctx, signal, { onUsage });
			return { ...result, content: answer.text };
		} catch (err) {
			return { ...result, error: `Page answer failed: ${errorMessage(err)}` };
		}
	}));
}

export function fetchContentTool(env: WebEnv) {
	const { pi, toolNames, getSearchContentEnabled } = env;
	const fetchContentStorageNote = getSearchContentEnabled
		? `Full original content is stored for retrieval with ${toolNames.getSearchContent}.`
		: "Full original content is stored internally, but the retrieval tool is not registered.";
	return webTool({
		name: toolNames.fetchContent,
		label: "Fetch Content",
		description: `Fetch URL(s) and extract readable content as markdown. Use mode "raw" for exact textual HTTP response bodies or mode "answer" with prompt to answer using only fetched content. Direct image URLs return resized image content. Supports YouTube transcripts, GitHub repositories, PDFs, and local videos. If required content appears only after JavaScript, use browser_session open, condition wait, then read with query/offset; an empty static extraction is not evidence of absence. ${fetchContentStorageNote}`,
		promptSnippet:
			"Use to fetch readable or raw URL content, direct images, GitHub repos, and videos. Mode answer answers a prompt using only the fetched source.",
		parameters: Type.Object({
			url: Type.Optional(Type.String({ description: "Single URL to fetch" })),
			urls: Type.Optional(Type.Array(Type.String(), { description: "Multiple URLs (parallel)" })),
			forceClone: Type.Optional(Type.Boolean({
				description: "Force cloning large GitHub repositories that exceed the size threshold",
			})),
			prompt: Type.Optional(Type.String({
				description: "Question or instruction for video analysis, or the page-local question required by mode answer.",
			})),
			mode: Type.Optional(StringEnum(["readable", "raw", "answer"], {
				description: "Fetch mode: readable (default extraction), raw (exact textual HTTP body), or answer (answer prompt using only fetched content).",
			})),
			timestamp: Type.Optional(Type.String({
				description: "Extract video frame(s) at a timestamp or time range. Single: '1:23:45', '23:45', or '85' (seconds). Range: '23:41-25:00' extracts evenly-spaced frames across that span (default 6). Use frames with ranges to control density; single+frames uses a fixed 5s interval. YouTube requires yt-dlp + ffmpeg; local videos require ffmpeg. Use a range when you know the approximate area but not the exact moment — you'll get a contact sheet to visually identify the right frame.",
			})),
			frames: Type.Optional(Type.Integer({
				minimum: 1,
				maximum: 12,
				description: "Number of frames to extract. Use with timestamp range for custom density, with single timestamp to get N frames at 5s intervals, or alone to sample across the entire video. Requires yt-dlp + ffmpeg for YouTube, ffmpeg for local video.",
			})),
			model: Type.Optional(Type.String({
				description: "Override the Gemini model for video/YouTube analysis (e.g. 'gemini-3.6-flash'). Defaults to config or gemini-3.6-flash.",
			})),
			auth: Type.Optional(Type.Union([Type.String(), Type.Boolean()], {
				description: "Opt into an authFetch profile for local browser-cookie fetching. Use a profile name, or true only when exactly one profile exists.",
			})),
			proxy: Type.Optional(Type.String({
				description: "http(s) proxy URL (e.g. http://host:port) used for this fetch. Needed when the target is unreachable directly; localhost and NO_PROXY hosts always bypass the proxy. Empty string forces direct access.",
			})),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<ToolReturn> {
			const onUsage = ctx ? bindWebUsage(pi, ctx, "fetch_content") : undefined;
			let normalized: ReturnType<typeof normalizeFetchContentParams>;
			try {
				normalized = normalizeFetchContentParams(params);
			} catch (err) {
				return errorResult(errorMessage(err));
			}
			const { urlList, options } = normalized;
			return runWithProxy(options.proxy, async () => {
				const mode = options.mode ?? "readable";
				const conflict = optionConflict(mode, options);
				if (conflict) return errorResult(...conflict);
				let authFetchProfile: AuthFetchProfile | undefined;
				if (options.auth !== undefined) {
					try {
						authFetchProfile = resolveAuthFetchProfile(options.auth);
					} catch (err) {
						return errorResult(errorMessage(err));
					}
				}
				if (urlList.length === 0) return errorResult("No URL provided.", "No URL provided");

				onUpdate?.({
					content: [{ type: "text", text: `Fetching ${urlList.length} URL(s)...` }],
					details: { phase: "fetch", progress: 0 },
				});

				const { auth: _auth, ...extractionOptions } = options;
				// Answer mode asks the question itself, so extraction gets no prompt.
				if (mode === "answer") delete extractionOptions.prompt;
				const fetchOptions = { ...extractionOptions, ...(authFetchProfile ? { authFetchProfile } : {}), onUsage };
				const fetchResults = await fetchAllContent(urlList, signal, withRegisteredFetchOptions(fetchOptions, env.fetchToolNames, options.proxy));
				const presentedResults = mode === "answer"
					? await answerEachPage(fetchResults, options.prompt!, ctx, signal, onUsage)
					: fetchResults;
				const successful = presentedResults.filter((r) => !r.error).length;
				const totalChars = presentedResults.reduce((sum, r) => sum + r.content.length, 0);

				const responseId = generateId();
				const storedContent = authFetchProfile?.cache !== "off";
				if (storedContent) publishFetched(pi, responseId, stripThumbnails(fetchResults));
				const stored = storedContent ? { responseId } : {};

				if (urlList.length === 1) {
					const result = presentedResults[0];
					if (result.error) {
						return textResult(`Error: ${result.error}`, { urls: urlList, urlCount: 1, successful: 0, error: result.error, ...stored, prompt: params.prompt, timestamp: params.timestamp, frames: params.frames });
					}

					const fullLength = result.content.length;
					const slice = initialContentSlice(result.content, getMaxInlineContentChars());
					const truncated = slice.endOffset < fullLength;
					let output = slice.text;

					if (truncated) {
						output += `\n\n---\nShowing ${slice.endOffset} of ${fullLength} chars, ${slice.shownBytes} of ${slice.totalBytes} bytes, and ${slice.shownLines} of ${slice.totalLines} lines. `;
						output += storedContent
				? getSearchContentEnabled
					? `Use ${toolNames.getSearchContent}({ responseId: "${responseId}", urlIndex: 0, offset: ${slice.endOffset} }) for the next slice.`
					: "Content retrieval is not registered."
				: "Authenticated fetch cache is off; repeat the fetch to read more.";
					}

					const screened = await screenFetched(output, params.prompt, pi, signal);
					output = screened.output;

					const content: Array<TextContent | ImageContent> = [];
					if (result.frames?.length) {
						for (const frame of result.frames) {
							content.push({ type: "image", data: frame.data, mimeType: frame.mimeType });
							content.push({ type: "text", text: `Frame at ${frame.timestamp}` });
						}
					} else if (result.thumbnail) {
						content.push({ type: "image", data: result.thumbnail.data, mimeType: result.thumbnail.mimeType });
					}
					content.push({ type: "text", text: output });

					const imageCount = (result.frames?.length ?? 0) + (result.thumbnail ? 1 : 0);
					return {
						content,
						details: {
							urls: urlList,
							loaded: urlList,
							urlCount: 1,
							successful: 1,
							totalChars: fullLength,
							title: result.title,
							...stored,
							truncated,
							hasImage: imageCount > 0,
							imageCount,
							prompt: params.prompt,
							timestamp: params.timestamp,
							frames: params.frames,
							duration: result.duration,
							mode,
							mimeType: result.mimeType,
							status: result.status,
							totalBytes: slice.totalBytes,
							totalLines: slice.totalLines,
							shownBytes: slice.shownBytes,
							shownLines: slice.shownLines,
							...(screened.jev ? { jev: screened.jev } : {}),
						},
					};
				}

				let output = "## Fetched URLs\n\n";
				for (const { url, title, content, error } of presentedResults) {
					if (error) {
						output += `- ${url}: Error - ${error}\n`;
					} else {
						output += `- ${title || url} (${content.length} chars)\n`;
					}
				}
				output += storedContent
			? getSearchContentEnabled
				? `\n---\nUse ${toolNames.getSearchContent}({ responseId: "${responseId}", urlIndex: 0 }) to retrieve bounded content slices.`
				: "\n---\nContent retrieval is not registered."
			: "\n---\nAuthenticated fetch cache is off; repeat the fetch to read content.";

				return textResult(output, { urls: urlList, loaded: urlList.filter((_, i) => presentedResults[i] && !presentedResults[i].error), urlCount: urlList.length, successful, totalChars, ...stored });
			});
		},

		renderCall: renderFetchCall,
		renderResult: (result, options, theme) => renderFetchResult(result, options, theme, getSearchContentEnabled),
	});
}
