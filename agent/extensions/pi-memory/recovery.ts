/** Deleting memory entries, and the durable records that make a deletion reversible. */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isValidDailyDate, isValidProjectKey, paths, readFileSafe } from "./store.ts";

const ENTRY_META_COMMENT =
	/^<!-- (?:(?:last updated: )?\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|HANDOFF \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[[^\]\r\n]+\] -->$/;
const RECOVERY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type MemoryTarget = "long_term" | "project" | "daily";

export interface RecoveryRecord {
	version: 1;
	id: string;
	createdAt: string;
	target: MemoryTarget;
	/** Stable project key captured at deletion time, so restore from another
	 * session/project cannot silently write the entry into the wrong project. */
	projectKey?: string;
	date?: string;
	removedContent: string[];
	restoredAt?: string;
}

/**
 * Remove every generated entry containing `match` (case-insensitive) from
 * `content`. Generated entries start at a pi-memory timestamp comment and end
 * at the next one, so multi-paragraph writes are removed as a unit. Content
 * before the first generated entry falls back to blank-line paragraph blocks.
 * Returns the surviving content and complete removed entries.
 */
export function forgetBlocks(content: string, match: string): { content: string; removed: string[] } {
	const needle = match.trim().toLowerCase();
	if (!needle) return { content, removed: [] };
	const newline = content.includes("\r\n") ? "\r\n" : "\n";

	const blocks: string[] = [];
	let currentLines: string[] = [];
	let currentIsStamped = false;
	const flushCurrent = () => {
		const current = currentLines.join("\n").trim();
		if (!current) return;
		if (currentIsStamped) blocks.push(current);
		else blocks.push(...current.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean));
	};
	for (const line of content.replace(/\r\n?/g, "\n").replace(/^﻿/, "").split("\n")) {
		if (ENTRY_META_COMMENT.test(line)) {
			flushCurrent();
			currentLines = [line];
			currentIsStamped = true;
		} else {
			currentLines.push(line);
		}
	}
	flushCurrent();

	const matches = (block: string) => block.toLowerCase().includes(needle);
	const removed = blocks.filter(matches);
	if (removed.length === 0) return { content, removed };
	const joined = blocks.filter((block) => !matches(block)).join("\n\n").trim();
	return {
		content: joined ? `${joined}\n`.replace(/\n/g, newline) : "",
		removed: removed.map((block) => block.replace(/\n/g, newline)),
	};
}

export function recoveryPath(recoveryId: string): string | null {
	if (!RECOVERY_ID.test(recoveryId)) return null;
	return path.join(paths.recovery, `${recoveryId}.json`);
}

function isRecoveryRecord(value: unknown): value is RecoveryRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<RecoveryRecord>;
	const keyed = typeof record.projectKey === "string" && isValidProjectKey(record.projectKey);
	const validTarget = record.target === "long_term"
		|| (record.target === "project" && keyed)
		|| (record.target === "daily" && (keyed || record.projectKey === undefined)
			&& typeof record.date === "string" && isValidDailyDate(record.date));
	return (
		record.version === 1 &&
		typeof record.id === "string" &&
		RECOVERY_ID.test(record.id) &&
		validTarget &&
		Array.isArray(record.removedContent) &&
		record.removedContent.length > 0 &&
		record.removedContent.every((entry) => typeof entry === "string")
	);
}

export const serializeRecoveryRecord = (record: RecoveryRecord): string => `${JSON.stringify(record, null, 2)}\n`;

export function writeRecoveryRecord(
	target: MemoryTarget,
	date: string | undefined,
	removedContent: string[],
	projectKey?: string,
): RecoveryRecord {
	const record: RecoveryRecord = {
		version: 1,
		id: randomUUID(),
		createdAt: new Date().toISOString(),
		target,
		...(projectKey ? { projectKey } : {}),
		...(date ? { date } : {}),
		removedContent,
	};
	const filePath = recoveryPath(record.id);
	if (!filePath) throw new Error("Failed to create a valid recovery ID.");
	fs.writeFileSync(filePath, serializeRecoveryRecord(record), { encoding: "utf-8", flag: "wx", mode: 0o600 });
	return record;
}

export function readRecoveryRecord(recoveryId: string): { record: RecoveryRecord; filePath: string } | null {
	const filePath = recoveryPath(recoveryId);
	if (!filePath) return null;
	const content = readFileSafe(filePath);
	if (!content) return null;
	try {
		const record: unknown = JSON.parse(content);
		if (!isRecoveryRecord(record) || record.id !== recoveryId) return null;
		return { record, filePath };
	} catch {
		return null;
	}
}
