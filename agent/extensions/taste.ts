/**
 * Taste child: the two tools the `taste` subagent works with.
 *
 * Only a child launched as the taste agent gets them: `PI_SUBAGENT_CHILD=1`
 * and `PI_SUBAGENT_CHILD_AGENT=taste`. The parent session registers no taste
 * tool here; its side of the ledger (receipts, gates) is added separately.
 *
 * `taste_verdict` writes one append-only `taste-verdict-v1` entry. What counts
 * as "looked at" and "opened" is not what the model says it saw: this file
 * watches the child's own `tool_result` events, and the harness records the
 * paths, URLs and image input. A PASS needs pixels the model could actually
 * receive; a direction needs at least two references the harness saw opened
 * and a fresh notebook record. The boundary is enforced before anything is
 * written, and every refusal returns a tool error rather than throwing.
 *
 * `taste_notes` reads and writes the taste notebook (lib/taste-notebook.ts):
 * one judgment per fixed field, with the date it was last checked.
 */
import path from "node:path";
import { getAgentDir } from "@yunuspi/coding-agent";
import { Type } from "typebox";
import { choices } from "./lib/tool-schema.ts";
import { canonicalWebUrl, createTasteNotebook, TasteNotebookError, TASTE_FIELDS, type TasteNotebook } from "./lib/taste-notebook.ts";
import { recentTasteDirections, rememberTasteDirection } from "./lib/taste-directions.ts";
import { sharedTasteLedger, resetSharedTasteLedger, recordTasteMutation, markTasteUnavailable, tasteReceipts, type TasteRecord } from "./lib/taste-ledger.ts";
import { shellWrittenFiles, finalTurn } from "./lib/check-evidence.ts";
import { registerContinuationSource, resumesElsewhere } from "./lib/continuation-notice.ts";
import { isSessionStopped } from "./lib/session-stop.ts";

/** The custom session-entry type a taste decision or verdict is appended as. */
export const TASTE_VERDICT_ENTRY = "taste-verdict-v1";
export const TASTE_MODES = ["direction", "verdict"] as const;
export const TASTE_VERDICTS = ["PASS", "REVISE", "BLOCKED", "NOT_TASTE"] as const;

/** The exact refusal when the model cannot receive image input. */
export const NO_VISION_REFUSAL = "This model cannot see pixels; record BLOCKED with the reason";

const MAX_SCOPE = 12;
const MAX_SCOPE_CHARS = 200;
const MAX_MUST_FIX = 12;
const MAX_MUST_FIX_CHARS = 300;
const MAX_SUMMARY = 600;
const MAX_DECISIONS = 12;
const MAX_DECISION_CHARS = 200;
const MAX_REFERENCES = 8;
const MAX_OVERRULES = 6;
const MAX_OVERRULE_CHARS = 300;
const MAX_REASON = 600;

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const CONTROL_SINGLE_LINE = /[\u0000-\u001f\u007f]/;

export type TasteDirectionDecision = { area: string; choice: string; why: string };
export type TasteReference = { url: string; took: string };

/** The validated body written into one `taste-verdict-v1` entry. */
export type TasteRecordBody = {
	mode: (typeof TASTE_MODES)[number];
	verdict?: (typeof TASTE_VERDICTS)[number];
	scope: string[];
	mustFix?: string[];
	omittedMustFix?: number;
	direction?: { summary: string; decisions: TasteDirectionDecision[]; references: TasteReference[] };
	overrules?: string[];
	reason?: string;
	looked: string[];
	sources: string[];
	vision: boolean;
	at: number;
};

/** What the harness itself observed in this process. The model cannot write it. */
export type TasteObservations = {
	/** Looked evidence the model could actually receive, in observation order. */
	looked: string[];
	/** Normalized URLs of pages the harness saw opened, in observation order. */
	sources: string[];
	/** True once the session model is known to accept image input. */
	vision: boolean;
	/** True once a notebook record succeeded or a read returned a fresh field. */
	notebookFresh: boolean;
	notebookFreshFields?: string[];
};

export type TasteValidation = { ok: true; entry: TasteRecordBody } | { ok: false; error: string };

export type TasteChildDeps = {
	env?: NodeJS.ProcessEnv;
	/** Injected in tests; otherwise a notebook at `notebookFile` is created. */
	notebook?: TasteNotebook;
	notebookFile?: string;
	/** Injected in tests; otherwise the harness agent directory is used. */
	agentDir?: string;
	now?: () => Date;
	/** Injected in tests; otherwise the web-access result store is read. */
};

const fail = (error: string): TasteValidation => ({ ok: false, error });

function text(value: unknown, max: number, pattern = CONTROL): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > max || pattern.test(trimmed)) return undefined;
	return trimmed;
}

function list<T>(value: unknown, maxItems: number, parse: (item: unknown, label: string) => T | undefined, min = 1): T[] | undefined {
	if (!Array.isArray(value) || value.length < min || value.length > maxItems) return undefined;
	const out: T[] = [];
	for (const [index, item] of value.entries()) {
		const parsed = parse(item, `[${index}]`);
		if (parsed === undefined) return undefined;
		out.push(parsed);
	}
	return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readObject(value: unknown, fields: readonly string[]): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const keys = Object.keys(value);
	if (keys.length !== fields.length || !fields.every((key) => Object.hasOwn(value, key))) return undefined;
	return value;
}

/** The canonical form of an http(s) URL, or undefined for anything else. */
export function normalizeTasteUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 2048 || CONTROL_SINGLE_LINE.test(trimmed)) return undefined;
	try {
		const url = new URL(trimmed);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
		return canonicalWebUrl(url);
	} catch {
		return undefined;
	}
}

/** Normalize a local path the way the tool results report it: `@`, `~`, then cwd. */
function normalizePath(value: unknown, cwd: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 4096 || CONTROL_SINGLE_LINE.test(trimmed)) return undefined;
	const bare = trimmed.replace(/^@/, "");
	const expanded = bare === "~" ? process.env.HOME ?? bare : bare.startsWith("~/") ? path.join(process.env.HOME ?? "", bare.slice(2)) : bare;
	return path.resolve(cwd ?? process.cwd(), expanded);
}

function lookTarget(value: string, cwd?: string): string {
	return /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : normalizePath(value, cwd) ?? value;
}

function isOutputTarget(target: string, scope: string[]): boolean {
	if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) return true;
	try {
		const url = new URL(target);
		if (url.protocol === "file:") return true;
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1") return true;
		const ip = host.split(".").map(Number);
		if (ip.length === 4 && ip.every(n => Number.isInteger(n) && n >= 0 && n <= 255) && (ip[0] === 127 || ip[0] === 10 || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] === 192 && ip[1] === 168))) return true;
		return scope.some(item => { try { const candidate = new URL(item); return (candidate.protocol === "http:" || candidate.protocol === "https:") && candidate.hostname.toLowerCase() === url.hostname.toLowerCase(); } catch { return false; } });
	} catch { return false; }
}

function readDecision(value: unknown, label: string): TasteDirectionDecision | undefined {
	const item = readObject(value, ["area", "choice", "why"]);
	if (!item) return undefined;
	const area = text(item.area, MAX_DECISION_CHARS);
	const choice = text(item.choice, MAX_DECISION_CHARS);
	const why = text(item.why, MAX_DECISION_CHARS);
	return area && choice && why ? { area, choice, why } : undefined;
}

function readReference(value: unknown, label: string): TasteReference | undefined {
	const item = readObject(value, ["url", "took"]);
	if (!item) return undefined;
	const url = normalizeTasteUrl(item.url);
	const took = text(item.took, MAX_DECISION_CHARS);
	return url && took ? { url, took } : undefined;
}

/**
 * Validate one `taste_verdict` call against what the harness observed. Pure:
 * the caller appends the result. `observations` is never model-supplied.
 */
export function validateTasteVerdict(input: unknown, observations: TasteObservations, now: () => Date = () => new Date()): TasteValidation {
	if (!isRecord(input)) return fail("the verdict must be an object");
	const allowed = ["fields", "mode", "verdict", "scope", "mustFix", "direction", "overrules", "reason"];
	const extra = Object.keys(input).find((key) => !allowed.includes(key));
	if (extra) return fail(`unknown field ${extra}; allowed fields are ${allowed.join(", ")}`);

	const mode = input.mode;
	if (mode !== "direction" && mode !== "verdict") return fail(`mode must be "direction" or "verdict"; received ${JSON.stringify(mode)}`);

	const scope = list(input.scope, MAX_SCOPE, (item, label) => text(item, MAX_SCOPE_CHARS, CONTROL_SINGLE_LINE));
	if (!scope) return fail(`scope must be 1 to ${MAX_SCOPE} non-empty entries, each at most ${MAX_SCOPE_CHARS} characters`);

	const mustFix = input.mustFix === undefined ? undefined : list(input.mustFix, MAX_MUST_FIX, (item, label) => text(item, MAX_MUST_FIX_CHARS));
	if (input.mustFix !== undefined && !mustFix) return fail(`mustFix must be 1 to ${MAX_MUST_FIX} non-empty entries, each at most ${MAX_MUST_FIX_CHARS} characters`);

	const overrules = input.overrules === undefined ? undefined : list(input.overrules, MAX_OVERRULES, (item, label) => text(item, MAX_OVERRULE_CHARS));
	if (input.overrules !== undefined && !overrules) return fail(`overrules must be 1 to ${MAX_OVERRULES} non-empty entries, each at most ${MAX_OVERRULE_CHARS} characters`);

	const reason = input.reason === undefined ? undefined : text(input.reason, MAX_REASON);
	if (input.reason !== undefined && !reason) return fail(`reason must be 1 to ${MAX_REASON} characters without control characters`);

	const base = { scope, ...(overrules ? { overrules } : {}), looked: [...observations.looked], sources: [...observations.sources], vision: observations.vision, at: now().getTime() };

	if (mode === "direction") {
		const fields = list(input.fields, 3, item => typeof item === "string" && (TASTE_FIELDS as readonly string[]).includes(item) ? item : undefined);
		if (!fields || new Set(fields).size !== fields.length) return fail("direction fields must name 1 to 3 distinct notebook field ids");
		if (input.verdict !== undefined) return fail("mode direction must not carry a verdict");
		if (mustFix) return fail("mode direction must not carry mustFix; the direction is not a review");
		if (!isRecord(input.direction)) return fail("mode direction needs a direction with summary, decisions and references");
		const extraDirection = Object.keys(input.direction).find((key) => !["summary", "decisions", "references"].includes(key));
		if (extraDirection) return fail(`unknown field direction.${extraDirection}; allowed fields are summary, decisions, references`);
		const summary = text(input.direction.summary, MAX_SUMMARY);
		if (!summary) return fail(`direction.summary must be 1 to ${MAX_SUMMARY} characters`);
		const decisions = list(input.direction.decisions, MAX_DECISIONS, readDecision);
		if (!decisions) return fail(`direction.decisions must be 1 to ${MAX_DECISIONS} items of { area, choice, why }, each field at most ${MAX_DECISION_CHARS} characters`);
		const references = list(input.direction.references, MAX_REFERENCES, readReference, 0);
		if (references === undefined) return fail(`direction.references must be 0 to ${MAX_REFERENCES} items of { url, took }`);
		if (new Set(references.map(reference => reference.url)).size < 2) return fail("a direction needs at least two references; open at least two live examples first");
		const opened = new Set(observations.sources);
		const unopened = references.filter((reference) => !opened.has(reference.url));
		if (unopened.length) return fail(`these reference URLs were not observed opened in this session: ${unopened.map((reference) => reference.url).join(", ")}; the model cannot mark a page opened`);
		const stale = fields.filter(field => !observations.notebookFreshFields?.includes(field));
		if (stale.length) return fail(`stale notebook fields: ${stale.join(", ")}; refresh them with taste_notes record first`);
		if (!observations.notebookFresh) return fail("read or record fresh notebook work with taste_notes first");
		return { ok: true, entry: { mode: "direction", scope, direction: { summary, decisions, references }, ...(overrules ? { overrules } : {}), ...(reason ? { reason } : {}), ...base } };
	}

	if (input.fields !== undefined) return fail("mode verdict does not take fields");
	if (input.direction !== undefined) return fail("mode verdict does not take a direction");
	const verdict = input.verdict;
	if (!(TASTE_VERDICTS as readonly unknown[]).includes(verdict)) {
		return fail(`mode verdict needs verdict one of ${TASTE_VERDICTS.join(", ")}; received ${JSON.stringify(verdict)}`);
	}
	if (verdict === "REVISE" && !mustFix) return fail("REVISE needs at least one mustFix item");
	if (verdict !== "REVISE" && mustFix) return fail(`${String(verdict)} is not a revision and must not carry mustFix items`);
	if ((verdict === "BLOCKED" || verdict === "NOT_TASTE") && !reason) return fail(`${String(verdict)} requires a reason`);
	if (verdict === "PASS" || verdict === "REVISE") {
		if (!observations.vision) return fail(NO_VISION_REFUSAL);
		if (!observations.looked.some(target => verdict !== "PASS" || isOutputTarget(target, scope))) return fail("no successful look at the real output was recorded by the harness; a verdict needs at least one render_see, browser screenshot or image read that actually succeeded");
	}
	return {
		ok: true,
		entry: { mode: "verdict", verdict: verdict as (typeof TASTE_VERDICTS)[number], scope, ...(mustFix ? { mustFix } : {}), ...(overrules ? { overrules } : {}), ...(reason ? { reason } : {}), ...base },
	};
}

/** The documented child identity. Anything else is the parent or another agent. */
export function isTasteChild(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_SUBAGENT_CHILD === "1" && env.PI_SUBAGENT_CHILD_AGENT === "taste";
}

const failure = (textValue: string) => ({ isError: true as const, content: [{ type: "text" as const, text: textValue }] });
const success = (textValue: string) => ({ content: [{ type: "text" as const, text: textValue }] });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isSkippedAction = (input: Record<string, unknown> | undefined): boolean =>
	["plan", "status", "list"].includes(String(input?.action ?? ""));

/** Rendered output the model could receive: the capture path a successful render wrote. */
function renderedTarget(details: any): string | undefined {
	if (!isRecord(details)) return undefined;
	for (const key of ["output", "path", "file"]) {
		const candidate = details[key];
		if (typeof candidate === "string" && candidate.trim()) return candidate;
	}
	return undefined;
}

/**
 * Observe one successful tool result and return the targets it adds, if any.
 * Only what the harness can prove counts: a successful render/tool result, an
 * image part the model could receive, a live URL a fetch returned.
 */
export function observeTasteTool(
	toolName: string,
	input: Record<string, unknown> | undefined,
	content: unknown,
	details: unknown,
	isError: boolean,
	ctx: { cwd?: string; modelInput?: readonly string[] } | undefined,
): { looked: string[]; sources: string[] } {
	const add: { looked: string[]; sources: string[] } = { looked: [], sources: [] };
	if (isError) return add;
	const cwd = ctx?.cwd;
	const parts = Array.isArray(content) ? content : [];
	const hasImage = parts.some((part: any) => part?.type === "image" && typeof part.data === "string" && part.data.length > 0);
	const canSee = ctx?.modelInput?.includes("image") === true;

	if (toolName === "render_see" && !isSkippedAction(input)) {
		const target = renderedTarget(details);
		if (target) {
			const source = input?.source;
			if (typeof source === "string") add.looked.push(lookTarget(source, cwd));
			return add;
		}
	}
	// Every browser action that returns pixels of the page is a look; the runner's reply always names the page URL.
	if (toolName === "browser_session" && ["screenshot", "observe", "markers"].includes(String(input?.action ?? "")) && hasImage) {
		if (isRecord(details) && details.ok === true) {
			const target = typeof details.url === "string" ? details.url : undefined;
			if (target) add.looked.push(lookTarget(target, cwd));
		}
	}
	if (toolName === "read") {
		// An image part is only evidence when the model could receive it.
		if (hasImage && canSee && typeof input?.path === "string") add.looked.push(lookTarget(input.path, cwd));
	}
	if (["fetch_content", "get_search_content", "web_research", "browser_session"].includes(toolName)) {
		for (const url of openedUrls(toolName, input, details)) {
			const normalized = normalizeTasteUrl(url);
			if (normalized) add.sources.push(normalized);
		}
	}
	return add;
}

/** The pages a call really loaded. A link in a search result is not an opened page. */
function openedUrls(toolName: string, input: Record<string, unknown> | undefined, details: unknown): string[] {
	const urls: string[] = [];
	const push = (value: unknown) => {
		if (typeof value === "string" && value.trim()) urls.push(value);
	};
	if (toolName === "fetch_content") {
		if (isRecord(details) && Array.isArray(details.loaded)) details.loaded.forEach(push);
	}
	if (toolName === "web_research") {
		if (isRecord(details) && details.view === "sources" && Array.isArray(details.results)) {
			for (const row of details.results) if (isRecord(row) && row.state === "read") push(row.url);
		}
	}
	if (toolName === "browser_session") {
		const action = String(input?.action ?? "");
		const navigated = ["navigate", "new_tab", "open"].includes(action)
			|| (action === "batch" && Array.isArray(input?.steps) && input.steps.some((step: any) => step?.action === "navigate"));
		if (navigated && isRecord(details) && details.ok === true) push(details.url);
	}
	if (toolName === "get_search_content") {
		if (isRecord(details) && typeof details.url === "string") push(details.url);
	}
	return urls;
}

const limits = (items: number, chars: number) => `at most ${items} items of ${chars} characters`;

/** What the verdict tool says about size, so the model never learns the limits from a refusal. */
const VERDICT_LIMITS = `Limits: scope ${limits(MAX_SCOPE, MAX_SCOPE_CHARS)}; mustFix ${limits(MAX_MUST_FIX, MAX_MUST_FIX_CHARS)}, most important first; overrules ${limits(MAX_OVERRULES, MAX_OVERRULE_CHARS)}; reason at most ${MAX_REASON} and direction.summary at most ${MAX_SUMMARY} characters; direction.decisions at most ${MAX_DECISIONS}, direction.references at most ${MAX_REFERENCES}, each text field at most ${MAX_DECISION_CHARS} characters. Longer input is cut to the limit and the result says what was cut.`;

/**
 * Cut an over-long verdict to the limits instead of refusing it: a refusal for
 * size cost two retries and about 25 s in a live session. Items past the limit
 * are dropped from the end, long text is cut with an ellipsis, URLs are never cut.
 */
export function clipTasteVerdict(input: unknown): { input: unknown; notes: string[]; omittedMustFix: number } {
	if (!isRecord(input)) return { input, notes: [], omittedMustFix: 0 };
	const omittedMustFix = Array.isArray(input.mustFix) ? Math.max(0, input.mustFix.length - MAX_MUST_FIX) : 0;
	const notes: string[] = [];
	const items = (value: unknown, label: string, max: number): unknown => {
		if (!Array.isArray(value) || value.length <= max) return value;
		notes.push(`${label} had ${value.length} items, kept the first ${max}`);
		return value.slice(0, max);
	};
	const chars = (value: unknown, label: string, max: number): unknown => {
		if (typeof value !== "string" || value.length <= max) return value;
		notes.push(`${label} had ${value.length} characters, cut to ${max}`);
		return `${value.slice(0, max - 1).trimEnd()}…`;
	};
	const strings = (value: unknown, label: string, max: number, maxChars: number): unknown => {
		const kept = items(value, label, max);
		return Array.isArray(kept) ? kept.map((item, index) => chars(item, `${label}[${index}]`, maxChars)) : kept;
	};
	const out: Record<string, unknown> = { ...input };
	const clip = (target: Record<string, unknown>, key: string, fn: (value: unknown) => unknown) => {
		if (target[key] !== undefined) target[key] = fn(target[key]);
	};
	clip(out, "fields", value => items(value, "fields", 3));
	clip(out, "scope", value => strings(value, "scope", MAX_SCOPE, MAX_SCOPE_CHARS));
	clip(out, "mustFix", value => strings(value, "mustFix", MAX_MUST_FIX, MAX_MUST_FIX_CHARS));
	clip(out, "overrules", value => strings(value, "overrules", MAX_OVERRULES, MAX_OVERRULE_CHARS));
	clip(out, "reason", value => chars(value, "reason", MAX_REASON));
	clip(out, "direction", value => {
		if (!isRecord(value)) return value;
		const direction: Record<string, unknown> = { ...value };
		clip(direction, "summary", text => chars(text, "direction.summary", MAX_SUMMARY));
		const rows = (key: string, max: number, textKeys: string[]) => clip(direction, key, list => {
			const kept = items(list, `direction.${key}`, max);
			if (!Array.isArray(kept)) return kept;
			return kept.map((row, index) => isRecord(row) ? { ...row, ...Object.fromEntries(textKeys.filter(name => row[name] !== undefined).map(name => [name, chars(row[name], `direction.${key}[${index}].${name}`, MAX_DECISION_CHARS)])) } : row);
		});
		rows("decisions", MAX_DECISIONS, ["area", "choice", "why"]);
		rows("references", MAX_REFERENCES, ["took"]);
		return direction;
	});
	return { input: out, notes, omittedMustFix };
}

const verdictParameters = Type.Object(
	{
		fields: Type.Optional(Type.Array(choices(TASTE_FIELDS), { minItems: 1, maxItems: 3, description: "Direction: 1–3 relevant fresh notebook fields." })),
			mode: choices(TASTE_MODES, "direction: the concrete direction to build from. verdict: the judgment on the finished work."),
		verdict: Type.Optional(choices(TASTE_VERDICTS, "Required for mode verdict: PASS, REVISE, BLOCKED or NOT_TASTE.")),
		scope: Type.Array(Type.String({ minLength: 1, maxLength: MAX_SCOPE_CHARS }), { minItems: 1, maxItems: MAX_SCOPE, description: `What this decision covers: the surfaces, fields or files judged; ${limits(MAX_SCOPE, MAX_SCOPE_CHARS)}.` }),
		mustFix: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: MAX_MUST_FIX_CHARS }), { maxItems: MAX_MUST_FIX, description: `For REVISE: one finding per item, most important first; ${limits(MAX_MUST_FIX, MAX_MUST_FIX_CHARS)}.` })),
		direction: Type.Optional(
			Type.Object(
				{
					summary: Type.String({ minLength: 1, maxLength: MAX_SUMMARY }),
					decisions: Type.Array(
						Type.Object({ area: Type.String({ minLength: 1, maxLength: MAX_DECISION_CHARS }), choice: Type.String({ minLength: 1, maxLength: MAX_DECISION_CHARS }), why: Type.String({ minLength: 1, maxLength: MAX_DECISION_CHARS }) }, { additionalProperties: false }),
						{ minItems: 1, maxItems: MAX_DECISIONS },
					),
					references: Type.Array(
						Type.Object({ url: Type.String({ minLength: 1, maxLength: 2048 }), took: Type.String({ minLength: 1, maxLength: MAX_DECISION_CHARS }) }, { additionalProperties: false }),
						{ maxItems: MAX_REFERENCES, description: "At least two live examples the harness saw opened in this session; checked at record time." },
					),
				},
				{ additionalProperties: false },
			),
		),
		overrules: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: MAX_OVERRULE_CHARS }), { maxItems: MAX_OVERRULES, description: "Taste calls this overrules, with whose call and the reason." })),
		reason: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_REASON, description: "Required for BLOCKED and NOT_TASTE; optional elsewhere." })),
	},
	{ additionalProperties: false },
);

const notesParameters = Type.Object(
	{
		action: choices(["read", "record"], "read: report the fields you name. record: store one field's judgment."),
		fields: Type.Optional(Type.Array(choices(TASTE_FIELDS), { minItems: 1, maxItems: TASTE_FIELDS.length, description: "For read: fields to report; all fixed fields when omitted." })),
		field: Type.Optional(choices(TASTE_FIELDS, "For record: the design field this judgment covers.")),
		strong: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { minItems: 1, maxItems: 10, description: "For record: what is strong now in this field." })),
		tired: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { maxItems: 10, description: "For record: what has become tired or AI-generic." })),
		exemplars: Type.Optional(
			Type.Array(
				Type.Object({ url: Type.String({ minLength: 1, maxLength: 2048 }), what: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
				{ minItems: 2, maxItems: 8, description: "For record: pages opened this session and what each demonstrates." },
			),
		),
		sources: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { minItems: 3, maxItems: 12, description: "For record: galleries, publications or other sources studied." })),
	},
	{ additionalProperties: false },
);

/**
 * Register the two taste tools when `env` identifies the taste child. Returns
 * whether anything was registered. `deps` is the test seam; the parent never
 * calls this with the child env, so it gets no taste tools.
 */
export function registerTasteChild(
	pi: {
		registerTool(tool: any): void;
		on?(event: string, handler: (event: any, ctx?: any) => any): void;
		appendEntry?(type: string, data: unknown): void;
	},
	deps: TasteChildDeps = {},
	observations: TasteObservations = { looked: [], sources: [], vision: false, notebookFresh: false },
): boolean {
	const env = deps.env ?? process.env;
	if (!isTasteChild(env)) return false;
	const now = deps.now ?? (() => new Date());
	const file = deps.notebookFile ?? path.join(deps.agentDir ?? getAgentDir(), "taste", "notebook.json");
	const notebook = deps.notebook ?? createTasteNotebook({ file, now });
	const directionsFile = path.join(path.dirname(file), "directions.json");
	/** What prepareArguments cut from the call about to execute; the harness runs the two back to back. */
	const clippedBy: string[] = [];
	let omittedMustFix = 0;

	pi.on?.("tool_result", (event: any, ctx: any) => {
		try {
			const modelInput = ctx?.model?.input ?? ctx?.modelInput;
			if (Array.isArray(modelInput) && modelInput.includes("image")) observations.vision = true;
			const added = observeTasteTool(
				String(event?.toolName ?? ""),
				isRecord(event?.input) ? event.input : undefined,
				event?.content,
				event?.details,
				event?.isError === true,
				{ cwd: event?.cwd ?? ctx?.cwd, modelInput: Array.isArray(modelInput) ? modelInput : undefined },
			);
			for (const target of added.looked) if (!observations.looked.includes(target)) observations.looked.push(target);
			for (const url of added.sources) if (!observations.sources.includes(url)) observations.sources.push(url);
		} catch {
			// Observation is best effort; the model's own claim is never promoted by it.
		}
		return undefined;
	});

	pi.registerTool({
		name: "taste_verdict",
		label: "Taste verdict",
		description:
			`Record the one taste decision or verdict this session is judged by. mode direction: the concrete direction with decisions and at least two live references the harness saw opened. mode verdict: PASS, REVISE (with must-fix items), BLOCKED or NOT_TASTE. Only evidence the harness recorded from this session counts: a scheduled plan, a memory, or what you say you saw is refused. PASS also needs a model that can receive pixels. ${VERDICT_LIMITS}`,
		parameters: verdictParameters,
		prepareArguments(input: unknown) {
			const clipped = clipTasteVerdict(input);
			clippedBy.push(...clipped.notes);
			omittedMustFix = clipped.omittedMustFix;
			return clipped.input;
		},
		async execute(_id: string, params: any) {
			const cut = clippedBy.splice(0);
			const omitted = omittedMustFix;
			omittedMustFix = 0;
			try {
				if (params?.mode === "direction" && Array.isArray(params.fields)) {
						const reading = notebook.read(params.fields);
						observations.notebookFreshFields = (reading.fields ?? []).filter((field: any) => field?.stale === false).map((field: any) => field.field);
					}
					const checked = validateTasteVerdict(params, observations, now);
				if (!checked.ok) return failure(checked.error === NO_VISION_REFUSAL ? NO_VISION_REFUSAL : `Taste verdict refused: ${checked.error}.`);
				const entry = checked.entry;
				if (entry.mode === "verdict" && entry.verdict === "REVISE" && omitted > 0) entry.omittedMustFix = omitted;
				if (typeof pi.appendEntry !== "function") return failure("The taste verdict could not be recorded: the session has no entry log.");
				pi.appendEntry(TASTE_VERDICT_ENTRY, entry);
				if (entry.mode === "direction") rememberTasteDirection(directionsFile, { project: path.basename(process.cwd()), summary: entry.direction.summary }, now());
				const head = checked.entry.mode === "direction" ? "direction" : checked.entry.verdict;
				return success(`Recorded taste ${head}: ${checked.entry.looked.length} looked, ${checked.entry.sources.length} source(s), vision ${checked.entry.vision ? "yes" : "no"}.${cut.length ? ` Over the size limits, so cut: ${cut.join("; ")}.` : ""}`);
			} catch (error) {
				return failure(`The taste verdict could not be recorded: ${messageOf(error)}.`);
			}
		},
	});

	pi.registerTool({
		name: "taste_notes",
		label: "Taste notes",
		description:
			"The taste notebook: what is strong and what is tired in each design field, with the date it was last checked. read reports the fields you name, flags stale ones (older than 30 days or missing) and lists your recent directions, which a new one must not repeat. record stores one field's judgment; every exemplar and source must be a page opened in this session, and a source must be a URL the harness saw fetched.",
		parameters: notesParameters,
		async execute(_id: string, params: any) {
			const action = params?.action;
			try {
				if (action === "read") {
					const reading = notebook.read(params?.fields);
					if (Array.isArray(reading?.fields) && reading.fields.some((field: any) => field && field.stale !== true)) observations.notebookFresh = true;
					const recentDirections = recentTasteDirections(directionsFile);
					return success(JSON.stringify(recentDirections.length ? { ...reading, recentDirections } : reading));
				}
				if (action === "record") {
					const opened = new Set(observations.sources);
					const result = notebook.record(
						{ field: params?.field, strong: params?.strong, tired: params?.tired ?? [], exemplars: params?.exemplars, sources: params?.sources },
						opened,
					);
					observations.notebookFresh = true;
					return success(JSON.stringify(result));
				}
				return failure(`taste_notes: unknown action ${JSON.stringify(action)}; use read or record.`);
			} catch (error) {
				const code = error instanceof TasteNotebookError ? error.code : undefined;
				return failure(`taste_notes ${String(action)} failed${code ? ` (${code})` : ""}: ${messageOf(error)}.`);
			}
		},
	});

	return true;
}

/** A first taste run has no turn limit of its own; the measured live runs took 443 s and 675 s. */
export const TASTE_FIRST_RUN_MS = 600_000;
/** A re-check confirms listed fixes, so it gets a fraction of that. */
export const TASTE_RECHECK_MS = 240_000;
/** A re-check does not research: web tools are blocked once the budget is spent, and it is asked to wrap up at the soft limit. */
export const TASTE_RECHECK_BUDGET = { soft: 10, hard: 14, block: ["web_search", "fetch_content", "get_search_content", "web_research"] };
const RECHECK_MARK = "Taste re-check, not a fresh review.";

const recheckBrief = (mustFix: readonly string[], omittedMustFix = 0) =>
	`${RECHECK_MARK} The previous taste verdict was REVISE with these must-fix items: ${mustFix.map((item, index) => `${index + 1}) ${item}`).join(" ")}\nLook at the current render and say for each item whether it is fixed or still open, then look once for regressions the fixes could have caused. ${omittedMustFix > 0 ? "Do not research again." : "Do not re-judge what the items did not touch, and do not research again."} You have about ${TASTE_RECHECK_MS / 1000} seconds and ${TASTE_RECHECK_BUDGET.soft} tool calls. Record the verdict with taste_verdict (mode verdict) and put every item still open in mustFix. If these items do not concern the files you are asked to judge, review from scratch instead.${omittedMustFix > 0 ? ` ${omittedMustFix} additional lower-priority must-fix ${omittedMustFix === 1 ? "item was" : "items were"} clipped from the previous verdict; inspect the full current render for any remaining defects beyond this list and do not record PASS while any clipped or unseen defect remains.` : ""}`;

const firstRunBrief = `You have about ${TASTE_FIRST_RUN_MS / 60_000} minutes: look at the real result, then record the verdict; a verdict not recorded in time is lost.`;

/**
 * Bound one launch of the taste agent, in place like the foreground rule: after a REVISE the
 * brief carries its must-fix items and asks for a confirmation, not a second full judgment;
 * every run gets a time limit. Returns the limit applied, in ms, or undefined for no taste row.
 */
const nestedTasteRows = (input: Record<string, any>): any[] => {
	const flatten = (rows: any[]): any[] => rows.flatMap(row => Array.isArray(row?.parallel) ? flatten(row.parallel) : [row]);
	return flatten([...(Array.isArray(input.tasks) ? input.tasks : []), ...(Array.isArray(input.chain) ? input.chain : [])]);
};

export function boundTasteLaunch(input: Record<string, any>, previous: TasteRecord | undefined): number | undefined {
	const nested = nestedTasteRows(input);
	const rows = [input, ...nested].filter(row => row?.agent === "taste");
	if (!rows.length) return undefined;
	const mustFix = previous?.mode === "verdict" && previous.verdict === "REVISE" ? previous.mustFix : [];
	const recheck = mustFix.length > 0;
	const brief = recheck ? recheckBrief(mustFix, previous?.omittedMustFix) : firstRunBrief;
	const limit = recheck ? TASTE_RECHECK_MS : TASTE_FIRST_RUN_MS;
	const callLimit = typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? Math.min(input.timeoutMs, limit) : limit;
	for (const row of rows) {
		if (typeof row.task === "string" && !row.task.includes(RECHECK_MARK) && !row.task.includes(firstRunBrief)) row.task = `${row.task}\n\n${brief}`;
		if (recheck && row.toolBudget === undefined) row.toolBudget = { ...TASTE_RECHECK_BUDGET, block: [...TASTE_RECHECK_BUDGET.block] };
		if (nested.length && row !== input) row.timeoutMs = Math.min(typeof row.timeoutMs === "number" && row.timeoutMs > 0 ? row.timeoutMs : callLimit, callLimit);
	}
	if (!(nested.length ? nested : [input]).every(row => row?.agent === "taste")) return undefined;
	input.timeoutMs = callLimit;
	return limit;
}

/** The extension entry. Parent-side registration is added separately. */
export default function registerTaste(pi: any, deps: TasteChildDeps = {}): boolean {
	if (registerTasteChild(pi, deps)) return true;
	if ((deps.env ?? process.env).PI_SUBAGENT_CHILD === "1" || typeof pi.on !== "function") return false;
	let ledger = sharedTasteLedger();
	let waiver: string | undefined;
	let nudges = 0;
	const nudged = new Set<string>();
	const launches = new Map<string, string>();
	let owner: object | undefined;
	let dispose: (() => void) | undefined;
	const unavailable = (error: unknown) => { try { markTasteUnavailable(ledger, messageOf(error)); } catch { /* host must continue */ } };
	const session = (ctx: any) => {
		if (!ctx?.sessionManager || owner === ctx.sessionManager) return;
		dispose?.(); owner = ctx.sessionManager;
		dispose = registerContinuationSource({ name: "taste", session: owner, requiresUserWaiver: true, pending: () => [],
			verificationReceipts: () => waiver === ledger.revision() ? [] : tasteReceipts(ledger).map(row => ({ ...row, id: row.state, revision: ledger.revision(), requiresUserWaiver: row.state !== "outage" })) });
	};
	const reset = (ctx: any) => { ledger = resetSharedTasteLedger(); waiver = undefined; nudges = 0; nudged.clear(); launches.clear(); dispose?.(); dispose = undefined; owner = undefined; session(ctx); };
	for (const name of ["session_start", "session_switch", "session_tree"]) pi.on(name, (_event: any, ctx: any) => { try { reset(ctx); } catch (error) { unavailable(error); } });
	pi.on("input", (event: any, ctx: any) => { try { session(ctx); if (event?.source === "extension") return; nudges = 0; nudged.clear(); const text = String(event?.text ?? ""); if (!/\b(?:don't|do not|never|not)\b[\s\S]{0,30}\b(?:skip|waive|ship)\b/i.test(text) && (/\b(?:skip|waive|no)\s+(?:the\s+)?taste\s+review\b/i.test(text) || /\bship\s+it\s+as\s+is\b/i.test(text))) waiver = ledger.revision(); } catch (error) { unavailable(error); } });
	pi.on("tool_call", (event: any, ctx: any) => { try { session(ctx); if (event?.toolName !== "subagent") return; const input = event.input ?? {}; if (["plan", "status", "list"].includes(input.action)) return; const rows = [input, ...nestedTasteRows(input)]; if (!rows.some(row => row?.agent === "taste")) return; boundTasteLaunch(input, ledger.latest()); /* Only a foreground answer is recorded, so a background request runs in the foreground. */ for (const row of rows) if (row?.async === true && (row === input || row.agent === "taste")) row.async = false; if (typeof event.toolCallId === "string") { if (launches.size >= 256) launches.delete(launches.keys().next().value!); launches.set(event.toolCallId, ledger.revision()); } } catch (error) { unavailable(error); } });
	pi.on("tool_result", (event: any, ctx: any) => { try { session(ctx); const input = event?.input ?? {}; const cwd = ctx?.cwd; if (!event?.isError && ["write", "edit"].includes(event?.toolName)) { const file = event?.details?.fileMutation?.resolved ?? input.path; if (typeof file === "string") recordTasteMutation(ledger, file, { cwd }); } if (["bash", "bg_run"].includes(event?.toolName) && typeof input.command === "string") for (const file of shellWrittenFiles(input.command)) recordTasteMutation(ledger, file, { cwd }); const changed = event?.details?.inspection?.changed; if (event?.toolName === "subagent" && Array.isArray(changed)) for (const file of changed) if (typeof file === "string" && path.isAbsolute(file)) recordTasteMutation(ledger, file, { cwd }); if (event?.toolName === "subagent" && launches.has(event.toolCallId)) { const revision = launches.get(event.toolCallId)!; launches.delete(event.toolCallId); const rows = event?.details?.results; if (Array.isArray(rows)) for (const row of rows) if (row?.agent === "taste") ledger.capture(row, revision); } } catch (error) { unavailable(error); } });
	pi.on("agent_settled", async (_event: any, ctx: any) => { try { session(ctx); if (finalTurn.stop !== "stop" || isSessionStopped(ctx) || ctx?.signal?.aborted || ctx?.hasPendingMessages?.() || resumesElsewhere(ctx?.sessionManager) || nudges >= 3 || waiver === ledger.revision()) return; const receipts = tasteReceipts(ledger); const row = receipts.find(item => item.state !== "outage" && !/for \d+ overlapping rounds/.test(item.line)); if (!row) return; const key = `${ledger.revision()}:${row.state}`; if (nudged.has(key)) return; nudged.add(key); nudges++; await pi.sendMessage({ customType: "taste-followup", content: row.line, display: false }, { deliverAs: "followUp", triggerTurn: true }); } catch (error) { unavailable(error); } });
	return false;
}
