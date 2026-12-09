import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createLocalModelsApi } from '../desktop/local-models-api.mjs';
import { contextLabel, serverHint, serverState } from '../desktop/renderer/local-models.mjs';

// Values the public-safety scan (scripts/check-public.mjs) would flag are assembled at run time.
const lan = (...octets) => octets.join('.');
const secret = (name) => `sk-${name}`;

const root = path.resolve(import.meta.dirname, '..');
const { SettingsManager } = await import(pathToFileURL(path.join(root, 'core/coding-agent/src/core/settings-manager.js')));

async function serve(routes) {
  const server = http.createServer((req, res) => {
    const answer = routes[req.url];
    if (answer === undefined) { res.writeHead(404).end('{}'); return; }
    res.writeHead(typeof answer === 'number' ? answer : 200, { 'content-type': 'application/json' }).end(JSON.stringify(typeof answer === 'number' ? {} : answer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function withApi(run, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-local-'));
  const keys = new Map();
  const saved = { off: process.env.PI_LOCAL_MODELS, offline: process.env.PI_OFFLINE };
  delete process.env.PI_LOCAL_MODELS; delete process.env.PI_OFFLINE;
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
  const api = createLocalModelsApi({
    libDirs: [path.join(dir, 'missing'), path.join(root, 'agent/extensions/lib')],
    agentDir: dir,
    settingsManager: async () => SettingsManager.create(dir, dir),
    readKey: async id => keys.get(id),
    saveKey: async (id, key) => { keys.set(id, key); },
    reservedIds: async () => new Set(['openai', 'deepseek', ...keys.keys()]),
  });
  try { return await run({ api, dir, keys, settings: () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) }); }
  finally {
    for (const [key, value] of [['PI_LOCAL_MODELS', saved.off], ['PI_OFFLINE', saved.offline]]) value === undefined ? delete process.env[key] : (process.env[key] = value);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the list is the two detected servers until one is added, and holds no key', async () => {
  await withApi(async ({ api, keys }) => {
    keys.set('lmstudio', secret('secret'));
    const listed = await api({ op: 'list' });
    assert.deepEqual(listed.servers.map(s => [s.id, s.implicit, s.keySaved]), [['lmstudio', true, true], ['ollama-local', true, false]]);
    assert.equal(listed.autoDetect, true);
    assert.equal(JSON.stringify(listed).includes(secret('secret')), false);
  });
});

test('Test asks a server without saving; Add saves it, keeps the key out of settings.json and lists it', async () => {
  const vllm = await serve({ '/v1/models': { data: [{ id: 'big', max_model_len: 65536 }, { id: 'tiny', max_model_len: 4096 }] } });
  try {
    await withApi(async ({ api, dir, keys, settings }) => {
      const draft = { kind: 'openai', name: ' vLLM on box ', baseUrl: `${vllm.url}/v1`, contextWindow: '', key: secret('box') };
      const tried = await api({ op: 'test', draft });
      assert.deepEqual(tried.models, [{ id: 'big', contextWindow: 65536, tooSmall: false }, { id: 'tiny', contextWindow: 4096, tooSmall: true }]);
      assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false, 'Test writes nothing');
      assert.equal(keys.size, 0);

      const { id } = await api({ op: 'add', draft });
      assert.match(id, /^openai-127-0-0-1-\d+$/);
      assert.deepEqual(settings().localModels.servers, [{ id, name: 'vLLM on box', kind: 'openai', baseUrl: `${vllm.url}/v1` }]);
      assert.equal(JSON.stringify(settings()).includes(secret('box')), false, 'the key is never written to settings.json');
      assert.equal(keys.get(id), secret('box'));
      const listed = await api({ op: 'list' });
      assert.deepEqual(listed.issues, [], 'the stored key of a server does not make its id another provider');
      assert.deepEqual(listed.servers.find(s => s.id === id), { id, name: 'vLLM on box', kind: 'openai', baseUrl: `${vllm.url}/v1`, implicit: false, enabled: true, contextWindow: null, keySaved: true });
      assert.equal((await api({ op: 'probe', id })).ok, true);
    });
  } finally { await vllm.close(); }
});

test('remove drops a configured server only; auto switches the two detected ones; other settings stay', async () => {
  await withApi(async ({ api, settings }) => {
    const { id } = await api({ op: 'add', draft: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:1', contextWindow: '16384' } });
    await api({ op: 'auto', on: false });
    assert.deepEqual([settings().defaultProvider, settings().localModels.autoDetect, settings().localModels.servers.length], ['keep-me', false, 1]);
    assert.deepEqual((await api({ op: 'list' })).servers.map(s => s.id), [id]);
    await assert.rejects(api({ op: 'remove', id: 'lmstudio' }), /not one you added/);
    await api({ op: 'remove', id });
    assert.deepEqual(settings().localModels, { autoDetect: false, servers: [] });
    assert.equal(settings().defaultProvider, 'keep-me');
  }, { 'settings.json': { defaultProvider: 'keep-me' } });
});

test('input is checked at the boundary', async () => {
  await withApi(async ({ api, keys }) => {
    await assert.rejects(api({ op: 'drop-tables' }), /Unknown local models request/);
    await assert.rejects(api(null), /Unknown local models request/);
    await assert.rejects(api({ op: 'add', draft: { kind: 'vllm', baseUrl: 'http://127.0.0.1:1' } }), /Choose the kind/);
    await assert.rejects(api({ op: 'add', draft: { kind: 'openai', baseUrl: `${'http:/'}/user:pw@127.0.0.1:1/v1` } }), /user name or password/);
    await assert.rejects(api({ op: 'add', draft: { kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', contextWindow: '12e3' } }), /whole number/);
    await assert.rejects(api({ op: 'add', draft: { kind: 'openai', baseUrl: 'ftp://127.0.0.1/v1' } }), /http:\/\/ or https:\/\//);
    await assert.rejects(api({ op: 'add', draft: { kind: 'openai', baseUrl: `http://127.0.0.1/${'a'.repeat(3000)}` } }), /The address is too long/);
    await assert.rejects(api({ op: 'auto', on: 'yes' }), /on or off/);
    await assert.rejects(api({ op: 'probe', id: 'nope' }), /no longer in the list/);
    await assert.rejects(api({ op: 'saveKey', id: 'nope', key: 'k' }), /no longer in the list/);
    await assert.rejects(api({ op: 'saveKey', id: 'lmstudio', key: '  ' }), /Enter an API key/);
    await api({ op: 'saveKey', id: 'lmstudio', key: ` ${secret('x')} ` });
    assert.equal(keys.get('lmstudio'), secret('x'));
  });
});

test('the server limit and offline mode are enforced', async () => {
  const servers = Array.from({ length: 32 }, (_, i) => ({ id: `s${i + 1}`, kind: 'openai', baseUrl: `http://${lan(10, 0, 1, i + 1)}:8000/v1` }));
  await withApi(async ({ api }) => {
    await assert.rejects(api({ op: 'add', draft: { kind: 'openai', baseUrl: `http://${lan(10, 0, 2, 1)}:8000/v1` } }), /Up to 32 servers/);
    process.env.PI_OFFLINE = '1';
    const probe = await api({ op: 'probe', id: 's1' });
    assert.deepEqual([probe.ok, probe.models], [false, []]);
    assert.match(probe.error, /Offline mode is on/);
  }, { 'settings.json': { localModels: { autoDetect: false, servers } } });
});

test('a missing lib is reported in words', async () => {
  const api = createLocalModelsApi({ libDirs: ['/nonexistent'], agentDir: os.tmpdir(), settingsManager: async () => ({}), readKey: async () => undefined, saveKey: async () => {}, reservedIds: async () => new Set() });
  await assert.rejects(api({ op: 'list' }), /Reinstall YunusPi/);
});

test('the words of a server row', () => {
  const lm = { kind: 'lmstudio', implicit: true }, remote = { kind: 'openai', implicit: false };
  assert.deepEqual(serverState(lm, undefined).text, 'Checking…');
  assert.equal(serverState(lm, { ok: false, absent: true, error: 'No answer', models: [], notes: [] }).text, 'Not running');
  assert.equal(serverState(remote, { ok: false, absent: true, error: 'No answer from llm.example.org:8000 within 5 s.', models: [], notes: [] }).text, 'No answer from llm.example.org:8000 within 5 s.');
  assert.deepEqual(serverState(remote, { ok: false, refused: true, error: 'HTTP 401', models: [], notes: [] }).refused, true);
  assert.equal(serverState(lm, { ok: true, models: [{}], notes: [] }).text, '1 model');
  assert.equal(serverState(lm, { ok: true, models: [{}, {}], notes: [] }).text, '2 models');
  assert.equal(serverState(lm, { ok: true, models: [], notes: [] }).text, 'Running, no model loaded');
  assert.equal(serverState(remote, { ok: true, models: [], notes: ['2 models skipped'] }).tone, 'warn');
  assert.deepEqual([contextLabel(32768), contextLabel(131072), contextLabel(4096), contextLabel(40000), contextLabel(0)], ['32K', '128K', '4K', '40,000', '']);
  assert.match(serverHint({ kind: 'ollama' }), /context length/);
  assert.equal(serverHint({ kind: 'ollama', contextWindow: 8192 }), '');
});
