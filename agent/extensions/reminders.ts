import { messageText, renderHarnessNotice } from "./lib/harness-notice.ts";
import { sessionObservability } from './lib/session-observability.ts';
/**
 * Soft Reminders — todo-list upkeep, context-drift check-in, and reliable
 * user-registered /reminder scheduling.
 *
 * Problem class (user-observed): agents forget their initial briefing, forget
 * to update the todo list as they complete items (list looks unfinished when
 * the work is nearly done), and overthink scope the task never asked for.
 * The user asked for soft, infrequent nudges — not an obsessive loop.
 *
 * 2026-09-02 governor removal: this extension used to gate every injection
 * through the governor broker (decide/consume + budget rationing). The broker
 * is gone — reminders now inject directly, with their own deterministic
 * hysteresis (per-session caps) and the exact per-reminder schedule below.
 *
 * 2026-09-02 caution trigger: fourth automatic reminder. A run that performed
 * mutating actions (write/edit tools, destructive-class bash) arms ONE caution
 * check-in for the NEXT submission — gap/cap/freshness limited like the rest.
 * Signal-driven, not time-based: an untouched session is never nagged.
 *
 * 2026-09-04 idle-wake fix: the mid-run turn_end steer used to fire on ANY
 * turn_end with a due reminder — including the run's FINAL turn (no tool
 * calls). pi's agent loop drains the steering queue immediately after the
 * turn_end emit and its inner loop continues while messages are pending, so
 * a steer queued at the final turn RE-LAUNCHED the LLM after the run had
 * finished. With the 2-min reminder grid and ~2-min ack cycles that became a
 * self-sustaining idle loop (observed: delivered=45, streakTurns=21,
 * promptCount=2 — the agent woke every ~2 min to answer "Idle — nothing
 * pending"). Steers now require toolResults.length > 0: the turn executed
 * tools, the run is genuinely continuing, and the message lands BETWEEN
 * turns. A reminder that falls due at run end simply stays due (schedule
 * untouched) and fires at the next before_agent_start — the documented
 * first-available-lifecycle-event rule.
 *
 * 2026-09-08 reasoning guard: strong repeated-passage evidence during active
 * thinking can queue one normal steer before completion. It never aborts the
 * stream, starts an idle agent, or uses elapsed time as evidence. The native
 * loop consumes that steer at its next boundary; Stop remains authoritative.
 *
 * Manual /reminder schedule (the reliability contract):
 *  - A newly registered `/reminder` is delivered immediately; its first
 *    repeat is `nextFireAt = createdAt + 5 min`, then every `previous
 *    nextFireAt + 5 min` thereafter — a grid anchored at createdAt, never
 *    `now + 5 min`, so the cadence cannot drift. The immediate delivery is
 *    deduped structurally: the anchored nextFireAt is already in the future,
 *    so the first repeat cannot fire until that grid point.
 *  - Each reminder has an INDEPENDENT schedule; firing one never resets,
 *    delays, or merges another.
 *  - The agent may be busy inside a tool call or inference, so exact
 *    wall-clock interruption is impossible: a reminder whose `nextFireAt` has
 *    passed fires at the FIRST available lifecycle event (before_agent_start,
 *    or a mid-run turn_end steer), with its cadence preserved.
 *  - Several overdue reminders are delivered together in ONE compact message;
 *    each reminder's schedule advances independently.
 *  - After a long tool, idle period, or restore, overdue reminders are
 *    delivered at the first opportunity and their `nextFireAt` is advanced by
 *    WHOLE five-minute intervals until it lies in the future (never `now + 5m`),
 *    so a long downtime cannot drift the grid or spawn a catch-up burst.
 *  - Persisted atomically per session: id, text, createdAt, nextFireAt,
 *    active/completed state. Delivery dedup is structural — a delivered
 *    occurrence has its nextFireAt advanced (persisted), so it cannot fire
 *    twice; there is no generic cooldown that could suppress an independent
 *    reminder.
 *  - Comprehension: a reminder looping every 5 min carries the user's full
 *    bounded text on EVERY occurrence. Post-compaction, checkpoints.ts
 *    re-injects the full active texts.
 *  - Delivery framing (2026-09-02 audit fix): a manual delivery is a
 *    directive — the header tells the agent to comply now, and the line is
 *    the user's own words with no filler. Ambient-only check-ins keep the
 *    soft "not a new instruction" framing. Manual-bearing injections use
 *    display: true so the cadence is visible in the TUI and session export
 *    (both filter custom messages on display); ambient-only stay silent.
 *
 * Automatic reminders keep their per-session caps and share one message with
 * due manual reminders. Loop checks compare bounded hashes of tool inputs and
 * results across continuing turns; 3 unchanged observations trigger at most
 * one short nudge per run, 3 per session, with an independent 12-minute gap.
 * Successful actions reset the evidence. No inference, timers, reasoning-token
 * guesses, forced edits, or automatic thinking-level changes.
 *
 * Cost: one tiny state file (~/.pi/reminders/state-<sid>.json); ambient-only
 * injections are display:false; manual-bearing ones are also shown in the TUI/export. Delete
 * the state file to remove scheduled reminders.
 *
 * 2026-09-16 compliance evidence: two recent sessions showed 19/20 manual
 * deliveries acked with the identical ritual phrase and almost no visible
 * trajectory check. Manual deliveries now append one rotating harness
 * trajectory probe (~20 tokens, after the user's exact text) and arm a
 * bounded compliance watch (2 assistant messages / 8 tool calls / next
 * input / agent end). The watch emits reminder.delivery/ack/follow health
 * events — /metrics shows ack and follow-through rates, and an ignored
 * reminder surfaces as an activity indicator. No inference, no timers.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { loadEntriesFromFile } from "@yunuspi/coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
	SessionStartEvent,
} from "@yunuspi/coding-agent";
import { registerHarnessActivity } from "./lib/harness-activity.ts";
import { registerSkillReview } from "./lib/skill-review.ts";
import {
	registerToolDiscovery,
	compactSkillCatalog,
	skillCatalogProjectionMiss,
} from "./lib/tool-discovery.ts";
import {
	createLoopTracker,
	repeatedReasoningNotice,
	reduceRepeatedReasoningBudget,
} from "./lib/stall-core.ts";
import {
	createMomentsState,
	type MomentsState,
	noteToolCall,
	observeMoment,
	resetMoments,
} from "./lib/moments.ts";
import { replayFromBranch } from "./rpiv-todo/state/replay.ts";
import {
	MANUAL_INTERVAL_MS,
	pruneStaleReminders,
	readRemindersState,
	type ManualReminder,
	type ReminderState,
	withRemindersState,
} from "./lib/reminders-state.ts";
import {
	acquireWorkspaceWriterLease,
	readWorkspaceGitState,
	recordWorkspaceMutation,
	releaseWorkspaceWriterLease,
	workspaceGitDrift,
	type WorkspaceGitState,
} from "./lib/workspace-write-lease.ts";

// Drift / todo tuning — the anti-nag knobs.
const TODO_IDLE_MS = 8 * 60_000; // open todos, no mutation this long -> nudge
const TODO_GAP_MS = 10 * 60_000; // min gap between todo reminders
const TODO_MAX = 3; // per-session cap
const DRIFT_MIN_AGE_MS = 25 * 60_000; // session this old -> drift may fire
const DRIFT_MIN_RUNS = 8; // ...or this many user submissions
const REMIND_GAP_MS = 12 * 60_000; // min gap between drift reminders
const DRIFT_MAX = 2; // per-session cap
// Long answers and slow reasoning are not evidence of a loop. Observe repeated
// tool inputs AND unchanged results instead; no tokenizer or model-name ladder.
const OT_GAP_MS = 2 * 60_000; // independent cooldown; one nudge per run, not a lifetime quota
// Caution (mutating-action) reminder — fires on the submission AFTER a run
// that mutated something (write/edit tools, destructive-class bash).
const CAUTION_GAP_MS = REMIND_GAP_MS; // min gap between caution reminders
const CAUTION_MAX = 3; // per-session cap
const CAUTION_FRESH_MS = 30 * 60_000; // mutations older than this are stale
const CUSTOM_MAX = 4000; // max chars of a registered reminder text (long reminders allowed)
// Bound whole reminder lines, not a truncated tail marked as delivered.
const MANUAL_TEXT_MAX = 2 * (CUSTOM_MAX + 20);

// Conservative destructive-bash heuristic for the caution reminder. False
// negatives are fine (we merely skip a nudge); false positives would nag on
// every benign command, so the list stays short: write/append redirects
// (excluding => arrows, descriptor merges and /dev/null), delete/move/block
// tools, in-place sed, permission changes, and git history mutations.
const BASH_MUT_RE = new RegExp(
	[
		/(?:^|[^>|=])&?>{1,2}(?!>)(?![ \t]*(?:[&|]|(?:\/dev\/null|'\/dev\/null'|"\/dev\/null")(?=$|[\s;&|()<>])))[ \t]*[^\s&|>]/.source,
		"\\b(?:rm|mv|dd|shred|truncate|wipefs)\\b",
		"\\bsed\\b[^\\n|;&]*\\s-i\\b",
		"\\b(?:chmod|chown|chgrp)\\b",
		"\\bgit\\s+(?:reset|checkout|restore|clean|rebase|commit|merge)\\b",
	].join("|"),
	"i",
);

/** WHY: the caution trigger must classify the same way everywhere (state
 * shadowing and text drift apart when the predicate is inlined at both sites).
 * Failed (isError) actions are excluded by the caller — a failed rm taught
 * nothing and needs no nudge. */
export function isMutatingToolResult(
	toolName: string,
	input: Record<string, unknown> | undefined,
): boolean {
	if (toolName === "write" || toolName === "edit") return true;
	if (toolName === "bash") {
		const cmd = (input as { command?: unknown } | undefined)?.command;
		return typeof cmd === "string" && BASH_MUT_RE.test(cmd);
	}
	return false;
}

export type { ManualReminder, ReminderState } from "./lib/reminders-state.ts";

// ------------------------------------------------------------- pure logic

export function shouldFire(
	st: ReminderState,
	now: number,
	opts?: Partial<{
		todoIdleMs: number;
		todoGapMs: number;
		todoMax: number;
		driftMinAgeMs: number;
		driftMinRuns: number;
		remindGapMs: number;
		driftMax: number;
		cautionMax: number;
		cautionGapMs: number;
		cautionFreshMs: number;
	}>,
): { todo: boolean; drift: boolean; caution: boolean } {
	const o = {
		todoIdleMs: TODO_IDLE_MS,
		todoGapMs: TODO_GAP_MS,
		todoMax: TODO_MAX,
		driftMinAgeMs: DRIFT_MIN_AGE_MS,
		driftMinRuns: DRIFT_MIN_RUNS,
		remindGapMs: REMIND_GAP_MS,
		driftMax: DRIFT_MAX,
		cautionMax: CAUTION_MAX,
		cautionGapMs: CAUTION_GAP_MS,
		cautionFreshMs: CAUTION_FRESH_MS,
		...opts,
	};
	// Todo: open tasks + no mutation for a while + gap + cap + not the first shot.
	const todo =
		st.hasPending &&
		st.lastTodoActionAt > 0 &&
		now - st.lastTodoActionAt >= o.todoIdleMs &&
		now - st.lastTodoRemindAt >= o.todoGapMs &&
		st.todoReminders < o.todoMax &&
		st.promptCount >= 2;
	// Drift: session old enough (or enough submissions) + gap + cap.
	const drift =
		st.hasPending &&
		st.driftReminders < o.driftMax &&
		now - st.lastRemindAt >= o.remindGapMs &&
		(now - st.startedAt >= o.driftMinAgeMs || st.promptCount >= o.driftMinRuns);
	// Caution: a recent run mutated something (write/edit tools or
	// destructive-class bash). Armed by tool_result, consumed by ONE fire;
	// gap/cap/freshness keep it a soft, infrequent nudge.
	const caution =
		st.mutPending &&
		st.cautionReminders < o.cautionMax &&
		now - st.lastCautionAt >= o.cautionGapMs &&
		now - st.lastMutAt <= o.cautionFreshMs &&
		st.promptCount >= 2;
	return { todo, drift, caution };
}

/** Oldest due reminders that fit whole in one message. Unselected reminders
 * remain due for the next continuing turn or user prompt; no timer wake. */
export function dueManualReminders(
	st: ReminderState,
	now: number,
): ManualReminder[] {
	const due = st.manual
		.filter((r) => r.active && r.nextFireAt <= now)
		.sort((a, b) => a.nextFireAt - b.nextFireAt);
	let length = 0;
	const selected: ManualReminder[] = [];
	for (const r of due) {
		const size = manualLine(r).length + 1;
		if (length + size > MANUAL_TEXT_MAX) break;
		selected.push(r);
		length += size;
	}
	return selected;
}

/** Coalesce missed ticks on the original grid, including long live tools. */
export function catchUp(r: ManualReminder, now: number): void {
	if (r.nextFireAt <= now) {
		r.nextFireAt +=
			(Math.floor((now - r.nextFireAt) / MANUAL_INTERVAL_MS) + 1) *
			MANUAL_INTERVAL_MS;
	}
}

function fmtAgo(now: number, ts: number): string {
	return `${Math.max(1, Math.round((now - ts) / 60_000))}m`;
}

function oneLine(s: string, n: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function manualLine(r: ManualReminder): string {
	// The user's accepted text is the instruction. Repeat it exactly on every
	// occurrence so an important suffix cannot disappear between re-anchors.
	// Selection is bounded by MANUAL_TEXT_MAX before this line is rendered.
	// One line per reminder: a multi-line /reminder text must not split the
	// marker from its continuation (renderer, observer and ack parse per line).
	return `[custom-reminder] ${r.text.replace(/\s*\r?\n\s*/g, " / ")}`;
}

/** Rotating harness trajectory probes, appended AFTER the user's exact text on
 * manual deliveries. Session evidence (2026-09-16) showed 19/20 manual
 * deliveries acked with the identical ritual phrase and almost no visible
 * trajectory check; a varying bounded question forces a brief fresh thought
 * without becoming a second ritual. Each is ~20 tokens: cheap by design. */
export const TRAJECTORY_CHECKS = [
	"In ≤15 words: what is the single riskiest open item right now?",
	"What finished since the last reminder, and what is the next verifiable step?",
	"What are you postponing delegating, verifying, or writing down?",
	"If remaining time halved, what would you drop first?",
] as const;

export function trajectoryLine(seq: number): string {
	const q = TRAJECTORY_CHECKS[((seq % TRAJECTORY_CHECKS.length) + TRAJECTORY_CHECKS.length) % TRAJECTORY_CHECKS.length];
	return `[harness trajectory check] ${q} Reply in ≤2 sentences inside your next thinking block; no extra tool calls for this alone.`;
}

/** Ack scan over bounded assistant text (text + thinking, ≤2k chars). */
export function scanReminderAck(sample: string): { acked: boolean; words: number } {
	const text = sample.slice(0, 2000);
	const words = text.trim() ? text.trim().split(/\s+/).length : 0;
	return { acked: /saw the reminder|continuing my session/i.test(text), words };
}

export type FollowMarker = "discovery" | "todo" | "delegate";

/** Reminder-relevant tool classes: discovery, todo upkeep, delegation. */
export function classifyFollowTool(name: unknown): FollowMarker | undefined {
	if (typeof name !== "string") return undefined;
	if (/tool_search|skill_review/.test(name)) return "discovery";
	if (/subagent|swarm|fusion|council|quality_review|project_review|error_review|bug_hunter|bg_run|bg_kill/.test(name)) return "delegate";
	if (/todo/.test(name)) return "todo";
	return undefined;
}

/** Whether the latest goal on the branch was achieved after `since` (ms). */
function achievedSince(ctx: ExtensionContext, since: number): boolean {
	try {
		const branch = ctx.sessionManager.getBranch() as any[];
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "custom" || entry.customType !== "goal-state-v1") continue;
			return entry.data?.status === "achieved" && Number(entry.data?.updatedAt) > since;
		}
	} catch { /* no readable branch: keep the nudge */ }
	return false;
}

export function reminderText(
	st: ReminderState,
	sid: string,
	now: number,
	fire: { todo: boolean; drift: boolean; caution?: boolean },
	dueManual: ManualReminder[],
	context?: string[],
	todoTasks: Array<{
		id?: number;
		subject?: string;
		status?: string;
		blockedBy?: number[];
	}> = [],
	trajectory?: string,
): string {
	const lines: string[] =
		dueManual.length > 0
			? [
					`[reminders] sid ${sid.slice(0, 6)} — ${dueManual.length} user-registered reminder(s) due. Comply with them in your current task now; they re-fire every ~5 min until cleared with /reminder clear.`,
				]
			: [];
	if (context && context.length) lines.push(context.join("\n"));
	if (fire.todo && st.hasPending) {
		const parts: string[] = [];
		if (st.inProgressCount > 0) parts.push(`${st.inProgressCount} in_progress`);
		if (st.pendingCount > 0) parts.push(`${st.pendingCount} pending`);
		const open = todoTasks.filter(
			(t) =>
				(t.status === "pending" || t.status === "in_progress") &&
				Number.isSafeInteger(t.id) &&
				typeof t.subject === "string",
		);
		const items = open
			.slice(0, 3)
			.map(
				(t) =>
					`#${t.id} [${t.status}] ${JSON.stringify(oneLine(t.subject!, 160))}${
						t.blockedBy?.length
							? ` (blocked by ${t.blockedBy
									.slice(0, 5)
									.map((id) => "#" + id)
									.join(", ")})`
							: ""
					}`,
			)
			.join("; ");
		lines.push(
			`Open todos: ${parts.join(", ")} — last todo checkpoint ${fmtAgo(now, st.lastTodoActionAt)} ago.` +
				(items
					? ` Recorded items: ${items}${open.length > 3 ? `; ${open.length - 3} more (todo list)` : ""}.`
					: " Use todo list to inspect the current items.") +
				` Reconcile the hierarchical plan with the user's latest scope; add missing executable children, use todo list view=frontier for ready work, and record evidence before completion. Concurrent steps need separate owners/scopes; keep your own session purpose.`,
		);
	}
	if (fire.caution) {
		const receipts = st.mutationAudit.length
			? st.mutationAudit.slice(-8).map((entry) => `${entry.path} (${entry.sha256 ? `sha256:${entry.sha256.slice(0, 12)}` : "hash unavailable"})`).join(", ")
			: "none recorded";
		lines.push(
			`[signal] Observed mutation targets: ${receipts}. ` +
				"This is not a filesystem audit: failed/partial operations and unrecognized shell mutations may be missing. " +
				"When editing or appending to a file, make sure you do not accidentally replace its full contents if that is not your intention; prefer targeted edits, and verify the result afterwards.",
		);
	}
	if (st.workspaceWarnings.length) {
		lines.push(`[workspace warning] ${st.workspaceWarnings.slice(-4).join(" ")} Re-read the affected paths before attributing or approving the result.`);
	}
	if (fire.drift) {
		lines.push(
			"Stay within the user's requested scope. Finish when the requested result and required checks are done; report any remaining blocker. " +
				"Do not add work merely because this check-in appeared.",
		);
	}
	for (const r of dueManual) lines.push(manualLine(r));
	if (dueManual.length > 0 && trajectory) lines.push(trajectory);
	const deferred =
		st.manual.filter((r) => r.active && r.nextFireAt <= now).length -
		dueManual.length;
	if (deferred > 0)
		lines.push(
			`${deferred} more reminder(s) remain due for the next continuing turn or user prompt.`,
		);
	// The selected manual lines are bounded; ambient lines are fixed templates.
	// Never truncate here: every selected reminder is about to count as delivered.
	return lines.join("\n");
}

// ---------------------------------------------------------------- storage
// Schema + file layout live in lib/reminders-state.ts (shared with
// checkpoints.ts's canonical restore reader).

const readState = readRemindersState;

// ---------------------------------------------------------------- helpers

function sidOf(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId() || "";
}

/** WHY on purpose, never silent: every reminders handler used to be a bare
 * `catch {}` that erased failures with zero trace — an exception raised
 * inside before_agent_start looks EXACTLY like "reminder never fired" with no
 * way to know why. console.error is the harness convention (checkpoints.ts
 * logs restores this way). Behavior is otherwise unchanged. */
function logReminderErr(where: string, err: unknown): void {
	try {
		const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
		console.error(`[reminders] ${where}: ${msg}`);
	} catch {
		/* logging itself must never throw */
	}
}

function maxReminderSteersPerRun(): number {
	const value = process.env.PI_MAX_REMINDER_STEERS_PER_RUN;
	if (value === undefined || value.trim() === "") return 2;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 2;
}

// ---------------------------------------------------------------- extension

export default function remindersExtension(pi: ExtensionAPI) {
	registerToolDiscovery(pi);
	registerSkillReview(pi);
	if (process.env.PI_SUBAGENT_CHILD !== "1") registerHarnessActivity(pi);
	// The user's own reminders read as reminders; the harness check-in that
	// carries them (trajectory question) stays expandable.
	if (process.env.PI_SUBAGENT_CHILD !== "1") pi.registerMessageRenderer?.("reminders", (message: any, options: any, theme: any) => {
		const text = messageText(message);
		const own = text.split("\n").filter((line) => line.startsWith("[custom-reminder] ")).map((line) => line.slice(18));
		if (!own.length) return undefined;
		return renderHarnessNotice({ icon: "⏰", tone: "warning", title: own.length === 1 ? "Reminder sent to the agent" : `${own.length} reminders sent to the agent`,
			summary: "repeats about every 5 min · /reminder list", body: own.map((line) => `• ${line}`).join("\n"), detail: text }, options, theme);
	});
	// Children get no reminder timers, todo nudges or continuation messages.
	// They do get the moment notes at the tool call itself, worded about the
	// task they were given; nothing here starts a turn or reads a clock.
	if (process.env.PI_SUBAGENT_CHILD === "1") {
		const childMoments = new Map<string, MomentsState>();
		const childState = (ctx: ExtensionContext): MomentsState => {
			const sid = sidOf(ctx) || "child";
			let st = childMoments.get(sid);
			if (!st) {
				st = createMomentsState();
				childMoments.set(sid, st);
			}
			return st;
		};
		pi.on("before_agent_start", (_event, ctx) => {
			try { resetMoments(childState(ctx)); } catch (err) { logReminderErr("child moment reset", err); }
			return undefined;
		});
		pi.on("input", (event, ctx) => {
			try {
				if (event?.source !== "extension") resetMoments(childState(ctx));
			} catch (err) { logReminderErr("child moment reset", err); }
		});
		pi.on("tool_call", (_event, ctx) => {
			try { noteToolCall(childState(ctx)); } catch (err) { logReminderErr("child moment call", err); }
			return undefined;
		});
		pi.on("tool_result", (event, ctx) => {
			try {
				const text = observeMoment(childState(ctx), {
					toolName: event.toolName,
					input: event.input,
					isError: event.isError,
					child: true,
				});
				if (text) return { content: [...(event.content ?? []), { type: "text" as const, text }] };
			} catch (err) {
				logReminderErr("child moment", err);
			}
			return undefined;
		});
		return;
	}
	// Per-session live state; sid "" (unknown) is tolerated.
	const live = new Map<string, ReminderState>();
	// Moment notes ride on the tool result; this per-prompt state stays in
	// memory and is reset at each new prompt.
	const moments = new Map<string, MomentsState>();
	const momentsFor = (sid: string): MomentsState => {
		let st = moments.get(sid);
		if (!st) {
			st = createMomentsState();
			moments.set(sid, st);
		}
		return st;
	};
	const workspaceBaselines = new Map<string, WorkspaceGitState | undefined>();
	const workspaceLeaseCwds = new Map<string, string>();
	const todoSnapshots = new WeakMap<
		ReminderState,
		Array<{
			id?: number;
			subject?: string;
			status?: string;
			blockedBy?: number[];
		}>
	>();
	let steersInRun = 0;
	let loop = createLoopTracker();
	let recoveryRoute: { provider: string; model: string } | undefined;
	let thinkingChars = 0,
		scannedChars = 0,
		streamingSteered = false,
		streamingSteerInFlight = false,
		turnSteerInFlight = false;
	const terminatingTools = new Set<string>();
	// Manual-reminder compliance watch: armed per delivery, finalized after 2
	// assistant messages, 8 tool calls, a new human prompt, or agent end —
	// whichever comes first. Bounded scans only; evidence goes to the health
	// log as reminder.delivery/ack/follow so /metrics can show compliance.
	const trajSeq = new Map<string, number>();
	interface ComplianceWatch {
		assistant: number;
		tools: number;
		ack: boolean;
		ackWords: number;
		markers: Set<FollowMarker>;
	}
	const pendingCompliance = new Map<string, ComplianceWatch>();
	const healthSink = () => {
		try {
			const sink = sessionObservability()[Symbol.for("yunus-pi.health.v1")];
			return typeof sink === "function" ? sink : undefined;
		} catch {
			return undefined;
		}
	};
	const armCompliance = (sid: string, count: number): void => {
		pendingCompliance.set(sid, { assistant: 0, tools: 0, ack: false, ackWords: 0, markers: new Set() });
		try {
			healthSink()?.("reminder.delivery", { decision: "manual", count });
		} catch { /* telemetry is optional */ }
	};
	const finalizeCompliance = (sid: string): void => {
		const watch = pendingCompliance.get(sid);
		if (!watch) return;
		pendingCompliance.delete(sid);
		try {
			const sink = healthSink();
			if (!sink) return;
			sink("reminder.ack", { decision: watch.ack ? "acked" : "ignored", count: watch.ackWords });
			const follow = watch.markers.has("discovery")
				? "discovery"
				: watch.markers.has("delegate")
					? "delegate"
					: watch.markers.has("todo")
						? "todo"
						: "none";
			sink("reminder.follow", { decision: follow, count: watch.tools });
		} catch { /* telemetry is optional */ }
	};
	type Occurrence = { id: string; dueAt: number };
	type ReminderReceipt = { id?: string; sessionId: string; occurrences: Occurrence[] };
	const applyOccurrences = (st: ReminderState, occurrences: Occurrence[], acceptedAt: number): number => {
		const dueById = new Map(occurrences.map(row => [row.id, row.dueAt]));
		let count = 0;
		for (const reminder of st.manual) {
			if (!reminder.active || dueById.get(reminder.id) !== reminder.nextFireAt) continue;
			reminder.delivered += 1;
			catchUp(reminder, Math.max(acceptedAt, reminder.nextFireAt));
			count++;
		}
		return count;
	};
	const recoverOccurrences = (sid: string, st: ReminderState, entries: SessionEntry[], deliveryId?: string): boolean => {
		if (!st.manual.some(reminder => reminder.active)) return false;
		let changed = false;
		for (const entry of entries) {
			if (entry.type !== "custom_message" || entry.customType !== "reminders") continue;
			const receipt = (entry.details as { reminderDelivery?: ReminderReceipt })?.reminderDelivery;
			if (receipt?.sessionId !== sid || !Array.isArray(receipt.occurrences)) continue;
			if (deliveryId && receipt.id !== deliveryId) continue;
			const acceptedAt = Date.parse(entry.timestamp);
			if (!Number.isFinite(acceptedAt)) continue;
			const occurrences = receipt.occurrences.filter(row => typeof row?.id === "string" && Number.isSafeInteger(row.dueAt));
			changed = applyOccurrences(st, occurrences, acceptedAt) > 0 || changed;
		}
		return changed;
	};
	const entriesInMemory = (ctx: ExtensionContext): SessionEntry[] => ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? [];
	const writeState = (sid: string, st: ReminderState) => {
		try {
			withRemindersState(sid, (current, save) => {
				save({ ...st, manual: current.manual, pendingDelivery: current.pendingDelivery });
				st.manual = current.manual;
			});
		} catch (error) { logReminderErr("state write", error); }
	};
	const updateManual = <T>(sid: string, st: ReminderState, ctx: ExtensionContext,
		update: (current: ReminderState, save: () => void) => T): T => withRemindersState(sid, (current, write) => {
		const save = () => write({ ...st, manual: current.manual, pendingDelivery: current.pendingDelivery });
		if (current.pendingDelivery) {
			// A live publisher owns the same lock. An intent visible here is from
			// an interrupted commit. Only the matching transcript can settle it.
			const file = ctx.sessionManager.getSessionFile?.();
			const expected = file ? lstatSync(file, { bigint: true, throwIfNoEntry: false }) : undefined;
			const entries = file && expected ? loadEntriesFromFile(file, {
				readOnly: true, bounds: { expected, maxBytes: 128 * 1024 * 1024, maxRecords: 200_000 },
			}) : undefined;
			if (entries && (entries[0]?.type !== "session" || entries[0].id !== sid)) throw new Error("Reminder receipt transcript identity changed");
			const messages = entries ? entries.filter((entry): entry is SessionEntry => entry.type !== "session") : entriesInMemory(ctx);
			recoverOccurrences(sid, current, messages, current.pendingDelivery);
			delete current.pendingDelivery;
			save();
		}
		const result = update(current, save);
		st.manual = current.manual;
		return result;
	});
	const load = (sid: string, ctx?: ExtensionContext): ReminderState => {
		let st = live.get(sid);
		if (!st) {
			st = readState(sid);
			live.set(sid, st);
			if (ctx && (st.pendingDelivery || st.manual.some(reminder => reminder.active))) {
				updateManual(sid, st, ctx, (current, save) => {
					if (recoverOccurrences(sid, current, entriesInMemory(ctx))) save();
				});
			}
		} else if (ctx) {
			// Other open copies of the same session can add or clear schedules.
			const current = readState(sid);
			st.manual = current.manual;
			if (current.pendingDelivery) updateManual(sid, st, ctx, () => {});
		}
		return st;
	};
	const observeWorkspace = (sid: string, ctx: ExtensionContext, st: ReminderState): void => {
		if (!sid || !ctx?.cwd) return;
		const current = readWorkspaceGitState(ctx.cwd);
		if (!current) return;
		const warnings = workspaceGitDrift(workspaceBaselines.get(sid), current);
		workspaceBaselines.set(sid, current);
		for (const warning of warnings) {
			if (!st.workspaceWarnings.includes(warning)) st.workspaceWarnings.push(warning);
		}
		st.workspaceWarnings = st.workspaceWarnings.slice(-16);
	};

	const stageDelivery = (sid: string, ctx: ExtensionContext, st: ReminderState, reminders: ManualReminder[],
		render: (observed: ReminderState, active: ManualReminder[], trajectory?: string) => string, onDelivery?: (acceptedAt: number) => void) => {
		const dueById = new Map(reminders.map(reminder => [reminder.id, reminder.nextFireAt]));
		const sequence = (trajSeq.get(sid) ?? 0) + 1;
		let accepted = false;
		const currentSession = () => live.get(sid) === st && sidOf(ctx) === sid;
		const eligible = (manual: ManualReminder[]) => {
			const current = new Map(manual.map(row => [row.id, row]));
			return reminders.flatMap(({ id }) => {
				const row = current.get(id);
				return row?.active && dueById.get(id) === row.nextFireAt ? [row] : [];
			});
		};
		const project = (observed: ReminderState, active: ManualReminder[], id?: string) => ({
			content: render(observed, active, active.length ? trajectoryLine(sequence) : undefined),
			display: active.length > 0,
			details: active.length ? { reminderDelivery: { id, sessionId: sid, occurrences: active.map(row => ({ id: row.id, dueAt: row.nextFireAt })) } } : undefined,
		});
		const complete = (at: number, count: number) => {
			if (count > 0) {
				trajSeq.set(sid, Math.max(sequence, trajSeq.get(sid) ?? 0));
				armCompliance(sid, count);
			}
			onDelivery?.(at);
		};
		const preview = project(st, reminders);
		return {
			preview,
			canDeliver: () => !accepted && currentSession() &&
				(st.manual.some(row => row.active && dueById.get(row.id) === row.nextFireAt) || !!render(st, []).trim()),
			wasAccepted: () => accepted,
			commitDelivery: reminders.length ? (commit: (message: ReturnType<typeof project>) => void) => {
				if (!currentSession()) return;
				updateManual(sid, st, ctx, (current, save) => {
					const message = project({ ...st, manual: current.manual }, eligible(current.manual), randomUUID());
					if (!message.content.trim()) return;
					const receipt = message.details?.reminderDelivery;
					if (receipt) {
						current.pendingDelivery = receipt.id;
						save();
					}
					const at = Date.now();
					commit(message);
					accepted = true;
					const count = applyOccurrences(current, receipt?.occurrences ?? [], at);
					delete current.pendingDelivery;
					try { complete(at, count); }
					finally { save(); }
				});
			} : undefined,
			onAccepted: () => {
				if (accepted || !currentSession()) return;
				accepted = true;
				const at = Date.now();
				updateManual(sid, st, ctx, (current, save) => {
					const count = applyOccurrences(current, preview.details?.reminderDelivery.occurrences ?? [], at);
					try { complete(at, count); }
					finally { save(); }
				});
			},
		};
	};
	const updateTodoCounts = (
		st: ReminderState,
		tasks: Array<{
			id?: number;
			subject?: string;
			status?: unknown;
			blockedBy?: number[];
		}>,
	) => {
		todoSnapshots.set(
			st,
			tasks
				.filter((t) => t.status === "pending" || t.status === "in_progress")
				.map((t) => ({
					id: t.id,
					subject: t.subject,
					status: String(t.status),
					blockedBy: t.blockedBy,
				})),
		);
		st.pendingCount = tasks.filter((t) => t?.status === "pending").length;
		st.inProgressCount = tasks.filter((t) => t?.status === "in_progress").length;
		st.hasPending = st.pendingCount + st.inProgressCount > 0;
	};
	const restoreTodos = (ctx: ExtensionContext, st: ReminderState) => {
		if (typeof ctx.sessionManager.getBranch !== "function") return;
		// The todo tool owns branch replay; the reminder sidecar is only a cache.
		updateTodoCounts(st, replayFromBranch(ctx).tasks);
		// Branch navigation/reload starts a fresh idle window, not immediate nagging.
		st.lastTodoActionAt = st.hasPending ? Date.now() : 0;
	};

	pi.on("session_start", async (event: SessionStartEvent, ctx) => {
		recoveryRoute = undefined;
		loop = createLoopTracker();
		try {
			const sid = sidOf(ctx);
			if (event.reason === "startup" || event.reason === "new") pruneStaleReminders(sid);
			const st = load(sid, ctx);
			if (sid) {
				const { state } = acquireWorkspaceWriterLease(ctx.cwd, sid);
				workspaceBaselines.set(sid, state);
				workspaceLeaseCwds.set(sid, ctx.cwd);
			}
			restoreTodos(ctx, st);
			writeState(sid, st);
		} catch (err) {
			logReminderErr("session_start", err);
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		recoveryRoute = undefined;
		loop = createLoopTracker();
	});

	pi.on("session_tree", (_event, ctx) => {
		recoveryRoute = undefined;
		loop = createLoopTracker();
		try {
			const sid = sidOf(ctx);
			const st = load(sid);
			restoreTodos(ctx, st);
			writeState(sid, st);
		} catch (err) {
			logReminderErr("session_tree", err);
		}
	});

	// Shadow the todo tool's per-session state from its result details —
	// machine-readable, no text parsing. Inert when rpiv-todo is not loaded.
	// Completed tool results also feed loop evidence and arm mutation caution.
	pi.on("tool_result", async (event, ctx) => {
		// The identical-call reminder and the moment note ride on this result;
		// every exit below returns them.
		let repeatText: string | undefined;
		let failureText: string | undefined;
		let editLoopText: string | undefined;
		let momentText: string | undefined;
		const withNotes = () => {
			// Both repeat notes can fire on one failing call; their total stays under 700.
			let repeatNote = repeatText;
			let failureNote = failureText;
			if (repeatNote && failureNote && repeatNote.length + failureNote.length > 699) {
				const room = 699 - repeatNote.length;
				if (room > 1) {
					failureNote = `${failureNote.slice(0, room - 1)}…`;
				} else {
					// The first note alone fills the budget; leave one char for the second.
					failureNote = "…";
					repeatNote = `${repeatNote.slice(0, 697)}…`;
				}
			}
			const extra = [repeatNote, failureNote, editLoopText, momentText].filter((text): text is string => !!text);
			return extra.length
				? { content: [...(event.content ?? []), ...extra.map((text) => ({ type: "text" as const, text }))] }
				: undefined;
		};
		try {
			loop.record(event);
			repeatText = loop.repeatNotice(event);
			failureText = loop.failureNotice(event);
			const rawToolPath = typeof (event.input as any)?.path === "string" ? (event.input as any).path : undefined;
			const resolvedToolPath = rawToolPath
				? (isAbsolute(rawToolPath) ? rawToolPath : resolve(ctx?.cwd || process.cwd(), rawToolPath))
				: undefined;
			if (resolvedToolPath && (event.toolName === "read" || event.toolName === "edit" || event.toolName === "write")) {
				const errText = event.isError
					? (Array.isArray(event.content) ? event.content.map((b: any) => b?.type === "text" ? b.text : "").join("\n") : "")
					: undefined;
				editLoopText = loop.editMismatchNotice({
					toolName: event.toolName,
					path: resolvedToolPath,
					isError: event.isError,
					text: errText,
				});
				if (!event.isError && (event.toolName === "edit" || event.toolName === "write")) {
					try {
						const st = statSync(resolvedToolPath);
						if (st.isFile() && st.size <= 256 * 1024) {
							editLoopText = editLoopText ?? loop.fileStateNotice(resolvedToolPath, readFileSync(resolvedToolPath, "utf8"));
						}
					} catch { /* best-effort churn tracking */ }
				}
			}
			const sid = sidOf(ctx);
			if (sid) {
				try {
					momentText = observeMoment(momentsFor(sid), {
						toolName: event.toolName,
						input: event.input,
						isError: event.isError,
					});
				} catch (err) {
					logReminderErr("moment", err);
				}
			}
			const st = sid ? load(sid) : undefined;
			if (sid && st) observeWorkspace(sid, ctx, st);
			if (event.toolName === "todo" && !event.isError) {
				const d = event.details as
					| {
							action?: unknown;
							error?: unknown;
							tasks?: Array<{ status?: unknown }>;
					  }
					| undefined;
				if (Array.isArray(d?.tasks)) {
					const sid = sidOf(ctx);
					const st = load(sid);
					updateTodoCounts(st, d.tasks);
					if (
						d.error === undefined &&
						d.action &&
						d.action !== "list" &&
						d.action !== "get" &&
						d.action !== "error"
					) {
						st.lastTodoActionAt = Date.now();
					}
					writeState(sid, st);
				}
				return withNotes();
			}
			// Caution arm: a completed mutating action nudges the NEXT check-in.
			// (isError excluded — a failed rm taught nothing and needs no nudge.)
			if (!event.isError && isMutatingToolResult(event.toolName, event.input)) {
				if (!sid || !st) return withNotes();
				const rawPath = event.details?.fileMutation?.resolved ?? event.input?.path;
				const audit = typeof rawPath === "string"
					? recordWorkspaceMutation(ctx.cwd, sid, rawPath, event.toolName)
					: undefined;
				const conflicts = audit?.conflicts ?? [];
				const mutation = audit ?? {
					path: "<shell mutation target unresolved>",
					tool: event.toolName,
					observedAt: Date.now(),
				};
				st.mutationAudit = [...st.mutationAudit, mutation].slice(-32);
				for (const owner of conflicts) {
					const warning = `Concurrent writer overlap: ${mutation.path} is also leased by session ${owner.sessionId.slice(0, 12)}.`;
					if (!st.workspaceWarnings.includes(warning)) st.workspaceWarnings.push(warning);
				}
				st.workspaceWarnings = st.workspaceWarnings.slice(-16);
				st.mutPending = true;
				st.lastMutAt = Date.now();
				st.runMutCount += 1;
				writeState(sid, st);
			}
		} catch (err) {
			logReminderErr("tool_result", err);
		}
		return withNotes();
	});

	// One combined check-in per user submission: todo/drift/caution +
	// every due manual reminder + any contextual safety rule — a single message.
	const prepareReminderStart = async (_event: any, ctx: ExtensionContext) => {
		try {
			const sid = sidOf(ctx);
			if (!sid) return undefined;
			// A new prompt starts a fresh moment run (per-prompt caps and gaps).
			resetMoments(momentsFor(sid));
			const st = load(sid, ctx);
			observeWorkspace(sid, ctx, st);
			st.promptCount += 1;
			const now = Date.now();
			const fire = shouldFire(st, now);
			// A plan left untouched since its goal was achieved belongs to that
			// goal: "Open todos: 4 pending" against the next, unrelated request
			// was noise. Touching the list again re-arms the nudge.
			if ((fire.todo || fire.drift) && achievedSince(ctx, st.lastTodoActionAt)) { fire.todo = false; fire.drift = false; }
			const dueManual = dueManualReminders(st, now);
			if (
				!fire.todo &&
				!fire.drift &&
				!fire.caution &&
				dueManual.length === 0 &&
				st.workspaceWarnings.length === 0
			) {
				writeState(sid, st);
				return undefined;
			}
			const warnings = st.workspaceWarnings.slice();
			const lastMutation = st.lastMutAt;
			const delivery = stageDelivery(sid, ctx, st, dueManual, (observed, active, trajectory) => reminderText(
				observed, sid, now, fire, active, [], todoSnapshots.get(st), trajectory,
			), at => {
				if (fire.todo) {
					st.todoReminders += 1;
					st.lastTodoRemindAt = at;
				}
				if (fire.drift) st.driftReminders += 1;
				if (fire.caution) {
					st.cautionReminders += 1;
					st.lastCautionAt = at;
					if (st.lastMutAt === lastMutation) {
						st.mutPending = false;
						st.runMutCount = 0;
					}
				}
				st.workspaceWarnings = st.workspaceWarnings.filter(warning => !warnings.includes(warning));
				st.lastRemindAt = at;
			});
			if (!delivery.preview.content.trim()) {
				writeState(sid, st);
				return undefined;
			}
			return {
				message: {
					customType: "reminders",
					...delivery.preview,
					canDeliver: delivery.canDeliver,
					commitDelivery: delivery.commitDelivery,
					onAccepted: delivery.onAccepted,
				},
			};
		} catch (err) {
			logReminderErr("before_agent_start", err);
			return undefined;
		}
	};
	// A silent full-catalogue injection is a maintenance signal, not a normal
	// state: report drift once per session without touching foreign text.
	const skillProjectionNotified = new Set<string>();
	const reportSkillProjectionMiss = (event: any, ctx: any) => {
		const sid = sidOf(ctx);
		if (!sid || skillProjectionNotified.has(sid)) return;
		const miss = skillCatalogProjectionMiss(event, pi.getActiveTools?.() ?? []);
		if (!miss) return;
		if (skillProjectionNotified.size >= 64)
			skillProjectionNotified.delete(
				skillProjectionNotified.values().next().value,
			);
		skillProjectionNotified.add(sid);
		logReminderErr(
			"skill-catalogue-projection",
			new Error(`projection missed: ${miss}`),
		);
		ctx?.ui?.notify?.(
			`Skill catalogue projection missed (${miss}); this session carries the full catalogue. Inspect extensions/lib/tool-discovery.ts after the core update.`,
			"warning",
		);
	};
	pi.on("before_agent_start", async (event, ctx) => {
		const result = await prepareReminderStart(event, ctx);
		// Re-read ctx.getSystemPrompt() in case prepareReminderStart staged tools.
		const latestSystemPrompt = typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
		const latestEvent =
			typeof latestSystemPrompt === "string" && latestSystemPrompt.length > 0
				? { ...event, systemPrompt: latestSystemPrompt }
				: event;
		const systemPrompt = compactSkillCatalog(latestEvent, pi.getActiveTools?.() ?? []);
		if (systemPrompt === undefined) reportSkillProjectionMiss(latestEvent, ctx);
		return systemPrompt === undefined
			? result
			: { ...(result ?? {}), systemPrompt };
	});

	// Only current-run observations are relevant; never blame the next task/model.
	pi.on("agent_start", () => {
		recoveryRoute = undefined;
		loop = createLoopTracker();
		streamingSteerInFlight = false;
		turnSteerInFlight = false;
	});
	pi.on("model_select", () => {
		recoveryRoute = undefined;
		const nudged = loop.nudged;
		loop = createLoopTracker();
		loop.nudged = nudged;
	});
	pi.on("turn_start", () => {
		thinkingChars = scannedChars = 0;
		streamingSteered = false;
		terminatingTools.clear();
	});
	pi.on("tool_execution_end", (event) => {
		if (event.result?.terminate === true) terminatingTools.add(event.toolCallId);
	});

	// Streaming detection queues normal Pi steering; never abort/restart the
	// transport or insert a synthetic user turn. User steering takes priority.
	pi.on("message_update", async (event, ctx) => {
		if (
			loop.nudged ||
			(maxReminderSteersPerRun() > 0 && steersInRun >= maxReminderSteersPerRun()) ||
			streamingSteerInFlight ||
			ctx.signal?.aborted ||
			ctx.isIdle?.() !== false ||
			ctx.hasPendingMessages?.()
		)
			return;
		const delta = event.assistantMessageEvent;
		if (delta?.type !== "thinking_delta" || typeof delta.delta !== "string")
			return;
		thinkingChars += delta.delta.length;
		if (thinkingChars > 128_000 || thinkingChars - scannedChars < 2_048) return;
		scannedChars = thinkingChars;
		const m = event.message;
		if (
			m.role !== "assistant" ||
			m.content.some(
				(b) => b.type === "toolCall" || (b.type === "text" && b.text.trim()),
			)
		)
			return;
		const sid = sidOf(ctx);
		if (!sid) return;
		const st = load(sid),
			now = Date.now();
		if (st.lastOverthinkAt && now - st.lastOverthinkAt < OT_GAP_MS) return;
		const nudge = repeatedReasoningNotice(m);
		if (!nudge) return;
		const targetLoop = loop;
		streamingSteerInFlight = true;
		try {
			await pi.sendMessage(
				{ customType: "reminders", content: nudge, display: false },
				{ deliverAs: "steer" },
			);
			if (targetLoop !== loop) return;
			steersInRun += 1;
			targetLoop.nudged = true;
			streamingSteered = true;
			if (ctx.model)
				recoveryRoute = { provider: ctx.model.provider, model: ctx.model.id };
			st.overthinkReminders++;
			st.lastOverthinkAt = now;
			writeState(sid, st);
		} catch (err) {
			logReminderErr("reasoning steering", err);
		} finally {
			streamingSteerInFlight = false;
		}
	});

	pi.on("input", (event, ctx) => {
		recoveryRoute = undefined;
		if (event.source !== "extension") {
			steersInRun = 0;
			try {
				const sid = sidOf(ctx);
				if (sid) finalizeCompliance(sid);
			} catch {
				/* a closing session has no compliance watch */
			}
			loop = createLoopTracker();
		}
	});
	pi.on("tool_call", (event, ctx) => {
		if (ctx.signal?.aborted) return;
		try {
			const sid = sidOf(ctx);
			if (sid) noteToolCall(momentsFor(sid));
			const watch = sid && pendingCompliance.get(sid);
			if (watch) {
				watch.tools += 1;
				const marker = classifyFollowTool(event.toolName);
				if (marker) watch.markers.add(marker);
				if (watch.tools >= 8) finalizeCompliance(sid);
			}
		} catch { /* telemetry never breaks tool calls */ }
		const reason = loop.block(event);
		if (reason) return { block: true, reason };
	});
	pi.on("message_end", (event, ctx) => {
		try {
			const m = event.message;
			if (!m || m.role !== "assistant") return;
			const sid = sidOf(ctx);
			const watch = sid && pendingCompliance.get(sid);
			if (!watch) return;
			let sample = "";
			const content = m.content;
			if (typeof content === "string") sample = content.slice(0, 2000);
			else if (Array.isArray(content)) {
				for (const part of content) {
					if (sample.length >= 2000) break;
					if (part?.type === "text" && typeof part.text === "string")
						sample += ` ${part.text.slice(0, 2000 - sample.length)}`;
					else if (part?.type === "thinking" && typeof part.thinking === "string")
						sample += ` ${part.thinking.slice(0, 2000 - sample.length)}`;
				}
			}
			const { acked, words } = scanReminderAck(sample);
			if (acked && !watch.ack) {
				watch.ack = true;
				watch.ackWords = words;
			}
			watch.assistant += 1;
			if (watch.assistant >= 2) finalizeCompliance(sid);
		} catch { /* telemetry never breaks messaging */ }
	});
	pi.on("agent_end", (_event, ctx) => {
		try {
			const sid = sidOf(ctx);
			if (sid) finalizeCompliance(sid);
		} catch { /*best-effort closeout */ }
	});
	pi.on("before_provider_request", (event, ctx) => {
		if (!recoveryRoute || ctx.signal?.aborted) return;
		if (
			ctx.model?.provider !== recoveryRoute.provider ||
			ctx.model?.id !== recoveryRoute.model ||
			event.payload?.model !== recoveryRoute.model
		)
			return;
		recoveryRoute = undefined;
		const next = reduceRepeatedReasoningBudget(event.payload);
		return next === event.payload ? undefined : next;
	});

	pi.on("turn_end", async (event, ctx) => {
		try {
			const sid = sidOf(ctx);
			const m = event.message;
			if (!sid || m.role !== "assistant") return;
			// Never enqueue into a final/failed/aborted turn: a steer would revive it.
			if (
				!event.toolResults?.length ||
				ctx.signal?.aborted ||
				event.toolResults.every((r) => terminatingTools.has(r.toolCallId)) ||
				(m.stopReason && m.stopReason !== "toolUse")
			) {
				const nudged = loop.nudged;
				loop = createLoopTracker();
				loop.nudged = nudged;
				if (
					!streamingSteered ||
					ctx.signal?.aborted ||
					m.stopReason === "error" ||
					m.stopReason === "aborted"
				)
					recoveryRoute = undefined;
				return;
			}
			const st = load(sid, ctx);
			const now = Date.now();
			const reasoning = loop.nudged ? undefined : repeatedReasoningNotice(m);
			const candidate = loop.finishTurn() ?? reasoning;
			const nudge =
				!loop.nudged &&
				(maxReminderSteersPerRun() === 0 || steersInRun < maxReminderSteersPerRun()) &&
				(st.lastOverthinkAt === 0 || now - st.lastOverthinkAt >= OT_GAP_MS)
					? candidate
					: undefined;
			const dueManual = dueManualReminders(st, now);
			if (!nudge && dueManual.length === 0) return;
			if (turnSteerInFlight) return;
			turnSteerInFlight = true;
			try {
				const signal = ctx.signal;
				const currentLoop = loop;
				const delivery = stageDelivery(sid, ctx, st, dueManual, (observed, active, trajectory) => reminderText(
					observed, sid, now, { todo: false, drift: false }, active, nudge ? [nudge] : [], [], trajectory,
				), at => {
					if (!nudge) return;
					steersInRun += 1;
					if (loop !== currentLoop) return;
					loop.nudged = true;
					if (reasoning && ctx.model) recoveryRoute = { provider: ctx.model.provider, model: ctx.model.id };
					st.overthinkReminders += 1;
					st.lastOverthinkAt = at;
				});
				await pi.sendMessage({ customType: "reminders", ...delivery.preview }, {
					deliverAs: "steer", canDeliver: () => !signal?.aborted && delivery.canDeliver(),
					commitDelivery: delivery.commitDelivery, onAccepted: delivery.onAccepted,
				});
			} finally {
				turnSteerInFlight = false;
			}
		} catch (err) {
			logReminderErr("turn_end", err);
		}
	});

	pi.on("session_switch", () => { steersInRun = 0; });
	pi.on("session_shutdown", async (_event, ctx) => {
		steersInRun = 0;
		recoveryRoute = undefined;
		loop = createLoopTracker();
		streamingSteerInFlight = false;
		turnSteerInFlight = false;
		try {
			const sid = sidOf(ctx);
			if (sid) {
				writeState(sid, load(sid));
				releaseWorkspaceWriterLease(workspaceLeaseCwds.get(sid) ?? ctx.cwd, sid);
				workspaceBaselines.delete(sid);
				workspaceLeaseCwds.delete(sid);
			}
			live.clear();
			moments.clear();
		} catch (err) {
			logReminderErr("session_shutdown", err);
		}
	});

	// /reminder — register a line that reliably re-reminds the main agent every
	// 5 min of active work, on an exact per-reminder schedule.
	pi.registerCommand("reminder", {
		description:
			"Remind the main agent every ~5 min — usage: /reminder <text> | list | clear [n|all]",
		argumentHint: "<text|list|clear [n|all]>",
		handler: async (args, ctx) => {
			try {
				const sid = sidOf(ctx);
				if (!sid) {
					ctx.ui.notify(
						"reminder: no session id yet — retry in a moment",
						"warning",
					);
					return;
				}
				const st = load(sid, ctx);
				const arg = args.trim();
				const m = arg.match(/^(list|clear(?:\s+(\d+|all|\*))?)$/i);
				if (m) {
					if (m[1].toLowerCase() === "list") {
						const active = st.manual.filter((r) => r.active);
						if (!active.length) return ctx.ui.notify("No active reminders.", "info");
						const now = Date.now();
						const lines = active.map((r, i) => {
							const dueIn = Math.max(0, Math.round((r.nextFireAt - now) / 60_000));
							return `${i + 1}. "${oneLine(r.text, 80)}" — next in ~${dueIn}m (delivered ${r.delivered}x)`;
						});
						return ctx.ui.notify(lines.join("\n"), "info");
					}
					const all = !m[2] || /^(all|\*)$/i.test(m[2]);
					const n = Number(m[2]);
					let cleared: { activeCount: number; removed: ManualReminder[] };
					try {
						cleared = updateManual(sid, st, ctx, (current, save) => {
							const active = current.manual.filter((row) => row.active);
							const removed = all ? active : n >= 1 && n <= active.length ? [active[n - 1]] : [];
							for (const row of removed) row.active = false;
							if (removed.length) save();
							return { activeCount: active.length, removed };
						});
					} catch {
						return ctx.ui.notify(
							"reminder: failed to persist the clear operation; nothing was cleared",
							"error",
						);
					}
					const { activeCount, removed } = cleared;
					if (!activeCount) return ctx.ui.notify("Nothing to clear.", "info");
					if (!removed.length) return ctx.ui.notify(`No active reminder #${n} (range 1-${activeCount}).`, "warning");
					const suffix = removed.length === 1 ? "" : "s";
					return ctx.ui.notify(
						all
							? `Cleared ${removed.length} reminder${suffix}.`
							: `Cleared #${n}: "${oneLine(removed[0]?.text ?? "", 60)}".`,
						"info",
					);
				}
				if (!arg)
					return ctx.ui.notify(
						"Usage: /reminder <text> | list | clear [n|all]",
						"info",
					);
				if (arg.length > CUSTOM_MAX)
					return ctx.ui.notify(
						`reminder: keep the text under ${CUSTOM_MAX} chars.`,
						"warning",
					);
				const now = Date.now();
				const reminder: ManualReminder = {
					id: randomUUID(),
					text: arg,
					createdAt: now,
					// The immediate occurrence remains due until a real append.
					nextFireAt: now,
					active: true,
					delivered: 0,
				};
				let registered: boolean;
				try {
					registered = updateManual(sid, st, ctx, (current, save) => {
						if (current.manual.some(row => row.active && row.text === arg)) return false;
						current.manual.push(reminder);
						save();
						return true;
					});
				} catch {
					return ctx.ui.notify(
						"reminder: failed to persist the new reminder; it was not set",
						"error",
					);
				}
				if (!registered) return ctx.ui.notify(
					`Reminder already set: "${oneLine(arg, 80)}" — it re-anchors every ~${Math.round(MANUAL_INTERVAL_MS / 60_000)} min while you work. /reminder clear <n> to stop.`,
					"info",
				);
				// The explicit slash command authorizes one immediate steer, even
				// while the agent is idle. Periodic repeats remain turn-bound in
				// before_agent_start/turn_end and cannot wake completed work.
				const delivery = stageDelivery(sid, ctx, st, [reminder], (observed, active, trajectory) => active.length
					? reminderText(observed, sid, now, { todo: false, drift: false }, active, undefined, [], trajectory) : "");
				const immediateMessage = { customType: "reminders", ...delivery.preview };
				try {
					if (typeof pi.sendMessage !== "function")
						throw new Error("message delivery unavailable");
					await pi.sendMessage(immediateMessage, {
						deliverAs: "steer",
						triggerTurn: true,
						canDeliver: delivery.canDeliver,
						commitDelivery: delivery.commitDelivery,
						onAccepted: delivery.onAccepted,
					});
				} catch {
					if (!delivery.wasAccepted()) {
						ctx.ui.notify(
							"Reminder set, but immediate delivery failed; it remains due for the next available active turn.",
							"warning",
						);
						return;
					}
				}
				try {
					ctx.ui.notify(
						`Reminder set and queued: "${oneLine(arg, 80)}" — it repeats every ~${Math.round(MANUAL_INTERVAL_MS / 60_000)} min for the rest of this session. Manage: /reminder list | clear <n|all>.`,
						"info",
					);
				} catch (err) {
					logReminderErr("reminder delivery notice", err);
				}
			} catch {
				ctx.ui.notify("reminder: failed to update state", "error");
			}
		},
	});
}
