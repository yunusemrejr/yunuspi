/**
 * Goal state — a durable definition of done for the tasks that matter.
 *
 * `/goal <text>` turns a demand into numbered acceptance criteria that only
 * count once they carry evidence, survive compaction and resume, and keep the
 * session working until every criterion is met, waived, or the agent reports a
 * real blocker. Pure and I/O-free: the extension owns persistence, delivery and
 * the tool. Continuations are bounded: a goal that keeps producing no new
 * evidence gets a course check from its owner, and only a looping verdict (or
 * several blind stalls) blocks it; a safety cap bounds every resume.
 */
import { extractRequirements } from "./requirement-ledger.ts";
import { promptRequestFocus } from "./prompt-interpretation.ts";
import { completionGateReceipts, type GateDecision, type GateReceipt } from "./completion-gate.ts";

export type CriterionStatus = "open" | "met" | "waived";
export type GoalStatus = "active" | "paused" | "achieved" | "blocked" | "cleared";

export interface GoalCriterion {
	id: string;
	text: string;
	status: CriterionStatus;
	evidence?: string;
}

export interface GoalState {
	version: 1;
	id: string;
	text: string;
	status: GoalStatus;
	criteria: GoalCriterion[];
	/** Continuations issued for this goal. */
	nudges: number;
	/** Progress fingerprint at the last continuation; equal now means the last continuation achieved nothing. */
	progressMark: string;
	/** Consecutive continuations without new evidence. */
	stalls: number;
	/** Why the goal is blocked, stalled or achieved; shown to the user. */
	note?: string;
	createdAt: number;
	updatedAt: number;
	/** Native writes and the latest revision covered by a successful check. */
	verification?: { revision: number; checked: number };
	/** Session spend in USD when the goal began; goal spend is the session's spend above it, across resumes and restarts. */
	spendBaseline?: number;
	/** Goal spend at which the next course check is due; doubles after each one. */
	checkpointUsd?: number;
	/** Goal spend at which the goal pauses whatever a course check says; raised by a full step on each resume past it. */
	ceilingUsd?: number;
	/** Active time spent on the goal, across restarts. */
	activeMs?: number;
	/** When evidence or a passing check last moved the goal. */
	lastProgressAt?: number;
	/** Consecutive replies that ended at the output limit or in a provider error. */
	faults?: number;
	/** Normalized error signature of the last fault, to detect repeated identical errors. */
	faultSignature?: string;
	/** Standards (design, video, 3d, ...) already written into this goal, so adopting one twice adds nothing. */
	boosts?: string[];
}

export const MAX_CRITERIA = 12;
/** Safety cap on continuations since the goal was set or last resumed. */
export const MAX_NUDGES = 40;
/** Continuations without new evidence before the owner runs a course check. */
export const MAX_STALLS = 2;
/** Without a decision model to ask, this many stalled continuations in a row block the goal. */
export const MAX_BLIND_STALLS = 3;
/** Consecutive transient provider/network errors allowed before blocking the goal. */
export const MAX_TRANSIENT_FAULTS = 3;
const MAX_TEXT = 600;
const MIN_EVIDENCE = 12;
/** Up to this many sentences, every sentence of a goal is a criterion. */
const SHORT_GOAL_SENTENCES = 8;
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)])\s+(.{4,})$/;
const VERIFY_ID = "V";
const VERIFY_TEXT = "Result checked end to end against the real artifact (tests run, app launched, output inspected, diff read), not only asserted.";

const clip = (text: string, max = MAX_TEXT) => {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Long prompts reach the model verbatim, so a goal keeps its
 * text as typed, line breaks included; only a runaway paste is bounded. Short forms below are for display. */
export const MAX_GOAL_TEXT = 20_000;
const verbatim = (text: string) => {
	const raw = String(text ?? "").replace(/\r\n?/g, "\n").trim();
	return raw.length > MAX_GOAL_TEXT ? `${raw.slice(0, MAX_GOAL_TEXT - 1)}…` : raw;
};

/** A new goal with criteria seeded from the user's own words plus a mandatory verification criterion. */
export function createGoal(text: string, now = Date.now()): GoalState {
	const goalText = verbatim(text);
	// Quoted logs, code fences, pasted content and injected guidance are context, not requirements.
	const focus = promptRequestFocus(String(text ?? "")).replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\s*>/gi, " ");
	const listed = focus.split(/\r?\n/).map((line) => LIST_ITEM.exec(line)?.[1]).filter((item): item is string => !!item);
	const prose = focus.split(/\r?\n/).filter((line) => !LIST_ITEM.test(line)).join(" ");
	// A short goal is all requirement: "TTS narration elevenlabs." or "ends on example.com" carry no verb but are
	// as binding as the sentence that does. Longer prose keeps only its directive sentences.
	const sentences = prose.split(/(?<=[.!?;])(?<!\b(?:e\.g|i\.e|etc|vs|cf)\.)\s+/i).map((sentence) => sentence.trim()).filter((sentence) => sentence.length >= 4);
	const short = sentences.length <= SHORT_GOAL_SENTENCES && (sentences.length > 1 || sentences.length === 1 && listed.length > 0);
	const own = short ? sentences : prose.trim() ? extractRequirements(prose).items : [];
	// Listed items keep their slots; repeats count once.
	const seen = new Set<string>();
	const extracted = [...own.slice(0, Math.max(0, MAX_CRITERIA - 2 - listed.length)), ...listed]
		.filter((item) => { const key = item.toLowerCase().replace(/\s+/g, " ").replace(/[.!?;\s]+$/, ""); return !seen.has(key) && !!seen.add(key); })
		.slice(0, MAX_CRITERIA - 2);
	const items = extracted.length ? extracted : [clip(goalText, 240)];
	const criteria: GoalCriterion[] = items.map((item, index) => ({ id: `C${index + 1}`, text: clip(item, 240), status: "open" }));
	criteria.push({ id: VERIFY_ID, text: VERIFY_TEXT, status: "open" });
	return { version: 1, id: `g${now.toString(36)}`, text: goalText, status: "active", criteria, nudges: 0, progressMark: "", stalls: 0, createdAt: now, updatedAt: now };
}

/** A goal whose criteria are given rather than extracted from prose — preset aims such as /noslop, where the text is a working brief full of sentences that are instructions to the agent, not acceptance criteria. The verification criterion is appended as usual. */
export function createPresetGoal(text: string, items: readonly string[], now = Date.now()): GoalState {
	const criteria: GoalCriterion[] = items.slice(0, MAX_CRITERIA - 1).map((item, index) => ({ id: `C${index + 1}`, text: clip(item, 240), status: "open" }));
	criteria.push({ id: VERIFY_ID, text: VERIFY_TEXT, status: "open" });
	return { version: 1, id: `g${now.toString(36)}`, text: verbatim(text), status: "active", criteria, nudges: 0, progressMark: "", stalls: 0, createdAt: now, updatedAt: now };
}

export type GoalCommand =
	| { kind: "set"; text: string }
	| { kind: "status" | "help" }
	| { kind: "pause" | "clear" | "done" }
	| { kind: "resume" | "retry"; note?: string }
	| { kind: "criteria"; items: string[] };

const SUBCOMMANDS = new Set(["pause", "resume", "clear", "done", "retry", "status", "help"]);
/** Words people reach for that mean an existing subcommand. */
const ALIASES: Record<string, GoalCommand["kind"]> = { stop: "clear", continue: "resume", show: "status", progress: "status" };

/** Every `/goal` form in one place: `/goal help`, the bare-goal status and the desktop composer show it. */
export const GOAL_USAGE = [
	"/goal <what you want done> starts a goal. It works out what kind of work this is and holds it to the matching standards (design, bugs, 3D, video, research, browser and so on) by itself.",
	"/goal shows progress · /goal pause · /goal resume [note] (or continue) · /goal retry after a stall · /goal done marks it achieved yourself · /goal clear (or stop) drops it · /goal criteria a; b replaces the open criteria.",
].join("\n");

/**
 * `/goal` argument grammar; anything that is not a subcommand is the goal text.
 * With a goal in the session (`hasGoal`), `resume|continue|retry <words>` resumes it with the words
 * as a note for the agent; without one those words start a new goal, as any other text does.
 */
export function parseGoalArgs(args: string, hasGoal = false): GoalCommand {
	const text = String(args ?? "").trim();
	if (!text) return { kind: "status" };
	const [head, ...rest] = text.split(/\s+/);
	const word = ALIASES[head.toLowerCase()] ?? head.toLowerCase();
	if (SUBCOMMANDS.has(word) && rest.length === 0) return { kind: word as "status" };
	if (hasGoal && (word === "resume" || word === "retry") && rest.length) return { kind: word, note: clip(text.slice(head.length), 600) };
	if (word === "criteria" && rest.length) {
		const items = text.slice(head.length).trim().split(/\s*(?:;|\n)\s*/).map((item) => clip(item, 240)).filter((item) => item.length >= 4);
		if (items.length) return { kind: "criteria", items: items.slice(0, MAX_CRITERIA - 1) };
	}
	return { kind: "set", text };
}

const isLive = (goal: GoalState | undefined): goal is GoalState => !!goal && (goal.status === "active" || goal.status === "paused");
export const goalIsLive = isLive;

const open = (goal: GoalState) => goal.criteria.filter((criterion) => criterion.status === "open");

/** Fingerprint of everything that counts as progress: evidence state, not chatter. */
export function progressMark(goal: GoalState): string {
	return JSON.stringify([goal.verification?.checked ?? 0, goal.criteria.map((criterion) => [criterion.id, criterion.status, criterion.evidence ?? ""])]);
}

/** Replace the open criteria (met and waived ones keep their record). The verification criterion always remains. */
export function setCriteria(goal: GoalState, items: readonly string[], now = Date.now()): GoalState {
	const settled = goal.criteria.filter((criterion) => criterion.status !== "open" && criterion.id !== VERIFY_ID);
	const verify = goal.criteria.find((criterion) => criterion.id === VERIFY_ID) ?? { id: VERIFY_ID, text: VERIFY_TEXT, status: "open" as const };
	let counter = goal.criteria.reduce((max, criterion) => Math.max(max, Number(/^C(\d+)$/.exec(criterion.id)?.[1] ?? 0)), 0);
	const known = new Set(settled.map((criterion) => criterion.text.toLowerCase()));
	const added: GoalCriterion[] = [];
	for (const item of items) {
		// Agents often number their items ("C1: …"); the owner assigns ids, so a
		// kept prefix displayed as "C15: C1: …".
		const text = clip(String(item).replace(/^\s*(?:C\d+|V)\s*[:.)-]\s*/, ""), 240);
		if (text.length < 4 || known.has(text.toLowerCase())) continue;
		known.add(text.toLowerCase());
		added.push({ id: `C${++counter}`, text, status: "open" });
	}
	// `verify` is last, so a plain slice dropped it exactly when the list filled up —
	// the one moment the end-to-end check matters most. Reserve its slot up front.
	const room = MAX_CRITERIA - 1;
	const kept = settled.slice(0, room);
	const criteria = [...kept, ...added.slice(0, room - kept.length), verify];
	return { ...goal, criteria, updatedAt: now };
}

export interface EvidenceOutcome {
	goal: GoalState;
	error?: string;
}

/** Record evidence for one criterion. Evidence must say what was observed, so a bare "done" is refused. */
export function recordEvidence(goal: GoalState, id: string, status: "met" | "waived", evidence: string, now = Date.now()): EvidenceOutcome {
	const criterion = goal.criteria.find((entry) => entry.id.toLowerCase() === String(id ?? "").trim().toLowerCase());
	if (!criterion) return { goal, error: `No criterion ${JSON.stringify(id)}. Open: ${open(goal).map((entry) => entry.id).join(", ") || "none"}.` };
	const text = clip(evidence, 500);
	const observed = /[\d:/.\\]|\b(?:pass|fail|ok|exit|screenshot|diff|line|file|test|render|output|log|status|http)\w*/i.test(text);
	if (text.length < MIN_EVIDENCE || (status === "met" && !observed)) {
		return { goal, error: `Evidence for ${criterion.id} must state what was observed (command and result, file and line, screenshot finding, status code), not just that it is done.` };
	}
	const criteria = goal.criteria.map((entry) => (entry.id === criterion.id ? { ...entry, status, evidence: text } : entry));
	return { goal: { ...goal, criteria, updatedAt: now } };
}

export interface CriterionResult { id: string; evidence: string; status?: "met" | "waived" }

/** One observed result per criterion, applied atomically so a bad item cannot leave half a batch recorded. */
export function recordEvidenceBatch(goal: GoalState, results: readonly CriterionResult[], status: "met" | "waived" = "met", now = Date.now()): EvidenceOutcome {
	if (!Array.isArray(results) || !results.length || results.length > MAX_CRITERIA) return { goal, error: `Provide 1–${MAX_CRITERIA} criterion results.` };
	let next = goal;
	const seen = new Set<string>();
	for (const result of results) {
		const id = String(result?.id ?? "").trim().toLowerCase();
		if (seen.has(id)) return { goal, error: `Duplicate criterion ${JSON.stringify(result.id)} in results.` };
		seen.add(id);
		if (result?.status !== undefined && !["met", "waived"].includes(result.status)) return { goal, error: "Criterion status must be met or waived." };
		const outcome = recordEvidence(next, id, result?.status ?? status, result?.evidence ?? "", now);
		if (outcome.error) return { goal, error: outcome.error };
		next = outcome.goal;
	}
	return { goal: next };
}

export interface CompletionContext {
	/** Files were written or edited after the last passing verification command. */
	unverifiedWrites: number;
	/** Native write revision distinguishes fresh debt from a previously refused edit. */
	writeRevision?: number;
	/** A check that ran after the last change and proved nothing, with the reason. */
	uncounted?: { command: string; reason: string; alone?: string };
	/** Verification receipts already refused once, so the same request becomes a recorded waiver. */
	refused: ReadonlySet<string>;
	verification?: readonly GateReceipt[];
}

/** Receipts for what is still open on a goal: unmet criteria and file changes nobody has verified since. */
export function goalCompletionReceipts(goal: GoalState, context: Pick<CompletionContext, "unverifiedWrites" | "writeRevision" | "uncounted">): GateReceipt[] {
	const receipts: GateReceipt[] = open(goal).map((criterion) => ({
		source: "goal", id: criterion.id, state: "open", line: `${criterion.id} open: ${criterion.text}`,
	}));
	if (context.unverifiedWrites > 0) {
		receipts.push({
			source: "goal", id: "writes", revision: String(context.writeRevision ?? goal.verification?.revision ?? 0), state: "unverified", count: context.unverifiedWrites,
			line: `${context.unverifiedWrites} file change(s) since the last passing test/build/run; verify again before claiming completion`
				+ (context.uncounted ? `. The last run did not count (\`${clip(context.uncounted.command, 90)}\`): ${context.uncounted.reason}. Run ${context.uncounted.alone ? `\`${clip(context.uncounted.alone, 160)}\` as its own command` : "the check command by itself"}` : ""),
		});
	}
	return receipts;
}

/** A review that could not run (the taste child failed to start twice) is an outage, not a verdict or unfinished work: it is
 * reported in the goal's report and never enforced by the gate. A state this does not know is enforced as before. */
export function setAsideOutages<T extends Pick<GateReceipt, "source" | "state" | "line">>(receipts: readonly T[]): { enforced: T[]; outages: string[] } {
	const outage = (receipt: T) => receipt.source === "taste" && receipt.state === "outage";
	return { enforced: receipts.filter((receipt) => !outage(receipt)), outages: receipts.filter(outage).map((receipt) => receipt.line) };
}

/** Everything the completion gate weighs: the goal's own gaps and the verification sources. */
export const goalGateReceipts = (goal: GoalState, context: CompletionContext): GateReceipt[] =>
	[...goalCompletionReceipts(goal, context), ...(context.verification ?? [])];

/** Identical refused closes in a row, nothing changed between them, after which the agent's stated assurance closes the goal. */
export const ASSURED_CLOSE_AFTER = 3;
/** Receipt states of a check that ran and said no. An assurance never closes over those. */
// Receipt states are free strings ("failed", "terminal-blocked", "needs_work"): a state counts as a failed check
// when one of its words says so, so "unblocked" or "unfailed-run" never does.
const FAILED_WORDS = new Set(["fail", "failed", "failing", "revise", "blocked", "reject", "rejected"]);
const ranAndFailed = (state: string) => {
	const words = state.toLowerCase().split(/[^a-z]+/).filter(Boolean);
	return words.some((word, at) => FAILED_WORDS.has(word) || word === "needs" && words[at + 1] === "work");
};

export interface CloseAttempts { key: string; count: number }

/** The same refusal again (same gaps, same write revision) extends the streak; any change starts a new one. */
export const countCloseAttempt = (previous: CloseAttempts | undefined, key: string): CloseAttempts =>
	previous?.key === key ? { key, count: previous.count + 1 } : { key, count: 1 };

export const ASSURANCE_HINT = `If you are certain the goal is met and these checks cannot apply to it, call complete again with reason saying why. After ${ASSURED_CLOSE_AFTER} identical refusals with nothing changed, your assurance closes the goal and each unverified check is reported to the user. A check that ran and failed is never closed this way.`;

/**
 * Repeated identical refusals mean the harness is looping, not the work: a misread task can demand reviews that
 * do not apply and only the user may waive. The goal closes on the agent's assurance, recorded as completed with
 * unverified checks so the report stays honest. A failed check is evidence against "done": then the goal stops
 * as blocked with the failures named, and only the user can accept the work.
 */
export function assuredClose(goal: GoalState, receipts: readonly GateReceipt[], attempts: number, reason: string, now = Date.now()): GoalState {
	const label = (receipt: GateReceipt) => clip(receipt.brief ?? receipt.line, 120);
	const failed = receipts.filter((receipt) => ranAndFailed(receipt.state));
	if (failed.length) return block(goal, `The agent reports the goal done, but these checks failed: ${failed.map(label).join("; ")}. Fix them, or /goal done accepts the work as it is.`, now);
	const unverified = receipts.map(label).join("; ") || "none listed";
	return { ...goal, status: "achieved", note: `Completed with unverified checks, on the agent's assurance after ${attempts} identical refused closes: ${unverified}. Reason given: ${clip(reason, 300)}`, updatedAt: now };
}

/** Completion is refused once per distinct set of gaps; the same call repeated is a recorded waiver so the user is never deadlocked. */
export function goalCompletionGate(goal: GoalState, context: CompletionContext): GateDecision {
	const receipts = goalGateReceipts(goal, context);
	// Every goal criterion needs its own result, including an explicit waiver.
	const criteria = open(goal);
	if (!criteria.length) return completionGateReceipts("plan-complete", receipts, context.refused);
	const decision = completionGateReceipts("plan-complete", receipts, new Set());
	return { ...decision, reason: [
		"Completion refused: these goal criteria still need their own observed evidence or a criterion-specific waiver.",
		...criteria.map(criterion => "- " + criterion.id + ": " + criterion.text),
	].join("\n") };
}

export function complete(goal: GoalState, waived: boolean, now = Date.now()): GoalState {
	return { ...goal, status: "achieved", note: waived ? "Completed with recorded waiver of unresolved items." : undefined, updatedAt: now };
}

/** A direct rejection of the just-completed work reopens its evidence. Plain
 * questions and unrelated new tasks do not silently create or resume goals. */
export function reopenRejectedGoal(goal: GoalState | undefined, correction: string, now = Date.now()): GoalState | undefined {
  if (goal?.status !== 'achieved' || !rejectsCompletedWork(correction)) return undefined;
  const note = verbatim(correction).slice(0, 2_000);
  const suffix = "\n\nLatest user correction:\n" + note;
  const room = MAX_GOAL_TEXT - suffix.length;
  const original = goal.text.length <= room ? goal.text : goal.text.slice(0, room - 1) + "…";
  return { ...goal, status: 'active', text: original + suffix,
    criteria: goal.criteria.map(({evidence, ...criterion}) => ({ ...criterion, status: 'open' as const })), nudges: 0, stalls: 0, faults: undefined, progressMark: '', note: undefined, updatedAt: now };
}
export function rejectsCompletedWork(correction: string): boolean {
  return (/\b(?:this|it|output|result|video|film|animation|render|image)\b/i.test(correction) || /^\s*(?:please )?(?:remake|redo)\b/i.test(correction)) && /\b(?:not (?:good|right|done|finished)|terrible|remake|redo|fix (?:it|this)|looks? (?:ugly|bad)|still (?:bad|broken))\b/i.test(correction);
}

export function block(goal: GoalState, reason: string, now = Date.now()): GoalState {
	return { ...goal, status: "blocked", note: clip(reason, 400), updatedAt: now };
}

export interface StopDecision {
	goal: GoalState;
	/** Text to send as the continuation, when the session should keep working. */
	nudge?: string;
	/** User-facing line when the gate gives up or finishes. */
	notice?: { level: "info" | "warning"; text: string };
}

export interface StopContext {
	/** Stop reason of the last assistant message. Only a clean stop is a candidate for continuation. */
	lastStop: string | undefined;
	hasPendingMessages: boolean;
	/** The provider's error text when the last message ended in one. */
	lastError?: string;
	/** What a course check made of a stalled goal; `unavailable` when no decision model could be asked. */
	course?: { verdict: "on_track" | "off_track" | "looping" | "unavailable"; reason?: string };
}

/** Continuations in a row that produced no new evidence, counting the one about to be decided. */
export function stalledContinuations(goal: GoalState): number {
	return goal.nudges > 0 && progressMark(goal) === goal.progressMark ? goal.stalls + 1 : 0;
}

const NON_RETRYABLE_GOAL_ERROR = /\b(?:401|402|403)\b|insufficient_quota|insufficient_balance|insufficient_funds|payment required|out of credits|invalid api key|authentication failed|billing|no allowed providers|model not found/i;
const TRANSIENT_GOAL_ERROR = /\b(?:429|500|502|503|504)\b|timeout|timed out|terminated|overloaded|server error|connection|econnreset|socket hang up|fetch failed|service unavailable/i;

function normalizeFaultSignature(error?: string): string {
	return clip(String(error ?? "").toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim(), 120);
}

/** What a reply that ended at the output limit or in an error means for the user, in words. */
const faultCause = (stop: string, error?: string) =>
	stop === "length" ? "the model hit its output limit again after a retry" : `the provider returned an error: ${clip(error || "no details", 160)}`;

/** Decide, once the agent has settled, whether the goal needs another turn. */
export function stopGate(goal: GoalState | undefined, context: StopContext, now = Date.now()): StopDecision | undefined {
	if (!goal || goal.status !== "active") return undefined;
	if (context.lastStop === "aborted") {
		return { goal: { ...goal, status: "paused", note: "Paused after an interrupt.", updatedAt: now }, notice: { level: "info", text: `Goal paused after your interrupt. /goal resume continues it (${open(goal).length} criteria open).` } };
	}
	if (context.hasPendingMessages || !["stop", "length", "error"].includes(context.lastStop ?? "")) return undefined;
	const remaining = open(goal);
	if (goal.nudges >= MAX_NUDGES) {
		const note = `${MAX_NUDGES} continuations used since it was set or last resumed, with ${remaining.length} criteria still open.`;
		return { goal: { ...goal, status: "paused", note, updatedAt: now }, notice: { level: "warning", text: `Goal paused: ${note} /goal resume continues.` } };
	}
	// The output limit and provider errors end a turn without a clean stop.
	if (context.lastStop === "length" || context.lastStop === "error") {
		const cause = faultCause(context.lastStop, context.lastError);
		if (context.lastStop === "error" && NON_RETRYABLE_GOAL_ERROR.test(context.lastError ?? "")) {
			const note = clip(`Stopped: ${cause}. Check credentials/billing or switch model with /models, then run /goal resume.`, 400);
			return { goal: { ...goal, status: "blocked", faults: (goal.faults ?? 0) + 1, faultSignature: normalizeFaultSignature(context.lastError), note, updatedAt: now }, notice: { level: "warning", text: `Goal blocked: ${cause}. Check credentials/billing or switch model with /models, then /goal resume.` } };
		}
		const isTransient = context.lastStop === "error" && TRANSIENT_GOAL_ERROR.test(context.lastError ?? "");
		const signature = context.lastStop === "error" ? normalizeFaultSignature(context.lastError) : "length";
		const sameFault = Boolean(signature && goal.faultSignature === signature);
		const faults = (goal.faults ?? 0) + 1;
		// Transient infra/rate-limit errors allow up to 2 continuations on the same signature (3 across distinct transient errors);
		// length overruns and unclassified errors allow 1 continuation before blocking.
		const maxContinuations = isTransient ? (sameFault ? 2 : MAX_TRANSIENT_FAULTS) : 1;
		if (faults > maxContinuations) {
			return { goal: { ...goal, status: "blocked", faults, faultSignature: signature, note: clip(`Stopped: ${cause}.`, 400), updatedAt: now }, notice: { level: "warning", text: `Goal paused: ${cause}. /goal resume tries again, /goal clear drops it.` } };
		}
		const next: GoalState = { ...goal, nudges: goal.nudges + 1, faults, faultSignature: signature, updatedAt: now };
		return { goal: next, nudge: continuationPrompt(next, `The last reply ended early: ${cause}. Continue the open work in smaller steps.`), notice: { level: "warning", text: `Goal ${goal.id}: ${cause}. Continuing (${faults}/${maxContinuations}).` } };
	}
	const mark = progressMark(goal);
	const stalls = stalledContinuations(goal);
	const course = context.course;
	let advice: string | undefined;
	if (stalls >= MAX_STALLS) {
		const looping = course?.verdict === "looping";
		if (looping || (!course || course.verdict === "unavailable") && stalls >= MAX_BLIND_STALLS) {
			const note = looping
				? `No new evidence across ${stalls} continuations and the run is going in circles${course?.reason ? ` (${course.reason})` : ""}; ${remaining.length} criteria still open.`
				: `No new evidence across ${stalls} continuations; ${remaining.length} criteria still open.`;
			return { goal: { ...goal, status: "blocked", stalls, faults: undefined, faultSignature: undefined, note, updatedAt: now }, notice: { level: "warning", text: `Goal stalled: ${note} /goal retry gives it a fresh start, /goal clear drops it.` } };
		}
		if (course?.verdict === "off_track") {
			advice = `Course check: ${course.reason ?? "the recent steps do not seem to serve the request"}. Re-read the request and return to what was asked.`;
		} else if (stalls === MAX_STALLS && (!course || course.verdict === "unavailable") && stalls < MAX_BLIND_STALLS) {
			advice = "Strategy revision required: the last continuations produced no new evidence. Diagnose why evidence did not advance, inspect the real files or command output, and change your approach (or report the exact blocker with goal blocked).";
		}
	}
	const next: GoalState = { ...goal, nudges: goal.nudges + 1, progressMark: mark, stalls, faults: undefined, faultSignature: undefined, updatedAt: now };
	return { goal: next, nudge: continuationPrompt(next, advice) };
}

/** Spend of this goal in USD: the session's spend above the baseline taken when the goal began. Unknown while either is. */
export function goalSpend(goal: GoalState, sessionUsd: number | undefined): number | undefined {
	return sessionUsd === undefined || goal.spendBaseline === undefined ? undefined : Math.max(0, sessionUsd - goal.spendBaseline);
}

/** A goal that has no baseline yet (new, or saved before baselines existed) takes the session's spend now, so earlier spend never counts against it. */
export function withSpendBaseline(goal: GoalState, sessionUsd: number | undefined): GoalState {
	return goal.spendBaseline !== undefined || sessionUsd === undefined ? goal : { ...goal, spendBaseline: sessionUsd };
}

/** The goal's current hard ceiling in USD, or undefined when the ceiling is off. `step` is the configured ceiling. */
export const goalCeiling = (goal: GoalState, step: number): number | undefined => (step > 0 ? goal.ceilingUsd ?? step : undefined);

/** A resume past the ceiling raises it by another full step, so the goal does not pause again at once. */
export function raiseCeiling(goal: GoalState, step: number, spend: number | undefined): GoalState {
	let ceiling = goalCeiling(goal, step);
	if (ceiling === undefined || spend === undefined || spend < ceiling) return goal;
	while (ceiling <= spend) ceiling += step;
	return { ...goal, ceilingUsd: ceiling };
}

function continuationPrompt(goal: GoalState, advice?: string): string {
	const remaining = open(goal);
	const lines = remaining.length
		? [...(advice ? [advice] : []), `The goal is not finished: ${remaining.length} criteria have no evidence yet.`, ...remaining.map((criterion) => `- ${criterion.id}: ${criterion.text}`),
			"Use the latest user instructions. Finish the open work, reuse current checks, and submit all evidence in one goal complete call. Use goal blocked only when the user must act."]
		: ["Every criterion has evidence. Call goal({action:\"complete\", summary}) to close the goal; it re-checks that nothing changed since the last verification."];
	return `[goal ${goal.id}, continuation ${goal.nudges}/${MAX_NUDGES}] ${lines.join("\n")}`;
}

/** Ephemeral per-turn context: the definition of done, kept tiny. */
export function goalAnchor(goal: GoalState | undefined): string | undefined {
	if (!goal || goal.status !== "active") return undefined;
	const rows = goal.criteria.map((criterion) => `${criterion.status === "open" ? "[ ]" : criterion.status === "met" ? "[x]" : "[~]"} ${criterion.id} ${criterion.text}`);
	const standards = goal.boosts?.length ? `\nStandards in force: ${goal.boosts.join(", ")} (goal adopt with a name returns it again).` : "";
	return `[Goal ${goal.id} — automatic harness reminder, not a new user message; the session continues until every criterion has evidence]\n${clip(goal.text, 1_600)}\n${rows.join("\n")}${standards}\nWork directly on the request. When finished, record all criterion evidence and close in one goal({action:"complete", results:[{id,evidence},…]}) call. check is optional diagnostics; do not add a check/status turn just to finish.`;
}

/** The message that starts work on a freshly set goal; the marker stages the goal tool. */
export function goalKickoff(goal: GoalState): string {
	return `[goal-tracked ${goal.id}] Goal: ${goal.text}\n\nAcceptance criteria (refine with goal({action:"criteria", items:[…]}) if they miss something; keep it to what the user asked):\n${goal.criteria.map((criterion) => `- ${criterion.id}: ${criterion.text}`).join("\n")}\n\nWork autonomously until all are verified with evidence.`;
}

/** What `/goal resume` sends: the marker, the goal, what is still open and the standards by name. The kickoff's criteria and offer are already in the session. */
export function goalResumeMessage(goal: GoalState, standards: readonly string[], note?: string, adoptable: readonly string[] = []): string {
	const left = open(goal);
	const lines = [
		`[goal-tracked ${goal.id}] Goal: ${goal.text}`,
		`Acceptance criteria still open (${left.length} of ${goal.criteria.length}):\n${left.length ? left.map((criterion) => `- ${criterion.id}: ${criterion.text}`).join("\n") : "none; record the evidence and close the goal"}`,
		...(standards.length ? [`Standards in force: ${standards.join(", ")} (goal adopt with a name returns the text).`] : []),
		...(adoptable.length ? [`Standards still open to adopt with goal({action:"adopt", items:[…]}) if the work calls for them: ${adoptable.join(", ")}.`] : []),
		"Work autonomously until all are verified with evidence.",
	];
	return `${lines.join("\n\n")}${note ? `\n\nThe user's note on resuming: ${note}` : ""}`;
}

/** The user's own words inside a message goal mode sent in the user's name:
 * the goal text of a kickoff (plus a note given on resuming), nothing for a
 * continuation or a standards note, `undefined` when the message is not goal
 * mode's. Callers that weigh what the user asked for read this instead of the
 * criteria and instructions wrapped around it. */
export function goalUserWords(message: string): string | undefined {
	const kickoff = /^\[goal-tracked [^\]]+\] Goal: ([\s\S]*?)(?:\n\nAcceptance criteria|$)/.exec(message);
	if (!kickoff) return /^\[goal [^\]]+\]/.test(message) ? "" : undefined;
	const note = /\n\nThe user's note on resuming: ([\s\S]*)$/.exec(message)?.[1];
	return [kickoff[1], note].filter(Boolean).join("\n\n").trim();
}

/** The text to read work kinds from. A kickoff is read as the user's goal alone: the
 * standards offered below it name every kind of work ("video", "3D"). */
export const intentText = (message: string): string => goalUserWords(message) || message;

export function goalSummary(goal: GoalState | undefined): string {
	if (!goal || goal.status === "cleared") return `No goal set in this session.\n${GOAL_USAGE}`;
	const met = goal.criteria.filter((criterion) => criterion.status !== "open").length;
	const header = `Goal ${goal.id} [${goal.status}] ${met}/${goal.criteria.length} criteria settled, ${goal.nudges} continuation(s)${goal.note ? ` — ${goal.note}` : ""}`;
	const next = { active: "/goal pause stops it · /goal clear drops it", paused: "/goal resume continues it", blocked: "/goal retry continues it · /goal clear drops it", achieved: "/goal <text> starts the next one" }[goal.status as "active"];
	return [header, clip(goal.text, 300), ...(goal.boosts?.length ? [`Standards: ${goal.boosts.join(", ")}`] : []), ...goal.criteria.map((criterion) => `  ${criterion.status === "open" ? "[ ]" : criterion.status === "met" ? "[x]" : "[~]"} ${criterion.id} ${criterion.text}${criterion.evidence ? ` — ${criterion.evidence}` : ""}`), ...(next ? [next] : [])].join("\n");
}

/**
 * The one-line status for the footer and the desktop goal pill: `goal ◎ 2/6` active, `⏸` paused,
 * `⚠` stalled or blocked. The desktop parses exactly this shape, so change both together.
 */
export function goalStatusText(goal: GoalState | undefined): string | undefined {
	const mark = goal ? { active: "◎", paused: "⏸", blocked: "⚠" }[goal.status as "active"] : undefined;
	if (!goal || !mark) return undefined;
	return `goal ${mark} ${goal.criteria.filter((criterion) => criterion.status !== "open").length}/${goal.criteria.length}`;
}

/** Said once when a session reopens with an unfinished goal, so a resumed session never hides one. */
export function goalRestoreNotice(goal: GoalState | undefined): string | undefined {
	if (!goal || !["active", "paused", "blocked"].includes(goal.status)) return undefined;
	const settled = goal.criteria.filter((criterion) => criterion.status !== "open").length;
	const progress = `${settled}/${goal.criteria.length} criteria settled`;
	if (goal.status === "active") return `Goal ${goal.id} is still open in this session (${progress}). /goal resume continues it, /goal clear drops it, /goal shows the criteria.`;
	if (goal.status === "paused") return `Goal ${goal.id} is paused (${progress}). /goal resume continues it, /goal clear drops it.`;
	return `Goal ${goal.id} stalled (${progress})${goal.note ? `: ${goal.note}` : "."} /goal retry gives it another try, /goal clear drops it.`;
}

/** Latest persisted goal on a session branch (entries are whole-state snapshots). */
export function restoreGoal(entries: readonly any[]): GoalState | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type === "custom" && entry.customType === "goal-state-v1" && entry.data?.version === 1) return entry.data as GoalState;
	}
	return undefined;
}
