/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */
import {
    BRANCH_SUMMARY_PREFIX,
    BRANCH_SUMMARY_SUFFIX,
    COMPACTION_SUMMARY_SUFFIX,
    bashExecutionToText,
    createBranchSummaryMessage,
    createCompactionSummaryMessage,
    createCustomMessage,
} from "@yunuspi/agent-core/harness/messages";
export {
    BRANCH_SUMMARY_PREFIX,
    BRANCH_SUMMARY_SUFFIX,
    COMPACTION_SUMMARY_SUFFIX,
    bashExecutionToText,
    createBranchSummaryMessage,
    createCompactionSummaryMessage,
    createCustomMessage,
};
export const COMPACTION_SUMMARY_PREFIX = `This is an automatically generated checkpoint condensing the earlier conversation to free up context. Treat it as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.

<summary>
`;
/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * Custom messages marked `excludeFromContext` are retained for UI/session
 * bookkeeping but intentionally omitted at this provider boundary.
 */
export function convertToLlm(messages) {
    return messages
        .map((m) => {
        switch (m.role) {
            case "bashExecution":
                if (m.excludeFromContext)
                    return undefined;
                return {
                    role: "user",
                    content: [{ type: "text", text: bashExecutionToText(m) }],
                    timestamp: m.timestamp,
                };
            case "custom": {
                if (m.excludeFromContext)
                    return undefined;
                const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
                return { role: "user", content, timestamp: m.timestamp };
            }
            case "branchSummary":
                return {
                    role: "user",
                    content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
                    timestamp: m.timestamp,
                };
            case "compactionSummary":
                return {
                    role: "user",
                    content: [
                        { type: "text", text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX },
                    ],
                    timestamp: m.timestamp,
                };
            case "user":
            case "assistant":
            case "toolResult":
                return m;
            default:
                return undefined;
        }
    })
        .filter((m) => m !== undefined);
}
