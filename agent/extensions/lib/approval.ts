/**
 * The yes/no dialog for anything the agent itself can raise during a run. It
 * never waits forever for a person who may be away: the dialog gets a timeout,
 * and no answer is a no.
 */

/** What the model is told after an unanswered dialog about a named action. */
export const UNANSWERED_APPROVAL = "Nobody answered the approval request. Do not reach the same effect another way; leave this step, carry on, and report it as waiting for the user.";

const DEFAULT_WAIT_SECONDS = 180;
const MAX_WAIT_SECONDS = 86_400;
/** Timers and dialogs round to whole seconds, as in lib/ask-user.ts. */
const TIMEOUT_SLACK_MS = 1_000;

/** YUNUSPI_APPROVAL_WAIT_SECONDS: 0 = wait forever, unset or invalid = 180. */
export function approvalWaitSeconds(env: Record<string, string | undefined> = process.env): number {
	const raw = env.YUNUSPI_APPROVAL_WAIT_SECONDS?.trim();
	if (!raw) return DEFAULT_WAIT_SECONDS;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_WAIT_SECONDS;
	return seconds === 0 ? 0 : Math.min(Math.max(seconds, 0.001), MAX_WAIT_SECONDS);
}

export interface Approval {
	allowed: boolean;
	/** The wait ran out with nobody answering; never true together with allowed. */
	unanswered: boolean;
	waitMs: number;
}

export interface ConfirmUi {
	confirm(title: string, body: string, opts?: { timeout?: number; signal?: AbortSignal }): Promise<boolean>;
}

export async function confirmApproval(ui: ConfirmUi, title: string, body: string, signal?: AbortSignal): Promise<Approval> {
	const seconds = approvalWaitSeconds();
	const timeout = Math.round(seconds * 1_000);
	const wait = timeout ? `Waits ${seconds} seconds for an answer; no answer counts as no.` : "Waits until you answer.";
	const started = Date.now();
	let allowed = false;
	try {
		allowed = await ui.confirm(title, `${body}\n\n${wait}`, { ...(timeout ? { timeout } : {}), signal }) === true;
	} catch { /* a failed or cancelled dialog never grants permission */ }
	const waitMs = Date.now() - started;
	const unanswered = !allowed && !signal?.aborted && timeout > 0 && waitMs >= timeout - Math.min(TIMEOUT_SLACK_MS, timeout / 2);
	return { allowed, unanswered, waitMs };
}
