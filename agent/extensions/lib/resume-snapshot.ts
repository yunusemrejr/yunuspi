import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { processIdentity } from "./process-owner.ts";
import { readJsonSafe, writeFileAtomicDurable } from "./durable-fs.ts";

export interface ResumeSnapshot {
	version: 1; sessionId: string; cwd: string; pid: number; pidIdentity?: string; host: string;
	status: "active" | "paused" | "completed"; reason?: string; objective?: string;
	openSteps: string[]; modifiedFiles: string[];
	verification: Array<{ command: string; status: "passed" | "failed" | "pending"; at: number }>;
	blockers: string[]; gitHead?: string; journalCursor?: { taskSeq: number; updatedAt: number }; updatedAt: number;
}

export function resumeSnapshotPath(baseDir: string, sessionId: string): string {
	return path.join(baseDir, "resume", `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}
export function resumeSnapshotDigest(snapshot: ResumeSnapshot): string {
	const { updatedAt: _updatedAt, ...stable } = snapshot;
	return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}
export function writeResumeSnapshot(baseDir: string, snapshot: ResumeSnapshot): void {
	const bounded = { ...snapshot, openSteps: snapshot.openSteps.slice(0, 12), modifiedFiles: snapshot.modifiedFiles.slice(0, 25), verification: snapshot.verification.slice(0, 8), blockers: snapshot.blockers.slice(0, 6) };
	writeFileAtomicDurable(resumeSnapshotPath(baseDir, snapshot.sessionId), JSON.stringify(bounded));
}
export function readResumeSnapshot(baseDir: string, sessionId: string): ResumeSnapshot | undefined {
	const result = readJsonSafe<ResumeSnapshot>(resumeSnapshotPath(baseDir, sessionId));
	if (!result.ok) return undefined;
	const s = result.data;
	if (!s || s.version !== 1 || s.sessionId !== sessionId || typeof s.cwd !== "string" || !Number.isSafeInteger(s.pid) || s.pid <= 0 || typeof s.host !== "string" || !["active", "paused", "completed"].includes(s.status) || !Number.isFinite(s.updatedAt)
		|| ![s.openSteps, s.modifiedFiles, s.blockers].every(a => Array.isArray(a) && a.every(x => typeof x === "string"))
		|| !Array.isArray(s.verification) || !s.verification.every(v => v && typeof v.command === "string" && ["passed", "failed", "pending"].includes(v.status) && Number.isFinite(v.at))
		|| (s.journalCursor !== undefined && (!s.journalCursor || typeof s.journalCursor !== "object" || !Number.isSafeInteger(s.journalCursor.taskSeq) || s.journalCursor.taskSeq < 0 || !Number.isFinite(s.journalCursor.updatedAt)))
		|| [s.objective, s.reason, s.gitHead, s.pidIdentity].some(x => x !== undefined && typeof x !== "string")) return undefined;
	return s;
}
export function isProcessAlive(pid: number, identity?: string, host?: string): boolean {
	if (host && host !== os.hostname()) return true;
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
	const actual = identity ? processIdentity(pid) : "";
	return !identity || !actual || actual === identity;
}
export function findLatestInterruptedSnapshot(baseDir: string, cwd: string, options?: { sessionId?: string }): ResumeSnapshot | undefined {
	const own = options?.sessionId ? readResumeSnapshot(baseDir, options.sessionId) : undefined;
	if (own && own.cwd === cwd) {
		return own.status === "completed" ? undefined : own;
	}
	let files: string[];
	try { files = fs.readdirSync(path.join(baseDir, "resume")); } catch { return undefined; }
	let latest: ResumeSnapshot | undefined;
	let latestCompletedAt = -Infinity;
	for (const file of files) {
		if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
		const parsed = readJsonSafe<ResumeSnapshot>(path.join(baseDir, "resume", file));
		if (!parsed.ok || typeof parsed.data?.sessionId !== "string" || path.basename(resumeSnapshotPath(baseDir, parsed.data.sessionId)) !== file) continue;
		const s = readResumeSnapshot(baseDir, parsed.data.sessionId);
		if (!s || s.cwd !== cwd) continue;
		if (s.status === "completed") {
			if (s.updatedAt > latestCompletedAt) latestCompletedAt = s.updatedAt;
			continue;
		}
		if (!isProcessAlive(s.pid, s.pidIdentity, s.host) && (!latest || s.updatedAt > latest.updatedAt)) latest = s;
	}
	if (latest && latest.updatedAt <= latestCompletedAt) return undefined;
	return latest;
}
export function reconcileResumeSnapshot(snapshot: ResumeSnapshot, live?: { liveTaskSeq?: number; liveGitHead?: string }): { resumable: boolean; staleNotes: string[]; summary: string } {
	const staleNotes: string[] = [];
	if (snapshot.journalCursor && live?.liveTaskSeq !== undefined && snapshot.journalCursor.taskSeq !== live.liveTaskSeq) staleNotes.push("Task journal has changed; check current task state.");
	if (snapshot.gitHead && live?.liveGitHead && snapshot.gitHead !== live.liveGitHead) staleNotes.push("Git HEAD has changed; recheck the working tree.");
	const lines = ["[Session Resume]", ...staleNotes, snapshot.objective && `Objective: ${snapshot.objective.slice(0, 240)}`, snapshot.openSteps.length && `Open: ${snapshot.openSteps.join("; ").slice(0, 200)}`, snapshot.modifiedFiles.length && `Files: ${snapshot.modifiedFiles.join(", ").slice(0, 150)}`, snapshot.verification.length && `Checks: ${snapshot.verification.map(v => `${v.command} (${v.status})`).join("; ").slice(0, 150)}`, snapshot.blockers.length && `Blockers: ${snapshot.blockers.join("; ").slice(0, 100)}`].filter(Boolean);
	return { resumable: snapshot.status !== "completed", staleNotes, summary: lines.join("\n").slice(0, 900) };
}
