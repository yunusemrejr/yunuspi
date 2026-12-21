import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { renameReplacing, syncDirectory } from "@yunuspi/coding-agent/platform-fs";

export interface AtomicWriteOptions {
	mode?: number;
	dirMode?: number;
	/** Set false for high-frequency advisory stores where atomic rename suffices without disk fsync. */
	fsync?: boolean;
}

export function writeFileAtomicDurable(targetPath: string, data: string | Uint8Array, options?: AtomicWriteOptions): void {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true, mode: options?.dirMode ?? 0o700 });
	const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
	const doSync = options?.fsync !== false;
	let fd: number | undefined;
	try {
		fd = fs.openSync(tmp, "wx", options?.mode ?? 0o600);
		fs.writeFileSync(fd, data);
		if (doSync) fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		renameReplacing(tmp, targetPath);
		if (doSync) {
			try { syncDirectory(dir); } catch { /* directory sync is not supported everywhere */ }
		}
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch { /* preserve original error */ }
		try { fs.unlinkSync(tmp); } catch { /* cleanup must not mask a write failure */ }
	}
}

export async function writeFileAtomicDurableAsync(
	targetPath: string,
	data: string | Uint8Array,
	options?: AtomicWriteOptions,
): Promise<void> {
	const doSync = options?.fsync !== false;
	const dir = path.dirname(targetPath);
	await fsp.mkdir(dir, { recursive: true, mode: options?.dirMode ?? 0o700 });
	const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
	let handle: fsp.FileHandle | undefined;
	try {
		handle = await fsp.open(tmp, "wx", options?.mode ?? 0o600);
		await handle.writeFile(data);
		if (doSync) await handle.sync();
		await handle.close();
		handle = undefined;
		renameReplacing(tmp, targetPath);
		if (doSync) {
			try { syncDirectory(dir); } catch { /* directory sync is not supported everywhere */ }
		}
	} finally {
		if (handle !== undefined) try { await handle.close(); } catch { /* preserve original error */ }
		try { await fsp.unlink(tmp); } catch { /* cleanup must not mask a write failure */ }
	}
}

export function writeJsonAtomicDurable(
	targetPath: string,
	value: unknown,
	options?: AtomicWriteOptions & { indent?: number | null; trailingNewline?: boolean },
): void {
	const indent = options?.indent === undefined ? 2 : options.indent;
	const serialized = indent === null ? JSON.stringify(value) : JSON.stringify(value, null, indent);
	const body = options?.trailingNewline === false ? serialized : `${serialized}\n`;
	writeFileAtomicDurable(targetPath, body, options);
}

export function readJsonSafe<T = unknown>(filePath: string): { ok: true; data: T } | { ok: false; missing: boolean; error?: string } {
	try { return { ok: true, data: JSON.parse(fs.readFileSync(filePath, "utf8")) as T }; }
	catch (error) {
		const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
		return { ok: false, missing, ...(missing ? {} : { error: error instanceof Error ? error.message : String(error) }) };
	}
}

function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms: number): void {
	if (ms <= 0) return;
	try {
		Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
	} catch {
		const end = Date.now() + ms;
		while (Date.now() < end) { /* bounded spin fallback */ }
	}
}

export interface FileLockOptions {
	staleMs?: number;
	timeoutMs?: number;
	retryMs?: number;
}

/**
 * Exclusive cross-process advisory lockfile with stale-owner reclamation
 * (dead PID or expired mtime/timestamp). Falls through only if the lock cannot
 * be acquired within `timeoutMs` (throwing an error so RMW never races silently).
 */
export function withFileLock<T>(lockPath: string, fn: () => T, options: FileLockOptions = {}): T {
	const staleMs = options.staleMs ?? 15_000;
	const timeoutMs = options.timeoutMs ?? 2_000;
	const retryMs = options.retryMs ?? 15;
	const dir = path.dirname(lockPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const token = `${process.pid}:${randomUUID()}`;
	const deadline = Date.now() + timeoutMs;
	let acquired = false;
	for (;;) {
		try {
			fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: "wx", mode: 0o600 });
			acquired = true;
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			try {
				const stat = fs.lstatSync(lockPath);
				let stale = Date.now() - stat.mtimeMs > staleMs;
				if (!stale && stat.isFile() && stat.size < 4096) {
					try {
						const meta = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number; at?: number };
						if (typeof meta.pid === "number" && !isPidAlive(meta.pid)) stale = true;
						else if (typeof meta.at === "number" && Date.now() - meta.at > staleMs) stale = true;
					} catch {
						if (Date.now() - stat.mtimeMs > Math.min(staleMs, 2000)) stale = true;
					}
				}
				if (stale) {
					// Move aside and verify inode/dev before removing so a freshly-created lock
					// from another process racing on the same path is never unlinked.
					const aside = `${lockPath}.${process.pid}.${randomUUID()}.stale`;
					try {
						fs.renameSync(lockPath, aside);
						const moved = fs.lstatSync(aside);
						if (moved.ino !== stat.ino || moved.dev !== stat.dev) {
							try { fs.linkSync(aside, lockPath); } catch { /* a newer lock already exists */ }
						}
						try { fs.unlinkSync(aside); } catch { /* already gone */ }
					} catch {
						try { fs.unlinkSync(aside); } catch { /* ignore */ }
					}
					continue;
				}
			} catch (statErr) {
				if ((statErr as NodeJS.ErrnoException).code === "ENOENT") continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring file lock: ${lockPath}`);
			}
			sleepSyncMs(retryMs);
		}
	}
	try {
		return fn();
	} finally {
		if (acquired) {
			try {
				const current = fs.readFileSync(lockPath, "utf8");
				if (current.includes(token)) fs.unlinkSync(lockPath);
			} catch { /* already gone */ }
		}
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
