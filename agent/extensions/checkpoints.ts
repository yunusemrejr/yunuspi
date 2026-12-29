/**
 * Checkpoints — guaranteed safeguard checkpoints at meaningful events.
 *
 * reminders.ts nudges on time heuristics. What was missing: deterministic
 * checkpoints at the events where LLM failure is most predictable
 * (post-compaction amnesia, unverified edit streaks, repeated verification
 * failures).
 *
 * Every injection is model-only, tiny, and injected directly. 2026-09-02:
 * the governor broker was removed — checkpoints carry their own deterministic
 * hysteresis/dedup (strike counters, once-per-window flags) and fire
 * unconditionally, which is their minimum-guarantee contract.
 *
 * Checks (each once per cycle, hysteresis by design):
 *   - session_compact -> session reminder snapshot and cached todo counts.
 *     Whole reminders only; oversized text is retrievable, never cut mid-constraint.
 *     Per-file receipts are projected from branch history.
 *   - failed verification: 2 consecutive failed bash results -> checkpoint
 *     (strike counter; any successful command resets).
 *   - substantial edits without verification: 8 edit/write calls with zero
 *     successful command/changed-file readback between them -> checkpoint (the minimum-guarantee
 *     independent-verification nudge; the reviewer stays escalation-gated).
 *   - context telemetry is owned by session-signals.ts
 *
 * Shadow mode: PI_CHECKPOINTS=shadow logs would-fire events to
 * ~/.pi/checkpoints/shadow-<sid>.jsonl instead of injecting; PI_CHECKPOINTS=0
 * disables. Default: live.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
} from "@yunuspi/coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@yunuspi/ai";
import { readRemindersRestore } from "./lib/reminders-state.ts";
import { writeFileAtomicDurable } from "./lib/durable-fs.ts";
import { safeOwnerRecall, recallKey, recallPreviews } from "./lib/owner-recall.ts";
import {
	checkpointPath,
	fileCheckpoints,
	fileCheckpointText,
} from "./lib/checkpoint-files.ts";
import { createProjectTestLifecycle, createWorkspaceRevision, projectCheckCommand, checkInvocation, echoedStatusInvocation } from "./lib/project-tests.ts";
import { createQualityReviewLifecycle } from "./lib/quality-review.ts";
import { configureCheckClassifiers, flushLensBeforeVerification } from "./pi-lens/context-lsp.mjs";
import { askJev } from "./lib/jev-client.ts";
import { checkpointHistoryIntent } from "./lib/intervention-intents.ts";
import { checkpointWorktree } from "./lib/worktree-checkpoint.ts";
import { completionGateReceipts, TODO_COMPLETION_CHECK, type TodoCompletionCheck } from "./lib/completion-gate.ts";
import { currentTaskStateService } from "./lib/task-state/service.ts";
import { completionClaimEvents, isTestLikeCommand } from "./lib/task-state/ingest.ts";
import { collectVerificationReceipts } from "./lib/continuation-notice.ts";
import { isDeployCommand } from "./lib/session-hooks.ts";
import { checkGateCovers, heldByCheckGate, noteHeld, userForbidsChecks } from "./lib/check-evidence.ts";
import {
	emptyRequirementLedger,
	foldRequirements,
	MAX_OPEN_REQUIREMENTS,
	renderRequirementLedger,
	settleRequirements,
	type RequirementLedger,
} from "./lib/requirement-ledger.ts";
import { registerShadowSource } from "./lib/intervention-registry.ts";
import { enforceShared, getSharedSession, noteUserInput, sharedSourceAudit } from "./lib/intervention-shared.ts";
import {
	SESSION_STOP_ENTRY,
	STOP_ALL_RUNS,
	isSessionStopped,
	noteSessionStopped,
	stopGates,
	stopInputUnlocks,
	unlockSessionStop,
} from "./lib/session-stop.ts";

const STATE_DIR = path.join(os.homedir(), ".pi", "checkpoints");
const MODE = process.env.PI_CHECKPOINTS; // undefined | "0" | "shadow"
const SHADOW = MODE === "shadow";
const DISABLED = MODE === "0";

// Tuning (hysteresis: every gate needs repeated/strong evidence, never one
// weak signal).
const VERIFY_STRIKES = 2; // consecutive failed bash results before checkpoint
const EDITS_WITHOUT_VERIFY = 8; // edits with no successful command between
const RESTORE_MAX = 1800; // canonical restore text budget
const STATE_TTL_MS = 30 * 24 * 3600_000; // stale state/shadow files pruned

export interface CheckpointState {
	sid: string;
	verifyStrikes: number; // consecutive failed bash commands
	verifyCheckpoints: number; // fired for the CURRENT failure streak
	editsSinceCommand: number; // successful mutations since a command/readback
	editCheckpointShown: boolean; // one per unverified window
	pendingReadbackPaths: string[];
}

export function defaultState(sid = ""): CheckpointState {
	return {
		sid,
		verifyStrikes: 0,
		verifyCheckpoints: 0,
		editsSinceCommand: 0,
		editCheckpointShown: false,
		pendingReadbackPaths: [],
	};
}

// ── pure logic ──────────────────────────────────────────────────────────

/** One bash result = one evidence sample. Failure needs VERIFY_STRIKES
 * consecutive failures (hysteresis); any success clears the streak AND the
 * unverified-edit window. Returns "verify" when a checkpoint is due. */
export function verifyResult(
	st: CheckpointState,
	failed: boolean,
): "verify" | null {
	if (failed) {
		st.verifyStrikes += 1;
		if (st.verifyStrikes === VERIFY_STRIKES) return "verify";
		return null;
	}
	st.verifyStrikes = 0;
	st.verifyCheckpoints = 0;
	return null;
}

/** An edit with no intervening successful command. Returns "unverified" when
 * the streak hits EDITS_WITHOUT_VERIFY (once per window — a second checkpoint
 * without a command in between would be spam, not signal). */
export function editMade(st: CheckpointState): "unverified" | null {
	st.editsSinceCommand += 1;
	if (st.editsSinceCommand >= EDITS_WITHOUT_VERIFY && !st.editCheckpointShown) {
		st.editCheckpointShown = true;
		return "unverified";
	}
	return null;
}

export function commandRan(st: CheckpointState, failed: boolean): void {
	if (failed) return; // a failed command is not verification evidence
	st.editsSinceCommand = 0;
	st.editCheckpointShown = false;
	st.pendingReadbackPaths = [];
}

// ── bounded reminder snapshot (post-compaction) ──────────────────────────

export interface RestoreInput {
	customReminders?: string[];
	todoCounts?: { pending: number; inProgress: number };
	stateAvailable?: boolean;
	canReadReminders?: boolean;
}

/** Reminder registration is not task scope; later user corrections still win. */
export function restoreText(inp: RestoreInput): string {
	let text =
		"[checkpoints] Post-compaction session reminder snapshot, not a new task. Apply reminders within the current scope; later user corrections take precedence.";
	if (inp.stateAvailable === false)
		return (
			text +
			"\nReminder state unavailable; do not infer that no constraints exist."
		);
	const counts = inp.todoCounts;
	if (
		counts &&
		[counts.pending, counts.inProgress].every(
			(n) => Number.isSafeInteger(n) && n >= 0,
		) &&
		counts.pending + counts.inProgress > 0
	)
		text += `\nCached todo counts (not a completion verdict): ${counts.inProgress} in_progress, ${counts.pending} pending.`;
	const reminders = inp.customReminders ?? [];
	let included = 0;
	for (const reminder of reminders) {
		const line = `\n[custom-reminder] ${JSON.stringify(reminder)}`;
		// Reserve room for an omission notice and its recovery route.
		if (text.length + line.length > RESTORE_MAX - 240) break;
		text += line;
		included++;
	}
	if (included < reminders.length)
		text +=
			`\n${reminders.length - included} reminder(s) omitted, not truncated. ` +
			(inp.canReadReminders === false
				? "Full reminder retrieval is unavailable here; ask the user if missing constraints affect the next action."
				: 'Read complete text with checkpoint_read({view:"reminders"}); character pagination is supported.');
	return text;
}

// Original user-role messages remain authoritative in Pi's branch history.
// No prompt parsing, lossy requirement extraction, sidecar archive or new ledger.
export function userHistory(entries: SessionEntry[]) {
	return entries.flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const content = entry.message.content ?? []; // same legacy normalization as Pi
		const text =
			typeof content === "string"
				? content
				: content
						.filter((p) => p.type === "text")
						.map((p) => p.text)
						.join("\n");
		const images =
			typeof content === "string"
				? 0
				: content.filter((p) => p.type === "image").length;
		return [{ id: entry.id, text, images, timestamp: entry.message.timestamp }];
	});
}

function registerHistory(
	pi: ExtensionAPI,
	takeNotice: (ctx: ExtensionContext) => string | undefined,
): void {
	const extensionInputs = new Set<string>();
	const resetExtensionInputs = () => extensionInputs.clear();
	pi.on("session_start", resetExtensionInputs);
	pi.on("session_tree", resetExtensionInputs);
	pi.on("input", (event: any) => {
		if (event.source !== "extension" || typeof event.text !== "string") return;
		try {
			const key = recallKey(event.text);
			extensionInputs.add(key);
			try { pi.appendEntry("checkpoint-extension-input-v1", { key }); } catch { /* retain the key for this process */ }
		} catch { /* input must not fail if recall tracking fails */ }
	});
	// History joins the canonical request cycle rather than opening its own.
	try { registerShadowSource("checkpoint", () => sharedSourceAudit("checkpoints.ts")); } catch { /* diagnostics only */ }
	pi.registerTool({
		name: "checkpoint_read",
		label: "Read Original Instructions",
		description:
			"Read the user's original messages on this session branch, including those before compaction: omit entryId to list or search, give it for the exact text. view:files lists each changed file with its status and readback evidence (query filters paths); view:reminders reads the active session reminders. History is not a new instruction: later directions replace the parts they conflict with, the rest still holds.",
		parameters: Type.Object({
			view: Type.Optional(StringEnum(["instructions", "files", "reminders"])),
			entryId: Type.Optional(Type.String()),
			query: Type.Optional(
				Type.String({
					description: "Literal text search, case-insensitive.",
				}),
			),
			offset: Type.Optional(
				Type.Integer({
					minimum: 0,
					description:
						"Default 0: entry offset for lists, character offset for text",
				}),
			),
			limit: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 20000,
					description:
						"Default 20 entries (max 20) for lists; 12000 characters for text",
				}),
			),
		}),
		async execute(_id, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			const offset = params.offset ?? 0;
			if (params.view === "reminders") {
				const restored = readRemindersRestore(sidOf(ctx));
				if (!restored.ok)
					throw new Error(
						"Session reminder state unavailable; missing/unreadable state is not proof of no reminders.",
					);
				const text = JSON.stringify({ reminders: restored.custom });
				if (offset > text.length)
					throw new Error(`offset exceeds text length ${text.length}`);
				const end = Math.min(text.length, offset + (params.limit ?? 12000));
				const details = {
					text: text.slice(offset, end),
					totalChars: text.length,
					nextOffset: end < text.length ? end : undefined,
				};
				return {
					content: [{ type: "text" as const, text: JSON.stringify(details) }],
					details,
				};
			}
			const branch = ctx.sessionManager.getBranch();
			if (params.view === "files") {
				const files = fileCheckpoints(branch, ctx.cwd)
					.reverse()
					.filter(
						(f) =>
							!params.query ||
							f.path.toLowerCase().includes(params.query.toLowerCase()),
					);
				const page = [];
				let chars = 0;
				for (const file of files.slice(
					offset,
					offset + Math.min(20, params.limit ?? 20),
				)) {
					const record =
						JSON.stringify(file).length > 10000
							? {
									...file,
									path: file.path.slice(0, 1024),
									callId: file.callId.slice(0, 200),
									truncated: true,
								}
							: file;
					const size = JSON.stringify(record).length;
					if (chars + size > 12000) break;
					page.push(record);
					chars += size;
				}
				const nextOffset =
					offset + page.length < files.length ? offset + page.length : undefined;
				const details = { files: page, total: files.length, nextOffset };
				return {
					content: [{ type: "text" as const, text: JSON.stringify(details) }],
					details,
				};
			}
			const history = userHistory(branch);
			if (params.entryId !== undefined) {
				const item = history.find((item) => item.id === params.entryId);
				if (!item) throw new Error("User message not found on the current branch.");
				if (offset > item.text.length)
					throw new Error(`offset exceeds text length ${item.text.length}`);
				const end = Math.min(item.text.length, offset + (params.limit ?? 12000));
				const nextOffset = end < item.text.length ? end : undefined;
				return {
					content: [
						{
							type: "text" as const,
							text:
								item.text.slice(offset, end) +
								(nextOffset === undefined
									? ""
									: `\n[More: checkpoint_read({entryId:${JSON.stringify(item.id)},offset:${nextOffset}})]`) +
								(item.images
									? `\n[${item.images} image attachment(s) remain in the original transcript; this tool retrieves text only.]`
									: ""),
						},
					],
					details: {
						entryId: item.id,
						totalChars: item.text.length,
						nextOffset,
						images: item.images,
					},
				};
			}
			// Escape literal input; RegExp indices refer to the original UTF-16 text.
			// Lowercasing the whole message first can shift offsets (e.g. Turkish İ).
			const query = params.query === undefined ? undefined
				: new RegExp(params.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
			const matches = history.flatMap((item) => {
				const matchOffset = query ? item.text.search(query) : undefined;
				return matchOffset === -1 ? [] : [{ ...item, matchOffset }];
			});
			const page = matches.slice(
				offset,
				offset + Math.min(20, params.limit ?? 20),
			);
			const nextOffset =
				offset + page.length < matches.length ? offset + page.length : undefined;
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({
							entries: page.map((item) => ({
								entryId: item.id,
								chars: item.text.length,
								images: item.images,
								preview: item.text.slice(item.matchOffset ?? 0, (item.matchOffset ?? 0) + 160),
								...(item.matchOffset === undefined ? {} : { matchOffset: item.matchOffset }),
							})),
							total: matches.length,
							nextOffset,
						}),
					},
				],
				details: { total: matches.length, nextOffset },
			};
		},
	});

	pi.registerTool({
		name: "session_stop",
		label: "Stop Session",
		promptGuidelines: [
			"When requested work is complete, session_stop({action:\"stop\", reason:\"...\"}) ends the session cleanly, stopping its active subagent runs and silencing automatic quality/test follow-ups. State observed verification and any remaining gaps honestly. Do not launch reviews, delegates, optional polish or repeated checks just to qualify for stopping; prior review and delegation are informational, not prerequisites. Any new user message resumes the session normally.",
		],
		description:
			"End the main session when requested work is complete, with honest verification and remaining gaps. action:status reports current state and informational review/delegation evidence; action:stop (concrete 20+ character reason) stops this session's active subagent runs, records the stop, silences automatic quality/test follow-ups and ends the turn. It requires no extra review or delegation to become available and does not certify the work. Main session only. Any new user message resumes normally.",
		parameters: Type.Object({
			action: StringEnum(["status", "stop"]),
			reason: Type.Optional(
				Type.String({
					minLength: 20,
					maxLength: 1200,
						description: "Required for stop: completed work, observed verification and any remaining gaps, 20–1200 characters.",
				}),
			),
		}),
		async execute(_id, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			if (process.env.PI_SUBAGENT_CHILD === "1")
				throw new Error("session_stop is main-session only; children cannot stop the parent session.");
			if (SHADOW)
				throw new Error("Session stop is unavailable while checkpoints run in shadow mode.");
			let branch: unknown;
			try {
				branch = ctx.sessionManager.getBranch();
			} catch {
				branch = undefined;
			}
			const gates = stopGates(branch);
			if (params.action === "status") {
				const data = { stopped: isSessionStopped(ctx), gates };
				return {
					content: [{ type: "text" as const, text: JSON.stringify(data) }],
					details: data,
				};
			}
			const reason = typeof params.reason === "string" ? params.reason.trim() : "";
			if (reason.length < 20)
				throw new Error("Stopping requires a concrete reason of at least 20 characters: what is done and verified.");
			const sessionId = ctx.sessionManager.getSessionId?.();
			const runs: { stopped: string[]; failed: { id: string; error: string }[]; bridge: string } = {
				stopped: [],
				failed: [],
				bridge: "unavailable",
			};
			const bridge = (globalThis as any)[STOP_ALL_RUNS];
			if (typeof sessionId === "string" && sessionId && typeof bridge === "function") {
				try {
					const result = bridge(sessionId) ?? {};
					runs.stopped = Array.isArray(result.stopped) ? result.stopped : [];
					runs.failed = Array.isArray(result.failed) ? result.failed : [];
					runs.bridge = "ok";
				} catch (error) {
					runs.bridge = `error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200);
				}
			}
			const stopId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
			if (!noteSessionStopped(ctx, stopId))
				throw new Error("Cannot identify the session scope; stop refused.");
			try {
				pi.appendEntry?.(SESSION_STOP_ENTRY, {
					stopId,
					reason: reason.slice(0, 1200),
					gates,
					runs: { stopped: runs.stopped.slice(0, 64), failed: runs.failed.slice(0, 16) },
				});
			} catch {
				// The stop holds process-locally; a ledger write failure must not revive the session.
			}
			const data = { stopped: true, stopId, gates, runs };
			return {
				content: [{ type: "text" as const, text: JSON.stringify(data) }],
				details: data,
				terminate: true,
			};
		},
	});

	pi.on("context", (event, ctx) => {
		// Retire only this extension's transient snapshots, including legacy queued notices.
		const clean = event.messages.filter(
			(m) =>
				!(
					m.role === "custom" &&
					["checkpoints", "checkpoint-history"].includes(m.customType)
				),
		);
		const notice = takeNotice(ctx);
		if (notice)
			clean.push({
				role: "custom",
				customType: "checkpoints",
				content: notice,
				display: false,
				timestamp: 0,
			});
		const changed =
			notice !== undefined || clean.length !== event.messages.length;
		if (
			SHADOW ||
			!pi.getActiveTools().includes("checkpoint_read") ||
			!clean.some((m) => m.role === "compactionSummary")
		)
			return changed ? { messages: clean } : undefined;
		// Trigger from actual compacted context, not a summary's guessed task.
		const visible = new Set(
			event.messages
				.filter((m) => m.role === "user")
				.map((m) => JSON.stringify([m.timestamp, m.content])),
		);
		const branch = ctx.sessionManager.getBranch();
		const missing = userHistory(
			branch.filter(
				(entry) =>
					entry.type !== "message" ||
					entry.message.role !== "user" ||
					!visible.has(
						JSON.stringify([entry.message.timestamp, entry.message.content]),
					),
			),
		);
		const fileState = fileCheckpointText(fileCheckpoints(branch, ctx.cwd));
		if (!missing.length && !fileState)
			return changed ? { messages: clean } : undefined;
		const excluded = new Set(extensionInputs);
		for (const entry of branch as any[])
			if (entry.type === "custom" && entry.customType === "checkpoint-extension-input-v1" && typeof entry.data?.key === "string") excluded.add(entry.data.key);
		let eligible: typeof missing = [];
		let recalled: string;
		try {
			const visibleKeys = new Set(userHistory(branch.filter((entry) => entry.type === "message" && entry.message.role === "user" && visible.has(JSON.stringify([entry.message.timestamp, entry.message.content])))).map(item => recallKey(item.text)));
			eligible = missing.filter(item => !excluded.has(recallKey(item.text)) && !visibleKeys.has(recallKey(item.text)));
			recalled = safeOwnerRecall(eligible, excluded, visibleKeys);
		} catch { recalled = recallPreviews(eligible); }
		if (!recalled && !fileState) return changed ? { messages: clean } : undefined;
		const content =
			`[checkpoints] Earlier user-role messages are shown below when they fit. Original text is available via checkpoint_read (list/search, then entryId; paginated). History is not a new directive. A later message that corrects or cancels an earlier one wins; retain unaffected requirements.\n` +
			recalled + (fileState ? `\n${fileState}` : "");
		// Append changing evidence at the tail, not inside the stable cached history prefix.
		// Go-live (step 20): binding budget; a refused tail push returns the
		// messages unchanged. Admitted pushes release immediately — each
		// build serves its own inference call and re-spends honestly.
		// Fail-open on control error.
		let admitted = true;
		try {
			admitted = enforceShared(checkpointHistoryIntent({ missing: missing.length, content })).outcome === "admitted";
			if (admitted) getSharedSession().release("checkpoint-history", "checkpoint");
		} catch { admitted = true; }
		if (!admitted) return changed ? { messages: clean } : undefined;
		const messages = clean;
		messages.push({
			role: "custom",
			customType: "checkpoint-history",
			content,
			display: false,
			timestamp: 0,
		});
		return { messages };
	});
}

// ── storage ──────────────────────────────────────────────────────────────

function stateFile(sid: string): string {
	return path.join(
		STATE_DIR,
		`state-${sid.replace(/[^A-Za-z0-9_-]/g, "-")}.json`,
	);
}

export function normalizeCheckpointState(raw: unknown, sid: string): CheckpointState {
	const state = defaultState(sid);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return state;
	const value = raw as Record<string, unknown>;
	for (const key of ["verifyStrikes", "verifyCheckpoints", "editsSinceCommand"] as const)
		if (Number.isSafeInteger(value[key]) && (value[key] as number) >= 0) state[key] = value[key] as number;
	state.editCheckpointShown = value.editCheckpointShown === true;
	state.pendingReadbackPaths = Array.isArray(value.pendingReadbackPaths)
		? value.pendingReadbackPaths.filter((p): p is string => typeof p === "string" && p.length > 0 && p.length <= 4096).slice(-128)
		: [];
	return state;
}

function errorCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException)?.code;
	if (typeof code === "string" && code) return code;
	return error instanceof Error ? error.name || "Error" : "unknown";
}

export function readState(sid: string): CheckpointState {
	try {
		return normalizeCheckpointState(JSON.parse(fs.readFileSync(stateFile(sid), "utf8")), sid);
	} catch (error) {
		// A missing file is a fresh session; corruption or a permissions
		// fault must leave a trace instead of reading as "no checkpoints".
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			shadowLog(sid, "state-corrupt", errorCode(error));
		}
		return defaultState(sid);
	}
}

let lastStateWriteWarnAt = 0;
let readyStateDir: string | undefined;
let stateGen = 0;
type PendingState = { gen: number; snapshot?: string; timer?: NodeJS.Timeout; running?: Promise<void>; temp?: string };
const pendingStates = new Map<string, PendingState>();

function ensureStateDir(): void {
	if (readyStateDir === STATE_DIR) return;
	fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
	fs.chmodSync(STATE_DIR, 0o700);
	readyStateDir = STATE_DIR;
}

function stateWriteFailed(sid: string, error: unknown): void {
	readyStateDir = undefined;
	shadowLog(sid, "state-write-failed", errorCode(error));
	warnStateWriteFailed(sid, error);
}

export function writeState(st: CheckpointState): void {
	const pending = pendingStates.get(st.sid);
	const gen = ++stateGen;
	if (pending) {
		pending.gen = gen;
		if (pending.timer) clearTimeout(pending.timer);
		pending.timer = undefined;
		pending.snapshot = undefined;
	}
	try {
		// An already submitted async rename can race a synchronous write. Removing
		// its source first makes either rename or unlink win before this write.
		if (pending?.temp) {
			try { fs.unlinkSync(pending.temp); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
		ensureStateDir();
		writeFileAtomicDurable(stateFile(st.sid), JSON.stringify(st));
	} catch (error) {
		// Checkpoints must never break a session, but a lost restore point
		// must leave a trace: shadow log first, throttled stderr warn when
		// even the shadow write is impossible.
		stateWriteFailed(st.sid, error);
	}
}

export function scheduleWriteState(st: CheckpointState): void {
	const pending = pendingStates.get(st.sid) ?? { gen: 0 };
	pendingStates.set(st.sid, pending);
	pending.gen = ++stateGen;
	pending.snapshot = JSON.stringify(st);
	if (pending.timer) clearTimeout(pending.timer);
	pending.timer = setTimeout(() => {
		pending.timer = undefined;
		void drainState(st.sid, pending);
	}, 250);
	pending.timer.unref();
}

function drainState(sid: string, pending: PendingState): Promise<void> {
	if (pending.running) return pending.running;
	const run = async () => {
		let retriedMissingDir = false;
		while (pending.snapshot !== undefined) {
			const gen = pending.gen;
			const snapshot = pending.snapshot;
			const temp = path.join(STATE_DIR, `.state-${process.pid}-${randomUUID()}.tmp`);
			pending.temp = temp;
			try {
				ensureStateDir();
				await fs.promises.writeFile(temp, snapshot, { mode: 0o600, flag: "wx" });
				if (pending.gen !== gen) continue;
				await fs.promises.rename(temp, stateFile(sid));
				if (pending.gen === gen) pending.snapshot = undefined;
			} catch (error) {
				readyStateDir = undefined;
				if (pending.gen === gen) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT" && !retriedMissingDir) {
						retriedMissingDir = true;
						continue;
					}
					stateWriteFailed(sid, error);
					pending.snapshot = undefined;
				}
			} finally {
				try { await fs.promises.unlink(temp); } catch { /* absent after rename or invalidation */ }
				if (pending.temp === temp) pending.temp = undefined;
			}
		}
	};
	pending.running = run().finally(() => {
		pending.running = undefined;
		if (!pending.snapshot && !pending.timer) pendingStates.delete(sid);
	});
	return pending.running;
}

export async function flushPendingState(sid?: string, durable = false): Promise<void> {
	const entries = sid === undefined ? [...pendingStates.entries()] : [...pendingStates.entries()].filter(([key]) => key === sid);
	await Promise.all(entries.map(async ([key, pending]) => {
		if (pending.timer) clearTimeout(pending.timer);
		pending.timer = undefined;
		if (durable && pending.snapshot !== undefined) {
			writeState(JSON.parse(pending.snapshot) as CheckpointState);
		}
		if (pending.running) await pending.running;
		if (!durable && pending.snapshot !== undefined) await drainState(key, pending);
		if (!pending.running && !pending.snapshot && !pending.timer) pendingStates.delete(key);
	}));
}

function warnStateWriteFailed(sid: string, error: unknown): void {
	const now = Date.now();
	if (now - lastStateWriteWarnAt < 300_000) return;
	lastStateWriteWarnAt = now;
	try {
		console.warn(`[checkpoints] cannot persist state for ${sid.slice(0, 48)} (${errorCode(error)}); restore points are stale until writes succeed.`);
	} catch { /* never break a session */ }
}

function shadowLog(sid: string, kind: string, detail: string): void {
	try {
		ensureStateDir();
		const file = path.join(STATE_DIR, `shadow-${sid.replace(/[^A-Za-z0-9_-]/g, "-")}.jsonl`);
		try { fs.chmodSync(file, 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		fs.appendFileSync(
			file,
			JSON.stringify({ ts: Date.now(), kind, detail: detail.slice(0, 200) }) +
				"\n",
			{ mode: 0o600 },
		);
	} catch {
		readyStateDir = undefined;
		/* best-effort */
	}
}

// ── extension wiring ─────────────────────────────────────────────────

/** Per-session state files (state-*.json + shadow-*.jsonl) accumulate with no
 * reader after the session ends — prune anything older than the TTL (same 30d
 * policy as reminders.ts). Never deletes the CURRENT session's file. */
function cleanupStale(currentSid: string): void {
	try {
		const cutoff = Date.now() - STATE_TTL_MS;
		const currentFile = stateFile(currentSid);
		for (const name of fs.readdirSync(STATE_DIR)) {
			if (!/^state-.*\.json$|^shadow-.*\.jsonl$/.test(name)) continue;
			const p = path.join(STATE_DIR, name);
			if (p === currentFile) continue;
			if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
		}
	} catch {
		/* retention must never break startup */
	}
}

function sidOf(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId() || "";
	} catch {
		return "";
	}
}

function batchOf(ctx: ExtensionContext): string | undefined {
	return ctx.sessionManager
		.getBranch?.()
		.findLast(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		)?.id;
}

/** Keep one pending snapshot per kind; no next-user-prompt queue. */
function emit(
	pending: Map<string, string>,
	sid: string,
	kind: string,
	content: string,
): void {
	if (SHADOW) {
		shadowLog(sid, kind, content.slice(0, 200));
		return;
	}
	pending.set(kind, content);
}

export default function checkpointsExtension(pi: ExtensionAPI) {
	// Keep all tools/hooks disabled under the documented PI_CHECKPOINTS=0 contract.
	if (DISABLED) return;
	// The shared Pi Lens module classifies commands with these same functions instead of compiling its own copy.
	configureCheckClassifiers({ projectCheckCommand, checkInvocation, echoedStatusInvocation, isTestLikeCommand });
	// One workspace revision for tests and reviews of the same tree.
	const revision = createWorkspaceRevision();
	const quality = createQualityReviewLifecycle(pi, {
		shadow: SHADOW, refresh: ctx => projectTests.start(ctx), tests: () => projectTests.snapshot(), revision,
		// Provenance-preserving duplicate consolidation over multi-aspect
		// blocking findings. Exact duplicates collapse locally; one bounded
		// Jev batch confirms paraphrases against their full original text.
		dedup: {
			ask: (site, state, questions, options) => askJev(site, state, questions, { pi, signal: options?.signal }),
		},
	});
	const projectTests = createProjectTestLifecycle(pi, { shadow: SHADOW, onFacts: (facts, observe, token) => quality.observe(facts, observe, token), revision });
	registerRequirementLedger(pi);
	let st: CheckpointState | null = null;
	const pending = new Map<string, string>();
	let mutationVersion = 0;
	let lastMutationBatch: string | undefined;
	const starts = new Map<string, { version: number; batch?: string }>();

	const load = (sid: string): CheckpointState => {
		if (!st || st.sid !== sid) st = readState(sid);
		return st;
	};

	registerHistory(pi, (ctx) => {
		const s = load(sidOf(ctx));
		if (s.editsSinceCommand < EDITS_WITHOUT_VERIFY)
			pending.delete("unverified-edits");
		if (s.verifyStrikes < VERIFY_STRIKES) pending.delete("verify-failed");
		const content = [...pending.values(), projectTests.notice(), quality.notice()].filter(Boolean).join("\n");
		pending.clear();
		return content || undefined;
	});
	// One reminder per message from the user when a run changed files and no check passed after.
	let verifyNudged = false;
	let runMutations = 0;
	pi.on("turn_end", (_event, ctx) => { void flushPendingState(sidOf(ctx), false); });
	pi.on("agent_end", async (_event, ctx) => { await flushPendingState(sidOf(ctx), true); });
	pi.on("session_before_switch", async () => { await flushPendingState(undefined, true); });
	pi.on("message_end", (event: any) => {
		if (event?.message?.customType === "project-test-followup") verifyNudged = true;
	});
	pi.on("input", (event, ctx) => {
		if (event.source !== "extension") { verifyNudged = false; runMutations = 0; try { noteUserInput(Date.now(), event); } catch { /* automation control never breaks input */ } }
		projectTests.input(event); quality.input(event); stopInputUnlocks(event, ctx);
	});
	pi.on("agent_end", (event, ctx) => {
		if (!event.aborted) return;
		// Tool-phase Stop has no aborted assistant message. Preserve the valid
		// tool receipts and pause automatic wakes before the settled hooks run.
		runMutations = 0;
		pending.clear();
		starts.clear();
		noteSessionStopped(ctx, "user-interrupt");
		projectTests.interrupt();
		quality.interrupt();
	});
	pi.on("agent_settled", async (event, ctx) => {
		// A stopped session stays silent: no test/review follow-ups revive it.
		if (isSessionStopped(ctx)) return;
		// One message per settle: when the check gate asks about the same unchecked code, its text is the ask.
		const gateAsks = checkGateCovers();
		if (!gateAsks) await projectTests.settled(event, ctx);
		await quality.settled(event, ctx);
		// A child's caller checks its work; a test follow-up already asked for the same thing.
		try {
			const s = load(sidOf(ctx));
			if (SHADOW || gateAsks || verifyNudged || userForbidsChecks() || process.env.PI_SUBAGENT_CHILD === "1" || runMutations === 0 || s.editsSinceCommand === 0) return;
			if (ctx?.signal?.aborted || ctx?.hasPendingMessages?.() || ctx?.isIdle?.() === false || isSessionStopped(ctx)) return;
			verifyNudged = true;
			// Not "checkpoints": the context hook drops that type, and the request would then carry nothing new.
			await pi.sendMessage({
				customType: "checkpoint-verify",
				content: `[checkpoints] This run made ${s.editsSinceCommand} change(s) and no check has passed since. Before reporting, run the one check that proves the change (the focused test, the program, the rendered page), or say plainly that it is unverified. Then write the final message for the owner again: the result they asked for first, then what the check showed.`,
				display: false,
			}, { deliverAs: "followUp", triggerTurn: true });
		} catch { /* a reminder never breaks settling */ }
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		pending.delete("unverified-edits");
		pending.delete("verify-failed");
		starts.clear();
		// Pre-run safety snapshot of uncommitted work (private ref, off the
		// prompt's critical path): a killed long run can always be recovered.
		void snapshotWorktree(ctx, "pre-run");
		await projectTests.start(ctx);
	});
	pi.on("message_end", async (event, ctx) => {
		if (
			event.message.role === "assistant" &&
			event.message.stopReason === "aborted"
		) {
			pending.clear();
			starts.clear();
		}
		await projectTests.message(event, ctx);
		quality.message(event);
	});
	pi.on("tool_call", async (event, ctx) => {
		// Source writers settle before checks capture their tree/revision and
		// before reviewers inspect or accept the completed source. Owned bounded
		// prose readbacks also settle their target before native hash evidence.
		const candidate = ["bash", "bg_run"].includes(event.toolName)
			? projectCheckCommand((checkInvocation(event.input?.command) ?? echoedStatusInvocation(event.input?.command))?.body ?? event.input?.command, ctx.cwd, true) : null;
		const declared = Boolean(candidate && projectTests.snapshot().assessment?.checks.some(check => check.key === candidate.key));
		const deferred = await flushLensBeforeVerification(event, ctx, declared);
		if (deferred) return deferred;
		const gate = event.toolName === "bash" && isDeployCommand("bash", event.input ?? {}) ? gateCompletion("deploy", ctx, event.input?.command) : undefined;
		if (gate) return gate;
		if (
			["bash", "read", "read_symbol", "read_enclosing"].includes(event.toolName)
		)
			starts.set(event.toolCallId, {
				version: mutationVersion,
				batch: batchOf(ctx),
			});
		await projectTests.call(event, ctx);
	});
	// A heuristic window is branch/session-local: entering a new branch,
	// session, or restart must not inherit the previous window's strikes,
	// pending notices, or in-flight read tracking. Authoritative file
	// history remains reconstructible outside the window.
	const resetHeuristicWindow = (ctx: ExtensionContext): void => {
		st = defaultState(sidOf(ctx));
		pending.clear();
		starts.clear();
		mutationVersion = 0;
		lastMutationBatch = undefined;
		writeState(st);
	};
	pi.on("session_tree", async (_event, ctx) => {
		resetHeuristicWindow(ctx);
		quality.restore(ctx); await projectTests.restore(ctx);
		// A branch rewrite is a new work context; a stop for the old one ends here.
		unlockSessionStop(ctx);
	});
	pi.on("session_start", async (_event, ctx) => {
		try {
			quality.restore(ctx); await projectTests.restore(ctx);
			resetHeuristicWindow(ctx);
			cleanupStale(st!.sid);
		} catch {
			/* never break startup */
		}
	});

	// Restore only session-scoped reminders, never the shared cross-project scratchpad.
	pi.on("session_compact", async (event, ctx) => {
		try {
			const sid = sidOf(ctx);
			const s = load(sid);
			writeState(s);
			const rem = readRemindersRestore(sid);
			const restore = restoreText({
				customReminders: rem.custom,
				todoCounts: { pending: rem.pending, inProgress: rem.inProgress },
				stateAvailable: rem.ok,
				canReadReminders: pi.getActiveTools().includes("checkpoint_read"),
			});
			emit(pending, sid, "restore", restore);
			void (event as { reason?: string }).reason; // observability only
		} catch {
			/* restore is best-effort; compaction itself must not fail */
		}
	});

	// A changed-file readback is useful evidence in pure-writing workflows.
	pi.on("tool_result", async (event, ctx) => {
		try {
			await projectTests.result(event, ctx);
			quality.result(event, ctx);
			const sid = sidOf(ctx);
			const s = load(sid);
			const start = starts.get(event.toolCallId);
			starts.delete(event.toolCallId);
			const earlierEvidence =
				start !== undefined &&
				start.version === mutationVersion &&
				(!start.batch || start.batch !== lastMutationBatch);
			if (event.toolName === "bash") {
				if (
					event.content.some(
						(p) =>
							p.type === "text" &&
							p.text.includes("[managed bash] Still running — detached"),
					)
				)
					return;
				const failed = event.isError === true;
				if (earlierEvidence) commandRan(s, failed);
				const due = verifyResult(s, failed);
				if (due) {
					s.verifyCheckpoints += 1;
					scheduleWriteState(s);
					emit(
						pending,
						sid,
						"verify-failed",
						`[checkpoints] ${s.verifyStrikes} consecutive bash calls failed. If these were checks, fix the smallest failure or report the blocker. A command's exit status alone does not prove task completion.`,
					);
				} else {
					scheduleWriteState(s);
				}
				return;
			}
			if (
				["read", "read_symbol", "read_enclosing"].includes(event.toolName) &&
				!event.isError &&
				earlierEvidence &&
				typeof event.input.path === "string"
			) {
				if (
					s.pendingReadbackPaths.includes(checkpointPath(event.input.path, ctx.cwd))
				) {
					commandRan(s, false);
					scheduleWriteState(s);
				}
				return;
			}
			if (event.toolName === "edit" || event.toolName === "write") {
				if (event.isError) return;
				mutationVersion++;
				runMutations++;
				lastMutationBatch = batchOf(ctx);
				if (typeof event.input.path === "string")
					s.pendingReadbackPaths = [
						...new Set([
							...s.pendingReadbackPaths,
							checkpointPath(event.input.path, ctx.cwd),
						]),
					].slice(-128);
				const due = editMade(s);
				scheduleWriteState(s);
				if (due)
					emit(
						pending,
						sid,
						"unverified-edits",
						`[checkpoints] ${s.editsSinceCommand} mutating actions without a successful command or readback of a changed file. For a writing workflow, read back the changed regions; for code, use focused diagnostics/tests. Existing background checks may already cover this. This counter is not a verification verdict.`,
					);
				return;
			}
		} catch {
			/* ignore */
		}
	});

	// Effective context telemetry is owned by session-signals.ts.

	/** Deploys and the call that closes the last open todo wait for the
	 * registered verification receipts (tests, review); see completion-gate. */
	const refusedGates = new Set<string>();
	pi.events?.on?.(TODO_COMPLETION_CHECK, data => {
		const check = data as TodoCompletionCheck;
		if (typeof check?.refuse !== "function") return;
		const gate = gateCompletion("plan-complete", check.ctx);
		if (gate) check.refuse(gate.reason);
	});
	function gateCompletion(moment: "deploy" | "plan-complete", ctx: ExtensionContext, command?: unknown): { block: true; reason: string } | undefined {
		try {
			if (SHADOW || isSessionStopped(ctx)) return undefined;
			// A command the check gate already held once is not held again here.
			if (typeof command === "string" && heldByCheckGate(command)) return undefined;
			// A previous deploy's own live-verification receipt never blocks the next deploy.
			const receipts = collectVerificationReceipts(8, ctx.sessionManager).filter((receipt) => receipt.source !== "deploy");
			try {
				// The Task State Graph contributes requirement-level blockers
				// (implemented-but-unverified) as synthetic receipts; the
				// collected receipts above stay primary.
				const blockers = currentTaskStateService()?.completionBlockers() ?? [];
				for (const blocker of blockers.slice(0, 6)) {
					const line = `task state: ${blocker}`.slice(0, 280);
					if (!receipts.some((receipt) => receipt.line === line)) receipts.push({ source: "task-state", id: line, state: "unresolved", line });
				}
			} catch {
				/* the gate never depends on the graph */
			}
			const lines = receipts.map((receipt) => receipt.line);
			let decision = completionGateReceipts(moment, receipts, refusedGates);
			if (decision.block || decision.waived) {
				try {
					pi.appendEntry("completion-gate-v1", { moment, decision: decision.block ? "refused" : "waived", unresolved: lines, receipts: receipts.map((receipt) => `${receipt.source}:${receipt.id}:${receipt.revision ?? ""}:${receipt.state}:${receipt.count ?? ""}`) });
					if (decision.block) refusedGates.add(decision.key);
					else refusedGates.delete(decision.key);
				} catch {
					// A failed history write cannot turn a refusal into approval or consume a waiver.
					if (decision.waived) decision = { ...decision, block: true, waived: false, reason: "Verification waiver could not be recorded. Retry when session history is writable." };
				}
			}
			try {
				const service = currentTaskStateService();
				if (service) {
					const graph = service.graph();
					service.apply(completionClaimEvents(
						{ sessionId: graph.sessionId, taskId: graph.taskId, ts: Date.now() },
						{
							claimId: `${moment}-${decision.key.slice(0, 48)}`,
							blocked: decision.block,
							reason: decision.block ? (decision.reason ?? "refused") : `completion ${moment} ${decision.waived ? "waived" : "allowed"}; unresolved: ${lines.join("; ").slice(0, 600) || "none"}`,
						},
					));
				}
			} catch {
				/* claim recording is advisory */
			}
			if (decision.block && typeof command === "string") noteHeld(command, "receipts");
			return decision.block ? { block: true, reason: decision.reason! } : undefined;
		} catch {
			return undefined; /* the gate never breaks a tool call it cannot evaluate */
		}
	}

	async function snapshotWorktree(ctx: ExtensionContext, reason: string): Promise<void> {
		try {
			const sid = sidOf(ctx);
			if (!sid) return;
			const outcome = await checkpointWorktree(ctx.cwd, sid, reason);
			if (outcome.status === "clean" || outcome.status === "not-git") return;
			if (outcome.status === "snapshotted") {
				if (outcome.reused) return;
				pi.appendEntry("worktree-checkpoint-v1", { reason, status: outcome.status, ref: outcome.ref, commit: outcome.commit, changedCount: outcome.changedCount });
				if (ctx.hasUI) ctx.ui.setStatus("worktree-checkpoint", `💾 checkpoint ${outcome.changedCount} file${outcome.changedCount === 1 ? "" : "s"}`);
				return;
			}
			// A skipped or failed snapshot is degraded safety-net state, not a
			// clean tree: keep it visible in history and the TUI instead of
			// silently reporting nothing.
			pi.appendEntry("worktree-checkpoint-v1", { reason, status: outcome.status, reasonDetail: outcome.reason });
			if (ctx.hasUI) ctx.ui.setStatus("worktree-checkpoint", `⚠️ checkpoint ${outcome.status}: ${(outcome.reason ?? "").slice(0, 80)}`);
		} catch {
			/* a snapshot is a safety net; it must never break the run or shutdown */
		}
	}

	pi.on("session_shutdown", async (_event, ctx) => {
		await flushPendingState(undefined, true);
		projectTests.shutdown();
		quality.shutdown();
		await snapshotWorktree(ctx, "shutdown");
		try {
			writeState(load(sidOf(ctx)));
		} catch {
			/* ignore */
		}
	});
}

const LEDGER_ENTRY = "requirement-ledger-v1";

/** The latest goal snapshot on the branch (goal.ts persists whole snapshots
 * as goal-state-v1), or undefined when the session has no goal. */
function latestGoal(ctx: ExtensionContext): { id: string; status: string } | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as any;
			if (entry?.type === "custom" && entry.customType === "goal-state-v1")
				return typeof entry.data?.id === "string" && typeof entry.data?.status === "string" ? { id: entry.data.id, status: entry.data.status } : undefined;
		}
	} catch { /* an unreadable branch means no goal */ }
	return undefined;
}

/** Multi-part demands become numbered requirements the model sees on every
 * call; a final answer that leaves some unreported carries a receipt naming
 * them (once per open set), so no part of a demand drops silently. */
function registerRequirementLedger(pi: ExtensionAPI): void {
	let ledger: RequirementLedger = emptyRequirementLedger();
	let warnedKey = "";
	const save = () => {
		try { pi.appendEntry(LEDGER_ENTRY, ledger); } catch { /* the ledger stays live in-process */ }
	};
	const restore = (ctx: ExtensionContext) => {
		ledger = emptyRequirementLedger();
		warnedKey = "";
		try {
			const entry = [...ctx.sessionManager.getBranch()].reverse().find((e: any) => e.type === "custom" && e.customType === LEDGER_ENTRY) as any;
			const data = entry?.data;
			if (data && Array.isArray(data.items) && Number.isSafeInteger(data.next))
				ledger = { items: data.items.slice(-MAX_OPEN_REQUIREMENTS), subjective: Array.isArray(data.subjective) ? data.subjective : [], unbounded: data.unbounded === true, next: data.next };
		} catch {
			/* an unreadable branch starts an empty ledger */
		}
	};
	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("input", (event: any) => {
		if (event.source === "extension" || typeof event.text !== "string") return;
		// The user's own words, not text the harness wrapped around them (a goal kickoff adds criteria).
		const folded = foldRequirements(ledger, typeof event.originalText === "string" ? event.originalText : event.text);
		if (folded.ledger === ledger) return;
		// A goal kickoff's sentences are also that goal's criteria: tag them so its gate owns them.
		const goal = /^\[goal-tracked (\S+)\]/.exec(event.text)?.[1];
		const added = new Set(folded.added.map((item) => item.id));
		ledger = goal ? { ...folded.ledger, items: folded.ledger.items.map((item) => added.has(item.id) ? { ...item, goal } : item) } : folded.ledger;
		save();
	});
	pi.on("context", (event) => {
		const text = renderRequirementLedger(ledger);
		const clean = event.messages.filter((m: any) => !(m.role === "custom" && m.customType === "requirement-ledger"));
		if (!text) return clean.length === event.messages.length ? undefined : { messages: clean };
		clean.push({ role: "custom", customType: "requirement-ledger", content: text, display: false, timestamp: 0 } as any);
		return { messages: clean };
	});
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "stop" || !ledger.items.length) return undefined;
		// A goal turns its kickoff's sentences into criteria and its completion
		// gate demands evidence for each, so the ledger defers on those items: no
		// second "not reported" footer while the goal runs (answers cite C#, not
		// R#), and the goal's achievement settles them. Later requests, and
		// requirements added mid-goal, keep the footer.
		const goal = latestGoal(ctx);
		if (goal?.status === "achieved" && ledger.items.some((item) => item.goal === goal.id)) {
			const items = ledger.items.filter((item) => item.goal !== goal.id);
			ledger = items.length ? { ...ledger, items } : { ...emptyRequirementLedger(), next: ledger.next };
			save();
			if (!items.length) return undefined;
		}
		const owned = (item: { goal?: string }) => !!item.goal && item.goal === goal?.id && (goal.status === "active" || goal.status === "paused");
		const answer = typeof message.content === "string" ? message.content
			: message.content.map((part: any) => (part?.type === "text" ? part.text : "")).join("\n");
		const settled = settleRequirements(ledger, answer);
		if (settled.ledger.items.length !== ledger.items.length || settled.ledger.unbounded !== ledger.unbounded) {
			ledger = settled.ledger;
			save();
		}
		const unreported = settled.open.filter((item) => !owned(item));
		const key = unreported.map((item) => item.id).join(",");
		// An open set is announced once; requirements the answer reports as not done leave the ledger, so each is shown once too.
		const fresh = unreported.length > 0 && key !== warnedKey;
		const disclosed = settled.notDone.filter((item) => !owned(item));
		if (!fresh && !disclosed.length) return undefined;
		if (fresh) warnedKey = key;
		const parts = [
			...(fresh ? [`⚠️ Requirements not reported in this answer (requirement ledger):\n${unreported.slice(0, 8).map((item) => `- ${item.id}: ${item.text.slice(0, 140)}`).join("\n")}${unreported.length > 8 ? `\n+${unreported.length - 8} more open` : ""}\nThey stay open until an answer maps them to evidence or states they are not done.`] : []),
			...(disclosed.length ? [`⚠️ Requirement ledger:\n${disclosed.slice(0, 8).map((item) => `- disclosed, not met: ${item.id} — ${item.reason.slice(0, 140)}`).join("\n")}${disclosed.length > 8 ? `\n+${disclosed.length - 8} more disclosed` : ""}`] : []),
		];
		const warning = `\n\n---\n${parts.join("\n")}`;
		const content = typeof message.content === "string" ? message.content + warning : [...message.content, { type: "text" as const, text: warning }];
		return { message: { ...message, content } } as { message: typeof message };
	});
}
