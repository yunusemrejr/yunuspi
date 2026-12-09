/** What memory does without a tool call: at session start and end, before turns and before compaction. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { addCompactionSalience } from "./context-salience.ts";
import { injectedMemory, refreshMemorySnapshot } from "./context.ts";
import { type ExitSummaryReason, isExitSummaryEnabled, shouldSkipExitSummaryForReason, writeExitSummary } from "./exit-summary.ts";
import { acquireMemoryMutation, readMemoryForMutation } from "./mutation.ts";
import { cancelQmdUpdate, refreshSearchIndex, stopQmdEmbed } from "./qmd.ts";
import { parseScratchpad } from "./scratchpad.ts";
import {
	appendMemoryEntry, dailyPath, ensureDirs, nowTimestamp, paths, projectDailyDir, projectMemoryFile, session,
	shortSessionId, todayStr,
} from "./store.ts";

let exitReason: ExitSummaryReason | null = null;
let terminalInputUnsubscribe: (() => void) | null = null;

function stopWatchingKeys() {
	terminalInputUnsubscribe?.();
	terminalInputUnsubscribe = null;
}

/** The stable paths block of the system prompt: contents are read on demand. */
function memoryPathLines(): string[] {
	const project = projectMemoryFile();
	return [
		"\n\n## Memory (on-demand — file contents are NOT auto-injected)",
		"Read these with the read tool only when context is needed; search with memory_search when available; persist with memory_write when available, otherwise write directly with write/edit to the paths below.",
		`- Long-term memory: ${paths.memory}`,
		`- Scratchpad: ${paths.scratchpad}`,
		`- Daily logs (this project): ${projectDailyDir()}/<YYYY-MM-DD>.md`,
		// A path that is not there yet is a read the model will try and fail.
		fs.existsSync(project)
			? `- Project memory: ${project}`
			: `- Project memory: not created yet; its first write goes to ${project}.`,
		'- If someone says "remember this," write it immediately via memory_write.',
	];
}

/**
 * Append the open scratchpad items to the daily log, unless unchanged since the
 * last handoff. The scratchpad is the current-state authority; this is bounded
 * history. Daily logs already own their durable entries: their tail is never copied
 * into itself, or a later compaction would copy handoffs recursively.
 */
function appendHandoff(filePath: string, sid: string, timestamp: string): boolean {
	const scratchpad = readMemoryForMutation(paths.scratchpad);
	const open = parseScratchpad(scratchpad ?? "").filter((item) => !item.done);
	if (!open.length) return false;
	const bounded = open.slice(0, 20).map((item) => `- [ ] ${item.text.slice(0, 500)}`).join("\n");
	const digest = createHash("sha256").update(JSON.stringify([open.length, bounded])).digest("hex").slice(0, 24);
	const todayContent = readMemoryForMutation(filePath) ?? "";
	const previous = [...todayContent.matchAll(/<!-- HANDOFF_STATE ([a-f0-9]{24}) -->/g)].at(-1)?.[1];
	if (previous === digest) return false;
	const handoff = [
		`<!-- HANDOFF ${timestamp} [${sid}] -->`,
		`<!-- HANDOFF_STATE ${digest} -->`,
		"## Session Handoff",
		"Historical open-item snapshot; SCRATCHPAD.md owns current status. Daily history remains in this log; native checkpoints own conversation recovery.",
		bounded,
		...(open.length > 20 ? [`${open.length - 20} additional open items remain in SCRATCHPAD.md.`] : []),
	].join("\n");
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	appendMemoryEntry(filePath, todayContent, handoff);
	return true;
}

export function registerLifecycle(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		session.cwd = ctx.cwd; // PROJECT_SCOPE
		exitReason = null;
		stopWatchingKeys();
		if (ctx.hasUI) {
			terminalInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
				if (data.includes("\u0004") && ctx.isIdle() && !ctx.ui.getEditorText().trim()) exitReason = "ctrl+d";
				return undefined;
			});
		}
		refreshMemorySnapshot("session_start");
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const shutdownReason = (event as { reason?: string }).reason;
		stopWatchingKeys();
		const reason = exitReason ?? "session-end";
		exitReason = null;
		try {
			if (!shouldSkipExitSummaryForReason(shutdownReason) && isExitSummaryEnabled()) {
				await writeExitSummary(pi, ctx, reason);
			}
		} finally {
			cancelQmdUpdate();
		}
	});

	pi.on("input", async (event) => {
		if (event.source !== "extension" && event.text.trim() === "/quit") exitReason = "slash-quit";
		return { action: "continue" };
	});

	// Injecting memory contents into every turn was an attention contaminant: the
	// model saw stale working notes on every message. Memory is on demand and the
	// prompt carries only stable paths (KV-cache friendly: they do not change between
	// turns). PI_MEMORY_INJECT=content restores the full injection.
	pi.on("before_agent_start", async (event, ctx) => {
		session.cwd ??= ctx?.cwd; // PROJECT_SCOPE (headless -p safety)
		const lines = memoryPathLines();
		if (process.env.PI_MEMORY_INJECT === "content") {
			const { content, caveat } = await injectedMemory(event.prompt);
			if (content) {
				if (caveat) lines.push(`(${caveat})`);
				lines.push("The following memory files have been loaded. Use the memory_write tool to persist important information.", "", content);
			}
		}
		return { systemPrompt: event.systemPrompt + lines.join("\n") };
	});

	pi.on("session_before_compact", async (event, ctx) => {
		addCompactionSalience(event, pi.getActiveTools?.().includes("obs_read") ?? false);
		// Capture the destination before waiting through a possible session change.
		const filePath = dailyPath(todayStr());
		const sid = shortSessionId(ctx.sessionManager.getSessionId());
		const timestamp = nowTimestamp();
		let release: (() => void) | undefined;
		try {
			release = await acquireMemoryMutation(paths.dir);
			ensureDirs();
			if (!appendHandoff(filePath, sid, timestamp)) return;
			release();
			await refreshSearchIndex();
		} finally {
			release?.();
			// Compaction drops tool history; refresh even when no handoff is written.
			refreshMemorySnapshot("session_before_compact");
		}
	});
}
