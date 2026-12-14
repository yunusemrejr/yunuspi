import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { refreshSummary } from '../desktop/renderer/catalog-refresh.mjs';
import { accountCatalogGuard, refreshWorkerCatalogs } from '../desktop/catalog-refresh.mjs';
import { createModelChoices } from '../desktop/model-choices.mjs';
import * as prefs from '../core/coding-agent/src/core/model-preferences.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the summary names the new models once, however many providers serve them', () => {
  const added = [{ provider: 'openrouter', id: 'v/new-a', name: 'New A' }, { provider: 'friendli', id: 'v/new-a', name: 'New A' }, { provider: 'deepinfra', id: 'v/new-b' }];
  assert.deepEqual(refreshSummary({ total: 400, added, errors: [] }), { text: '2 new models: New A, v/new-b.', tone: 'ok' });
  assert.equal(refreshSummary({ total: 9, added: [{ provider: 'p', id: 'solo' }] }).text, '1 new model: solo.');
});

test('the summary says when nothing is new, when there is nothing to compare, and cuts long lists', () => {
  assert.equal(refreshSummary({ total: 412, added: [] }).text, 'No new models (412 listed).');
  assert.equal(refreshSummary({ total: 1, added: null }).text, '1 model listed.');
  const many = Array.from({ length: 5 }, (_, i) => ({ provider: 'p', id: `m${i}` }));
  assert.equal(refreshSummary({ total: 5, added: many }).text, '5 new models: m0, m1, m2 and 2 more.');
});

test('a provider that failed or a pass that ran out of time turns the summary into a warning', () => {
  const failed = refreshSummary({ total: 10, added: [], errors: [{ provider: 'friendli', message: 'x' }, { provider: 'friendli', message: 'y' }, { provider: 'deepinfra', message: 'z' }] });
  assert.deepEqual(failed, { text: 'No new models (10 listed). Could not reach deepinfra, friendli.', tone: 'warn' });
  const offline = refreshSummary({ total: 10, added: [], errors: ['a', 'b', 'c', 'd'].map(provider => ({ provider, message: 'offline' })) });
  assert.match(offline.text, /4 providers could not be reached\.$/);
  assert.deepEqual(refreshSummary({ total: 3, added: [], aborted: true }), { text: 'No new models (3 listed). Stopped after 90 seconds; the lists that arrived are kept.', tone: 'warn' });
  assert.deepEqual(refreshSummary(undefined), { text: '0 models listed.', tone: 'ok' });
});

const fakeWorker = (answer, { busy = false, dead = false, models = [] } = {}) => {
  const worker = { busy, dead, requests: [], request: async (type, values) => { worker.requests.push({ type, values }); return type === 'get_available_models' ? { models } : typeof answer === 'function' ? answer(values) : answer; } };
  return worker;
};

test('one idle worker asks the providers; the other live workers only re-read what it saved', async () => {
  const busy = fakeWorker({ total: 1, errors: [], aborted: false }, { busy: true });
  const idle = fakeWorker({ total: 7, errors: [{ provider: 'friendli', message: 'x' }], aborted: false }, { models: [{ provider: 'p', id: 'listed-by-the-lead' }] });
  const other = fakeWorker(() => { throw Error('worker went away'); });
  const dead = fakeWorker({}, { dead: true });
  const result = await refreshWorkerCatalogs({ workers: [busy, idle, other, dead], withTemporaryWorker: async () => { throw Error('no temporary worker is needed'); } });
  assert.deepEqual(result, { total: 7, errors: [{ provider: 'friendli', message: 'x' }], aborted: false, models: [{ provider: 'p', id: 'listed-by-the-lead' }] });
  assert.deepEqual(idle.requests, [{ type: 'refresh_models', values: {} }, { type: 'get_available_models', values: {} }], 'the list comes from the worker that fetched');
  assert.deepEqual(busy.requests, [{ type: 'refresh_models', values: { cachedOnly: true } }]);
  assert.deepEqual(other.requests, [{ type: 'refresh_models', values: { cachedOnly: true } }], 'a failed re-read does not fail the pass');
  assert.deepEqual(dead.requests, []);
});

test('with every worker busy the first one is asked, and with none a temporary worker is', async () => {
  const first = fakeWorker({ total: 2, errors: [], aborted: false }, { busy: true }), second = fakeWorker({ total: 2, errors: [], aborted: false }, { busy: true });
  await refreshWorkerCatalogs({ workers: new Map([['a', first], ['b', second]]).values(), withTemporaryWorker: async () => { throw Error('unused'); } });
  assert.equal(first.requests[0].values.cachedOnly, undefined);
  assert.equal(second.requests[0].values.cachedOnly, true);
  const temporary = fakeWorker({ total: 5, aborted: true }, { models: [{ provider: 'p', id: 'm' }] });
  const result = await refreshWorkerCatalogs({ workers: [], withTemporaryWorker: run => run(temporary) });
  assert.deepEqual(result, { total: 5, errors: [], aborted: true, models: [{ provider: 'p', id: 'm' }] });
});

const withScratch = async run => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-refresh-'));
  try { await run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const choices = (dir, listModels, emit = () => {}) => createModelChoices({ prefs, settings: async () => ({ getModelProviders: () => ({}), getOpenrouterUpstreams: () => ({}) }), listModels, cacheFile: path.join(dir, 'cache.json'), modelsJsonPath: path.join(dir, 'models.json'), currentModelOf: async () => null, emit });

test('reload takes the list of the runtime that fetched, after any read already under way, reports what the picker did not have, and pushes it', async () => {
  await withScratch(async dir => {
    let release, calls = 0;
    const stale = [{ provider: 'openrouter', id: 'vendor/old' }];
    const fresh = [...stale, { provider: 'openrouter', id: 'vendor/new', name: 'Vendor New' }];
    const events = [];
    const api = choices(dir, () => { calls++; return new Promise(resolve => { release = () => resolve(stale); }); }, event => events.push(event));
    const cold = api.choices({});               // a read begins before the catalogs were refreshed
    await new Promise(resolve => setImmediate(resolve));
    const reloading = api.reload({}, fresh);
    release();
    await cold;
    const result = await reloading;
    assert.equal(calls, 1, 'no second runtime is asked for its list');
    assert.deepEqual(result, { total: 2, added: [{ provider: 'openrouter', id: 'vendor/new', name: 'Vendor New' }] });
    const pushed = events.at(-1);
    assert.equal(pushed.type, 'modelChoices');
    assert.ok(pushed.models.some(entry => entry.id === 'vendor/new'));
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'cache.json'), 'utf8')).models.some(model => model.id === 'vendor/new'), 'the next start reads the refreshed list');
  });
});

test('reload has no added list when the picker held no earlier list', async () => {
  await withScratch(async dir => {
    const api = choices(dir, async () => { throw Error('listModels is not used by reload'); });
    const one = [{ provider: 'openrouter', id: 'vendor/model' }];
    assert.deepEqual(await api.reload({}, one), { total: 1, added: null });
    assert.deepEqual(await api.reload({}, one), { total: 1, added: [] });
  });
});

// The RPC loop against a stand-in host whose runtime records how it was asked to refresh.
const rpcRefresh = (request, runtimeFields = '') => new Promise((resolve, reject) => {
  const script = `
    import { runRpcMode } from ${JSON.stringify(pathToFileURL(path.join(repo, 'core/coding-agent/src/modes/rpc/rpc-mode.js')).href)};
    let restored = false;
    const modelRuntime = {
      getAvailableSnapshot: () => [{ id: 'a' }, { id: 'b' }],
      whenRegistrationsRestored: async () => { await new Promise(resolve => setTimeout(resolve, 50)); restored = true; },
      // Standard output belongs to the RPC protocol here, so the options travel back as an error row.
      refresh: async options => ({ aborted: false, errors: new Map([['friendli', new Error('Model catalog request failed for friendli: 503')], ['seen', new Error(JSON.stringify({ allowNetwork: options.allowNetwork, force: options.force, signal: options.signal instanceof AbortSignal, restored }))]]) }),
      ${runtimeFields}
    };
    const session = { modelRuntime, bindExtensions: async () => {}, subscribe: () => () => {}, agent: { subscribe: () => () => {} } };
    runRpcMode({ session, setRebindSession() {}, dispose: async () => {} });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', chunk => {
    out += chunk;
    const response = out.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(line => line.command === 'refresh_models');
    if (!response) return;
    child.kill('SIGKILL');
    if (!response.success) { resolve({ response }); return; }
    const { errors, ...data } = response.data, seen = errors.find(error => error.provider === 'seen');
    resolve({ seen: seen && JSON.parse(seen.message), response: { ...response, data: { ...data, errors: errors.filter(error => error !== seen) } } });
  });
  child.on('error', reject);
  child.stdin.write(JSON.stringify({ id: '1', type: 'refresh_models', ...request }) + '\n');
});

test('refresh_models forces every provider past its freshness window, and cachedOnly goes nowhere', { timeout: 20_000 }, async () => {
  const forced = await rpcRefresh({});
  assert.deepEqual(forced.seen, { allowNetwork: true, force: true, signal: true, restored: true }, 'the refresh starts after the saved lists were restored');
  assert.equal(forced.response.success, true);
  assert.deepEqual(forced.response.data, { total: 2, errors: [{ provider: 'friendli', message: 'Model catalog request failed for friendli: 503' }], aborted: false });
  const reread = await rpcRefresh({ cachedOnly: true });
  assert.deepEqual(reread.seen, { allowNetwork: false, signal: true, restored: true });
  assert.equal(reread.response.data.total, 2);
});

test('refresh_models is refused while PI_OFFLINE is set, except for re-reading saved lists', { timeout: 20_000 }, async () => {
  const refused = await rpcRefresh({}, 'modelNetworkEnabled: false,');
  assert.equal(refused.response.success, false);
  assert.match(refused.response.error, /PI_OFFLINE/);
  const reread = await rpcRefresh({ cachedOnly: true }, 'modelNetworkEnabled: false,');
  assert.deepEqual(reread.seen, { allowNetwork: false, signal: true, restored: true });
});

test('providers whose pass another refresh replaced are asked again, and only those', { timeout: 20_000 }, async () => {
  const passes = `refresh: async options => {
    globalThis.passes = [...(globalThis.passes ?? []), { force: options.force, providers: options.providers ?? null }];
    const first = globalThis.passes.length === 1;
    return { aborted: false, errors: new Map(first ? [] : [['seen', new Error(JSON.stringify(globalThis.passes))]]), superseded: first ? ['friendli', 'openrouter'] : [] };
  },`;
  const { seen, response } = await rpcRefresh({}, passes);
  assert.deepEqual(seen, [{ force: true, providers: null }, { force: true, providers: ['friendli', 'openrouter'] }]);
  assert.equal(response.data.total, 2);
});

test('a provider still replaced after the retries is reported as not reached, and a non-boolean cachedOnly is refused', { timeout: 20_000 }, async () => {
  const stuck = `refresh: async options => ({ aborted: false, errors: new Map(), superseded: ['friendli'] }),`;
  const { response } = await rpcRefresh({}, stuck);
  assert.deepEqual(response.data.errors.map(row => row.provider), ['friendli']);
  assert.match(response.data.errors[0].message, /try again/);
  const refused = await rpcRefresh({ cachedOnly: 'true' });
  assert.equal(refused.response.success, false);
  assert.match(refused.response.error, /cachedOnly must be a boolean/);
});

test('the desktop scripts and the preload carry the refreshCatalogs action end to end', () => {
  const preload = fs.readFileSync(path.join(repo, 'desktop/preload.cjs'), 'utf8'), main = fs.readFileSync(path.join(repo, 'desktop/main.mjs'), 'utf8'), app = fs.readFileSync(path.join(repo, 'desktop/renderer/app.js'), 'utf8');
  assert.match(preload, /refreshCatalogs: id => invoke\('refreshCatalogs', \{ id \}\)/);
  assert.match(main, /case 'refreshCatalogs': return refreshCatalogs\(input\)/);
  assert.equal((app.match(/catalogRefreshControl\(/g) ?? []).length, 3, 'defined once, used by the model picker and by Team');
});

test('account changes invalidate the picker in memory and on disk before the next list', async () => {
 await withScratch(async dir => {
  let account='first';
  const make = () => createModelChoices({prefs,catalogSignature:()=>account,
   settings:async()=>({getModelProviders:()=>({}),getOpenrouterUpstreams:()=>({})}),
   listModels:async()=>[{provider:'openai-codex',id:account}],oauthProviders:async()=>new Set(['openai-codex']),
   cacheFile:path.join(dir,'cache.json'),modelsJsonPath:path.join(dir,'models.json'),emit:()=>{}});
  const api=make();
  for(const [name,picker] of [['first',api],['second',api],['third',make()]]) {
   account=name;
   const list=await picker.choices({});
   assert.equal(list.stale,false);
   assert.deepEqual(list.models.filter(m=>m.provider!=='auto').map(m=>m.id),[name]);
   assert.equal(list.models.at(-1).routes['openai-codex'].kind,'subscription');
  }
 });
});

test('a delayed list cannot cross an account switch or seed the disk cache', async () => withScratch(async dir => {
 let signature='a';
 const wait=Promise.withResolvers();
 const api=createModelChoices({prefs,catalogSignature:()=>signature,listModels:()=>wait.promise,cacheFile:path.join(dir,'cache.json')});
 const first=api.choices({});
 const refreshed=api.reload({},[]);
 signature='b';
 wait.resolve([{provider:'openai-codex',id:'a-only'}]);
 await Promise.all([assert.rejects(first,/Login changed/),assert.rejects(refreshed,/Login changed/)]);
 assert.ok(!fs.existsSync(path.join(dir,'cache.json')));
}));

test('every resident session rereads a changed login, with one shared discovery', async () => {
  let key = 'B', discoveries = 0;
  const guard = accountCatalogGuard(() => key, async () => { discoveries++; });
  const calls = [];
  const workers = [1, 2].map(id => ({ accountSignature: 'A', request: async (action, params) => calls.push([id, action, params]) }));
  await Promise.all(workers.map(guard));
  await guard(workers[1]);
  assert.equal(discoveries, 1);
  assert.deepEqual(calls, [1, 2].map(id => [id, 'refresh_models', { cachedOnly: true }]));
  key = 'C';
  const pending = guard(workers[1]);
  key = 'D';
  await assert.rejects(pending, /Login changed/);
  assert.equal(workers[1].accountSignature, 'B');
});

test('a login switch during OAuth route decoration discards both the picker and refresh event', async () => withScratch(async dir => {
  for (const method of ['choices', 'reload']) {
    let account = 'a';
    const emitted = [], models = [{ provider: 'openai-codex', id: 'a-only' }];
    const api = createModelChoices({ prefs, catalogSignature: () => account,
      settings: async () => ({ getModelProviders: () => ({}), getOpenrouterUpstreams: () => ({}) }),
      listModels: async () => models, oauthProviders: async () => { account = 'b'; return new Set(); },
      cacheFile: path.join(dir, method), modelsJsonPath: path.join(dir, 'models.json'), emit: e => emitted.push(e) });
    await assert.rejects(api[method]({}, models), /Login changed/);
    assert.deepEqual(emitted, []);
  }
}));
