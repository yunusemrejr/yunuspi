/**
 * Per-child circuit breakers.
 *
 * A child that is alive but useless is the most expensive failure mode in a
 * fan-out: it holds a slot, keeps the group "running", and burns budget until
 * the run-wide deadline finally kills it. Until now the only bound was that
 * deadline plus launch-time budgets; nothing ended a child that was looping,
 * hammering a dead provider, or silently idle.
 *
 * These breakers are evaluated from observations the runner already collects.
 * Each one trips independently and reports a reason; the runner decides how to
 * stop the child (per-child stop) and records the reason as the terminal cause.
 *
 * No I/O. `now` is always supplied by the caller; the awake clock only credits time the machine
 * spent suspended, so a laptop sleep never counts as a child's silence.
 */
import { awakeClock, type AwakeClock } from "../../../../lib/awake-clock.ts";

export type ChildBreakerReason =
	| "provider_failure_streak"
	| "tool_failure_streak"
	| "no_useful_progress"
	| "excessive_tool_calls"
	| "excessive_turns"
	| "stale_activity"
	| "runaway_cost";

/** How often a running group evaluates its children's breakers. */
export const CHILD_BREAKER_EVAL_INTERVAL_MS = 15_000;

export interface ChildBreakerPolicy {
	/** Consecutive provider/transport failures before tripping. */
	maxConsecutiveProviderFailures: number;
	/** Consecutive tool failures before tripping. */
	maxConsecutiveToolFailures: number;
	/** No new tokens, tool calls, output or turns within this window. */
	noProgressMs: number;
	/** Hard cap on model turns for one child. */
	maxTurns: number;
	/** Hard cap on tool calls for one child, independent of model turns. */
	maxToolCalls: number;
	/** No activity at all (no event, no output) within this window. */
	staleActivityMs: number;
	/** Per-child spend ceiling. The only hard spend wall: stop a runaway child
	 *  before it burns "tens of dollars for no reason". */
	maxCostUsd: number;
	/** Tool calls a child may still make after the wrap-up steer at
	 *  `maxToolCalls`, so it can return its findings instead of losing them. */
	wrapUpGraceToolCalls: number;
}

/**
 * Deliberately generous defaults: these end children that are provably stuck,
 * not children that are merely slow. The run-wide deadline remains the outer
 * bound; breakers fire well before it when a child stops making progress.
 * `maxCostUsd` is a runaway guard, not a $/M price policy.
 */
export const DEFAULT_CHILD_BREAKER_POLICY: ChildBreakerPolicy = {
	maxConsecutiveProviderFailures: 4,
	maxConsecutiveToolFailures: 8,
	noProgressMs: 15 * 60_000,
	maxToolCalls: 48,
	maxTurns: 400,
	staleActivityMs: 20 * 60_000,
	maxCostUsd: 15,
	wrapUpGraceToolCalls: 12,
};

export interface ChildBreakerObservation {
	now: number;
	startedAt?: number;
	/** Last event of any kind from the child (tool start/end, message, usage). */
	lastActivityAt?: number;
	/** Last event that advanced the work: new tokens, a completed tool call, new output, or a new turn. */
	lastProgressAt?: number;
	consecutiveProviderFailures?: number;
	consecutiveToolFailures?: number;
	turns?: number;
	toolCalls?: number;
	outputChars?: number;
	tokens?: number;
	costUsd?: number;
	/** True once the child ended; breakers never apply to a terminal child. */
	terminal?: boolean;
	/** A stop/timeout already requested — a second opinion is noise. */
	stopRequested?: boolean;
	/** The tool-call wrap-up steer was already sent to this child. */
	wrapUpRequested?: boolean;
	/** Tool calls still running. A call that declared a timeout holds the idle clocks until that timeout has passed. */
	toolsInFlight?: Array<{ startedAt: number; timeoutMs?: number }>;
}

/** Extra time after a tool's own timeout before the idle clocks run again: the tool needs it to be killed and reported. */
export const TOOL_TIMEOUT_MARGIN_MS = 2 * 60_000;

/** The timeout a tool call declared for itself, in ms. Only bash takes one (`timeout`, in seconds); other calls are unbounded. */
export function explicitToolTimeoutMs(toolName: string, args: unknown): number | undefined {
	if (toolName !== "bash" || typeof args !== "object" || args === null) return undefined;
	const seconds = (args as { timeout?: unknown }).timeout;
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

export type ChildBreakerVerdict =
	| { tripped: false; wrapUp?: { detail: string } }
	| { tripped: true; reason: ChildBreakerReason; detail: string; evidence: Record<string, number | string> };

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function positiveIntEnv(value: unknown, fallback: number): number {
	const parsed = typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Policy overrides from the environment (thresholds only; never disables a breaker class silently). */
export function resolveChildBreakerPolicy(env: NodeJS.ProcessEnv = process.env, base: ChildBreakerPolicy = DEFAULT_CHILD_BREAKER_POLICY): ChildBreakerPolicy {
	return {
		maxConsecutiveProviderFailures: positiveIntEnv(env.PI_SUBAGENT_MAX_PROVIDER_FAILURES, base.maxConsecutiveProviderFailures),
		maxConsecutiveToolFailures: positiveIntEnv(env.PI_SUBAGENT_MAX_TOOL_FAILURES, base.maxConsecutiveToolFailures),
		noProgressMs: positiveIntEnv(env.PI_SUBAGENT_NO_PROGRESS_MS, base.noProgressMs),
		maxToolCalls: positiveIntEnv(env.PI_SUBAGENT_MAX_CHILD_TOOLS, base.maxToolCalls),
		maxTurns: positiveIntEnv(env.PI_SUBAGENT_MAX_TURNS, base.maxTurns),
		staleActivityMs: positiveIntEnv(env.PI_SUBAGENT_STALE_ACTIVITY_MS, base.staleActivityMs),
		maxCostUsd: Number.isFinite(Number(env.PI_SUBAGENT_MAX_CHILD_COST_USD)) && Number(env.PI_SUBAGENT_MAX_CHILD_COST_USD) > 0
			? Number(env.PI_SUBAGENT_MAX_CHILD_COST_USD)
			: base.maxCostUsd,
		wrapUpGraceToolCalls: positiveIntEnv(env.PI_SUBAGENT_WRAP_UP_GRACE_TOOLS, base.wrapUpGraceToolCalls),
	};
}

/**
 * Evaluate every breaker. First trip wins; the runner stops the child once.
 * A child that already ended or is already being stopped is never tripped.
 */
export function evaluateChildBreakers(
	observation: ChildBreakerObservation,
	policy: ChildBreakerPolicy = DEFAULT_CHILD_BREAKER_POLICY,
	clock: Pick<AwakeClock, "credit"> = awakeClock,
): ChildBreakerVerdict {
	if (observation.terminal || observation.stopRequested) return { tripped: false };
	const now = num(observation.now) || Date.now();
	/** A timestamp moved forward by the suspend time after it: silence counts awake time only. */
	const awakeAt = (at: number): number => (at > 0 ? clock.credit(at, now) : at);
	// Idle clocks pause only while every running call is bounded by its own timeout; an unbounded call pauses nothing.
	const toolsInFlight = observation.toolsInFlight ?? [];
	const idleClocksHeld = toolsInFlight.length > 0 && toolsInFlight.every((call) =>
		call.timeoutMs !== undefined && call.timeoutMs > 0 && now - awakeAt(call.startedAt) <= call.timeoutMs + TOOL_TIMEOUT_MARGIN_MS);

	if (num(observation.consecutiveProviderFailures) >= Math.max(1, policy.maxConsecutiveProviderFailures)) {
		return {
			tripped: true,
			reason: "provider_failure_streak",
			detail: `Provider/transport failed ${num(observation.consecutiveProviderFailures)} times in a row; the route is not recovering on its own.`,
			evidence: { consecutiveProviderFailures: num(observation.consecutiveProviderFailures), limit: policy.maxConsecutiveProviderFailures },
		};
	}
	if (num(observation.consecutiveToolFailures) >= Math.max(1, policy.maxConsecutiveToolFailures)) {
		return {
			tripped: true,
			reason: "tool_failure_streak",
			detail: `${num(observation.consecutiveToolFailures)} consecutive tool-call failures; the child is looping on a broken tool.`,
			evidence: { consecutiveToolFailures: num(observation.consecutiveToolFailures), limit: policy.maxConsecutiveToolFailures },
		};
	}
	if (policy.maxTurns > 0 && num(observation.turns) >= policy.maxTurns) {
		return {
			tripped: true,
			reason: "excessive_turns",
			detail: `Child reached ${num(observation.turns)} turns (limit ${policy.maxTurns}).`,
			evidence: { turns: num(observation.turns), limit: policy.maxTurns },
		};
	}
	// The tool-call budget is soft first: the child is steered to finish and
	// report what it has, and is only stopped if it keeps going past the grace.
	const hardToolLimit = policy.maxToolCalls + (observation.wrapUpRequested ? Math.max(0, policy.wrapUpGraceToolCalls) : 0);
	if (policy.maxToolCalls > 0 && num(observation.toolCalls) >= hardToolLimit) {
		if (!observation.wrapUpRequested && policy.wrapUpGraceToolCalls > 0) {
			return { tripped: false, wrapUp: { detail: `Child reached ${num(observation.toolCalls)} tool calls (budget ${policy.maxToolCalls}).` } };
		}
		return {
			tripped: true,
			reason: "excessive_tool_calls",
			detail: `Child reached ${num(observation.toolCalls)} tool calls (limit ${hardToolLimit}${observation.wrapUpRequested ? " after the wrap-up request" : ""}).`,
			evidence: { toolCalls: num(observation.toolCalls), limit: hardToolLimit },
		};
	}
	if (policy.maxCostUsd > 0 && num(observation.costUsd) >= policy.maxCostUsd) {
		return {
			tripped: true,
			reason: "runaway_cost",
			detail: `Child spent $${num(observation.costUsd).toFixed(2)} (limit $${policy.maxCostUsd.toFixed(2)}).`,
			evidence: { costUsd: num(observation.costUsd), limit: policy.maxCostUsd },
		};
	}
	const lastProgressAt = awakeAt(num(observation.lastProgressAt) || num(observation.lastActivityAt) || num(observation.startedAt));
	if (!idleClocksHeld && policy.noProgressMs > 0 && lastProgressAt > 0 && now - lastProgressAt >= policy.noProgressMs) {
		return {
			tripped: true,
			reason: "no_useful_progress",
			detail: `No new tokens, tool results, output or turns for ${Math.round((now - lastProgressAt) / 1000)}s.`,
			evidence: { idleMs: now - lastProgressAt, limitMs: policy.noProgressMs },
		};
	}
	const lastActivityAt = awakeAt(num(observation.lastActivityAt) || num(observation.lastProgressAt) || num(observation.startedAt));
	if (!idleClocksHeld && policy.staleActivityMs > 0 && lastActivityAt > 0 && now - lastActivityAt >= policy.staleActivityMs) {
		return {
			tripped: true,
			reason: "stale_activity",
			detail: `No activity from the child for ${Math.round((now - lastActivityAt) / 1000)}s; the slot is effectively dead.`,
			evidence: { idleMs: now - lastActivityAt, limitMs: policy.staleActivityMs },
		};
	}
	return { tripped: false };
}
