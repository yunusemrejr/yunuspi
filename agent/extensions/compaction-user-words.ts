import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { userWords } from "./lib/user-words.ts";

/** After a compaction the summary is written by a model, which may drop a demand. The user's own words from before
 * the compaction are appended to the summary as it is sent to the model, so every request carries the same text.
 * The text is derived from the session branch alone and is recomputed only when the branch or session changes, the
 * same rule as the rest of the request prefix. */
export default function compactionUserWordsExtension(pi: ExtensionAPI): void {
  let words: ReturnType<typeof userWords>;
  let stale = true;
  const reset = () => { stale = true; };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("session_compact", reset);
  pi.on("context", (event, ctx) => {
    if (!event.messages.some((m) => m.role === "compactionSummary")) return undefined;
    if (stale) { words = userWords(ctx.sessionManager.getBranch()); stale = false; }
    const text = words?.text;
    if (!text) return undefined;
    return { messages: event.messages.map((m) => m.role === "compactionSummary" ? { ...m, summary: m.summary + text } : m) };
  });
}
