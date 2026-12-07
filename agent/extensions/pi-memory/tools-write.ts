/** The tools that add to memory: memory_write and scratchpad. */
import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum, Type } from "@yunuspi/ai";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { markSnapshotDirty } from "./context.ts";
import { acquireMemoryMutation, readMemoryForMutation, replaceMemoryFile } from "./mutation.ts";
import { formatPreviewBlock, responsePreview, textResult, type TruncateMode } from "./preview.ts";
import { getQmdUpdateMode, refreshSearchIndex } from "./qmd.ts";
import { parseScratchpad, scratchpadAdd, scratchpadClearDone, scratchpadToggle, serializeScratchpad } from "./scratchpad.ts";
import type { MemoryTarget } from "./recovery.ts";
import {
	activeProjectKey, appendMemoryEntry, ensureDirs, entryStamp, nowTimestamp, paths, projectDailyPathForKey,
	projectMemoryFileForKey, shortSessionId, todayStr,
} from "./store.ts";

const MAX_MEMORY_WRITE_CHARS = 64_000;

// Long-term and project memory are the ambient background context the model should
// always see, so a write refreshes the snapshot. Daily writes are frequent and
// already visible in the tool call, so they deliberately do not.
const WRITE_TARGETS: Record<MemoryTarget, {
	file: (projectKey: string) => string;
	preview: TruncateMode;
	ambient: boolean;
	appended: (filePath: string) => string;
}> = {
	long_term: { file: () => paths.memory, preview: "middle", ambient: true, appended: () => "Appended to MEMORY.md" },
	project: { file: projectMemoryFileForKey, preview: "middle", ambient: true, appended: (file) => `Appended to project memory: ${file}` },
	daily: { file: (key) => projectDailyPathForKey(key, todayStr()), preview: "end", ambient: false, appended: (file) => `Appended to daily log: ${file}` },
};

function registerMemoryWrite(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_write",
		label: "Memory Write",
		description: [
			"Write to memory files. Three targets:",
			"- 'long_term': Append to MEMORY.md (curated durable facts, decisions, preferences). Destructive overwrite is disabled; use memory_forget for recoverable removals.",
			"- 'project': Append durable facts to this project's memory.",
			"- 'daily': Append to today's project-scoped daily log. Always appends.",
			"Use this when the user asks you to remember something, or when you learn important preferences/decisions.",
			"Use #tags (e.g. #decision, #preference, #lesson, #bug) and [[links]] (e.g. [[auth-strategy]]) in content to improve searchability.",
		].join("\n"),
		parameters: Type.Object({
			target: StringEnum(["long_term", "project", "daily"] as const, {
				description:
					"Where to write: 'long_term' for global MEMORY.md, 'project' for this project's memory, or 'daily' for today's project log",
			}),
			// Prevent accidental blank entries and unbounded tool payloads from
			// turning memory into a context sink. Repeated writes remain append-only.
			content: Type.String({
				description: `Content to write (Markdown, 1-${MAX_MEMORY_WRITE_CHARS} characters)`,
				minLength: 1,
				maxLength: MAX_MEMORY_WRITE_CHARS,
			}),
			mode: Type.Optional(
				StringEnum(["append"] as const, {
					description:
						"Write mode for long_term target. Default: 'append'. Daily always appends.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			// Session transitions may run while this invocation waits for its owner.
			const projectKey = activeProjectKey();
			const sid = shortSessionId(ctx.sessionManager.getSessionId());
			const release = await acquireMemoryMutation(paths.dir, signal);
			try {
				signal?.throwIfAborted();
				ensureDirs();
				const { target, content, mode } = params;
				if (typeof content !== "string" || !content.trim()) {
					throw new Error("memory_write content must contain at least one non-whitespace character.");
				}
				if (content.length > MAX_MEMORY_WRITE_CHARS) {
					throw new Error(`memory_write content exceeds ${MAX_MEMORY_WRITE_CHARS} characters.`);
				}
				// Guard older/stale tool callers too; never silently reinterpret overwrite.
				if (mode && mode !== "append") throw new Error("Memory overwrite is disabled. Use append or memory_forget (recoverable deletion).");
				if (typeof target !== "string" || !Object.hasOwn(WRITE_TARGETS, target)) {
					throw new Error(`Unknown memory_write target '${String(target)}'.`);
				}
				const destination = WRITE_TARGETS[target];
				const timestamp = nowTimestamp();
				const filePath = destination.file(projectKey);
				fs.mkdirSync(path.dirname(filePath), { recursive: true });
				const existing = readMemoryForMutation(filePath) ?? "";
				const existingPreview = responsePreview(existing, destination.preview);
				if (destination.ambient) markSnapshotDirty();
				appendMemoryEntry(filePath, existing, `${entryStamp(sid, timestamp)}\n${content}`);
				release();
				await refreshSearchIndex();
				return textResult(`${destination.appended(filePath)} (${content.length} characters).`, {
					path: filePath,
					target,
					mode: "append",
					sessionId: sid,
					timestamp,
					qmdUpdateMode: getQmdUpdateMode(),
					existingPreview,
				});
			} finally {
				release();
			}
		},
	});
}

function registerScratchpad(pi: ExtensionAPI) {
	pi.registerTool({
		name: "scratchpad",
		label: "Scratchpad",
		description: [
			"Manage a checklist of things to fix later or keep in mind. Actions:",
			"- 'add': Add a new unchecked item (- [ ] text)",
			"- 'done': Mark an item as done (- [x] text). Match by substring.",
			"- 'undo': Uncheck a done item back to open. Match by substring.",
			"- 'clear_done': Remove all checked items from the list.",
			"- 'list': Show all items.",
		].join("\n"),
		parameters: Type.Object({
			action: StringEnum(["add", "done", "undo", "clear_done", "list"] as const, {
				description: "What to do",
			}),
			text: Type.Optional(
				Type.String({
					description: "Item text for add, or substring to match for done/undo",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sid = shortSessionId(ctx.sessionManager.getSessionId());
			const release = params.action === "list" ? () => {} : await acquireMemoryMutation(paths.dir, signal);
			try {
				signal?.throwIfAborted();
				ensureDirs();
				const { action, text } = params;
				const timestamp = nowTimestamp();
				const existing = readMemoryForMutation(paths.scratchpad) ?? "";

				/** Save the new checklist and report it. */
				const save = async (content: string, headline: string, details: Record<string, unknown>) => {
					const preview = responsePreview(content, "start");
					replaceMemoryFile(paths.scratchpad, content);
					release();
					await refreshSearchIndex();
					return textResult(`${headline}\n\n${formatPreviewBlock("Scratchpad preview", content, "start")}`, {
						action,
						...details,
						qmdUpdateMode: getQmdUpdateMode(),
						preview,
					});
				};

				if (action === "list") {
					const items = parseScratchpad(existing);
					if (items.length === 0) return textResult("Scratchpad is empty.");
					const serialized = serializeScratchpad(items);
					return textResult(formatPreviewBlock("Scratchpad preview", serialized, "start"), {
						count: items.length,
						open: items.filter((i) => !i.done).length,
						preview: responsePreview(serialized, "start"),
					});
				}
				if (action === "clear_done") {
					const { content, removed } = scratchpadClearDone(existing);
					return await save(content, `Cleared ${removed} done item(s).`, { removed });
				}
				if (action !== "add" && action !== "done" && action !== "undo") return textResult(`Unknown action: ${action}`);
				if (!text) return textResult(`Error: 'text' is required for ${action}.`);
				const stamped = { sessionId: sid, timestamp };
				if (action === "add") {
					return await save(scratchpadAdd(existing, text, entryStamp(sid, timestamp)), `Added: - [ ] ${text}`, stamped);
				}
				const toggled = scratchpadToggle(existing, text, action === "done");
				if (!toggled.matched) return textResult(`No matching ${action === "done" ? "open" : "done"} item found for: "${text}"`);
				return await save(toggled.content, "Updated.", stamped);
			} finally {
				release();
			}
		},
	});
}

export function registerWriteTools(pi: ExtensionAPI) {
	registerMemoryWrite(pi);
	registerScratchpad(pi);
}
