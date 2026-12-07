/** Where memory lives on disk: paths, project scope, dated logs and safe file access. */
import * as fs from "node:fs";
import * as path from "node:path";
import { projectMemoryKey } from "./project-identity.ts";
import { parseScratchpad } from "./scratchpad.ts";

type MemoryEnv = { [key: string]: string | undefined };

export function resolveMemoryDir(env: MemoryEnv = process.env): string {
	if (env.PI_MEMORY_DIR) return env.PI_MEMORY_DIR;
	const home =
		env.HOME ??
		env.USERPROFILE ??
		(env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : undefined) ??
		"~";
	return path.join(home, ".pi", "agent", "memory");
}

const layout = (dir: string) => ({
	dir,
	memory: path.join(dir, "MEMORY.md"),
	scratchpad: path.join(dir, "SCRATCHPAD.md"),
	daily: path.join(dir, "daily"),
	recovery: path.join(dir, "recovery"),
	projects: path.join(dir, "projects"),
});

export const paths = layout(resolveMemoryDir());

/** Override base directory (for testing). */
export function _setBaseDir(baseDir: string) {
	Object.assign(paths, layout(baseDir));
}

/** Reset to default paths (for testing). */
export function _resetBaseDir() {
	_setBaseDir(resolveMemoryDir());
}

// PROJECT_SCOPE (checked by verify-harness.mjs): memory used to be user-global, so
// one project's epics were injected into every other project. Daily logs and one
// memory file per project are now scoped by the session cwd; legacy flat daily/*.md
// files are no longer injected but stay qmd-searchable.
export const session: { cwd?: string } = {};

export const activeProjectKey = (): string => projectMemoryKey(session.cwd);

export function memoryPathsFor(cwd: string | undefined) {
	const key = projectMemoryKey(cwd);
	return {
		global: paths.memory,
		project: path.join(paths.projects, `${key}.md`),
		daily: path.join(paths.daily, key),
	};
}

export const projectMemoryFile = (): string => memoryPathsFor(session.cwd).project;
export const projectDailyDir = (): string => memoryPathsFor(session.cwd).daily;

export function isValidProjectKey(key: string): boolean {
	return key === "global" || /^[A-Za-z0-9._-]+-[0-9a-f]{24}$/i.test(key);
}

function assertProjectKey(key: string): string {
	if (!isValidProjectKey(key)) throw new Error("Invalid project memory key.");
	return key;
}

export const projectMemoryFileForKey = (key: string): string =>
	path.join(paths.projects, `${assertProjectKey(key)}.md`);

export const projectDailyPathForKey = (key: string, date: string): string =>
	path.join(paths.daily, assertProjectKey(key), `${date}.md`);

export function ensureDirs() {
	for (const dir of [paths.dir, paths.daily, paths.recovery, paths.projects, projectDailyDir()]) {
		fs.mkdirSync(dir, { recursive: true });
	}
}

// Daily logs are keyed by the user's LOCAL calendar day. toISOString() is UTC,
// which filed every evening write (after 5pm PDT) under tomorrow's date and made
// the injected "today's log" look at the wrong file.
const pad2 = (n: number): string => String(n).padStart(2, "0");
const localDateStr = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

export const todayStr = (): string => localDateStr(new Date());

export function yesterdayStr(): string {
	const d = new Date();
	d.setDate(d.getDate() - 1);
	return localDateStr(d);
}

export function nowTimestamp(): string {
	const d = new Date();
	return `${localDateStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export const shortSessionId = (sessionId: string): string => sessionId.slice(0, 8);

/** The comment that starts every generated memory entry. */
export const entryStamp = (sid: string, timestamp: string): string => `<!-- ${timestamp} [${sid}] -->`;

export function isValidDailyDate(date: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
	const [year, month, day] = date.split("-").map(Number);
	const parsed = new Date(Date.UTC(year, month - 1, day));
	return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function dailyPath(date: string): string {
	if (!isValidDailyDate(date)) {
		throw new Error(`Invalid daily date: ${date}. Expected YYYY-MM-DD.`);
	}
	return path.join(projectDailyDir(), `${date}.md`);
}

const MAX_SAFE_MEMORY_FILE_BYTES = 8 * 1024 * 1024;

/** Regular files up to 8 MB only: never follows a symlink or blocks on a FIFO. */
export function readFileSafe(filePath: string): string | null {
	let fd: number | undefined;
	try {
		const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
		const nonblock = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
		fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonblock);
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_SAFE_MEMORY_FILE_BYTES) return null;
		const bytes = Buffer.allocUnsafe(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (read === 0) break;
			offset += read;
		}
		return bytes.subarray(0, offset).toString("utf-8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* best effort */ }
		}
	}
}

/** O_APPEND never writes back a stale read from another session. */
export function appendMemoryEntry(filePath: string, existing: string, entry: string): void {
	const separator = existing.trim() ? "\n\n" : "";
	fs.appendFileSync(filePath, separator + entry, { encoding: "utf-8", mode: 0o600 });
}

/** This project's daily log file names, oldest first. Throws when the folder is unreadable. */
export function dailyLogFiles(): string[] {
	return fs.readdirSync(projectDailyDir()).filter((f) => f.endsWith(".md")).sort();
}

/** Collect a fast on-disk inventory of the memory files (no qmd needed). */
export function getMemoryInventory() {
	const longTerm = readFileSafe(paths.memory) ?? "";
	const items = parseScratchpad(readFileSafe(paths.scratchpad) ?? "");
	let dailyFiles: string[] = [];
	try {
		dailyFiles = dailyLogFiles();
	} catch { /* No daily folder yet. */ }
	return {
		dir: paths.dir,
		longTermChars: longTerm.trim().length,
		scratchpadOpen: items.filter((i) => !i.done).length,
		scratchpadTotal: items.length,
		dailyCount: dailyFiles.length,
		latestDaily: dailyFiles.at(-1)?.replace(/\.md$/, "") ?? null,
	};
}

export function positiveIntOr(value: string | undefined, fallback: number): number {
	const configured = Number(value);
	return Number.isInteger(configured) && configured > 0 ? configured : fallback;
}
