import type { ControlEvent } from "../../shared/types.ts";
import { buildControlEvent, deriveActivityState, shouldEmitOpenToolAttention } from "../shared/subagent-control.ts";
import { extractToolArgsPreview } from "../../shared/utils.ts";
import { createMutatingFailureState, didMutatingToolFail, nextLongRunningTrigger, recordMutatingFailure, resetMutatingFailureState, resolveCurrentPath, shouldEscalateMutatingFailures, summarizeRecentMutatingFailures } from "../shared/long-running-guard.ts";
import { createOpenToolCalls } from "../shared/tool-timeout.ts";
import type { AttemptContext } from "./attempt-launch.ts";
import type { AttemptUpdates } from "./attempt-updates.ts";

export interface PendingToolResult { tool: string; path?: string; mutates: boolean; startedAt?: number }

/** Which tools are open, and when the caller should be told the child is stuck or long-running. */
export function createAttemptActivity({ agent, task, options, result, progress, startTime }: AttemptContext, thinking: string | undefined, { controlConfig, emitControlEvent }: AttemptUpdates) {
	let activeLongRunningNotified = false;
	type ActiveToolCall = { tool: string; args: string; startedAt: number; path?: string };
	const openCalls = createOpenToolCalls<ActiveToolCall>();
	const latestActiveToolCall = (): ActiveToolCall | undefined => openCalls.values().sort((left, right) => right.startedAt - left.startedAt)[0];
	const refreshCurrentTool = (): void => {
		const active = latestActiveToolCall();
		if (!active) {
			progress.currentTool = undefined;
			progress.currentToolArgs = undefined;
			progress.currentToolStartedAt = undefined;
			progress.currentPath = undefined;
			return;
		}
		progress.currentTool = active.tool;
		progress.currentToolArgs = active.args;
		progress.currentToolStartedAt = active.startedAt;
		progress.currentPath = active.path;
	};
	const start = (event: { toolCallId?: unknown; toolName: string }, args: Record<string, unknown>, now: number): ActiveToolCall => {
		const path = resolveCurrentPath(event.toolName, args);
		const active: ActiveToolCall = {
			tool: event.toolName,
			args: extractToolArgsPreview(args),
			startedAt: now,
			...(path !== undefined ? { path } : {}),
		};
		openCalls.add(event, active);
		refreshCurrentTool();
		return active;
	};
	const finish = (event: { toolCallId?: unknown; toolName?: unknown }, now: number): boolean => {
		const ended = openCalls.takeFor(event);
		if (ended) progress.recentTools.push({ tool: ended.tool, args: ended.args, endMs: now });
		return Boolean(ended);
	};
	const openToolAttentionTarget = (now: number): ActiveToolCall | undefined => openCalls.values()
		.filter((active) => shouldEmitOpenToolAttention({ config: controlConfig, currentTool: active.tool, currentToolStartedAt: active.startedAt, now }))
		.sort((left, right) => left.startedAt - right.startedAt)[0];
	const mutatingFailures = createMutatingFailureState();
	const mutatingFailureWindowMs = 5 * 60_000;
	const currentToolDurationMs = (now: number) => progress.currentToolStartedAt ? Math.max(0, now - progress.currentToolStartedAt) : undefined;
	/** Moves the child to a new activity state and reports it; returns the state it left. */
	const enterState = (now: number, state: "needs_attention" | "active_long_running", detail: Partial<Parameters<typeof buildControlEvent>[0]>) => {
		const previous = progress.activityState;
		progress.activityState = state;
		emitControlEvent(buildControlEvent({
			type: state,
			from: previous,
			to: state,
			runId: options.runId,
			agent: agent.name,
			index: options.index,
			ts: now,
			turns: result.usage.turns,
			tokens: progress.tokens,
			toolCount: progress.toolCount,
			currentTool: progress.currentTool,
			currentToolDurationMs: currentToolDurationMs(now),
			currentPath: progress.currentPath,
			taskPreview: task,
			...detail,
		}));
		return previous;
	};
	const emitNeedsAttention = (now: number, input: { message?: string; reason?: ControlEvent["reason"]; recentFailureSummary?: string; currentTool?: string; currentPath?: string; currentToolDurationMs?: number } = {}): boolean => {
		if (!controlConfig.enabled) return false;
		return enterState(now, "needs_attention", {
			lastActivityAt: progress.lastActivityAt,
			message: input.message,
			reason: input.reason ?? "idle",
			currentTool: input.currentTool ?? progress.currentTool,
			currentToolDurationMs: input.currentToolDurationMs ?? currentToolDurationMs(now),
			currentPath: input.currentPath ?? progress.currentPath,
			recentFailureSummary: input.recentFailureSummary,
		}) !== "needs_attention";
	};
	const emitActiveLongRunning = (now: number, reason: ControlEvent["reason"]): boolean => {
		if (!controlConfig.enabled || activeLongRunningNotified || progress.activityState === "needs_attention") return false;
		activeLongRunningNotified = true;
		enterState(now, "active_long_running", { message: `${agent.name} is still active but long-running`, reason, elapsedMs: now - startTime });
		return true;
	};
	const updateActivityState = (now: number): boolean => {
		if (!controlConfig.enabled) return false;
		const idleState = deriveActivityState({
			config: controlConfig,
			startedAt: startTime,
			lastActivityAt: progress.lastActivityAt,
			currentTool: progress.currentTool,
			thinking,
			taskPreview: task,
			now,
		});
		if (idleState === "needs_attention") {
			return progress.activityState === "needs_attention" ? false : emitNeedsAttention(now);
		}
		const toolAttentionTarget = progress.activityState !== "needs_attention" ? openToolAttentionTarget(now) : undefined;
		if (toolAttentionTarget) {
			const durationMs = Math.max(0, now - toolAttentionTarget.startedAt);
			return emitNeedsAttention(now, {
				message: `${agent.name} has had tool '${toolAttentionTarget.tool}' open for ${Math.floor(durationMs / 1000)}s`,
				reason: "tool_open_threshold",
				currentTool: toolAttentionTarget.tool,
				currentPath: toolAttentionTarget.path,
				currentToolDurationMs: durationMs,
			});
		}
		const activeReason = nextLongRunningTrigger(controlConfig, {
			startedAt: startTime,
			now,
			turns: result.usage.turns,
			tokens: progress.tokens,
		});
		return activeReason ? emitActiveLongRunning(now, activeReason) : false;
	};
	const noteToolResult = (toolSnapshot: PendingToolResult | undefined, resultText: string, now: number): void => {
		if (toolSnapshot?.mutates && didMutatingToolFail(resultText)) {
			recordMutatingFailure(mutatingFailures, {
				tool: toolSnapshot.tool,
				path: toolSnapshot.path,
				error: resultText.split("\n").find((line) => line.trim())?.trim().slice(0, 180) ?? "mutating tool failed",
				ts: now,
			}, mutatingFailureWindowMs);
			if (shouldEscalateMutatingFailures(mutatingFailures, controlConfig.failedToolAttemptsBeforeAttention)) {
				emitNeedsAttention(now, {
					message: `${agent.name} needs attention after repeated mutating tool failures`,
					reason: "tool_failures",
					currentTool: toolSnapshot.tool,
					currentPath: toolSnapshot.path,
					currentToolDurationMs: toolSnapshot.startedAt ? Math.max(0, now - toolSnapshot.startedAt) : undefined,
					recentFailureSummary: summarizeRecentMutatingFailures(mutatingFailures),
				});
			}
		} else if (toolSnapshot?.mutates) {
			resetMutatingFailureState(mutatingFailures);
		}
	};
	return { start, finish, refresh: refreshCurrentTool, clear: openCalls.clear, update: updateActivityState, noteToolResult };
}
