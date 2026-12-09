/** The optional qmd search engine: availability, collection, indexing and queries. */
import type { ChildProcess } from "node:child_process";
import { sessionObservability } from "../lib/session-observability.ts";
import { execQmd, launchQmdDetached, resetQmdBinary } from "./qmd-spawn.ts";
import { paths, positiveIntOr } from "./store.ts";

// Positive results are stable for the session; negative results refresh quickly
// so a qmd installed (or set up) mid-session is picked up without a long wait.
const statusTtl = (positive: boolean): number => (positive ? 5 * 60 * 1000 : 5 * 1000);

let qmdAvailable = false;
let qmdAvailabilityCheckedAt = 0;
const collectionStatus = new Map<string, { checkedAt: number; exists: boolean }>();

export const isQmdAvailable = (): boolean => qmdAvailable;

/** Set qmd availability flag (for testing). */
export function _setQmdAvailable(value: boolean) {
	qmdAvailable = value;
	qmdAvailabilityCheckedAt = Date.now();
}

export function getQmdUpdateMode(): "background" | "manual" | "off" {
	const mode = process.env.PI_MEMORY_QMD_UPDATE?.toLowerCase();
	return mode === "manual" || mode === "off" ? mode : "background";
}

export const getQmdSearchTimeoutMs = (): number => positiveIntOr(process.env.PI_MEMORY_QMD_SEARCH_TIMEOUT_MS, 60_000);

/** Shown only on request (memory_status): memory search already works without qmd. */
export function qmdInstallInstructions(): string {
	return [
		"qmd was not found, so memory_search uses its built-in BM25 search (all modes work).",
		"Optional: installing qmd adds embedding search — npm install -g @tobilu/qmd (or bun install -g https://github.com/tobi/qmd).",
		"A qmd outside PATH is found in the usual nvm, bun, volta and ~/.local locations, or set PI_QMD_BIN.",
	].join("\n");
}

const runQmd = (args: string[]): Promise<void> =>
	new Promise((resolve, reject) => execQmd(args, 10_000, (err) => (err ? reject(err) : resolve())));

/** Auto-create the pi-memory collection and path contexts in qmd. */
export async function setupQmdCollection(): Promise<boolean> {
	try {
		await runQmd(["collection", "add", paths.dir, "--name", "pi-memory"]);
	} catch {
		// Collection may already exist under a different name — not critical
		return false;
	}
	const contexts: [string, string][] = [
		["/daily", "Daily append-only work logs organized by date"],
		["/", "Curated long-term memory: decisions, preferences, facts, lessons"],
	];
	for (const [ctxPath, desc] of contexts) {
		try {
			await runQmd(["context", "add", ctxPath, desc, "-c", "pi-memory"]);
		} catch {
			// Best effort — the context may already exist
		}
	}
	// Seed the cache so checkCollection doesn't re-run setup during the short negative-cache window.
	collectionStatus.set("pi-memory", { checkedAt: Date.now(), exists: true });
	return true;
}

export function detectQmd(): Promise<boolean> {
	if (qmdAvailabilityCheckedAt && Date.now() - qmdAvailabilityCheckedAt < statusTtl(qmdAvailable)) {
		return Promise.resolve(qmdAvailable);
	}
	return new Promise((resolve) => {
		// `qmd status` can trigger slow model/device probing (e.g. Vulkan fallback) that
		// outlasts a short startup timeout and reads as a false negative; `qmd collection
		// list` is light and still proves the binary is callable. A miss re-resolves, so a
		// mid-session install is found.
		if (!qmdAvailable) resetQmdBinary();
		execQmd(["collection", "list"], 15_000, (err) => {
			qmdAvailable = !err;
			qmdAvailabilityCheckedAt = Date.now();
			resolve(qmdAvailable);
		});
	});
}

// Newer or older qmd may print something other than an array (an object with a
// collections array, plain text): then the name appearing in the output is enough.
function listsCollection(stdout: string, name: string): boolean {
	try {
		const collections = JSON.parse(stdout);
		if (Array.isArray(collections)) {
			return collections.some((entry) => (typeof entry === "string" ? entry : entry?.name) === name);
		}
	} catch { /* Plain-text output. */ }
	return stdout.includes(name);
}

export function checkCollection(name: string): Promise<boolean> {
	const cached = collectionStatus.get(name);
	if (cached && Date.now() - cached.checkedAt < statusTtl(cached.exists)) {
		return Promise.resolve(cached.exists);
	}
	return new Promise((resolve) => {
		execQmd(["collection", "list", "--json"], 10_000, (err, stdout) => {
			const exists = !err && listsCollection(stdout, name);
			collectionStatus.set(name, { checkedAt: Date.now(), exists });
			resolve(exists);
		});
	});
}

let embedInFlight = false;
let embedPending = false;
let embedChild: ChildProcess | undefined;
let embedStopRequested = false;
/** A current index embeds in about a second and qmd resumes an interrupted
 * run where it stopped, so a run that overruns is stopped for the next trigger
 * to continue. The old ten-minute limit, repeated for a queued request, held
 * the process for 1222 s after a session ended. */
const EMBED_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * Ensure a background `qmd embed` is running so semantic/deep search stays
 * usable without the user ever running it. Returns true if an embed is now
 * running, false if embedding is unavailable (qmd missing or updates off).
 * A request during a run queues one more, so late writes don't wait for the
 * next session.
 */
export function ensureQmdEmbed(): boolean {
	if (getQmdUpdateMode() !== "background" || !qmdAvailable) return false;
	if (embedInFlight) {
		embedPending = true;
		return true;
	}
	embedInFlight = true;
	embedStopRequested = false;
	const startedAt = Date.now();
	embedChild = execQmd(["embed"], EMBED_TIMEOUT_MS, (error) => {
		embedInFlight = false;
		embedChild = undefined;
		// execFile marks a child it killed (timeout or stopQmdEmbed).
		const stopped = error?.killed === true;
		if (stopped) {
			try {
				sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.("ml.memory.embed-stopped", {
					count: 1, reason: embedStopRequested ? "shutdown" : "timeout", durationMs: Date.now() - startedAt,
				});
			} catch { /* optional visibility */ }
		}
		// A stopped run resumes at the next trigger; queuing it again would only repeat the overrun.
		if (embedPending && !stopped) {
			embedPending = false;
			ensureQmdEmbed();
		}
		if (stopped) embedPending = false;
	});
	return true;
}

/** Session end: stop an embed still running and drop the queued one, so exit never waits for it. */
export function stopQmdEmbed(): void {
	embedPending = false;
	if (!embedChild) return;
	embedStopRequested = true;
	embedChild.kill();
}

async function ensureQmdAvailableForUpdate(): Promise<boolean> {
	if (qmdAvailable) return true;
	return getQmdUpdateMode() === "background" && detectQmd();
}

let updateTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelQmdUpdate(): void {
	if (updateTimer) clearTimeout(updateTimer);
	updateTimer = null;
}

function scheduleQmdUpdate() {
	if (getQmdUpdateMode() !== "background") return;
	if (!qmdAvailable) {
		void ensureQmdAvailableForUpdate().then((ok) => {
			if (ok) scheduleQmdUpdate();
		});
		return;
	}
	cancelQmdUpdate();
	updateTimer = setTimeout(() => {
		updateTimer = null;
		execQmd(["update"], 30_000, () => ensureQmdEmbed());
	}, 500);
}

/** Re-index shortly after a memory write. */
export async function refreshSearchIndex(): Promise<void> {
	await ensureQmdAvailableForUpdate();
	scheduleQmdUpdate();
}

/**
 * Index the final writes without keeping this process alive for it (awaiting the
 * update added ~3 s to every session end). The next session's catch-up covers a
 * run that never finishes.
 */
export async function indexOnExit(): Promise<void> {
	await ensureQmdAvailableForUpdate();
	if (getQmdUpdateMode() === "background" && qmdAvailable) launchQmdDetached(["update"]);
}

// The limit reaches `qmd -n` as a CLI argument; NaN/0/negative/huge values
// from a confused model would produce broken qmd invocations.
export function clampSearchLimit(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.min(25, Math.max(1, Math.floor(value)));
}

export interface QmdSearchResult {
	path?: string;
	file?: string;
	score?: number;
	content?: string;
	chunk?: string;
	snippet?: string;
	title?: string;
	[key: string]: unknown;
}

export const qmdResultPath = (r: QmdSearchResult): string | undefined => r.path ?? r.file;
export const qmdResultText = (r: QmdSearchResult): string => r.content ?? r.chunk ?? r.snippet ?? "";
export const needsEmbeddings = (text: string): boolean => /need embeddings/i.test(text);

// qmd may emit spinners/progress bars even with --json (first model download), so
// ANSI CSI/OSC sequences (including private modes such as ESC[?25l) are stripped.
function stripAnsi(text: string): string {
	return text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\u001b\][^\u0007]*(\u0007|\u001b\\)/g, "");
}

function parseQmdResults(stdout: string): QmdSearchResult[] {
	const trimmed = stdout.trim();
	if (!trimmed || trimmed === "No results found." || trimmed === "No results found") return [];
	const failure = () => new Error(`Failed to parse qmd output: ${trimmed.slice(0, 200)}`);
	const lines = stripAnsi(stdout).split(/\r?\n/);
	const start = lines.findIndex((l) => /^[[{]/.test(l.trimStart()));
	if (start === -1) throw failure();
	let parsed: any;
	try {
		parsed = JSON.parse(lines.slice(start).join("\n").trim());
	} catch {
		throw failure();
	}
	return Array.isArray(parsed) ? parsed : (parsed.results ?? parsed.hits ?? []);
}

export type SearchMode = "keyword" | "semantic" | "deep";

export function runQmdSearch(mode: SearchMode, query: string, limit: number): Promise<{ results: QmdSearchResult[]; stderr: string }> {
	const subcommand = mode === "keyword" ? "search" : mode === "semantic" ? "vsearch" : "query";
	const timeoutMs = getQmdSearchTimeoutMs();
	return new Promise((resolve, reject) => {
		execQmd([subcommand, "--json", "-c", "pi-memory", "-n", String(limit), query], timeoutMs, (err, stdout, stderr) => {
			if (err) {
				const hint = err.killed === true
					? ` (qmd timed out after ${timeoutMs / 1000}s — first semantic/deep search may download or load models; retry shortly)`
					: "";
				reject(new Error(`${stripAnsi(stderr ?? "").trim() || stripAnsi(err.message).trim()}${hint}`));
				return;
			}
			try {
				resolve({ results: parseQmdResults(stdout), stderr: stderr ?? "" });
			} catch (parseError) {
				reject(parseError);
			}
		});
	});
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("timeout")), ms);
		})]);
	} finally {
		clearTimeout(timer);
	}
}

export interface MemoryRecallError {
	at: number;
	reason: string;
}

// Failures only (qmd crash, timeout, unparseable output). Empty results are not
// recorded: "" from a healthy search and "" from a failed one must stay distinguishable.
let lastRecallError: MemoryRecallError | null = null;

/** The most recent recall failure, cleared by the next successful search. */
export function lastMemoryRecallError(): MemoryRecallError | null {
	return lastRecallError;
}

/** Search for memories relevant to the user's prompt. Returns formatted markdown or empty string on error. */
export async function searchRelevantMemories(prompt: string): Promise<string> {
	if (!qmdAvailable) return "";
	const query = prompt
		// biome-ignore lint/suspicious/noControlCharactersInRegex: we intentionally strip control chars.
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.trim()
		.slice(0, 200);
	if (!query) return "";
	try {
		const results = (await checkCollection("pi-memory"))
			? (await withDeadline(runQmdSearch("keyword", query, 3), 3_000)).results
			: [];
		const snippets = results.flatMap((r) => {
			const text = qmdResultText(r).trim();
			if (!text) return [];
			const filePath = qmdResultPath(r);
			return [filePath ? `_${filePath}_\n${text}` : text];
		});
		lastRecallError = null;
		return snippets.join("\n\n---\n\n");
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		lastRecallError = { at: Date.now(), reason: reason.slice(0, 160) };
		return "";
	}
}

/**
 * Whether vector embeddings are ready for semantic/deep search, without blocking
 * on a first-time model download. "ready" means a probe ran without qmd's "need
 * embeddings" warning; it does not prove the index has content.
 */
export async function probeEmbeddings(): Promise<"ready" | "missing" | "unknown"> {
	try {
		const { stderr } = await withDeadline(runQmdSearch("semantic", "memory", 1), 4_000);
		return needsEmbeddings(stderr) ? "missing" : "ready";
	} catch (err) {
		return needsEmbeddings(err instanceof Error ? err.message : String(err)) ? "missing" : "unknown";
	}
}
