/**
 * The logic behind ask_user: validate the choices, show them through the
 * session's own select dialog, and turn the outcome into the sentence the
 * model reads. The dialog's timeout is the auto-accept timer: the terminal
 * shows it as a countdown in the title and the desktop app closes the dialog
 * when it runs out. Neither dialog reports a keypress back to the extension,
 * so a user who is still deciding when the time ends is treated as absent;
 * the question says so up front.
 */

export interface AskOption {
	label: string;
	description?: string;
}

export const DEFAULT_AUTO_SECONDS = 60;
/** setTimeout's ceiling is 2^31 ms; a day is already longer than any waiting worth having. */
const MAX_AUTO_SECONDS = 86_400;
const MIN_AUTO_SECONDS = 0.001;
export const MAX_QUESTION_CHARS = 600;
export const MAX_LABEL_CHARS = 80;
export const MAX_DESCRIPTION_CHARS = 200;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
/** Timers and dialogs round to whole seconds; a dismissal this close to the limit counts as the limit (never more than half of a short timeout). */
const TIMEOUT_SLACK_MS = 1_000;

/** Seconds before the recommended option is accepted: PI_QUESTION_AUTO_S, 0 = never, unset or invalid = 60. */
export function autoSeconds(env: Record<string, string | undefined> = process.env): number {
	const raw = env.PI_QUESTION_AUTO_S?.trim();
	if (!raw) return DEFAULT_AUTO_SECONDS;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_AUTO_SECONDS;
	// A positive setting below one millisecond is still a timer; only exactly 0 means never.
	return seconds === 0 ? 0 : Math.min(Math.max(seconds, MIN_AUTO_SECONDS), MAX_AUTO_SECONDS);
}

const NOT_APPROVAL_SENTENCE =
	"It is not the user's approval for anything irreversible or outward-facing (deleting, sending, publishing, paying, changing access): leave such steps undone and name them in the report. Everything else is still owed in full: finish the whole task on this choice to the standard an expert would ship, and say in the report what you chose.";

export function autoAcceptedMessage(seconds: number, label: string): string {
	return `No answer within ${seconds} s: the recommended option "${label}" was accepted automatically. ${NOT_APPROVAL_SENTENCE}`;
}

/** No screen to ask on (print mode, headless): nobody was asked and no time passed. */
export function unattendedMessage(label: string): string {
	return `Nobody is at a screen in this session, so the question could not be shown: the recommended option "${label}" was taken. ${NOT_APPROVAL_SENTENCE}`;
}

/** A child agent never waits for a person, so it is told nothing about a time limit. */
export function childAcceptedMessage(label: string): string {
	return `Child agents do not ask the user: the recommended option "${label}" was taken. ${NOT_APPROVAL_SENTENCE}`;
}

export const DISMISSED_MESSAGE =
	"The user closed the question without choosing. Take no option as chosen: if the evidence settles it, decide it yourself as the expert would and finish the whole task properly; leave open only what truly is the user's to decide, and name it in the report.";

/** The validated question, or the reason the model's call cannot be shown. */
export function parseQuestion(params: any): { question: string; options: AskOption[] } | { error: string } {
	const question = typeof params?.question === "string" ? params.question.trim() : "";
	if (!question) return { error: "ask_user needs a question." };
	if (question.length > MAX_QUESTION_CHARS) return { error: `The question is ${question.length} characters; ask_user accepts at most ${MAX_QUESTION_CHARS}.` };
	const raw = Array.isArray(params?.options) ? params.options : [];
	if (raw.length < MIN_OPTIONS || raw.length > MAX_OPTIONS) return { error: `ask_user needs ${MIN_OPTIONS} to ${MAX_OPTIONS} options; got ${raw.length}.` };
	const options: AskOption[] = [];
	const seen = new Set<string>();
	const shown = new Set<string>();
	for (const item of raw) {
		const label = typeof item?.label === "string" ? item.label.replace(/\s+/g, " ").trim() : "";
		if (!label) return { error: "Every option needs a label." };
		if (label.length > MAX_LABEL_CHARS) return { error: `The option label "${label.slice(0, 20)}..." is longer than ${MAX_LABEL_CHARS} characters.` };
		const key = label.toLowerCase();
		if (seen.has(key)) return { error: `Two options are both labelled "${label}".` };
		seen.add(key);
		const description = typeof item?.description === "string" ? item.description.replace(/\s+/g, " ").trim() : "";
		if (description.length > MAX_DESCRIPTION_CHARS) return { error: `The description of "${label}" is longer than ${MAX_DESCRIPTION_CHARS} characters.` };
		const option = description ? { label, description } : { label };
		// The dialog returns the row text, so two options must never show the same row ("A" first reads "A (Recommended)").
		const row = displayLine(option, options.length);
		if (shown.has(row)) return { error: `The option "${label}" would be shown exactly like another one; give it a different label.` };
		shown.add(row);
		options.push(option);
	}
	return { question, options };
}

/** What the dialog lists for one option: the first is the recommended one, and says so. */
export function displayLine(option: AskOption, index: number): string {
	const base = index === 0 ? `${option.label} (Recommended)` : option.label;
	return option.description ? `${base} - ${option.description}` : base;
}

export function dialogTitle(question: string, recommended: string, seconds: number): string {
	return seconds > 0 ? `${question}\nNo reply within ${seconds} s accepts "${recommended}".` : question;
}

/** The minimum a select dialog must offer: what ctx.ui.select takes. */
export interface SelectUi {
	select(title: string, options: string[], opts?: { timeout?: number; signal?: AbortSignal }): Promise<string | undefined>;
}

/**
 * Show the question and return the text for the model. `now` is injectable so
 * a test can fix the elapsed time without waiting for it.
 */
export async function askThroughDialog(
	ui: SelectUi,
	asked: { question: string; options: AskOption[] },
	seconds: number,
	signal?: AbortSignal,
	now: () => number = Date.now,
): Promise<string> {
	const lines = asked.options.map(displayLine);
	const recommended = asked.options[0].label;
	const timeoutMs = Math.round(seconds * 1_000);
	const started = now();
	const picked = await ui.select(dialogTitle(asked.question, recommended, seconds), lines, {
		...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
		...(signal ? { signal } : {}),
	});
	const index = picked === undefined ? -1 : lines.indexOf(picked);
	if (index >= 0) return `The user chose "${asked.options[index].label}".`;
	if (picked === undefined && timeoutMs > 0 && now() - started >= timeoutMs - Math.min(TIMEOUT_SLACK_MS, timeoutMs / 2)) return autoAcceptedMessage(seconds, recommended);
	return DISMISSED_MESSAGE;
}
