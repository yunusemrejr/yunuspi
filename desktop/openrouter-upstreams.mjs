// OpenRouter upstream prices and speed, cached with stale fallback on refresh failure.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameReplacing } from '../core/coding-agent/src/utils/platform-fs.js';

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/i;
const LISTING_BASE = 'https://openrouter.ai/api/v1/models';
const CACHE_FILE = 'openrouter-upstreams.json';
const MESSAGES = {
  network: 'Could not reach OpenRouter for the upstream list.',
  timeout: 'OpenRouter did not answer the upstream list in time.',
  bad: 'OpenRouter sent an upstream list that could not be read.',
};

class ListingError extends Error {}

// OpenRouter prices are USD per token strings; the picker shows USD per 1M tokens.
function perMillion(value) {
  const n = Number(value);
  return typeof value === 'string' && Number.isFinite(n) && n >= 0 ? Number((n * 1e6).toPrecision(6)) : undefined;
}

// One slug per provider: the first path segment of an endpoint tag ("deepinfra/fp4/flex" -> "deepinfra").
// A base slug is what `provider.only` accepts and matches every endpoint of that provider.
// Several endpoints of one provider keep the cheapest one's details.
function parseListing(json) {
  const endpoints = json?.data?.endpoints;
  if (!Array.isArray(endpoints)) throw new ListingError(MESSAGES.bad);
  const bySlug = new Map();
  const tiered = new Map();
  for (const endpoint of endpoints) {
    if (typeof endpoint?.tag !== 'string') continue;
    const slug = endpoint.tag.split('/')[0].toLowerCase();
    if (!SLUG.test(slug)) continue;
    const details = {
      name: typeof endpoint.provider_name === 'string' && endpoint.provider_name.trim() ? endpoint.provider_name.trim() : undefined,
      promptPrice: perMillion(endpoint.pricing?.prompt),
      completionPrice: perMillion(endpoint.pricing?.completion),
      cacheReadPrice: perMillion(endpoint.pricing?.input_cache_read),
      implicitCaching: typeof endpoint.supports_implicit_caching === 'boolean' ? endpoint.supports_implicit_caching : undefined,
      context: Number.isFinite(endpoint.context_length) && endpoint.context_length > 0 ? endpoint.context_length : undefined,
      quantization: typeof endpoint.quantization === 'string' && endpoint.quantization && endpoint.quantization !== 'unknown' ? endpoint.quantization : undefined,
      tokensPerSecond: Number.isFinite(endpoint.throughput_last_30m?.p50) && endpoint.throughput_last_30m.p50 >= 0 ? Math.round(endpoint.throughput_last_30m.p50) : undefined,
      firstTokenMs: Number.isFinite(endpoint.latency_last_30m?.p50) && endpoint.latency_last_30m.p50 >= 0 ? endpoint.latency_last_30m.p50 : undefined,
    };
    const kept = Object.fromEntries(Object.entries(details).filter(([, v]) => v !== undefined));
    const previous = bySlug.get(slug);
    const isTiered = Boolean(endpoint.service_tier);
    const keptPrice = kept.promptPrice ?? Infinity, previousPrice = previous?.promptPrice ?? Infinity;
    if (!previous || (tiered.get(slug) && !isTiered) || (tiered.get(slug) === isTiered && keptPrice < previousPrice)) {
      bySlug.set(slug, kept);
      tiered.set(slug, isTiered);
    }
  }
  const upstreams = [...bySlug.keys()].sort((a, b) => {
    const da = bySlug.get(a), db = bySlug.get(b);
    const pa = da.promptPrice ?? Infinity, pb = db.promptPrice ?? Infinity;
    if (pa !== pb) return pa < pb ? -1 : 1;
    return (da.name ?? a).localeCompare(db.name ?? b) || a.localeCompare(b);
  });
  return { upstreams, upstreamDetails: Object.fromEntries(bySlug) };
}

function readCache(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function validEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && Number.isFinite(entry.at)
    && Array.isArray(entry.upstreams) && entry.upstreams.every(slug => typeof slug === 'string' && SLUG.test(slug))
    && Boolean(entry.upstreamDetails) && typeof entry.upstreamDetails === 'object' && !Array.isArray(entry.upstreamDetails);
}

function writeCache(file, key, entry) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const all = readCache(file);
    all[key] = entry;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    renameReplacing(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function normalizeSaved(savedSlugs) {
  if (!Array.isArray(savedSlugs)) return [];
  return [...new Set(savedSlugs.filter(slug => typeof slug === 'string' && SLUG.test(slug)).map(slug => slug.toLowerCase()))];
}

function answer(modelId, entry, saved, error) {
  const listed = entry.upstreams;
  const result = {
    modelId,
    upstreams: [...listed, ...saved.filter(slug => !listed.includes(slug))],
    upstreamDetails: entry.upstreamDetails,
  };
  if (error) result.error = error;
  return result;
}

export function createUpstreamCatalog({ cacheDir, fetchImpl = globalThis.fetch, apiKey = async () => undefined, now = Date.now, ttlMs = 600_000, timeoutMs = 8000 }) {
  const file = path.join(cacheDir, CACHE_FILE);
  const inflight = new Map();

  async function fetchListing(modelId, credential) {
    const [author, slug] = modelId.split('/');
    const url = `${LISTING_BASE}/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/endpoints`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
      let authorized = Boolean(credential);
      try {
        const request = key => fetchImpl(url, { headers: { accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, signal: controller.signal, redirect: 'error' });
        response = await request(credential);
        if (credential && (response.status === 401 || response.status === 403)) {
          authorized = false;
          response = await request(undefined);
        }
      } catch (error) {
        throw new ListingError(error?.name === 'AbortError' ? MESSAGES.timeout : MESSAGES.network);
      }
      if (!response.ok) throw new ListingError(`OpenRouter answered with status ${response.status} for this model.`);
      let json;
      try {
        json = await response.json();
      } catch (error) {
        throw new ListingError(error?.name === 'AbortError' ? MESSAGES.timeout : MESSAGES.bad);
      }
      return { at: now(), speedChecked: authorized, ...parseListing(json) };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    // What the cache already holds for these models (stale entries included), without any request:
    // { [modelId]: upstreamDetails } for the models that were looked up before.
    peek(modelIds) {
      const all = readCache(file), found = {};
      for (const id of Array.isArray(modelIds) ? modelIds : []) {
        const stored = typeof id === 'string' ? all[id.toLowerCase()] : null;
        if (validEntry(stored)) found[id] = stored.upstreamDetails;
      }
      return found;
    },
    // Called on demand only (the picker asks for one model at a time). Never rejects for network trouble.
    async list(modelId, savedSlugs = []) {
      if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) throw Error('Invalid model id.');
      const saved = normalizeSaved(savedSlugs);
      const key = modelId.toLowerCase();
      const stored = readCache(file)[key];
      const cached = validEntry(stored) ? stored : null;
      let resolved;
      try { resolved = await apiKey(); } catch {
        const error = 'Could not read OpenRouter credentials.';
        return cached ? answer(modelId, cached, saved, error) : { modelId, upstreams: saved, upstreamDetails: {}, error };
      }
      const credential = typeof resolved === 'string' && resolved.trim() ? resolved.trim() : undefined;
      if (cached && now() - cached.at < ttlMs && (!credential || cached.speedChecked === true)) return { ...answer(modelId, cached, saved), hasApiKey: Boolean(credential) };

      let request = inflight.get(key);
      if (!request) {
        request = fetchListing(modelId, credential)
          .then(entry => { writeCache(file, key, entry); return entry; })
          .finally(() => inflight.delete(key));
        inflight.set(key, request);
      }
      try {
        return { ...answer(modelId, await request, saved), hasApiKey: Boolean(credential) };
      } catch (error) {
        if (!(error instanceof ListingError)) throw error;
        if (cached) return { ...answer(modelId, cached, saved, error.message), hasApiKey: Boolean(credential) };
        return { modelId, upstreams: saved, upstreamDetails: {}, error: error.message, hasApiKey: Boolean(credential) };
      }
    },
  };
}
