/**
 * Course check — the harness asks "are we still on the request?" instead of ordering a wrap-up.
 *
 * A run or a goal reaches a checkpoint (spend that doubles, active minutes that repeat) or shows a
 * spiral (tool errors in a row, the same call failing again, money spent with no verified progress).
 * The decision model then gets a small digest and answers on_track, off_track or looping:
 *   on_track   nothing enters the transcript; the user sees one line;
 *   off_track  one advisory steer that points back at the request;
 *   looping    a goal pauses, a plain run is steered once to change approach.
 * No decision model, a timeout or an error means on_track and says so. The owners (goal.ts for a
 * goal, session-facts.ts for a plain run) apply the verdict; this module holds the facts, the
 * triggers, the judgment and every text the user reads.
 */
import { createHash } from "node:crypto";
import { askEffortJudge } from "./effort-judge.ts";
import { askTypedDecision } from "./micro-intelligence/jev-decisions.ts";
import type { JudgeFn } from "./micro-intelligence/review.ts";
import type { RunBudget } from "./team.ts";

export type CourseVerdict = "on_track" | "off_track" | "looping";

export const COURSE_JUDGE_TIMEOUT_MS = 3000;
/** Consecutive tool errors that call for an early check. */
export const SPIRAL_ERRORS = 5;
/** The same call failing this often calls for one. */
export const SPIRAL_REPEATS = 3;
/** An early check waits for this many tool results since the last one. */
export const SPIRAL_SPACING = 10;
/** Spend since the last verified progress that calls for one; doubles after each check it caused. */
export const SPIRAL_USD = 2;
const DIGEST_CALLS = 12;
const DIGEST_CHARS = 2500;
const WRITE_TOOLS = new Set(["write", "edit"]);

export interface CourseCall { name: string; args: string; ok: boolean }

export interface CourseFacts {
	/** Criteria that gained evidence, from the owner. */
	evidence: number;
	/** Passing checks on a newer write revision, from the owner. */
	checks: number;
	/** Distinct files written or edited. */
	files: number;
	errorStreak: number;
	/** The most repeated failing call, when it failed at least twice. */
	repeated?: { call: string; count: number };
	/** Tool results since the last verified progress. */
	sinceProgress: number;
}

const clip = (text: string, max: number): string => {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** A short, readable picture of a call's arguments: the command, path or pattern it was about. */
export function summarizeArgs(input: unknown, max = 70): string {
	if (!input || typeof input !== "object") return "";
	const record = input as Record<string, unknown>;
	for (const key of ["command", "path", "file", "pattern", "query", "url", "action", "name"]) {
		if (typeof record[key] === "string" && record[key]) return clip(record[key] as string, max);
	}
	const first = Object.values(record).find((value) => typeof value === "string" && value);
	return typeof first === "string" ? clip(first, max) : "";
}

/** Which files a write or edit call touched. */
function writtenPaths(name: string, input: any): string[] {
	if (!WRITE_TOOLS.has(name) || !input || typeof input !== "object") return [];
	const paths = [input.path, ...(Array.isArray(input.files) ? input.files : []), ...(Array.isArray(input.edits) ? input.edits.map((edit: any) => edit?.path) : [])];
	return paths.filter((path): path is string => typeof path === "string" && path !== "");
}

/** What the run has done lately, kept only as far as a course check needs it. */
export class CourseWatch {
	private calls: CourseCall[] = [];
	private failures = new Map<string, { count: number; label: string }>();
	private files = new Set<string>();
	private errorBase = 0;
	private sinceCheck = Number.POSITIVE_INFINITY;
	private sinceProgress = 0;
	private progressUsd: number | undefined;
	private spendTrigger = SPIRAL_USD;
	errorStreak = 0;
	evidence = 0;
	checks = 0;

	record(name: string, input: unknown, isError: boolean): void {
		this.calls.push({ name, args: summarizeArgs(input), ok: !isError });
		if (this.calls.length > DIGEST_CALLS) this.calls.shift();
		this.sinceCheck += 1;
		this.sinceProgress += 1;
		const signature = `${name}\u0000${createHash("sha1").update(JSON.stringify(input ?? null)).digest("hex")}`;
		if (isError) {
			this.errorStreak += 1;
			const known = this.failures.get(signature);
			this.failures.set(signature, { count: (known?.count ?? 0) + 1, label: `${name} ${summarizeArgs(input, 50)}`.trim() });
			while (this.failures.size > 40) this.failures.delete(this.failures.keys().next().value!);
		} else {
			this.errorStreak = 0;
			this.errorBase = 0;
			this.failures.delete(signature);
			for (const path of writtenPaths(name, input)) this.files.add(path);
		}
	}

	/** A criterion gained evidence or a check passed on the latest writes: the only progress that counts as strong. */
	progress(kind: "evidence" | "check", usd: number | undefined): void {
		if (kind === "evidence") this.evidence += 1;
		else this.checks += 1;
		this.sinceProgress = 0;
		this.progressUsd = validUsd(usd) ? usd : undefined;
		this.spendTrigger = SPIRAL_USD;
	}

	/** Remember the spend the run started from, so "since the last progress" means something before any progress. */
	begin(usd: number | undefined): void {
		if (!validUsd(this.progressUsd) && validUsd(usd)) this.progressUsd = usd;
	}

	facts(): CourseFacts {
		let repeated: CourseFacts["repeated"];
		for (const { count, label } of this.failures.values()) if (count >= 2 && count > (repeated?.count ?? 0)) repeated = { call: label, count };
		return { evidence: this.evidence, checks: this.checks, files: this.files.size, errorStreak: this.errorStreak, repeated, sinceProgress: this.sinceProgress };
	}

	recentCalls(): CourseCall[] {
		return [...this.calls];
	}

	/** Why an early check is called for now, or undefined. At most one per SPIRAL_SPACING tool results. */
	spiral(usd: number | undefined): { reason: string; spend: boolean } | undefined {
		if (this.sinceCheck < SPIRAL_SPACING) return undefined;
		if (this.errorStreak - this.errorBase >= SPIRAL_ERRORS) return { reason: `${this.errorStreak - this.errorBase} tool errors in a row`, spend: false };
		const repeated = this.facts().repeated;
		if (repeated && repeated.count >= SPIRAL_REPEATS) return { reason: `the same call failed ${repeated.count} times`, spend: false };
		if (validUsd(usd) && validUsd(this.progressUsd) && usd - this.progressUsd >= this.spendTrigger) {
			return { reason: `${money(usd - this.progressUsd)} spent since the last verified progress`, spend: true };
		}
		return undefined;
	}

	/** A check ran: early checks wait for new trouble, and a spend trigger needs twice the money next time, so a run judged on track is not asked again at every small step. Verified progress sets it back to SPIRAL_USD. */
	checked(spend = false): void {
		this.sinceCheck = 0;
		this.errorBase = this.errorStreak;
		this.failures.clear();
		if (spend) this.spendTrigger *= 2;
	}
}

export interface Checkpoint {
	/** Spend (of the scope: the goal, or the run) at which the next course check is due. */
	nextUsd: number;
	/** Active minutes of the scope at which the next one is due. */
	nextMinutes: number;
}

/** First checkpoint of a scope; a limit that is off (0) never comes due. */
export const firstCheckpoint = (limits: Pick<RunBudget, "softMinutes" | "softUsd">): Checkpoint => ({
	nextUsd: limits.softUsd > 0 ? limits.softUsd : Number.POSITIVE_INFINITY,
	nextMinutes: limits.softMinutes > 0 ? limits.softMinutes : Number.POSITIVE_INFINITY,
});

export function checkpointDue(checkpoint: Checkpoint, usd: number | undefined, minutes: number): "spend" | "time" | undefined {
	if (usd !== undefined && usd >= checkpoint.nextUsd) return "spend";
	return minutes >= checkpoint.nextMinutes ? "time" : undefined;
}

/** Spend checkpoints double ($5, $10, $20 ...) so a run that stays on track is asked less and less often; time checkpoints repeat every interval. Both move past where the scope is now, so one check never leaves the next one due at once. */
export function advanceCheckpoint(checkpoint: Checkpoint, limits: Pick<RunBudget, "softMinutes" | "softUsd">, usd: number | undefined, minutes: number): Checkpoint {
	let { nextUsd, nextMinutes } = checkpoint;
	if (usd !== undefined && Number.isFinite(nextUsd)) while (nextUsd <= usd) nextUsd *= 2;
	if (Number.isFinite(nextMinutes) && limits.softMinutes > 0) while (nextMinutes <= minutes) nextMinutes += limits.softMinutes;
	return { nextUsd, nextMinutes };
}

export interface CourseInput {
	request: string;
	openCriteria: readonly string[];
	calls: readonly CourseCall[];
	usd: number | undefined;
	minutes: number;
	facts: CourseFacts;
	trigger?: string;
}

/** The state the decision model reads, held to about DIGEST_CHARS. */
export function courseDigest(input: CourseInput): Record<string, unknown> {
	const progress = [
		`${input.facts.evidence} criteria settled, ${input.facts.checks} passing checks, ${input.facts.files} files written`,
		`${input.facts.sinceProgress} tool results since the last verified progress`,
		input.facts.errorStreak ? `${input.facts.errorStreak} tool errors in a row` : "",
		input.facts.repeated ? `${input.facts.repeated.call} failed ${input.facts.repeated.count} times` : "",
	].filter(Boolean).join("; ");
	const build = (requestMax: number) => ({
		request: clip(input.request, requestMax),
		openCriteria: input.openCriteria.slice(0, 8).map((text) => clip(text, 100)),
		recentCalls: input.calls.slice(-DIGEST_CALLS).map((call) => clip(`${call.name} ${call.args} ${call.ok ? "ok" : "error"}`, 100)),
		spend: input.usd === undefined ? "unknown" : money(input.usd),
		activeMinutes: Math.round(input.minutes),
		progress,
		...(input.trigger ? { whyNow: input.trigger } : {}),
	});
	let max = 900;
	let digest = build(max);
	while (JSON.stringify(digest).length > DIGEST_CHARS && max > 100) digest = build((max = Math.floor(max / 2)));
	return digest;
}

export interface CourseResult {
	verdict: CourseVerdict;
	/** A plain sentence for the user and, on off_track, for the model. At most 200 characters. */
	reason: string;
	/** False when no decision came back, so the verdict is the fail-open on_track. */
	judged: boolean;
	/** Why no decision came back, in words. */
	missing?: string;
}

const MISSING: ReadonlyArray<[RegExp, string]> = [
	[/timeout|cancel|abort/, "the decision model did not answer in time"],
	[/disabled|no-judge|unavailable|route-blocked|config/, "no decision model is available"],
	[/private-or-large/, "the request was too large or private to send to a decision model"],
];
const missingText = (reason: string | undefined): string => MISSING.find(([pattern]) => pattern.test(reason ?? ""))?.[1] ?? "the decision model gave no clear answer";

/** The facts behind a verdict, in words. The decision model scores; it does not write text. */
export function reasonFor(verdict: CourseVerdict, facts: CourseFacts): string {
	if (verdict === "looping") {
		if (facts.repeated && facts.repeated.count >= 2) return clip(`${facts.repeated.call} failed ${facts.repeated.count} times`, 200);
		if (facts.errorStreak >= 3) return `${facts.errorStreak} tool errors in a row`;
		return `no verified progress in the last ${facts.sinceProgress} tool calls`;
	}
	if (verdict === "off_track") return "the recent steps do not seem to serve the request";
	const done = [facts.evidence && `${facts.evidence} criteria settled`, facts.checks && `${facts.checks} checks passed`, facts.files && `${facts.files} files written`].filter(Boolean);
	return done.length ? done.join(", ") : "the recent steps serve the request";
}

/** The judge for course checks: the same decision-model selection, timeout and privacy gates as effort routing. */
export const courseJudge = (ctx: any, pi: any): JudgeFn => (site, state, questions, options) =>
	askEffortJudge(ctx, site, state, questions, { pi, signal: options?.signal, timeoutMs: COURSE_JUDGE_TIMEOUT_MS });

/** One typed judgment. Never throws; a failed one is on_track and says why. */
export async function runCourseCheck(judge: JudgeFn | undefined, input: CourseInput, signal?: AbortSignal): Promise<CourseResult> {
	const failOpen = (reason: string | undefined): CourseResult => ({ verdict: "on_track", reason: reasonFor("on_track", input.facts), judged: false, missing: missingText(reason) });
	try {
		const deadline = AbortSignal.timeout(COURSE_JUDGE_TIMEOUT_MS + 500);
		const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
		// A judge that ignores its signal must not hold the run: the deadline wins the race.
		const expired = new Promise<never>((_, reject) => stop.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
		const judged = await Promise.race([askTypedDecision("course-check", { state: courseDigest(input) }, { judge, signal: stop }), expired]);
		const verdict = judged.verdict?.course;
		if (!judged.ok || (verdict !== "on_track" && verdict !== "off_track" && verdict !== "looping")) return failOpen(judged.reason);
		return { verdict, reason: reasonFor(verdict, input.facts), judged: true };
	} catch (error) {
		return failOpen(error instanceof Error ? error.message : String(error));
	}
}

const validUsd = (usd: number | undefined): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;

/** Two decimals, four below a cent so a small spend never reads as $0.00. */
export const money = (usd: number): string => `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;

/** "74 min", "3 h 10 min", "2 h". */
export function duration(minutes: number): string {
	const whole = Math.max(0, Math.round(minutes));
	if (whole < 60) return `${whole} min`;
	const rest = whole % 60;
	return rest ? `${Math.floor(whole / 60)} h ${rest} min` : `${Math.floor(whole / 60)} h`;
}

const scope = (usd: number | undefined, minutes: number): string => (usd === undefined ? duration(minutes) : `${money(usd)} / ${duration(minutes)}`);

/** The one UI line for a checkpoint that needed no action. */
export function checkpointNotice(usd: number | undefined, minutes: number, result?: CourseResult): string {
	if (!result) return `Checkpoint at ${scope(usd, minutes)}.`;
	return result.judged ? `Checkpoint at ${scope(usd, minutes)}: on track (${result.reason}).` : `Checkpoint at ${scope(usd, minutes)}: on track (${result.missing}).`;
}

/** The UI line for an off-track verdict. */
export const offTrackNotice = (usd: number | undefined, minutes: number, reason: string): string =>
	`Checkpoint at ${scope(usd, minutes)}: off track (${reason}). The agent was told to return to the request.`;

/** The steer for an off-track run: advice to return to the request, nothing about time or money. */
export const offTrackSteer = (reason: string): string => `[harness] Course check: ${reason}. Re-read the request and return to what was asked.`;

/** The UI line for a plain run that is looping. */
export const loopingNotice = (usd: number | undefined, minutes: number, reason: string): string =>
	`Checkpoint at ${scope(usd, minutes)}: the run looks stuck (${reason}). The agent was told to change approach.`;

/** The steer for a plain run that is looping. */
export const loopingSteer = (reason: string): string => `[harness] Course check: ${reason}. Change your approach, or report the blocker if you cannot make progress.`;

/** A goal paused by a looping verdict. */
export const sanityPauseNotice = (usd: number | undefined, minutes: number, reason: string): string =>
	`Sanity check at ${usd === undefined ? "an unknown spend" : money(usd)} after ${duration(minutes)}: ${reason}. Nothing is lost; /goal resume continues.`;

/** A goal paused at its spend ceiling. */
export const ceilingNotice = (ceiling: number, usd: number, minutes: number, lastProgressMinutes: number | undefined): string =>
	`Goal paused at its ${money(ceiling).replace(/\.00$/, "")} ceiling (${money(usd)} spent, ${duration(minutes)}${lastProgressMinutes === undefined ? "" : `, last progress ${duration(lastProgressMinutes)} ago`}). Nothing is lost; /goal resume continues; set run.hardUsd to change the ceiling.`;
