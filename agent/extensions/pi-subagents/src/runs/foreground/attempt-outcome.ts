import { existsSync } from "node:fs";
import type { SingleResult } from "../../shared/types.ts";
import { buildControlEvent } from "../shared/subagent-control.ts";
import { getFinalOutput, detectSubagentError, hasEmptyTerminalAssistantResponse, formatEmptyTerminalAssistantResponseError } from "../../shared/utils.ts";
import { evaluateCompletionMutationGuard, expectsImplementationMutation, hasMutationToolCapability } from "../shared/completion-guard.ts";
import { planCompletionEvidence } from "../shared/completion-evidence.ts";
import { arbitrateCompletionGuardRescue } from "../shared/llm-intent-arbiter.ts";
import { MISSING_STRUCTURED_OUTPUT_CALL_ERROR, readStructuredOutput, readStructuredOutputAcceptanceReport } from "../shared/structured-output.ts";
import { formatMidToolExitError, isOrdinaryToolForMidToolExit } from "../shared/process-signal.ts";
import { buildTimeoutRecoverySummary, collectTrackedMutationEvidence, snapshotTrackedMutations } from "../shared/mutation-evidence.ts";
import { captureSingleOutputSnapshot, formatSavedOutputReference, hasSingleOutputChangedSinceSnapshot, resolveSingleOutput } from "../shared/single-output.ts";
import { formatSubagentExtensionConflictError } from "../shared/subagent-startup-retry.ts";
import { stripAcceptanceReport } from "../shared/acceptance.ts";
import { isAgentContractV1 } from "../shared/agent-contract.ts";
import { AFTER_COMPACTION_SETTLEMENT, type AttemptShared, type PreparedLaunch } from "./attempt-launch.ts";
import { summarizeProgress, type AttemptUpdates } from "./attempt-updates.ts";
import { formatTimeoutMessage } from "./attempt-timeouts.ts";
import { runChildProcess } from "./attempt-process.ts";

/**
 * Decides what a finished attempt achieved: errors, structured output, timeout recovery,
 * completion guard and the saved output. Returns the output texts, or nothing after an interrupt.
 */
export async function judgeAttempt({ context, toolPlan, contractTools, childSessionName, launchResolvedExtensions }: PreparedLaunch, run: Awaited<ReturnType<typeof runChildProcess>>, input: {
	runtimeCwd: string;
	shared: AttemptShared;
	updates: AttemptUpdates;
	mutationSnapshot: ReturnType<typeof snapshotTrackedMutations>;
	outputSnapshot: ReturnType<typeof captureSingleOutputSnapshot>;
}): Promise<{ fullOutput: string; acceptanceOutput: string } | undefined> {
	const { agent, task, options, result, progress, startTime } = context;
	const { runtimeCwd, shared, updates, mutationSnapshot, outputSnapshot } = input;
	const { interruptedByControl, abortedBySignal, toolAvailabilityError, seen } = run;
	result.exitCode = run.exitCode;
	if (run.afterCompactionSettlement) {
		result[AFTER_COMPACTION_SETTLEMENT] = true;
	}
	if (interruptedByControl) {
		result.exitCode = 0;
		result.interrupted = true;
		result.error = undefined;
		result.finalOutput = result.finalOutput || "Interrupted. Waiting for explicit next action.";
		result.controlEvents = updates.controlEvents();
		progress.activityState = undefined;
		progress.durationMs = Date.now() - startTime;
		result.progressSummary = summarizeProgress(progress);
		return undefined;
	}
	if (progress.currentTool
		&& isOrdinaryToolForMidToolExit(progress.currentTool)
		&& !abortedBySignal
		&& !result.timedOut
		&& !result.stopped
		&& !result.protocolError
		&& !toolAvailabilityError) {
		const processExitCode = result.exitCode;
		result.exitCode = 1;
		result.error = formatMidToolExitError({
			toolName: progress.currentTool,
			exitCode: processExitCode,
			processSignal: result.processSignal,
		});
	}
	result.error = formatSubagentExtensionConflictError(result.error, {
		agent: agent.name,
		ambientExtensionsEnabled: !launchResolvedExtensions.disableAmbientExtensions,
	});
	if (result.error && result.exitCode === 0) {
		result.exitCode = 1;
	}
	let validatedStructuredOutput = false;
	if (options.structuredOutput && result.exitCode === 0 && !result.error) {
		result.structuredOutputSchemaPath = options.structuredOutput.schemaPath;
		result.structuredOutputPath = options.structuredOutput.outputPath;
		if (!seen.structuredOutputToolInvoked) {
			result.exitCode = 1;
			result.error = MISSING_STRUCTURED_OUTPUT_CALL_ERROR;
			result.structuredOutputFailed = true;
		} else {
			const structured = await readStructuredOutput({
				schema: options.structuredOutput.schema,
				schemaPath: options.structuredOutput.schemaPath,
				outputPath: options.structuredOutput.outputPath,
			});
			if (structured.error) {
				result.exitCode = 1;
				result.error = structured.error;
				result.structuredOutputFailed = true;
			} else {
				result.structuredOutput = structured.value;
				const acceptanceReport = readStructuredOutputAcceptanceReport(options.structuredOutput);
				(result as SingleResult & { structuredAcceptanceReport?: unknown; structuredAcceptanceReportError?: string }).structuredAcceptanceReport = acceptanceReport.value;
				(result as SingleResult & { structuredAcceptanceReport?: unknown; structuredAcceptanceReportError?: string }).structuredAcceptanceReportError = acceptanceReport.error;
				validatedStructuredOutput = true;
			}
		}
	}
	if (result.exitCode === 0 && !result.error) {
		const messages = result.messages ?? [];
		const finalText = getFinalOutput(messages);
		const errorMessages = validatedStructuredOutput
			? messages.slice(seen.structuredOutputMessageStartIndex ?? messages.length)
			: messages;
		const errInfo = detectSubagentError(errorMessages);
		const missingOutput = !finalText?.trim() && !validatedStructuredOutput;
		const terminalEmptyAfterUsefulWork = !validatedStructuredOutput
			&& hasEmptyTerminalAssistantResponse(messages)
			&& (progress.toolCount > 0 || Boolean(finalText?.trim()));
		if ((missingOutput || terminalEmptyAfterUsefulWork) && (!errInfo.hasError || hasEmptyTerminalAssistantResponse(messages))) {
			result.exitCode = 1;
			result.error = formatEmptyTerminalAssistantResponseError(messages);
		} else if (errInfo.hasError) {
			result.exitCode = errInfo.exitCode ?? 1;
			result.error = errInfo.details
				? `${errInfo.errorType} failed (exit ${errInfo.exitCode}): ${errInfo.details}`
				: `${errInfo.errorType} failed with exit code ${errInfo.exitCode}`;
		}
	}

	progress.status = result.exitCode === 0 ? "completed" : "failed";
	progress.durationMs = Date.now() - startTime;
	if (result.error) {
		progress.error = result.error;
		if (progress.currentTool) {
			progress.failedTool = progress.currentTool;
		}
	}

	result.progressSummary = {
		...(childSessionName ? { sessionName: childSessionName } : {}),
		...summarizeProgress(progress),
	};
	const mutationEvidence = collectTrackedMutationEvidence(mutationSnapshot, options.cwd ?? runtimeCwd);

	const acceptanceOutput = getFinalOutput(result.messages ?? []);
	let fullOutput = stripAcceptanceReport(acceptanceOutput);
	if (!fullOutput.trim() && result.structuredOutput !== undefined) fullOutput = JSON.stringify(result.structuredOutput, null, 2);
	result.outputState = fullOutput.trim() || result.structuredOutput !== undefined ? "present" : "absent";
	if (result.timedOut) {
		const timeoutMessage = formatTimeoutMessage(options.timeoutMs ?? 0);
		let requiredOutputMissing: boolean | undefined;
		if (options.outputMode === "file-only" && options.outputPath) {
			const outputChanged = hasSingleOutputChangedSinceSnapshot(options.outputPath, outputSnapshot);
			requiredOutputMissing = outputChanged === undefined ? undefined : !outputChanged;
		} else if (options.structuredOutput) {
			requiredOutputMissing = !existsSync(options.structuredOutput.outputPath);
		}
		result.timeoutRecovery = buildTimeoutRecoverySummary({
			termination: "timed-out",
			cwd: runtimeCwd,
			evidence: mutationEvidence,
			requiredOutputMissing,
			currentTool: progress.currentTool,
			currentToolArgs: progress.currentToolArgs,
			currentPath: progress.currentPath,
			sessionFile: options.sessionFile,
			transcriptPath: shared.transcriptWriter ? shared.artifactPaths?.transcriptPath : undefined,
			artifactPaths: shared.artifactPaths,
		});
		fullOutput = fullOutput.trim()
			? `${timeoutMessage}\n\n${result.timeoutRecovery.message}\n\nPartial output before timeout:\n${fullOutput}`
			: `${timeoutMessage}\n\n${result.timeoutRecovery.message}`;
	}
	const completionGuardEnabled = isAgentContractV1(options.agentContract) ? agent.completionGuard === true : agent.completionGuard !== false;
	const completionGuard = ((result.exitCode === 0 && !result.error) || toolAvailabilityError) && completionGuardEnabled
		? evaluateCompletionMutationGuard({
			agent: agent.name,
			task: shared.originalTask ?? task,
			messages: result.messages ?? [],
			tools: contractTools,
			mcpDirectTools: toolPlan.effectiveMcpTools,
			mutationTools: agent.mutationTools,
			toolAvailabilityError,
			mutationEvidence,
		})
		: undefined;
	const mutationAttemptObserved = seen.observedMutationAttempt || mutationEvidence.attemptedMutation;
	result.observedMutationAttempt = mutationAttemptObserved || undefined;
	let completionGuardTriggered = completionGuard?.triggered === true && !mutationAttemptObserved;
	// The classifier is deliberately narrow, so a read-only review task can
	// still be misread as implementation. Arbitrate BEFORE any failure side
	// effect is published (effects, exit code, progress, notifications,
	// acceptance, output persistence): only a confident read-only verdict
	// rescues, and the task text alone is evidence — never the child's own
	// final message.
	let arbiterRescued = false;
	if (completionGuardTriggered) {
		const arbitration = await arbitrateCompletionGuardRescue({
			guardTriggered: true,
			task: shared.originalTask ?? task,
			arbiter: options.llmIntentArbiter,
		});
		completionGuardTriggered = arbitration.triggered;
		arbiterRescued = arbitration.rescued;
	}
	const completionEvidence = planCompletionEvidence({
		guard: completionGuard,
		guardTriggered: completionGuardTriggered,
		completionGuardEnabled,
		mutationCapable: hasMutationToolCapability(contractTools, toolPlan.effectiveMcpTools),
		implementationMutationExpected: expectsImplementationMutation(agent.name, shared.originalTask ?? task),
		mutationAttemptObserved,
		mutationEvidence,
		arbiterRescued,
		agentContractV1: isAgentContractV1(options.agentContract),
	});
	if (completionEvidence.fileMutation) {
		result.effects = {
			...(result.effects ?? {}),
			fileMutation: completionEvidence.fileMutation,
		};
	}
	if (completionEvidence.legacyFailureError) {
		result.exitCode = 1;
		result.error = completionEvidence.legacyFailureError;
		progress.status = "failed";
		progress.error = result.error;
		updates.emitControlEvent(buildControlEvent({
			from: progress.activityState,
			to: "needs_attention",
			runId: options.runId ?? agent.name,
			agent: agent.name,
			index: options.index,
			ts: Date.now(),
			message: `${agent.name} completed without making edits for an implementation task`,
			reason: "completion_guard",
		}));
	}
	if (options.outputPath && result.exitCode === 0) {
		const resolvedOutput = resolveSingleOutput(options.outputPath, fullOutput, outputSnapshot, options.outputClaimPath);
		fullOutput = stripAcceptanceReport(resolvedOutput.fullOutput);
		result.savedOutputPath = resolvedOutput.savedPath;
		result.outputSaveError = resolvedOutput.saveError;
		if (resolvedOutput.fatalError) {
			result.exitCode = 1;
			result.error = result.error ? `${result.error}\n${resolvedOutput.saveError}` : resolvedOutput.saveError;
		}
		if (resolvedOutput.savedPath) {
			result.outputReference = formatSavedOutputReference(resolvedOutput.savedPath, fullOutput);
			if (result.outputState === "absent") result.outputState = "unknown";
		}
	}
	result.outputMode = options.outputMode ?? "inline";
	result.finalOutput = options.outputMode === "file-only" && result.savedOutputPath && result.outputReference
		? result.outputReference.message
		: fullOutput;
	result.controlEvents = updates.controlEvents();
	updates.publishFinal();
	return { fullOutput, acceptanceOutput };
}
