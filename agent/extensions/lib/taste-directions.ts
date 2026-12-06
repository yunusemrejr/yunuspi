/**
 * The taste agent's memory of its own recent directions, across projects.
 *
 * A model asked for "a strong, original look" tends to return the same one
 * every time. The harness keeps the last few directions it recorded and shows
 * them with every notebook read, so a new direction can be told apart from the
 * previous ones. Best effort: a missing or damaged file is an empty history and
 * a failed write never fails the verdict it follows.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const TASTE_DIRECTIONS_KEPT = 8;
const SUMMARY_CHARS = 240;
const PROJECT_CHARS = 60;

export type TasteDirectionNote = { day: string; project: string; summary: string };

const clip = (value: string, max: number) => {
	const line = value.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const isNote = (value: unknown): value is TasteDirectionNote => {
	if (typeof value !== "object" || value === null) return false;
	const note = value as Record<string, unknown>;
	return typeof note.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(note.day) && typeof note.project === "string" && typeof note.summary === "string" && note.summary.length > 0;
};

/** The recorded directions, newest first. */
export function recentTasteDirections(file: string): TasteDirectionNote[] {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? parsed.filter(isNote).slice(0, TASTE_DIRECTIONS_KEPT) : [];
	} catch {
		return [];
	}
}

/** Put one direction at the front of the history and keep the newest few. */
export function rememberTasteDirection(file: string, direction: { project: string; summary: string }, now: Date = new Date()): void {
	const summary = clip(direction.summary, SUMMARY_CHARS);
	if (!summary) return;
	const note: TasteDirectionNote = { day: now.toISOString().slice(0, 10), project: clip(direction.project, PROJECT_CHARS), summary };
	const notes = [note, ...recentTasteDirections(file)].slice(0, TASTE_DIRECTIONS_KEPT);
	const dir = path.dirname(file);
	const temporary = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(temporary, `${JSON.stringify(notes, null, 1)}\n`, { mode: 0o600, flag: "wx" });
		fs.renameSync(temporary, file);
	} catch {
		fs.rmSync(temporary, { force: true });
	}
}
