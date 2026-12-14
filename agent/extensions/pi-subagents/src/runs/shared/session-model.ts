/** The model route of a child. Each agent has a role (main, helper, legwork or taste);
 * a role runs on the model the user set for it in the `team` settings, and on
 * the session's own model unless set. A legwork child launched by a legwork
 * child runs on `team.sublegwork`; a helper on the ChatGPT subscription falls
 * back to the legwork model once the session has used up `team.subscriptionPoints`
 * of the weekly quota. A child that forks the conversation
 * always runs on the session's model: the history it replays is cached only
 * there. Its effort controller (Jev) picks the thinking level at launch, from
 * the session's ceiling lowered by the caps and the role's own ceiling. */
import { loadTeamConfig, resolveAgentRole, resolveModelSetting, resolveRoleRoute, resolveTeamModel, roleThinkingCeiling, TEAM_ROLES, type TeamRole, type TeamSettings } from "../../../../lib/team.ts";
import { forbiddenPaidRoute } from "../../../../lib/vendor-policy.ts";
import { codexSessionOverBudget } from "../../../../lib/codex-usage.ts";
import { agentWritesFiles, isFreeRoute, pickFreeRoutes } from "../../../../lib/free-models.ts";
import { SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV, SUBAGENT_ROLE_ENV } from "./pi-args.ts";
import { fallbackRoutesAfter } from "./route-fallback.ts";
import { mapChildren } from "./session-siblings.ts";
import { findModelInfo, getSupportedThinkingLevels, rememberModelThinkingLevels, splitKnownThinkingSuffix, type ModelInfo as AvailableModelInfo, type ThinkingLevel } from "../../shared/model-info.ts";

export type { AvailableModelInfo };

/** Minimal shape of the parent session's in-memory model (`ctx.model`). */
export interface ParentModel {
	provider: string;
	id: string;
}

export function normalizeParentModel(model: unknown): ParentModel | undefined {
	if (!model || typeof model !== "object") return undefined;
	const candidate = model as { provider?: unknown; id?: unknown };
	if (typeof candidate.provider !== "string" || typeof candidate.id !== "string") return undefined;
	if (!candidate.provider || !candidate.id) return undefined;
	return { provider: candidate.provider, id: candidate.id };
}

/** The session's own provider/id. An explicit `provider/id` keeps each session's
 * children on that session's model instead of the shared settings default
 * another open session may have changed. */
export function sessionChildModel(parentModel: ParentModel | undefined): string {
	if (!parentModel) throw new Error("Subagents run on the session's model, and this session has no model selected.");
	return `${parentModel.provider}/${parentModel.id}`;
}

/** The generic agents a model's own sub-agent runs as; a child of one of them with role `main` is a general sub-agent. */
export const GENERAL_AGENTS: ReadonlySet<string> = new Set(["delegate", "worker"]);

/** Whether a child is a general sub-agent: a generic agent on the session's own model. */
export function isGeneralChild(
	item: { agent?: unknown; role?: unknown },
	team: Pick<TeamSettings, "roles">,
	agents: readonly { name: string; extraFields?: Record<string, string> }[],
): boolean {
	if (typeof item.agent !== "string" || !GENERAL_AGENTS.has(item.agent)) return false;
	const role = (TEAM_ROLES as readonly unknown[]).includes(item.role) ? (item.role as TeamRole) : undefined;
	return resolveAgentRole(agents.find((agent) => agent.name === item.agent) ?? { name: item.agent }, team, role) === "main";
}

/**
 * The model a call names for its children, or why it cannot be used. Usable means the
 * registry lists it with credentials (`available` is the list of models with a key), the
 * paid-vendor rule allows it, and a bare id picks one model. A `:thinking` suffix is dropped:
 * the launch sets each child's level. The caller then runs the children on the session's model.
 */
export function resolveNamedModel(
	requested: unknown,
	available: readonly AvailableModelInfo[] | undefined,
	sessionModel: ParentModel | undefined,
	paidVendors: TeamSettings["paidVendors"],
): { model: ParentModel } | { reason: string } {
	if (typeof requested !== "string" || !requested.trim()) return { reason: "model must be a provider/id text" };
	const { baseModel } = splitThinkingSuffix(requested.trim());
	if (!available || available.length === 0) return { reason: `no model list with credentials is known here to check '${baseModel}' against` };
	const info = baseModel.includes("/") ? undefined : findModelInfo(baseModel, [...available], sessionModel?.provider);
	if (!baseModel.includes("/") && !info) return { reason: `'${baseModel}' names no single available model; write provider/id` };
	const route = resolveModelSetting(info?.fullId ?? baseModel, available.map((model) => ({ provider: model.provider, id: model.id })));
	if (!route) return { reason: `'${baseModel}' is not among the models with credentials` };
	const forbidden = forbiddenPaidRoute(route);
	if (forbidden && paidVendors !== "allow") return { reason: `'${route}' ${forbidden}` };
	const slash = route.indexOf("/");
	return { model: { provider: route.slice(0, slash), id: route.slice(slash + 1) } };
}

export interface ChildRoute {
	model: string;
	/** The routes the child may start on, `model` first; only when there is more than one. With free models leading, they come first and the role's own model last; otherwise the same model on another provider the user has configured, then the session's model (see route-fallback.ts). */
	routes?: string[];
	/** The role, only when the child runs on another model than the session's: what a line about the child shows. */
	shownRole?: TeamRole;
	/** The role's thinking ceiling; none for a forked child and for the main role. */
	maxThinking?: ThinkingLevel;
}

export function resolveChildRoute(input: {
	agent: { name: string; extraFields?: Record<string, string>; tools?: readonly string[]; generalModel?: ParentModel };
	callRole?: TeamRole;
	forked: boolean;
	parentModel: ParentModel | undefined;
	availableModels?: AvailableModelInfo[] | (() => AvailableModelInfo[]);
	cwd: string;
	team?: TeamSettings;
	/** The launching session's id; the orchestrator session of a nested launch (see SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV) takes precedence. */
	sessionId?: string;
	/** Whether the root session has used its `team.subscriptionPoints` of the ChatGPT subscription; reads the usage cache by default. */
	overBudget?: (sessionId: string | undefined, points: number) => boolean;
	/** A route to try before the role's own (the judge's, see lib/astra-judge.ts); used only when the registry lists it, and the role's routes follow it as fallbacks. */
	preferRoute?: string;
}): ChildRoute {
	if (input.forked) return { model: sessionChildModel(input.parentModel) };
	const team = input.team ?? loadTeamConfig(input.cwd).team;
	const role = resolveAgentRole(input.agent, team, input.callRole);
	const maxThinking = roleThinkingCeiling(role, team);
	// The model the call named for its general sub-agents is theirs alone: it stands in for the session's for them (see GENERAL_AGENTS), not for a sibling of another role.
	const parentModel = input.agent.generalModel && GENERAL_AGENTS.has(input.agent.name) && role === "main" ? input.agent.generalModel : input.parentModel;
	// A legwork child launched by a legwork child is the nested tier; it never picks free models.
	const nested = role === "legwork" && process.env[SUBAGENT_ROLE_ENV] === "legwork" && team.sublegwork !== undefined && team.sublegwork !== "inherit";
	let roleModel = nested
		? resolveTeamModel("sublegwork", team.sublegwork, typeof input.availableModels === "function" ? input.availableModels() : input.availableModels, team.paidVendors)
		: resolveRoleRoute(role, team, parentModel, input.availableModels);
	if (role === "helper" && roleModel.startsWith("openai-codex/") && team.subscriptionPoints > 0) {
		const overBudget = input.overBudget ?? codexSessionOverBudget;
		if (overBudget(process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV] || input.sessionId, team.subscriptionPoints)) {
			roleModel = resolveRoleRoute("legwork", team, parentModel, input.availableModels);
		}
	}
	// Legwork runs on the best measured free OpenRouter model while the day's free requests last, and falls back through the next ones to the role's own model.
	const free = role === "legwork" && !nested && team.free === "on" ? pickFreeRoutes({ writes: agentWritesFiles(input.agent.tools) }).map((pick) => pick.route) : [];
	// A configured role model needs no session model; only the comparison with it does.
	const sessionRoute = parentModel ? sessionChildModel(parentModel) : undefined;
	// A route the Team settings chose can fail to start; the session's own route is the user's primary and gets no fallback. A free-led run keeps its own list (it ends on the role's model and the child recovers along it).
	const alternatives = free.length || isFreeRoute(roleModel) || roleModel === sessionRoute ? [] : fallbackRoutesAfter({
		primary: roleModel,
		sessionRoute,
		available: typeof input.availableModels === "function" ? input.availableModels() : input.availableModels,
		paidVendors: team.paidVendors,
	});
	let known: AvailableModelInfo[] | undefined;
	try { known = typeof input.availableModels === "function" ? input.availableModels() : input.availableModels; } catch { /* the launch reads the registry again and reports the failure */ }
	const preferred = input.preferRoute && known?.some((info) => info.fullId === input.preferRoute) ? [input.preferRoute] : [];
	const routes = [...new Set([...preferred, ...free, roleModel, ...alternatives])];
	const model = routes[0]!;
	// A child runs at no level its model lacks: launch and report clamp to the highest it supports (see clampThinkingForModel).
	for (const route of routes) {
		const info = findModelInfo(route, known);
		if (info?.reasoning !== undefined) rememberModelThinkingLevels(route, getSupportedThinkingLevels(info));
	}
	const onSessionModel = sessionRoute !== undefined && model === sessionRoute;
	// A general sub-agent runs as the main role whatever its agent's own role says, so the child is told so even on the session's model.
	const general = GENERAL_AGENTS.has(input.agent.name) && role === "main";
	return {
		model,
		...(routes.length > 1 ? { routes } : {}),
		...(!onSessionModel || general ? { shownRole: role } : {}),
		...(maxThinking ? { maxThinking } : {}),
	};
}

/**
 * The role a launched child runs as, exported to it as PI_SUBAGENT_ROLE. `shownRole`
 * is the role the route resolved (set whenever the child runs on another model than
 * the session's); without it the role comes from the team settings and the agent. Undefined
 * when the settings or the agent's role line cannot be read: the route check at launch reports that.
 */
export function childLaunchRole(agent: { name: string; extraFields?: Record<string, string> }, cwd: string, shownRole?: string): TeamRole | undefined {
	try {
		const callRole = (TEAM_ROLES as readonly string[]).includes(shownRole ?? "") ? (shownRole as TeamRole) : undefined;
		return resolveAgentRole(agent, loadTeamConfig(cwd).team, callRole);
	} catch {
		return undefined;
	}
}

/** The call's `role` as the default of every `tasks` item and `chain` step that has none of its own. */
export function withCallRole<T extends { role?: TeamRole }>(params: T): T {
	const { role } = params;
	if (!role) return params;
	return mapChildren(params, (item) => (item.role === undefined ? { ...item, role } : item));
}

/** Refuse a `role` that is not main, helper, legwork or taste on the call or on any task or step. */
export function validateCallRoles(params: { role?: unknown; tasks?: unknown[]; chain?: unknown[] }): string | undefined {
	const values: unknown[] = [params.role];
	const visit = (item: unknown): void => {
		if (!item || typeof item !== "object") return;
		values.push((item as { role?: unknown }).role);
		const group = (item as { parallel?: unknown }).parallel;
		if (Array.isArray(group)) group.forEach(visit);
		else if (group) visit(group);
	};
	params.tasks?.forEach(visit);
	params.chain?.forEach(visit);
	const valid = (value: unknown): boolean => value === undefined || (TEAM_ROLES as readonly unknown[]).includes(value);
	return values.every(valid) ? undefined : `role must be ${TEAM_ROLES.join(", ")}.`;
}

export function splitThinkingSuffix(model: string): { baseModel: string; thinkingSuffix: string } {
	const colon = model.lastIndexOf(":");
	if (colon < 0) return splitKnownThinkingSuffix(model);
	const parsed = splitKnownThinkingSuffix(`${model.slice(0, colon)}:${model.slice(colon + 1).toLowerCase()}`);
	return parsed.thinkingSuffix ? parsed : { baseModel: model, thinkingSuffix: "" };
}

/** `recoveryRoutes` are the routes a child may move to after a failure; a switch to one of them is not a mismatch. */
export function formatSubagentModelVerificationError(expectedModel: string, observedModel: string, availableModels: AvailableModelInfo[] | undefined, recoveryRoutes: readonly string[] = []): string | undefined {
	if (!availableModels || availableModels.length === 0) return undefined;
	const expectedBase = splitThinkingSuffix(expectedModel).baseModel;
	const observedBase = splitThinkingSuffix(observedModel).baseModel;
	if (expectedBase === observedBase) return undefined;
	if (recoveryRoutes.some((route) => splitThinkingSuffix(route).baseModel === observedBase)) return undefined;
	const expectedEntry = availableModels.find((entry) => entry.fullId === expectedBase);
	if (expectedEntry) {
		if (expectedEntry.id === observedBase) return undefined;
		const expectedIdLeaf = expectedEntry.id.slice(expectedEntry.id.lastIndexOf("/") + 1);
		const expectedFullIdLeaf = expectedEntry.fullId.slice(expectedEntry.fullId.lastIndexOf("/") + 1);
		if (expectedIdLeaf === observedBase || expectedFullIdLeaf === observedBase) return undefined;
	}
	return `model_verification_failed: child reported a different model than the one it was launched on. Expected '${expectedModel}' but observed '${observedModel}'.`;
}

/**
 * Failures reported as `<tool> failed (exit N): ...` or `<tool> failed with
 * exit code N` come from a tool call inside the child's task, not from the
 * provider/model, however network-flavored their details read. Tool names
 * include namespaced forms like `mcp.server/write`.
 */
const TOOL_FAILURE_PREFIX = /^[\w.:@/-]+ failed (?:(?:\(exit \d+\):)|(?:with exit code \d+))(?:\s|$)/i;

/**
 * Context-overflow signals: the input was too large for the model's context
 * window, so rerunning the same input cannot succeed. Callers treat overflow
 * as terminal and surface a clear "input too large" error.
 */
const CONTEXT_OVERFLOW_PATTERNS = [
	/context(?: length| window| limit)? (?:exceed|overflow|too long)/i,
	/maximum context length/i,
	/too many tokens/i,
	/token limit/i,
	/context_length_exceeded/i,
	/length_required/i,
	/maximum.*tokens/i,
	/prompt.*too long/i,
	/input.*too long/i,
	/exceeded.*context/i,
	/context.*overflow/i,
];

export function isContextOverflow(error: string | undefined): boolean {
	if (!error) return false;
	if (TOOL_FAILURE_PREFIX.test(error.trim())) return false;
	return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(error));
}
