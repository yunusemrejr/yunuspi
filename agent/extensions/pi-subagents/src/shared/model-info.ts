import type { ModelCost } from "@yunuspi/ai";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export interface ModelInfo {
	provider: string;
	id: string;
	fullId: string;
	baseUrl?: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	/** Context window in tokens, when the host model registry reports one. */
	contextWindow?: number;
	/** Maximum output tokens, when the host model registry reports one. */
	maxTokens?: number;
	/** Input modalities reported by the registry, e.g. ["text", "image"]. */
	input?: string[];
	/** Per-token pricing from the registry (USD per 1M tokens). */
	cost?: ModelCost;
}

interface RegistryModelLike {
	baseUrl?: string;
	provider: string;
	id: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	contextWindow?: number;
	maxTokens?: number;
	input?: string[];
	cost?: ModelCost;
}

export function toModelInfo(model: RegistryModelLike): ModelInfo {
	return {
		provider: model.provider,
		id: model.id,
		fullId: `${model.provider}/${model.id}`,
		...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
		api: model.api,
		reasoning: model.reasoning,
		thinkingLevelMap: model.thinkingLevelMap,
		...(typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
		...(typeof model.maxTokens === "number" && Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
		...(Array.isArray(model.input) && model.input.length > 0 ? { input: [...model.input] } : {}),
		...(model.cost && Number.isFinite(model.cost.input) && Number.isFinite(model.cost.output)
			? { cost: { ...model.cost, ...(model.cost.tiers ? { tiers: model.cost.tiers.map((tier) => ({ ...tier })) } : {}) } }
			: {}),
	};
}

const modelThinkingLevels = new Map<string, readonly ThinkingLevel[]>();

/** Record the thinking levels a model supports, as the registry reports them when a child route is resolved. A model the registry says nothing about keeps what was recorded. */
export function rememberModelThinkingLevels(fullId: string, levels: readonly ThinkingLevel[] | undefined): void {
	if (levels?.length) modelThinkingLevels.set(fullId, levels);
}

/** A thinking level lowered to the highest the model supports that is not above it ("off" for a model that does not reason), so the level a child launches at and reports is one its model has. A model with no recorded levels keeps the level asked for. */
export function clampThinkingForModel<T extends string | false | undefined>(model: string | undefined, level: T): T | ThinkingLevel {
	if (!model || typeof level !== "string") return level;
	const supported = modelThinkingLevels.get(splitKnownThinkingSuffix(model).baseModel);
	const wanted = THINKING_LEVELS.indexOf(level as ThinkingLevel);
	if (!supported || wanted < 0 || supported.includes(level as ThinkingLevel)) return level;
	for (let index = wanted - 1; index >= 0; index--) if (supported.includes(THINKING_LEVELS[index]!)) return THINKING_LEVELS[index]!;
	return "off";
}

/** Resolve the effective thinking level from a model string (which may contain a known suffix like `:high`)
 * and an explicit thinking config value. Returns `undefined` when no thinking is applicable
 * (e.g. no model was specified, or the model has no suffix and no config was provided). */
export function resolveEffectiveThinking(model: string | undefined, configThinking: string | false | undefined): string | undefined {
	if (!model) return undefined;
	const { thinkingSuffix } = splitKnownThinkingSuffix(model);
	if (thinkingSuffix) return clampThinkingForModel(model, thinkingSuffix.slice(1));
	const configured = THINKING_LEVELS.find((level) => level === configThinking);
	return configured && clampThinkingForModel(model, configured);
}

export function splitKnownThinkingSuffix(model: string): { baseModel: string; thinkingSuffix: string } {
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx === -1) return { baseModel: model, thinkingSuffix: "" };
	const suffix = THINKING_LEVELS.find((level) => level === model.substring(colonIdx + 1));
	if (!suffix) return { baseModel: model, thinkingSuffix: "" };
	return {
		baseModel: model.substring(0, colonIdx),
		thinkingSuffix: `:${suffix}`,
	};
}

export function findModelInfo(model: string | undefined, availableModels: ModelInfo[] | undefined, preferredProvider?: string): ModelInfo | undefined {
	if (!model || !availableModels || availableModels.length === 0) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(model);
	const exact = availableModels.find((entry) => entry.fullId === baseModel);
	if (exact) return exact;

	const matches = availableModels.filter((entry) => entry.id === baseModel);
	if (preferredProvider) {
		const preferred = matches.find((entry) => entry.provider === preferredProvider);
		if (preferred) return preferred;
	}
	return matches.length === 1 ? matches[0] : undefined;
}

export function getSupportedThinkingLevels(model: ModelInfo | undefined): ThinkingLevel[] {
	if (!model?.reasoning) return ["off"];

	const levels = THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max" || level === "ultra") return mapped !== undefined;
		return true;
	});
	return levels;
}

