/** The memory_forget and memory_restore tools: reversible deletion. */
import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum, Type } from "@yunuspi/ai";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { markSnapshotDirty } from "./context.ts";
import { acquireMemoryMutation, readMemoryForMutation, replaceMemoryFile } from "./mutation.ts";
import { errorResult, responsePreview, textResult } from "./preview.ts";
import { refreshSearchIndex } from "./qmd.ts";
import {
	forgetBlocks, type MemoryTarget, readRecoveryRecord, recoveryPath, serializeRecoveryRecord, writeRecoveryRecord,
} from "./recovery.ts";
import {
	activeProjectKey, appendMemoryEntry, ensureDirs, isValidDailyDate, paths, projectDailyPathForKey,
	projectMemoryFileForKey, todayStr,
} from "./store.ts";

const entries = (count: number) => `${count} entr${count === 1 ? "y" : "ies"}`;

function targetFile(target: MemoryTarget, projectKey: string, date: string): string {
	if (target === "daily") return projectDailyPathForKey(projectKey, date);
	return target === "project" ? projectMemoryFileForKey(projectKey) : paths.memory;
}

function registerForget(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_forget",
		label: "Memory Forget",
		description: [
			"Delete outdated or incorrect facts from memory. Removes every entry/paragraph",
			"containing the match string (case-insensitive substring) from global MEMORY.md,",
			"this project's memory, or a daily log when target='daily'. Every deletion creates a durable recovery record",
			"whose visible recovery ID can be passed to memory_restore if the deletion was wrong.",
			"Use this when the user corrects a stored fact or a memory is no longer true —",
			"stale entries keep resurfacing in retrieval and cause confidently wrong answers.",
		].join("\n"),
		parameters: Type.Object({
			match: Type.String({
				description: "Case-insensitive substring identifying the fact(s) to remove",
			}),
			target: Type.Optional(
				StringEnum(["long_term", "project", "daily"] as const, {
					description:
						"Where to delete from: 'long_term' (global MEMORY.md, default), 'project', or 'daily'",
				}),
			),
			date: Type.Optional(
				Type.String({
					description:
						"Daily log date (YYYY-MM-DD) when target='daily'. Default: today.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal) {
			// Session transitions may run while this invocation waits for its owner.
			const projectKey = activeProjectKey();
			const release = await acquireMemoryMutation(paths.dir, signal);
			try {
				signal?.throwIfAborted();
				ensureDirs();
				const target: MemoryTarget = params.target ?? "long_term";
				if (!params.match.trim()) return errorResult("Error: 'match' must not be empty.");
				if (target !== "long_term" && target !== "project" && target !== "daily") {
					throw new Error(`Unknown memory_forget target '${String(target)}'.`);
				}
				const date = target === "daily" ? (params.date ?? todayStr()) : undefined;
				if (date !== undefined && !isValidDailyDate(date)) {
					return errorResult(`Invalid date format: ${date}. Use YYYY-MM-DD.`, { date });
				}
				const filePath = targetFile(target, projectKey, date!);
				const existing = readMemoryForMutation(filePath);
				if (!existing?.trim()) {
					return textResult(`Nothing stored in ${filePath} — nothing to forget.`, { path: filePath, removed: 0 });
				}
				const result = forgetBlocks(existing, params.match);
				if (result.removed.length === 0) {
					return textResult(`No entries matching "${params.match}" in ${filePath}.`, { path: filePath, removed: 0 });
				}

				// Persist the complete recovery payload before mutating the source file.
				// If either write fails, we never report a successful unrecoverable deletion.
				const recovery = writeRecoveryRecord(target, date, result.removed, target === "long_term" ? undefined : projectKey);
				replaceMemoryFile(filePath, result.content);
				// A forgotten fact must leave the injected snapshot too, whichever file it
				// lived in: forgotten but still injected defeats the point of forgetting.
				markSnapshotDirty();
				release();
				await refreshSearchIndex();

				const removedPreview = responsePreview(result.removed.join("\n\n"), "start");
				return textResult(
					`Removed ${entries(result.removed.length)} from ${filePath}. ` +
						`Recovery ID: ${recovery.id}. To undo this deletion, call memory_restore with that ID.\n\n` +
						"Removed content preview:\n\n" +
						removedPreview.preview,
					{
						path: filePath,
						target,
						removed: result.removed.length,
						recoveryId: recovery.id,
						recoveryPath: recoveryPath(recovery.id),
						removedPreview,
					},
				);
			} finally {
				release();
			}
		},
	});
}

function registerRestore(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_restore",
		label: "Memory Restore",
		description: [
			"Restore entries removed by memory_forget using the recovery ID returned by that tool.",
			"Restoration is idempotent and appends only missing entries, so later memory writes survive.",
		].join("\n"),
		parameters: Type.Object({
			recoveryId: Type.String({
				description: "Recovery ID returned by memory_forget",
			}),
		}),
		async execute(_toolCallId, params, signal) {
			const release = await acquireMemoryMutation(paths.dir, signal);
			try {
				signal?.throwIfAborted();
				ensureDirs();
				const loaded = readRecoveryRecord(params.recoveryId);
				if (!loaded) {
					return errorResult(`No valid recovery record found for ID ${params.recoveryId}.`, { recoveryId: params.recoveryId });
				}
				const { record, filePath: recordPath } = loaded;
				if (record.restoredAt) {
					return textResult(`Recovery ${record.id} was already restored at ${record.restoredAt}.`, { recoveryId: record.id, restoredAt: record.restoredAt });
				}
				// Older daily records predate project identity. Their payload remains
				// intact for manual recovery, but never guess the active project's path.
				if (record.target === "daily" && !record.projectKey) {
					throw new Error(
						`Legacy daily recovery '${record.id}' has no project identity; refusing to guess the restore destination. Recovery record: ${recordPath}`,
					);
				}

				const targetPath = targetFile(record.target, record.projectKey!, record.date!);
				const existing = readMemoryForMutation(targetPath) ?? "";
				const missing = record.removedContent.filter((entry) => !existing.includes(entry));
				if (missing.length > 0) {
					fs.mkdirSync(path.dirname(targetPath), { recursive: true });
					appendMemoryEntry(targetPath, existing, `${missing.join("\n\n")}\n`);
					markSnapshotDirty();
				}
				record.restoredAt = new Date().toISOString();
				replaceMemoryFile(recordPath, serializeRecoveryRecord(record));
				release();
				if (missing.length > 0) await refreshSearchIndex();
				return textResult(
					missing.length > 0
						? `Restored ${entries(missing.length)} to ${targetPath}.`
						: `Recovery ${record.id} was already present in ${targetPath}; marked as restored.`,
					{ recoveryId: record.id, target: record.target, path: targetPath, restored: missing.length },
				);
			} finally {
				release();
			}
		},
	});
}

export function registerForgetTools(pi: ExtensionAPI) {
	registerForget(pi);
	registerRestore(pi);
}
