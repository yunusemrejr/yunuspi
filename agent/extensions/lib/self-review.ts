/**
 * Final self-review: finished work is looked at once more before it counts as finished.
 *
 * Due when the owner's prompt led to work and this prompt has had no review: eight tool calls, or a file
 * edit with no passing run after the last edit. An edit that a run has passed since, in a job under eight
 * calls, owes nothing: the review exists to catch what a long job lost sight of, and a job this small is
 * still wholly in front of the model (on 2026-12-13 the review turned a 3-call task into 9 calls by
 * repeating the run). Counts belong to one owner prompt, so a plain question, or a message that withdraws
 * the work, never triggers it. `take` records the review before anyone sends it. PI_SELF_REVIEW=0 turns it off.
 */
export const WORK_CALLS = 8;

export const SELF_REVIEW =
	"[self-review] Before this counts as finished: go through the owner's demands one by one against the real result, quoting each. "
	+ "Name the weakest part and fix it, or say why it stays. Hold it to the bar an expert in the field would ship: complete, correct on its failure paths, "
	+ "no needless work in hot paths, no shortcut or dead code left behind. Confirm that the check that proves the work ran after the last edit, "
	+ "that every child's changes and claims were inspected rather than taken on trust, that anything judged by look, sound or voice has the taste agent's current verdict, "
	+ "and that every copy the change must reach was reached. A demand the owner withdrew is not owed. "
	+ "Apply delivery-review v1 to the current result. ENG1: check ownership, duplication, failure paths and project docs against a working example. "
	+ "UI1–UI4: verify meaningful controls, keyboard recovery and the rendered layout. TXT1–TXT3: check reader copy, material caveats and the reopened export for drafting notes or hidden data. "
	+ "For each applicable finding record its location, harm, fix or justified exception and retest. "
	+ "Then write the final message for the owner: the result they asked for first, the checklist of demands, and one bold status as the last line. "
	+ "The review itself is not the message: mention only what it changed.";

export interface SelfReview {
	newPrompt(): void;
	/** A tool call finished. `edited`: it changed a file. `wrote` (default `edited`): its text writes files, whatever its exit, so an earlier pass no longer covers the work. */
	tool(edited: boolean, wrote?: boolean): void;
	/** A command that may check or run the work begins. Calls of one message run in parallel, so only a command that began after the last file change can vouch for it. */
	started(id: string): void;
	/** That command finished with a pass and wrote no file. Counts only if no file changed since `started`. */
	passed(id: string): void;
	/** A running goal asks at its completion, not at each settle in between. */
	goal(active: boolean): void;
	/** True when a review is due now; it is recorded as given before this returns. */
	take(at: "settle" | "goal"): boolean;
}

/** Commands begun and not yet finished that are remembered; a result with no entry is not counted as a pass. */
const OPEN_COMMANDS = 64;

export function createSelfReview(): SelfReview {
	let edits = 0, calls = 0, given = false, goalActive = false;
	// `writes` counts file changes; a pass is current while no change came after the command that earned it began.
	let writes = 0, passedAt = -1;
	const begun = new Map<string, number>();
	return {
		newPrompt() { edits = 0; calls = 0; given = false; writes = 0; passedAt = -1; begun.clear(); },
		tool(edited, wrote = edited) { calls += 1; if (edited) edits += 1; if (wrote) writes += 1; },
		started(id) {
			if (begun.size >= OPEN_COMMANDS) begun.delete(begun.keys().next().value!);
			begun.set(id, writes);
		},
		passed(id) {
			const at = begun.get(id);
			begun.delete(id);
			if (at === writes) passedAt = writes;
		},
		goal(active) { goalActive = active; },
		take(at) {
			if (process.env.PI_SELF_REVIEW === "0" || given || at === "settle" && goalActive) return false;
			if (calls < WORK_CALLS && (edits === 0 || passedAt === writes)) return false;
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
