/**
 * Wires the needed check (needed.ts) to the session. It is an extension of its
 * own because reminders.ts and session-facts.ts stand down inside a subagent,
 * and a worker is held against its brief by the same check.
 *
 * The note rides on the tool result that crossed the sign: the model reads it
 * with that result, before its next step, and nothing is blocked or queued.
 */
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { askJev, FIRST_MODEL } from "./lib/jev-client.ts";
import { redactSecrets } from "./lib/memory-redaction.ts";
import { askTypedDecision } from "./lib/micro-intelligence/jev-decisions.ts";
import { goalIsLive, restoreGoal } from "./lib/goal-state.ts";
import { Needed, type DetourAsk } from "./lib/needed.ts";

const DECISION_TIMEOUT_MS = 1_500;
/** A worker asks rarely and nobody waits on its turn: room for the cheap decider and then Jev. */
const WORKER_DECISION_TIMEOUT_MS = 3_000;
/** A brief that says it must not leave the machine, in any of the usual spellings. */
const SENSITIVE_BRIEF = /^\s*(?:[-*]\s*)?sensitive\s*:\s*yes\b/im;

export default function neededCheck(pi: ExtensionAPI): void {
	const worker = process.env.PI_SUBAGENT_CHILD === "1";
	/** Sensitive at start covers a nested child whose ancestor already declared its brief sensitive. */
	const sensitiveFromAncestor = process.env.PI_DECISIONS_SENSITIVE === "1";
	let brief: string | undefined;
	let reported = false;
	const report = (error: unknown): void => {
		if (reported) return;
		reported = true;
		try {
			console.error(`[needed] the check failed and stays out of the way: ${error instanceof Error ? error.name : "error"}`);
		} catch {
			/* logging itself must never throw */
		}
	};

	/** The cheap first decider is for a plain worker whose brief may leave the machine. */
	const firstAllowed = (): boolean =>
		worker
		&& brief !== undefined
		&& brief.trim() !== ""
		&& !(sensitiveFromAncestor || process.env.PI_DECISIONS_SENSITIVE === "1")
		&& !SENSITIVE_BRIEF.test(brief)
		&& redactSecrets(brief) === brief;

	const ask: DetourAsk = async (state, signal) => {
		const judged = await askTypedDecision("detour", { state }, {
			judge: (site, evidence, questions, options) => askJev(site, evidence, questions, {
				pi, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal, timeoutMs: worker ? WORKER_DECISION_TIMEOUT_MS : DECISION_TIMEOUT_MS,
				...(firstAllowed() ? { first: FIRST_MODEL } : {}),
			}),
		});
		const probability = judged.verdict?.detour;
		return judged.ok && typeof probability === "number" ? probability : undefined;
	};
	const needed = new Needed({ worker, ask });
	/** The live goal is the request the work is held against; what the person types later is added to it. */
	const standing = (ctx: any): void => {
		try {
			const goal = restoreGoal(ctx?.sessionManager?.getBranch?.() ?? []);
			needed.standing(goalIsLive(goal) ? goal.text : undefined);
		} catch (error) {
			report(error);
		}
	};

	const reset = (): void => {
		needed.end();
		brief = undefined;
	};
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_compact", () => { brief = undefined; });
	pi.on("session_shutdown", reset);

	// The main agent's request is its live goal, else what the person typed; a machine message (a worker's
	// report) is not one. A worker's request is its brief: the first prompt it is given.
	pi.on("input", (event: any, ctx: any) => {
		try {
			standing(ctx);
			if (event?.source !== "extension") needed.request(String(event?.originalText ?? event?.text ?? ""));
		} catch (error) {
			report(error);
		}
		return undefined;
	});
	if (worker) {
		pi.on("before_agent_start", (event: any) => {
			try {
				const prompt = String(event?.prompt ?? "");
				brief = prompt;
				// Sticky, and inherited by nested children: a later plain message does not undo it.
				if (SENSITIVE_BRIEF.test(prompt) || redactSecrets(prompt) !== prompt) process.env.PI_DECISIONS_SENSITIVE = "1";
				needed.request(prompt);
			} catch (error) {
				report(error);
			}
			return undefined;
		});
	}

	pi.on("tool_result", async (event: any, ctx: any) => {
		try {
			standing(ctx);
			const note = await needed.observe(event, ctx?.cwd ?? process.cwd());
			if (note) return { content: [...(event.content ?? []), { type: "text" as const, text: note }] };
		} catch (error) {
			report(error);
		}
		return undefined;
	});
}
