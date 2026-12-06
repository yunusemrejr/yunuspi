import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SLOW_MS = 180_000;
export const MAX_PER_PROJECT = 6;
export const MAX_PROJECTS = 200;
export const MAX_AGE_DAYS = 60;

export interface SlowEntry { key: string; ms: number; at: string }
export interface SlowStore { version: 1; projects: Record<string, SlowEntry[]> }

/** Normalize common launch prefixes so the same underlying command is remembered once. */
export function commandKey(command: string): string {
	// Bounded input: the key is cut to 120 chars anyway, and no command line needs more to be recognised.
	let text = command.slice(0, 2000).trim();
	// Preserve quoted arguments while recognizing the small set of launch wrappers.
	const token = `(?:'[^']*'|"[^"]*"|\\.|[^\\s'"\\\\])+`;
	const cd = new RegExp(`^cd\\s+${token}\\s*(?:&&|;)\\s*`);
	const word = new RegExp(`^(${token})(?:\\s+|$)`);
	const take = (): string => { const match = text.match(word); if (!match) return ''; text = text.slice(match[0].length); return match[1]; };
	while (true) {
		const prefix = text.match(cd);
		if (prefix) { text = text.slice(prefix[0].length); continue; }
		const next = text.match(word)?.[1] ?? '';
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) { take(); continue; }
		if (!['nice', 'timeout', 'time', 'systemd-run', 'env'].includes(next)) break;
		take();
		if (next === 'nice' && /^-n(?:\s|$)/.test(text)) { take(); take(); }
		if (next === 'systemd-run') {
			while (text.startsWith('-')) { const option = take(); if (!option) break; if (option === '-p') take(); }
		}
		if (next === 'timeout') {
			while (/^-(?:s|k)(?:\s|$)/.test(text)) { take(); take(); }
			take();
		}
	}
	return withoutSecrets(text.trim().replace(/\s+/g, ' ')).slice(0, 120);
}

const SECRET_WORD = /pass(?:word|wd)?|secret|token|bearer|api[-_]?key|authorization|credential/i;
/** The key is stored on disk and shown to later sessions: a command that may carry a credential keeps only the program's name. */
function withoutSecrets(key: string): string {
	return SECRET_WORD.test(key) || /:\/\/[^\s/]*@/.test(key) ? `${key.split(' ')[0]} …` : key;
}

const day = (now: Date): string => now.toISOString().slice(0, 10);
const fresh = (entry: SlowEntry, now: Date): boolean => {
	const cutoff = new Date(now);
	cutoff.setUTCHours(0, 0, 0, 0);
	cutoff.setUTCDate(cutoff.getUTCDate() - MAX_AGE_DAYS);
	return entry.at >= day(cutoff);
};
const minutes = (ms: number): number => Math.max(3, Math.round(ms / 60_000));

/** Remember slow runs and forget fixed or expired entries, within bounded storage. */
export function recordDuration(store: SlowStore, project: string, command: string, ms: number, now: Date): boolean {
	const before = JSON.stringify(store);
	for (const [name, entries] of Object.entries(store.projects)) {
		const kept = entries.filter((entry) => fresh(entry, now));
		if (kept.length) store.projects[name] = kept; else delete store.projects[name];
	}
	const key = commandKey(command);
	if (project && key && Number.isFinite(ms) && ms >= 0) {
		const entries = Object.hasOwn(store.projects, project) ? store.projects[project] : [];
		const kept = entries.filter((entry) => entry.key !== key);
		if (ms >= SLOW_MS) kept.push({ key, ms, at: day(now) });
		kept.sort((a, b) => b.ms - a.ms);
		if (kept.length) Object.defineProperty(store.projects, project, { value: kept.slice(0, MAX_PER_PROJECT), writable: true, enumerable: true, configurable: true });
		else delete store.projects[project];
	}
	const projects = Object.entries(store.projects).sort((a, b) => {
		const newest = (entries: SlowEntry[]) => entries.reduce((latest, entry) => entry.at > latest ? entry.at : latest, '');
		return newest(b[1]).localeCompare(newest(a[1]));
	});
	for (const [name] of projects.slice(MAX_PROJECTS)) delete store.projects[name];
	return JSON.stringify(store) !== before;
}

/** Give the next session a concise, fresh warning before it repeats a slow command. */
export function slowLine(store: SlowStore, project: string, now: Date): string {
	const entries = Object.hasOwn(store.projects, project) ? store.projects[project] : [];
	const items = entries.filter((entry) => fresh(entry, now)).sort((a, b) => b.ms - a.ms).slice(0, 3)
		.map((entry) => `\`${entry.key.slice(0, 60)}\` ${minutes(entry.ms)} min`);
	return items.length ? `Slow here last time: ${items.join(', ')}. Before running one, narrow it to what the change can break or fix what makes it slow; never wait on it idle.` : '';
}

/** Advise the caller only when a command has actually taken at least three minutes. */
export function slowResultNote(ms: number): string {
	return Number.isFinite(ms) && ms >= SLOW_MS ? `[time] This command took ${minutes(ms)} min. Before running it again, narrow it to what changed or fix what makes it slow (a cache, parallel shards, a smaller sample, a quicker algorithm); while a long one runs, work on something else.` : '';
}

const empty = (): SlowStore => ({ version: 1, projects: {} });
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Ignore unreadable or invalid advisory state rather than interrupting a tool call. */
export function loadSlowStore(file: string): SlowStore {
	try {
		const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
		if (!object(value) || value.version !== 1 || !object(value.projects)) return empty();
		for (const [project, entries] of Object.entries(value.projects)) {
			if (!project || !Array.isArray(entries)) return empty();
			for (const entry of entries) {
				if (!object(entry) || typeof entry.key !== 'string' || !entry.key || entry.key.length > 120 || typeof entry.ms !== 'number' || !Number.isFinite(entry.ms) || entry.ms < SLOW_MS || typeof entry.at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.at)) return empty();
				const date = new Date(`${entry.at}T00:00:00.000Z`);
				if (!Number.isFinite(date.getTime()) || day(date) !== entry.at) return empty();
			}
		}
		return value as unknown as SlowStore;
	} catch { return empty(); }
}

/** Persist the advisory state atomically and privately without disrupting a tool call. */
export function saveSlowStore(file: string, store: SlowStore): void {
	let temporary = '';
	let owned = false;
	try {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		const fd = openSync(temporary, 'wx', 0o600);
		owned = true;
		try { writeFileSync(fd, JSON.stringify(store)); } finally { closeSync(fd); }
		renameSync(temporary, file);
	} catch { if (owned) { try { rmSync(temporary, { force: true }); } catch { /* advisory only */ } } }
}

/** Locate the shared per-agent memory without depending on the current project. */
export function slowStoreFile(agentDir: string): string { return join(agentDir, 'state', 'slow-commands.json'); }
