/**
 * Final self-review: finished work is looked at once more before it counts as finished.
 *
 * Due when the owner's prompt led to work (a file edit, or eight tool calls) and this prompt has
 * had no review. Counts belong to one owner prompt, so a plain question, or a message that
 * withdraws the work, never triggers it. `take` records the review before anyone sends it.
 * PI_SELF_REVIEW=0 turns it off.
 */
export const WORK_CALLS = 8;

export const SELF_REVIEW =
	"[self-review] Before this counts as finished: go through the owner's demands one by one against the real result, quoting each. "
	+ "Name the weakest part and fix it, or say why it stays. Hold it to the bar an expert in the field would ship: complete, correct on its failure paths, "
	+ "no needless work in hot paths, no shortcut or dead code left behind. Confirm that the check that proves the work ran after the last edit, "
	+ "that every child's changes and claims were inspected rather than taken on trust, that anything judged by look, sound or voice has the taste agent's current verdict, "
	+ "and that every copy the change must reach was reached. A demand the owner withdrew is not owed. "
	+ "Then close in the required shape: the checklist of demands, and one bold status as the last line.";

export interface SelfReview {
	newPrompt(): void;
	tool(edited: boolean): void;
	/** A running goal asks at its completion, not at each settle in between. */
	goal(active: boolean): void;
	/** True when a review is due now; it is recorded as given before this returns. */
	take(at: "settle" | "goal"): boolean;
}

export function createSelfReview(): SelfReview {
	let edits = 0, calls = 0, given = false, goalActive = false;
	return {
		newPrompt() { edits = 0; calls = 0; given = false; },
		tool(edited) { calls += 1; if (edited) edits += 1; },
		goal(active) { goalActive = active; },
		take(at) {
			if (process.env.PI_SELF_REVIEW === "0" || given || at === "settle" && goalActive || edits === 0 && calls < WORK_CALLS) return false;
			given = true;
			return true;
		},
	};
}

/** One per process: the extension loader evaluates a module once per importer. */
const SHARED = Symbol.for("yunus-pi.self-review.v1");
export function sharedSelfReview(): SelfReview {
	return ((globalThis as any)[SHARED] ??= createSelfReview());
}
