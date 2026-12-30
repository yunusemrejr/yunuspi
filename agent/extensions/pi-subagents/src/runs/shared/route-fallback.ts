/**
 * Route fallback for a child whose route could not start.
 *
 * A child that fails before any output for a reason that belongs to its route
 * (the model is not found, the provider refuses the credentials, the provider
 * is down) may start again on the next route the launch resolved: the Team
 * setting's model, the same model on another provider the user has configured,
 * the session's model. Foreground and background runs share this module so
 * both decide the same way.
 *
 * A child that produced output, ran a tool, used tokens, touched a file or was
 * stopped did not fail to start: nothing here applies to it.
 */
import { forbiddenPaidRoute } from "../../../../lib/vendor-policy.ts";
import { loadTeamConfig, type PaidVendorSetting } from "../../../../lib/team.ts";
import { splitKnownThinkingSuffix, type ModelInfo } from "../../shared/model-info.ts";
import { hasUsage, type SubagentStartupFailureEvidence } from "./subagent-startup-retry.ts";

/** Routes tried after the first one; a third failed route ends the run. */
export const MAX_ROUTE_FALLBACKS = 2;

export type RouteStartFailureEvidence = Omit<SubagentStartupFailureEvidence, "durationMs">;

// The child reports a failed start only as error text, so the cause is read from the words. A rate limit or a context
// overflow says nothing against the route itself and is not listed. Order matters: a missing model is named before
// the HTTP status that often accompanies it.
const ROUTE_FAILURE_CAUSES: ReadonlyArray<readonly [cause: string, pattern: RegExp]> = [
	["model not found", /\bmodel not found\b|\bmodel "[^"\r\n]{1,512}" not found\b|\bmodel[_ -]not[_ -]found\b|\bunknown model\b|\bnot in registry at launch\b|\bno such model\b/i],
	["provider unknown", /\bunknown provider\b/i],
	["provider refused the credentials", /\b40[13]\b|unauthori[sz]ed|forbidden|invalid[ _-]api[ _-]key|authentication[ _-](?:failed|error)|invalid[ _-]credentials|no api key|not logged in/i],
	["model or endpoint not found (404)", /\b404\b|no endpoints found|no allowed providers|no providers available/i],
	["provider unavailable", /\b50[234]\b|\b529\b|overloaded|service.?unavailable|temporar(?:ily)? unavailable|upstream.{0,24}unavailable|provider.{0,24}unavailable|bad gateway|\bECONNREFUSED\b|\bENOTFOUND\b/i],
];

/**
 * The route-specific cause of a failure that happened before the child did
 * anything, or undefined when this is not such a failure. Fails closed: any
 * message, tool call, usage, output, mutation attempt or lifecycle stop means
 * the child started, and an error that does not name a route problem (rate
 * limit, context overflow, a tool failure) never qualifies.
 */
export function routeStartFailureCause(evidence: RouteStartFailureEvidence): string | undefined {
	const error = evidence.error?.trim();
	if (!error) return undefined;
	// A clean or unknown exit is a child that finished or is still running, not one that failed to start.
	if (evidence.exitCode === 0 || evidence.exitCode === undefined) return undefined;
	if (evidence.finalOutput?.trim() || evidence.messageCount !== 0 || evidence.toolCount !== 0 || hasUsage(evidence.usage)) return undefined;
	if (evidence.protocolError !== undefined || evidence.observedMutationAttempt === true || evidence.assistantResponsePending === true) return undefined;
	// A stop, deadline or detach came from outside the route; another route would not have prevented it.
	if (evidence.detached || evidence.interrupted || evidence.timedOut || evidence.stopped || evidence.turnBudgetExceeded) return undefined;
	return ROUTE_FAILURE_CAUSES.find(([, pattern]) => pattern.test(error))?.[0];
}

function baseRoute(route: string): string {
	return splitKnownThinkingSuffix(route).baseModel;
}

/** The model's own name without its provider path, so one model is recognized under every provider. */
function modelLeaf(modelId: string): string {
	const id = baseRoute(modelId);
	return id.slice(id.lastIndexOf("/") + 1).toLowerCase();
}

/** Whether policy lets a fallback run on this route: never a paid first-party API route, unless the user allowed paid vendors. */
export function routeAllowedForFallback(route: string, paidVendors: PaidVendorSetting): boolean {
	return paidVendors === "allow" || forbiddenPaidRoute(baseRoute(route)) === undefined;
}

/** The paid-vendor setting that applies here; an unreadable settings file counts as "block". */
export function paidVendorsFor(cwd: string): PaidVendorSetting {
	try {
		return loadTeamConfig(cwd).team.paidVendors;
	} catch {
		return "block";
	}
}

/**
 * The routes a child may start on after `primary`, in order: the same model on
 * another provider the user has configured, then the session's model. Only
 * routes the user's registry lists and policy allows; never `primary` itself.
 */
export function fallbackRoutesAfter(input: {
	primary: string;
	sessionRoute?: string;
	available?: readonly ModelInfo[];
	paidVendors: PaidVendorSetting;
}): string[] {
	const primary = baseRoute(input.primary);
	const slash = primary.indexOf("/");
	const primaryProvider = slash > 0 ? primary.slice(0, slash) : undefined;
	const leaf = slash > 0 ? modelLeaf(primary.slice(slash + 1)) : undefined;
	const sameModel = leaf === undefined ? [] : (input.available ?? [])
		.filter((entry) => entry.provider !== primaryProvider && modelLeaf(entry.id) === leaf)
		.map((entry) => entry.fullId);
	// The same model elsewhere changes only the route; the session's model changes the model, so it comes last.
	const routes = [...sameModel, ...(input.sessionRoute ? [input.sessionRoute] : [])];
	return [...new Set(routes.map(baseRoute))]
		.filter((route) => route !== primary && routeAllowedForFallback(route, input.paidVendors))
		.slice(0, MAX_ROUTE_FALLBACKS);
}

export interface RouteFallbackStep {
	index: number;
	route: string;
}

/**
 * The next route to start on after the route at `failedIndex` failed to start,
 * or undefined when none may be used: the extra-attempt budget is spent, or no
 * later route is allowed by policy. Policy is checked again here so a route list
 * that came from a stored descriptor can never reach a blocked vendor.
 */
export function nextRouteFallback(input: {
	routes: readonly string[];
	failedIndex: number;
	fallbacksUsed: number;
	paidVendors: PaidVendorSetting;
}): RouteFallbackStep | undefined {
	if (input.fallbacksUsed >= MAX_ROUTE_FALLBACKS) return undefined;
	const failed = input.routes[input.failedIndex];
	if (failed === undefined) return undefined;
	for (let index = input.failedIndex + 1; index < input.routes.length; index++) {
		const route = input.routes[index]!;
		// A route that differs only by its thinking suffix is the same model on the same provider and fails the same way.
		if (baseRoute(route) !== baseRoute(failed) && routeAllowedForFallback(route, input.paidVendors)) return { index, route };
	}
	return undefined;
}

/** The line the parent reads: which route failed, why, and where the run went on. */
export function formatRouteFallbackNote(input: { from: string; to: string; cause: string }): string {
	return `[route-fallback] route ${input.from} failed: ${input.cause}; ran on route ${input.to}.`;
}
