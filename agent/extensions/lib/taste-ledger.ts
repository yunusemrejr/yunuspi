/**
 * Taste ledger: which interface files this session changed, the direction the
 * taste agent set, and the verdict it recorded for those exact bytes.
 *
 * A change only counts as reviewed when the last `taste-verdict-v1` entry in
 * the child's session log is bound to the current revision and is still
 * current. The ledger tracks file identity by content (sha256 of bytes up to
 * 50 MiB, size plus mtime above it), deletes paths that disappear, and keeps
 * at most 256 files; going past that marks coverage incomplete instead of
 * silently dropping a path.
 *
 * Capture is fail-closed: a timed-out, failed or malformed child, a missing
 * entry or an invalid entry makes the verdict unavailable. Only custom session
 * entries are read; the child's final output is not a verdict. After
 * TASTE_OUTAGE_STARTS failed starts on one revision the receipt becomes an
 * outage the agent may finish with, named in the report; it is not a waiver.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readSessionTail } from "./session-tail.ts";

export type TasteVerdict = "PASS" | "REVISE" | "BLOCKED" | "NOT_TASTE";

export interface TasteDirection {
	summary: string;
	decisions: Array<{ area: string; choice: string; why: string }>;
	references: Array<{ url: string; took: string }>;
	at: number;
}

export interface TasteRecord {
	mode: "direction" | "verdict";
	verdict?: TasteVerdict;
	scope: string[];
	mustFix: string[];
	omittedMustFix?: number;
	overrules: string[];
	reason?: string;
	direction?: TasteDirection;
	revision: string;
	stale: boolean;
	looked: string[];
	sources: string[];
	at: number;
}

export interface TasteLedger {
	revision(): string;
	direction(): TasteDirection | undefined;
	latest(): TasteRecord | undefined;
	unavailable(): string | undefined;
	onDirection(listener: (direction: TasteDirection) => void): () => void;
	capture(
		row: { agent: string; sessionFile?: string; exitCode?: number; error?: string; timedOut?: boolean },
		revisionAtLaunch: string,
	): TasteRecord | undefined;
}

/** Hash at most 50 MiB of a file; larger files are identified by size and mtime. */
export const TASTE_HASH_MAX_BYTES = 50 * 1024 * 1024;
/** Tracked paths are bounded; past this the ledger says coverage is incomplete. */
export const TASTE_MAX_FILES = 256;
/** The same scope gets at most three REVISE rounds before the receipt escalates. */
export const TASTE_ROUNDS = 3;
/** Failed starts of the taste child on one revision after which the review counts as an outage, not unfinished work. */
export const TASTE_OUTAGE_STARTS = 2;
/** The custom session-entry type the taste child appends. */
export const TASTE_VERDICT_ENTRY = "taste-verdict-v1";

/** Only these path segments are excluded; `dist` and build output stay reviewable. */
export const TASTE_EXCLUDED_SEGMENTS = new Set([
	"node_modules", ".git", ".cache", "coverage", "__snapshots__", "fixtures", "test", "tests",
]);

const TASTE_EXTENSIONS = new Set([
	"html", "htm", "css", "scss", "sass", "less", "styl", "jsx", "tsx", "vue", "svelte", "astro",
	"mdx", "hbs", "handlebars", "ejs", "njk", "liquid", "pug", "twig", "erb", "svg", "png", "jpg",
	"jpeg", "webp", "gif", "avif", "ico", "mp4", "webm", "mov", "mkv", "wav", "mp3", "ogg", "flac",
	"m4a", "pptx", "key", "docx", "pdf", "odp", "glb", "gltf", "usdz",
]);
/** Component formats are interface work only when their content carries UI markup. */
const MARKER_EXTENSIONS = new Set(["jsx", "tsx", "vue", "svelte", "astro"]);
const UI_MARKERS = /<(?:[a-z][a-z0-9-]*)(?:\s|>|\/)|className\s*=|class\s*=|on[A-Z][A-Za-z]*\s*=|sx\s*=|style\s*=/;
const BINARY_EXTENSIONS = new Set([
	"png", "jpg", "jpeg", "webp", "gif", "avif", "ico", "mp4", "webm", "mov", "mkv",
	"wav", "mp3", "ogg", "flac", "m4a", "pptx", "key", "docx", "pdf", "odp", "glb", "gltf", "usdz",
]);
const STYLE_EXTENSIONS = new Set(["css", "scss", "sass", "less", "styl", "svg"]);

const LINE_COMMENT_EXTENSIONS = new Set(["scss", "sass", "less", "styl"]);
const SCRIPT_BLOCK = /(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi;
// Quoted strings are matched first so a "//" inside a URL or string is never read as a comment.
const COMMENTS = /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
// A script line can change what renders when it holds markup, a string, a style hook, a CSS unit or colour, or an import.
const VISUAL_LINE = /<[a-zA-Z/>]|['"`]|\b(?:className|class|style|sx|css|styled|tw)\b|\d(?:\.\d+)?(?:%|(?:px|rem|em|vh|vw|vmin|vmax|ch|fr|deg|ms|s)\b)|#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|color-mix)\(|var\(--|^import\b/;

const FRONTMATTER = /^(\s*---\r?\n)([\s\S]*?)(\r?\n---)/;
// Copy on its own line (JSX text) has a letter, no code punctuation and is not a bare keyword.
const PROSE_LINE = /^(?=.*[\p{L}])[^=(){};]*$/u;
const BARE_KEYWORD = /^(?:return|else|try|finally|break|continue|do|async|await|export|const|let|var|function|case|default)$/;

const collapseSpace = (value: string): string => value.replace(/\s+/g, " ").trim();
const blankComments = (value: string, lineComments: boolean): string => value.replace(COMMENTS, (match, quoted?: string) =>
	quoted !== undefined || (match.startsWith("//") && !lineComments) ? match : " ");
const scriptSurface = (code: string): string =>
	blankComments(code, true).split(/\r?\n/).map(collapseSpace)
		.filter((line) => VISUAL_LINE.test(line) || (PROSE_LINE.test(line) && !BARE_KEYWORD.test(line)))
		.map((line) => line.replace(/[;,]$/, "")).join("\n");

/**
 * What a file shows, so the revision moves only when the look, sound or words can.
 * Styles and SVG keep every declaration minus comments and spacing; markup keeps
 * everything minus spacing; script (jsx, tsx, <script> blocks, Astro frontmatter) keeps
 * only lines that carry markup, strings, style hooks, CSS values, imports or bare
 * prose such as JSX text (minus a trailing semicolon or comma), so a handler fix
 * or a formatter run does not force a new taste review.
 */
export function visualSurface(extension: string, text: string): string {
	const ext = extension.toLowerCase().replace(/^\./, "");
	if (STYLE_EXTENSIONS.has(ext)) return collapseSpace(blankComments(text, LINE_COMMENT_EXTENSIONS.has(ext)));
	if (ext === "jsx" || ext === "tsx") return scriptSurface(text);
	const body = ext === "astro" ? text.replace(FRONTMATTER, (_match, open: string, code: string, close: string) => `${open}${scriptSurface(code)}${close}`) : text;
	return collapseSpace(body.replace(SCRIPT_BLOCK, (_match, open: string, body: string, close: string) => `${open}${scriptSurface(body)}${close}`));
}

const SAMPLE_BYTES = 24_000;
const CAPTURE_MAX_BYTES = 512 * 1024;
const CAPTURE_MAX_LINES = 4_000;
const RECORD_HISTORY = 32;
const REVISION_CHARS = 16;

interface TrackedFile {
	path: string;
	identity: string;
	bytes: number;
}

interface TasteState {
	files: Map<string, TrackedFile>;
	overflow: boolean;
	direction?: TasteDirection;
	records: TasteRecord[];
	failure?: string;
	/** Consecutive failed starts of the child on one revision; any other outcome clears it. */
	startFailures?: { revision: string; count: number };
	listeners: Set<(direction: TasteDirection) => void>;
}

export interface TasteMutation {
	path: string;
	identity: string;
	bytes: number;
}

export interface TasteMutationOptions {
	cwd?: string;
	/** Exact bytes the caller already has, avoiding a second read. */
	content?: string | Uint8Array;
	/** Override the hash cap (tests and non-standard workspaces). */
	maxBytes?: number;
	/** mtime for oversized supplied content, since there is no stat to read. */
	mtimeMs?: number;
}

export type TasteReceiptState = "none" | "revise" | "stale" | "blocked" | "unavailable" | "outage" | "coverage-incomplete";

export interface TasteReceipt {
	source: "taste";
	state: TasteReceiptState;
	line: string;
	mustFix?: string[];
}

const STATE = new WeakMap<TasteLedger, TasteState>();

const stateOf = (ledger: TasteLedger): TasteState => {
	const state = STATE.get(ledger);
	if (!state) throw new Error("taste-ledger: unknown ledger instance");
	return state;
};

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const objectOf = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Normalize separators and store project-relative paths when a root is given. */
function normalizeTastePath(file: string, cwd?: string): string {
	let value = String(file ?? "").replaceAll("\\", "/").trim();
	if (!value || value.includes("\0")) return "";
	if (cwd) {
		const root = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
		const absolute = path.posix.isAbsolute(value) ? path.posix.normalize(value) : path.posix.resolve(root, value);
		if (absolute === root) return ".";
		value = absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : absolute;
	}
	return value.replace(/^\.\//, "");
}

const extensionOf = (file: string): string => {
	const name = file.split("/").at(-1) ?? "";
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

const isExcludedPath = (file: string): boolean => file.split("/").some((segment) => TASTE_EXCLUDED_SEGMENTS.has(segment));

const isTasteExtension = (file: string): boolean => TASTE_EXTENSIONS.has(extensionOf(file));

function revisionOf(state: TasteState): string {
	if (state.files.size === 0) return "";
	const lines = [...state.files.values()].map((file) => `${file.path}/${file.identity}`).sort();
	return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, REVISION_CHARS);
}

const snapshot = (record: TasteRecord, revision: string): TasteRecord => ({ ...record, stale: record.revision !== revision });

export function createTasteLedger(): TasteLedger {
	const state: TasteState = {
		files: new Map(),
		overflow: false,
		records: [],
		listeners: new Set(),
	};
	const ledger: TasteLedger = {
		revision: () => revisionOf(state),
		direction: () => state.direction,
		latest: () => {
			const record = state.records.at(-1);
			return record ? snapshot(record, revisionOf(state)) : undefined;
		},
		unavailable: () => state.failure,
		onDirection(listener) {
			state.listeners.add(listener);
			return () => {
				state.listeners.delete(listener);
			};
		},
		capture: (row, revisionAtLaunch) => captureTaste(state, row, revisionAtLaunch),
	};
	STATE.set(ledger, state);
	return ledger;
}

/** One ledger per process, shared by the taste extension and the completion gate. */
const SHARED = Symbol.for("yunus-pi.taste-ledger.v1");
export function sharedTasteLedger(): TasteLedger {
	const holder = globalThis as Record<symbol, TasteLedger | undefined>;
	return (holder[SHARED] ??= createTasteLedger());
}

/** Replace the process singleton (tests and a new workspace). */
export function resetSharedTasteLedger(): TasteLedger {
	const holder = globalThis as Record<symbol, TasteLedger | undefined>;
	const previous = holder[SHARED];
	const ledger = createTasteLedger();
	if (previous && STATE.has(previous)) stateOf(ledger).listeners = stateOf(previous).listeners;
	holder[SHARED] = ledger;
	return ledger;
}

/**
 * Observe one file mutation. Non-interface, excluded and unsupported paths are
 * ignored; a missing path removes its tracked entry so deletions stop counting.
 */
export function recordTasteMutation(ledger: TasteLedger, file: string, options: TasteMutationOptions = {}): TasteMutation | undefined {
	const state = stateOf(ledger);
	const normalized = normalizeTastePath(file, options.cwd);
	if (!normalized || isExcludedPath(normalized) || !isTasteExtension(normalized)) return undefined;
	// A file outside the session's folder (a capture in a temp folder, a scratch export) is not the work under review.
	if (options.cwd && path.posix.isAbsolute(normalized)) return undefined;
	const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? TASTE_HASH_MAX_BYTES));
	const extension = extensionOf(normalized);
	let bytes: number;
	let identity: string;
	let sample: string | undefined;

	if (options.content !== undefined) {
		const buffer = typeof options.content === "string" ? Buffer.from(options.content) : Buffer.from(options.content);
		bytes = buffer.byteLength;
		sample = buffer.subarray(0, SAMPLE_BYTES).toString("utf8");
		identity = bytes > maxBytes ? `${bytes}:${Math.trunc(options.mtimeMs ?? 0)}` : sha256(BINARY_EXTENSIONS.has(extension) ? buffer : visualSurface(extension, buffer.toString("utf8")));
	} else {
		const absolute = path.isAbsolute(file) ? file : path.resolve(options.cwd ?? process.cwd(), normalized);
		let fd: number | undefined;
		try {
			fd = fs.openSync(absolute, "r");
			const stat = fs.fstatSync(fd);
			if (!stat.isFile()) { state.overflow = true; return undefined; }
			const buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1));
			let count = 0;
			while (count < buffer.length) { const n = fs.readSync(fd, buffer, count, buffer.length - count, count); if (!n) break; count += n; }
			const data = buffer.subarray(0, count);
			bytes = Math.max(stat.size, count);
			identity = bytes > maxBytes ? `${bytes}:${Math.trunc(stat.mtimeMs)}` : sha256(BINARY_EXTENSIONS.has(extension) ? data : visualSurface(extension, data.toString("utf8")));
			sample = data.subarray(0, SAMPLE_BYTES).toString("utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") state.files.delete(normalized);
			else state.overflow = true;
			return undefined;
		} finally { if (fd !== undefined) fs.closeSync(fd); }
	}

	if (MARKER_EXTENSIONS.has(extension) && !UI_MARKERS.test(sample ?? "")) { state.files.delete(normalized); return undefined; }
	if (!state.files.has(normalized) && state.files.size >= TASTE_MAX_FILES) {
		state.overflow = true;
		return undefined;
	}
	const entry: TrackedFile = { path: normalized, identity, bytes };
	state.files.set(normalized, entry);
	return { ...entry };
}

/** Record an integration failure without interrupting the host session. */
export function markTasteUnavailable(ledger: TasteLedger, reason: string): void {
	stateOf(ledger).failure = reason;
}

/** Drop a deleted path. */
export function forgetTasteMutation(ledger: TasteLedger, file: string, options: { cwd?: string } = {}): boolean {
	return stateOf(ledger).files.delete(normalizeTastePath(file, options.cwd));
}

export function tasteCoverage(ledger: TasteLedger): "complete" | "incomplete" {
	return stateOf(ledger).overflow ? "incomplete" : "complete";
}

const readAt = (value: unknown): number | undefined => {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
};

function readLooked(data: Record<string, unknown>): string[] | undefined {
	const evidence = objectOf(data.evidence);
	const list = Array.isArray(data.looked) ? data.looked : Array.isArray(evidence?.looked) ? evidence.looked : undefined;
	if (!list || list.length === 0) return undefined;
	const looked: string[] = [];
	for (const item of list) {
		const target = typeof item === "string" ? textOf(item) : textOf(objectOf(item)?.target);
		if (!target) return undefined;
		looked.push(target);
	}
	return looked;
}

function readSources(data: Record<string, unknown>, references: Array<{ url: string; took: string }>): string[] {
	const evidence = objectOf(data.evidence);
	const list = Array.isArray(data.sources) ? data.sources : Array.isArray(evidence?.sources) ? evidence.sources : undefined;
	const urls: string[] = [];
	if (list) {
		for (const item of list) {
			const url = typeof item === "string" ? textOf(item) : textOf(objectOf(item)?.url);
			if (url && !urls.includes(url)) urls.push(url);
		}
	}
	for (const reference of references) if (!urls.includes(reference.url)) urls.push(reference.url);
	return urls;
}

function readReferences(data: Record<string, unknown>): Array<{ url: string; took: string }> | undefined {
	const evidence = objectOf(data.evidence);
	const list = Array.isArray(data.references) ? data.references : Array.isArray(evidence?.sources) ? evidence.sources : undefined;
	if (!list || list.length === 0) return undefined;
	const references: Array<{ url: string; took: string }> = [];
	for (const item of list) {
		const row = objectOf(item);
		const url = textOf(row?.url);
		const took = textOf(row?.took) ?? textOf(row?.take);
		if (!url || !took) return undefined;
		references.push({ url, took });
	}
	return references;
}

function readDecisions(data: Record<string, unknown>): Array<{ area: string; choice: string; why: string }> | undefined {
	if (!Array.isArray(data.decisions) || data.decisions.length === 0) return undefined;
	const decisions: Array<{ area: string; choice: string; why: string }> = [];
	for (const item of data.decisions) {
		const row = objectOf(item);
		const choice = textOf(row?.choice) ?? textOf(row?.decision) ?? textOf(row?.what);
		const area = textOf(row?.area) ?? textOf(row?.where) ?? textOf(row?.decision) ?? choice;
		const why = textOf(row?.why) ?? textOf(row?.reason) ?? textOf(row?.fix);
		if (!area || !choice || !why) return undefined;
		decisions.push({ area, choice, why });
	}
	return decisions;
}

function readMustFix(data: Record<string, unknown>): string[] | undefined {
	if (data.mustFix === undefined) return [];
	if (!Array.isArray(data.mustFix)) return undefined;
	const mustFix: string[] = [];
	for (const item of data.mustFix) {
		if (typeof item === "string") {
			const text = textOf(item);
			if (!text) return undefined;
			mustFix.push(text);
			continue;
		}
		const row = objectOf(item);
		const value = [textOf(row?.what), textOf(row?.where), textOf(row?.fix)].filter(Boolean).join(" — ");
		if (!value) return undefined;
		mustFix.push(value);
	}
	return mustFix;
}

function readOverrules(data: Record<string, unknown>): string[] {
	if (!Array.isArray(data.overrules)) return [];
	const overrules: string[] = [];
	for (const item of data.overrules) {
		if (typeof item === "string") {
			const text = textOf(item);
			if (text) overrules.push(text);
			continue;
		}
		const row = objectOf(item);
		const who = textOf(row?.who);
		const reason = textOf(row?.reason) ?? textOf(row?.why);
		if (who && reason) overrules.push(`${who}: ${reason}`);
	}
	return overrules;
}

function readScope(data: Record<string, unknown>): string[] {
	const entries = Array.isArray(data.scope) ? data.scope : [];
	const scope: string[] = [];
	for (const item of entries) {
		const value = typeof item === "string" ? normalizeTastePath(item) : "";
		if (value && !scope.includes(value)) scope.push(value);
	}
	return scope;
}

/** Build a record from one parsed child entry, or say why it is invalid. */
function recordFromEntry(entry: Record<string, unknown>, revision: string, current: string): TasteRecord | string {
	const data = objectOf(entry.data) ?? entry;
	const mode = data.mode;
	const directionData = objectOf(data.direction) ?? data;
	const summary = textOf(directionData.summary) ?? textOf(data.reason);
	if (mode !== "direction" && mode !== "verdict") return "mode must be direction or verdict";
	const looked = readLooked(data) ?? [];
	const atValue = data.at === undefined ? Date.now() : readAt(data.at);
	if (atValue === undefined) return "at must be a timestamp";

	if (mode === "direction") {
		if (!summary) return "summary is missing";
		const decisions = readDecisions(directionData);
		if (!decisions) return "a direction needs decisions with area, choice and why";
		const references = readReferences(directionData);
		if (!references) return "a direction needs references with a live url and what was taken";
		const direction: TasteDirection = { summary, decisions, references, at: atValue };
		return {
			mode: "direction",
			scope: readScope(data),
			mustFix: [],
			overrules: readOverrules(data),
			direction,
			revision,
			stale: revision !== current,
			looked,
			sources: readSources(data, references),
			at: atValue,
		};
	}

	const verdict = data.verdict;
	if (verdict !== "PASS" && verdict !== "REVISE" && verdict !== "BLOCKED" && verdict !== "NOT_TASTE") {
		return `verdict must be PASS, REVISE, BLOCKED or NOT_TASTE; received ${JSON.stringify(verdict)}`;
	}
	if ((verdict === "PASS" || verdict === "REVISE") && looked.length === 0) return "evidence.looked must name at least one thing actually seen";
	if ((verdict === "BLOCKED" || verdict === "NOT_TASTE") && !summary) return "reason is missing";
	const mustFix = readMustFix(data);
	if (!mustFix) return "mustFix must be a list of strings or { what, where, fix } items";
	if (verdict === "REVISE" && mustFix.length === 0) return "REVISE needs at least one mustFix item";
	if (verdict !== "REVISE" && mustFix.length > 0) return `${verdict} must not carry mustFix items`;
	return {
		mode: "verdict",
		verdict,
		scope: readScope(data),
		mustFix,
		...(verdict === "REVISE" && typeof data.omittedMustFix === "number" && Number.isSafeInteger(data.omittedMustFix) && data.omittedMustFix > 0 ? { omittedMustFix: data.omittedMustFix } : {}),
		overrules: readOverrules(data),
		reason: summary,
		revision,
		stale: revision !== current,
		looked,
		sources: readSources(data, []),
		at: atValue,
	};
}

function readChildLog(file: string): { text: string } | { error: string } {
	try {
		return { text: readSessionTail(file, CAPTURE_MAX_BYTES) };
	} catch (error) {
		return { error: `the child session log could not be read: ${errorMessage(error)}` };
	}
}

function captureTaste(
	state: TasteState,
	row: { agent: string; sessionFile?: string; exitCode?: number; error?: string; timedOut?: boolean },
	revisionAtLaunch: string,
): TasteRecord | undefined {
	const fail = (reason: string, failedStart = false): undefined => {
		state.failure = reason;
		const run = state.startFailures?.revision === revisionAtLaunch ? state.startFailures.count : 0;
		state.startFailures = failedStart ? { revision: revisionAtLaunch, count: run + 1 } : undefined;
		return undefined;
	};
	if (row.timedOut) return fail("the taste child timed out");
	if (row.error) return fail(`the taste child failed: ${row.error}`, true);
	if (typeof row.exitCode === "number" && row.exitCode !== 0) return fail(`the taste child exited with code ${row.exitCode}`, true);
	if (!row.sessionFile) return fail("the taste child recorded no session file", true);
	const tail = readChildLog(row.sessionFile);
	if ("error" in tail) return fail(tail.error);
	const lines = tail.text.split(/\r?\n/).filter((line) => line.trim());
	let last: Record<string, unknown> | undefined;
	for (const line of lines.slice(-CAPTURE_MAX_LINES)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			return fail(`the child session log is malformed: ${errorMessage(error)}`);
		}
		const entry = objectOf(parsed);
		if (!entry) continue;
		// The child's final output and every other entry are not verdicts; only
		// the custom entry the taste tool appends is.
		if (entry.type !== "custom" || entry.customType !== TASTE_VERDICT_ENTRY) continue;
		last = entry;
	}
	if (!last) return fail(`the child session recorded no ${TASTE_VERDICT_ENTRY} entry`);
	const current = revisionOf(state);
	const record = recordFromEntry(last, String(revisionAtLaunch ?? ""), current);
	if (typeof record === "string") return fail(`the last ${TASTE_VERDICT_ENTRY} entry is invalid: ${record}`);
	state.failure = undefined;
	state.startFailures = undefined;
	state.records.push(record);
	if (state.records.length > RECORD_HISTORY) state.records.splice(0, state.records.length - RECORD_HISTORY);
	if (record.direction) {
		state.direction = record.direction;
		for (const listener of [...state.listeners]) {
			try {
				listener(record.direction);
			} catch {
				// A listener must not break capture; the record is already valid.
			}
		}
	}
	return snapshot(record, current);
}

const overlaps = (left: string[], right: string[]): boolean => {
	if (left.length === 0 || right.length === 0) return true;
	const set = new Set(right);
	return left.some((value) => set.has(value));
};

const listItems = (items: string[]): string => items.map((item, index) => `${index + 1}) ${item}`).join("; ");

const unique = (items: string[]): string[] => [...new Set(items)];

/**
 * Unresolved taste work. A current PASS or NOT_TASTE closes; every other state
 * yields the exact line the caller should report. Three overlapping REVISE
 * rounds name every must-fix and tell the caller to report each one or ask.
 */
export function tasteReceipts(ledger: TasteLedger): TasteReceipt[] {
	const state = stateOf(ledger);
	const current = revisionOf(state);
	const receipts: TasteReceipt[] = [];
	if (state.overflow) {
		receipts.push({
			source: "taste",
			state: "coverage-incomplete",
			line: `Taste review coverage is incomplete: the ${TASTE_MAX_FILES}-file limit was reached or a file could not be read. Review every current revision and report the uncovered scope instead of claiming the work is finished.`,
		});
	}
	if (state.failure) {
		const starts = state.startFailures;
		if (starts && starts.count >= TASTE_OUTAGE_STARTS && starts.revision === current) {
			receipts.push({
				source: "taste",
				state: "outage",
				// The gate keeps 160 characters of a line, so what to do comes before the cause.
				line: `Taste review outage, not a verdict: finish the rest and name it in the final report. Cause (${starts.count} failed starts): ${state.failure.slice(0, 70)}`,
			});
			return receipts;
		}
		receipts.push({
			source: "taste",
			state: "unavailable",
			line: `Taste verdict unavailable: ${state.failure}. Run the taste agent on the current files and record a valid ${TASTE_VERDICT_ENTRY} entry before this work counts as finished.`,
		});
		return receipts;
	}
	const verdicts = state.records.filter((record) => record.mode === "verdict");
	const latest = verdicts.at(-1);
	if (!latest) {
		if (state.files.size > 0) {
			receipts.push({
				source: "taste",
				state: "none",
				line: `No taste verdict has been recorded for the current revision ${current}. Run the taste agent on the changed interface files and record its verdict before this work counts as finished.`,
			});
		}
		return receipts;
	}
	if (latest.revision !== current) {
		receipts.push({
			source: "taste",
			state: "stale",
			line: `Taste verdict is stale: it was recorded for revision ${latest.revision || "none"} but the interface files are now at ${current}. Capture a verdict for the current revision before finishing.`,
		});
		return receipts;
	}
	if (latest.verdict === "PASS" || latest.verdict === "NOT_TASTE") return receipts;
	if (latest.verdict === "BLOCKED") {
		receipts.push({
			source: "taste",
			state: "blocked",
			line: `Taste verdict BLOCKED: ${latest.reason || "no reason was recorded"}. Resolve the blocker with the user before this work counts as finished.`,
		});
		return receipts;
	}
	const rounds: TasteRecord[] = [];
	for (let index = verdicts.length - 1; index >= 0; index--) {
		const record = verdicts[index];
		if (record.verdict !== "REVISE" || !overlaps(record.scope, latest.scope)) break;
		rounds.unshift(record);
	}
	const allMustFix = unique(rounds.flatMap((record) => record.mustFix));
	if (rounds.length >= TASTE_ROUNDS) {
		receipts.push({
			source: "taste",
			state: "revise",
			mustFix: allMustFix,
			line: `Taste review returned REVISE for ${rounds.length} overlapping rounds. Every must-fix item is still open: ${listItems(allMustFix)}${latest.omittedMustFix ? ` (+${latest.omittedMustFix} clipped)` : ""}. Report each open item or ask the user how to proceed; do not revise silently again.`,
		});
		return receipts;
	}
	receipts.push({
		source: "taste",
		state: "revise",
		mustFix: latest.mustFix,
		line: `Taste verdict REVISE: fix these items on the current revision and capture a new verdict: ${listItems(latest.mustFix)}${latest.omittedMustFix ? ` (+${latest.omittedMustFix} clipped)` : ""}.`,
	});
	return receipts;
}

export function tasteReceiptLines(ledger: TasteLedger): string[] {
	return tasteReceipts(ledger).map((receipt) => receipt.line);
}
