import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { renameReplacing, syncDirectory } from "../../../core/coding-agent/src/utils/platform-fs.js";

export function writeFileAtomicDurable(targetPath: string, data: string | Uint8Array, options?: { mode?: number; dirMode?: number }): void {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true, mode: options?.dirMode ?? 0o700 });
	const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(tmp, "wx", options?.mode ?? 0o600);
		fs.writeFileSync(fd, data);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		renameReplacing(tmp, targetPath);
		try { syncDirectory(dir); } catch { /* directory sync is not supported everywhere */ }
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch { /* preserve original error */ }
		try { fs.unlinkSync(tmp); } catch { /* cleanup must not mask a write failure */ }
	}
}

export function readJsonSafe<T = unknown>(filePath: string): { ok: true; data: T } | { ok: false; missing: boolean; error?: string } {
	try { return { ok: true, data: JSON.parse(fs.readFileSync(filePath, "utf8")) as T }; }
	catch (error) {
		const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
		return { ok: false, missing, ...(missing ? {} : { error: error instanceof Error ? error.message : String(error) }) };
	}
}

export function createSerializedWriter(): { run<T>(key: string, fn: () => Promise<T> | T): Promise<T> } {
	const tails = new Map<string, Promise<void>>();
	return { run<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
		const result = (tails.get(key) ?? Promise.resolve()).then(fn);
		const tail = result.then(() => {}, () => {});
		tails.set(key, tail);
		void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
		return result;
	} };
}
