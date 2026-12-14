// Main-process side of the provider / upstream picker (contract: modelChoices,
// setModelProvider, setModelUpstream, currentModel). Kept free of Electron so
// the handlers run under node --test.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { selectAutoTeamPlan } from '../core/coding-agent/src/core/auto-model.js';
import { renameReplacing } from '../core/coding-agent/src/utils/platform-fs.js';

const text = (value, max) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('Invalid input.');
  return value.trim();
};
const isLoopback = baseUrl => { try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname); } catch { return false; } };
const entryOf = model => ({ provider: model.provider, id: model.id, ...(typeof model.name === 'string' && model.name ? { name: model.name } : {}), ...(model.cost ? { cost: model.cost } : {}), ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}), ...(isLoopback(model.baseUrl) ? { local: true } : {}) });

const ROUTERS = new Set(['openrouter', 'vercel-ai-gateway', 'cloudflare-ai-gateway', 'orcarouter']);
const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'llama-cpp', 'local']);
/** What a provider's account is: a subscription login (OAuth), a router, a local model, or a pay-per-token API key. */
export function providerKind(provider, { oauth = new Set(), local = false } = {}) {
  if (provider === 'auto') return 'auto';
  if (oauth.has(provider)) return 'subscription';
  if (ROUTERS.has(provider)) return 'router';
  return local || LOCAL_PROVIDERS.has(provider) ? 'local' : 'api';
}
/** What the picker shows about one route (a provider's listing of a model): its kind, catalog prices and context window. */
function routeFacts(model, kind) {
  const cost = model?.cost && typeof model.cost === 'object' ? Object.fromEntries(['input', 'output', 'cacheRead', 'missing'].filter(key => key in model.cost).map(key => [key, model.cost[key]])) : null;
  return { kind, ...(cost ? { cost } : {}), ...(Number.isFinite(model?.contextWindow) ? { contextWindow: model.contextWindow } : {}) };
}

function writeJson(file, contents) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, contents, { mode: 0o600 });
    renameReplacing(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

export function createModelChoices({ prefs, settings, listModels, catalogSignature = () => undefined, accountSignature = catalogSignature, cacheFile, modelsJsonPath, currentModelOf, emit, upstreamCatalog, oauthProviders = async () => new Set(), modelSpeeds }) {
  // prefs = the core's model-preferences.js namespace; settings() -> SettingsManager.
  // upstreamCatalog.list(modelId, savedSlugs) -> { upstreams, upstreamDetails, error? }; never rejects for network problems.
  let cache = null, refreshing = null, signature = catalogSignature();
  function invalidateChangedCatalog() {
    const current = catalogSignature();
    if (current !== signature) {
      signature = current;
      cache = null;
      refreshing = null;
    }
  }

  function readDiskCache() {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed.signature !== signature) return null;
      return Array.isArray(parsed.models) ? parsed.models.filter(m => m && typeof m.id === 'string' && typeof m.provider === 'string') : null;
    } catch { return null; }
  }
  function writeDiskCache(models) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeJson(cacheFile, JSON.stringify({ models, signature }));
    } catch { /* the cache only speeds the next start */ }
  }
  function readModelsJson() {
    try { return JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return {}; throw Error('models.json is not valid JSON; fix it before changing the upstream.'); }
  }
  function writeModelsJson(json) {
    writeJson(modelsJsonPath, JSON.stringify(json, null, 2));
  }
  async function build(models, stale, sessionId) {
    const manager = await settings();
    const modelProviders = manager.getModelProviders(), openrouterUpstream = manager.getOpenrouterUpstreams();
    // Pins made with /provider order|only before this setting existed still show.
    const overrides = readModelsJson().providers?.openrouter?.modelOverrides ?? {};
    const pinned = {};
    for (const [id, override] of Object.entries(overrides)) { const slug = prefs.upstreamOfRouting(override?.compat?.openRouterRouting); if (slug) pinned[id] = slug; }
    const oauth = await oauthProviders().catch(() => new Set());
    const listed = new Map(models.map(m => [`${m.provider}/${m.id.toLowerCase()}`, m]));
    const entries = prefs.buildChoiceEntries(models, { modelProviders, openrouterUpstream: { ...pinned, ...openrouterUpstream }, upstreamsFor: id => [...new Set([openrouterUpstream[id], pinned[id]].filter(Boolean))] });
    for (const entry of entries) {
      entry.routes = Object.fromEntries(entry.providers.map(provider => {
        const model = listed.get(`${provider}/${entry.id.toLowerCase()}`);
        return [provider, routeFacts(model, providerKind(provider, { oauth, local: model?.local === true }))];
      }));
    }
    const autoPlan = selectAutoTeamPlan(models);
    entries.unshift({ provider: 'auto', id: 'auto', name: autoPlan.main ? `Auto → ${autoPlan.main.provider}/${autoPlan.main.id}` : 'Auto (cost-efficient)', providers: ['auto'], routes: { auto: { kind: 'auto' } } });
    return { models: entries, autoPlan, current: sessionId ? await currentModelOf(sessionId) : null, stale };
  }
  function remember(models) { const slim = models.map(entryOf); cache = slim; writeDiskCache(slim); return slim; }
  async function refresh() {
    if (!refreshing) {
      const started = signature, account = accountSignature();
      const request = listModels().then(models => {
        if (account !== accountSignature()) throw Error("Login changed while listing models. Reopen the picker.");
        if (started !== catalogSignature()) return models.map(entryOf);
        return remember(models);
      }).finally(() => { if (refreshing === request) refreshing = null; });
      refreshing = request;
    }
    return refreshing;
  }

  return {
    // Serves the cache at once and refreshes behind it; only a cold start waits for the list.
    async choices(input) {
      const sessionId = typeof input?.id === 'string' ? input.id : null;
      invalidateChangedCatalog();
      const account = accountSignature();
      cache ??= readDiskCache();
      if (cache) {
        const started = signature;
        refresh().then(async models => {
          const { stale, ...fresh } = await build(models, false, sessionId);
          if (started === catalogSignature() && cache === models) emit({ type: 'modelChoices', ...fresh });
        }).catch(() => {});
      }
      const result = cache ? await build(cache, true, sessionId) : await build(await refresh(), false, sessionId);
      if (account !== accountSignature()) throw Error("Login changed while listing models. Reopen the picker.");
      return result;
    },
    // After the catalogs were fetched again: `listed` is the list of the runtime that fetched them,
    // taken as it is (never read again from another runtime that may know less), and the picker
    // gets it. `added` is what the last list the picker held did not have; null when there was no
    // earlier list to compare with.
    async reload(input, listed) {
      const sessionId = typeof input?.id === 'string' ? input.id : null;
      // A list already being read began before the new catalogs were saved: it is what the picker held.
      const account = accountSignature();
      await refreshing?.catch(() => {});
      if (account !== accountSignature()) throw Error("Login changed while refreshing models. Reopen the picker.");
      const before = cache ?? readDiskCache();
      invalidateChangedCatalog();
      const models = remember(listed);
      const result = await build(models, false, sessionId);
      if (account !== accountSignature()) throw Error("Login changed while refreshing models. Reopen the picker.");
      emit({ type: 'modelChoices', ...result });
      const known = before && new Set(before.map(m => `${m.provider}/${m.id}`));
      return { total: models.length, added: known ? models.filter(m => !known.has(`${m.provider}/${m.id}`)).map(({ provider, id, name }) => ({ provider, id, ...(name ? { name } : {}) })) : null };
    },
    async setProvider(input) {
      invalidateChangedCatalog();
      const modelId = text(input?.modelId, 240), manager = await settings();
      if (input.provider === null) {
        manager.setModelProviderChoice(modelId, null);
      } else {
        const chosen = prefs.validateProviderChoice(cache ?? await refresh(), modelId, text(input.provider, 120));
        manager.setModelProviderChoice(chosen.modelId, chosen.provider);
        input = { ...input, modelId: chosen.modelId };
      }
      const modelProviders = manager.getModelProviders();
      return { modelId: input.modelId, preferred: modelProviders[input.modelId] ?? null, modelProviders };
    },
    async setUpstream(input) {
      invalidateChangedCatalog();
      const modelId = text(input?.modelId, 240), manager = await settings();
      let id = modelId, slug = null;
      if (input.upstream !== null) {
        const checked = prefs.validateUpstreamChoice(cache ?? await refresh(), modelId, text(input.upstream, 80));
        id = checked.modelId; slug = checked.upstream;
      }
      // models.json carries the routing the OpenRouter request reads; settings keep the choice.
      const written = await prefs.writeUpstreamPin({ modelId: id, upstream: slug, readModelsJson, writeModelsJson, settings: manager });
      return { modelId: id, upstream: slug, openrouterUpstream: manager.getOpenrouterUpstreams(), foreignRoutingKept: written.foreignRoutingKept };
    },
    // The OpenRouter endpoints for a model, with the saved and pinned slugs marked by the caller.
    async upstreams(input) {
      invalidateChangedCatalog();
      if (!upstreamCatalog) throw Error('Upstream listing is unavailable.');
      const modelId = text(input?.modelId, 240);
      const models = cache ?? await refresh();
      const served = models.find(m => m.provider === 'openrouter' && m.id.toLowerCase() === modelId.toLowerCase());
      if (!served) throw Error(`Model "${modelId}" is not served by OpenRouter.`);
      const refusal = prefs.routeRefusal('openrouter', served.id);
      if (refusal) throw Error(`Provider "openrouter" refused for "${served.id}": ${refusal}.`);
      const id = served.id;
      const manager = await settings();
      const savedSlugs = [...new Set([manager.getOpenrouterUpstreams()[id], prefs.pinnedUpstreamOf(readModelsJson(), id)].filter(Boolean))];
      return { modelId: id, ...(await upstreamCatalog.list(id, savedSlugs)) };
    },
    // What the picker adds once it is drawn: speed and cache use measured on this machine per route, and the
    // OpenRouter upstream speeds already cached per model. No request leaves the machine for it.
    async facts() {
      invalidateChangedCatalog();
      const measured = modelSpeeds ? await modelSpeeds.get().catch(() => null) : null;
      const ids = (cache ?? readDiskCache() ?? []).filter(m => m.provider === 'openrouter').map(m => m.id);
      const upstreams = {};
      for (const [id, details] of Object.entries(upstreamCatalog?.peek?.(ids) ?? {})) {
        const speeds = Object.fromEntries(Object.entries(details).filter(([, d]) => Number.isFinite(d?.tokensPerSecond)).map(([slug, d]) => [slug, { tokensPerSecond: d.tokensPerSecond, ...(Number.isFinite(d.firstTokenMs) ? { firstTokenMs: d.firstTokenMs } : {}) }]));
        if (Object.keys(speeds).length) upstreams[id] = speeds;
      }
      return { measured: measured?.routes ?? {}, upstreams };
    },
    current: async input => currentModelOf(text(input?.id, 80)),
  };
}
