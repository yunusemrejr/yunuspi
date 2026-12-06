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
const entryOf = model => ({ provider: model.provider, id: model.id, ...(typeof model.name === 'string' && model.name ? { name: model.name } : {}), ...(model.cost ? { cost: model.cost } : {}), ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}) });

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

export function createModelChoices({ prefs, settings, listModels, cacheFile, modelsJsonPath, currentModelOf, emit, upstreamCatalog }) {
  // prefs = the core's model-preferences.js namespace; settings() -> SettingsManager.
  // upstreamCatalog.list(modelId, savedSlugs) -> { upstreams, upstreamDetails, error? }; never rejects for network problems.
  let cache = null, refreshing = null;

  function readDiskCache() {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      return Array.isArray(parsed.models) ? parsed.models.filter(m => m && typeof m.id === 'string' && typeof m.provider === 'string') : null;
    } catch { return null; }
  }
  function writeDiskCache(models) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeJson(cacheFile, JSON.stringify({ models }));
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
    const entries = prefs.buildChoiceEntries(models, { modelProviders, openrouterUpstream: { ...pinned, ...openrouterUpstream }, upstreamsFor: id => [...new Set([openrouterUpstream[id], pinned[id]].filter(Boolean))] });
    const autoPlan = selectAutoTeamPlan(models);
    entries.unshift({ provider: 'auto', id: 'auto', name: autoPlan.main ? `Auto → ${autoPlan.main.provider}/${autoPlan.main.id}` : 'Auto (cost-efficient)', providers: ['auto'] });
    return { models: entries, autoPlan, current: sessionId ? await currentModelOf(sessionId) : null, stale };
  }
  function remember(models) { const slim = models.map(entryOf); cache = slim; writeDiskCache(slim); return slim; }
  async function refresh() {
    if (!refreshing) {
      refreshing = listModels().then(remember).finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  return {
    // Serves the cache at once and refreshes behind it; only a cold start waits for the list.
    async choices(input) {
      const sessionId = typeof input?.id === 'string' ? input.id : null;
      cache ??= readDiskCache();
      if (cache) {
        refresh().then(async models => { const { stale, ...fresh } = await build(models, false, sessionId); emit({ type: 'modelChoices', ...fresh }); }).catch(() => {});
        return build(cache, true, sessionId);
      }
      return build(await refresh(), false, sessionId);
    },
    // After the catalogs were fetched again: `listed` is the list of the runtime that fetched them,
    // taken as it is (never read again from another runtime that may know less), and the picker
    // gets it. `added` is what the last list the picker held did not have; null when there was no
    // earlier list to compare with.
    async reload(input, listed) {
      const sessionId = typeof input?.id === 'string' ? input.id : null;
      // A list already being read began before the new catalogs were saved: it is what the picker held.
      await refreshing?.catch(() => {});
      const before = cache ?? readDiskCache();
      const models = remember(listed);
      emit({ type: 'modelChoices', ...(await build(models, false, sessionId)) });
      const known = before && new Set(before.map(m => `${m.provider}/${m.id}`));
      return { total: models.length, added: known ? models.filter(m => !known.has(`${m.provider}/${m.id}`)).map(({ provider, id, name }) => ({ provider, id, ...(name ? { name } : {}) })) : null };
    },
    async setProvider(input) {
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
    current: async input => currentModelOf(text(input?.id, 80)),
  };
}
