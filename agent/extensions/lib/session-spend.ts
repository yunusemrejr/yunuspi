/**
 * Measured session spend, shared by the owners that act on it (session-facts for a run,
 * goal for a goal). Each extension keeps its own module copy, so each gets its own meter and cache.
 */
import { collectSessionCost } from "@yunuspi/coding-agent/session-accounting";

export type SpendMeter = (ctx: any, entries?: any[]) => number | undefined;

const entriesOf = (ctx: any): any[] => {
	try {
		const manager = ctx?.sessionManager;
		const entries = manager?.getAccountingEntries?.() ?? manager?.getEntries?.();
		if (Array.isArray(entries)) return entries;
		const branch = manager?.getBranch?.();
		return Array.isArray(branch) ? branch : [];
	} catch {
		return [];
	}
};

/** Session spend in USD; undefined when the price or the plan makes it unknown. Re-measured only when the accounting revision moves. */
export function createSpendMeter(): SpendMeter {
	let measured: { manager: object; revision: number; usd?: number } | undefined;
	return (ctx, entries) => {
		try {
			const manager = ctx?.sessionManager;
			if (manager?.isAccountingIncomplete?.()) return undefined;
			const revision = manager?.getAccountingEntriesRevision?.();
			if (measured && measured.manager === manager && measured.revision === revision) return measured.usd;
			const cost = collectSessionCost(entries ?? entriesOf(ctx));
			const usd = cost.seen ? cost.total : undefined;
			if (Number.isSafeInteger(revision)) measured = { manager, revision, usd };
			return usd;
		} catch {
			return undefined;
		}
	};
}
