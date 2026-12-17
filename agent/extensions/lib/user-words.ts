import { goalUserWords } from "./goal-state.ts";

/**
 * The user's own messages from before a compaction, word for word. A summary is written by a model and can drop a
 * demand, so the record is quoted beneath it. Numbered demands are kept whole and prose around them is clipped.
 *
 * Read from the session branch only: a reopened session gets the same text, and one compaction always yields the same
 * string (no clock, no counters, no randomness), so the request prefix stays cache-safe.
 */
export const TOTAL = 16_000;
/** The first message with prose gets the full prose allowance; each later one a quarter of it, as before. */
const LATER_DIVISOR = 4;
const OPEN = "<user-message>\n", CLOSE = "\n</user-message>";
const PREFACE = "\n\nThe user's own messages before this point, word for word, oldest first. A later one that corrects or cancels an earlier one wins; every other detail is still a requirement.\n";
/** Longest clip marker: "\n[… <digits> characters left out …]\n". */
const MARK = 40;

/** Numbered demand: `1.`, `1)`, `(1)` at the start of a line (up to three spaces of indent). */
const NUMBERED = /^ {0,3}(?:\d{1,3}[.)]|\(\d{1,3}\))\s+/;
/** Bullets count only while a numbered list is open, so a stray bullet in prose stays prose. */
const BULLET = /^ {0,3}[-*]\s+/;
const INDENTED = /^\s/;
/** Machine-written wrappers inside a user message: harness reminders are not the user's words. */
const REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

export type Segment = { item: boolean; text: string };

const textOf = (content: unknown): string => typeof content === "string" ? content
 : Array.isArray(content) ? content.filter(p => p?.type === "text").map(p => p.text).join("\n") : "";

/** Both ends stay: the demand usually opens a message and the warnings close it. The result is at most `limit` long
 * whenever `limit` is at least MARK; a smaller limit yields the marker alone. */
export function clip(text: string, limit: number): string {
 if (text.length <= limit) return text;
 const kept = Math.max(0, limit - MARK), tail = Math.floor(kept * 0.4), head = kept - tail;
 return `${text.slice(0, head)}\n[… ${text.length - kept} characters left out …]\n${text.slice(text.length - tail)}`;
}

/** Splits a message into numbered demands (whole, with their continuation lines) and the prose between them. A
 * continuation is any line before the next marker that is indented or follows without a blank line; a blank line
 * followed by unindented text ends the demand. */
export function splitDemands(text: string): Segment[] {
 const segments: Segment[] = [];
 let prose: string[] = [], item: string[] | undefined, inList = false;
 const closeItem = () => { if (item) { segments.push({ item: true, text: item.join("\n").trimEnd() }); item = undefined; } };
 const flushProse = () => { const t = prose.join("\n").trim(); if (t) segments.push({ item: false, text: t }); prose = []; };
 for (const line of text.split("\n")) {
  const blank = line.trim() === "";
  if (!blank && (NUMBERED.test(line) || (inList && BULLET.test(line)))) {
   closeItem(); flushProse(); item = [line]; inList = true;
   continue;
  }
  if (item) {
   const gapped = item.at(-1) === "";
   if (blank || INDENTED.test(line) || !gapped) { item.push(line); continue; }
   closeItem();
  }
  if (!blank) inList = false;
  prose.push(line);
 }
 closeItem(); flushProse();
 return segments;
}

type Message = { segments: Segment[] };

/** Renders the messages with prose allowance `share` for the first prose message and a quarter of it for later ones.
 * Returns the body and how many prose parts were left out entirely. */
function render(messages: Message[], share: number): { body: string; omitted: number } {
 let omitted = 0, first = true;
 const bodies = messages.map(({ segments }) => {
  const proseLength = segments.reduce((n, s) => n + (s.item ? 0 : s.text.length), 0);
  const allowance = first && proseLength ? share : Math.floor(share / LATER_DIVISOR);
  if (proseLength) first = false;
  return segments.map(s => {
   if (s.item) return s.text;
   const runShare = proseLength ? Math.floor(allowance * s.text.length / proseLength) : 0;
   if (runShare >= s.text.length) return s.text;
   if (runShare <= 0) { omitted++; return ""; }
   return clip(s.text, runShare);
  }).filter(Boolean).join("\n");
 });
 const wrapped = bodies.filter(Boolean).map(body => OPEN + body + CLOSE);
 return { body: wrapped.join("\n"), omitted };
}

export function userWords(branch: readonly any[]): { id: string; text: string } | undefined {
 const at = branch.findLastIndex(e => e?.type === "compaction");
 if (at < 0) return undefined;
 const kept = branch.findIndex(e => e?.id === branch[at].firstKeptEntryId);
 const messages: Message[] = [];
 let previous: string | undefined;
 for (const entry of branch.slice(0, kept < 0 ? at : kept)) {
  // Only a plain message of the user's role: custom, summary and bash entries are harness output.
  if (entry?.type !== "message" || entry.message?.role !== "user") continue;
  const raw = textOf(entry.message.content).replace(REMINDER, "");
  // A goal message keeps its objective only; the markers, criteria and continuation notes are harness text.
  const text = (goalUserWords(raw) ?? raw).trim();
  if (!text || text === previous) continue;
  previous = text;
  messages.push({ segments: splitDemands(text) });
 }
 if (!messages.length) return { id: branch[at].id, text: "" };

 // Numbered demands are reserved first, newest to oldest; the newest that fit are kept and the rest are counted.
 const charged = new Set<number>(), keep: boolean[][] = messages.map(m => m.segments.map(() => false));
 let used = 0, stop = false;
 for (let m = messages.length - 1; m >= 0 && !stop; m--) {
  const segments = messages[m].segments;
  for (let s = segments.length - 1; s >= 0; s--) {
   if (!segments[s].item) continue;
   const cost = segments[s].text.length + 1 + (charged.has(m) ? 0 : OPEN.length + CLOSE.length);
   if (used + cost > TOTAL) { stop = true; break; }
   used += cost; charged.add(m); keep[m][s] = true;
  }
 }
 const itemCount = messages.reduce((n, m) => n + m.segments.filter(s => s.item).length, 0);
 const keptCount = keep.reduce((n, row) => n + row.filter(Boolean).length, 0);
 const itemsLeft = itemCount - keptCount;
 // Kept items are fixed; prose takes what is left. The largest allowance whose body stays within TOTAL is used, so
 // the search is deterministic and the body is bounded by construction (allowance 0 gives items and wrappers only).
 const shaped: Message[] = messages.map((m, i) => ({ segments: m.segments.filter((s, j) => !s.item || keep[i][j]) }));
 let lo = 0, hi = TOTAL;
 while (lo < hi) {
  const mid = Math.ceil((lo + hi) / 2);
  if (render(shaped, mid).body.length <= TOTAL) lo = mid; else hi = mid - 1;
 }
 const { body, omitted } = render(shaped, lo);
 const notes = [
  ...(itemsLeft ? [`(${itemsLeft} earlier numbered demands left out)`] : []),
  ...(omitted ? [`(${omitted} prose parts left out)`] : []),
 ];
 return { id: branch[at].id, text: PREFACE + [...notes, body].filter(Boolean).join("\n") };
}
