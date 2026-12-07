import type { RunSyncOptions } from "../../shared/types.ts";
import { effectiveToolTimeoutMs, formatToolTimeoutMessage, createOpenToolCalls } from "../shared/tool-timeout.ts";
import { trySignalChild } from "../../shared/post-exit-stdio-guard.ts";
import type { ChildProcess } from "node:child_process";
import type { AttemptContext } from "./attempt-launch.ts";

export function formatTimeoutMessage(timeoutMs: number): string {
	return `Subagent timed out after ${timeoutMs}ms.`;
}

export function resolveAttemptTimeout(options: RunSyncOptions): { timeoutMs: number; remainingMs: number; message: string } | undefined {
	if (options.timeoutMs === undefined) return undefined;
	const deadlineAt = options.deadlineAt ?? Date.now() + options.timeoutMs;
	return {
		timeoutMs: options.timeoutMs,
		remainingMs: Math.max(0, deadlineAt - Date.now()),
		message: formatTimeoutMessage(options.timeoutMs),
	};
}

/** The run deadline and the per-tool deadlines of one attempt; either one stops the child. */
export function createAttemptTimeouts({ options, result, progress, startTime }: AttemptContext, input: {
	proc: ChildProcess;
	deadlineAt: number | undefined;
	isOver: () => boolean;
	isInterrupted: () => boolean;
	fireUpdate: () => void;
}) {
	const { proc, deadlineAt, isOver, isInterrupted, fireUpdate } = input;
	let runTimer: NodeJS.Timeout | undefined;
	let cancelRunKill = () => {};
	let cancelToolKill = () => {};
	const toolTimers = createOpenToolCalls<NodeJS.Timeout>();

	/** Fails the attempt, then SIGINT now, SIGTERM after 1 s and SIGKILL after 4 s. Returns the cancel. */
	const expire = (message: string): (() => void) => {
		result.timedOut = true;
		result.error = message;
		result.finalOutput = message;
		progress.status = "failed";
		progress.error = message;
		progress.durationMs = Date.now() - startTime;
		fireUpdate();
		trySignalChild(proc, "SIGINT");
		const timers = ([["SIGTERM", 1000], ["SIGKILL", 4000]] as const).map(([signal, delayMs]) => {
			const timer = setTimeout(() => {
				if (!isOver()) trySignalChild(proc, signal);
			}, delayMs);
			timer.unref?.();
			return timer;
		});
		return () => timers.forEach((timer) => clearTimeout(timer));
	};
	const clearTool = (event: { toolCallId?: unknown; toolName?: unknown }): void => clearTimeout(toolTimers.takeFor(event));
	const clearTools = (): void => {
		for (const timer of toolTimers.values()) clearTimeout(timer);
		toolTimers.clear();
		cancelToolKill();
	};
	const clearRun = (): void => {
		clearTimeout(runTimer);
		cancelRunKill();
	};
	const startRun = (runTimeout: ReturnType<typeof resolveAttemptTimeout>): void => {
		if (!runTimeout) return;
		runTimer = setTimeout(() => {
			if (isOver() || isInterrupted()) return;
			clearTools();
			cancelRunKill = expire(runTimeout.message);
		}, runTimeout.remainingMs);
		runTimer.unref?.();
	};
	const armTool = (event: { toolCallId?: unknown; toolName: string }): void => {
		const timeoutForTool = effectiveToolTimeoutMs(event.toolName, options.toolTimeoutMs);
		if (timeoutForTool === undefined) return;
		const runRemaining = deadlineAt === undefined ? undefined : Math.max(0, deadlineAt - Date.now());
		if (runRemaining !== undefined && timeoutForTool >= runRemaining) return;
		const toolName = event.toolName;
		const timer = setTimeout(() => {
			toolTimers.take(key);
			if (isOver() || isInterrupted()) return;
			cancelToolKill = expire(formatToolTimeoutMessage(toolName, timeoutForTool));
		}, timeoutForTool);
		timer.unref?.();
		const key = toolTimers.add(event, timer);
	};
	return { startRun, clearRun, armTool, clearTool, clearTools };
}
