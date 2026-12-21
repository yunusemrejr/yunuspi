/**
 * Zero-cost local evidence inspector over recent branch tool calls.
 *
 * Scans up to the last 200 completed branch tool calls without calling any model
 * or replaying bulky outputs, reporting:
 * - Compact secret-redacted argument signatures
 * - Live filesystem staleness (`statSync().ctimeMs > toolTimestamp` -> "changed since, reread")
 * - Next `read` pagination continuation (`offset=N`) when a read stopped partway through a file
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { clipText, textOf } from "./basics.ts";
import { redactSecrets } from "./memory-redaction.ts";

const MAX_RECENT_CALLS = 200;
const NEXT_OFFSET_RE = /\boffset=(\d+)\b|lines\s+(\d+)\s*[-–]\s*(\d+)\s+of\s+(\d+)/i;

export interface RecentToolEvidence {
	tool: string;
	target: string;
	ok: boolean;
	timestamp: number;
	stale?: boolean;
	nextOffset?: number;
}

function resolveTargetPath(args: Record<string, unknown>, cwd: string): string | undefined {
	const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
	if (!raw || !raw.trim()) return undefined;
	return path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
}

function summarizeArgs(tool: string, args: Record<string, unknown>, cwd: string): string {
	const file = resolveTargetPath(args, cwd);
	if (file) {
		const rel = path.relative(cwd, file);
		const shown = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
		const range = typeof args.offset === "number" || typeof args.limit === "number"
			? ` [offset=${args.offset ?? 1}${typeof args.limit === "number" ? ` limit=${args.limit}` : ""}]`
			: "";
		return `${shown}${range}`;
	}
	if (tool === "bash" && typeof args.command === "string") {
		return clipText(redactSecrets(args.command.replace(/\s+/g, " ").trim()), 110);
	}
	if (typeof args.pattern === "string") {
		const dir = typeof args.path === "string" ? ` in ${args.path}` : "";
		return clipText(redactSecrets(`${args.pattern}${dir}`), 110);
	}
	const compact = redactSecrets(JSON.stringify(args));
	return clipText(compact, 110);
}

function extractNextOffset(resultText: string): number | undefined {
	const m = NEXT_OFFSET_RE.exec(resultText);
	if (!m) return undefined;
	if (m[1]) {
		const n = Number.parseInt(m[1], 10);
		return Number.isSafeInteger(n) && n > 1 ? n : undefined;
	}
	if (m[3] && m[4]) {
		const end = Number.parseInt(m[3], 10);
		const total = Number.parseInt(m[4], 10);
		if (Number.isSafeInteger(end) && Number.isSafeInteger(total) && end < total) return end + 1;
	}
	return undefined;
}

/** Collect compact evidence for recent completed branch tool calls (newest last). */
export function inspectRecentWorkState(
	branchEntries: readonly any[],
	cwd: string,
	options: { limit?: number; stat?: (file: string) => { ctimeMs: number } | undefined } = {},
): RecentToolEvidence[] {
	const limit = Math.max(1, Math.min(MAX_RECENT_CALLS, options.limit ?? 30));
	const statFile = options.stat ?? ((file: string) => {
		try { return fs.statSync(file); } catch { return undefined; }
	});

	const callsById = new Map<string, { name: string; args: Record<string, unknown>; timestamp: number }>();
	const rows: RecentToolEvidence[] = [];

	for (const entry of branchEntries) {
		const msg = entry?.type === "message" ? entry.message : entry;
		if (!msg || typeof msg !== "object") continue;
		const ts = typeof msg.timestamp === "number" ? msg.timestamp : 0;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
					callsById.set(block.id, {
						name: block.name,
						args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
						timestamp: ts,
					});
				}
			}
		} else if (msg.role === "toolResult") {
			const call = typeof msg.toolCallId === "string" ? callsById.get(msg.toolCallId) : undefined;
			const tool = String(msg.toolName || call?.name || "tool");
			const args = call?.args ?? {};
			const resultTs = ts || call?.timestamp || 0;
			const absPath = (tool === "read" || tool === "edit" || tool === "write") ? resolveTargetPath(args, cwd) : undefined;
			let stale: boolean | undefined;
			if (absPath && tool === "read" && !msg.isError && resultTs > 0) {
				const st = statFile(absPath);
				if (st && st.ctimeMs > resultTs) stale = true;
			}
			const nextOffset = tool === "read" && !msg.isError ? extractNextOffset(textOf(msg.content)) : undefined;
			rows.push({
				tool,
				target: summarizeArgs(tool, args, cwd),
				ok: !msg.isError,
				timestamp: resultTs,
				...(stale ? { stale: true } : {}),
				...(nextOffset !== undefined ? { nextOffset } : {}),
			});
		}
	}

	return rows.slice(-limit);
}

export function formatRecentWorkState(rows: readonly RecentToolEvidence[]): string {
	if (rows.length === 0) return "No completed tool calls in this branch yet.";
	return rows.map((row) => {
		const flags: string[] = [];
		if (!row.ok) flags.push("ERROR");
		if (row.stale) flags.push("changed since, reread");
		if (row.nextOffset !== undefined) flags.push(`next offset=${row.nextOffset}`);
		const suffix = flags.length ? ` [${flags.join("; ")}]` : "";
		return `- ${row.tool}: ${row.target}${suffix}`;
	}).join("\n");
}
