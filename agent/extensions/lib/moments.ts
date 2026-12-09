/**
 * Moment reminders — one short question at the tool call where an agent takes
 * a step that is hard to undo or easy to leave unverified: the first edit,
 * editing a style/markup file, a test run after an edit, a delete or move, a
 * commit/push/deploy, a server/auth/SQL file, and a dependency install.
 *
 * WHY: the session-level check-ins (todo, drift, caution) arrive between
 * prompts, so they cannot see the tool call that just happened. These notes
 * ride on the tool result itself: no timer, no new turn, no steering queue.
 * The same notes serve a child worker, worded about the task it was given.
 *
 * Evidence: an edit lands before its callers, a page before its rendered
 * look, and a deploy before its check — the question is asked at that moment,
 * once per prompt, so it does not become a ritual.
 *
 * K: four single look-ups in a row (one read/search/list call per step, no
 * parallel calls) get one batching note, then twenty quiet steps.
 */
import { existsSync } from "node:fs";
import path from "node:path";

export const MOMENT_KEYS = [
	"first-edit",
	"style-file",
	"test-after-edit",
	"delete-move",
	"ship",
	"server-file",
	"dependency-install",
] as const;

export type MomentKey = (typeof MOMENT_KEYS)[number];

/** One short question per moment; the child form adds the scope phrase. */
export const MOMENT_QUESTIONS: Record<MomentKey, string> = {
	"first-edit": "First edit in this task: which callers and formats does it touch?",
	"style-file": "Style/markup file: did you look at the rendered page at phone and desktop widths?",
	"test-after-edit": "Test run after an edit: could it fail because of this change, and does it cover the edit?",
	"delete-move": "Delete/move: is the target right, and is there a recoverable copy before it goes?",
	ship: "Commit/push/deploy: was the result looked at, and the check run after the last edit?",
	"server-file": "Server/auth/SQL change: is input checked, authorization on the server, query parameterized?",
	"dependency-install": "New dependency: is its source trustworthy and its licence acceptable here?",
};

export const BATCH_NOTE = "Batch these: several look-ups can go in one step.";

/** Two moment notes never land on calls closer than this many steps. */
export const MOMENT_MIN_GAP_STEPS = 6;
/** Per-prompt cap for moment notes (the batching note does not count). */
export const MOMENT_MAX_PER_PROMPT = 5;
/** Consecutive single look-up steps that earn the batching note. */
export const BATCH_RUN = 4;
/** Steps kept clear of the batching note after it fires. */
export const BATCH_QUIET_STEPS = 20;

export function momentNote(key: MomentKey, child: boolean): string {
	const question = MOMENT_QUESTIONS[key];
	return `[moment] ${child ? `For the task you were given: ${question}` : question}`;
}

export interface MomentsState {
	/** Prompt generation; reset() advances it and clears the per-prompt fields. */
	prompt: number;
	/** Completed tool calls in this prompt; the spacing unit. */
	step: number;
	/** Moment notes delivered in this prompt. */
	used: number;
	/** Triggered but not yet delivered (spacing, then one per step). */
	pending: MomentKey[];
	/** Moments already triggered in this prompt; one mention each. */
	seen: Set<MomentKey>;
	/** Step of the last moment note (-1 = none in this prompt). */
	lastMomentStep: number;
	/** A successful edit happened in this prompt (test-after-edit gate). */
	edited: boolean;
	/** Consecutive single look-up steps. */
	lookups: number;
	/** First step on which the batching note may fire again. */
	batchQuietUntil: number;
	/** Tool calls announced but not yet resulted (parallel detection). */
	pendingCalls: number;
	/** The current call group held more than one call. */
	parallelGroup: boolean;
}

export function createMomentsState(): MomentsState {
	return {
		prompt: 0,
		step: 0,
		used: 0,
		pending: [],
		seen: new Set(),
		lastMomentStep: -1,
		edited: false,
		lookups: 0,
		batchQuietUntil: 0,
		pendingCalls: 0,
		parallelGroup: false,
	};
}

/** A new prompt: every moment and both caps start fresh. */
export function resetMoments(st: MomentsState): void {
	st.prompt += 1;
	st.step = 0;
	st.used = 0;
	st.pending = [];
	st.seen = new Set();
	st.lastMomentStep = -1;
	st.edited = false;
	st.lookups = 0;
	st.batchQuietUntil = 0;
	st.pendingCalls = 0;
	st.parallelGroup = false;
}

/** Announce a tool call before its result. All calls in a parallel batch are
 * announced before any result, which is how a result learns it was parallel. */
export function noteToolCall(st: MomentsState): void {
	st.pendingCalls += 1;
}

const EDIT_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch", "patch"]);
const LOOKUP_TOOLS = new Set([
	"read", "read_file", "read_multiple_files", "notebook_read",
	"grep", "grep_search", "glob", "glob_search",
	"ls", "list", "list_dir", "list_files", "list_directory",
	"find", "find_files", "tree", "tree_view",
	"search", "search_files", "code_search", "semantic_search", "web_search",
	"tool_search", "skill_review",
]);
const STYLE_RE = /\.(?:css|scss|sass|less|styl|html?|jsx|tsx|vue|svelte|astro)$/i;
// Matched on the JSON of the tool input, where the quotes of an import are escaped.
const REMOTION_IMPORT_RE = /\\?["'](?:remotion|@remotion\/[\w-]+)\\?["']/;
const REMOTION_CONFIG_FILES = ["remotion.config.ts", "remotion.config.js", "remotion.config.mjs"];

/**
 * A film source is judged as video (frames, playback, sound) by the media review, not as a page at
 * phone and desktop widths: a file that imports Remotion, or any file inside a Remotion project.
 */
function isFilmSource(filePath: string, input: Record<string, unknown> | undefined): boolean {
	if (/\.[jt]sx?$/i.test(filePath) && REMOTION_IMPORT_RE.test(JSON.stringify(input ?? {}))) return true;
	let dir = path.dirname(path.resolve(filePath));
	for (let level = 0; level < 6; level++, dir = path.dirname(dir)) {
		if (REMOTION_CONFIG_FILES.some((name) => existsSync(path.join(dir, name)))) return true;
		if (dir === path.dirname(dir)) break;
	}
	return false;
}
const SERVER_DIR_RE = /^(?:server|servers|auth|authentication|authorization|api|db|database|databases|migrations?|sql)$/i;
const SERVER_FILE_RE = /^(?:server|auth|authentication|authorization|api|db|database|migrations?|sql|schema)$/i;
const TEST_RE = /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bnode\s+--test\b|\b(?:pytest|vitest|jest|mocha|ava|phpunit|rspec)\b|\bgo\s+test\b|\bcargo\s+test\b|\bmake\s+(?:test|check)\b/i;
const DELETE_MOVE_RE = /(?:^|[\s;&|])(?:rm|rmdir|mv)\b|\bgit\s+mv\b/i;
const SHIP_RE = /\bgit\s+(?:commit|push)\b|\bgh\s+(?:pr|release)\b|\b(?:npm|pnpm|yarn|bun)\s+publish\b|\b(?:docker|kubectl|helm|terraform|vercel|netlify|fly|flyctl|wrangler|gcloud|aws)\b[^|;&]*\b(?:deploy|apply|publish|release|up)\b|\bdeploy\b/i;
const INSTALL_RE = /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:install|add|i)\b|\bnpm\s+ci\b|\bpip3?\s+install\b|\bpipenv\s+install\b|\bapt(?:-get)?\s+install\b|\bapk\s+add\b|\bcargo\s+add\b|\bgo\s+get\b|\bgem\s+install\b|\bbrew\s+install\b|\bcomposer\s+(?:require|install)\b|\bpoetry\s+add\b|\buv\s+(?:pip\s+)?(?:add|install)\b/i;

export function isEditTool(toolName: string): boolean {
	return EDIT_TOOLS.has(toolName);
}

export function isLookupTool(toolName: string): boolean {
	if (LOOKUP_TOOLS.has(toolName)) return true;
	return /^(?:read|grep|glob|list|find|search|tree)(?:_|$)/i.test(toolName) &&
		!/replace|write|edit|patch/i.test(toolName);
}

export function isServerPath(filePath: string): boolean {
	const parts = filePath.split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase());
	const name = parts.pop() ?? "";
	if (/\.sql$/i.test(name)) return true;
	const stem = name.replace(/\.[^.]+$/, "");
	if (SERVER_FILE_RE.test(stem)) return true;
	return parts.some((part) => SERVER_DIR_RE.test(part));
}

export interface ToolObservation {
	toolName: string;
	input?: Record<string, unknown>;
	isError?: boolean;
	/** Word the note about the task this worker was given. */
	child?: boolean;
}

function textField(input: Record<string, unknown> | undefined, key: string): string {
	const value = input?.[key];
	return typeof value === "string" ? value : "";
}

/**
 * Record one completed tool call and return the note to append to its result,
 * or undefined. The caller announces every call with noteToolCall first, so a
 * parallel batch does not masquerade as several single look-ups.
 */
export function observeMoment(st: MomentsState, obs: ToolObservation): string | undefined {
	const toolName = typeof obs.toolName === "string" ? obs.toolName : "";
	const input = obs.input;
	const isError = obs.isError === true;
	const filePath = textField(input, "path") || textField(input, "file_path") || textField(input, "filePath");
	const command = textField(input, "command");

	// A result is parallel when its group held another open call. Every result
	// in such a group counts as parallel, including the last one.
	const open = Math.max(1, st.pendingCalls);
	const parallel = st.parallelGroup || open > 1;
	if (st.pendingCalls > 0) st.pendingCalls -= 1;
	st.parallelGroup = st.pendingCalls > 0 && parallel;
	st.step += 1;

	const queue = (key: MomentKey): void => {
		if (st.seen.has(key) || st.pending.includes(key)) return;
		st.seen.add(key);
		st.pending.push(key);
	};

	const edit = isEditTool(toolName);
	const bash = toolName === "bash" || toolName === "shell";
	if (edit) {
		if (!isError) {
			if (!st.edited) queue("first-edit");
			if (filePath && STYLE_RE.test(filePath) && !isFilmSource(filePath, input)) queue("style-file");
			if (filePath && isServerPath(filePath)) queue("server-file");
			st.edited = true;
		}
	} else if (bash) {
		if (TEST_RE.test(command) && st.edited) queue("test-after-edit");
		if (DELETE_MOVE_RE.test(command)) queue("delete-move");
		if (SHIP_RE.test(command)) queue("ship");
		if (INSTALL_RE.test(command)) queue("dependency-install");
	} else if (/^(?:run_)?tests?$/i.test(toolName) || toolName === "test_runner") {
		if (st.edited) queue("test-after-edit");
	} else if (/^(?:delete|move|rename)/i.test(toolName)) {
		queue("delete-move");
	} else if (/^(?:commit|push|deploy|publish)/i.test(toolName)) {
		queue("ship");
	} else if (/^(?:install|add_dependency|npm_install)/i.test(toolName)) {
		queue("dependency-install");
	}

	let note: string | undefined;
	const momentAllowed =
		st.used < MOMENT_MAX_PER_PROMPT &&
		(st.lastMomentStep < 0 || st.step - st.lastMomentStep >= MOMENT_MIN_GAP_STEPS);
	if (st.used >= MOMENT_MAX_PER_PROMPT) st.pending = [];
	else if (momentAllowed && st.pending.length) {
		const key = st.pending.shift()!;
		st.used += 1;
		st.lastMomentStep = st.step;
		note = momentNote(key, obs.child === true);
	}

	// Parallel calls never count toward a look-up run; neither does a
	// non-look-up call. The batching note takes an empty note slot only.
	const lookup = !parallel && !edit && !bash && isLookupTool(toolName);
	st.lookups = lookup ? st.lookups + 1 : 0;
	if (!note && st.lookups >= BATCH_RUN && st.step >= st.batchQuietUntil) {
		note = BATCH_NOTE;
		st.lookups = 0;
		// The next BATCH_QUIET_STEPS steps stay clear of the note.
		st.batchQuietUntil = st.step + BATCH_QUIET_STEPS + 1;
	}
	return note;
}
