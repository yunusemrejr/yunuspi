/**
 * Model tiers: the last word of a model id names a tier ("gpt-6.1-terra" is in
 * tier "terra"), and `provider/latest-<tier>` stands for the newest model of it.
 * No imports, so the desktop's main process can load this file as it is.
 */

export interface ModelRef {
	provider: string;
	id: string;
}

export const routeOf = (model: ModelRef): string => `${model.provider}/${model.id}`;

const EXCLUDED_TIER_SEGMENTS = ["pro", "ultra"];

/**
 * The numbers of a model id's version ("gpt-5.10-terra" is [5, 10], "claude-3-5-sonnet" is [3, 5]); none when it has
 * no version. A dash joins the next number only when it is one or two digits standing alone, so dates
 * ("-20241022", "-2026-12-01"), sizes ("-30b") and snapshots ("-0613") never count as part of the version.
 */
export function versionOf(id: string): number[] {
	return (/\d+(?:\.\d+|-\d{1,2}(?![\da-z]))*/i.exec(id)?.[0] ?? "").split(/[.-]/).filter(Boolean).map(Number);
}

/** Positive when version `a` is newer than `b` (6.10 over 6.2 over 6.1 over 6). */
export const compareModelVersions = (a: string, b: string): number => compareVersions(versionOf(a), versionOf(b));

function compareVersions(a: readonly number[], b: readonly number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const difference = (a[i] ?? 0) - (b[i] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** The newest model of `tier` the provider lists: its id ends in `-<tier>` and has no pro or ultra segment. */
export function latestOfTier(provider: string, tier: string, available: readonly ModelRef[]): string | undefined {
	const wanted = tier.toLowerCase();
	const candidates = available.filter((model) => {
		if (model.provider !== provider) return false;
		const segments = model.id.toLowerCase().split("-");
		return segments[segments.length - 1] === wanted && !segments.some((segment) => EXCLUDED_TIER_SEGMENTS.includes(segment));
	});
	const newest = candidates.reduce<ModelRef | undefined>((best, model) => (!best || compareVersions(versionOf(model.id), versionOf(best.id)) > 0 ? model : best), undefined);
	return newest && routeOf(newest);
}

/** A `latest-<tier>` selector as a picker offers it, with the model it stands for now. */
export interface TierOption {
	setting: string;
	label: string;
}

/** Providers whose tiers are their model families: every tier they list is offered, even with one version. */
const FAMILY_PROVIDERS = ["openai-codex"];

/**
 * One `provider/latest-<tier>` option per tier a provider lists, labelled "latest terra → gpt-6.1-terra".
 * Ids ending in a version or a pro/ultra variant make no tier. With `provider` given only that provider is read;
 * otherwise every provider is. Outside the family providers a tier is offered only when "latest" can mean something:
 * the ids carry at least two versions and, on a router (ids with a vendor prefix), come from one vendor, so
 * `openrouter/latest-sol` cannot silently switch vendor.
 */
export function tierOptions(available: readonly ModelRef[], provider?: string): TierOption[] {
	const tiers = new Map<string, Set<string>>();
	for (const model of available) {
		if (provider !== undefined && model.provider !== provider) continue;
		const tier = /-([a-z]+)$/i.exec(model.id)?.[1]?.toLowerCase();
		if (!tier || EXCLUDED_TIER_SEGMENTS.includes(tier) || model.id.toLowerCase().split("-").some((segment) => EXCLUDED_TIER_SEGMENTS.includes(segment))) continue;
		const key = `${model.provider}\0${tier}`;
		if (!tiers.has(key)) tiers.set(key, new Set());
		tiers.get(key)!.add(model.id);
	}
	const options: TierOption[] = [];
	for (const [key, ids] of tiers) {
		const [owner, tier] = key.split("\0") as [string, string];
		if (!FAMILY_PROVIDERS.includes(owner)) {
			const versions = new Set([...ids].map((id) => versionOf(id).join(".")).filter(Boolean));
			const vendors = new Set([...ids].map((id) => (id.includes("/") ? id.slice(0, id.indexOf("/")) : "")));
			if (versions.size < 2 || vendors.size > 1) continue;
		}
		const route = latestOfTier(owner, tier, available);
		if (route) options.push({ setting: `${owner}/latest-${tier}`, label: `latest ${tier} → ${route.slice(route.indexOf("/") + 1)}` });
	}
	return options.sort((a, b) => (a.setting < b.setting ? -1 : a.setting > b.setting ? 1 : 0));
}
