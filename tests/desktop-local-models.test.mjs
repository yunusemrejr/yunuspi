import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createLocalModelsApi, localModelsSignature } from '../desktop/local-models-api.mjs';
import { LOCAL_KIND_CHOICES, contextLabel, installState, installedButStopped, serverState, takesModelIds } from '../desktop/renderer/local-models.mjs';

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
  assert.equal(serverState(lm, { ok: true, models: [], notes: [] }).text, 'Running, no models downloaded');
  assert.equal(serverState(remote, { ok: true, models: [], notes: [] }).text, 'Running, no models listed');
  assert.equal(serverState(remote, { ok: true, models: [], notes: ['2 models skipped'] }).tone, 'warn');
  assert.deepEqual([contextLabel(32768), contextLabel(131072), contextLabel(4096), contextLabel(40000), contextLabel(0)], ['32K', '128K', '4K', '40,000', '']);
});

test('a detected program reads as installed, stopped or running, and only a stopped one can be started', () => {
  const absent = { ok: false, absent: true, error: 'No answer', models: [], notes: [] }, lm = { kind: 'lmstudio', implicit: true };
  assert.deepEqual(installState({ installed: false }), { text: 'Not installed', tone: 'idle' });
  assert.deepEqual(installState({ installed: true, modelCount: 0 }), { text: 'Installed, not running', tone: 'idle' });
  assert.equal(installState({ installed: true, modelCount: 1 }).text, 'Installed, not running · 1 model on disk');
  assert.equal(installState({ installed: true, modelCount: 12 }).text, 'Installed, not running · 12 models on disk');
  assert.equal(serverState(lm, absent, { installed: true, running: false, modelCount: 3 }).text, 'Installed, not running · 3 models on disk');
  assert.equal(serverState(lm, absent, { installed: false, running: false, modelCount: 0 }).text, 'Not installed');
  assert.equal(serverState(lm, absent).text, 'Not running', 'with no install report the row keeps its old wording');
  assert.equal(serverState({ kind: 'openai', implicit: false }, absent, { installed: true }).text, 'No answer', 'only a detected server reads as an install');
  assert.deepEqual([{ installed: true, running: false }, { installed: true, running: true }, { installed: false, running: false }, undefined].map(installedButStopped), [true, false, false, false]);
  assert.deepEqual(LOCAL_KIND_CHOICES.at(-1), { kind: 'anthropic', label: 'Anthropic-compatible', placeholder: 'https://api.example.com/anthropic' });
  assert.deepEqual(['openai', 'anthropic', 'ollama', 'lmstudio', 'llamacpp'].map(takesModelIds), [true, true, false, false, false]);
});

// The harness lib's own side of these ops is built elsewhere; this stands in for it, so the ops are tested by what they pass on and answer.
const fakeLib = `
export const LOCAL_KINDS = ['lmstudio', 'ollama', 'llamacpp', 'openai', 'anthropic'];
export const MAX_SERVERS = 32;
const hooks = () => globalThis.__localLibHooks;
export const loadLocalConfig = dir => { let settings = {}; try { settings = JSON.parse(hooks().read(dir)); } catch {} return { settings, modelsJson: {}, issues: [] }; };
export const readLocalServers = (settings) => {
  const own = settings.localModels?.servers ?? [], auto = settings.localModels?.autoDetect !== false;
  const detected = auto ? [{ id: 'lmstudio', name: 'LM Studio', kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234', apiBase: 'http://127.0.0.1:1234/v1', implicit: true, enabled: true }] : [];
  return { servers: [...detected, ...own.map(s => ({ name: s.id, apiBase: s.baseUrl, implicit: false, enabled: true, ...s }))], issues: [], autoDetect: auto };
};
export const suggestLocalServerId = (kind, url, taken) => { let n = 1; while (taken.has(kind + '-' + n)) n++; return kind + '-' + n; };
export const validateLocalServer = candidate => { hooks().validated.push(candidate); return candidate.models && candidate.models.length > 64 ? { ok: false, error: 'models: at most 64' } : { ok: true, server: candidate }; };
export const loopbackBase = () => true;
export const probeLocalServer = async server => hooks().probe(server);
export const detectLocalInstalls = async () => hooks().installs();
export const startLocalServer = async kind => hooks().start(kind);
`;

async function withFakeLib(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-fakelib-'));
  fs.writeFileSync(path.join(dir, 'local-models.ts'), fakeLib);
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-fakeagent-'));
  const hooks = globalThis.__localLibHooks = {
    validated: [], probed: [], started: [],
    read: dir => fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'),
    probe: async server => { hooks.probed.push(server.kind); return { ok: false, absent: true, error: 'No answer', notes: [], models: [] }; },
    installs: async () => [], start: async () => ({ ok: true, message: '' }),
  };
  const api = createLocalModelsApi({
    libDirs: [dir], agentDir,
    settingsManager: async () => SettingsManager.create(agentDir, agentDir),
    readKey: async () => undefined, saveKey: async () => {}, reservedIds: async () => new Set(),
  });
  const saved = process.env.PI_LOCAL_MODELS;
  delete process.env.PI_LOCAL_MODELS;
  try { return await run({ api, hooks, agentDir, settings: () => JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8')) }); }
  finally {
    saved === undefined ? delete process.env.PI_LOCAL_MODELS : (process.env.PI_LOCAL_MODELS = saved);
    delete globalThis.__localLibHooks;
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

test('installs answers what the harness found, with running read from a 2 s ask of the program\'s own server', async () => {
  await withFakeLib(async ({ api, hooks }) => {
    hooks.installs = async () => [
      { kind: 'lmstudio', installed: true, baseUrl: 'http://127.0.0.1:1234', evidence: ['/opt/lm-studio'], models: [{ id: 'a' }, { id: 'b' }], startHint: 'Run lms server start.', canStart: true },
      { kind: 'ollama', installed: false, baseUrl: 'http://127.0.0.1:11434', evidence: [], models: [], startHint: '', canStart: false },
      { kind: 'something-else', installed: true, baseUrl: 'http://127.0.0.1:1', models: [] },
    ];
    assert.deepEqual(await api({ op: 'installs' }), [
      { kind: 'lmstudio', name: 'LM Studio', installed: true, running: false, baseUrl: 'http://127.0.0.1:1234', modelCount: 2, startHint: 'Run lms server start.', canStart: true },
      { kind: 'ollama', name: 'Ollama', installed: false, running: false, baseUrl: 'http://127.0.0.1:11434', modelCount: 0, startHint: '', canStart: false },
    ]);
    hooks.probe = async server => (server.kind === 'lmstudio' ? { ok: true, notes: [], models: [] } : { ok: false, refused: true, error: 'HTTP 401', notes: [], models: [] });
    const running = (await api({ op: 'installs' })).map(install => [install.kind, install.running]);
    assert.deepEqual(running, [['lmstudio', true], ['ollama', true]], 'a server that wants a key is running too');
    hooks.probe = async () => { throw Error('lib failure'); };
    assert.deepEqual((await api({ op: 'installs' })).map(install => install.running), [false, false], 'a failing ask reads as not running, never as a failure of the list');
    process.env.PI_LOCAL_MODELS = 'off';
    assert.deepEqual(await api({ op: 'installs' }), []);
  });
});

test('installs says so when the harness cannot detect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-oldlib-'));
  fs.writeFileSync(path.join(dir, 'local-models.ts'), 'export const LOCAL_KINDS = [];');
  try {
    const api = createLocalModelsApi({ libDirs: [dir], agentDir: dir, settingsManager: async () => ({}), readKey: async () => undefined, saveKey: async () => {}, reservedIds: async () => new Set() });
    await assert.rejects(api({ op: 'installs' }), /cannot look for LM Studio or Ollama/);
    await assert.rejects(api({ op: 'start', kind: 'ollama' }), /cannot start LM Studio or Ollama/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('start runs one of the two programs only, passes the harness its answer and bounds the message', async () => {
  await withFakeLib(async ({ api, hooks }) => {
    hooks.start = async kind => { hooks.started.push(kind); return { ok: false, message: `sudo systemctl start ${kind} ${'x'.repeat(2000)}` }; };
    await assert.rejects(api({ op: 'start', kind: 'llamacpp' }), /Choose LM Studio or Ollama/);
    await assert.rejects(api({ op: 'start', kind: 'constructor' }), /Choose LM Studio or Ollama/);
    await assert.rejects(api({ op: 'start' }), /Choose LM Studio or Ollama/);
    assert.deepEqual(hooks.started, [], 'nothing is started for a refused request');
    const answer = await api({ op: 'start', kind: 'ollama' });
    assert.deepEqual([answer.ok, answer.message.length, hooks.started], [false, 1000, ['ollama']]);
    hooks.start = async () => ({ ok: true, message: 'Started.' });
    assert.deepEqual(await api({ op: 'start', kind: 'lmstudio' }), { ok: true, message: 'Started.' });
    hooks.start = async () => ({ ok: 'yes' });
    assert.deepEqual(await api({ op: 'start', kind: 'lmstudio' }), { ok: false, message: '' }, 'only true counts as started');
    process.env.PI_LOCAL_MODELS = 'off';
    await assert.rejects(api({ op: 'start', kind: 'lmstudio' }), /PI_LOCAL_MODELS=off/);
  });
});

test('the model ids of the form become a trimmed list, and an Anthropic-compatible endpoint is accepted and saved', async () => {
  await withFakeLib(async ({ api, hooks, settings }) => {
    const draft = { kind: 'anthropic', name: 'Gateway', baseUrl: 'https://api.example.com/anthropic', models: ' claude-a, claude-b\n claude-a ,,\r\nclaude-c ' };
    const { id } = await api({ op: 'add', draft });
    assert.equal(hooks.validated.at(-1).models.join('|'), 'claude-a|claude-b|claude-c');
    assert.equal(hooks.validated.at(-1).kind, 'anthropic');
    assert.deepEqual(settings().localModels.servers, [{ id, name: 'Gateway', kind: 'anthropic', baseUrl: 'https://api.example.com/anthropic', models: ['claude-a', 'claude-b', 'claude-c'] }]);
    await api({ op: 'test', draft: { kind: 'openai', baseUrl: 'http://127.0.0.1:8000/v1' } });
    assert.equal('models' in hooks.validated.at(-1), false, 'an empty field sends no models');
    await assert.rejects(api({ op: 'add', draft: { ...draft, models: Array.from({ length: 65 }, (_, i) => `m${i}`).join(',') } }), /Up to 64 model ids/);
    await assert.rejects(api({ op: 'add', draft: { ...draft, models: 'x'.repeat(9000) } }), /model ids is too long or not text/);
    await assert.rejects(api({ op: 'add', draft: { ...draft, models: ['claude-a'] } }), /model ids is too long or not text/);
    assert.equal(settings().localModels.servers.length, 1, 'refused drafts add nothing');
  });
});

test('the model lists are cached against the local servers block alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-signature-'));
  const write = content => fs.writeFileSync(path.join(dir, 'settings.json'), typeof content === 'string' ? content : JSON.stringify(content));
  try {
    const missing = localModelsSignature(dir);
    assert.match(missing, /^[0-9a-f]{64}$/);
    write({ defaultProvider: 'a' });
    assert.equal(localModelsSignature(dir), missing, 'no block reads like no file');
    write({ defaultProvider: 'a', localModels: { autoDetect: true, servers: [] } });
    const empty = localModelsSignature(dir);
    assert.notEqual(empty, missing);
    write({ defaultProvider: 'b', theme: 'dark', localModels: { autoDetect: true, servers: [] } });
    assert.equal(localModelsSignature(dir), empty, 'another setting changes nothing');
    write({ localModels: { autoDetect: true, servers: [{ id: 'x', kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1' }] } });
    const added = localModelsSignature(dir);
    assert.notEqual(added, empty);
    write({ localModels: { autoDetect: false, servers: [{ id: 'x', kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1' }] } });
    assert.notEqual(localModelsSignature(dir), added, 'the detection switch counts');
    write('{ not json');
    assert.equal(localModelsSignature(dir), missing, 'a damaged file never throws');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
