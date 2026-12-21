/**
 * Shared utilities for compaction and branch summarization.
 */
export {
    createFileOps,
    extractFileOpsFromMessage,
    computeFileLists,
    formatFileOperations,
    serializeConversation,
} from "@yunuspi/agent-core/harness/compaction/utils";
// ============================================================================
// Summarization System Prompt
// ============================================================================
export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
