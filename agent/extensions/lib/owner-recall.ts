import { createHash } from "node:crypto";
import { redactSecrets, secretRedactor } from "./memory-redaction.ts";

export type RecallItem = { id: string; text: string };
const LIMIT = 6000;
const SHORTENED = " [… shortened …] ";

export function recallKey(text: string): string {
  return createHash("sha256").update(text.normalize("NFKC").replace(/\s+/g, " " ).trim()).digest("hex");
}

export function buildOwnerRecall(items: RecallItem[], excluded: ReadonlySet<string>, visible: ReadonlySet<string> = new Set()): string {
  const seen = new Set(visible);
  const selected: (RecallItem & { index: number })[] = [];
  const omitted: (RecallItem & { index: number })[] = [];
  // This runs before every model request, over every message the user sent in the session.
  const redact = secretRedactor();
  let used = 0;
  let first = true;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const key = recallKey(item.text);
    if (excluded.has(key) || seen.has(key) || !item.text.trim()) continue;
    seen.add(key);
    let text = redact(item.text);
    if (first && text.length > LIMIT) text = text.slice(0, 3500) + SHORTENED + text.slice(-2000);
    first = false;
    if (used + text.length <= LIMIT) {
      selected.push({ id: item.id, text, index: i });
      used += text.length;
    } else omitted.push({ id: item.id, text, index: i });
  }
  const lines = [
    ...selected.map(item => ({ index: item.index, text: `${item.id}: ${item.text}` })),
    ...omitted.slice(0, 4).map(item => ({ index: item.index, text: `${item.id} (${item.text.length} chars): ${JSON.stringify(item.text.slice(0, 120))}` })),
  ].sort((a, b) => a.index - b.index).map(item => item.text);
  if (omitted.length > 4) lines.push(`${omitted.length - 4} additional message(s) omitted.`);
  return lines.join("\n");
}

export function safeOwnerRecall(items: RecallItem[], excluded: ReadonlySet<string>, visible: ReadonlySet<string>, builder = buildOwnerRecall): string {
  try { return builder(items, excluded, visible); }
  catch { return recallPreviews(items); }
}

export function recallPreviews(items: RecallItem[]): string {
  try {
    const seen = new Set<string>();
    const unique = items.slice().reverse().filter(item => {
      const key = recallKey(item.text);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).reverse();
    const selected = unique.length <= 4 ? unique : [unique[0], ...unique.slice(-3)];
    return selected.map(item => `${item.id} (${item.text.length} chars): ${JSON.stringify(redactSecrets(item.text).slice(0, 120))}`).join("\n");
  } catch {
    return `${items.length} message(s) unavailable; use checkpoint_read.`;
  }
}
