import { createProgressEvidence } from "../../shared/progress-evidence.ts";
import * as path from "node:path";
import type { AgentConfig } from "../../agents/agents.ts";
import type { ChildTranscriptWriter } from "../../shared/child-transcript.ts";
import type { AgentProgress, ArtifactPaths, RunSyncOptions, SingleResult, Usage } from "../../shared/types.ts";
import { validateImplementationToolContract } from "../shared/completion-guard.ts";
import type { OrcaProgressTab } from "../shared/orca-progress-tabs.ts";
import { resolvePermissionRules } from "../shared/permissions.ts";
import { applyThinkingSuffix, buildPiArgs, cleanupTempDir, deriveForkPromptCacheKey, projectLaunchResolvedChildExtensions, resolvePiLaunchToolPlan, type SubagentTaskDelivery } from "../shared/pi-args.ts";
import { deriveChildSessionName } from "../../shared/child-session-name.ts";
import { decodeSubagentCapabilityCeiling, SUBAGENT_CAPABILITY_CEILING_ENV } from "../shared/capability-ceiling.ts";
import { resolveEffectiveThinking, splitKnownThinkingSuffix } from "../../shared/model-info.ts";
import { assertThinkingWithinCeiling } from "../../shared/thinking-ceiling.ts";
import { childLaunchRole } from "../shared/session-model.ts";
import type { ModelRouteCandidate } from "../../shared/model-route.ts";
import type { PendingChildAssistantResponse } from "../shared/subagent-startup-retry.ts";
import { initialToolBudgetState } from "../shared/tool-budget.ts";
import { resolveWatchdogConfig } from "../../watchdog/settings.ts";
import { agentDefinitionDigest, launchBindingDigest } from "../../shared/launch-contract.ts";
import { workflowChildPermitRoutes } from "../../shared/workflow-child-permit.ts";
import { resolveChildWatchdogConfig } from "../../watchdog/child-status.ts";

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

export function withRunContext<T extends SingleResult>(result: T, context: RunSyncOptions["context"]): T {
	if (!context) return result;
	result.context = context;
	return result;
}

export const AFTER_COMPACTION_SETTLEMENT = Symbol("afterCompactionSettlement");
export const DISPATCHED_DURATION_MS = Symbol("dispatchedDurationMs");
export const ASSISTANT_RESPONSE_PENDING = Symbol("assistantResponsePending");
export type ForegroundAttemptResult = SingleResult & {
	[AFTER_COMPACTION_SETTLEMENT]?: true;
	[DISPATCHED_DURATION_MS]?: number;
	[ASSISTANT_RESPONSE_PENDING]?: PendingChildAssistantResponse;
};

/** One attempt's inputs and the live records every step of it writes to. */
export interface AttemptContext {
	agent: AgentConfig;
	task: string;
	options: RunSyncOptions;
	result: ForegroundAttemptResult;
	progress: AgentProgress;
	startTime: number;
}

export interface AttemptShared {
	sessionEnabled: boolean;
	systemPrompt: string;
	resolvedSkillNames?: string[];
	modelCandidates?: string[];
	modelRouteCandidates?: ModelRouteCandidate[];
	modelRouteCandidate?: ModelRouteCandidate;
	skillsWarning?: string;
	jsonlPath?: string;
	artifactPaths?: ArtifactPaths;
	transcriptWriter?: ChildTranscriptWriter;
	attemptNotes: string[];
	originalTask?: string;
	taskDelivery?: SubagentTaskDelivery;
	orcaProgressTab?: OrcaProgressTab;
	launchWarnings: { emitted: boolean };
	verifyModel: boolean;
	progressEvidence: ReturnType<typeof createProgressEvidence>;
	onLaunch: () => void;
}

export type PreparedLaunch = Exclude<ReturnType<typeof prepareAttemptLaunch>, { rejected: ForegroundAttemptResult }>;

/** Builds the child's command line, tool plan and starting records, or rejects the launch on its tool contract. */
export function prepareAttemptLaunch(runtimeCwd: string, agent: AgentConfig, task: string, model: string | undefined, options: RunSyncOptions, shared: AttemptShared) {
	const effectiveThinking = options.thinkingOverride;
	const modelArg = applyThinkingSuffix(model, effectiveThinking, options.thinkingOverride !== undefined);
	assertThinkingWithinCeiling({ model: modelArg, configThinking: effectiveThinking, ceiling: options.thinkingCeiling, agent: agent.name, runId: options.runId });
	const expectedModelForVerification = shared.verifyModel ? modelArg : undefined;
	const admittedModels=[...new Set((shared.modelCandidates ?? []).map(value=>splitKnownThinkingSuffix(value).baseModel))].slice(0,8);
	const permitRoutes=options.workflowChildPermitLaunch ? workflowChildPermitRoutes(options.workflowChildPermitLaunch.permit) : undefined;
	const resolvedThinking = resolveEffectiveThinking(modelArg, effectiveThinking);
	// Display name for the child session: applied inside the child via
	// PI_SUBAGENT_SESSION_NAME and echoed back on the result payload so hosts
	// can label this run without reading the child's session file.
	const childSessionName = deriveChildSessionName({ agent: agent.name, task: shared.originalTask ?? task });
	const watchdogConfig = resolveWatchdogConfig(options.cwd ?? runtimeCwd);
	const childWatchdog = watchdogConfig.ok
		? resolveChildWatchdogConfig({
			config: watchdogConfig.config,
			agent: agent.name,
			runId: options.runId,
			childIndex: options.index ?? 0,
		})
		: undefined;
	const permissionRules = resolvePermissionRules(options.permissions, agent.permissions);
	const permissionAuditPath = permissionRules && options.artifactsDir
		? path.join(options.artifactsDir, "permission-audit", `${options.runId}-${options.index ?? 0}.jsonl`)
		: undefined;
	const { args, env: sharedEnv, tempDir, toolDiagnosticPath, runtimeAcknowledgedExtensionsPath, capabilityAudit, warnings } = buildPiArgs({
		baseArgs: ["--mode", "json", "-p"],
		role: childLaunchRole(agent, options.cwd ?? runtimeCwd, options.role),
		task,
		taskDelivery: shared.taskDelivery,
		sessionEnabled: shared.sessionEnabled,
		sessionDir: options.sessionDir,
		sessionFile: options.sessionFile,
		model: modelArg,
		thinking: effectiveThinking,
		systemPromptMode: agent.systemPromptMode,
		inheritProjectContext: agent.inheritProjectContext,
		inheritGlobalContext: agent.inheritGlobalContext,
		inheritSkills: agent.inheritSkills,
		requireReadTool: Boolean(shared.resolvedSkillNames?.length),
		tools: agent.tools,
		excludeTools: agent.excludeTools,
		allowNestedSubagents: agent.allowNestedSubagents,
		extensions: agent.extensions,
		subagentOnlyExtensions: agent.subagentOnlyExtensions,
		systemPrompt: shared.systemPrompt,
		mcpDirectTools: agent.mcpDirectTools,
		cwd: options.cwd ?? runtimeCwd,
		promptFileStem: agent.name,
		intercomSessionName: options.intercomSessionName,
		sessionName: childSessionName,
		orchestratorIntercomTarget: options.orchestratorIntercomTarget,
		runId: options.runId,
		childAgentName: agent.name,
		childIndex: options.index ?? 0,
		parentEventSink: options.nestedRoute?.eventSink,
		parentControlInbox: options.nestedRoute?.controlInbox,
		parentRootRunId: options.nestedRoute?.rootRunId,
		parentCapabilityToken: options.nestedRoute?.capabilityToken,
		runFanoutBudget: options.runFanoutBudget,
		parentSessionId: options.parentSessionId,
		forkCacheKey: options.context === "fork" ? deriveForkPromptCacheKey(options.parentSessionId) : undefined,
		steerInboxDir: options.steerInboxDir,
		steerCapabilityPath: options.steerCapabilityPath,
		steerAckDir: options.steerAckDir,
		structuredOutput: options.structuredOutput,
		fast: options.fast ?? agent.fast,
		modelCandidates: shared.modelCandidates,
		modelRouteCandidates: shared.modelRouteCandidates,
		modelRouteCandidate: shared.modelRouteCandidate,
		toolBudget: options.toolBudget,
		tokenBudget: options.usageBudget?.tokens?.hard,
		allowZeroToolBudget: options.allowZeroToolBudget,
		permissionRules,
		permissionAuditPath,
		childWatchdog,
		waitToolEnabled: options.waitToolEnabled,
		waitToolDefaultTimeoutMs: options.waitToolDefaultTimeoutMs,
		gitAuthority: options.gitAuthority,
		capabilityCeiling: options.capabilityCeiling,
		thinkingCeiling: options.thinkingCeiling,
		extensionBindings: options.extensionBindings,
		runtimeSnapshotHost: options.runtimeSnapshotHost,
	});
	if (!shared.launchWarnings.emitted && warnings.length > 0) {
		for (const warning of warnings) console.warn(`[pi-subagents] ${warning}`);
		shared.launchWarnings.emitted = true;
	}

	const toolPlan = resolvePiLaunchToolPlan({
		tools: agent.tools,
		allowNestedSubagents: agent.allowNestedSubagents,
		extensions: agent.extensions,
		subagentOnlyExtensions: agent.subagentOnlyExtensions,
		mcpDirectTools: agent.mcpDirectTools,
		cwd: options.cwd ?? runtimeCwd,
		requireReadTool: Boolean(shared.resolvedSkillNames?.length),
		structuredOutput: Boolean(options.structuredOutput),
		excludeTools: agent.excludeTools,
		fast: options.fast ?? agent.fast,
		model: modelArg,
		modelCandidates: shared.modelCandidates,
		capabilityCeiling: options.capabilityCeiling,
		inheritedCapabilityCeiling: decodeSubagentCapabilityCeiling(process.env[SUBAGENT_CAPABILITY_CEILING_ENV]),
		agentName: agent.name,
		permissionRules,
		runtimeSnapshotHost: options.runtimeSnapshotHost,
	});
	const contractTools = toolPlan.explicitToolAllowlist ? toolPlan.effectiveToolAllowlist : undefined;
	const contractError = validateImplementationToolContract({
		agent: agent.name,
		task: shared.originalTask ?? task,
		tools: contractTools,
		mcpDirectTools: toolPlan.effectiveMcpTools,
		configuredExtensions: toolPlan.configuredExtensions,
		requestedTools: toolPlan.requestedBuiltinTools,
		acceptanceRole: agent.acceptanceRole,
		completionGuard: agent.completionGuard,
	});
	if (contractError) {
		cleanupTempDir(tempDir);
		const rejected: ForegroundAttemptResult = {
				index: options.index ?? 0,
				agent: agent.name,
				task,
				...(childSessionName ? { sessionName: childSessionName } : {}),
				messages: [],
				finalOutput: "",
				exitCode: 1,
				error: contractError,
				usage: emptyUsage(),
				model: modelArg,
				modelAttempts: [],
				attemptedModels: [],
				progressSummary: { status: "failed", toolCount: 0, tokens: 0, durationMs: 0 },
				...(toolPlan.capabilityCeiling ? { capabilityCeiling: toolPlan.capabilityCeiling } : {}),
				...(toolPlan.capabilityAudit ? { capabilityAudit: toolPlan.capabilityAudit } : {}),
		};
		return { rejected };
	}
	const launchResolvedExtensions = projectLaunchResolvedChildExtensions(toolPlan);
	const launchContractDigest = launchBindingDigest({
		definitionDigest: agentDefinitionDigest(agent),
		task: shared.originalTask ?? task,
		...(modelArg ? { model: modelArg } : {}),
		modelCandidates: shared.modelCandidates,
		...((options.fast ?? agent.fast) !== undefined ? { fast: options.fast ?? agent.fast } : {}),
		...(resolvedThinking ? { thinking: resolvedThinking } : {}),
		...(options.thinkingCeiling ? { thinkingCeiling: options.thinkingCeiling } : {}),
		systemPrompt: shared.systemPrompt,
		systemPromptMode: agent.systemPromptMode,
		inheritProjectContext: agent.inheritProjectContext,
		inheritGlobalContext: agent.inheritGlobalContext,
		inheritSkills: agent.inheritSkills,
		skills: shared.resolvedSkillNames ?? [],
		tools: toolPlan.effectiveToolAllowlist,
		...(toolPlan.excludeTools.length > 0 ? { excludeTools: toolPlan.excludeTools } : {}),
		extensions: toolPlan.extensionArgs,
		mcpDirectTools: toolPlan.effectiveMcpTools,
		...(options.outputPath ? { outputPath: options.outputPath } : {}),
		outputMode: options.outputMode ?? "inline",
		...(options.structuredOutput ? { structuredOutputSchema: options.structuredOutput.schema } : {}),
		...(options.extensionBindings ? { extensionBindings: options.extensionBindings } : {}),
	});
	const result: ForegroundAttemptResult = withRunContext({
		index: options.index ?? 0,
		agent: agent.name,
		task: shared.originalTask ?? task,
		...(childSessionName ? { sessionName: childSessionName } : {}),
		...(options.agentContract ? { agentContract: options.agentContract } : {}),
		launchContractDigest,
		launchResolvedExtensions,
		exitCode: 0,
		outputState: "absent",
		messages: [],
		usage: emptyUsage(),
		model: modelArg,
		...(options.role ? { role: options.role } : {}),
		...(resolvedThinking ? { thinking: resolvedThinking } : {}),
		artifactPaths: shared.artifactPaths,
		transcriptPath: shared.transcriptWriter ? shared.artifactPaths?.transcriptPath : undefined,
		skills: shared.resolvedSkillNames,
		skillsWarning: shared.skillsWarning,
		...(options.toolBudget ? { toolBudget: initialToolBudgetState(options.toolBudget) } : {}),
		...(options.capabilityCeiling ? { capabilityCeiling: options.capabilityCeiling } : {}),
		...(capabilityAudit ? { capabilityAudit } : {}),
	}, options.context);
	const startTime = Date.now();
	const progressEvidence = shared.progressEvidence;
	// A settled attempt may reuse tool IDs on restart. Retain totals and target
	// evidence, but never pair a new attempt with an unfinished previous call.
	progressEvidence.pending.clear();
	progressEvidence.settled.clear();
	const progress: AgentProgress = {
		index: options.index ?? 0,
		agent: agent.name,
		...(childSessionName ? { sessionName: childSessionName } : {}),
		status: "running",
		task,
		skills: shared.resolvedSkillNames,
		progressEvidence: { ...progressEvidence.summary },
		recentTools: [],
		recentOutput: [...shared.attemptNotes],
		toolCount: 0,
		tokens: 0,
		...(modelArg ? { model: modelArg } : {}),
		...(resolvedThinking ? { thinking: resolvedThinking } : {}),
		inputTokens: 0,
		outputTokens: 0,
		durationMs: 0,
		lastActivityAt: startTime,
	};
	result.progress = progress;
	const context: AttemptContext = { agent, task, options, result, progress, startTime };
	return { rejected: undefined, context, args, sharedEnv, tempDir, toolDiagnosticPath, runtimeAcknowledgedExtensionsPath, toolPlan, contractTools, childSessionName, modelArg, resolvedThinking, childWatchdog, launchResolvedExtensions, launchContractDigest, permitRoutes, admittedModels, expectedModelForVerification };
}
