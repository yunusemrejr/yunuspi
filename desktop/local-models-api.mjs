// Local and self-hosted inference servers in Settings, main-process side. The harness's own
// lib decides what a valid server is and what its model list says, loaded as it is, so Settings
// and /local-models never disagree. A server is asked only when a picker or the Local models tab
// opens, or on Test or Refresh. Only the `start` op, answering a click on Start, launches a server;
// nothing here loads or downloads a model. Free of Electron for node --test.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OPS = new Set(['list', 'probe', 'test', 'add', 'remove', 'auto', 'saveKey', 'installs', 'start']);
/** The two programs the harness detects on this computer, by the kind it speaks to. */
const INSTALLED_PROGRAMS = { lmstudio: 'LM Studio', ollama: 'Ollama' };
const MAX_MODEL_IDS = 64;
const INSTALL_PROBE_MS = 2_000;
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
/** A field of the add form: absent counts as empty, a non-string or an over-long one is refused, never cut short. */
function within(value, max, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max) throw Error(`${label} is too long or not text.`);
  return value;
}

/** A hash of only the `localModels` block of settings.json, so a model list cached for other servers is never reused. */
export function localModelsSignature(agentDir) {
  let block;
  try { block = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'))?.localModels; } catch { block = undefined; }
  return createHash('sha256').update(JSON.stringify(block ?? null)).digest('hex');
}

/** The ids of a form's "Model ids" field: comma or line separated, trimmed, each once. */
function modelIdsOf(value) {
  const ids = [...new Set(within(value, 8192, 'The model ids').split(/[\n,]+/).map(id => id.trim()).filter(Boolean))];
  if (ids.length > MAX_MODEL_IDS) throw Error(`Up to ${MAX_MODEL_IDS} model ids can be listed.`);
  return ids;
}

/**
 * `libDirs` are the places the harness's lib folder can be: the first holding local-models.ts wins
 * (the installed agent folder, then a source checkout). With none, it rejects, so Settings says so.
 */
export async function loadLocalModelsLib(libDirs) {
  const dir = libDirs.find(candidate => fs.existsSync(path.join(candidate, 'local-models.ts')));
  if (!dir) throw Error('The harness local model files were not found. Reinstall YunusPi.');
  return import(pathToFileURL(path.join(dir, 'local-models.ts')).href);
}

/** The probe as the renderer needs it: no model objects with settings in them, no keys. */
const shapeProbe = probe => ({
  ok: probe.ok,
  absent: probe.absent === true,
  refused: probe.refused === true,
  error: probe.error ?? '',
  notes: probe.notes,
  models: probe.models.map(({ id, contextWindow, tooSmall }) => ({ id, contextWindow, tooSmall })),
});

/**
 * `agentDir` holds settings.json and models.json. `settingsManager()` resolves a global SettingsManager;
 * `readKey(id)` and `saveKey(id, key)` go through auth.json; `reservedIds()` resolves the provider ids
 * a server may not take. Resolves to `handle(input)`, which runs one op (see OPS) after checking its input.
 */
export function createLocalModelsApi({ libDirs, agentDir, settingsManager, readKey, saveKey, reservedIds }) {
  let lib;
  const load = async () => (lib ??= await loadLocalModelsLib(libDirs));

  const read = async () => {
    const { loadLocalConfig, readLocalServers, localEndpoints } = await load();
    const config = loadLocalConfig(agentDir);
    // A stored login under a server's own id (its key) does not make the id another provider's.
    const reserved = new Set(await reservedIds());
    const own = config.settings?.localModels?.servers;
    for (const entry of Array.isArray(own) ? own : []) if (typeof entry?.id === 'string') reserved.delete(entry.id);
    // The servers found on this computer listen where their own settings say (LM Studio's port file, OLLAMA_HOST).
    const found = readLocalServers(config.settings, config.modelsJson, { reservedIds: reserved, ...(localEndpoints ? { endpoints: localEndpoints() } : {}) });
    return { config, ...found, reserved, issues: [...config.issues, ...found.issues] };
  };
  const block = config => (config.settings?.localModels && typeof config.settings.localModels === 'object' && !Array.isArray(config.settings.localModels) ? { ...config.settings.localModels } : {});

  // The writer reports storage failures instead of throwing; the file is read back so a change
  // that did not land is never shown as saved.
  const write = async next => {
    const manager = await settingsManager();
    if (typeof manager.setLocalModels !== 'function') throw Error('This YunusPi core cannot save local server settings. Run yunuspi update.');
    manager.drainErrors?.();
    manager.setLocalModels(next);
    await manager.flush();
    const failures = manager.drainErrors?.() ?? [];
    const saved = (await settingsManager()).getGlobalSettings().localModels;
    if (failures.length || JSON.stringify(saved) !== JSON.stringify(next)) throw Error('The local server settings could not be saved. Check that the harness settings file is writable.');
  };

  /** The server a draft describes, checked by the harness's own validator; `taken` are the ids already configured. */
  const draftServer = async (input, taken) => {
    const { validateLocalServer, suggestLocalServerId, readLocalServers, LOCAL_KINDS } = await load();
    const draft = input && typeof input.draft === 'object' && input.draft ? input.draft : {};
    const kind = text(draft.kind, 20);
    if (!LOCAL_KINDS.includes(kind)) throw Error('Choose the kind of server.');
    const baseUrl = within(draft.baseUrl, 2048, 'The address').trim();
    const name = within(draft.name, 80, 'The name').trim();
    const context = within(draft.contextWindow, 12, 'The context length').trim();
    if (context && !/^\d+$/.test(context)) throw Error('The context length must be a whole number of tokens.');
    const { reserved } = await read();
    const models = modelIdsOf(draft.models);
    const id = suggestLocalServerId(kind, baseUrl, new Set([...taken, ...reserved]));
    const checked = validateLocalServer(
      { id, kind, baseUrl, ...(name ? { name } : {}), ...(context ? { contextWindow: Number(context) } : {}), ...(models.length ? { models } : {}) },
      { reservedIds: reserved, takenIds: taken },
    );
    if (!checked.ok) throw Error(checked.error);
    const [server] = readLocalServers({ localModels: { autoDetect: false, servers: [checked.server] } }, {}, { reservedIds: reserved }).servers;
    if (!server) throw Error('The server could not be set up from these values.');
    return { setting: checked.server, server, key: within(draft.key, 8192, 'The API key').trim() };
  };

  const ask = async (server, apiKey, timeoutMs = 15_000) => {
    const { probeLocalServer, loopbackBase } = await load();
    if (process.env.PI_OFFLINE === '1' && !loopbackBase(server.apiBase)) {
      return { ok: false, absent: false, refused: false, error: 'Offline mode is on (PI_OFFLINE=1). Servers on other computers are not asked.', notes: [], models: [] };
    }
    return shapeProbe(await probeLocalServer(server, { apiKey: apiKey || undefined, signal: AbortSignal.timeout(timeoutMs) }));
  };

  const idOf = value => {
    const id = text(value, 64);
    if (!id) throw Error('Choose a server.');
    return id;
  };

  return async function handle(input) {
    const op = input?.op;
    if (!OPS.has(op)) throw Error('Unknown local models request.');
    if (op === 'list') {
      const { servers, issues, autoDetect } = await read();
      return {
        off: process.env.PI_LOCAL_MODELS === 'off',
        autoDetect,
        issues: issues.map(issue => (issue.id ? `${issue.id}: ${issue.message}` : issue.message)),
        servers: await Promise.all(servers.map(async server => ({
          id: server.id, name: server.name, kind: server.kind, baseUrl: server.baseUrl, implicit: server.implicit,
          enabled: server.enabled, contextWindow: server.contextWindow ?? null, keySaved: Boolean(await readKey(server.id)),
        }))),
      };
    }
    if (op === 'installs') {
      if (process.env.PI_LOCAL_MODELS === 'off') return [];
      const { detectLocalInstalls } = await load();
      if (typeof detectLocalInstalls !== 'function') throw Error('This YunusPi cannot look for LM Studio or Ollama. Run yunuspi update.');
      // Running means the program's own server answered within 2 s (a server that wants a key still answers).
      const running = async install => {
        try {
          const { server } = await draftServer({ draft: { kind: install.kind, baseUrl: install.baseUrl } }, new Set());
          const probe = await ask(server, undefined, INSTALL_PROBE_MS);
          return probe.ok || probe.refused;
        } catch { return false; }
      };
      const found = (await detectLocalInstalls()).filter(install => Object.hasOwn(INSTALLED_PROGRAMS, install?.kind));
      return Promise.all(found.map(async install => ({
        kind: install.kind, name: INSTALLED_PROGRAMS[install.kind], installed: install.installed === true, running: await running(install),
        baseUrl: text(install.baseUrl, 2048), modelCount: Array.isArray(install.models) ? install.models.length : 0,
        startHint: text(install.startHint, 400), canStart: install.canStart === true,
      })));
    }
    if (op === 'start') {
      const kind = text(input.kind, 20);
      if (!Object.hasOwn(INSTALLED_PROGRAMS, kind)) throw Error('Choose LM Studio or Ollama.');
      if (process.env.PI_LOCAL_MODELS === 'off') throw Error('Local models are turned off by PI_LOCAL_MODELS=off.');
      const { startLocalServer } = await load();
      if (typeof startLocalServer !== 'function') throw Error('This YunusPi cannot start LM Studio or Ollama. Run yunuspi update.');
      const answer = await startLocalServer(kind);
      return { ok: answer?.ok === true, message: text(answer?.message, 1000) };
    }
    if (op === 'probe') {
      const id = idOf(input.id);
      const server = (await read()).servers.find(candidate => candidate.id === id);
      if (!server) throw Error('That server is no longer in the list.');
      return ask(server, await readKey(id));
    }
    if (op === 'test') {
      const { server, key } = await draftServer(input, new Set());
      return ask(server, key);
    }
    if (op === 'add') {
      const current = await read();
      const { MAX_SERVERS } = await load();
      const next = block(current.config);
      const existing = Array.isArray(next.servers) ? next.servers : [];
      if (existing.length >= MAX_SERVERS) throw Error(`Up to ${MAX_SERVERS} servers can be configured. Remove one first.`);
      const taken = new Set(existing.flatMap(entry => (entry && typeof entry.id === 'string' ? [entry.id] : [])));
      const { setting, key } = await draftServer(input, taken);
      await write({ ...next, servers: [...existing, setting] });
      if (key) {
        try { await saveKey(setting.id, key); }
        catch (error) { throw Error(`The server was added, but its key could not be saved: ${error?.message ?? error}`); }
      }
      return { id: setting.id };
    }
    if (op === 'remove') {
      const id = idOf(input.id);
      const next = block((await read()).config);
      const listed = Array.isArray(next.servers) ? next.servers : [];
      const kept = listed.filter(entry => !(entry && entry.id === id));
      if (kept.length === listed.length) throw Error('That server is not one you added. The two detected ones are turned off with the switch above.');
      await write({ ...next, servers: kept });
      return {};
    }
    if (op === 'auto') {
      if (typeof input.on !== 'boolean') throw Error('Choose on or off.');
      await write({ ...block((await read()).config), autoDetect: input.on });
      return {};
    }
    // saveKey: the key of a server that exists, stored where every provider key is, never in settings.json.
    const id = idOf(input.id);
    const key = text(input.key, 8192).trim();
    if (!key) throw Error('Enter an API key.');
    if (!(await read()).servers.some(server => server.id === id)) throw Error('That server is no longer in the list.');
    await saveKey(id, key);
    return {};
  };
}
