/**
 * The judge of a completion review: the model the review's reviewers run on, set in `team.judge`.
 * `inherit` keeps the reviewers on their usual route (the helper role's); any other setting is tried
 * first and the usual route stays behind it. When the configured model cannot be used the review still
 * runs on the usual route, and every verdict says so (judgeLine) instead of passing as judged.
 */
import { CODEX_PROVIDER, codexSessionDelta, codexSessionOverBudget, readCodexUsageFor, sessionIdOf } from "./codex-usage.ts";
import { loadTeamConfig, resolveTeamModel } from "./team.ts";

export type Judge =
	| { inherit: true }
	| { setting: string; route: string }
	| { setting: string; unavailable: string };

const REFRESH_MS = 8_000;
const TIER_SELECTOR = /^([^\s/]+)\/latest-[a-z0-9]+$/i;

/**
 * The route `team.judge` stands for in this session, or why it cannot be used: the team settings cannot be read, the
 * provider has no login, the model is not listed or is a blocked paid route, or the ChatGPT quota is spent or moved
 * past `team.subscriptionPoints` in this session. Synchronous on purpose: a review launches in the same tick it is
 * submitted, so its charge stays on the submitting branch. A `latest-<tier>` setting picks from the catalog loaded now
 * and refreshes that provider in the background for the next review; a session with no quota baseline reads it in the
 * background too (until then the breaker denies nothing, as everywhere else). Never throws.
 */
export function resolveJudge(ctx: any): Judge {
	let setting = "inherit";
	try {
		const { team } = loadTeamConfig(ctx?.cwd ?? process.cwd());
		setting = team.judge;
		if (setting === "inherit") return { inherit: true };
		const registry = ctx?.modelRegistry;
		if (typeof registry?.getAvailable !== "function") return { setting, unavailable: "no model registry is reachable from here" };
		const selector = TIER_SELECTOR.exec(setting);
		if (selector) {
			const provider = selector[1]!;
			if (!registry.getAvailable().some((model: any) => model.provider === provider)) return { setting, unavailable: `no ${provider} login` };
			if (process.env.PI_OFFLINE === undefined && typeof registry.refresh === "function") {
				void Promise.resolve().then(() => registry.refresh({ providers: [provider], allowNetwork: true, signal: AbortSignal.timeout(REFRESH_MS) })).catch(() => undefined);
			}
		}
		const route = resolveTeamModel("judge", setting, registry.getAvailable(), team.paidVendors);
		if (route.startsWith(`${CODEX_PROVIDER}/`)) {
			const sessionId = sessionIdOf(ctx);
			if (sessionId && codexSessionDelta(sessionId) === undefined) void readCodexUsageFor(ctx).catch(() => undefined);
			if (codexSessionOverBudget(sessionId, team.subscriptionPoints)) return { setting, unavailable: "the weekly ChatGPT quota is spent, or moved too far during this session" };
		}
		return { setting, route };
	} catch (error) {
		return { setting, unavailable: error instanceof Error ? error.message : "the judge lookup failed" };
	}
}

/**
 * The line a verdict carries about who judged it. `ran` is the route the child reported and `attempts` its route
 * attempts, whose failure explains a fallback; a judge whose route did not run is named as not having judged.
 */
export function judgeLine(judge: Judge, ran: string | undefined, attempts: readonly { model?: string; error?: string; routeFailure?: string }[] = []): string {
	const sentence = (text: string) => text.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "").slice(0, 240);
	const usual = ran ?? "the reviewer's usual model";
	if ("inherit" in judge) return `Judged by ${usual} (team.judge is inherit).`;
	if ("route" in judge && ran === judge.route) return `Judged by ${judge.route}, the configured judge (${judge.setting}).`;
	const failed = "route" in judge ? attempts.find((attempt) => attempt.model === judge.route) : undefined;
	const why = "route" in judge ? failed?.routeFailure ?? failed?.error ?? `the ${judge.route} route did not run` : judge.unavailable;
	return `Not judged by the configured judge ${judge.setting}: ${sentence(why)}. Judged by ${usual}.`;
}
