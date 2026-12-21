/**
 * Zero-LLM file-edit recovery helpers & sibling-bug twin finder.
 *
 * 1. `smallFileBody`: return the numbered live body of a small file (<= 6 KB)
 *    inline on stale-write refusals.
 * 2. `findCorrectedTwins`: after a small 1-3 line code edit, run `git grep -nIF`
 *    (bounded <= 1.5 s) for the removed expression and report 1-5 sibling sites
 *    still carrying the old pattern (>5 ignored as common idioms).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const DEFAULT_SMALL_FILE_BYTES = 6 * 1024;
const MAX_TWIN_MATCHES = 5;
const MAX_EDIT_LINES_FOR_TWINS = 3;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|rb|php|java|kt|cs|c|cc|cpp|h|hpp|sh|bash|zsh|sql|swift|lua|zig)$/i;

/** Return the numbered body of a small UTF-8 file (<= maxBytes), or undefined if absent/binary/larger. */
export function smallFileBody(filePath: string, maxBytes = DEFAULT_SMALL_FILE_BYTES): string | undefined {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile() || stat.size > maxBytes) return undefined;
		const buf = fs.readFileSync(filePath);
		if (buf.includes(0)) return undefined; // binary
		const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
		const pad = String(lines.length).length;
		return lines.map((line, i) => `${String(i + 1).padStart(pad, " ")}| ${line}`).join("\n");
	} catch {
		return undefined;
	}
}

function extractChangedNeedle(oldText: string, newText: string): string | undefined {
	const oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
	const newLines = newText.replace(/\r\n/g, "\n").split("\n");
	if (oldLines.length > MAX_EDIT_LINES_FOR_TWINS || newLines.length > MAX_EDIT_LINES_FOR_TWINS) return undefined;
	const newSet = new Set(newLines.map((l) => l.trim()));
	const removed = oldLines.map((l) => l.trim()).filter((l) => l.length >= 14 && !newSet.has(l));
	if (removed.length === 0) return undefined;
	// Prefer a non-comment, non-import, non-brace-only code line with an identifier or call.
	const candidate = removed
		.filter((line) => !/^(?:\/\/|\/\*|\*|#|import\b|export\s+\{|return\s*[{[]?;?$|[{}()[\];,]+$)/.test(line))
		.sort((a, b) => b.length - a.length)[0];
	if (!candidate || candidate.length > 160 || !/[A-Za-z_]\w*\s*[.([]/.test(candidate)) return undefined;
	return candidate;
}

export interface TwinSite {
	file: string;
	line: number;
	text: string;
}

/**
 * After a small 1-3 line code edit, search the git repo for 1-5 other sites still
 * holding the exact removed line. Returns [] if >5 matches (common idiom) or on timeout/non-git.
 */
export function findCorrectedTwins(
	filePath: string,
	oldText: string,
	newText: string,
	cwd: string,
	options: { timeoutMs?: number; maxMatches?: number } = {},
): TwinSite[] {
	if (!CODE_EXT_RE.test(filePath)) return [];
	const needle = extractChangedNeedle(oldText, newText);
	if (!needle) return [];
	const maxMatches = options.maxMatches ?? MAX_TWIN_MATCHES;
	const timeout = options.timeoutMs ?? 1500;
	try {
		const out = execFileSync(
			"git",
			["grep", "-nIF", "--max-count", String(maxMatches + 2), "--", needle],
			{ cwd, encoding: "utf8", timeout, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "ignore"] },
		);
		const absEdited = path.resolve(cwd, filePath);
		const sites: TwinSite[] = [];
		for (const row of out.split(/\r?\n/)) {
			if (!row) continue;
			const first = row.indexOf(":");
			const second = first > 0 ? row.indexOf(":", first + 1) : -1;
			if (first <= 0 || second <= first + 1) continue;
			const rel = row.slice(0, first);
			const line = Number.parseInt(row.slice(first + 1, second), 10);
			if (!Number.isSafeInteger(line) || line <= 0) continue;
			if (path.resolve(cwd, rel) === absEdited) continue;
			sites.push({ file: rel, line, text: row.slice(second + 1).trim().slice(0, 140) });
			if (sites.length > maxMatches) return []; // common idiom, do not nag
		}
		return sites;
	} catch {
		return [];
	}
}

export function formatTwinNotice(sites: readonly TwinSite[]): string | undefined {
	if (sites.length === 0) return undefined;
	const list = sites.map((s) => `- ${s.file}:${s.line}: ${s.text}`).join("\n");
	return `[edit-twins] Found ${sites.length} other site${sites.length === 1 ? "" : "s"} still matching the line you just changed — check whether the same fix applies there:\n${list}`;
}
