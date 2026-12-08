/**
 * Reasoning overrun: a reply that stopped at the output limit with no text and no tool call spent
 * its whole allowance thinking. The agent loop ends the turn on it, so a goal or a person is left
 * with an empty reply. The owner of the thinking level recovers from it (cost-governor); this
 * module only recognises it and words the follow-up.
 */

import { LEVELS, levelRank } from "./effort-policy.mjs";

/** Recoveries allowed per human turn; a model that overruns at every level must not retry forever. */
export const MAX_OVERRUN_RECOVERIES = 2;

export const OVERRUN_FOLLOW_UP = "[harness] Your last reply spent the whole output limit on reasoning and produced no answer. Decide the next step briefly and act on it.";

/** True for an assistant message that hit the output limit and carries neither an answer nor a tool call. */
export function isReasoningOverrun(message: any): boolean {
	if (message?.role !== "assistant" || message.stopReason !== "length") return false;
	const blocks: any[] = Array.isArray(message.content) ? message.content : typeof message.content === "string" ? [{ type: "text", text: message.content }] : [];
	return !blocks.some((block) => block?.type === "toolCall" || (block?.type === "text" && typeof block.text === "string" && block.text.trim() !== ""));
}

/** One step below a thinking level, or undefined when it is already the lowest or unknown. */
export function lowerThinking(level: string): string | undefined {
	const rank = levelRank(level);
	return rank > 0 ? LEVELS[rank - 1] : undefined;
}

/** What the user sees when a recovery starts; `lowered` is the level used for the retry, when it moved. */
export const overrunNotice = (lowered: string | undefined): string =>
	`The model used its whole output limit on reasoning and gave no answer. Asking it to continue${lowered ? ` with ${lowered} thinking` : ""}.`;
