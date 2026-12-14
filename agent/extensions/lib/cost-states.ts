/**
 * First-class cost states.
 *
 * Unknown cost is never rendered as $0. These states stay distinct everywhere:
 *   unknown            no cost evidence at all
 *   estimated          computed from priced usage, not provider-reported
 *   provider-reported  the provider stated this cost
 *   subscription       covered by subscription, not metered
 *   free-evidence      proven zero by free-route evidence
 *   pending            accounting incomplete (children still running)
 *   verified-zero      observed activity with a confirmed zero total
 *
 * `$0.000000` means verified zero — never missing evidence. Dependency-free.
 */

export type CostState =
	| "unknown"
	| "estimated"
	| "provider-reported"
	| "subscription"
	| "free-evidence"
	| "pending"
	| "verified-zero";

export interface CostStateInput {
	reported?: number;
	estimated?: number;
	unknown?: boolean;
	subscription?: boolean;
	seen?: boolean;
	estimatedUsage?: boolean;
	pending?: number;
	freeProven?: boolean;
}

const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Classify aggregated cost evidence into one first-class state. */
export function classifyCostState(input: CostStateInput): CostState {
	const reported = valid(input.reported) ? input.reported : 0;
	const estimated = valid(input.estimated) ? input.estimated : 0;
	const total = reported + estimated;
	if (input.subscription === true && input.seen !== true && total === 0) {
		// A plan with an unpriced remainder reads "sub+?", never a settled "sub".
		return (input.pending ?? 0) > 0 || input.unknown === true ? "pending" : "subscription";
	}
	if (input.freeProven === true && total === 0) return "free-evidence";
	if (input.seen !== true) return "unknown";
	if ((input.pending ?? 0) > 0 || input.unknown === true) {
		// Partial evidence with outstanding accounting: pending dominates,
		// whether or not a partial total has accumulated.
		return "pending";
	}
	if (total === 0) return "verified-zero";
	if (reported > 0 && estimated === 0 && input.estimatedUsage !== true) return "provider-reported";
	return "estimated";
}

/** What the state alone cannot say: whether the amount is a price estimate and whether a plan covers the route. */
export interface CostLabelDetail {
	estimatedUsage?: boolean;
	subscription?: boolean;
	seen?: boolean;
}

/**
 * Format a cost total under its state. Unknown/pending never render as $0;
 * verified zero renders $0.000 with an explicit marker so it cannot be
 * confused with missing evidence. With `detail` (the evidence the state was
 * classified from) a pending total keeps its provider-reported/estimated
 * form and its plan marker, so the label matches the session footer's.
 */
export function formatCost(total: number, state: CostState, detail?: CostLabelDetail): string {
	const amount = !(typeof total === "number" && Number.isFinite(total) && total >= 0)
		? "?"
		: total > 0 && total < 0.000001 ? total.toExponential(3) : total > 0 && total < 1 ? total.toFixed(6) : total.toFixed(3);
	const plan = detail?.subscription === true ? " (sub)" : "";
	switch (state) {
		case "unknown": return "$?";
		case "pending":
			if (!detail) return total > 0 ? `$~${amount}+?` : "$+?";
			return detail.seen === false && detail.subscription === true ? "sub+?" : `$${detail.estimatedUsage ? "~" : ""}${amount}+?${plan}`;
		case "subscription": return total > 0 ? `$${amount} (sub)` : "sub";
		case "free-evidence": return "$0.000 (free)";
		case "verified-zero": return detail ? `$0.000${plan}` : "$0.000 (verified)";
		case "provider-reported": return `$${amount}${plan}`;
		case "estimated": return `$~${amount}${plan}`;
	}
}

/** One-line ledger row: route, state, amount. Aggregate first, detail second. */
export function formatCostRow(route: string, total: number, state: CostState): string {
	return `${route}: ${formatCost(total, state)} [${state}]`;
}
