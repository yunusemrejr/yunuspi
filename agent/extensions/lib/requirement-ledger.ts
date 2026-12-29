/**
 * Requirement ledger — deterministic extraction of multi-part user demands.
 *
 * The model-based prompt interpretation is advisory and capped at three
 * entries per list, so the fourth part of a demand could drop silently (a
 * session needed two corrective follow-ups for parts it never tracked). This
 * pure module splits the user's own words into numbered requirements, flags
 * subjective acceptance criteria that need a concrete check, and bounds
 * "don't stop until done" mandates with an explicit definition of done.
 * No inference, no I/O; the literal prompt stays authoritative.
 */
import { promptRequestFocus } from "./prompt-interpretation.ts";

export interface RequirementItem {
	id: string;
	text: string;
	/** Goal whose kickoff carried this requirement; that goal's criteria and gate own it. */
	goal?: string;
}

export interface RequirementLedger {
	/** Open requirements; reported ones are settled out of the ledger. */
	items: RequirementItem[];
	subjective: string[];
	unbounded: boolean;
	/** Last issued id number, so settled ids are never reused. */
	next: number;
}

const MAX_ITEMS = 20;
/** Open requirements are never evicted to make room for newer ones; only this much larger hard cap drops the oldest. */
export const MAX_OPEN_REQUIREMENTS = 200;
const MAX_ITEM_CHARS = 200;
/** Directive sentences are only mined from short requests; long pasted
 * charters contribute their explicit list items, never every "should". */
const SENTENCE_MINING_MAX_CHARS = 1_500;

const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)]|[a-z][.)])\s+(.+)$/i;
const DIRECTIVE = /\b(?:must|should|needs? to|make|add|remove|delete|use|don'?t|do not|never|always|ensure|keep|replace|fix|change|write|create|build|implement|put|move|rename|show|hide|include|exclude|avoid|update|deploy|test|verify)\b/i;
/** A request also states demands without a command verb: "concept: …", "has english speech, motion". */
const SPECIFICATION = /^\s*(?:(?:concept|idea|theme|topic|style|tone|format|audience|language|length|duration|size|platform|aspect ratio|resolution|music|voice-?over|script|konsept|tema|tarz|dil|süre)\s*:\s*\S|(?:has|with|includes?|including|featuring|features|contains)\s+(?!(?:been|that|this|regards?|respect)\b)\S)[^?]*$/i;
const QUESTION_ONLY = /^\s*(?:what|why|how|who|when|where|which|is|are|can|could|does|do)\b[^.!]*\?\s*$/i;
const SUBJECTIVE = /\b(?:no slop|slop|sota|state[- ]of[- ]the[- ]art|good[- ]quality|more visual|visually? (?:rich|stunning|appealing)|premium|elegant|beautiful|polished|modern|clean(?:er)?|professional|high[- ]quality|world[- ]class|perfect|satisf(?:ied|ying)|impressive|delightful|stunning)\b/gi;
const UNBOUNDED = /\b(?:do(?:n'?t| not) stop until|keep going until|until (?:it(?:'?s| is) )?(?:done|finished|perfect|satisf(?:ied|ying))|never stop|until you are satisfied|until i(?:'?m| am) satisfied)\b/i;

const clip = (text: string) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > MAX_ITEM_CHARS ? `${flat.slice(0, MAX_ITEM_CHARS - 1)}…` : flat;
};

/** How the blocks the harness appends to a child's task begin; the pi-subagents code that appends them uses these. */
export const ACCEPTANCE_CONTRACT_HEAD = "## Acceptance Contract\nAcceptance level: ";
export const FILE_CHECKS_LEAD = "Independent file checks (exact cwd-relative paths): ";
export const TASK_CONTEXT_HEAD = "Task context (shared Task State Graph";
export const SIBLINGS_HEAD = "Also at work in this session:\n";
export const OUTPUT_HEAD = "---\n**Output:**\n";
export const FIRST_PROGRESS_LEAD = "Create and maintain progress at: ";
export const PROGRESS_LEAD = "Update progress at: ";
const CONTRACT_HEADS = [ACCEPTANCE_CONTRACT_HEAD, FILE_CHECKS_LEAD];
const BRIEF_HEADS = [TASK_CONTEXT_HEAD, SIBLINGS_HEAD, OUTPUT_HEAD, FIRST_PROGRESS_LEAD, PROGRESS_LEAD];

/** What the harness appended to a task is not the user's demand. */
const cutAt = (text: string, heads: readonly string[]): string => {
	const cuts = heads.map((head) => text.indexOf(`\n${head}`)).filter((at) => at >= 0);
	return cuts.length ? text.slice(0, Math.min(...cuts)) : text;
};

/** Requirements stated in one user prompt (ids are assigned by the ledger). */
export function extractRequirements(prompt: string): { items: string[]; subjective: string[]; unbounded: boolean } {
	// The contract ends in a fence of its own, so it goes first. The other blocks are looked for outside quoted and
	// pasted text: a user may show such a block and go on asking.
	const focus = cutAt(promptRequestFocus(cutAt(String(prompt ?? ""), CONTRACT_HEADS))
		.replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\s*>/gi, " "), BRIEF_HEADS);
	const items: string[] = [];
	const seen = new Set<string>();
	const add = (raw: string) => {
		const text = clip(raw);
		const key = text.toLowerCase();
		if (text.length < 8 || seen.has(key) || QUESTION_ONLY.test(text)) return;
		seen.add(key);
		items.push(text);
	};
	const lines = focus.split(/\r?\n/);
	for (const line of lines) {
		const match = LIST_ITEM.exec(line);
		if (match && !/^#/.test(match[1])) add(match[1]);
	}
	if (focus.length <= SENTENCE_MINING_MAX_CHARS) {
		const prose = lines.filter((line) => !LIST_ITEM.test(line)).join(" ");
		const sentences = prose.split(/(?<=[.!?;])\s+|\s+(?:and then|also|plus)\s+/i);
		// A specification counts only beside a command; alone it is description.
		const commanded = sentences.some((sentence) => DIRECTIVE.test(sentence));
		for (const sentence of sentences) {
			if (DIRECTIVE.test(sentence) || (commanded && SPECIFICATION.test(sentence))) add(sentence);
		}
	}
	const subjective = [...new Set([...focus.matchAll(SUBJECTIVE)].map((match) => match[0].toLowerCase()))].slice(0, 6);
	return { items: items.slice(0, MAX_ITEMS), subjective, unbounded: UNBOUNDED.test(focus) };
}

/** Fold one prompt into the session ledger. A single-part prompt without an
 * unbounded mandate changes nothing: simple work stays simple. */
export function foldRequirements(ledger: RequirementLedger, prompt: string): { ledger: RequirementLedger; added: RequirementItem[] } {
	const found = extractRequirements(prompt);
	if (found.items.length < 2 && !found.unbounded) return { ledger, added: [] };
	const known = new Set(ledger.items.map((item) => item.text.toLowerCase()));
	let next = ledger.next;
	const added = found.items.filter((text) => !known.has(text.toLowerCase())).map((text) => ({ id: `R${++next}`, text }));
	return {
		ledger: {
			items: [...ledger.items, ...added].slice(-MAX_OPEN_REQUIREMENTS),
			subjective: [...new Set([...ledger.subjective, ...found.subjective])].slice(0, 8),
			unbounded: ledger.unbounded || found.unbounded,
			next,
		},
		added,
	};
}

/** Model-only context: the ledger, how subjective criteria become checks, and
 * the definition of done that bounds an open-ended mandate. */
export function renderRequirementLedger(ledger: RequirementLedger): string | undefined {
	if (!ledger.items.length && !ledger.unbounded) return undefined;
	const lines = [
		// The ledger reaches the model as the last user-role message of every request; without this line a weak model answered "Ledger received" on each turn.
		"Requirement ledger: a standing note from the harness, repeated with every request. It is not a new message, so do not acknowledge or answer it; keep working. (Deterministic split of the user's own words; the literal prompts stay authoritative, and a later correction supersedes the part it changes.)",
		...ledger.items.slice(-MAX_ITEMS).map((item) => `${item.id}: ${item.text}`),
		...(ledger.items.length > MAX_ITEMS ? [`+${ledger.items.length - MAX_ITEMS} older open requirements stay tracked and are not listed: ${ledger.items.slice(0, -MAX_ITEMS).map((item) => item.id).join(", ")}.`] : []),
	];
	if (ledger.subjective.length) lines.push(`Subjective criteria (${ledger.subjective.map((s) => `"${s}"`).join(", ")}): before claiming them, define each as a concrete observable check (a rendered capture judged against named criteria, a count, a diff, a test) and record its result.`);
	if (ledger.unbounded) lines.push("Open-ended mandate (\"don't stop until done\"): done means every R# above is met with evidence and every subjective criterion has a recorded check. When that holds, stop and report; do not repeat verified work or re-open settled parts.");
	if (ledger.items.length) lines.push("Final report: map every R# to its evidence, or state plainly that it is not done and why.");
	return lines.join("\n");
}

const R_MENTION = /\bR(\d{1,3})\b/g;
/** "R1–R3", "R1 to R3" and the tight "R1-3". */
const R_RANGE = /\bR(\d{1,3})(?:\s*(?:[-–—]|\.{2,3}|…|\bto\b|\bthrough\b)\s*R|[-–—])(\d{1,3})\b/g;
/** A range names every id between its ends. */
const expandRanges = (line: string): string => line.replace(R_RANGE, (range, first, last) => {
	const from = Number(first), to = Number(last);
	return to > from ? Array.from({ length: to - from + 1 }, (_, i) => `R${from + i}`).join(", ") : range;
});
/** Words that only join two ids ("R6 and R7", "R1, R2", "R1-R3"): they share the outcome that follows. */
const ID_JOINER = /^[\s,/+&–—-]*(?:(?:and|ve|ile|to|through)[\s,/+&–—-]*)?$/i;
/** A box or tick written right before an id belongs to that id, not to the one before it. */
const MARK_BEFORE_ID = /(?:\[[ xX]\]|[☐☑✓✔✅❌✗✘])[\s*_`]*$/;
const CHECKED = /\[[xX]\]|[☑✓✔✅]/;
const UNCHECKED = /\[ \]|[☐❌✗✘]/;
/** Turkish is read folded to ASCII, so a report typed without diacritics counts too. */
const fold = (text: string) => text.toLocaleLowerCase("tr-TR").replace(/ç/g, "c").replace(/ı/g, "i").replace(/ş/g, "s").replace(/ğ/g, "g").replace(/ö/g, "o").replace(/ü/g, "u");
const NOT_YET = String.raw`(?<!\b(?:not|never|to be|will be|would be|should be|must be|yet to be|still)\s+)`;
const NOT_DONE = /\bnot\s+(?:yet\s+)?(?:done|met|complete[d]?|finished|verified|implemented|fixed|added|deployed|checked|tested|started)\b|\b(?:skipped|blocked|unfinished|unverified|incomplete|postponed|deferred|could(?:\s+not|n['’]?t)|can['’]?t|cannot|unable to|did(?:\s+not|n['’]?t)|still (?:open|failing|missing|broken))\b|\b(?:yapilmadi|tamamlanmadi|atlandi|engellendi|yapamadim|yapamadik|yapilamadi|edilemedi|olmadi|calismadi|dogrulanamadi|eklenmedi|duzeltilmedi|basarisiz|henuz (?:yok|yapilmadi))\b/;
const MET = new RegExp(`${NOT_YET}\\b(?:done|completed?|finished|verified|confirmed|fixed|added|implemented|deployed|shipped|resolved|passe[sd]|passing|met|removed|renamed|created|updated|written|built|merged|installed|delivered|addressed|replaced|moved|restored|tested|tamam(?:landi)?|yapildi|eklendi|duzeltildi|dogrulandi|calisiyor|bitti|uygulandi|kaldirildi|silindi|guncellendi|olusturuldu|tasindi|degistirildi|kuruldu|gecti|basarili)\\b`);

type Reported = { state: "met" } | { state: "not-done"; reason: string };

/** What the not-done line says beside the id, without the ids, boxes, table bars and the opening "not done:" itself. */
const reasonOf = (text: string): string => {
	const plain = text.replace(R_MENTION, " ").replace(/\[[ xX]\]|[☐☑✓✔✅❌✗✘|*_`]/g, " ").replace(/\s+/g, " ").replace(/^[\s,;:.\-–—]+/, "");
	return plain.replace(new RegExp(`^(?:${NOT_DONE.source})[\\s,;:.\\-–—]*`, "i"), "").trim();
};

/** What the text around one requirement says: a checked box or done wording is met; an unchecked box or "not done",
 * "skipped", "blocked", "could not" with a reason beside it is reported-not-done; a bare mention says nothing. */
function outcomeOf(text: string): Reported | undefined {
	const words = fold(text.replace(R_MENTION, " "));
	if (UNCHECKED.test(text) || NOT_DONE.test(words)) {
		const reason = words.replace(new RegExp(NOT_DONE, "g"), " ").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((word) => word.length > 1);
		return reason.length >= 2 ? { state: "not-done", reason: reasonOf(text) } : undefined;
	}
	return CHECKED.test(text) || MET.test(words) ? { state: "met" } : undefined;
}

/** The outcome each requirement id gets from the report line that carries it. Ids joined by "and" or a comma share
 * the wording after them; a not-done line outranks a met one, and a bare mention reports nothing. */
function reportedOutcomes(answer: string): Map<string, Reported> {
	const reported = new Map<string, Reported>();
	for (const line of answer.split(/\r?\n/).map(expandRanges)) {
		const marks = [...line.matchAll(R_MENTION)].map((match) => ({ id: `R${Number(match[1])}`, at: match.index!, end: match.index! + match[0].length }));
		if (!marks.length) continue;
		// A box or tick just before an id moves that id's segment start back to it.
		const starts = marks.map((mark) => mark.at - (MARK_BEFORE_ID.exec(line.slice(0, mark.at))?.[0].length ?? 0));
		for (let first = 0; first < marks.length;) {
			let last = first;
			while (last + 1 < marks.length && ID_JOINER.test(line.slice(marks[last].end, starts[last + 1]))) last++;
			const outcome = outcomeOf(line.slice(first === 0 ? 0 : starts[first], last + 1 < marks.length ? starts[last + 1] : undefined));
			if (outcome) for (const mark of marks.slice(first, last + 1)) if (reported.get(mark.id)?.state !== "not-done") reported.set(mark.id, outcome);
			first = last + 1;
		}
	}
	return reported;
}

/** A requirement the answer reports as not done, with the reason the answer gives. */
export type DisclosedRequirement = RequirementItem & { reason: string };

/** Settle what a final answer reports: an id settles only when its line states an outcome. A requirement reported
 * not done (with a reason) leaves the ledger as disclosed and is returned in `notDone` with that reason; a bare
 * mention, or no mention, stays open and is returned in `open`. When nothing stays open the subjective and
 * open-ended flags retire too. */
export function settleRequirements(ledger: RequirementLedger, answer: string): { ledger: RequirementLedger; open: RequirementItem[]; notDone: DisclosedRequirement[] } {
	const reported = reportedOutcomes(String(answer ?? ""));
	const open = ledger.items.filter((item) => !reported.has(item.id));
	return {
		ledger: open.length ? { ...ledger, items: open } : { ...emptyRequirementLedger(), next: ledger.next },
		open,
		notDone: ledger.items.flatMap((item) => { const found = reported.get(item.id); return found?.state === "not-done" ? [{ ...item, reason: found.reason }] : []; }),
	};
}

export const emptyRequirementLedger = (): RequirementLedger => ({ items: [], subjective: [], unbounded: false, next: 0 });

const LEDGER_ENTRY = "requirement-ledger-v1";
const R_ID = /^R\d{1,3}$/;

/** Read the latest session requirement ledger from branch entries. Entries
 * are untrusted persistence: shapes are validated and bounded here. */
export function readSessionLedger(entries: readonly unknown[]): RequirementLedger | undefined {
	if (!Array.isArray(entries)) return undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index] as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
		if (!entry || entry.type !== "custom" || entry.customType !== LEDGER_ENTRY) continue;
		const data = (entry.data ?? {}) as { items?: unknown; subjective?: unknown; unbounded?: unknown; next?: unknown };
		if (!Array.isArray(data.items)) continue;
		const items = (data.items as unknown[])
			.filter((item): item is RequirementItem => !!item && typeof item === "object" &&
				typeof (item as RequirementItem).id === "string" && R_ID.test((item as RequirementItem).id) &&
				typeof (item as RequirementItem).text === "string" && (item as RequirementItem).text.trim().length > 0)
			.map((item) => ({ id: item.id, text: clip(item.text) }))
			.slice(-MAX_OPEN_REQUIREMENTS);
		if (data.items.length > 0 && items.length === 0) continue; // malformed content is not a retirement
		const subjective = Array.isArray(data.subjective)
			? [...new Set((data.subjective as unknown[]).filter((criterion): criterion is string => typeof criterion === "string" && criterion.trim().length > 0)
				.map((criterion) => criterion.replace(/\s+/g, " ").trim().slice(0, 80)))].slice(0, 8)
			: [];
		const unbounded = data.unbounded === true;
		// An empty latest receipt is an authoritative retirement, not a reason
		// to resurrect requirements from an earlier receipt.
		return { items, subjective, unbounded, next: Number.isSafeInteger(data.next) ? (data.next as number) : 0 };
	}
	return undefined;
}

const renderLedgerBrief = (ledger: RequirementLedger, maxChars: number, packetLocal: boolean): string => {
	const lines = [
		...ledger.items.map((item) => `${item.id}: ${item.text.slice(0, 160)}`),
		...ledger.subjective.map((criterion) => `R* (subjective, needs an observable check): ${criterion.slice(0, 160)}`),
		...(ledger.unbounded ? ["R∞ (open-ended): apply bounded judgment; do not reopen verified work."] : []),
	];
	const head = packetLocal ? "Open requirements (packet-local numbers, not session R#):" : "Open requirements (session R#):";
	const out = [head];
	let used = head.length;
	let omitted = 0;
	for (const line of lines) {
		if (used + 1 + line.length <= maxChars) {
			out.push(line);
			used += 1 + line.length;
		} else omitted++;
	}
	if (omitted) out.push(`… +${omitted} more requirements omitted for the packet bound.`);
	return out.join("\n");
};

/** Compact requirements brief for reviewer packets (quality review legs,
 * scope councils, Observer, prompt analysis). The session ledger
 * wins when one exists; otherwise the current prompt is extracted ad hoc and
 * labeled packet-local so its numbers are never confused with session R#.
 * Empty string when nothing requirements-shaped is available. */
export function packetRequirements(rawText: string, entries: readonly unknown[], maxChars = 1500): string {
	const cap = Number.isSafeInteger(maxChars) ? Math.max(200, Math.min(maxChars, 8000)) : 1500;
	const ledger = readSessionLedger(entries);
	if (ledger) return ledger.items.length || ledger.subjective.length || ledger.unbounded ? renderLedgerBrief(ledger, cap, false) : "";
	const extracted = extractRequirements(typeof rawText === "string" ? rawText : "");
	if (!extracted.items.length && !extracted.subjective.length && !extracted.unbounded) return "";
	return renderLedgerBrief({
		items: extracted.items.slice(0, MAX_ITEMS).map((text, index) => ({ id: `R${index + 1}`, text })),
		subjective: extracted.subjective,
		unbounded: extracted.unbounded,
		next: extracted.items.length,
	}, cap, true);
}
