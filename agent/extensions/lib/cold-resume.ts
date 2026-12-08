/**
 * Whether a cold resume should fold the history it is about to re-read. A reopened session pays for
 * its whole history once at the uncached input price; folding it saves that only when the price is real.
 * Cheap routes keep the history whole: the model then does not re-read and redo work it can no longer see.
 */

/** Re-reading the history once must cost more than this before a resume folds it. */
export const COLD_RESUME_FOLD_USD = 0.05;

/** USD to read `tokens` once at the route's uncached input price (`model.cost.input` is per 1M tokens). */
export const rereadCostUsd = (tokens: number, model: any): number => {
	const price = Number(model?.cost?.input);
	return Number.isFinite(price) && price > 0 && tokens > 0 ? (tokens * price) / 1_000_000 : 0;
};

export const foldOnColdResume = (historyTokens: number, model: any): boolean => rereadCostUsd(historyTokens, model) > COLD_RESUME_FOLD_USD;
