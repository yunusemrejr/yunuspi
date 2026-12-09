#!/usr/bin/env node
// Find, inspect and read academic papers from arXiv, OpenAlex, Semantic Scholar (with a key) and
// Hugging Face papers. Node 22+, no dependencies; `node papers.mjs --help` lists the commands.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const USER_AGENT = 'yunuspi-papers/1';
const TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 10_000;
const ARXIV_GAP_MS = 3_000;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const MAX_REFS_LOOKED_UP = 200;
const OPENALEX_BATCH = 50;
const MIN_TITLE_KEY = 15; // shorter normalized titles are too generic to identify a paper
const TITLE_WIDTH = 120;
const VENUE_WIDTH = 40;
const OA_SELECT = 'id,doi,ids,title,publication_year,cited_by_count,referenced_works_count,authorships,primary_location,best_oa_location';
const S2_FIELDS = 'title,year,authors,venue,citationCount,referenceCount,externalIds,openAccessPdf,abstract';

class UsageError extends Error {}

class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

// ---------- identifiers ----------

const ARXIV_DOI_PREFIX = '10.48550/arxiv.';
const ARXIV_ID = /^((?:\d{4}\.\d{4,5})|(?:[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7}))(?:v\d+)?$/i;

function canonicalArxiv(id) {
  return id.replace(/^([a-z-]+)(?:\.([a-z]{2}))?/i, (_, archive, area) => archive.toLowerCase() + (area ? `.${area.toUpperCase()}` : ''));
}

// Returns { kind: 'arxiv' | 'doi' | 'openalex' | 's2', id } with versions, prefixes and URL forms removed, or null.
export function normalizeId(input) {
  const raw = String(input ?? '').trim();
  const arxivUrl = /^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?(?:[?#].*)?$/i.exec(raw);
  const arxiv = ARXIV_ID.exec(arxivUrl ? arxivUrl[1] : raw.replace(/^arxiv:\s*/i, ''));
  if (arxiv) return { kind: 'arxiv', id: canonicalArxiv(arxiv[1]) };
  const doi = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?(10\.\d{4,9}\/\S+)$/i.exec(raw);
  if (doi) {
    const lower = doi[1].replace(/[.,;]+$/, '').toLowerCase();
    const arxivDoi = lower.startsWith(ARXIV_DOI_PREFIX) ? ARXIV_ID.exec(lower.slice(ARXIV_DOI_PREFIX.length)) : null;
    return arxivDoi ? { kind: 'arxiv', id: canonicalArxiv(arxivDoi[1]) } : { kind: 'doi', id: lower };
  }
  const openalex = /^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?)?(W\d+)\/?$/i.exec(raw);
  if (openalex) return { kind: 'openalex', id: openalex[1].toUpperCase() };
  const s2 = /^(?:https?:\/\/(?:www\.)?semanticscholar\.org\/paper\/(?:[^/]+\/)?)?([0-9a-f]{40})$/i.exec(raw);
  if (s2) return { kind: 's2', id: s2[1].toLowerCase() };
  return null;
}

function requireId(input) {
  const id = normalizeId(input);
  if (!id) throw new UsageError(`expected an arXiv id (2410.03456, arxiv:2410.03456 or an arxiv.org/abs URL), a DOI, an OpenAlex W id or a Semantic Scholar id, got "${input ?? ''}"`);
  return id;
}

function doiFields(text) {
  const id = text ? normalizeId(text) : null;
  if (id?.kind === 'doi') return { doi: id.id };
  if (id?.kind === 'arxiv') return { arxiv: id.id };
  return {};
}

// ---------- records ----------

function makeRecord(fields) {
  return {
    title: '', authors: [], year: null, venue: null, category: null, cites: null, refs: null,
    pdf: null, abstract: '', arxiv: null, doi: null, openalex: null, s2: null, rank: 0, sources: [],
    ...fields,
  };
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (whole, hex, dec, name) => {
    if (name) return named[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function xmlText(xml, name) {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return match ? decodeEntities(match[1]).replace(/\s+/g, ' ').trim() : '';
}

export function parseArxivAtom(xml) {
  return (xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? []).map((entry, rank) => {
    const id = normalizeId(xmlText(entry, 'id'));
    if (id?.kind !== 'arxiv') throw new Error(`arXiv API error: ${xmlText(entry, 'summary') || xmlText(entry, 'title')}`);
    return makeRecord({
      arxiv: id.id,
      title: xmlText(entry, 'title'),
      authors: [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map(m => decodeEntities(m[1]).replace(/\s+/g, ' ').trim()),
      year: Number(xmlText(entry, 'published').slice(0, 4)) || null,
      venue: xmlText(entry, 'arxiv:journal_ref') || null,
      category: /<arxiv:primary_category[^>]*\bterm="([^"]+)"/.exec(entry)?.[1] ?? null,
      abstract: xmlText(entry, 'summary'),
      pdf: `https://arxiv.org/pdf/${id.id}`,
      ...doiFields(xmlText(entry, 'arxiv:doi')),
      rank,
      sources: ['arxiv'],
    });
  });
}

export function rebuildAbstract(index) {
  if (!index || typeof index !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const position of positions) if (Number.isInteger(position) && position >= 0 && position < 100_000) words[position] = word;
  }
  return words.filter(word => word !== undefined).join(' ');
}

function arxivFromLocations(work) {
  const fromIds = normalizeId(work.ids?.arxiv);
  if (fromIds?.kind === 'arxiv') return fromIds.id;
  for (const location of [work.primary_location, work.best_oa_location, ...(work.locations ?? [])]) {
    for (const url of [location?.landing_page_url, location?.pdf_url]) {
      const id = typeof url === 'string' && /arxiv\.org\/(?:abs|pdf)\//i.test(url) ? normalizeId(url) : null;
      if (id?.kind === 'arxiv') return id.id;
    }
  }
  return null;
}

export function openAlexWorkToRecord(work, rank = 0) {
  return makeRecord({
    openalex: String(work.id ?? '').split('/').pop() || null,
    title: work.title ?? work.display_name ?? '',
    authors: (work.authorships ?? []).map(a => a.author?.display_name).filter(Boolean),
    year: work.publication_year ?? null,
    venue: work.primary_location?.source?.display_name ?? null,
    cites: work.cited_by_count ?? null,
    refs: work.referenced_works_count ?? null,
    pdf: work.best_oa_location?.pdf_url ?? work.primary_location?.pdf_url ?? null,
    abstract: rebuildAbstract(work.abstract_inverted_index),
    ...doiFields(work.doi ?? work.ids?.doi),
    arxiv: arxivFromLocations(work),
    rank,
    sources: ['openalex'],
  });
}

export function s2PaperToRecord(paper, rank = 0) {
  const external = paper.externalIds ?? {};
  return makeRecord({
    s2: paper.paperId ?? null,
    title: paper.title ?? '',
    authors: (paper.authors ?? []).map(a => a.name).filter(Boolean),
    year: paper.year ?? null,
    venue: paper.venue || null,
    cites: paper.citationCount ?? null,
    refs: paper.referenceCount ?? null,
    pdf: paper.openAccessPdf?.url || null,
    abstract: paper.abstract ?? '',
    ...doiFields(external.DOI),
    arxiv: external.ArXiv ? normalizeId(external.ArXiv)?.id ?? null : null,
    rank,
    sources: ['s2'],
  });
}

const titleKey = title => title.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');

function recordKeys(record) {
  const title = titleKey(record.title);
  return [record.arxiv && `arxiv:${record.arxiv}`, record.doi && `doi:${record.doi}`, title.length >= MIN_TITLE_KEY && `title:${title}`].filter(Boolean);
}

const lowest = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
const highest = (a, b) => (a == null ? b : b == null ? a : Math.max(a, b));

function mergeInto(base, other) {
  for (const key of ['title', 'venue', 'category', 'pdf', 'abstract', 'arxiv', 'doi', 'openalex', 's2']) base[key] ||= other[key];
  if (!base.authors.length) base.authors = [...other.authors];
  base.year = lowest(base.year, other.year);
  base.cites = highest(base.cites, other.cites);
  base.refs = highest(base.refs, other.refs);
  base.rank = Math.min(base.rank, other.rank);
  base.sources = [...new Set([...base.sources, ...other.sources])];
}

// Merges records that share an arXiv id, a DOI or an identical title; the first record wins ties.
export function dedupeRecords(records) {
  const merged = [];
  const byKey = new Map();
  for (const record of records) {
    let target = recordKeys(record).map(key => byKey.get(key)).find(match => match && !(match.arxiv && record.arxiv && match.arxiv !== record.arxiv));
    if (target) mergeInto(target, record);
    else {
      target = { ...record, authors: [...record.authors], sources: [...record.sources] };
      merged.push(target);
    }
    for (const key of recordKeys(target)) byKey.set(key, target);
  }
  return merged;
}

const byRelevance = (a, b) => a.rank - b.rank || (b.cites ?? -1) - (a.cites ?? -1);

// ---------- formatting ----------

function clip(text, width) {
  const chars = [...text];
  return chars.length > width ? `${chars.slice(0, width - 1).join('').trimEnd()}…` : text;
}

function idList(record) {
  return [record.arxiv && `arxiv:${record.arxiv}`, record.doi && `doi:${record.doi}`, record.openalex, record.s2 && `s2:${record.s2}`].filter(Boolean);
}

// year · title · first author et al. · venue · cites N · ids · open-access pdf
export function formatRecord(record) {
  const author = record.authors.length ? `${record.authors[0]}${record.authors.length > 1 ? ' et al.' : ''}` : 'unknown authors';
  const venue = record.venue ?? (record.arxiv ? (record.category ? `arXiv ${record.category}` : 'arXiv') : null);
  return [
    record.year ?? 'n.d.',
    clip(record.title || '(untitled)', TITLE_WIDTH),
    author,
    venue && clip(venue, VENUE_WIDTH),
    record.cites != null && `cites ${record.cites}`,
    idList(record).join(' '),
    record.pdf !== `https://arxiv.org/pdf/${record.arxiv}` && record.pdf,
  ].filter(Boolean).join(' · ');
}

export function formatPaper(record, code = null) {
  const authors = record.authors.length > 8
    ? `${record.authors.slice(0, 8).join(', ')} +${record.authors.length - 8} more`
    : record.authors.join(', ');
  const facts = [record.year, record.venue, record.cites != null && `cites ${record.cites}`, record.refs != null && `refs ${record.refs}`];
  return [
    record.title || '(untitled)',
    authors && `authors: ${authors}`,
    facts.filter(Boolean).join(' · '),
    `ids: ${idList(record).join(' ')}`,
    record.pdf && `pdf: ${record.pdf}`,
    code && `code: ${code.repo}${code.stars != null ? ` (${code.stars} stars)` : ''}`,
    record.abstract && `\n${record.abstract}`,
  ].filter(Boolean).join('\n');
}

// ---------- full-text outline ----------

const SECTION_NAME = new RegExp(
  '^(?:abstract|introduction|related works?|background|preliminaries|methods?|methodology|approach|experiments?|experimental setup'
  + '|results|evaluation|ablations?(?: stud(?:y|ies))?|discussion|limitations|conclusions?|acknowledge?ments|references|bibliography)'
  + '(?:\\s+(?:and|&)\\s+[\\w-]+(?:\\s+[\\w-]+)?)?\\s*:?$'
  + '|^appendi(?:x|ces)(?:\\s+[a-z0-9])?(?:\\s*[:\\u2013\\u2014-]\\s*[\\w ,&-]+)?$',
  'i',
);
const HEADING_PREFIX = /^(?:\d{1,2}(?:\.\d{1,2})*|[IVX]{1,5}|[A-H])\.?\s+/;
const NUMBERED = /^((?:[1-9]|1\d|20)(?:\.\d{1,2}){0,2}|[A-H](?:\.\d{1,2}){1,2})\.?\s+(\S.*)$/;
const ROMAN_CAPS = /^[IVX]{1,5}\.\s+[A-Z][A-Z &,-]{2,60}$/;
const MATH = /[=<>≤≥∈∑∫±×≈→∼]/;
const NUMBER_TOKEN = /^[+-]?\d[\d.,]*%?$/;
const FILLER = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'for', 'to', 'with', 'via', 'vs', 'by', 'from', 'at', 'as', 'is', 'are']);

// A heading title is short, starts with a capital, has few plain lowercase words and is not a table row or a formula.
function looksLikeTitle(text) {
  const words = text.split(' ');
  if (!/^[A-Z]/.test(text) || /[[\]]/.test(text) || words.length > 8 || (words.length === 1 && text.length < 4)) return false;
  const numbers = words.filter(word => NUMBER_TOKEN.test(word));
  if (numbers.length > 1 || NUMBER_TOKEN.test(words.at(-1)) || words.some(word => /^[B-HJ-Z]$/.test(word))) return false;
  return words.filter(word => /^[a-z]/.test(word) && !FILLER.has(word)).length <= 2;
}

function isHeading(line) {
  if (line.length < 3 || line.length > 80 || /[.,;]$/.test(line) || MATH.test(line)) return false;
  const body = line.replace(HEADING_PREFIX, '');
  if (/^[A-Z]/.test(body) && SECTION_NAME.test(body)) return true;
  const numbered = NUMBERED.exec(line);
  return numbered ? looksLikeTitle(numbered[2]) : ROMAN_CAPS.test(line);
}

// Small-caps headings extract as "I NTRODUCTION" and "STATE - OF - THE -A RT"; join them back.
const unsplitSmallCaps = line => line.replace(/\b([A-Z]) (?=[A-Z]{2,}\b)/g, '$1').replace(/(?<=[A-Z]) ?- ?(?=[A-Z])/g, '-');

const BARE_NUMBER = /^(?:[1-9](?:\.\d){0,2}|[A-H](?:\.\d){1,2})$/;
const CAPS_TITLE = /^[A-Z][A-Z &,-]{3,60}$/;

// Section headings of extracted paper text with 1-based line numbers. Some templates extract the section
// number on a line of its own, followed by a blank line and the title; those are joined ("1" + "INTRODUCTION")
// when the title is all capitals or a known section name, which keeps table cells out.
export function detectOutline(text) {
  const lines = text.split('\n');
  const clean = index => unsplitSmallCaps(lines[index].replace(/\s+/g, ' ').trim());
  const outline = [];
  for (let index = 0; index < lines.length; index++) {
    const line = clean(index);
    if (BARE_NUMBER.test(line)) {
      let next = index + 1;
      while (next < lines.length && next <= index + 2 && !clean(next)) next++;
      const title = next < lines.length && !lines[next].startsWith('\f') ? clean(next) : '';
      if (CAPS_TITLE.test(title) || (/^[A-Z]/.test(title) && SECTION_NAME.test(title))) {
        const joined = `${line} ${title}`;
        outline.push({ line: index + 1, heading: joined });
        index = next;
      }
    } else if (isHeading(line)) outline.push({ line: index + 1, heading: line });
  }
  return outline;
}

export function safeFileName(name, maxLength = 80) {
  const cleaned = String(name)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.{2,}/g, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^[\s._]+|[\s._]+$/g, '')
    .slice(0, maxLength)
    .replace(/[\s._]+$/, '');
  if (!cleaned) return 'paper';
  return /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) ? `_${cleaned}` : cleaned;
}

// ---------- network ----------

function retryDelayMs(response, attempt) {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(ms)) return ms <= MAX_RETRY_AFTER_MS ? Math.max(ms, 0) : null;
  }
  return 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
}

// fetch with a timeout and bounded retries on network errors, 429 and 5xx; `gate` runs before every attempt.
async function http(url, { headers = {}, timeoutMs = TIMEOUT_MS, retries = MAX_RETRIES, gate } = {}) {
  for (let attempt = 0; ; attempt++) {
    await gate?.();
    let response;
    try {
      response = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (attempt < retries) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(error.name === 'TimeoutError' ? `timed out after ${timeoutMs / 1000} s` : `network error (${error.cause?.code ?? error.message})`);
    }
    if (response.ok) return response;
    await response.body?.cancel();
    const delay = response.status === 429 || response.status >= 500 ? retryDelayMs(response, attempt) : null;
    if (attempt >= retries || delay === null) throw new HttpError(response.status);
    await sleep(delay);
  }
}

async function getJson(url, options) {
  const response = await http(url, { ...options, headers: { Accept: 'application/json', ...options?.headers } });
  try {
    return await response.json();
  } catch {
    throw new Error(`expected JSON, got ${response.headers.get('content-type') ?? 'an unknown content type'}`);
  }
}

async function withLabel(label, work) {
  try {
    return await work();
  } catch (error) {
    error.message = `${label} failed: ${error.message}`;
    throw error;
  }
}

let lastArxivCall = 0;
async function arxivGate() {
  const wait = lastArxivCall + ARXIV_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastArxivCall = Date.now();
}

async function arxivQuery(params) {
  const url = `https://export.arxiv.org/api/query?${new URLSearchParams(params)}`;
  return parseArxivAtom(await (await http(url, { gate: arxivGate, headers: { Accept: 'application/atom+xml' } })).text());
}

function arxivSearchQuery(query, since) {
  const terms = [...query.matchAll(/"([^"]+)"|(\S+)/g)]
    .map(([, phrase, word]) => (phrase ? `all:"${phrase.replace(/"/g, '')}"` : `all:${word.replace(/[^\p{L}\p{N}_.-]/gu, '')}`))
    .filter(term => term !== 'all:');
  if (since) terms.push(`submittedDate:[${since}01010000 TO 999912312359]`);
  return terms.join(' AND ');
}

const searchArxiv = (query, since, limit) =>
  arxivQuery({ search_query: arxivSearchQuery(query, since), start: '0', max_results: String(limit), sortBy: 'relevance' });

async function openAlexGet(pathname, params) {
  const url = new URL(`https://api.openalex.org${pathname}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (process.env.OPENALEX_API_KEY) url.searchParams.set('api_key', process.env.OPENALEX_API_KEY);
  if (process.env.OPENALEX_MAILTO) url.searchParams.set('mailto', process.env.OPENALEX_MAILTO);
  try {
    return await getJson(url);
  } catch (error) {
    if (error.status === 429 && !process.env.OPENALEX_API_KEY) error.message += ' (the keyless daily budget is shared per IP; set OPENALEX_API_KEY for a free key)';
    throw error;
  }
}

function openAlexIdent(id) {
  if (id.kind === 'openalex') return id.id;
  const doi = id.kind === 'arxiv' ? `10.48550/arXiv.${id.id}` : id.id;
  return `doi:${doi.split('/').map(encodeURIComponent).join('/')}`;
}

async function searchOpenAlex(query, since, limit) {
  const params = { search: query, 'per-page': String(limit), select: OA_SELECT };
  if (since) params.filter = `from_publication_date:${since}-01-01`;
  const page = await openAlexGet('/works', params);
  return page.results.map(openAlexWorkToRecord);
}

const s2Key = () => process.env.S2_API_KEY;

function s2Get(pathname, params) {
  return getJson(`https://api.semanticscholar.org/graph/v1${pathname}?${new URLSearchParams({ ...params, fields: S2_FIELDS })}`, { headers: { 'x-api-key': s2Key() } });
}

async function searchS2(query, since, limit) {
  const params = { query, limit: String(limit) };
  if (since) params.year = `${since}-`;
  const page = await s2Get('/paper/search', params);
  return (page.data ?? []).map(s2PaperToRecord);
}

async function fetchCode(arxivId) {
  try {
    const paper = await getJson(`https://huggingface.co/api/papers/${arxivId}`, { retries: 0 });
    return paper.githubRepo ? { repo: paper.githubRepo, stars: paper.githubStars ?? null } : null;
  } catch {
    return null; // most papers have no Hugging Face page (404); a code link is a bonus, never an error
  }
}

// ---------- commands ----------

const print = (json, data, text) => console.log(json ? JSON.stringify(data) : text);

function parseLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_LIMIT) throw new UsageError(`--limit expects an integer from 1 to ${MAX_LIMIT}, got "${value}"`);
  return Number(value);
}

function parseSince(value) {
  if (value === undefined) return null;
  if (!/^\d{4}$/.test(value) || Number(value) < 1900) throw new UsageError(`--since expects a four-digit year such as 2023, got "${value}"`);
  return value;
}

async function searchCommand(args, values) {
  const query = args.join(' ').trim();
  if (!query) throw new UsageError('search expects a query, e.g. search "diffusion transformer caching"');
  const limit = parseLimit(values.limit);
  const since = parseSince(values.since);
  const source = values.source ?? 'default';
  if (!['default', 'arxiv', 'openalex', 's2', 'all'].includes(source)) throw new UsageError(`--source expects arxiv, openalex, s2 or all, got "${source}"`);
  const names = { default: ['arxiv', 'openalex', ...(s2Key() ? ['s2'] : [])], all: ['arxiv', 'openalex', 's2'] }[source] ?? [source];
  const searchers = { arxiv: searchArxiv, openalex: searchOpenAlex, s2: searchS2 };
  if (names.includes('s2') && !s2Key()) console.error('s2 skipped: no S2_API_KEY');
  const active = names.filter(name => name !== 's2' || s2Key());
  const settled = await Promise.allSettled(active.map(name => withLabel(name, () => searchers[name](query, since, limit))));
  const results = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') results.push(...outcome.value);
    else console.error(outcome.reason.message);
  }
  if (!settled.some(outcome => outcome.status === 'fulfilled')) return 1;
  const records = dedupeRecords(results).sort(byRelevance).slice(0, limit);
  print(values.json, records.map(({ abstract, ...rest }) => rest), records.map(formatRecord).join('\n') || `no results for "${query}"`);
  return 0;
}

async function paperCommand(args, values) {
  const id = requireId(args[0]);
  if (id.kind === 's2' && !s2Key()) throw new UsageError('Semantic Scholar ids need S2_API_KEY; pass an arXiv id, DOI or OpenAlex id instead');
  const jobs = id.kind === 's2'
    ? [withLabel('s2', async () => s2PaperToRecord(await s2Get(`/paper/${id.id}`, {})))]
    : [withLabel('openalex', async () => {
      const work = await openAlexGet(`/works/${openAlexIdent(id)}`, { select: `${OA_SELECT},abstract_inverted_index` });
      return openAlexWorkToRecord(work);
    })];
  if (id.kind === 'arxiv') jobs.push(withLabel('arxiv', async () => (await arxivQuery({ id_list: id.id, max_results: '1' }))[0]));
  const settled = await Promise.allSettled(jobs);
  const found = settled.filter(outcome => outcome.status === 'fulfilled' && outcome.value).map(outcome => outcome.value);
  for (const outcome of settled) if (outcome.status === 'rejected') console.error(outcome.reason.message);
  if (!found.length) return 1;
  const record = dedupeRecords(found)[0];
  record.arxiv ??= id.kind === 'arxiv' ? id.id : null;
  const code = record.arxiv ? await fetchCode(record.arxiv) : null;
  print(values.json, { ...record, code }, formatPaper(record, code));
  return 0;
}

async function citationsCommand(direction, args, values) {
  const id = requireId(args[0]);
  if (id.kind === 's2') throw new UsageError(`${direction} uses OpenAlex; pass an arXiv id, DOI or OpenAlex id`);
  const limit = parseLimit(values.limit);
  const select = direction === 'refs' ? 'id,title,referenced_works' : 'id,title,cited_by_count';
  const target = await withLabel('openalex lookup', () => openAlexGet(`/works/${openAlexIdent(id)}`, { select }));
  const workId = target.id.split('/').pop();
  let total;
  let works;
  if (direction === 'cites') {
    const page = await withLabel('openalex cites', () => openAlexGet('/works', { filter: `cites:${workId}`, sort: 'cited_by_count:desc', 'per-page': String(limit), select: OA_SELECT }));
    total = page.meta.count;
    works = page.results;
  } else {
    const referenced = (target.referenced_works ?? []).map(url => url.split('/').pop());
    total = referenced.length;
    if (total > MAX_REFS_LOOKED_UP) console.error(`refs: looking up the first ${MAX_REFS_LOOKED_UP} of ${total} references`);
    const ids = referenced.slice(0, MAX_REFS_LOOKED_UP);
    const batches = Array.from({ length: Math.ceil(ids.length / OPENALEX_BATCH) }, (_, i) => ids.slice(i * OPENALEX_BATCH, (i + 1) * OPENALEX_BATCH));
    const pages = await withLabel('openalex refs', () => Promise.all(batches.map(batch =>
      openAlexGet('/works', { filter: `openalex:${batch.join('|')}`, 'per-page': String(OPENALEX_BATCH), select: OA_SELECT }))));
    works = pages.flatMap(page => page.results).sort((a, b) => (b.cited_by_count ?? 0) - (a.cited_by_count ?? 0)).slice(0, limit);
  }
  const records = works.map(openAlexWorkToRecord);
  const noun = direction === 'cites' ? 'papers cite' : 'references in';
  print(values.json, { work: { openalex: workId, title: target.title }, total, results: records },
    [`${total} ${noun} "${clip(target.title ?? workId, TITLE_WIDTH)}" (${workId}); showing ${records.length}`, ...records.map(formatRecord)].join('\n'));
  return 0;
}

async function resolvePdfTarget(input) {
  const id = normalizeId(input);
  if (id?.kind === 'arxiv') return { url: `https://arxiv.org/pdf/${id.id}`, name: safeFileName(id.id) };
  if (id?.kind === 'doi' || id?.kind === 'openalex') {
    const work = await withLabel('openalex', () => openAlexGet(`/works/${openAlexIdent(id)}`, { select: OA_SELECT }));
    const record = openAlexWorkToRecord(work);
    if (record.arxiv) return { url: `https://arxiv.org/pdf/${record.arxiv}`, name: safeFileName(record.arxiv) };
    if (!record.pdf) throw new Error(`OpenAlex lists no open-access PDF for ${input}; pass a PDF URL instead`);
    return urlTarget(record.pdf);
  }
  if (id) throw new UsageError('read needs an arXiv id, a DOI, an OpenAlex id or an http(s) PDF URL; Semantic Scholar ids have no PDF link here');
  return urlTarget(input);
}

function urlTarget(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new UsageError(`read expects an arXiv id, DOI, OpenAlex id or http(s) PDF URL, got "${input ?? ''}"`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new UsageError(`read only fetches http(s) URLs, got ${url.protocol}`);
  const base = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '').replace(/\.pdf$/i, '');
  const hash = createHash('sha1').update(url.href).digest('hex').slice(0, 8);
  return { url: url.href, name: `${safeFileName(`${url.hostname}_${base}`, 60)}-${hash}` };
}

const looksLikePdf = bytes => bytes.subarray(0, 1024).includes('%PDF-');

async function downloadPdf(url) {
  const response = await withLabel('download', () => http(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS, headers: { Accept: 'application/pdf' } }));
  const type = response.headers.get('content-type') ?? 'an unknown content type';
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_PDF_BYTES) {
    await response.body.cancel();
    throw new Error(`expected a PDF of at most ${MAX_PDF_BYTES / 1024 / 1024} MB, content-length is ${declared} bytes`);
  }
  const chunks = [];
  let size = 0;
  let checked = false;
  for await (const chunk of response.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_PDF_BYTES) throw new Error(`expected a PDF of at most ${MAX_PDF_BYTES / 1024 / 1024} MB, download passed ${size} bytes`);
    if (!checked && size >= 1024) {
      checked = true;
      if (!looksLikePdf(Buffer.concat(chunks))) throw new Error(`expected a PDF, got ${type} without a %PDF header`);
    }
  }
  const bytes = Buffer.concat(chunks);
  if (!checked && !looksLikePdf(bytes)) throw new Error(`expected a PDF, got ${type} without a %PDF header`);
  return bytes;
}

function pageCount(pdfPath, text) {
  const info = spawnSync('pdfinfo', [pdfPath], { encoding: 'utf8', timeout: 30_000 });
  const pages = info.status === 0 ? /^Pages:\s+(\d+)/m.exec(info.stdout)?.[1] : null;
  return pages ? Number(pages) : (text.match(/\f/g) ?? []).length;
}

async function readCommand(args, values) {
  const target = await resolvePdfTarget(args[0]);
  const dir = path.resolve(values.out ?? path.join(tmpdir(), 'papers'));
  mkdirSync(dir, { recursive: true });
  const pdfPath = path.join(dir, `${target.name}.pdf`);
  writeFileSync(pdfPath, await downloadPdf(target.url));
  const textPath = path.join(dir, `${target.name}.txt`);
  const run = spawnSync('pdftotext', [pdfPath, textPath], { encoding: 'utf8', timeout: 120_000 });
  if (run.error?.code === 'ENOENT') {
    print(values.json, { pdf: pdfPath, text: null }, `pdf: ${pdfPath}\ntext extraction needs poppler-utils (pdftotext was not found); the PDF is kept at the path above`);
    return 0;
  }
  if (run.status !== 0) throw new Error(`pdftotext exited with ${run.status ?? run.error?.message}: ${(run.stderr ?? '').trim().slice(0, 300)}`);
  const text = readFileSync(textPath, 'utf8');
  const result = { pdf: pdfPath, text: textPath, pages: pageCount(pdfPath, text), words: text.split(/\s+/).filter(Boolean).length, outline: detectOutline(text) };
  print(values.json, result, [
    `text: ${result.text}`,
    `pdf: ${result.pdf}`,
    `pages: ${result.pages} · words: ${result.words}`,
    result.outline.length ? ['outline (line  heading):', ...result.outline.map(({ line, heading }) => `  ${line}\t${heading}`)].join('\n') : 'outline: no section headings detected; read the text from the top',
  ].join('\n'));
  return 0;
}

// ---------- CLI ----------

function usage() {
  return `Find, inspect and read academic papers (arXiv, OpenAlex, Semantic Scholar, Hugging Face).

  node papers.mjs search "<query>" [--source arxiv|openalex|s2|all] [--since YEAR] [--limit N]
  node papers.mjs paper <id>                     title, authors, abstract, citations, pdf, code link
  node papers.mjs cites <id> [--limit N]         papers citing it, most cited first (OpenAlex)
  node papers.mjs refs <id> [--limit N]          papers it cites, most cited first (OpenAlex)
  node papers.mjs read <id|pdf-url> [--out DIR]  download the PDF, extract text, print a section outline

<id> is an arXiv id (2410.03456, arxiv:2410.03456, arxiv.org/abs URL), a DOI, an OpenAlex W id or URL,
or a Semantic Scholar id (needs S2_API_KEY). --limit is 1-${MAX_LIMIT} (default ${DEFAULT_LIMIT}).
--json prints machine-readable output for any command. search lines read:
  year · title · first author · venue · cites N · ids · open-access pdf url (omitted when it is just the arXiv pdf)
read writes <DIR>/<name>.pdf and .txt (default DIR: ${path.join(tmpdir(), 'papers')}) and prints the page count, word count
and the section headings with line numbers, so only the needed sections have to be read.

Environment: OPENALEX_API_KEY and OPENALEX_MAILTO (optional, OpenAlex), S2_API_KEY (Semantic Scholar is skipped without it).`;
}

const COMMANDS = {
  search: searchCommand,
  paper: paperCommand,
  cites: (args, values) => citationsCommand('cites', args, values),
  refs: (args, values) => citationsCommand('refs', args, values),
  read: readCommand,
};

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { source: { type: 'string' }, since: { type: 'string' }, limit: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
    });
  } catch (error) {
    console.error(`papers: ${error.message}\n\n${usage()}`);
    return 2;
  }
  const [command, ...args] = parsed.positionals;
  if (parsed.values.help || !command) {
    console.log(usage());
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    console.error(`papers: unknown command "${command}"\n\n${usage()}`);
    return 2;
  }
  try {
    return await COMMANDS[command](args, parsed.values);
  } catch (error) {
    console.error(`papers: ${error.message}`);
    return error instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0);
    throw error;
  });
  process.exitCode = await main(process.argv.slice(2));
}
