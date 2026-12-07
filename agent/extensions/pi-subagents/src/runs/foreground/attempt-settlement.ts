import { hasEmptyTerminalAssistantResponse } from "../../shared/utils.ts";
import { trySignalChild } from "../../shared/post-exit-stdio-guard.ts";
import { formatProcessSignalError, isUnexplainedProcessSignal } from "../shared/process-signal.ts";
import { INCOMPLETE_CHILD_ASSISTANT_RESPONSE } from "../shared/subagent-startup-retry.ts";
import { projectChildLifecycle, type ChildLifecycleAction, type ChildLifecycleState } from "../shared/child-protocol.ts";
import { acceptChildWatchdogEvent, childWatchdogIsActive, type ChildWatchdogStateSnapshot } from "../../watchdog/child-status.ts";
import type { ChildProcess } from "node:child_process";
import { ASSISTANT_RESPONSE_PENDING, type AttemptContext, type PreparedLaunch } from "./attempt-launch.ts";

const FINAL_STOP_GRACE_MS = 1000;
export const HARD_KILL_MS = 3000;

/** Makes sure a child that reported its end really exits, and reads what its exit means. */
export function createChildSettlement({ agent, options, result, progress }: AttemptContext, input: {
	proc: ChildProcess;
	childWatchdog: PreparedLaunch["childWatchdog"];
	isOver: () => boolean;
	isChildExited: () => boolean;
	hasAssistantError: () => boolean;
	fireUpdate: () => void;
}) {
	const { proc, childWatchdog, isOver, fireUpdate } = input;
	// If the child emits a terminal assistant stop but never exits,
	// give it a short grace period to flush naturally, then clean it up.
	let forcedTerminationSignal = false;
	let cleanTerminalAssistantStopReceived = false;
	let terminalSettlementReceived = false;
	let compactionStartedReceived = false;
	let afterCompactionSettlement = false;
	let finalDrainTimer: NodeJS.Timeout | undefined;
	let finalHardKillTimer: NodeJS.Timeout | undefined;
	let watchdogTailTimer: NodeJS.Timeout | undefined;
	let childWatchdogState: ChildWatchdogStateSnapshot | undefined;
	const updateChildWatchdogState = (snapshot: ChildWatchdogStateSnapshot): void => {
		childWatchdogState = snapshot;
		result.watchdog = snapshot;
		progress.watchdog = snapshot;
	};
	const clearWatchdogTailTimer = () => {
		clearTimeout(watchdogTailTimer);
		watchdogTailTimer = undefined;
	};
	const clearFinalDrainTimers = () => {
		clearTimeout(finalDrainTimer);
		clearTimeout(finalHardKillTimer);
		finalDrainTimer = finalHardKillTimer = undefined;
	};
	const startFinalDrain = () => {
		if (childLifecycleState.printExitCode === undefined && childWatchdogIsActive(childWatchdogState)) {
			armWatchdogTail();
			return;
		}
		if (input.isChildExited() || finalDrainTimer || isOver()) return;
		finalDrainTimer = setTimeout(() => {
			if (isOver()) return;
			const termSent = trySignalChild(proc, "SIGTERM");
			if (!termSent) return;
			forcedTerminationSignal = true;
			if (!cleanTerminalAssistantStopReceived && !terminalSettlementReceived && !input.hasAssistantError()) {
				result.error = result.error ?? `Subagent process did not exit within ${FINAL_STOP_GRACE_MS}ms after its terminal event. Forcing termination.`;
			}
			finalHardKillTimer = setTimeout(() => {
				if (isOver()) return;
				forcedTerminationSignal = trySignalChild(proc, "SIGKILL") || forcedTerminationSignal;
			}, HARD_KILL_MS);
			finalHardKillTimer.unref?.();
		}, FINAL_STOP_GRACE_MS);
		finalDrainTimer.unref?.();
	};
	function armWatchdogTail(): void {
		if ((!cleanTerminalAssistantStopReceived && !terminalSettlementReceived) || watchdogTailTimer || isOver()) return;
		watchdogTailTimer = setTimeout(() => {
			watchdogTailTimer = undefined;
			updateChildWatchdogState({
				phase: "stale",
				seq: (childWatchdogState?.seq ?? 0) + 1,
				lastUpdate: Date.now(),
				followUpPending: false,
				reason: "child watchdog tail timeout",
				timedOut: true,
			});
			startFinalDrain();
			fireUpdate();
		}, childWatchdog?.watchdogTailTimeoutMs ?? 120_000);
		watchdogTailTimer.unref?.();
	}
	const applyChildLifecycle = (action: ChildLifecycleAction): void => {
		if (action === "cancel-drain") {
			// A new turn/compaction is live work, not the previous terminal tail.
			cleanTerminalAssistantStopReceived = false;
			terminalSettlementReceived = false;
			clearFinalDrainTimers();
			clearWatchdogTailTimer();
			return;
		}
		if (action === "start-drain") startFinalDrain();
	};
	const childLifecycleState: ChildLifecycleState = { compactionRetryActive: false };

	const observe = (evt: Parameters<typeof projectChildLifecycle>[0] & { willRetry?: unknown }): void => {
		if (evt.type === "compaction_start") compactionStartedReceived = true;
		if (evt.type === "compaction_end" && evt.willRetry === true) {
			compactionStartedReceived = false;
			afterCompactionSettlement = false;
		}
		if (evt.type === "agent_start" || evt.type === "auto_retry_start") {
			compactionStartedReceived = false;
			afterCompactionSettlement = false;
		}
		const lifecycleAction = projectChildLifecycle(evt, false, childLifecycleState);
		if (evt.type === "agent_settled" && !childLifecycleState.compactionActive && !childLifecycleState.compactionRetryActive) {
			afterCompactionSettlement = compactionStartedReceived;
		}
		if ((evt.type === "agent_settled" || evt.type === "print_settled") && lifecycleAction === "start-drain") terminalSettlementReceived = true;
		applyChildLifecycle(lifecycleAction);
	};
	const acceptWatchdog = (evt: Parameters<typeof acceptChildWatchdogEvent>[0]["event"]): void => {
		if (!childWatchdog) return;
		const next = acceptChildWatchdogEvent({
			current: childWatchdogState,
			event: evt,
			runId: options.runId,
			agent: agent.name,
			childIndex: options.index ?? 0,
		});
		if (!next) return;
		updateChildWatchdogState(next);
		if (childWatchdogIsActive(next)) {
			clearFinalDrainTimers();
			armWatchdogTail();
		} else {
			clearWatchdogTailTimer();
			if (cleanTerminalAssistantStopReceived || terminalSettlementReceived) startFinalDrain();
		}
		fireUpdate();
	};
	const assistantStopped = (evt: Parameters<typeof projectChildLifecycle>[0], failed: boolean): void => {
		cleanTerminalAssistantStopReceived ||= !failed && !childLifecycleState.awaitPrintSettlement;
		applyChildLifecycle(projectChildLifecycle(evt, true, childLifecycleState));
	};
	/** After a clean terminal answer a parent's SIGTERM is owned drain cleanup, not a stop. */
	const claimStopAsDrain = (): boolean => {
		if (!cleanTerminalAssistantStopReceived && !terminalSettlementReceived) return false;
		forcedTerminationSignal = true;
		return true;
	};
	const clear = (): void => {
		clearFinalDrainTimers();
		clearWatchdogTailTimer();
	};
	/** Records signal, stop and error from the closed process and returns the exit code to report. */
	const readExit = (code: number | null, signal: NodeJS.Signals | null, exit: {
		toolDiagnosticError: string | undefined;
		assistantError: string | undefined;
		abortedBySignal: boolean;
		stderr: string;
		rawStdout: string;
	}): number => {
		const { stderr, rawStdout } = exit;
		let closeError = result.error ?? exit.toolDiagnosticError ?? exit.assistantError;
		const printFailed = childLifecycleState.printExitCode === 1;
		const forcedDrainAfterFinalSuccess = Boolean(forcedTerminationSignal || signal) && (cleanTerminalAssistantStopReceived || terminalSettlementReceived) && !closeError && !result[ASSISTANT_RESPONSE_PENDING] && !printFailed;
		const forcedDrainAfterEmptyTerminal = forcedDrainAfterFinalSuccess && hasEmptyTerminalAssistantResponse(result.messages ?? []);
		// An owned post-final drain is cleanup, not a process failure. Keeping
		// its signal on a successful result misclassifies later acceptance
		// failures and even clean completions in the canonical child ledger.
		if (signal && !(forcedTerminationSignal && forcedDrainAfterFinalSuccess && !forcedDrainAfterEmptyTerminal)) result.processSignal = signal;
		// A parent-signal abort is a stop the parent owns (superseded skill
		// discovery, cancelled helper). A child trapping SIGTERM exits 143
		// with no signal, which otherwise lands in the "unknown" failure bucket.
		if (exit.abortedBySignal && !forcedDrainAfterFinalSuccess && !result.timedOut && !result.interrupted) result.stopped = true;
		if (!closeError && forcedDrainAfterEmptyTerminal && stderr.trim()) {
			closeError = stderr.trim();
		}
		if (!closeError && isUnexplainedProcessSignal({
			processSignal: signal,
			interrupted: result.interrupted,
			timedOut: result.timedOut,
			stopped: result.stopped,
			forcedDrainAfterFinalSuccess: forcedDrainAfterFinalSuccess && !forcedDrainAfterEmptyTerminal,
		})) {
			closeError = formatProcessSignalError(signal!);
		}
		if (code !== 0 && !closeError && !forcedDrainAfterFinalSuccess) closeError = rawStdout.trim() || stderr.trim() || closeError;
		if (!closeError && result[ASSISTANT_RESPONSE_PENDING] && !result.stopped && !result.interrupted && !result.timedOut) {
			closeError = INCOMPLETE_CHILD_ASSISTANT_RESPONSE;
		}
		const finalCode = printFailed ? 1 : forcedDrainAfterFinalSuccess && !forcedDrainAfterEmptyTerminal ? 0 : forcedTerminationSignal || signal ? (code ?? 1) : (code ?? 0);
		if (!result.error && closeError) result.error = closeError;
		return finalCode;
	};
	return { observe, acceptWatchdog, assistantStopped, claimStopAsDrain, clear, clearDrain: clearFinalDrainTimers, readExit, afterCompaction: () => afterCompactionSettlement };
}
