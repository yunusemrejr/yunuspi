/**
 * Check gate: code that changed after its last check is not done.
 *
 * At the end of a turn, one continuation names what changed without a passing
 * check (or the check that failed), what was changed but never looked at, and a
 * final report that puts part of the request off. Before a push or deploy, one
 * hold with the same facts. Each fires once per user prompt, never loops.
 * A user who says not to run tests or builds (or not to open a browser) silences
 * that part for the prompt.
 * When nothing of that is owed, finished work gets one self-review (lib/self-review.ts).
 * PI_CHECK_GATE=0 turns it all off; PI_LOOK_GATE=0 only the look part.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { armCheckGate, checkGateOn, clearHeld, finalTurn, isImageFile, isPublishCommand, lookGateOn, noteHeld, sharedCheckLedger, shellWrittenFiles, wasHeld } from "./lib/check-evidence.ts";
import { collectVerificationReceipts, resumesElsewhere } from "./lib/continuation-notice.ts";
import { isEditTool } from "./lib/moments.ts";
import { DELIVERY_VERSION, documentationGap, installedReview, readmeRequirement, repeatedPolicy, sourceOnlyRequest } from "./lib/delivery-review.ts";
import { isPromptAmendment } from "./lib/intent-context.ts";
import { slopGuidanceSignals } from "./lib/slop-guidance-signals.ts";
import { SELF_REVIEW, sharedSelfReview } from "./lib/self-review.ts";
import { isSessionStopped } from "./lib/session-stop.ts";
import { isDeployCommand } from "./lib/session-hooks.ts";
import { inspectChildResult } from "./lib/child-inspection.ts";
import { backupTargets, endBearings, type ReachFacts } from "./lib/bearings.ts";
import { isConfirmedPrintOnlyCss, uiPromptCue } from "./lib/ui-doctrine.ts";

const WRITE_TOOLS = new Set(["edit", "write"]);
/** Tools whose successful result shows pixels of the real output. */
const LOOK_TOOLS = new Set(["render_see", "ui_explore", "visual_review", "image_understand", "video_qa"]);
/** Tools whose result can show a background task as finished; the registry also announces every end on this channel. */
const BACKGROUND_TOOLS = new Set(["bg_wait", "bg_status", "bg_logs", "bg_kill"]);
const BG_TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";
const TASK_ENDED = new Set(["completed", "failed", "killed"]);
/** File times are coarse: an image written this close before the change still counts as made after it. */
const MTIME_SLACK_MS = 2000;

const textOf = (content: unknown): string => Array.isArray(content) ? content.map((part: any) => (part?.type === "text" ? part.text : "")).join("\n") : typeof content === "string" ? content : "";

/** True when the image file was written no earlier than `since` (epoch ms, less the slack). The path is read as the read tool reads it: `@` prefix, `~`, then cwd. An unreadable file is not a look. */
function writtenSince(path: string, cwd: string | undefined, since: number): boolean {
	try {
		const bare = path.replace(/^@/, "");
		const file = bare === "~" || bare.startsWith("~/") ? join(homedir(), bare.slice(1)) : resolve(cwd ?? process.cwd(), bare);
		return statSync(file).mtimeMs >= since - MTIME_SLACK_MS;
	} catch { return false; }
}

/** A finished background task: failed unless it completed with exit 0. Undefined while it runs. */
/** The last 16 KB of a finished task's output file: a piped check (`npm test | tail`) is judged by what it printed. */
const OUTPUT_TAIL_BYTES = 16_384;
function outputTail(file: string): string {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const size = statSync(file).size, length = Math.min(size, OUTPUT_TAIL_BYTES), buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer.toString("utf8");
	} catch { return ""; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

function taskEnd(task: any): { id: string; failed: boolean | undefined } | undefined {
	if (typeof task?.id !== "string" || !TASK_ENDED.has(task.status)) return undefined;
	return { id: task.id, failed: task.status !== "completed" ? true : typeof task.exitCode === "number" ? task.exitCode !== 0 : undefined };
}

function isLook(name: string, input: Record<string, unknown> | undefined, content: unknown, cwd: string | undefined, changedAt: number): boolean {
	if (LOOK_TOOLS.has(name)) return !["plan", "status", "list"].includes(String(input?.action ?? ""));
	if (name === "deliverable_check") return Array.isArray(content) && content.some((part: any) => part?.type === "image");
	if (name === "browser_session") return input?.action === "screenshot";
	if (name === "office_doc") return ["render", "inspect"].includes(String(input?.action ?? ""));
	if (name === "read") {
		// An image file already in the project shows nothing of this change: only one written since it counts.
		if (typeof input?.path === "string" && isImageFile(input.path)) return writtenSince(input.path, cwd, changedAt);
		return Array.isArray(content) && content.some((part: any) => part?.type === "image");
	}
	return false;
}

export default function checkGate(pi: ExtensionAPI, getReach?: (cwd: string) => ReachFacts | Promise<ReachFacts>): void {
	pi.on("tool_result", (event: any, ctx: any) => inspectChildResult(event, ctx?.cwd, process.env.PI_SUBAGENT_CHILD !== "1" ? sharedCheckLedger() : undefined));
	let guide: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		guide = undefined;
		if (!existsSync(join(agent, "installation.json"))) return;
		const review = installedReview(agent);
		guide = review.guide;
		pi.appendEntry?.(DELIVERY_VERSION, {
			role: process.env.PI_SUBAGENT_CHILD === "1" ? "delegate" : "main",
			trigger: "start", source: review.source,
		});
		if (review.source === "core") ctx?.ui?.notify?.("Delivery examples could not be verified. The core checks remain active. Run yunuspi update to restore the guide.", "warning");
	});
	pi.on("before_agent_start", event => {
		if (guide && !event.systemPrompt.includes(guide)) return { systemPrompt: event.systemPrompt + "\n\n" + guide };
	});
	// A child's caller checks its work.
	if (process.env.PI_SUBAGENT_CHILD === "1" || !checkGateOn()) return;
	const ledger = sharedCheckLedger();
	const selfReview = sharedSelfReview();
	armCheckGate();
	const switches = () => ({ check: checkGateOn(), look: lookGateOn() });
	let publishRan = false, subagents = 0;
	let uiPromptActive = false;
	let readmeRequired = false, readmeReported = false, sourceOnly = false;
	const candidates = new Map<string, string[]>();
	const reviewedCues = new Set<string>();
	const backups = new Set<string>(), unanswered: string[] = [];
	/** Browser sign-in copies: announced by the command review, kept once that command has run. */
	const reviewed = new Map<string, string[][]>(), signInCopies: string[][] = [];
	/** When the current prompt began: a spare copy older than this was not made by this run. */
	let factsSince = Date.now();
	const resetFacts = () => { publishRan = false; subagents = 0; backups.clear(); unanswered.length = 0; reviewed.clear(); signInCopies.length = 0; factsSince = Date.now(); };

	const resetReview = () => {
		candidates.clear();
		reviewedCues.clear();
		readmeRequired = readmeReported = sourceOnly = false;
	};
	for (const name of ["session_start", "session_switch", "session_tree"] as const) pi.on(name as any, () => {
		ledger.reset();
		resetReview();
		resetFacts();
		selfReview.newPrompt();
		finalTurn.report = "";
		finalTurn.stop = undefined;
	});
	pi.on("input", (event: any) => {
		if (event?.source === "extension") return;
		const prompt = typeof event.text === "string" ? event.text : "";
		if (!event.streamingBehavior && !isPromptAmendment(prompt)) resetReview();
		readmeRequired = readmeRequirement(prompt, readmeRequired);
		if (sourceOnlyRequest(prompt)) sourceOnly = true;
		else if (/\b(?:explain|markdown|code block|fenced)\b/i.test(prompt)) sourceOnly = false;
		readmeReported = false;
		uiPromptActive = uiPromptCue(prompt).strength !== "none";
		ledger.newPrompt(prompt);
		resetFacts();
		selfReview.newPrompt();
		clearHeld();
		finalTurn.report = "";
	});
	pi.on("message_end", (event: any) => {
		if (event?.message?.role !== "assistant") return;
		ledger.turnEnded();
		finalTurn.stop = event.message.stopReason;
		finalTurn.report = textOf(event.message.content);
	});
	// The registry announces each background task's end, also when the agent never asks.
	// Where each background check's output lives: its snapshot path is relative to the session folder it started in.
	const taskOutput = new Map<string, { file: string; active: boolean }>();
	const outputOf = (id: string) => { const task = taskOutput.get(id); return task ? outputTail(task.file) : ""; };
	const markEnded = (id: string) => { const task = taskOutput.get(id); if (task) task.active = false; };
	pi.events?.on?.(BG_TERMINAL_CHANNEL, (data: any) => {
		try {
			const end = taskEnd(data?.task);
			if (end) { ledger.backgroundEnded(end.id, { failed: end.failed, output: outputOf(end.id) }); markEnded(end.id); }
		} catch { /* a gate never breaks the task registry */ }
	});

	pi.events?.on?.("sign-in-copy", (data: any) => { if (typeof data?.toolCallId === "string" && Array.isArray(data.copies)) reviewed.set(data.toolCallId, data.copies); });

	pi.on("tool_result", async (event: any, ctx: any) => {
		const name = String(event.toolName ?? "");
		// A failed command may still have copied part of it; what is left on disk is checked at the end.
		signInCopies.push(...reviewed.get(event.toolCallId) ?? []);
		reviewed.delete(event.toolCallId);
		const input = event.input as Record<string, unknown> | undefined;
		const shellCommand = (name === "bash" || name === "bg_run") && typeof input?.command === "string" ? input.command : "";
		try {
			// A failed command that writes files still changed them: it ends the validity of an earlier pass, though it is no edit.
			const shellWrites = shellCommand !== "" && shellWrittenFiles(shellCommand).length > 0;
			const edited = event.isError !== true && (isEditTool(name) || shellWrites);
			selfReview.tool(edited, edited || shellWrites);
		} catch { /* never breaks a tool result */ }
		try {
			if (name === "ask_user" && !event.isError && ["auto", "dismissed"].includes(event.details?.outcome) && typeof event.details?.question === "string") unanswered.push(event.details.question);
			if (WRITE_TOOLS.has(name)) {
				const file = event.details?.fileMutation?.resolved ?? input?.path;
				if (!event.isError && typeof file === "string") {
					let visible = true;
					if (ctx?.cwd && /\.(?:css|scss|sass|less)$/i.test(file)) try { visible = !isConfirmedPrintOnlyCss(file, readFileSync(resolve(ctx.cwd, file), 'utf8'), ctx.cwd, { uiPromptActive }); } catch { /* retain the look when uncertain */ }
					ledger.change(file, ctx?.cwd, { visible }); publishRan = false;
					if (name === "write") candidates.delete(file);
					const snippets = name === "write" ? [input?.content] : Array.isArray(input?.edits) ? input.edits.slice(0, 32).map(e => e?.newText) : [input?.newText];
					for (const snippet of snippets) {
						if (typeof snippet !== "string") continue;
						const cues = slopGuidanceSignals(file, snippet).filter(c => c.skill === "delivery-review").map(c => c.check);
						if (/\.[cm]?js$/i.test(file) && name === "write") {
							const policy = await repeatedPolicy(snippet);
							if (policy) cues.push(policy);
						}
						if (cues.length && candidates.size < 32) candidates.set(file, [...new Set([...(candidates.get(file) ?? []), ...cues])]);
					}
				}
				return;
			}
			if (!event.isError && isLook(name, input, event.content, ctx?.cwd, ledger.visibleChangedAt())) ledger.look();
			if (BACKGROUND_TOOLS.has(name) && !event.isError) {
				const carried = [event.details?.providerOutcome, event.details?.task, ...(Array.isArray(event.details?.tasks) ? event.details.tasks : [])].filter(Boolean);
				// Status and wait messages describe the task; only logs contain its output.
				const output = name === "bg_logs" && carried.length === 1 ? textOf(event.content) : "";
				for (const task of carried) {
					const end = taskEnd(task);
					if (end) { ledger.backgroundEnded(end.id, { failed: end.failed, output: [output, outputOf(end.id)].filter(Boolean).join("\n") }); markEnded(end.id); }
				}
			}
			const command = typeof input?.command === "string" ? input.command : "";
			if (name !== "bash" && name !== "bg_run" || !command) return;
			if (!event.isError) {
				for (const file of shellWrittenFiles(command)) { ledger.change(file, ctx?.cwd); publishRan = false; }
				for (const target of backupTargets(command)) backups.add(resolve(ctx?.cwd ?? process.cwd(), target));
				if (isPublishCommand(command) || isDeployCommand("bash", { command })) publishRan = true;
			}
			const exit = event.details?.exitCode;
			const output = textOf(event.content);
			const task = name === "bg_run" ? event.details?.task : undefined;
			if (typeof task?.id === "string" && typeof task.outputPath === "string" && ctx?.cwd) {
				if (!taskOutput.has(task.id) && taskOutput.size >= 32) {
					const victim = [...taskOutput].find(([, entry]) => !entry.active)?.[0] ?? taskOutput.keys().next().value!;
					taskOutput.delete(victim);
				}
				taskOutput.set(task.id, { file: resolve(ctx.cwd, task.outputPath), active: !taskEnd(task) });
			}
			// A command managed bash moved to the background has no result yet: it proves nothing until it ends.
			if (name === "bash" && output.includes("[managed bash] Still running — detached")) return;
			const outcome = ledger.check(command, { failed: event.isError === true || typeof exit === "number" && exit !== 0, output, background: name === "bg_run", taskId: name === "bg_run" ? event.details?.task?.id : undefined });
			// A pass that wrote no file is evidence for the edit before it; an output file is a new edit.
			if (outcome?.kind === "pass" && typeof event.toolCallId === "string" && !shellWrittenFiles(command).length) selfReview.passed(event.toolCallId);
		} catch { /* a gate never breaks a tool result */ }
	});

	pi.on("tool_call", (event: any) => {
		if (event.toolName === "subagent") subagents++;
		// A push started with bg_run is still a push.
		if (event.toolName !== "bash" && event.toolName !== "bg_run") return;
		try { if (typeof event.toolCallId === "string") selfReview.started(event.toolCallId); } catch { /* never wedges a command */ }
		const command = typeof event.input?.command === "string" ? event.input.command : "";
		if (!command || wasHeld(command) || !isPublishCommand(command) && !isDeployCommand("bash", { command })) return;
		try {
			const hold = ledger.beforePublish(switches());
			if (hold) { noteHeld(command); return { block: true, reason: hold }; }
		} catch { /* never wedge a publish on a gate failure */ }
	});

	pi.on("agent_settled", async (_event: any, ctx: any) => {
		try {
			// A stopped, interrupted or still-running session is not a finish.
			if (finalTurn.stop !== "stop" || isSessionStopped(ctx) || ctx?.signal?.aborted || ctx?.hasPendingMessages?.() || resumesElsewhere(ctx?.sessionManager)) return;
			// The UI/SVG verification owner asks for the look itself, with its own bounded rounds.
			// A taste outage owns nothing: with the taste agent down, this gate asks for the look itself.
			const lookOwned = collectVerificationReceipts(8, ctx.sessionManager).some(receipt => receipt.source === "creative" || (receipt.source === "taste" && receipt.state !== "outage"));
			// One continuation per settle: the review waits until the gate itself has nothing to say.
			let reach: ReachFacts = { root: null, remote: null, unpushed: null, liveSigns: [], cacheLayers: [] };
			try { reach = getReach ? await getReach(ctx.cwd) : (await import("./lib/bearings.ts")).reachFacts(ctx.cwd); } catch { /* keep the existing check and review gates available */ }
			const runState = (globalThis as any)[Symbol.for("yunus-pi.run.v1")];
			const minutes = typeof runState === "function" ? runState(ctx)?.minutes ?? 0 : 0;
			const home = homedir();
			const fresh = (file: string) => { try { return statSync(file).ctimeMs >= factsSince - 2_000; } catch { return false; } };
			const short = (file: string) => file === home ? "~" : file.startsWith(home + "/") ? "~" + file.slice(home.length) : file;
			const remaining = [...backups].filter(fresh).map(short);
			const signIns = [...new Set(signInCopies.flatMap(places => places.find(fresh) ?? []))].map(short);
			const bearings = endBearings({ changed: ledger.snapshot().anyThisPrompt, remote: reach.remote, unpushed: reach.unpushed, liveSigns: reach.liveSigns, cacheLayers: reach.cacheLayers, publishRan, backups: remaining, signInCopies: signIns, unanswered, subagents, minutes });
			const reminders: string[] = [];
			const answer = finalTurn.report.length <= 24_000 ? finalTurn.report.trim() : "";
			const fence = /```(?:js|javascript|mjs|cjs)?[ \t]*\r?\n([\s\S]+?)\n```/i.exec(answer);
			const module = fence && (sourceOnly || fence[0] === answer) ? fence[1] : answer;
			if (!reviewedCues.has("answer-policy") && /^(?:export|import|function|const)\b/.test(module)) {
				const policy = await repeatedPolicy(module);
				if (policy) {
					reviewedCues.add("answer-policy");
					reminders.push(policy);
				}
			}
			if (sourceOnly && fence && !reviewedCues.has("answer-format")) {
				reviewedCues.add("answer-format");
				reminders.push("TXT3. Return only the requested JavaScript source. Omit Markdown fences, notes and commentary. The entire reply must work as the file.");
			}
			const missing = documentationGap(ctx.cwd, readmeRequired && !readmeReported);
			if (missing.length) { reminders.push(missing[0].line); readmeReported = true; }
			for (const [file, checks] of candidates) for (const check of checks) {
				const key = file + "\0" + check;
				if (reviewedCues.has(key) || reminders.length >= 5) continue;
				reviewedCues.add(key);
				reminders.push(short(file) + " — " + check);
			}
			if (reminders.length) {
				pi.appendEntry?.(DELIVERY_VERSION, {
					role: "main", trigger: "settle", outcome: "review_requested",
					checks: [...new Set(reminders.flatMap(line => line.match(/\b(?:UI|TXT|ENG)\d+\b/g) ?? []))],
				});
			}
			const guidance = ledger.finish(switches(), lookOwned, finalTurn.report, bearings);
			const text = [guidance, reminders.length ? `[${DELIVERY_VERSION}] Check the current result. Record any exception and verify corrections.\n${reminders.join("\n")}` : ""].filter(Boolean).join("\n") || (selfReview.take("settle") ? SELF_REVIEW : "");
			if (!text) return;
			await pi.sendMessage({ customType: "check-gate", content: text, display: false }, { deliverAs: "followUp", triggerTurn: true });
		} catch { /* a gate failure must never wedge the session */ }
	});
}
