/** Read-only navigation over the active branch, including turns before compaction. */
import type { ExtensionAPI, SessionEntry } from "@yunuspi/coding-agent";
import { stripVTControlCharacters } from "node:util";
import { goalUserWords } from "./lib/goal-state.ts";

type Turn = { number: number; prompt: string; answer: string; tools: number; errors: number; state: string };

function clean(text: string) {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
}

function plain(text: string) {
  return clean(text).replace(/\s+/gu, " ");
}

function excerpt(text: string, limit: number, needle: string) {
  if (!needle || text.length <= limit) return clip(text, limit);
  const line = plain(text);
  const index = line.toLowerCase().indexOf(needle);
  if (index < 0) return clip(text, limit);
  const start = Math.max(0, index - Math.min(100, Math.max(0, limit - needle.length - 2)));
  return start ? "…" + clip(line.slice(start).replace(/^[\udc00-\udfff]/, ""), limit - 1) : clip(line, limit);
}

function clip(text: string, limit: number) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "").trimEnd() + "…";
}

export function outline(entries: SessionEntry[], query = "") {
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "toolResult" && turn) {
      turn.tools++;
      if (m.isError) turn.errors++;
      continue;
    }
    if (m.role !== "assistant" && m.role !== "user") continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const text = typeof m.content === "string" ? m.content :
      blocks.flatMap(b => b?.type === "text" && typeof b.text === "string" ? [b.text] : []).join(" ");
    if (m.role === "user") {
      const words = goalUserWords(text);
      if (words === "") continue;
      const prompt = clean(words ?? text) || (blocks.some(b => b?.type === "image") ? "[Image]" : "");
      if (!prompt) { turn = undefined; continue; }
      turn = { number: turns.length + 1, prompt, answer: "", tools: 0, errors: 0, state: "No final reply" };
      turns.push(turn);
    } else if (turn) {
      // Intermediate narration, reasoning and tool output never become the final answer.
      const done = m.stopReason === "stop" && !blocks.some(b => b?.type === "toolCall");
      turn.answer = done ? clean(text) : "";
      turn.state = ({ aborted: "Interrupted", error: "Failed", length: "Output limit" } as Record<string, string>)[m.stopReason] ?? "No final reply";
    }
  }
  const needle = plain(query).toLowerCase();
  return turns.reverse().filter(t => !needle || plain(t.prompt).toLowerCase().includes(needle) || plain(t.answer).toLowerCase().includes(needle));
}

function activity(t: Turn) {
  const tools = t.tools ? ` · ${t.tools} tool${t.tools === 1 ? "" : "s"}` : "";
  return tools + (t.errors ? ` · ${t.errors} failed` : "");
}

function summary(t: Turn) {
  return `#${t.number}${activity(t)}  ${clip(plain(t.prompt), 78)}`;
}

export default function sessionTurns(pi: ExtensionAPI) {
  pi.registerCommand("turns", {
    description: "Browse this branch or search prompts and final replies with /turns <text>",
    handler: async (args, ctx) => {
      const paging = /^--page ([1-9]\d*)(?:\s+|$)/.exec(args.trim());
      const query = args.trim().slice(paging?.[0].length ?? 0);
      const needle = plain(query).toLowerCase();
      const direct = /^#([1-9]\d*)$/.exec(query);
      const turns = outline(ctx.sessionManager.getBranch(), direct ? "" : query);
      const show = (text: string) => ctx.hasUI ? ctx.ui.notify(text, "info") : console.log(text);
      const detail = (t: Turn) => show(`Turn ${t.number}${activity(t)}\n${excerpt(t.prompt, 480, needle)}\n\n${excerpt(t.answer || t.state, 1200, needle)}`);
      if (direct) {
        const turn = turns.find(t => t.number === Number(direct[1]));
        return turn ? detail(turn) : show("No such turn on this branch.");
      }
      if (!turns.length) return show(query ? "No matching prompts or final replies." : "No turns on this branch yet.");
      const size = 10;
      let start = (Number(paging?.[1] ?? 1) - 1) * size;
      if (start >= turns.length) return show("No turns on that page.");
      if (turns.length === 1) return detail(turns[0]);
      for (;;) {
        const page = turns.slice(start, start + size);
        const title = `Turns · ${start + 1}–${start + page.length} of ${turns.length}`;
        if (!ctx.hasUI) {
          const next = start + size < turns.length ? ` · /turns --page ${start / size + 2} ${clip(plain(query), 80)}` : "";
          return show([title, ...page.map(summary), "/turns #N opens a turn" + next].join("\n"));
        }
        const options = page.map(summary);
        if (start + size < turns.length) options.push("Older turns");
        if (start) options.push("Newer turns");
        const picked = await ctx.ui.select(title, options);
        if (picked === "Older turns") start += size;
        else if (picked === "Newer turns") start -= size;
        else {
          const turn = picked && page[options.indexOf(picked)];
          if (turn) detail(turn);
          return;
        }
      }
    },
  });
}
