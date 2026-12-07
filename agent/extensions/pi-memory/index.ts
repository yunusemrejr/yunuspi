/**
 * Memory Extension with QMD-Powered Search
 *
 * Plain-Markdown memory system with search via qmd when it is installed.
 * Every memory tool works without qmd: memory_search falls back to a built-in
 * BM25 index (with local Needle3 reranking for semantic modes).
 *
 * Layout (under ~/.pi/agent/memory/):
 *   MEMORY.md              — curated long-term memory (decisions, preferences, durable facts)
 *   SCRATCHPAD.md          — checklist of things to keep in mind / fix later
 *   projects/<key>.md      — memory of one project
 *   daily/<key>/YYYY-MM-DD.md — a project's daily append-only log
 *   recovery/*.json        — durable records for restoring memory_forget deletions
 *
 * Daily logs and project memory are scoped by the session cwd (store.ts).
 *
 * Context injection:
 *   - Stable memory paths only; contents are on demand unless PI_MEMORY_INJECT=content.
 */

import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { registerContextTools } from "./context-tools.ts";
import { registerLifecycle } from "./lifecycle.ts";
import { registerPriming } from "./priming.ts";
import { memoryPathsFor, paths } from "./store.ts";
import { registerForgetTools } from "./tools-forget.ts";
import { registerReadTool } from "./tools-read.ts";
import { registerSearchTools } from "./tools-search.ts";
import { registerWriteTools } from "./tools-write.ts";

export { _resetExecFileForTest, _setExecFileForTest, resetQmdBinary as _resetQmdBinaryForTest, resolveQmdBinary } from "./qmd-spawn.ts";
export { _setQmdAvailable, lastMemoryRecallError, qmdInstallInstructions, searchRelevantMemories } from "./qmd.ts";
export { _resetBaseDir, _setBaseDir, readFileSafe, resolveMemoryDir } from "./store.ts";

export default function (pi: ExtensionAPI) {
	// Subagent children own these tools through the explicitly declared
	// extensions/agent-context-tools.ts provider. Registering them here as well
	// makes the ambient fork and that provider conflict during child startup.
	if (process.env.PI_SUBAGENT_CHILD !== "1") registerContextTools(pi, () => paths.dir);
	registerPriming(pi, memoryPathsFor);
	registerLifecycle(pi);
	registerWriteTools(pi);
	registerReadTool(pi);
	registerForgetTools(pi);
	registerSearchTools(pi);
}
