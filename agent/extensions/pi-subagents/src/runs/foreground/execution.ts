/**
 * Core execution logic for running subagents
 */

import { addUsageCost } from "../../shared/cost-accounting.ts";
import { captureFileVerification, hasFailedFileVerification } from "../shared/file-verification.ts";
import { shadowAssistanceLaunch } from "../shared/assistance-shadow.ts";
import { createProgressEvidence } from "../../shared/progress-evidence.ts";
import { existsSync } from "node:fs";
import * as path from "node:path";
import type { Message } from "@yunuspi/ai";
import { discoverAgents, formatUnknownAgentError, unknownAgentDiagnosticContext, type AgentConfig } from "../../agents/agents.ts";
import { appendAgentRefinementOverlay } from "../../agents/agent-refinements.ts";
import { alignForkedSessionCwd } from "../../shared/fork-session-cwd.ts";
import { ensureArtifactsDir, formatOutputArtifactContent, getArtifactPaths, writeArtifact, writeMetadata } from "../../shared/artifacts.ts";
import { createChildTranscriptWriter, type ChildTranscriptWriter } from "../../shared/child-transcript.ts";
import { type AgentProgress, type ArtifactPaths, type ModelAttempt, type RunSyncOptions, type SingleResult, type Usage, DEFAULT_MAX_OUTPUT, type AcceptanceLedger, type ResolvedAcceptanceConfig, truncateOutput, getSubagentDepthEnv } from "../../shared/types.ts";
import { findLatestSessionFile, hasEmptyTerminalAssistantResponse, formatEmptyTerminalAssistantResponseError, PROMPT_REDACTED } from "../../shared/utils.ts";
import { buildSkillInjection, resolveSkillsWithFallback } from "../../agents/skills.ts";
import { buildAgentMemoryInjection } from "../../agents/agent-memory.ts";
import { resolveToolTimeoutMs, toolTimeoutFromEnv } from "../shared/tool-timeout.ts";
import { hasMutationToolCapability } from "../shared/completion-guard.ts";
import { planAbortRecovery } from "../shared/abort-recovery.ts";
import { planUnfinishedResult } from "../shared/unfinished-recovery.ts";
import { getPiSpawnCommand } from "../shared/pi-spawn.ts";
import { acquireChildAdmission, type ChildAdmissionFailureKind } from "../shared/child-admission.ts";
import { preflightLaunchCwd } from "../shared/launch-cwd.ts";
import { createOrcaProgressTab, type OrcaProgressTab } from "../shared/orca-progress-tabs.ts";
import { applyThinkingSuffix, cleanupTempDir, type SubagentTaskDelivery } from "../shared/pi-args.ts";
import { deriveChildSessionName } from "../../shared/child-session-name.ts";
import { assertAgentAllowedByCapabilityCeiling, decodeSubagentCapabilityCeiling, intersectSubagentCapabilityCeilings, resolveCurrentSubagentCapabilityCeiling, SUBAGENT_CAPABILITY_CEILING_ENV } from "../shared/capability-ceiling.ts";
import { assertThinkingWithinCeiling, decodeThinkingCeiling, intersectThinkingCeilings, SUBAGENT_THINKING_CEILING_ENV } from "../../shared/thinking-ceiling.ts";
import { clearStructuredOutputCaptures } from "../shared/structured-output.ts";
import { snapshotTrackedMutations } from "../shared/mutation-evidence.ts";
import { captureSingleOutputSnapshot, extractChildWrittenOutput, finalizeSingleOutput, injectOutputPathSystemPrompt, validateFileOnlyOutputMode } from "../shared/single-output.ts";
import { isContextOverflow } from "../shared/session-model.ts";
import { modelRouteCandidateAt, type ModelRouteCandidate } from "../../shared/model-route.ts";
import { beginFreeRun, recoveryRoutesEnv } from "../../../../lib/free-models.ts";
import { formatRouteFallbackNote, nextRouteFallback, paidVendorsFor, routeStartFailureCause } from "../shared/route-fallback.ts";
import { recordModelRoutingAttempt } from "../../../../lib/model-routing-metrics.ts";
import { SUBAGENT_STARTUP_RETRY_DELAYS_MS, formatSubagentStartupRetryExhaustedError, formatSubagentStartupRetryNote, isRetryableSubagentStartupFailure, waitForSubagentStartupRetry } from "../shared/subagent-startup-retry.ts";
import { acceptanceFailureMessage, buildSkippedAcceptanceLedger, evaluateAcceptance, formatAcceptancePrompt, resolveEffectiveAcceptance, stripAcceptanceReport, validateAcceptanceInput } from "../shared/acceptance.ts";
import { attachContractProjections, isAgentContractV1 } from "../shared/agent-contract.ts";
import { consumeWorkflowChildPermit } from "../../shared/workflow-child-permit.ts";
import { emptyUsage, withRunContext, AFTER_COMPACTION_SETTLEMENT, DISPATCHED_DURATION_MS, ASSISTANT_RESPONSE_PENDING, type ForegroundAttemptResult, type AttemptShared, prepareAttemptLaunch } from "./attempt-launch.ts";
import { summarizeProgress, createAttemptUpdates } from "./attempt-updates.ts";
import { formatTimeoutMessage, resolveAttemptTimeout } from "./attempt-timeouts.ts";
import { runChildProcess } from "./attempt-process.ts";
import { judgeAttempt } from "./attempt-outcome.ts";

const artifactOutputByResult = new WeakMap<SingleResult, string>();
const acceptanceOutputByResult = new WeakMap<SingleResult, string>();

function redactResultPrompt<T extends SingleResult>(result: T): T {
	result.task = PROMPT_REDACTED;
	if (result.progress) result.progress.task = PROMPT_REDACTED;
	return result;
}

function sumUsage(target: Usage, source: Usage): void {
	addUsageCost(target, source);
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.turns += source.turns;
}

function persistSingleResultMetadata(input: {
	metadataPath?: string;
	enabled: boolean;
	runId?: string;
	agent: string;
	task: string;
	result: SingleResult;
}): void {
	if (!input.enabled || !input.metadataPath) return;
	const target = input.result;
	writeMetadata(input.metadataPath, {
		runId: input.runId,
		agent: input.agent,
		task: PROMPT_REDACTED,
		exitCode: target.exitCode,
		processSignal: target.processSignal,
		admissionFailure: target.admissionFailure,
		usage: target.usage,
		model: target.model,
		attemptedModels: target.attemptedModels,
		modelAttempts: target.modelAttempts,
		durationMs: target.progressSummary?.durationMs,
		toolCount: target.progressSummary?.toolCount,
		error: target.error,
		agentContract: target.agentContract,
		launchContractDigest: target.launchContractDigest,
		launchResolvedExtensions: target.launchResolvedExtensions,
		runtimeAcknowledgedExtensions: target.runtimeAcknowledgedExtensions,
		execution: target.execution,
		acceptance: target.acceptance,
		capabilityCeiling: target.capabilityCeiling,
		capabilityAudit: target.capabilityAudit,
		review: target.review,
		effects: target.effects,
		transcriptPath: target.transcriptPath,
		transcriptError: target.transcriptError,
		skills: target.skills,
		skillsWarning: target.skillsWarning,
		timestamp: Date.now(),
	});
}

function buildPendingAcceptanceLedger(acceptance: ResolvedAcceptanceConfig): AcceptanceLedger {
	return {
		status: "pending",
		evidenceStatus: "pending",
		explicit: acceptance.explicit,
		effectiveAcceptance: acceptance,
		inferredReason: acceptance.inferredReason,
		criteria: acceptance.criteria,
		runtimeChecks: [],
		verifyRuns: [],
	};
}

function buildInterruptedAcceptanceLedger(acceptance: ResolvedAcceptanceConfig): AcceptanceLedger {
	const pending = buildPendingAcceptanceLedger(acceptance);
	if (acceptance.level === "none") {
		pending.status = "not-required";
		pending.evidenceStatus = "not-required";
	} else {
		pending.runtimeChecks = [{
			id: "interrupted",
			status: "not-applicable",
			message: "Acceptance was not evaluated because the subagent was interrupted.",
		}];
	}
	return pending;
}

function stripAcceptanceReportsFromMessages(messages: Message[] | undefined): void {
	for (const message of messages ?? []) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "text" && "text" in part && typeof part.text === "string") {
				part.text = stripAcceptanceReport(part.text);
			}
		}
	}
}

async function runSingleAttempt(
	runtimeCwd: string,
	agent: AgentConfig,
	task: string,
	model: string | undefined,
	options: RunSyncOptions,
	shared: AttemptShared,
): Promise<ForegroundAttemptResult> {
	const launch = prepareAttemptLaunch(runtimeCwd, agent, task, model, options, shared);
	if (launch.rejected) return launch.rejected;
	const { context, args, sharedEnv, tempDir, launchContractDigest, permitRoutes, admittedModels } = launch;
	const { result, progress, startTime } = context;
	const deadlineAt = options.deadlineAt ?? (options.timeoutMs === undefined ? undefined : startTime + options.timeoutMs);
	const signal = options.signal && options.interruptSignal
		? AbortSignal.any([options.signal, options.interruptSignal])
		: options.signal ?? options.interruptSignal;
	const failBeforeLaunch = (error: string, kind?: ChildAdmissionFailureKind): SingleResult => {
		cleanupTempDir(tempDir);
		if (kind) result.admissionFailure = kind;
		if (kind === "cancelled") {
			if (options.interruptSignal?.aborted && !options.signal?.aborted) result.interrupted = true;
			else result.stopped = true;
		}
		if (kind === "timed_out") result.timedOut = true;
		result.exitCode = result.interrupted ? 0 : 1;
		result.error = result.interrupted ? undefined : error;
		result.finalOutput = result.interrupted ? "Interrupted. Waiting for explicit next action." : error;
		progress.status = result.interrupted ? "running" : "failed";
		progress.error = result.error;
		progress.durationMs = Date.now() - startTime;
		result.progressSummary = summarizeProgress(progress);
		return result;
	};
	const spawnSpec = getPiSpawnCommand(args);
	const spawnEnv = { ...process.env, ...sharedEnv, ...getSubagentDepthEnv(options.maxSubagentDepth), PI_INFERENCE_ORIGIN: "subagent", PI_SUBAGENT_RECOVERY_ROUTES: recoveryRoutesEnv(shared.modelCandidates) };
	// PI_SUBAGENT_PRESSURE: both launchers share one cancellable child gate.
	const admission = await acquireChildAdmission({ signal, deadlineAt });
	const timeoutMessage = options.timeoutMs === undefined ? "Subagent timed out waiting for a child slot." : formatTimeoutMessage(options.timeoutMs);
	if (admission.kind !== "admitted") {
		return failBeforeLaunch(admission.kind === "timed_out" ? timeoutMessage : admission.error, admission.kind);
	}
	const { lease } = admission;
	const releaseBeforeLaunch = (error: string, kind?: ChildAdmissionFailureKind): SingleResult => {
		lease.release();
		return failBeforeLaunch(error, kind);
	};
	if (signal?.aborted) return releaseBeforeLaunch("Subagent stopped before child launch.", "cancelled");
	if (deadlineAt !== undefined && Date.now() >= deadlineAt) return releaseBeforeLaunch(timeoutMessage, "timed_out");
	if (options.structuredOutput) {
		const cleanupError = clearStructuredOutputCaptures(options.structuredOutput);
		if (cleanupError) return releaseBeforeLaunch(cleanupError);
	}
	const mutationSnapshot = snapshotTrackedMutations(options.cwd ?? runtimeCwd);
	if (signal?.aborted) return releaseBeforeLaunch("Subagent stopped before child launch.", "cancelled");
	if (deadlineAt !== undefined && Date.now() >= deadlineAt) return releaseBeforeLaunch(timeoutMessage, "timed_out");
	try { lease.markSpawning(); }
	catch { return releaseBeforeLaunch("Subagent child admission could not record dispatch.", "unavailable"); }
	const outputSnapshot = captureSingleOutputSnapshot(options.outputPath);
	const attemptTimeout = resolveAttemptTimeout({ ...options, deadlineAt });
	if (deadlineAt !== undefined && Date.now() >= deadlineAt) return releaseBeforeLaunch(timeoutMessage, "timed_out");
	if (options.workflowChildPermitLaunch) {
		let permitError: string | undefined;
		try {
			permitError = consumeWorkflowChildPermit(options.workflowChildPermitLaunch.permit, {
				workflowRunId: options.workflowChildPermitLaunch.workflowRunId,
				childKey: options.workflowChildPermitLaunch.childKey,
				agent: agent.name,
				launchContractDigest,
				context: options.context ?? "fresh",
				runner: "pi",
				...(permitRoutes?.length ? {allowedRoutes:admittedModels} : {}),
			});
		} catch (error) { return releaseBeforeLaunch(error instanceof Error ? error.message : String(error)); }
		if (permitError) return releaseBeforeLaunch(permitError);
	}
	const updates = createAttemptUpdates(context);
	const run = await runChildProcess(launch, { runtimeCwd, shared, spawnSpec, spawnEnv, lease, deadlineAt, runTimeout: attemptTimeout, updates, releaseBeforeLaunch });
	const outputs = await judgeAttempt(launch, run, { runtimeCwd, shared, updates, mutationSnapshot, outputSnapshot });
	if (outputs) {
		artifactOutputByResult.set(result, outputs.fullOutput);
		acceptanceOutputByResult.set(result, outputs.acceptanceOutput);
	}
	return result;
}

/**
 * Run a subagent synchronously (blocking until complete)
 */
async function runSyncCompletionInner(
	runtimeCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	options: RunSyncOptions,
): Promise<SingleResult> {
	const reject = (error: string, extra: Partial<SingleResult> = {}): SingleResult => redactResultPrompt(withRunContext({
		index: options.index ?? 0,
		agent: agentName,
		task,
		exitCode: 1,
		messages: [],
		usage: emptyUsage(),
		error,
		...extra,
	}, options.context));
	const effectiveCwd = options.cwd ?? runtimeCwd;
	const cwdError = preflightLaunchCwd(options.requestedCwd ?? effectiveCwd, effectiveCwd);
	if (cwdError) return reject(cwdError);
	options = {
		...options,
		capabilityCeiling: intersectSubagentCapabilityCeilings(options.capabilityCeiling ?? resolveCurrentSubagentCapabilityCeiling(options.parentSessionId), decodeSubagentCapabilityCeiling(process.env[SUBAGENT_CAPABILITY_CEILING_ENV])),
	};
	const childSessionName = deriveChildSessionName({ agent: agentName, task });
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) {
		const diagnosticContext = options.unknownAgentDiagnosticContext
			?? unknownAgentDiagnosticContext(discoverAgents(path.resolve(options.cwd ?? runtimeCwd), "both"));
		return reject(formatUnknownAgentError(agentName, diagnosticContext));
	}
	options = {
		...options,
		thinkingCeiling: intersectThinkingCeilings(
			options.thinkingCeiling,
			agent.maxThinking,
			decodeThinkingCeiling(process.env[SUBAGENT_THINKING_CEILING_ENV]),
		),
	};
	try {
		assertAgentAllowedByCapabilityCeiling(agent.name, options.capabilityCeiling);
	} catch (error) {
		return reject(error instanceof Error ? error.message : String(error), options.capabilityCeiling ? { capabilityCeiling: options.capabilityCeiling } : {});
	}
	const acceptanceErrors = validateAcceptanceInput(options.acceptance);
	if (acceptanceErrors.length > 0) return reject(acceptanceErrors.join(" "));
	const toolTimeout = resolveToolTimeoutMs({
		callValue: options.toolTimeoutMs,
		agentValue: agent.defaultToolTimeoutMs,
		configValue: options.configToolTimeoutMs,
		envValue: toolTimeoutFromEnv(),
	});
	if (toolTimeout.error) return reject(toolTimeout.error);
	options = { ...options, toolTimeoutMs: toolTimeout.toolTimeoutMs };
	const outputModeValidationError = validateFileOnlyOutputMode(options.outputMode, options.outputPath, `Single run (${agentName})`);
	if (outputModeValidationError) return reject(outputModeValidationError, { outputMode: options.outputMode });

	const shareEnabled = options.share === true;
	const effectiveAcceptance = resolveEffectiveAcceptance({
		explicit: options.acceptance,
		agentName,
		acceptanceRole: agent.acceptanceRole,
		task,
		mode: options.acceptanceContext?.mode ?? "single",
		async: options.acceptanceContext?.async,
		dynamic: options.acceptanceContext?.dynamic,
		dynamicGroup: options.acceptanceContext?.dynamicGroup,
		agentContract: options.agentContract,
	});
	const fileBaseline = captureFileVerification(effectiveAcceptance.files, options.cwd ?? runtimeCwd);
	const acceptancePrompt = formatAcceptancePrompt(effectiveAcceptance, { reportOptional: isAgentContractV1(options.agentContract), structuredOutput: Boolean(options.structuredOutput?.acceptanceReportPath) });
	const taskWithAcceptance = acceptancePrompt ? `${task}\n${acceptancePrompt}` : task;
	options.onEffectivePrompt?.(taskWithAcceptance);
	const sessionEnabled = Boolean(options.sessionFile || options.sessionDir) || shareEnabled;
	if (options.context === "fork" && options.sessionFile && existsSync(options.sessionFile)) {
		alignForkedSessionCwd(options.sessionFile, options.cwd ?? runtimeCwd);
	}
	const skillNames = options.skills ?? agent.skills ?? [];
	const skillCwd = options.cwd ?? runtimeCwd;
	const { resolved: resolvedSkills, missing: missingSkills } = resolveSkillsWithFallback(
		skillNames,
		skillCwd,
		runtimeCwd,
		agent.skillPath,
		agent.filePath ? path.dirname(agent.filePath) : skillCwd,
	);
	if (skillNames.some((skill) => skill.trim() === "pi-subagents") && missingSkills.includes("pi-subagents")) return reject("Skills not found: pi-subagents");
	let systemPrompt = agent.systemPrompt?.trim() || "";
	if (resolvedSkills.length > 0) {
		const skillInjection = buildSkillInjection(resolvedSkills);
		systemPrompt = systemPrompt ? `${systemPrompt}\n\n${skillInjection}` : skillInjection;
	}
	const memoryInjection = buildAgentMemoryInjection(agent, skillCwd);
	if (memoryInjection) {
		systemPrompt = systemPrompt ? `${systemPrompt}\n\n${memoryInjection}` : memoryInjection;
	}
	systemPrompt = appendAgentRefinementOverlay(systemPrompt, { cwd: skillCwd, agentName });
	systemPrompt = injectOutputPathSystemPrompt(systemPrompt, options.outputPath, agent);

	// The child runs on the session route the executor resolved (or a resumed run's reused route list).
	const configuredCandidates: ModelRouteCandidate[] = options.modelRouteCandidates?.length
		? options.modelRouteCandidates
		: options.modelOverride ? [{ route: options.modelOverride }] : [];
	const candidates = configuredCandidates.flatMap((candidate) => {
		const route = applyThinkingSuffix(candidate.route, options.thinkingOverride, options.thinkingOverride !== undefined);
		return route ? [{ ...candidate, route }] : [];
	});
	const modelCandidates = candidates.map((candidate) => candidate.route);
	try {
		for (const candidate of candidates) {
			const model = candidate.route;
			assertThinkingWithinCeiling({ model, configThinking: options.thinkingOverride, ceiling: options.thinkingCeiling, agent: agent.name, runId: options.runId });
		}
	} catch (error) {
		return reject(error instanceof Error ? error.message : String(error));
	}
	const attemptedModels: string[] = [];
	const modelAttempts: ModelAttempt[] = [];
	const aggregateUsage = emptyUsage();
	const attemptNotes: string[] = [];
	const launchWarnings = { emitted: false };
	const progressEvidence = createProgressEvidence();
	let totalToolCount = 0;
	let totalDurationMs = 0;

	let artifactPathsResult: ArtifactPaths | undefined;
	let jsonlPath: string | undefined;
	let transcriptWriter: ChildTranscriptWriter | undefined;
	if (options.artifactsDir && options.artifactConfig?.enabled !== false) {
		artifactPathsResult = getArtifactPaths(options.artifactsDir, options.runId, agentName, options.index);
		ensureArtifactsDir(options.artifactsDir);
		if (options.artifactConfig?.includeInput !== false) {
			writeArtifact(artifactPathsResult.inputPath, `# Task for ${agentName}\n\n${PROMPT_REDACTED}; live Prompt Audit only.\n`);
		}
		if (options.artifactConfig?.includeJsonl !== false) {
			jsonlPath = artifactPathsResult.jsonlPath;
		}
		if (options.artifactConfig?.includeTranscript !== false) {
			transcriptWriter = createChildTranscriptWriter({
				transcriptPath: artifactPathsResult.transcriptPath,
				source: "foreground",
				runId: options.runId,
				agent: agentName,
				childIndex: options.index,
				cwd: options.cwd ?? runtimeCwd,
			});
			transcriptWriter.writeInitialUserMessage(`${PROMPT_REDACTED}; live Prompt Audit only.`);
		}
	}

	const orcaProgressTab = createOrcaProgressTab({
		cwd: options.cwd ?? runtimeCwd,
		runId: options.runId,
		agent: agentName,
		index: options.index ?? 0,
	});
	if (orcaProgressTab) options.onOrcaProgressTabCreated?.(orcaProgressTab);

	const persistResultMetadata = (target: SingleResult): void => {
		persistSingleResultMetadata({
			metadataPath: artifactPathsResult?.metadataPath,
			enabled: options.artifactConfig?.enabled !== false && options.artifactConfig?.includeMetadata !== false,
			runId: options.runId,
			agent: agentName,
			task,
			result: target,
		});
	};

	let intercomDetached = false;
	let detachedReason: string | undefined;
	const attemptOptions: RunSyncOptions = {
		...options,
		onDetachReceipt: (receipt) => {
			receipt.acceptance = buildPendingAcceptanceLedger(effectiveAcceptance);
			try {
				persistResultMetadata(receipt);
			} catch (error) {
				receipt.metadataSaveError = error instanceof Error ? error.message : String(error);
			}
			const accepted = options.onDetachReceipt?.(receipt) === true;
			if (accepted) {
				detachedReason = receipt.detachedReason;
				if (receipt.detachedReason === "intercom coordination") intercomDetached = true;
			}
			return accepted;
		},
	};
	let lastResult: SingleResult | undefined;
	let lastDispatchedResult: SingleResult | undefined;
	// A child that starts on a free model holds a lease on the day's free requests until it ends.
	let freeRun: ReturnType<typeof beginFreeRun>;
	const modelsToTry: Array<ModelRouteCandidate | undefined> = candidates.length > 0 ? candidates : [undefined];
	// Escalated to "file" after an unexplained zero-activity startup failure so
	// retries keep the task text out of argv (endpoint pre-exec scans may deny it).
	let taskDeliveryOverride: SubagentTaskDelivery | undefined;
	let abortRecoveryAttempted = false;
	let unfinishedRetryAttempted = false;
	// Lines for the parent about this run: an unfinished child's open points, a route that failed to start.
	const parentNotes: string[] = [];
	let routeFallbacksUsed = 0;
	let nextAttemptTask = taskWithAcceptance;
	modelAttemptsLoop: for (let modelIndex = 0; modelIndex < modelsToTry.length; modelIndex++) {
		const routeCandidate = modelRouteCandidateAt(candidates, modelIndex);
		const candidate = routeCandidate?.route;
		let routeObserved = false;
		let attemptedCandidate = false;
		for (let startupAttemptIndex = 0; ; startupAttemptIndex++) {
			const recoveringAbort = abortRecoveryAttempted;
			const attemptTask = nextAttemptTask;
			const verifyModel = Boolean(candidate);
			let launched = false;
			const onLaunch = () => {
				launched = true;
				if (!lastDispatchedResult) freeRun = beginFreeRun(modelCandidates);
				if (!routeObserved) {
					routeObserved = true;
					recordModelRoutingAttempt({ route: candidate, fromRoute: modelIndex > 0 ? modelCandidates[modelIndex - 1] : undefined, source: "subagents", fallback: modelIndex > 0, providerRouting: routeCandidate?.providerRouting });
				}
				try {
					shadowAssistanceLaunch({ agent: agent.name, task: attemptTask, model: candidate, runId: options.runId, stepIndex: options.index, mode: "foreground" });
				} catch { /* shadow observation never affects launch */ }
			};
			const result = await runSingleAttempt(runtimeCwd, agent, attemptTask, candidate, attemptOptions, {
				sessionEnabled,
				systemPrompt,
				resolvedSkillNames: resolvedSkills.length > 0 ? resolvedSkills.map((skill) => skill.name) : undefined,
				skillsWarning: missingSkills.length > 0 ? `Skills not found: ${missingSkills.join(", ")}` : undefined,
				jsonlPath,
				artifactPaths: artifactPathsResult,
				transcriptWriter,
				attemptNotes,
		modelCandidates,
		modelRouteCandidates: candidates,
				modelRouteCandidate: routeCandidate,
				originalTask: task,
				taskDelivery: taskDeliveryOverride,
				orcaProgressTab,
				launchWarnings,
				verifyModel,
				progressEvidence,
				onLaunch,
			});
			lastResult = result;
			totalDurationMs += result.progressSummary?.durationMs ?? 0;
			if (result.admissionFailure) break modelAttemptsLoop;
			if (launched) lastDispatchedResult = result;
			if (launched && !recoveringAbort && !attemptedCandidate) {
				attemptedCandidate = true;
				if (result.model) attemptedModels.push(result.model);
				else if (candidate) attemptedModels.push(candidate);
			}
			sumUsage(aggregateUsage, result.usage);
			totalToolCount += result.progressSummary?.toolCount ?? 0;
			const attemptSucceeded = result.exitCode === 0 && !result.error;
			const attempt: ModelAttempt = {
				model: result.model ?? candidate ?? "default",
				success: attemptSucceeded,
				exitCode: result.exitCode,
				stopReason: result.stopReason,
				error: result.error,
				usage: { ...result.usage },
			};
			if (launched) modelAttempts.push(attempt);
			if (!attemptSucceeded) {
				const afterCompactionSettlement = result[AFTER_COMPACTION_SETTLEMENT];
				const abortRecovery = planAbortRecovery({
					messages: result.messages ?? [],
					error: result.error,
					processSignal: result.processSignal,
					// Foreground owns only the direct child, not verified descendants;
					// never relaunch a signaled attempt on assumed terminality.
					terminationVerified: false,
					sessionAvailable: Boolean(options.sessionFile && existsSync(options.sessionFile)),
					alreadyResumed: abortRecoveryAttempted,
					stopped: result.stopped || result.detached || options.signal?.aborted,
					interrupted: result.interrupted || intercomDetached || options.interruptSignal?.aborted,
					timedOut: result.timedOut,
					toolBudgetExhausted: result.toolBudgetBlocked,
					usageBudgetExhausted: false,
					structuredOutputFailed: result.structuredOutputFailed,
					acceptanceFailed: false,
					currentTool: result.progress?.currentTool,
					afterCompactionSettlement,
				});
				if (abortRecovery.action === "resume") {
					// Close the stop/interrupt race between planning and relaunch.
					if (options.signal?.aborted || options.interruptSignal?.aborted) {
						break modelAttemptsLoop;
					}
					abortRecoveryAttempted = true;
					nextAttemptTask = abortRecovery.prompt;
					attemptNotes.push("[abort-recovery] provider/transport abort after useful progress; resuming the retained child session once.");
					continue;
				}
				if (abortRecovery.diagnostic) {
					result.error = result.error ? `${result.error}\n${abortRecovery.diagnostic}` : abortRecovery.diagnostic;
					attempt.error = result.error;
					break modelAttemptsLoop;
				}
			}
			// One second chance for a child that ended without a finished answer.
			// It stays inside this run's remaining limits and never touches the
			// other children of a group or chain. Workflow children are left out,
			// and errors are not unfinished.
			if (!options.workflowChildPermitLaunch && !options.signal?.aborted && !result.stopped && !result.detached && !result.interrupted && !intercomDetached) {
				const messages = result.messages ?? [];
				const emptyTerminal = hasEmptyTerminalAssistantResponse(messages)
					&& !(messages.findLast((message) => message.role === "assistant") as { errorMessage?: string } | undefined)?.errorMessage?.trim();
				const cleanEnd = !result.structuredOutputFailed && !result.protocolError
					&& ((result.exitCode === 0 && !result.error) || (emptyTerminal && result.exitCode === 1 && result.error === formatEmptyTerminalAssistantResponseError(messages)))
					&& result.stopReason !== "error" && result.stopReason !== "aborted";
				const deliveredOutput = result.structuredOutput !== undefined
					|| Boolean(result.savedOutputPath)
					|| (options.outputPath !== undefined && result.outputState === "present")
					|| result.acceptance !== undefined;
				const unfinished = planUnfinishedResult({
					finalOutput: result.finalOutput,
					stopReason: result.stopReason,
					timedOut: result.timedOut === true,
					turnBudgetExceeded: result.turnBudgetExceeded === true,
					cleanEnd,
					failed: result.stopReason === "error" || Boolean(result.protocolError),
					emptyTerminal: emptyTerminal && result.structuredOutput === undefined,
					deliveredOutput,
					launchFailed: !launched,
					alreadyRetried: unfinishedRetryAttempted || recoveringAbort,
					mayWrite: hasMutationToolCapability(agent.tools, agent.mcpDirectTools),
					acted: result.observedMutationAttempt === true,
					hasRetainedSession: Boolean(options.sessionFile && existsSync(options.sessionFile)),
					limits: {
						timeMs: options.deadlineAt !== undefined
							? Math.max(0, options.deadlineAt - Date.now())
							: result.timedOut ? 0 : options.timeoutMs,
						turns: result.toolBudgetBlocked ? 0 : undefined,
						costUsd: options.usageBudget?.costUsd?.hard !== undefined
							? options.usageBudget.costUsd.hard - aggregateUsage.cost
							: undefined,
					},
				}, taskWithAcceptance);
				if (unfinished.openPointsLine) parentNotes.push(unfinished.openPointsLine);
				if (unfinished.unfinishedLine) parentNotes.push(unfinished.unfinishedLine);
				if (unfinished.retry) {
					unfinishedRetryAttempted = true;
					nextAttemptTask = unfinished.retry.task;
					continue;
				}
			}
			if (recoveringAbort && !attemptSucceeded) break modelAttemptsLoop;
			if (options.workflowChildPermitLaunch && !attemptSucceeded) break modelAttemptsLoop;
			// Preserve the legacy intercom handoff contract: once this logical run has
			// been handed to a supervisor, terminating that attempt must not launch a
			// startup retry. Explicit user detach retains the startup retry.
			if (intercomDetached || result.timedOut) break modelAttemptsLoop;
			if (attemptSucceeded) break modelAttemptsLoop;

			const dispatchedDurationMs = result[DISPATCHED_DURATION_MS];
			const startupFailure = launched && dispatchedDurationMs !== undefined && isRetryableSubagentStartupFailure({
				exitCode: result.exitCode,
				error: result.error,
				finalOutput: result.finalOutput,
				messageCount: result.messages?.length ?? 0,
				toolCount: result.progressSummary?.toolCount ?? 0,
				usage: result.usage,
				durationMs: dispatchedDurationMs,
				protocolError: result.protocolError,
				processSignal: result.processSignal,
				assistantResponsePending: Boolean(result[ASSISTANT_RESPONSE_PENDING]),
				detached: result.detached,
				interrupted: result.interrupted,
				timedOut: result.timedOut,
				stopped: result.stopped,
			});
			const retryDelayMs = SUBAGENT_STARTUP_RETRY_DELAYS_MS[startupAttemptIndex];
			if (startupFailure && retryDelayMs !== undefined) {
				const retryNote = formatSubagentStartupRetryNote({
					model: attempt.model,
					attempt: startupAttemptIndex + 1,
					maxAttempts: SUBAGENT_STARTUP_RETRY_DELAYS_MS.length + 1,
					delayMs: retryDelayMs,
				});
				const shouldRetry = await waitForSubagentStartupRetry(retryDelayMs, [options.signal, options.interruptSignal]);
				if (!shouldRetry) {
					if (options.signal?.aborted) {
						const cancellationError = "Subagent startup retry cancelled before relaunch.";
						result.stopped = true;
						result.error = cancellationError;
						result.finalOutput = cancellationError;
						if (result.progress) result.progress.error = cancellationError;
					} else {
						result.exitCode = 0;
						result.interrupted = true;
						result.error = undefined;
						result.finalOutput = "Interrupted. Waiting for explicit next action.";
						if (result.progress) {
							result.progress.status = "running";
							result.progress.error = undefined;
						}
					}
					break modelAttemptsLoop;
				}
				if (!taskDeliveryOverride && result.processSignal === "SIGKILL") {
					taskDeliveryOverride = "file";
					attemptNotes.push("[startup-retry] retrying with file task delivery to keep the task text out of the child process argv.");
				}
				attempt.error = retryNote;
				attemptNotes.push(retryNote);
				continue;
			}
			if (startupFailure) {
				const startupError = formatSubagentStartupRetryExhaustedError({
					model: attempt.model,
					attempts: startupAttemptIndex + 1,
				});
				result.error = startupError;
				result.finalOutput = startupError;
				if (result.progress) {
					result.progress.error = startupError;
					result.progress.status = "failed";
				}
				attempt.error = startupError;
				break modelAttemptsLoop;
			}
			// A route that failed before the child did anything starts the run again on the next route,
			// unless the user stopped the run: a stop is not a route problem.
			const routeFailure = launched ? routeStartFailureCause({
				exitCode: result.exitCode,
				error: result.error,
				finalOutput: result.finalOutput,
				messageCount: result.messages?.length ?? 0,
				toolCount: result.progressSummary?.toolCount ?? 0,
				usage: result.usage,
				protocolError: result.protocolError,
				processSignal: result.processSignal,
				observedMutationAttempt: result.observedMutationAttempt,
				assistantResponsePending: Boolean(result[ASSISTANT_RESPONSE_PENDING]),
				detached: result.detached,
				interrupted: result.interrupted,
				timedOut: result.timedOut,
				stopped: result.stopped,
				turnBudgetExceeded: result.turnBudgetExceeded,
			}) : undefined;
			const nextRoute = routeFailure && !options.signal?.aborted && !options.interruptSignal?.aborted
				? nextRouteFallback({ routes: modelCandidates, failedIndex: modelIndex, fallbacksUsed: routeFallbacksUsed, paidVendors: paidVendorsFor(options.cwd ?? runtimeCwd) })
				: undefined;
			if (routeFailure && nextRoute) {
				routeFallbacksUsed++;
				attempt.routeFailure = routeFailure;
				const note = formatRouteFallbackNote({ from: attempt.model, to: nextRoute.route, cause: routeFailure });
				attemptNotes.push(note);
				parentNotes.push(note);
				// The loop's own increment lands on the next route.
				modelIndex = nextRoute.index - 1;
				continue modelAttemptsLoop;
			}
			if (isContextOverflow(result.error)) {
				result.contextOverflow = true;
				attemptNotes.push(`[fallback] ${attempt.model} failed: context overflow — the input exceeds this model's context window. Reduce the task input or use a model with a larger context window.`);
			}
			break modelAttemptsLoop;
		}
	}

	const result = withRunContext(lastResult ?? {
		index: options.index ?? 0,
		agent: agentName,
		task,
		exitCode: 1,
		messages: [],
		usage: emptyUsage(),
		error: "Subagent did not produce a result.",
	} satisfies SingleResult, options.context);
	result.task = task;
	if (parentNotes.length > 0) result.notes = parentNotes;
	if (lastDispatchedResult) {
		freeRun?.finish({ model: lastDispatchedResult.model, ok: lastDispatchedResult.exitCode === 0 && !lastDispatchedResult.error, error: lastDispatchedResult.error });
	}

	result.usage = aggregateUsage;
	result.attemptedModels = attemptedModels.length > 0 || result.admissionFailure ? attemptedModels : undefined;
	result.modelAttempts = modelAttempts.length > 0 || result.admissionFailure ? modelAttempts : undefined;
	result.progressSummary = {
		...(childSessionName ? { sessionName: childSessionName } : {}),
		toolCount: totalToolCount,
		progressEvidence: { ...progressEvidence.summary },
		tokens: aggregateUsage.input + aggregateUsage.output,
		durationMs: totalDurationMs,
	};
	if (transcriptWriter) result.transcriptPath = artifactPathsResult?.transcriptPath;
	if (transcriptWriter?.getError()) result.transcriptError = transcriptWriter.getError();

	const writeOutputArtifact = (outputPath: string): void => writeArtifact(outputPath, formatOutputArtifactContent({
		output: artifactOutputByResult.get(result) ?? result.finalOutput ?? "",
		error: result.error,
		transcriptPath: result.transcriptPath,
		metadataPath: options.artifactConfig?.includeMetadata === false ? undefined : artifactPathsResult?.metadataPath,
	}));
	const recordArtifactFailure = (error: unknown): void => {
		const message = `Artifact output post-processing failed: ${error instanceof Error ? error.message : String(error)}`;
		result.outputSaveError = result.outputSaveError ? `${result.outputSaveError}\n${message}` : message;
	};
	try {
		const artifacts = options.artifactConfig?.enabled !== false ? artifactPathsResult : undefined;
		if (artifacts) {
			result.artifactPaths = artifacts;
			if (options.artifactConfig?.includeOutput !== false) writeOutputArtifact(artifacts.outputPath);
		}
		if (options.maxOutput) {
			const truncationResult = truncateOutput(result.finalOutput ?? "", { ...DEFAULT_MAX_OUTPUT, ...options.maxOutput }, artifacts?.outputPath);
			if (truncationResult.truncated) result.truncation = truncationResult;
		}
	} catch (error) {
		recordArtifactFailure(error);
	}

	if (options.sessionFile && (existsSync(options.sessionFile) || result.messages?.length)) {
		result.sessionFile = options.sessionFile;
	} else if (shareEnabled && options.sessionDir) {
		const sessionFile = findLatestSessionFile(options.sessionDir);
		if (sessionFile) result.sessionFile = sessionFile;
	}

	const childWrittenOutput = options.outputPath
		? extractChildWrittenOutput(result.messages, options.outputPath, options.cwd ?? runtimeCwd)
		: undefined;
	try {
		if (result.interrupted && detachedReason === "user request") {
			// Only an accepted user-detach receipt needs a non-rejecting terminal
			// ledger. Attached and background execution retain their baseline
			// acceptance behavior.
			result.acceptance = buildInterruptedAcceptanceLedger(effectiveAcceptance);
		} else if (result.stopped) {
			result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, { id: "stopped", message: "Acceptance was not evaluated because the subagent was stopped." });
		} else if (result.timedOut) {
			result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, { id: "timeout", message: "Acceptance was not evaluated because the subagent timed out." });
		} else if (result.admissionFailure) {
			result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, { id: "admission", message: "Acceptance was not evaluated because the child did not launch." });
		} else {
			result.acceptance = await evaluateAcceptance({
				acceptance: effectiveAcceptance,
				fileBaseline,
				task,
				messages: result.messages,
				output: acceptanceOutputByResult.get(result) ?? result.finalOutput ?? "",
				report: (result as SingleResult & { structuredAcceptanceReport?: import("../../shared/types.ts").AcceptanceReport; structuredAcceptanceReportError?: string }).structuredAcceptanceReport,
				reportError: (result as SingleResult & { structuredAcceptanceReport?: import("../../shared/types.ts").AcceptanceReport; structuredAcceptanceReportError?: string }).structuredAcceptanceReportError,
				fileOutput: childWrittenOutput !== undefined && options.outputPath
					? { content: childWrittenOutput, path: options.outputPath, authoritative: options.outputMode === "file-only", durable: result.savedOutputPath !== undefined }
					: undefined,
				cwd: options.cwd ?? runtimeCwd,
				reportOptional: isAgentContractV1(options.agentContract),
				artifactsDir: options.artifactsDir,
				runId: options.runId,
			});
		}
	} catch (error) {
		const message = `Acceptance evaluation failed: ${error instanceof Error ? error.message : String(error)}`;
		result.acceptance = buildSkippedAcceptanceLedger(effectiveAcceptance, { id: "acceptance-evaluation", message });
	}
	const acceptanceFailure = acceptanceFailureMessage(result.acceptance);
	stripAcceptanceReportsFromMessages(result.messages);
	const missingVisualEvidence = result.acceptance.runtimeChecks.some((check) => check.id === "visual-source-evidence" && check.status === "failed");
	if (acceptanceFailure && (missingVisualEvidence || hasFailedFileVerification(result.acceptance.runtimeChecks) || (result.acceptance.explicit && !isAgentContractV1(options.agentContract))) && result.exitCode === 0 && !result.interrupted && !result.timedOut) {
		result.exitCode = 1;
		if (result.savedOutputPath) {
			result.finalOutput = finalizeSingleOutput({
				fullOutput: result.finalOutput ?? "",
				outputPath: options.outputPath,
				outputMode: result.outputMode,
				exitCode: result.exitCode,
				preserveSavedOutput: true,
				savedPath: result.savedOutputPath,
				outputReference: result.outputReference,
			}).displayOutput;
			artifactOutputByResult.set(result, result.finalOutput);
		}
		result.error = result.error ? `${result.error}\n${acceptanceFailure}` : acceptanceFailure;
		if (artifactPathsResult && options.artifactConfig?.enabled !== false && options.artifactConfig?.includeOutput !== false) {
			try {
				writeOutputArtifact(artifactPathsResult.outputPath);
			} catch (error) {
				recordArtifactFailure(error);
			}
		}
		if (result.progress) {
			result.progress.status = "failed";
			result.progress.error = result.error;
		}
	}
	if (isAgentContractV1(options.agentContract)) attachContractProjections(result);
	redactResultPrompt(result);
	try {
		persistResultMetadata(result);
	} catch (error) {
		result.metadataSaveError = error instanceof Error ? error.message : String(error);
	}

	return result;
}

async function runSyncCompletion(
	runtimeCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	options: RunSyncOptions,
): Promise<SingleResult> {
	let orcaProgressTab: OrcaProgressTab | undefined;
	try {
		const result = await runSyncCompletionInner(runtimeCwd, agents, agentName, task, {
			...options,
			onOrcaProgressTabCreated: (tab) => { orcaProgressTab = tab; },
		});
		orcaProgressTab?.finish(result.stopped ? "stopped" : result.exitCode === 0 && !result.error ? "completed" : "failed", result.sessionFile);
		return result;
	} catch (error) {
		orcaProgressTab?.finish("failed");
		throw error;
	}
}

/**
 * Runs the authoritative completion pipeline independently from the foreground
 * receipt. Detachment is same-runtime only: it does not adopt or daemonize work.
 */
export async function runSync(
	runtimeCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	options: RunSyncOptions,
): Promise<SingleResult> {
	// Capture the strict contract before consumer-owned objects can be mutated
	// after a detached receipt is published.
	const strictContract = isAgentContractV1(options.agentContract);
	let processObserved=false;
	const lifecycle=(status: "running" | "completed" | "failed" | "stopped" | "paused")=>{
		try { options.onLifecycle?.(status); } catch { /* Telemetry must not change execution. */ }
	};
	if (options.signal?.aborted) {
		// Dead-on-arrival launches must not spawn: the child would load full
		// context and then be killed (observed: most signaled-run spend buys
		// nothing). Skip before context assembly with an honest stopped row.
		lifecycle("stopped");
		return { index: 0, agent: agentName, task, exitCode: 0, stopped: true, error: "Subagent launch skipped: parent signal was already aborted.", usage: emptyUsage(), messages: [], modelAttempts: [], attemptedModels: [] };
	}
	let detachedReason: string | undefined;
	let publishedReceipt: SingleResult | undefined;
	let activeDetachAttempt: ((reason?: string) => boolean) | undefined;
	let detachReadyPublished = false;
	let resolveReceipt!: (result: SingleResult) => void;
	const receipt = new Promise<SingleResult>((resolve) => { resolveReceipt = resolve; });
	const originSignal = options.signal;
	const originController = new AbortController();
	const forwardOriginAbort = () => {
		if (!detachedReason) originController.abort(originSignal?.reason);
	};
	if (originSignal?.aborted) forwardOriginAbort();
	else originSignal?.addEventListener("abort", forwardOriginAbort, { once: true });

	const completion = runSyncCompletion(runtimeCwd, agents, agentName, task, {
		...options,
		onProcessStarted: () => {
			if (!processObserved) { processObserved=true; lifecycle('running'); }
			try { options.onProcessStarted?.(); } catch {}
		},
		signal: originController.signal,
		onDetachedExit: undefined,
		onDetachReceipt: (detachedReceipt) => {
			if (detachedReason || publishedReceipt) return false;
			// Keep the authoritative result, fallback snapshot, and caller receipt
			// separately owned while the completion pipeline remains live.
			publishedReceipt = structuredClone(detachedReceipt);
			const callerReceipt = structuredClone(detachedReceipt);
			// A strict contract was already validated before detach; normalize private
			// and caller snapshots to the only safely known version.
			publishedReceipt.agentContract = strictContract ? { version: 1 } : undefined;
			callerReceipt.agentContract = strictContract ? { version: 1 } : undefined;
			detachedReason = detachedReceipt.detachedReason ?? "user request";
			resolveReceipt(callerReceipt);
			return true;
		},
		onDetachReady: (detachAttempt) => {
			activeDetachAttempt = detachAttempt;
			if (detachReadyPublished) return;
			detachReadyPublished = true;
			options.onDetachReady?.((reason = "user request") => {
				if (detachedReason || originController.signal.aborted) return false;
				return activeDetachAttempt?.(reason) ?? false;
			});
		},
	});

	const authoritativeCompletion = completion.catch((error: unknown) => {
		if (!publishedReceipt || !detachedReason) throw error;
		const message = error instanceof Error ? error.message : String(error);
		const failureMessage = `Detached completion pipeline failed after receipt: ${message}`;
		const failedProgress: AgentProgress = publishedReceipt.progress
			? { ...publishedReceipt.progress, status: "failed", error: failureMessage }
			: {
				index: options.index ?? 0,
				agent: publishedReceipt.agent,
				status: "failed",
				task: publishedReceipt.task,
				recentTools: [],
				recentOutput: [],
				toolCount: publishedReceipt.progressSummary?.toolCount ?? 0,
				tokens: publishedReceipt.progressSummary?.tokens ?? 0,
				durationMs: publishedReceipt.progressSummary?.durationMs ?? 0,
				error: failureMessage,
			};
		const failedResult: SingleResult = redactResultPrompt({
			...publishedReceipt,
			detached: undefined,
			detachedReason,
			exitCode: 1,
			error: failureMessage,
			finalOutput: failureMessage,
			progress: failedProgress,
			progressSummary: summarizeProgress(failedProgress),
			acceptance: publishedReceipt.acceptance
				? buildSkippedAcceptanceLedger(publishedReceipt.acceptance.effectiveAcceptance, { id: "completion-pipeline", message: failureMessage })
				: undefined,
		});
		if (strictContract) attachContractProjections(failedResult);
		try {
			// Replace the provisional detach receipt metadata with the authoritative
			// terminal failure. Persistence remains best-effort and cannot orphan work.
			persistSingleResultMetadata({
				metadataPath: failedResult.artifactPaths?.metadataPath,
				enabled: options.artifactConfig?.enabled !== false && options.artifactConfig?.includeMetadata !== false,
				runId: options.runId,
				agent: failedResult.agent,
				task: failedResult.task,
				result: failedResult,
			});
		} catch (metadataError) {
			failedResult.metadataSaveError = metadataError instanceof Error ? metadataError.message : String(metadataError);
		}
		return failedResult;
	});

	let terminalCallbackInvoked = false;
	void authoritativeCompletion.then((terminalResult) => {
		if (processObserved || terminalResult.admissionFailure) lifecycle(terminalResult.stopped ? 'stopped' : terminalResult.interrupted ? 'paused' : terminalResult.exitCode === 0 && !terminalResult.error ? 'completed' : 'failed');
		if (!detachedReason || terminalCallbackInvoked) return;
		terminalCallbackInvoked = true;
		terminalResult.detached = undefined;
		terminalResult.detachedReason = detachedReason;
		try {
			options.onDetachedExit?.(terminalResult);
		} catch {
			// The authoritative result has settled. Consumer callback failures are
			// contained here; each consumer owns cleanup through its own finally block.
		}
	}).catch(() => {
		if (processObserved) lifecycle('failed');
		// Attached completion rejection remains observable through the returned
		// promise without becoming an unhandled side-channel rejection.
	}).finally(() => {
		originSignal?.removeEventListener("abort", forwardOriginAbort);
	});

	return Promise.race([authoritativeCompletion, receipt]);
}
