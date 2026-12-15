/** Provider receipts, never inferred hits. A session owns one active prefix.
 * Counts exclude output. No prompts, tool arguments or account identifiers. */
export interface WarmPrefix {
	route: string;
	expires: number;
	tokens: number;
	rates?: { input: number; cacheRead: number };
}

export function reportedWarmTokens(usage: any): number {
	const { input, cacheRead, cacheWrite = 0, cacheReadReported } = usage ?? {};
	if (cacheReadReported !== true || ![input, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) return 0;
	const tokens = input + cacheRead + cacheWrite;
	return Number.isSafeInteger(tokens) && tokens >= 4000 && cacheRead >= tokens * 0.7 ? tokens : 0;
}

export function warmPrefix(model: any, response: any, now: number, lifetime: number, at = response?.timestamp): WarmPrefix | undefined {
	if (!model?.provider || !model.id || response?.provider !== model.provider || response.model !== model.id ||
		!["stop", "toolUse"].includes(response.stopReason)) return;
	const tokens = reportedWarmTokens(response.usage);
	if (!tokens || !Number.isFinite(at) || at > now || now - at >= lifetime) return;
	const rates = response.usage.cost?.rates;
	return {
		route: JSON.stringify([model.provider, model.id]), tokens, expires: at + lifetime,
		...(rates ? { rates: { input: rates.input, cacheRead: rates.cacheRead } } : {}),
	};
}

/** A reported hit alone doesn't make long context cheap. At most spend the
 * fresh price of the retained tail on a cached read, and reserve 30% of the
 * window for instructions, tool schemas, estimation error and generation.
 * The subscription has a quota rather than per-token API charges. */
export function warmHistoryLimit(model: any, prefix: WarmPrefix | undefined, keep: number, now: number): number {
	if (!prefix || now >= prefix.expires || prefix.route !== JSON.stringify([model?.provider, model?.id])) return 0;
	const { input, cacheRead } = prefix.rates ?? model.cost ?? {};
	const subscription = model.provider === "openai-codex";
	if (!subscription && !(Number.isFinite(input) && input > 0 && Number.isFinite(cacheRead) && cacheRead > 0 && cacheRead < input)) return 0;
	const window = model.contextWindow;
	if (!Number.isSafeInteger(window) || window <= 0) return 0;
	const affordable = subscription ? 200_000 : Math.floor(keep * input / cacheRead);
	return Math.min(200_000, affordable, Math.floor(window * 0.7), prefix.tokens + 16_000);
}
