/**
 * The taste agent's memory of its own recent directions, across projects.
 *
 * A model asked for "a strong, original look" tends to return the same one
 * every time. The harness keeps the last few directions it recorded and shows
 * them with every notebook read, so a new direction can be told apart from the
 * previous ones. Best effort: a missing or damaged file is an empty history and
 * a failed write never fails the verdict it follows.
 */
import { clipText } from "./basics.ts";
import { readJsonSafe, writeJsonAtomicDurable } from "./durable-fs.ts";

export const TASTE_DIRECTIONS_KEPT = 8;
const SUMMARY_CHARS = 240;
const PROJECT_CHARS = 60;

export type TasteDirectionNote = { day: string; project: string; summary: string };

const clip = (value: string, max: number) => clipText(value.replace(/\s+/g, " ").trim(), max);

const isNote = (value: unknown): value is TasteDirectionNote => {
	if (typeof value !== "object" || value === null) return false;
	const note = value as Record<string, unknown>;
	return typeof note.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(note.day) && typeof note.project === "string" && typeof note.summary === "string" && note.summary.length > 0;
};

/** The recorded directions, newest first. */
export function recentTasteDirections(file: string): TasteDirectionNote[] {
	const res = readJsonSafe<unknown>(file);
	return res.ok && Array.isArray(res.data) ? res.data.filter(isNote).slice(0, TASTE_DIRECTIONS_KEPT) : [];
}

/** Put one direction at the front of the history and keep the newest few. */
export function rememberTasteDirection(file: string, direction: { project: string; summary: string }, now: Date = new Date()): void {
	const summary = clip(direction.summary, SUMMARY_CHARS);
	if (!summary) return;
	const note: TasteDirectionNote = { day: now.toISOString().slice(0, 10), project: clip(direction.project, PROJECT_CHARS), summary };
	const notes = [note, ...recentTasteDirections(file)].slice(0, TASTE_DIRECTIONS_KEPT);
	try {
		writeJsonAtomicDurable(file, notes, { mode: 0o600, dirMode: 0o700, indent: 1 });
	} catch { /* best effort */ }
}
