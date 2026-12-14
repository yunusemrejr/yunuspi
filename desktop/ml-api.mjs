// Main-process ML settings API, independent of Electron.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const OPS = new Set(['list', 'toggle', 'setMode', 'setAll', 'reset']);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

export async function loadMlConfigLib(libDirs) {
  const dir = libDirs.find(candidate => fs.existsSync(path.join(candidate, 'ml', 'config.ts')));
  if (!dir) throw Error('The harness ML configuration files were not found. Reinstall YunusPi.');
  return import(pathToFileURL(path.join(dir, 'ml', 'config.ts')).href);
}

export function createMlApi({ libDirs, agentDir, settingsManager }) {
  let lib;
  const load = async () => (lib ??= await loadMlConfigLib(libDirs));
  const statePath = path.join(agentDir, 'state', 'ml-state.json');
  const readState = async (strict = false) => {
    try {
      const state = JSON.parse(await fs.promises.readFile(statePath, 'utf8'));
      if (!object(state)) throw Error('Invalid ML state');
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      if (strict) throw Error('The ML learning state could not be read; it was not reset.', { cause: error });
      return {};
    }
  };
  const list = async () => {
    const { ML_ALGORITHMS, normalizeMlSettings, isMlGloballyDisabled } = await load();
    const settings = normalizeMlSettings((await settingsManager()).getGlobalSettings().ml);
    const state = await readState();
    const algorithms = ML_ALGORITHMS.map(meta => ({
      id: meta.id, name: meta.name, shortName: meta.shortName, algorithm: meta.algorithm, summary: meta.summary,
      ...settings[meta.id], stats: object(state.algorithms?.[meta.id]) ? state.algorithms[meta.id] : {},
    }));
    const totals = object(state.totals) ? state.totals : {};
    const off = isMlGloballyDisabled();
    return { off, algorithms, totals: {
      enabledCount: off ? 0 : algorithms.filter(item => item.enabled === true).length,
      activeCount: off ? 0 : algorithms.filter(item => item.enabled === true && item.mode === 'active').length,
      shadowCount: off ? 0 : algorithms.filter(item => item.enabled === true && item.mode === 'shadow').length,
      totalCount: algorithms.length, totalDecisions: number(totals.totalDecisions),
      estimatedTokensSaved: number(totals.estimatedTokensSaved), avgLatencyMs: number(totals.avgLatencyMs),
      updatedAt: typeof totals.updatedAt === 'string' || typeof totals.updatedAt === 'number' ? totals.updatedAt : null,
    } };
  };
  const write = async next => {
    const manager = await settingsManager();
    if (typeof manager.setMl !== 'function') throw Error('This YunusPi core cannot save ML settings. Run yunuspi update.');
    manager.drainErrors?.();
    manager.setMl(next);
    await manager.flush();
    const failures = manager.drainErrors?.() ?? [];
    const saved = (await settingsManager()).getGlobalSettings().ml;
    if (failures.length || JSON.stringify(saved) !== JSON.stringify(next)) throw Error('The ML settings could not be saved. Check that the harness settings file is writable.');
  };
  return async function handle(input) {
    const op = input?.op;
    if (!OPS.has(op)) throw Error('Unknown ML settings request.');
    if (op === 'list') return list();
    const { isMlAlgorithmId, normalizeMlSettings, ML_ALGORITHM_IDS } = await load();
    if ((op === 'toggle' || op === 'setMode' || (op === 'reset' && input.id !== undefined)) && !isMlAlgorithmId(input.id)) throw Error('Choose an ML algorithm.');
    if ((op === 'toggle' || op === 'setAll') && typeof input.enabled !== 'boolean') throw Error('Choose on or off.');
    if (op === 'setMode' && input.mode !== 'active' && input.mode !== 'shadow') throw Error('Choose active or shadow mode.');
    if (op === 'reset') {
      const state = await readState(true);
      if (input.id === undefined) {
        state.algorithms = {};
        if (object(state.models)) state.models = {};
        state.totals = { totalDecisions: 0, estimatedTokensSaved: 0, avgLatencyMs: 0, p99LatencyMs: 0, updatedAt: new Date().toISOString() };
        for (const id of ML_ALGORITHM_IDS) delete state[id];
      } else {
        if (object(state.algorithms)) delete state.algorithms[input.id];
        if (object(state.models)) delete state.models[input.id];
        delete state[input.id];
        const entries = Object.values(object(state.algorithms) ? state.algorithms : {}).filter(object);
        const totalDecisions = entries.reduce((sum, item) => sum + number(item.totalDecisions), 0);
        const latencyEntries = entries.filter(item => typeof item.avgLatencyMs === 'number' && Number.isFinite(item.avgLatencyMs) && item.avgLatencyMs >= 0);
        const latencyWeight = latencyEntries.reduce((sum, item) => sum + number(item.totalDecisions), 0);
        state.totals = { ...(object(state.totals) ? state.totals : {}), totalDecisions,
          estimatedTokensSaved: entries.reduce((sum, item) => sum + number(item.estimatedTokensSaved), 0),
          avgLatencyMs: totalDecisions === 0 ? 0 : (latencyWeight ? latencyEntries.reduce((sum, item) => sum + item.avgLatencyMs * number(item.totalDecisions), 0) / latencyWeight : number(state.totals?.avgLatencyMs)),
          p99LatencyMs: totalDecisions === 0 ? 0 : number(state.totals?.p99LatencyMs),
          updatedAt: new Date().toISOString() };
      }
      await fs.promises.mkdir(path.dirname(statePath), { recursive: true });
      const temp = `${statePath}.${randomUUID()}.tmp`;
      try {
        await fs.promises.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        for (let attempt = 0; ; attempt++) {
          try { await fs.promises.rename(temp, statePath); break; }
          catch (error) {
            if (!['EPERM', 'EEXIST'].includes(error.code) || attempt === 4) throw error;
            await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
          }
        }
      } finally { await fs.promises.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      return list();
    }
    const next = normalizeMlSettings((await settingsManager()).getGlobalSettings().ml);
    if (op === 'setAll') for (const id of ML_ALGORITHM_IDS) next[id].enabled = input.enabled;
    else if (op === 'toggle') next[input.id].enabled = input.enabled;
    else next[input.id].mode = input.mode;
    await write(next);
    return list();
  };
}
