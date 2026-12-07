import { addUsageCost, addAuxiliaryUsage } from "../../shared/cost-accounting.ts";
import { observeProgressEvidence } from "../../shared/progress-evidence.ts";
import type { Message } from "@yunuspi/ai";
import { extractTextFromContent } from "../../shared/utils.ts";
import { createJsonlWriter } from "../../shared/jsonl-writer.ts";
import { formatSubagentModelVerificationError } from "../shared/session-model.ts";
import { recoveryRoutes } from "../../../../lib/free-models.ts";
import { updatePendingAssistantResponse } from "../shared/subagent-startup-retry.ts";
import { isMutatingTool } from "../shared/long-running-guard.ts";
import { toolBudgetState } from "../shared/tool-budget.ts";
import { createBoundedByteTail } from "../shared/child-protocol.ts";
import { isChildWatchdogStatusEvent } from "../../watchdog/child-status.ts";
import { ASSISTANT_RESPONSE_PENDING, type AttemptContext, type AttemptShared } from "./attempt-launch.ts";
import { appendRecentOutput } from "./attempt-updates.ts";
import { type PendingToolResult, createAttemptActivity } from "./attempt-activity.ts";
import { createAttemptTimeouts } from "./attempt-timeouts.ts";
import { createChildSettlement } from "./attempt-settlement.ts";

/** What the event stream showed that the attempt's verdict depends on. */
export interface AttemptSeen {
	observedMutationAttempt: boolean;
	structuredOutputToolInvoked: boolean;
	structuredOutputMessageStartIndex?: number;
	intercomStarted: boolean;
	assistantError?: string;
}

/** Turns the child's stdout lines into progress, usage, tool tracking and the final answer. */
export function createAttemptEvents({ agent, options, result, progress, startTime }: AttemptContext, input: {
	shared: AttemptShared;
	expectedModel: string | undefined;
	seen: AttemptSeen;
	jsonlWriter: ReturnType<typeof createJsonlWriter>;
	settlement: ReturnType<typeof createChildSettlement>;
	activity: ReturnType<typeof createAttemptActivity>;
	timeouts: ReturnType<typeof createAttemptTimeouts>;
	fireUpdate: () => void;
}) {
	const { shared, expectedModel, seen, jsonlWriter, settlement, activity, timeouts, fireUpdate } = input;
	let pendingToolResult: PendingToolResult | undefined;
	const rawStdoutTail = createBoundedByteTail();
	const processLine = (line: string) => {
		if (!line.trim()) return;
		jsonlWriter.writeLine(line);
		let evt: { type?: string; message?: Message; toolName?: string; toolCallId?: string; args?: unknown; willRetry?: unknown };
		try {
			evt = JSON.parse(line) as { type?: string; message?: Message; toolName?: string; toolCallId?: string; args?: unknown; willRetry?: unknown };
		} catch {
			rawStdoutTail.push(`${line}\n`);
			shared.transcriptWriter?.writeStdoutLine(line);
			shared.orcaProgressTab?.append(`${line}\n`);
			// Non-JSON stdout lines are expected; only structured events are parsed.
			return;
		}
		shared.transcriptWriter?.writeChildEvent(evt);
		shared.orcaProgressTab?.event(evt);
		result[ASSISTANT_RESPONSE_PENDING] = updatePendingAssistantResponse(result[ASSISTANT_RESPONSE_PENDING], evt);
		addAuxiliaryUsage(result.usage, evt);
		settlement.observe(evt);

		if (isChildWatchdogStatusEvent(evt)) {
			settlement.acceptWatchdog(evt);
			return;
		}

		const now = Date.now();
		progress.progressEvidence = observeProgressEvidence(shared.progressEvidence, evt, now);
		progress.durationMs = now - startTime;
		progress.lastActivityAt = now;
		activity.update(now);

		if (evt.type === "tool_execution_start") {
			const toolArgs = evt.args && typeof evt.args === "object" && !Array.isArray(evt.args)
				? evt.args as Record<string, unknown>
				: {};
			const activeTool = evt.toolName !== undefined ? activity.start(evt as { toolCallId?: unknown; toolName: string }, toolArgs, now) : undefined;
			if (evt.toolName !== undefined) timeouts.armTool(evt as { toolCallId?: unknown; toolName: string });
			if (options.structuredOutput && evt.toolName === "structured_output") {
				seen.structuredOutputToolInvoked = true;
				seen.structuredOutputMessageStartIndex = result.messages?.length ?? 0;
			}
			if (options.allowIntercomDetach && (evt.toolName === "intercom" || evt.toolName === "contact_supervisor")) {
				seen.intercomStarted = true;
			}
			progress.toolCount++;
			if (options.toolBudget) {
				result.toolBudget = toolBudgetState(options.toolBudget, progress.toolCount);
			}
			const mutates = isMutatingTool(evt.toolName, toolArgs, agent.mutationTools);
			seen.observedMutationAttempt = seen.observedMutationAttempt || mutates;
			pendingToolResult = { tool: evt.toolName ?? "tool", path: activeTool?.path, mutates, startedAt: now };
			fireUpdate();
		}

		if (evt.type === "tool_execution_end") {
			timeouts.clearTool(evt);
			activity.finish(evt, now);
			activity.refresh();
			fireUpdate();
		}

		if (evt.type === "message_end" && evt.message) {
			result.messages!.push(evt.message);
			if (evt.message.role === "assistant") {
				result.stopReason = typeof evt.message.stopReason === "string" && /^[a-zA-Z_-]{1,64}$/.test(evt.message.stopReason)
					? evt.message.stopReason : undefined;
				addUsageCost(result.usage, evt.message.usage, evt.message.provider, evt.message.model);
				result.usage.turns++;
				progress.turnCount = result.usage.turns;
				const toolCalls = Array.isArray(evt.message.content)
					? evt.message.content.filter((part) => (part as { type?: string }).type === "toolCall")
					: [];
				const hasToolCall = toolCalls.length > 0;
				const terminalAssistantStop = (evt.message as { stopReason?: string }).stopReason === "stop" && !hasToolCall;
				const u = evt.message.usage;
				if (u) {
					const window = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
					result.usage.input += u.input || 0;
					result.usage.output += u.output || 0;
					result.usage.cacheRead += u.cacheRead || 0;
					result.usage.cacheWrite += u.cacheWrite || 0;
					progress.tokens = result.usage.input + result.usage.output;
					progress.inputTokens = result.usage.input;
					progress.outputTokens = result.usage.output;
					progress.window = window;
					progress.windowPeak = Math.max(progress.windowPeak ?? 0, window);
				}
				if (evt.message.model) {
					const observed = evt.message.provider && !evt.message.model.startsWith(`${evt.message.provider}/`) ? `${evt.message.provider}/${evt.message.model}` : evt.message.model;
					progress.model = observed;
					// Attribute the result to the route that actually produced this turn.
					result.model = observed;
					if (expectedModel && !hasToolCall) {
						const modelVerificationError = formatSubagentModelVerificationError(expectedModel, observed, options.availableModels, recoveryRoutes(shared.modelCandidates));
						if (modelVerificationError && !result.error) result.error = modelVerificationError;
					}
				}
				if (evt.message.errorMessage) seen.assistantError = evt.message.errorMessage;
				const assistantText = extractTextFromContent(evt.message.content);
				appendRecentOutput(progress, assistantText.split("\n").slice(-10));
				// Final assistant message: start the exit drain window.
				if (terminalAssistantStop) {
					if (!evt.message.errorMessage && assistantText.trim()) seen.assistantError = undefined;
					timeouts.clearTools();
					activity.clear();
					activity.refresh();
					settlement.assistantStopped(evt, Boolean(evt.message.errorMessage));
				}
			}
			activity.update(now);
			fireUpdate();
		}

		if (evt.type === "tool_result_end" && evt.message) {
			const toolResultCompletion = {
				toolCallId: (evt.message as { toolCallId?: unknown }).toolCallId ?? (evt as { toolCallId?: unknown }).toolCallId,
				toolName: (evt.message as { toolName?: unknown }).toolName ?? (evt as { toolName?: unknown }).toolName,
			};
			timeouts.clearTool(toolResultCompletion);
			if (activity.finish(toolResultCompletion, now)) activity.refresh();
			result.messages!.push(evt.message);
			const resultText = extractTextFromContent(evt.message.content);
			if (options.toolBudget && pendingToolResult && resultText.includes("Tool budget hard limit reached")) {
				result.toolBudgetBlocked = true;
				result.toolBudget = toolBudgetState(options.toolBudget, progress.toolCount, pendingToolResult.tool);
			}
			appendRecentOutput(progress, resultText.split("\n").slice(-10));
			const toolSnapshot = pendingToolResult;
			pendingToolResult = undefined;
			activity.noteToolResult(toolSnapshot, resultText, now);
			fireUpdate();
		}
	};
	return { processLine, rawStdout: () => rawStdoutTail.text() };
}
