import type { ExtensionContext } from "@yunuspi/coding-agent";
import { isDuckDuckGoAvailable } from "./duckduckgo.ts";
import { searxngUrl } from "./free-search.ts";
import { ALL_SEARCH_PROVIDERS, getConfiguredSearchRouting, normalizeSearchProviderSelection, type ProviderAvailability, type ResolvedSearchProvider, type SearchProvider, type SearchProviderSelection } from "./gemini-search.ts";
import { isKimiSearchAvailable } from "./kimi-search.ts";
import { isCurrentModelHostedSearchEligible, isOpenAISearchAvailable } from "./openai-search.ts";
import { getCuratorTimeoutSeconds, loadConfig, WEB_SEARCH_CONFIG_PATH } from "./search-config.ts";

export type CuratorProvider = Exclude<SearchProvider, "auto">;

export interface CuratorBootstrap {
	availableProviders: ProviderAvailability;
	defaultProvider: CuratorProvider;
	timeoutSeconds: number;
}

export function normalizeProviderInput(value: unknown, label = "provider"): SearchProviderSelection | undefined {
	if (value === undefined) return undefined;
	return normalizeSearchProviderSelection(value, label);
}

export function resolveRequestedProvider(requested: unknown): SearchProviderSelection {
	const normalizedRequested = normalizeProviderInput(requested);
	if (normalizedRequested && normalizedRequested !== "auto") return normalizedRequested;
	const config = loadConfig();
	return normalizeProviderInput(config.searchProvider ?? config.provider, `provider in ${WEB_SEARCH_CONFIG_PATH}`) ?? "auto";
}

export function toCuratorProvider(provider: SearchProviderSelection): CuratorProvider | undefined {
	if (Array.isArray(provider)) return "all";
	return provider === "auto" ? undefined : provider;
}

async function getProviderAvailability(ctx: ExtensionContext): Promise<ProviderAvailability> {
	const providers = {
		openai: await isOpenAISearchAvailable(ctx),
		duckduckgo: isDuckDuckGoAvailable(),
		searxng: !!searxngUrl(),
		wikipedia: true,
		crossref: true,
		hackernews: true,
		stackexchange: true,
		npm: true,
		kimi: await isKimiSearchAvailable(ctx),
	};
	const allSearchProviders = new Set<ResolvedSearchProvider>(ALL_SEARCH_PROVIDERS);
	return {
		all: Object.entries(providers).some(([provider, available]) => allSearchProviders.has(provider as ResolvedSearchProvider) && available),
		...providers,
	};
}

/** First usable general provider, else the one the caller falls back to. */
function firstAvailableProvider(available: ProviderAvailability, fallback: ResolvedSearchProvider): ResolvedSearchProvider {
	return (["openai", "duckduckgo", "kimi"] as const).find((provider) => available[provider]) ?? fallback;
}

/** What an unavailable selection becomes when no general provider is usable. */
const UNAVAILABLE_FALLBACK: Partial<Record<CuratorProvider, ResolvedSearchProvider>> = {
	all: "duckduckgo",
	openai: "openai",
	duckduckgo: "duckduckgo",
	kimi: "kimi",
};

export function resolveCuratorDefaultProvider(
	provider: SearchProviderSelection,
	available: ProviderAvailability,
	ctx?: Pick<ExtensionContext, "model">,
): CuratorProvider {
	if (Array.isArray(provider)) return "all";
	if (provider === "auto") {
		const routing = getConfiguredSearchRouting();
		if (!routing) return firstAvailableProvider(available, "duckduckgo");
		const eligible = (candidate: ResolvedSearchProvider) =>
			candidate !== "openai" || routing.useCurrentModel !== true || isCurrentModelHostedSearchEligible(ctx);
		return routing.providers.find((candidate) => eligible(candidate) && available[candidate])
			?? routing.providers.find(eligible)
			?? routing.providers[0];
	}
	const fallback = UNAVAILABLE_FALLBACK[provider];
	return fallback && !available[provider] ? firstAvailableProvider(available, fallback) : provider;
}

export async function loadCuratorBootstrap(requestedProvider: unknown, ctx: ExtensionContext): Promise<CuratorBootstrap> {
	const provider = resolveRequestedProvider(requestedProvider);
	const availableProviders = await getProviderAvailability(ctx);
	if (Array.isArray(provider)) availableProviders.all = true;
	return {
		availableProviders,
		defaultProvider: resolveCuratorDefaultProvider(provider, availableProviders, ctx),
		timeoutSeconds: getCuratorTimeoutSeconds(),
	};
}
