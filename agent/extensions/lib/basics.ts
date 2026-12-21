/** Small checks that many extensions need. No state and no dependencies beyond Node. */
import * as os from "node:os";
import * as path from "node:path";

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNotFoundError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** True when `candidate` is `base` itself or lies below it. Compares resolved paths; symlinks are not followed. */
export function pathWithin(base: string, candidate: string): boolean {
	const resolvedBase = path.resolve(base);
	const resolvedCandidate = path.resolve(candidate);
	return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

/** `undefined` means the system would not say whether the process exists. */
export function processIsAlive(pid: number): boolean | undefined {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		return undefined;
	}
}

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

/** Extract concatenated plain text from a string, message object, or content-block array. */
export function textOf(value: unknown, joiner = "\n"): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const item of value) {
			if (typeof item === "string") parts.push(item);
			else if (isRecord(item) && item.type === "text" && typeof item.text === "string") parts.push(item.text);
		}
		return parts.join(joiner);
	}
	if (isRecord(value)) {
		if (typeof value.text === "string") return value.text;
		if ("content" in value) return textOf(value.content, joiner);
	}
	return "";
}

/** Bound text to `maxChars` characters, appending `suffix` when truncated. */
export function clipText(text: string, maxChars: number, suffix = "…"): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const cut = Math.max(0, maxChars - suffix.length);
	return `${text.slice(0, cut)}${suffix}`;
}

/** Read the active session id from an extension context, falling back to `fallback`. */
export function sessionIdOf(ctx: any, fallback = "default"): string {
	try {
		const id = ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionId;
		if (typeof id === "string" && id.trim().length > 0) return id.trim();
	} catch { /* fall through */ }
	return fallback;
}

/** Compact human-readable elapsed time (e.g. `420ms`, `12s`, `3m 4s`, `1h 2m`). */
export function formatDurationMs(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}
