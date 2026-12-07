/**
 * The SCRATCHPAD.md checklist. Mutations work on the raw lines: an earlier
 * parse->mutate->serialize round-trip kept only checklist lines and silently
 * deleted hand-written notes, headers and sub-bullets on the first write.
 */

export interface ScratchpadItem {
	done: boolean;
	text: string;
	meta: string; // the <!-- timestamp [session] --> comment
}

const ITEM = /^- \[([ xX])\] (.+)$/;
const META_COMMENT = /^<!-- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[[^\]\r\n]+\] -->$/;

export function parseScratchpad(content: string): ScratchpadItem[] {
	const lines = content.split(/\r?\n/);
	return lines.flatMap((line, i) => {
		const match = line.match(ITEM);
		if (!match) return [];
		const meta = i > 0 && /^<!--.*-->$/.test(lines[i - 1]) ? lines[i - 1] : "";
		return [{ done: match[1].toLowerCase() === "x", text: match[2], meta }];
	});
}

export function serializeScratchpad(items: ScratchpadItem[]): string {
	const lines: string[] = ["# Scratchpad", ""];
	for (const item of items) {
		if (item.meta) lines.push(item.meta);
		lines.push(`- ${item.done ? "[x]" : "[ ]"} ${item.text}`);
	}
	return `${lines.join("\n")}\n`;
}

/** The line ending the file was saved with, so a CRLF scratchpad stays CRLF. */
const lineEnding = (content: string): string => (content.includes("\r\n") ? "\r\n" : "\n");

export function scratchpadAdd(content: string, text: string, meta: string): string {
	if (!content.trim()) return serializeScratchpad([{ done: false, text, meta }]);
	const eol = lineEnding(content);
	const base = content.replace(/(?:\r?\n)+$/, "");
	return `${base}${eol}${meta}${eol}- [ ] ${text}${eol}`;
}

export function scratchpadToggle(content: string, needle: string, done: boolean): { content: string; matched: boolean } {
	const lines = content.split(/\r?\n/);
	const lower = needle.toLowerCase();
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(ITEM);
		if (!m || (m[1].toLowerCase() === "x") === done || !m[2].toLowerCase().includes(lower)) continue;
		lines[i] = `- [${done ? "x" : " "}] ${m[2]}`;
		return { content: lines.join(lineEnding(content)), matched: true };
	}
	return { content, matched: false };
}

export function scratchpadClearDone(content: string): { content: string; removed: number } {
	const out: string[] = [];
	let removed = 0;
	for (const line of content.split(/\r?\n/)) {
		if (line.match(ITEM)?.[1].toLowerCase() === "x") {
			removed++;
			// Drop the item's timestamp comment directly above it, if any.
			if (out.length > 0 && META_COMMENT.test(out[out.length - 1])) out.pop();
			continue;
		}
		out.push(line);
	}
	return { content: out.join(lineEnding(content)), removed };
}
