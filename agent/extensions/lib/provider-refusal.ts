/**
 * Pure detection of real provider policy / content-filter refusals.
 *
 * Distinguishes genuine provider policy rejections from transient outages,
 * rate limits, quota exhaustion, authentication failures, or network errors
 * so the harness only triggers cross-provider handoff or rephrase guidance
 * when a provider actually refuses a request on policy grounds.
 */

export interface ProviderOutcome {
	stopReason?: unknown;
	errorMessage?: unknown;
	text?: unknown;
}

const NON_REFUSAL_TRANSIENT =
	/\b(?:rate[- ]?limit|too many requests|429|quota|billing|insufficient[_ ]?(?:quota|funds|balance)|overloaded|timeout|timed out|deadline|econnreset|etimedout|enotfound|network|socket|unauthorized|401|403|invalid[_ ]?api[_ ]?key|context[_ ]?(?:length|window)|maximum context|service unavailable|502|503|504|529)\b/i;

const POLICY_REFUSAL_ERROR =
	/\b(?:content[_ -]?filter(?:ed|ing)?|content[_ -]?policy(?:[_ -]?violation)?|policy[_ -]?violation|safety[_ -]?(?:filter|block(?:ed)?|policy|settings?)|prohibited[_ -]?content|blocklist|recitation|output[_ -]?blocked[_ -]?by[_ -]?content[_ -]?filter|provider stopped with:\s*sensitive|the model refused to complete the request|request (?:was )?(?:rejected|blocked|refused) (?:by|due to) (?:our )?(?:safety|content|usage|moderation|policy)|violat(?:es?|ing) (?:our )?(?:usage|content|safety) polic)\b/i;

export function isProviderPolicyRefusal(outcome: ProviderOutcome | null | undefined): boolean {
	if (!outcome || typeof outcome !== "object") return false;
	const stop = typeof outcome.stopReason === "string" ? outcome.stopReason.trim().toLowerCase() : "";
	if (stop === "refusal" || stop === "sensitive" || stop === "content_filter") return true;

	const err = typeof outcome.errorMessage === "string" ? outcome.errorMessage.trim() : "";
	if (!err) return false;
	if (NON_REFUSAL_TRANSIENT.test(err) && !POLICY_REFUSAL_ERROR.test(err)) return false;
	return POLICY_REFUSAL_ERROR.test(err);
}

export function formatProviderRefusalGuidance(provider?: string): string {
	const who = provider && provider.trim() ? `Provider "${provider.trim()}"` : "The current AI provider";
	return `${who} rejected this request under provider policy. Do not silently alter or weaken what the user asked to satisfy the provider: hand the rejected step to another configured provider/agent that can handle it, or if no provider permits it, ask the user to rephrase.`;
}
