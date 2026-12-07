/** Memory contents for the system prompt (opt-in), with a cache-stable snapshot. */
import { buildPreview, formatContextSection } from "./preview.ts";
import { searchRelevantMemories } from "./qmd.ts";
import { parseScratchpad, serializeScratchpad } from "./scratchpad.ts";
import {
	activeProjectKey, dailyPath, ensureDirs, nowTimestamp, paths, projectMemoryFile, readFileSafe, todayStr, yesterdayStr,
} from "./store.ts";

const CONTEXT_MAX_CHARS = 16_000;

export function buildMemoryContext(searchResults?: string): string {
	ensureDirs();
	const open = parseScratchpad(readFileSafe(paths.scratchpad) ?? "").filter((i) => !i.done);
	const today = todayStr();
	const yesterday = yesterdayStr();
	const daily = (date: string, content: string) =>
		formatContextSection(`## Daily log: ${date}`, content, "end", 120, 3_000);

	// Priority order: scratchpad > today's daily > search results > MEMORY.md > project > yesterday's daily
	const sections = [
		formatContextSection("## SCRATCHPAD.md (working context)", open.length ? serializeScratchpad(open) : "", "start", 120, 2_000),
		daily(`${today} (today)`, readFileSafe(dailyPath(today)) ?? ""),
		formatContextSection("## Relevant memories (auto-retrieved)", searchResults ?? "", "start", 80, 2_500),
		formatContextSection("## MEMORY.md (long-term)", readFileSafe(paths.memory) ?? "", "middle", 150, 4_000),
		formatContextSection(`## Project memory (${activeProjectKey()})`, readFileSafe(projectMemoryFile()) ?? "", "end", 120, 3_000),
		daily(`${yesterday} (yesterday)`, readFileSafe(dailyPath(yesterday)) ?? ""),
	].filter(Boolean);
	if (sections.length === 0) return "";

	const context = `# Memory\n\n${sections.join("\n\n---\n\n")}`;
	if (context.length <= CONTEXT_MAX_CHARS) return context;
	const result = buildPreview(context, { maxLines: Number.POSITIVE_INFINITY, maxChars: CONTEXT_MAX_CHARS, mode: "start" });
	const note = result.truncated
		? `\n\n[truncated overall context: showing ${result.previewChars}/${result.totalChars} chars]`
		: "";
	return `${result.preview}${note}`;
}

// The system prompt must be byte-stable across turns so local prefix caches
// (llama.cpp, vLLM, MLX) don't invalidate the whole conversation tail. The
// context is snapshotted at deliberate checkpoints (session start, compaction,
// long-term writes, day rollover) and the same bytes are sent in between.
let snapshot: { content: string; takenAt: string; date: string; reason: string } | null = null;
let dirty = false;

export function refreshMemorySnapshot(reason: string) {
	snapshot = { content: buildMemoryContext(""), takenAt: nowTimestamp(), date: todayStr(), reason };
	dirty = false;
}

export function markSnapshotDirty() {
	dirty = true;
}

export function getSnapshotMode(): "stable" | "per-turn" {
	return process.env.PI_MEMORY_SNAPSHOT?.toLowerCase() === "per-turn" ? "per-turn" : "stable";
}

/** The memory text for this turn, with the note saying how old it is. */
export async function injectedMemory(prompt: string | undefined): Promise<{ content: string; caveat: string }> {
	if (getSnapshotMode() === "per-turn") {
		const results = process.env.PI_MEMORY_NO_SEARCH === "1" ? "" : await searchRelevantMemories(prompt ?? "");
		return { content: buildMemoryContext(results), caveat: "" };
	}
	const stale = !snapshot ? "before_agent_start"
		: dirty ? "long_term_write"
		: snapshot.date !== todayStr() ? "day_rollover"
		: undefined;
	if (stale) refreshMemorySnapshot(stale);
	return {
		content: snapshot!.content,
		caveat:
			`Snapshot ${snapshot!.reason} at ${snapshot!.takenAt}. ` +
			"Use memory_read / memory_search for the authoritative latest state; " +
			"recent writes may also be visible in tool-call history.",
	};
}
