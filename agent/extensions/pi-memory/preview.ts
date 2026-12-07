/** Bounded text for the model: truncation, previews, exact paging and tool results. */

export type TruncateMode = "start" | "end" | "middle";

const MARKER = "... (truncated) ...";

function truncateLines(lines: string[], maxLines: number, mode: TruncateMode) {
	if (maxLines <= 0 || lines.length <= maxLines) return { lines, truncated: false };
	if (mode === "end") return { lines: lines.slice(-maxLines), truncated: true };
	if (mode === "middle" && maxLines > 1) {
		const keep = maxLines - 1;
		const tailCount = Math.floor(keep / 2);
		const tail = tailCount > 0 ? lines.slice(-tailCount) : [];
		return { lines: [...lines.slice(0, Math.ceil(keep / 2)), MARKER, ...tail], truncated: true };
	}
	return { lines: lines.slice(0, maxLines), truncated: true };
}

export function truncateText(text: string, maxChars: number, mode: TruncateMode) {
	if (maxChars <= 0 || text.length <= maxChars) return { text, truncated: false };
	if (mode === "end") return { text: text.slice(-maxChars), truncated: true };
	const keep = maxChars - MARKER.length;
	if (mode === "middle" && maxChars > 10 && keep > 0) {
		const head = text.slice(0, Math.ceil(keep / 2));
		return { text: head + MARKER + text.slice(text.length - Math.floor(keep / 2)), truncated: true };
	}
	return { text: text.slice(0, maxChars), truncated: true };
}

export function buildPreview(content: string, options: { maxLines: number; maxChars: number; mode: TruncateMode }) {
	const normalized = content.trim();
	if (!normalized) {
		return { preview: "", truncated: false, totalLines: 0, totalChars: 0, previewLines: 0, previewChars: 0 };
	}
	const lines = normalized.split("\n");
	const lineResult = truncateLines(lines, options.maxLines, options.mode);
	const charResult = truncateText(lineResult.lines.join("\n"), options.maxChars, options.mode);
	const preview = charResult.text;
	return {
		preview,
		truncated: lineResult.truncated || charResult.truncated,
		totalLines: lines.length,
		totalChars: normalized.length,
		previewLines: preview ? preview.split("\n").length : 0,
		previewChars: preview.length,
	};
}

/** The preview size used in tool results. */
export const responsePreview = (content: string, mode: TruncateMode) =>
	buildPreview(content, { maxLines: 120, maxChars: 4_000, mode });

export function formatPreviewBlock(label: string, content: string, mode: TruncateMode) {
	const result = responsePreview(content, mode);
	if (!result.preview) return `${label}: empty.`;
	const note = result.truncated
		? `\n[preview truncated: showing ${result.previewLines}/${result.totalLines} lines, ${result.previewChars}/${result.totalChars} chars]`
		: "";
	return `${label} (${result.totalLines} lines, ${result.totalChars} chars)\n\n${result.preview}${note}`;
}

export function formatContextSection(label: string, content: string, mode: TruncateMode, maxLines: number, maxChars: number) {
	const result = buildPreview(content, { maxLines, maxChars, mode });
	if (!result.preview) return "";
	const note = result.truncated
		? `\n\n[truncated: showing ${result.previewLines}/${result.totalLines} lines, ${result.previewChars}/${result.totalChars} chars]`
		: "";
	return `${label}\n\n${result.preview}${note}`;
}

export const textResult = (text: string, details: Record<string, unknown> = {}) =>
	({ content: [{ type: "text" as const, text }], details });

export const errorResult = (text: string, details: Record<string, unknown> = {}) =>
	({ content: [{ type: "text" as const, text }], isError: true, details });

// Memory reads are model-facing tool results. Keep a large memory file from
// consuming an entire turn, while allowing callers to request more when they
// are intentionally inspecting a long entry.
export const DEFAULT_MEMORY_READ_MAX_CHARS = 16_000;
export const MAX_MEMORY_READ_CHARS = 64_000;

export function normalizeMemoryReadLimit(value: unknown): number {
	if (value === undefined) return DEFAULT_MEMORY_READ_MAX_CHARS;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1_000 || value > MAX_MEMORY_READ_CHARS) {
		throw new Error(`maxChars must be an integer between 1000 and ${MAX_MEMORY_READ_CHARS}.`);
	}
	return value;
}

export function normalizeMemoryReadOffset(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error("offset must be a nonnegative safe integer.");
	}
	return value;
}

export function boundedMemoryRead(
	content: string,
	filePath: string,
	maxChars: number,
	mode: TruncateMode,
	date?: string,
	offset?: number,
) {
	if (offset !== undefined && offset > content.length) {
		throw new Error(`offset ${offset} exceeds the file length ${content.length}.`);
	}
	const exactPage = offset !== undefined;
	const pageStart = offset ?? (mode === "end" ? Math.max(0, content.length - maxChars) : 0);
	const splitsPair = (at: number) => at > 0 && at < content.length
		&& content.charCodeAt(at - 1) >= 0xD800 && content.charCodeAt(at - 1) <= 0xDBFF
		&& content.charCodeAt(at) >= 0xDC00 && content.charCodeAt(at) <= 0xDFFF;
	if (exactPage && splitsPair(pageStart)) throw new Error("offset splits a Unicode character; use nextOffset from the previous page.");
	let pageEnd = Math.min(content.length, pageStart + maxChars);
	if (exactPage && splitsPair(pageEnd)) pageEnd--;
	const source = exactPage ? content.slice(pageStart, pageEnd) : content;
	// Exact pages must contain only source characters: adding a marker before
	// calculating nextOffset would make callers skip or repeat source text.
	const result = exactPage
		? { text: source, truncated: pageStart + source.length < content.length }
		: truncateText(source, maxChars, mode);
	// Target-specific previews may keep both ends (middle) or the newest tail;
	// their first exact continuation is therefore an explicit page from zero.
	const nextOffset = exactPage ? pageStart + result.text.length : result.truncated ? 0 : undefined;
	const note = !result.truncated ? undefined : exactPage
		? `[more memory: showing UTF-16 offsets ${pageStart}-${nextOffset}/${content.length}; pass offset=${nextOffset} to continue]`
		: `[truncated: bounded preview of ${content.length} chars; pass offset=0 with maxChars for exact paging]`;
	const block = (text: string) => ({ type: "text" as const, text });
	return {
		// Exact pages keep their first text block source-only. A separate block
		// exposes continuation to models whose provider does not include details.
		content: exactPage
			? [block(result.text), ...(note ? [block(note)] : [])]
			: [block(result.text + (note ? `\n\n${note}` : ""))],
		details: {
			path: filePath,
			...(date ? { date } : {}),
			truncated: result.truncated,
			totalChars: content.length,
			readChars: result.text.length,
			maxChars,
			offset: pageStart,
			nextOffset,
			hasMore: exactPage ? pageStart + result.text.length < content.length : result.truncated,
			exactPage,
		},
	};
}
