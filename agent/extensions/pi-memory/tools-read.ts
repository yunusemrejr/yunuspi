/** The memory_read tool: bounded reads and exact paging of memory files. */
import { StringEnum, Type } from "@yunuspi/ai";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import {
	boundedMemoryRead, DEFAULT_MEMORY_READ_MAX_CHARS, errorResult, MAX_MEMORY_READ_CHARS, normalizeMemoryReadLimit,
	normalizeMemoryReadOffset, textResult,
} from "./preview.ts";
import { dailyLogFiles, dailyPath, ensureDirs, isValidDailyDate, paths, projectMemoryFile, readFileSafe, todayStr } from "./store.ts";

function listDailyLogs() {
	try {
		const files = dailyLogFiles().reverse();
		if (files.length === 0) return textResult("No daily logs found.");
		return textResult(`Daily logs:\n${files.map((f) => `- ${f}`).join("\n")}`, { files });
	} catch {
		return textResult("No daily logs directory.");
	}
}

export function registerReadTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_read",
		label: "Memory Read",
		description: [
			"Read a memory file. Targets:",
			"- 'long_term': Read global MEMORY.md",
			"- 'project': Read this project's memory",
			"- 'scratchpad': Read SCRATCHPAD.md",
			"- 'daily': Read a specific day's log (default: today). Pass date as YYYY-MM-DD.",
			"- 'list': List all daily log files.",
			"Reads are bounded to 16,000 characters by default. Pass maxChars and offset for exact contiguous pages; truncated responses include nextOffset.",
		].join("\n"),
		parameters: Type.Object({
			target: StringEnum(["long_term", "project", "scratchpad", "daily", "list"] as const, {
				description: "What to read",
			}),
			date: Type.Optional(
				Type.String({
					description: "Date for daily log (YYYY-MM-DD). Default: today.",
				}),
			),
			maxChars: Type.Optional(
				Type.Integer({
					minimum: 1_000,
					maximum: MAX_MEMORY_READ_CHARS,
					description: `Maximum characters returned for a file read (default ${DEFAULT_MEMORY_READ_MAX_CHARS}; truncated reads report totalChars).`,
				}),
			),
			offset: Type.Optional(
				Type.Integer({
					minimum: 0,
					maximum: Number.MAX_SAFE_INTEGER,
					description: "UTF-16 start offset for exact paging; use nextOffset to continue. First text block is source-only; default is a bounded preview.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal) {
			signal?.throwIfAborted();
			ensureDirs();
			const { target, date } = params;
			const maxChars = normalizeMemoryReadLimit(params.maxChars);
			const offset = normalizeMemoryReadOffset(params.offset);

			if (target === "list") return listDailyLogs();
			if (target === "daily") {
				const d = date ?? todayStr();
				if (!isValidDailyDate(d)) return errorResult(`Invalid date format: ${d}. Use YYYY-MM-DD.`, { date: d });
				const filePath = dailyPath(d);
				const content = readFileSafe(filePath);
				if (!content) return textResult(`No daily log for ${d}.`);
				return boundedMemoryRead(content, filePath, maxChars, "end", d, offset);
			}
			if (target === "project") {
				const filePath = projectMemoryFile();
				const content = readFileSafe(filePath);
				if (!content) return textResult("Project memory is empty or does not exist.", { path: filePath });
				return boundedMemoryRead(content, filePath, maxChars, "middle", undefined, offset);
			}
			if (target === "scratchpad") {
				const content = readFileSafe(paths.scratchpad);
				if (!content?.trim()) return textResult("SCRATCHPAD.md is empty or does not exist.");
				return boundedMemoryRead(content, paths.scratchpad, maxChars, "start", undefined, offset);
			}
			if (target !== "long_term") throw new Error(`Unknown memory_read target '${String(target)}'.`);
			const content = readFileSafe(paths.memory);
			if (!content) return textResult("MEMORY.md is empty or does not exist.");
			return boundedMemoryRead(content, paths.memory, maxChars, "middle", undefined, offset);
		},
	});
}
