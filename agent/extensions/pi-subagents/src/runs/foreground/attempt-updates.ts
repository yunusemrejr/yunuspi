import { snapshotChildUsage } from "../../shared/cost-accounting.ts";
import type { AgentProgress, ControlEvent, SingleResult } from "../../shared/types.ts";
import { DEFAULT_CONTROL_CONFIG, claimControlNotification, shouldNotifyControlEvent } from "../shared/subagent-control.ts";
import { getFinalOutput, MAX_STREAMED_RECENT_TOOLS, boundStreamedRecentTools, boundStreamedRecentOutput, boundStreamedToolCalls, PROMPT_REDACTED } from "../../shared/utils.ts";
import type { AttemptContext } from "./attempt-launch.ts";

export function summarizeProgress(progress: AgentProgress) {
	return { toolCount: progress.toolCount, progressEvidence: progress.progressEvidence, tokens: progress.tokens, durationMs: progress.durationMs };
}

export function appendRecentOutput(progress: AgentProgress, lines: string[]): void {
	if (lines.length === 0) return;
	progress.recentOutput.push(...lines.filter((line) => line.trim()));
	if (progress.recentOutput.length > 50) {
		progress.recentOutput.splice(0, progress.recentOutput.length - 50);
	}
}

export function snapshotProgress(progress: AgentProgress): AgentProgress {
	return {
		...progress,
		task: PROMPT_REDACTED,
		skills: progress.skills ? [...progress.skills] : undefined,
		recentTools: boundStreamedRecentTools(progress.recentTools),
		recentOutput: boundStreamedRecentOutput(progress.recentOutput),
	};
}

function snapshotResult(result: SingleResult, progress: AgentProgress): SingleResult {
	return {
		...result,
		task: PROMPT_REDACTED,
		messages: result.outputMode === "file-only" && result.savedOutputPath ? undefined : result.messages ? [...result.messages] : undefined,
		usage: snapshotChildUsage(result.usage),
		skills: result.skills ? [...result.skills] : undefined,
		attemptedModels: result.attemptedModels ? [...result.attemptedModels] : undefined,
		modelAttempts: result.modelAttempts
			? result.modelAttempts.map((attempt) => ({
				...attempt,
				usage: attempt.usage ? { ...attempt.usage } : undefined,
			}))
			: undefined,
		controlEvents: result.controlEvents ? result.controlEvents.map((event) => ({ ...event })) : undefined,
		progress,
		progressSummary: result.progressSummary ? { ...result.progressSummary } : undefined,
		artifactPaths: result.artifactPaths ? { ...result.artifactPaths } : undefined,
		truncation: result.truncation ? { ...result.truncation } : undefined,
		outputReference: result.outputReference ? { ...result.outputReference } : undefined,
	};
}

/**
 * Streaming variant of snapshotResult for `onUpdate` progress events: it drops the
 * unbounded `messages` transcript in favour of compact tool-call summaries so a
 * single `tool_execution_update` line stays well under the child-stdout protocol
 * cap (`MAX_CHILD_PENDING_LINE_BYTES`). Non-streaming consumers such as
 * foreground detach receipts and terminal consumers use snapshotResult directly.
 */
function snapshotStreamResult(result: SingleResult, progress: AgentProgress): SingleResult {
	const snapshot = snapshotResult(result, progress);
	snapshot.messages = undefined;
	snapshot.toolCalls = boundStreamedToolCalls(result);
	return snapshot;
}

interface StructuredDelegationProgressState {
	currentTool?: string;
	currentToolArgs?: string;
	recentOutput: string[];
	recentTools: Array<{ tool: string; args: string }>;
	activityState?: AgentProgress["activityState"];
	model?: string;
	toolCount: number;
	progressEvidence?: AgentProgress["progressEvidence"];
	tokens: number;
}

function captureStructuredDelegationProgressState(progress: AgentProgress, result: SingleResult): StructuredDelegationProgressState {
	return {
		currentTool: progress.currentTool,
		currentToolArgs: progress.currentToolArgs,
		recentOutput: [...progress.recentOutput],
		recentTools: progress.recentTools.slice(-MAX_STREAMED_RECENT_TOOLS).map(({ tool, args }) => ({ tool, args })),
		activityState: progress.activityState,
		model: progress.model ?? result.model,
		toolCount: progress.toolCount,
		progressEvidence: progress.progressEvidence,
		tokens: progress.tokens,
	};
}

function structuredDelegationProgressChanged(
	previous: StructuredDelegationProgressState,
	progress: AgentProgress,
	result: SingleResult,
): boolean {
	if (previous.currentTool !== progress.currentTool
		|| previous.currentToolArgs !== progress.currentToolArgs
		|| previous.activityState !== progress.activityState
		|| previous.model !== (progress.model ?? result.model)
		|| JSON.stringify(previous.progressEvidence) !== JSON.stringify(progress.progressEvidence)
		|| previous.toolCount !== progress.toolCount
		|| previous.tokens !== progress.tokens
		|| previous.recentOutput.length !== progress.recentOutput.length) return true;
	for (let index = 0; index < progress.recentOutput.length; index++) {
		if (previous.recentOutput[index] !== progress.recentOutput[index]) return true;
	}
	const recentToolsStart = Math.max(0, progress.recentTools.length - MAX_STREAMED_RECENT_TOOLS);
	if (previous.recentTools.length !== progress.recentTools.length - recentToolsStart) return true;
	for (let index = recentToolsStart; index < progress.recentTools.length; index++) {
		const previousTool = previous.recentTools[index - recentToolsStart];
		const currentTool = progress.recentTools[index];
		if (previousTool?.tool !== currentTool?.tool || previousTool?.args !== currentTool?.args) return true;
	}
	return false;
}

/** Everything an attempt tells its caller: control events, progress updates and the detach receipt. */
export function createAttemptUpdates({ options, result, progress, startTime }: AttemptContext) {
	const controlConfig = options.controlConfig ?? DEFAULT_CONTROL_CONFIG;
	const allControlEvents: ControlEvent[] = [];
	let pendingControlEvents: ControlEvent[] = [];
	const emittedControlEventKeys = new Set<string>();
	const emitControlEvent = (event: ControlEvent) => {
		if (!shouldNotifyControlEvent(controlConfig, event)) return;
		if (!claimControlNotification(controlConfig, event, emittedControlEventKeys)) return;
		allControlEvents.push(event);
		pendingControlEvents.push(event);
		options.onControlEvent?.(event);
	};
	const controlEvents = () => allControlEvents.length ? allControlEvents : undefined;
	const publish = (text: string, events: ControlEvent[] | undefined) => {
		const progressSnapshot = snapshotProgress(progress);
		options.onUpdate!({
			content: [{ type: "text", text }],
			details: {
				mode: "single",
				results: [snapshotStreamResult(result, progressSnapshot)],
				progress: [progressSnapshot],
				controlEvents: events,
			},
		});
	};
	let closed = false;
	let lastStructuredDelegationProgressState: StructuredDelegationProgressState | undefined;
	const fireUpdate = () => {
		if (!options.onUpdate || closed) return;
		progress.durationMs = Date.now() - startTime;
		if (options.suppressUnchangedDelegationUpdates) {
			if (lastStructuredDelegationProgressState && !structuredDelegationProgressChanged(lastStructuredDelegationProgressState, progress, result)) return;
			lastStructuredDelegationProgressState = captureStructuredDelegationProgressState(progress, result);
		}
		const output = result.timedOut && result.finalOutput ? result.finalOutput : getFinalOutput(result.messages ?? []);
		const events = pendingControlEvents.length ? pendingControlEvents : undefined;
		if (events) pendingControlEvents = [];
		publish(output || "(running...)", events);
	};
	const publishFinal = () => {
		if (options.onUpdate) publish(result.finalOutput || result.error || "(no output)", controlEvents());
	};
	/** The no-more-updates mark of a closed child process. */
	const close = () => { closed = true; };
	const detachReceipt = (reason: string): SingleResult => {
		const receiptProgress = snapshotProgress(progress);
		receiptProgress.status = "detached";
		receiptProgress.durationMs = Date.now() - startTime;
		const receipt = snapshotResult(result, receiptProgress);
		receipt.exitCode = -2;
		receipt.detached = true;
		receipt.detachedReason = reason;
		receipt.finalOutput = reason === "intercom coordination"
			? "Detached for intercom coordination before task completion."
			: reason === "user request"
				? "Detached at user request before task completion."
				: `Detached for ${reason} before task completion.`;
		receipt.outputMode = options.outputMode ?? "inline";
		if (options.outputPath) {
			receipt.outputSaveError = reason === "user request"
				? "Output file was not finalized because the subagent detached at user request."
				: `Output file was not finalized because the subagent detached for ${reason}.`;
		}
		receipt.progressSummary = summarizeProgress(receiptProgress);
		return receipt;
	};
	return { controlConfig, controlEvents, emitControlEvent, fireUpdate, publishFinal, close, detachReceipt };
}

export type AttemptUpdates = ReturnType<typeof createAttemptUpdates>;
