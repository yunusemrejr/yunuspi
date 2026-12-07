/** Taste notebook: what is strong and what is tired in each design field right
 * now, with the date that judgment was last checked.
 *
 * One entry exists per fixed field, so the file stays small. A judgment is only
 * accepted for exemplars the session actually opened: `record` takes the set of
 * opened URLs and refuses a citation that is not in it. URLs are normalized to
 * the http(s) host and path, so a query string or fragment cannot make two
 * citations look like different pages.
 *
 * `read` reports staleness against the injected clock: a field with no entry,
 * or one checked more than 30 days ago, is stale. A malformed or oversized file
 * is treated as an empty notebook and reported as a warning, never as an error,
 * so a stale file can be repaired by recording over it. Writes go to a private
 * temporary file in the same directory and are renamed into place atomically.
 *
 * The file path and the clock are injected; nothing here reads the home folder.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TASTE_NOTEBOOK_VERSION = 1;
/** The whole JSON file is capped; it is a cache, not an archive. */
export const TASTE_NOTEBOOK_MAX_BYTES = 200 * 1024;
/** Longest accepted string in strong, tired, exemplar what, source or URL. */
export const TASTE_MAX_CHARS = 240;
/** An entry older than this many days is stale. */
export const TASTE_STALE_DAYS = 30;

export const TASTE_LIMITS = Object.freeze({
  strong: Object.freeze({ min: 1, max: 10 }),
  tired: Object.freeze({ min: 0, max: 10 }),
  exemplars: Object.freeze({ min: 2, max: 8 }),
  sources: Object.freeze({ min: 3, max: 12 }),
});

/** The fixed fields, in reporting order. */
export const TASTE_FIELDS = [
  'web-marketing',
  'product-ui',
  'data-dashboards',
  'mobile-app',
  'brand-identity',
  'illustration-icons',
  'motion-video',
  '3d-spatial',
  'presentations-documents',
  'typography',
  'color',
  'sound-music',
  'copy-voice',
  'games',
] as const;
export type TasteField = (typeof TASTE_FIELDS)[number];

/** One page the judgment points at, and what it demonstrates. */
export type TasteExemplar = { url: string; what: string };

/** What is stored for one field: the checked date and the judgment itself. */
export type TasteStoredEntry = {
  /** Calendar date of the last check, UTC, YYYY-MM-DD. */
  checked: string;
  strong: string[];
  tired: string[];
  exemplars: TasteExemplar[];
  sources: string[];
};

/** What a caller passes to `record`. */
export type TasteInput = {
  field: TasteField;
  strong: string[];
  tired: string[];
  exemplars: TasteExemplar[];
  sources: string[];
};

/** One field as `read` reports it, stale or not. */
export type TasteFieldState = {
  field: TasteField;
  checked: string | null;
  ageDays: number | null;
  stale: boolean;
  strong: string[];
  tired: string[];
  exemplars: TasteExemplar[];
  sources: string[];
};

export type TasteReading = {
  /** One entry per requested field, in request order (or fixed order when omitted). */
  fields: TasteFieldState[];
  /** Problems found while loading the file; the affected data is treated as empty. */
  warnings: string[];
};

export type TasteRecordResult = {
  entry: TasteFieldState;
  /** Problems the previous file had; recording replaced it with valid JSON. */
  warnings: string[];
};

export type TasteNotebookErrorCode = 'invalid_input' | 'not_opened' | 'too_large' | 'unreadable' | 'write_failed';

export class TasteNotebookError extends Error {
  code: TasteNotebookErrorCode;
  constructor(code: TasteNotebookErrorCode, message: string) {
    super(message);
    this.name = 'TasteNotebookError';
    this.code = code;
  }
}

export type TasteNotebook = {
  readonly file: string;
  /** Report the requested fields (all of them when omitted). Malformed input data is a warning, not an error. */
  read(fields?: readonly string[]): TasteReading;
  /** Validate and store one field's judgment. Every exemplar URL must be in `opened`. */
  record(input: unknown, opened: Set<string>): TasteRecordResult;
};

const INPUT_FIELDS = ['field', 'strong', 'tired', 'exemplars', 'sources'] as const;
const STORED_FIELDS = ['checked', 'strong', 'tired', 'exemplars', 'sources'] as const;
const EXEMPLAR_FIELDS = ['url', 'what'] as const;
const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// Stored prose is one line of text.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FIELD_LIST = TASTE_FIELDS.join(', ');

const invalid = (message: string) => new TasteNotebookError('invalid_input', message);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const sameFields = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));

function parseField(value: unknown): TasteField {
  if (typeof value !== 'string' || !(TASTE_FIELDS as readonly string[]).includes(value)) {
    throw invalid(`unknown field ${JSON.stringify(value)}; fields are: ${FIELD_LIST}`);
  }
  return value as TasteField;
}

function parseText(value: unknown, label: string): string {
  if (typeof value !== 'string') throw invalid(`${label} must be a string`);
  const text = value.trim();
  if (!text) throw invalid(`${label} must not be empty`);
  if (text.length > TASTE_MAX_CHARS) throw invalid(`${label} must be at most ${TASTE_MAX_CHARS} characters`);
  if (CONTROL_CHARS.test(text)) throw invalid(`${label} must not contain control characters`);
  return text;
}

/** The one canonical form of a web address in taste evidence: no query, fragment or trailing slash. */
export function canonicalWebUrl(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '') || '/'}`;
}

function parseUrl(value: unknown, label: string): string {
  if (typeof value !== 'string') throw invalid(`${label} must be a string URL`);
  const raw = value.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(`${label} must be an absolute URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid(`${label} must use http or https`);
  if (url.username || url.password) throw invalid(`${label} must not contain credentials`);
  const normalized = canonicalWebUrl(url);
  if (normalized.length > TASTE_MAX_CHARS) throw invalid(`${label} must be at most ${TASTE_MAX_CHARS} characters after normalization`);
  return normalized;
}

/** Validate a web address (http or https, no credentials) and return its canonical form. */
export function normalizeTasteUrl(value: unknown): string {
  return parseUrl(value, 'url');
}

function parseTextList(value: unknown, label: string, min: number, max: number): string[] {
  if (!Array.isArray(value)) throw invalid(`${label} must be an array of strings`);
  if (value.length < min || value.length > max) throw invalid(`${label} must have ${min} to ${max} items (got ${value.length})`);
  return value.map((item, index) => parseText(item, `${label}[${index}]`));
}

function parseExemplars(value: unknown): TasteExemplar[] {
  const { min, max } = TASTE_LIMITS.exemplars;
  if (!Array.isArray(value)) throw invalid('exemplars must be an array of {url, what}');
  if (value.length < min || value.length > max) throw invalid(`exemplars must have ${min} to ${max} items (got ${value.length})`);
  return value.map((item, index) => {
    const label = `exemplars[${index}]`;
    if (!isRecord(item) || !sameFields(item, EXEMPLAR_FIELDS)) throw invalid(`${label} must have exactly the fields url, what`);
    return { url: parseUrl(item.url, `${label}.url`), what: parseText(item.what, `${label}.what`) };
  });
}

function parseSources(value: unknown): string[] {
  const { min, max } = TASTE_LIMITS.sources;
  if (!Array.isArray(value)) throw invalid('sources must be an array of URLs');
  if (value.length < min || value.length > max) throw invalid(`sources must have ${min} to ${max} items (got ${value.length})`);
  return value.map((item, index) => parseUrl(item, `sources[${index}]`));
}

function parseChecked(value: unknown): string {
  if (typeof value !== 'string' || !DAY.test(value)) throw invalid('checked must be a YYYY-MM-DD date');
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) throw invalid(`checked ${value} is not a real calendar date`);
  return value;
}

function parseStoredEntry(value: unknown): TasteStoredEntry {
  if (!isRecord(value) || !sameFields(value, STORED_FIELDS)) throw invalid(`entry must have exactly the fields ${STORED_FIELDS.join(', ')}`);
  return {
    checked: parseChecked(value.checked),
    strong: parseTextList(value.strong, 'strong', TASTE_LIMITS.strong.min, TASTE_LIMITS.strong.max),
    tired: parseTextList(value.tired, 'tired', TASTE_LIMITS.tired.min, TASTE_LIMITS.tired.max),
    exemplars: parseExemplars(value.exemplars),
    sources: parseSources(value.sources),
  };
}

function parseInput(value: unknown): TasteInput {
  if (!isRecord(value) || !sameFields(value, INPUT_FIELDS)) throw invalid(`entry must have exactly the fields ${INPUT_FIELDS.join(', ')}`);
  return {
    field: parseField(value.field),
    strong: parseTextList(value.strong, 'strong', TASTE_LIMITS.strong.min, TASTE_LIMITS.strong.max),
    tired: parseTextList(value.tired, 'tired', TASTE_LIMITS.tired.min, TASTE_LIMITS.tired.max),
    exemplars: parseExemplars(value.exemplars),
    sources: parseSources(value.sources),
  };
}

/** Normalize both members of the opened set and the raw strings it may hold. */
function normalizeOpened(opened: Set<string>): Set<string> {
  const urls = new Set<string>();
  for (const value of opened) {
    if (typeof value !== 'string') continue;
    urls.add(value.trim());
    try {
      urls.add(normalizeTasteUrl(value));
    } catch {
      // Not a web URL: no exemplar can cite it.
    }
  }
  return urls;
}

const dayIndex = (date: Date): number => {
  const time = date.getTime();
  if (!Number.isFinite(time)) throw invalid('clock returned an invalid Date');
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
};
const isoDay = (index: number): string => new Date(index * DAY_MS).toISOString().slice(0, 10);

function fieldState(field: TasteField, entry: TasteStoredEntry | undefined, today: number): TasteFieldState {
  if (!entry) return { field, checked: null, ageDays: null, stale: true, strong: [], tired: [], exemplars: [], sources: [] };
  const ageDays = today - Math.floor(Date.parse(`${entry.checked}T00:00:00.000Z`) / DAY_MS);
  return { field, checked: entry.checked, ageDays, stale: ageDays > TASTE_STALE_DAYS, strong: entry.strong, tired: entry.tired, exemplars: entry.exemplars, sources: entry.sources };
}

function selectFields(fields: unknown): TasteField[] {
  if (fields === undefined) return [...TASTE_FIELDS];
  if (!Array.isArray(fields)) throw invalid(`fields must be an array of field names; fields are: ${FIELD_LIST}`);
  const selected: TasteField[] = [];
  for (const value of fields) {
    const field = parseField(value);
    if (!selected.includes(field)) selected.push(field);
  }
  return selected;
}

type Loaded = { entries: Map<TasteField, TasteStoredEntry>; warnings: string[] };

/** Read the file; anything malformed comes back as an empty notebook plus a warning. */
function load(file: string): Loaded {
  const entries = new Map<TasteField, TasteStoredEntry>();
  const warnings: string[] = [];
  let text: string;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { entries, warnings: [`${file} is not a regular file; treated as an empty notebook`] };
    if (stat.size > TASTE_NOTEBOOK_MAX_BYTES) return { entries, warnings: [`${file} is ${stat.size} bytes, over the ${TASTE_NOTEBOOK_MAX_BYTES}-byte limit; treated as an empty notebook`] };
    const buffer = Buffer.alloc(TASTE_NOTEBOOK_MAX_BYTES + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = fs.readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > TASTE_NOTEBOOK_MAX_BYTES) return { entries, warnings: [`${file} is over the ${TASTE_NOTEBOOK_MAX_BYTES}-byte limit; treated as an empty notebook`] };
    text = buffer.subarray(0, count).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries, warnings };
    throw new TasteNotebookError('unreadable', `cannot read taste notebook ${file}: ${messageOf(error)}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { entries, warnings: [`${file} is not valid JSON; treated as an empty notebook`] };
  }
  if (!isRecord(parsed) || parsed.version !== TASTE_NOTEBOOK_VERSION || !isRecord(parsed.fields)) {
    return { entries, warnings: [`${file} must hold {"version": ${TASTE_NOTEBOOK_VERSION}, "fields": {}}; treated as an empty notebook`] };
  }
  for (const [key, raw] of Object.entries(parsed.fields)) {
    if (!(TASTE_FIELDS as readonly string[]).includes(key)) {
      warnings.push(`unknown field ${JSON.stringify(key)} was ignored`);
      continue;
    }
    try {
      entries.set(key as TasteField, parseStoredEntry(raw));
    } catch (error) {
      warnings.push(`field ${JSON.stringify(key)}: ${messageOf(error)}; entry ignored`);
    }
  }
  return { entries, warnings };
}

function serialize(entries: Map<TasteField, TasteStoredEntry>): string {
  const fields: Record<string, TasteStoredEntry> = {};
  for (const field of TASTE_FIELDS) {
    const entry = entries.get(field);
    if (entry) fields[field] = entry;
  }
  return `${JSON.stringify({ version: TASTE_NOTEBOOK_VERSION, fields }, null, 2)}\n`;
}

/** Write to a private temporary file in the same directory, flush it, then rename it over the notebook. */
function writeAtomic(file: string, body: string) {
  const dir = path.dirname(file);
  const temporary = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw new TasteNotebookError('write_failed', `cannot write taste notebook ${file}: ${messageOf(error)}`);
  }
}

/** Notebook bound to one file. `now` supplies the check date (UTC calendar day). */
export function createTasteNotebook(options: { file: string; now?: () => Date }): TasteNotebook {
  if (!isRecord(options)) throw invalid('createTasteNotebook requires { file, now? }');
  const { file } = options;
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw invalid('taste notebook file must be an absolute path');
  const now = options.now ?? (() => new Date());
  if (typeof now !== 'function') throw invalid('now must be a function returning a Date');
  const clockDate = (): Date => {
    const date = now();
    if (!(date instanceof Date)) throw invalid('now must return a Date');
    return date;
  };

  return {
    file,
    read(fields) {
      const selected = selectFields(fields);
      const loaded = load(file);
      const today = dayIndex(clockDate());
      return { fields: selected.map(field => fieldState(field, loaded.entries.get(field), today)), warnings: loaded.warnings };
    },
    record(input, opened) {
      if (!(opened instanceof Set)) throw invalid('record requires the Set of URLs opened in this session as its second argument');
      const payload = parseInput(input);
      const openedUrls = normalizeOpened(opened);
      const openedSources = new Set(payload.sources.filter(url => openedUrls.has(url)));
      if (openedSources.size < 3) {
        const missing = payload.sources.filter(url => !openedUrls.has(url));
        throw new TasteNotebookError('not_opened', `Open at least three distinct sources before recording; not opened: ${missing.join(', ') || '(no additional distinct sources)'}`);
      }
      for (const exemplar of payload.exemplars) {
        if (!openedUrls.has(exemplar.url)) {
          throw new TasteNotebookError('not_opened', `exemplar url ${exemplar.url} was not opened in this session; open the page before citing it`);
        }
      }
      const today = dayIndex(clockDate());
      const entry: TasteStoredEntry = {
        checked: isoDay(today),
        strong: payload.strong,
        tired: payload.tired,
        exemplars: payload.exemplars,
        sources: payload.sources,
      };
      const loaded = load(file);
      loaded.entries.set(payload.field, entry);
      const body = serialize(loaded.entries);
      const bytes = Buffer.byteLength(body);
      if (bytes > TASTE_NOTEBOOK_MAX_BYTES) {
        throw new TasteNotebookError('too_large', `the notebook would be ${bytes} bytes, over the ${TASTE_NOTEBOOK_MAX_BYTES}-byte limit; shorten the entry (nothing was written)`);
      }
      writeAtomic(file, body);
      return { entry: fieldState(payload.field, entry, today), warnings: loaded.warnings };
    },
  };
}
