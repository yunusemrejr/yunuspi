/**
 * Proof the user told the agent not to produce.
 *
 * A completion gate or a reminder demands rendered-page evidence, project tests or a review. When the user's own
 * typed messages explicitly declined that kind ("no screenshots", "skip the tests"), the demand is lifted and the
 * user is told in one line. The decision model reads those messages and nothing else. With no decision model, a
 * skipped call or a doubtful answer the demand stays in force. Receipts only the user's own message may waive
 * (taste, unreviewed media) are never passed through here.
 */
import { createHash } from "node:crypto";
import type { GateReceipt } from "./completion-gate.ts";
import { userWords } from "./command-intent.ts";
import { askEffortJudge } from "./effort-judge.ts";
import { askTypedDecision, type EvidenceKind } from "./micro-intelligence/jev-decisions.ts";
import type { JudgeFn } from "./micro-intelligence/review.ts";

/** The source names the verification owners report under (a failing source reports under its registered name). */
const KIND_OF_SOURCE: Record<string, EvidenceKind> = {
	creative: "rendered-page", "project-tests": "tests", "project tests": "tests", "quality-review": "review", "quality review": "review",
};
const DESCRIPTION: Record<EvidenceKind, string> = {
	"rendered-page": "rendered-page evidence: screenshots or captures of the page at several widths, and a visual review of how it looks",
	tests: "project tests: running the project's own test suite",
	review: "a review: an independent review of the changed work",
};
const TOLD: Record<EvidenceKind, string> = {
	"rendered-page": "Skipped the rendered-page check: you asked not to do it.",
	tests: "Skipped the project tests: you asked not to run them.",
	review: "Skipped the review: you asked not to do one.",
};
const DECISION_MS = 3000;
const MAX_ANSWERS = 64;

/** One answer per session, kind and set of user messages; extension modules are loaded once per importer, so the store is global. */
const decided: Map<string, Promise<boolean>> = ((globalThis as any)[Symbol.for("yunus-pi.declined-evidence.v1")] ??= new Map());

/** The kind of proof a receipt demands; none when only the user's own message may waive it. */
export const evidenceKindOf = (receipt: Pick<GateReceipt, "source" | "requiresUserWaiver">): EvidenceKind | undefined =>
	receipt.requiresUserWaiver === true ? undefined : KIND_OF_SOURCE[receipt.source];

/** The kinds, among `kinds`, the user's own messages explicitly declined. Asks the decision model at most once per
 * kind and set of messages; a new message from the user is a new question. */
export async function declinedKinds(ctx: any, pi: any, kinds: readonly EvidenceKind[], options: { signal?: AbortSignal; judge?: JudgeFn } = {}): Promise<Set<EvidenceKind>> {
	const declined = new Set<EvidenceKind>();
	let words: string[];
	try { words = userWords(ctx?.sessionManager?.getBranch?.() ?? []); } catch { return declined; }
	if (!words.length) return declined;
	const session = String(ctx?.sessionManager?.getSessionId?.() ?? "");
	const digest = createHash("sha256").update(JSON.stringify(words)).digest("hex").slice(0, 24);
	const judge: JudgeFn = options.judge ?? ((site, state, questions, asked) => askEffortJudge(ctx, site, state, questions, { pi, signal: asked?.signal, timeoutMs: DECISION_MS }));
	for (const kind of new Set(kinds)) {
		const key = `${session}\0${kind}\0${digest}`;
		let answer = decided.get(key);
		if (!answer) {
			answer = askTypedDecision("evidence-declined", { state: { evidence: DESCRIPTION[kind], userMessages: words } }, { judge, signal: options.signal })
				.then((verdict) => {
					if (!(verdict.ok && verdict.verdict?.stance === "declined")) return false;
					try { ctx?.ui?.notify?.(TOLD[kind], "info"); } catch { /* the notice is a courtesy */ }
					try { pi?.appendEntry?.("evidence-declined-v1", { kind, reason: "declined in the user's own messages" }); } catch { /* the entry is a record, not a gate */ }
					return true;
				});
			decided.set(key, answer);
			while (decided.size > MAX_ANSWERS) decided.delete(decided.keys().next().value!);
			// A cancelled or failed question was not answered: ask again next time rather than keeping its "no".
			const asked = answer;
			const forget = () => { if (decided.get(key) === asked) decided.delete(key); };
			void asked.then(() => { if (options.signal?.aborted) forget(); }, forget);
		}
		if (await answer) declined.add(kind);
	}
	return declined;
}

/** The receipts the user's own messages did not decline. "Skip the tests" declines the project's test suite only: the goal's
 * own file-change receipt (a build, a syntax check or a run is still owed) is not among them. */
export async function withoutDeclined<T extends Pick<GateReceipt, "source" | "requiresUserWaiver">>(
	ctx: any, pi: any, receipts: readonly T[], options: { signal?: AbortSignal; judge?: JudgeFn } = {},
): Promise<T[]> {
	const kinds = receipts.flatMap((receipt) => evidenceKindOf(receipt) ?? []);
	const declined = kinds.length ? await declinedKinds(ctx, pi, kinds, options) : new Set<EvidenceKind>();
	return receipts.filter((receipt) => { const kind = evidenceKindOf(receipt); return !kind || !declined.has(kind); });
}
