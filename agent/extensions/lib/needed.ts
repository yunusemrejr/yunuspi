/**
 * The needed check: while an agent works, its recent tool calls are held
 * against the request it was given (the live goal's text, else the person's
 * task message, with what they added since, for the main agent; the brief for
 * a worker). When a cheap local sign says the work
 * may have left the request, the decision model is asked one question: is
 * this a detour? Only a confident yes gives the agent one short note. The
 * check never blocks a tool call and stays quiet when the model is unsure,
 * slow or down.
 *
 * Identical calls in a row belong to the loop guard (lib/stall-core.ts); the
 * signs here count a call that repeats after something else happened between.
 * `PI_NEEDED=0` turns the check off; `PI_NEEDED_P` moves the 0.75 bar
 * (0.5 to 0.99).
 */
import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { isPassiveCall } from "./stall-core.ts";
import { commandMayProduceFiles } from "./deliverable-ledger.ts";
import { isMutatingToolResult } from "../reminders.ts";

/** True unless the person switched the check off. */
export const neededOn = (): boolean => process.env.PI_NEEDED !== "0";

const DEFAULT_THRESHOLD = 0.75;

/** The probability a detour answer needs before a note is given. */
export function neededThreshold(env: Record<string, string | undefined> = process.env): number {
	const value = Number(env.PI_NEEDED_P);
	return Number.isFinite(value) && value >= 0.5 && value <= 0.99 ? value : DEFAULT_THRESHOLD;
}

export type StepKind = "read" | "write" | "run" | "launch" | "other";
export type SignName = "failing" | "rerun" | "spread" | "dry" | "long";

export interface Step {
	tool: string;
	kind: StepKind;
	/** What a person recognises: the command, the path or the search pattern. */
	label: string;
	/** Hash of the tool and its normalised command or path. */
	key: string;
	/** First two path segments relative to the working folder, or `outside/...`. */
	place: string;
	failed: boolean;
	/** True for an edit and for a shell command the reminders caution classifies as mutating. */
	changes: boolean;
}

export interface Sign {
	sign: SignName;
	n: number;
}

const MAX_STEPS = 40;
const FAILING_AT = 3;
const RERUN_AT = 3;
const SPREAD_WINDOW = 20;
const SPREAD_PLACES = 5;
const DRY_AT = 18;
const LONG_AT = { main: 20, worker: 20 };
const BARE_NOTE_AT = 4;
const MUTE_STEPS = 20;
const ASK_GAP_MS = 60_000;
/** A worker's questions keep a shorter gap so a drifting worker is caught sooner. */
const WORKER_ASK_GAP_MS = 30_000;
const COOLDOWN_STEPS = 15;
const COOLDOWN_MS = [5, 10, 20].map((minutes) => minutes * 60_000);
/** After a question that got no usable answer the agent's next question waits this long. */
const UNANSWERED_WAIT_MS = 5 * 60_000;
const MAX_REQUEST = 1_200;
/** Later messages from the person that the check keeps with the task, and how much of each the judge and the agent's note read. */
const MAX_ADDED = 5;
const ADDED_CHARS = 160;
const NOTE_ADDED = 3;
const NOTE_ADDED_CHARS = 120;
/** Heads the later messages in the request the judge reads: the person's latest word wins where messages conflict. */
const LATER_MESSAGES = "Later messages from the user, oldest first; a later one overrides the task above and any earlier message wherever they conflict:";
/** A message of at most this many words that only agrees or says go on is not a new request. */
const ACK_WORDS_AT = 4;
const ACK_WORDS = new Set([
	"ok", "okay", "yes", "yep", "yeah", "sure", "fine", "thanks", "thank", "you", "please", "go", "on", "ahead", "continue", "proceed", "keep", "going",
	"tamam", "tamamdır", "evet", "olur", "devam", "et", "edin", "lütfen", "peki", "sağol", "teşekkürler",
]);

/** True when a typed message only agrees or says to go on, so it carries no task of its own. */
export function isAcknowledgement(message: string): boolean {
	const words = plain(message).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	return words.length <= ACK_WORDS_AT && words.every((word) => ACK_WORDS.has(word));
}
const LABEL_CHARS = 100;
const NOTE_CHARS = 200;
const RECENT_FOR_MODEL = 12;
const RECENT_IN_NOTE = 3;

const READ_TOOLS = new Set([
	"read", "grep", "find", "ls", "read_many", "symbol_search", "module_report", "read_symbol", "read_enclosing",
	"project_report", "web_search", "fetch_content", "web_probe", "code_search", "ast_grep_search", "ast_grep_outline",
]);
const WRITE_TOOLS = new Set(["edit", "write", "apply_patch", "multi_edit", "notebook_edit"]);
const RUN_TOOLS = new Set(["bash", "powershell"]);

/** The tags the harness and its notices wrap text in; other angle brackets (generics, comparisons, HTML a person typed) are content. */
const FRAME_TAG = /<\/?(?:system|harness|goal|task-notification)[\w:-]*(?:\s[^<>]*)?>/gi;

/** Request, brief and labels enter a note through here: one line, no way to forge the frame around them. */
export function plain(text: unknown, max = Number.POSITIVE_INFINITY): string {
	const clean = String(text ?? "").replace(FRAME_TAG, " ").replace(/[«»]/g, "").replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function placeOf(path: string, cwd: string): string {
	const relativePath = isAbsolute(path) ? relative(cwd, path) : path;
	if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
		const outside = path.split(/[\\/]/).filter(Boolean).slice(0, 2).join("/");
		return `outside/${outside}`;
	}
	return relativePath.split(/[\\/]/).filter((part) => part && part !== ".").slice(0, 2).join("/") || ".";
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The place a looking-up shell command reads in: its first file operand (after the pattern for grep and rg, the subcommand for git). */
function lookupPlace(command: string, cwd: string): string {
	const [name, ...words] = command.split(/\s*(?:&&|\|\||[;|])\s*/)[0].split(" ").filter(Boolean);
	let operands = words.filter((word) => !word.startsWith("-"));
	if (name === "git") operands = operands.slice(1);
	if (name === "grep" || name === "rg") operands = operands.slice(1);
	const operand = operands[0]?.replace(/^["']|["']$/g, "");
	return operand ? placeOf(operand, cwd) : ".";
}

/** The step a tool call is, or undefined for a poll that carries no direction. */
export function stepOf(event: { toolName: string; input?: Record<string, unknown>; isError?: boolean }, cwd: string): Step | undefined {
	const input = event.input && typeof event.input === "object" ? event.input : {};
	const tool = event.toolName;
	// Waiting and status polls are not direction; launching a worker is work, only its status polls are waiting.
	if (isPassiveCall({ toolName: tool === "subagent" ? "" : tool, input })) return undefined;
	const command = plain(input.command);
	const lookup = RUN_TOOLS.has(tool) && command !== "" && !commandMayProduceFiles(command);
	const kind: StepKind = lookup ? "read" : RUN_TOOLS.has(tool) ? "run" : WRITE_TOOLS.has(tool) ? "write" : READ_TOOLS.has(tool) ? "read" : tool === "subagent" ? "launch" : "other";
	const path = text(input.path) || text(input.file_path) || text(input.file);
	const target = path || plain(input.pattern) || plain(input.query) || plain(input.url);
	const label = plain(kind === "run" ? command : target || command || tool, LABEL_CHARS);
	const place = path ? placeOf(path, cwd) : lookup ? lookupPlace(command, cwd) : kind === "read" ? (text(input.url) || text(input.query) ? "web" : ".") : "";
	return {
		tool,
		kind,
		label,
		key: createHash("sha256").update(`${tool}\0${kind === "run" ? command : target || command}`).digest("hex").slice(0, 16),
		place,
		failed: event.isError === true,
		changes: kind === "write" || isMutatingToolResult(tool, input),
	};
}

/** Steps with a call that repeats the one before it folded into one: that case is the loop guard's. */
function withoutImmediateRepeats(steps: readonly Step[]): Step[] {
	return steps.filter((step, index) => index === 0 || step.key !== steps[index - 1].key);
}

const mostOf = (counts: Map<string, number>): number => Math.max(0, ...counts.values());

/** The same command failed this many times in the window, whatever happened between. */
function failingCount(steps: readonly Step[]): number {
	const failed = new Map<string, number>();
	for (const step of withoutImmediateRepeats(steps)) if (step.kind === "run" && step.failed) failed.set(step.key, (failed.get(step.key) ?? 0) + 1);
	return mostOf(failed);
}

/** The same command ran this many times with no change between the first and the last. */
function rerunCount(steps: readonly Step[]): number {
	const ran = new Map<string, number>();
	let best = 0;
	for (const step of withoutImmediateRepeats(steps)) {
		if (step.changes) ran.clear();
		else if (step.kind === "run") {
			const count = (ran.get(step.key) ?? 0) + 1;
			ran.set(step.key, count);
			best = Math.max(best, count);
		}
	}
	return best;
}

/** Separate places the last 20 steps read in. */
function spreadCount(steps: readonly Step[]): number {
	return new Set(steps.slice(-SPREAD_WINDOW).filter((step) => step.kind === "read").map((step) => step.place)).size;
}

export interface SignInput {
	/** The recent steps, at most 40, oldest first. */
	steps: readonly Step[];
	/** Steps since the request, the agent's last change or its last worker launch. */
	sinceChange: number;
	/** Steps since this agent was last judged, or since the request. */
	sinceJudged: number;
	worker: boolean;
	/** A worker whose brief says it only reads is never called dry; the main agent never is (`long` covers it). */
	readsOnly: boolean;
	/** The request is itself a survey: touching many places is the work, so `spread` stays quiet. */
	survey: boolean;
	/** Signs the decision model has just cleared. */
	muted: ReadonlySet<SignName>;
}

/** The first sign that holds, in the order failing, rerun, spread, dry, long. */
export function findSign(input: SignInput): Sign | undefined {
	const candidates: Sign[] = [
		{ sign: "failing", n: failingCount(input.steps) },
		{ sign: "rerun", n: rerunCount(input.steps) },
		{ sign: "spread", n: input.survey ? 0 : spreadCount(input.steps) },
		{ sign: "dry", n: input.worker && !input.readsOnly ? input.sinceChange : 0 },
		{ sign: "long", n: input.sinceJudged },
	];
	const at: Record<SignName, number> = { failing: FAILING_AT, rerun: RERUN_AT, spread: SPREAD_PLACES, dry: DRY_AT, long: input.worker ? LONG_AT.worker : LONG_AT.main };
	return candidates.find((candidate) => !input.muted.has(candidate.sign) && candidate.n >= at[candidate.sign]);
}

/** What a brief can say it must not touch when it means the work as a whole, not one part of it. */
const WHOLE_WORK = "(?:anything|any (?:files?|code)|files|the (?:code|codebase|repo|repository|project|files))";
/** A prohibition on changing the work as a whole; "do not change the API" or "no changes to tests" is not one. */
const NO_CHANGES_SOURCE =
	`\\b(?:read[- ]only|(?:report|analysis|survey|audit|review)[- ]only|only (?:read|reads|reading|search|searches|report|reports)|(?:do not|don't|never|must not) (?:edit|modify|change|write(?: to)?|touch|alter) ${WHOLE_WORK}|no (?:edits|changes|writes|modifications)(?: (?:to|in) ${WHOLE_WORK}|(?! (?:to|in|of|on)\\b))|without (?:editing|modifying|changing|writing) ${WHOLE_WORK})\\b`;
const NO_CHANGES = new RegExp(NO_CHANGES_SOURCE, "i");
const EACH_NO_CHANGES = new RegExp(NO_CHANGES_SOURCE, "gi");
/** A verb that asks for the work to be changed. */
const WRITE_VERB = /\b(?:fix|implement|add|create|refactor|rename|rewrite|update|migrate|patch|build|change|modify|edit|write|remove|delete|replace)\b/i;

/** A brief that as a whole says the worker only reads, searches or reports: it asks for no changes and names no change to make. */
export function briefReadsOnly(brief: string): boolean {
	return NO_CHANGES.test(brief) && !WRITE_VERB.test(brief.replace(EACH_NO_CHANGES, " "));
}

/** A request that is itself a survey of many places (audit, review, find all, explore, "incele", "tara"). */
const SURVEY = /\b(?:audit|survey|review|find all|search (?:across|through|all)|explore|investigate|analy[sz]e (?:the )?(?:code|codebase|repo|repository|project)|compare (?:the )?files|go(?:ing)? through)\b|(?<!\p{L})(?:incele\p{L}*|hepsini bul|tara(?:yıp|yın|yarak|ma)?)(?!\p{L})/iu;

export const isSurveyRequest = (request: string): boolean => SURVEY.test(request);

const SIGN_WORDS: Record<SignName, (n: number) => string> = {
	failing: (n) => `the same command has failed ${n} times`,
	rerun: (n) => `the same command ran ${n} times with nothing changed between`,
	spread: (n) => `reading across ${n} separate places`,
	dry: (n) => `${n} steps with nothing changed`,
	long: (n) => `${n} steps since the last check of direction`,
};

/** The note, exactly as the agent reads it. `added` is what the person said after the request. */
export function neededNote(worker: boolean, request: string, steps: readonly Step[], sign: Sign, added: readonly string[] = []): string {
	const last = steps.slice(-RECENT_IN_NOTE).map((step) => step.label).join("; ");
	const words = SIGN_WORDS[sign.sign](sign.n);
	const since = added.length ? `, with the person's later messages: ${added.slice(-NOTE_ADDED).map((text) => `«${plain(text, NOTE_ADDED_CHARS)}»`).join(" ")}` : "";
	return worker
		? `Is this needed? Your brief: «${plain(request, NOTE_CHARS)}». Your last steps: ${last} (${words}). If they serve the brief, say why in one line and carry on. If not, leave this direction: do what the brief asks next, or hand back what blocks you.`
		: `Is this needed? The request: «${plain(request, NOTE_CHARS)}»${since}. Your last steps: ${last} (${words}). If they serve the request, say why in one line and carry on. If not, leave this direction and take the next step the request itself needs.`;
}

const LINE_PREFIX: Record<StepKind, (step: Step) => string> = {
	read: (step) => (RUN_TOOLS.has(step.tool) ? "shell" : "read"),
	write: () => "edit",
	run: () => "shell",
	launch: () => "worker",
	other: (step) => step.tool,
};

/** What the model reads: the request, the last steps as numbered lines, the sign in words.
 * A step that came up more than once in the window carries its count: a long run of one command
 * reads the same as a few from the lines alone. */
export function detourState(request: string, steps: readonly Step[], sign: Sign, added: readonly string[] = []): { request: string; recentSteps: string; sign: string } {
	const times = new Map<string, number>();
	for (const step of steps) times.set(step.key, (times.get(step.key) ?? 0) + 1);
	const repeats = (step: Step) => (times.get(step.key)! > 1 ? ` (${times.get(step.key)} of the last ${steps.length} steps)` : "");
	return {
		request: [plain(request, MAX_REQUEST), ...(added.length ? [LATER_MESSAGES, ...added.map((text) => `- "${plain(text, ADDED_CHARS)}"`)] : [])].join("\n"),
		recentSteps: steps.slice(-RECENT_FOR_MODEL).map((step, index) => `${index + 1}. ${LINE_PREFIX[step.kind](step)}: ${step.label}${step.failed ? " (failed)" : ""}${repeats(step)}`).join("\n"),
		sign: SIGN_WORDS[sign.sign](sign.n),
	};
}

/** Asks the decision model how likely a detour is; undefined when no usable answer came in time. */
export type DetourAsk = (state: ReturnType<typeof detourState>, signal: AbortSignal) => Promise<number | undefined>;

export interface NeededOptions {
	/** True inside a subagent process: the request is its brief and the worker wording applies. */
	worker: boolean;
	ask: DetourAsk;
	now?: () => number;
}

export class Needed {
	private readonly worker: boolean;
	private readonly ask: DetourAsk;
	private readonly now: () => number;
	private requestText = "";
	/** The live goal's text, while the session has one: it is then the request. */
	private goalText: string | undefined;
	/** How long the standing task was before it was clipped, to tell a longer task from a shorter message. */
	private requestSize = 0;
	/** What the person said after the request that is not a task of its own. */
	private added: string[] = [];
	private survey = false;
	private steps: Step[] = [];
	private count = 0;
	private changedAt = 0;
	private judgedAt = 0;
	private askedAtMs = Number.NEGATIVE_INFINITY;
	private notes = 0;
	private quietUntilMs = 0;
	private quietUntilStep = 0;
	private readonly mutedUntil = new Map<SignName, number>();
	private asking?: AbortController;

	constructor(options: NeededOptions) {
		this.worker = options.worker;
		this.ask = options.ask;
		this.now = options.now ?? Date.now;
	}

	/** The person's typed message. It says nothing when it only agrees or says go on, or is a `/goal` line (the goal's own text arrives through `standing`).
	 * With a live goal, or when it is no longer than the request it follows, it is added to that request (a hint, a correction, an answer);
	 * a longer one is a new task: it replaces the request and starts the check over. A worker keeps its first brief. */
	request(message: string): void {
		const whole = plain(message);
		const request = plain(whole, MAX_REQUEST);
		if (!request || isAcknowledgement(request) || /^\/goal\b/i.test(request) || (this.worker && this.requestText)) return;
		if (this.requestText && (this.goalText !== undefined || whole.length <= this.requestSize)) {
			this.cancelCheck();
			this.added = [...this.added, plain(request, ADDED_CHARS)].slice(-MAX_ADDED);
			this.survey ||= isSurveyRequest(request);
			return;
		}
		this.reset();
		this.requestText = request;
		this.requestSize = whole.length;
		this.survey = isSurveyRequest(request);
	}

	/** The live goal's text, or undefined when the session has none. A goal is the standing task: a new one starts the check over, and a goal that ends leaves its text as the request. */
	standing(goal: string | undefined): void {
		if (this.worker) return;
		const text = goal ? plain(goal, MAX_REQUEST) : undefined;
		if (text && text !== this.goalText) {
			this.reset();
			this.requestText = text;
			this.survey = isSurveyRequest(text);
		}
		this.goalText = text;
	}

	/** Forget everything: the session ended or switched. */
	end(): void {
		this.reset();
	}

	private cancelCheck(): void {
		this.asking?.abort();
		this.asking = undefined;
	}

	private reset(): void {
		this.cancelCheck();
		this.requestText = "";
		this.goalText = undefined;
		this.requestSize = 0;
		this.added = [];
		this.survey = false;
		this.steps = [];
		this.count = 0;
		this.changedAt = 0;
		this.judgedAt = 0;
		this.askedAtMs = Number.NEGATIVE_INFINITY;
		this.notes = 0;
		this.quietUntilMs = 0;
		this.quietUntilStep = 0;
		this.mutedUntil.clear();
	}

	/** Record a finished tool call; returns the note when the agent should read one with this result. */
	async observe(event: { toolName: string; input?: Record<string, unknown>; isError?: boolean }, cwd: string): Promise<string> {
		if (!neededOn() || !this.requestText) return "";
		const step = stepOf(event, cwd);
		if (!step) return "";
		this.steps.push(step);
		if (this.steps.length > MAX_STEPS) this.steps.shift();
		this.count++;
		if (step.changes || step.kind === "launch") this.changedAt = this.count;

		const now = this.now();
		const askGapMs = this.worker ? WORKER_ASK_GAP_MS : ASK_GAP_MS;
		if (this.asking || this.count < this.quietUntilStep || now < this.quietUntilMs || now - this.askedAtMs < askGapMs) return "";

		const muted = new Set<SignName>([...this.mutedUntil].filter(([, until]) => until >= this.count).map(([sign]) => sign));
		const sign = findSign({
			steps: this.steps,
			sinceChange: this.count - this.changedAt,
			sinceJudged: this.count - this.judgedAt,
			worker: this.worker,
			readsOnly: this.worker && briefReadsOnly(this.requestText),
			survey: this.survey,
			muted,
		});
		if (!sign) return "";

		this.askedAtMs = now;
		this.judgedAt = this.count;
		const request = this.requestText;
		const added = this.added;
		const steps = [...this.steps];
		const probability = await this.askOnce(detourState(request, steps, sign, added));
		if (request !== this.requestText || added !== this.added) return "";
		if (probability === undefined) {
			this.quietUntilMs = Math.max(this.quietUntilMs, now + UNANSWERED_WAIT_MS);
			return (sign.sign === "failing" || sign.sign === "rerun") && sign.n >= BARE_NOTE_AT ? this.give(request, steps, sign, added) : "";
		}
		if (probability >= neededThreshold()) return this.give(request, steps, sign, added);
		this.mutedUntil.set(sign.sign, this.count + MUTE_STEPS);
		return "";
	}

	private async askOnce(state: ReturnType<typeof detourState>): Promise<number | undefined> {
		const controller = this.asking = new AbortController();
		try {
			return await this.ask(state, controller.signal);
		} catch {
			return undefined;
		} finally {
			if (this.asking === controller) this.asking = undefined;
		}
	}

	private give(request: string, steps: readonly Step[], sign: Sign, added: readonly string[]): string {
		this.quietUntilStep = this.count + COOLDOWN_STEPS;
		this.quietUntilMs = Math.max(this.quietUntilMs, this.now() + COOLDOWN_MS[Math.min(this.notes, COOLDOWN_MS.length - 1)]);
		this.notes++;
		return neededNote(this.worker, request, steps, sign, added);
	}
}
