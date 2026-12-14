// What the picker lists for LM Studio and Ollama without any action by the user: ports from the installed programs,
// models on disk while a server is not running, the last good listing at start-up, and LM Studio loading a model
// with YunusPi's context when a prompt is sent to it. Fake servers and a fake computer; nothing real is touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isLocalProvider, localModelsHandler, registerLocalModels } from '../agent/extensions/lib/local-models.ts';
import { fakeInstallDeps } from './helpers/install-fixtures.mjs';

const closedPort = async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};
const ABORT = () => new AbortController().signal;
const ask = (provider, options = {}) => provider.refreshModels({ allowNetwork: true, force: true, signal: ABORT(), ...options });

/** A throwaway server: `handler(req, body)` answers with an object, or a number for a bare status. */
async function listen(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => { raw += part; });
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : undefined;
      hits.push({ method: req.method, url: req.url, body });
      const answer = await handler(req, body);
      if (typeof answer === 'number') { res.writeHead(answer, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'LM Studio says no' } })); return; }
      res.writeHead(answer === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

async function withAgent(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-local-catalog-'));
  const saved = { off: process.env.PI_LOCAL_MODELS, offline: process.env.PI_OFFLINE };
  delete process.env.PI_LOCAL_MODELS;
  delete process.env.PI_OFFLINE;
  try {
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
    return await run(dir);
  } finally {
    for (const [key, value] of [['PI_LOCAL_MODELS', saved.off], ['PI_OFFLINE', saved.offline]]) value === undefined ? delete process.env[key] : (process.env[key] = value);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const host = () => {
  const providers = new Map();
  const handlers = {};
  return { providers, handlers, pi: { registerProvider: (id, config) => providers.set(id, config), unregisterProvider: (id) => providers.delete(id), on: (event, handler) => { handlers[event] = handler; } } };
};

const lmsFiles = (port) => ({
  '/home/user/.lmstudio/bin/lms': '',
  '/home/user/.lmstudio/.internal/http-server-config.json': JSON.stringify({ port }),
  '/home/user/.lmstudio/models/pub/repo/m.gguf': '',
});
const lmsRows = JSON.stringify([
  { type: 'llm', modelKey: 'qwen4-35b-a3b', displayName: 'Qwen4', vision: true, trainedForToolUse: false, maxContextLength: 1048576 },
  { type: 'llm', modelKey: 'short-ctx', displayName: 'Short', maxContextLength: 8192 },
  { type: 'embedding', modelKey: 'nomic-embed', maxContextLength: 2048 },
]);
const manifest = JSON.stringify({ layers: [{ size: 1 }] });

test('a server that is not running still lists what is installed, named so; its port comes from the installed program', async () => {
  const port = await closedPort();
  const { deps } = fakeInstallDeps({
    files: { ...lmsFiles(port), '/usr/local/bin/ollama': '', '/home/user/.ollama/models/manifests/registry.ollama.ai/library/llama3/8b': manifest },
    commands: { '/home/user/.lmstudio/bin/lms ls --json': lmsRows },
  });
  await withAgent({}, async (dir) => {
    const { pi, providers } = host();
    const runtime = registerLocalModels(pi, dir, { installDeps: deps });
    assert.equal(runtime.servers.find((server) => server.id === 'lmstudio').baseUrl, `http://127.0.0.1:${port}`, 'the port LM Studio is set to, before any list is read');
    await runtime.ready;
    const seeded = await providers.get('lmstudio').refreshModels({ allowNetwork: false });
    assert.deepEqual(seeded.map((m) => [m.id, m.contextWindow]), [['qwen4-35b-a3b', 65536], ['short-ctx', 8192]], 'the start-up catalog read, with no network, already has them');
    const live = await ask(providers.get('lmstudio'));
    assert.deepEqual(live.map((m) => m.name), ['Qwen4 (LM Studio not running, 65536 context; tool use untrained)', 'Short (LM Studio not running, 8192 context; too small for YunusPi)']);
    assert.equal(live[0].input.includes('image'), true);
    assert.equal(live[0].api, 'openai-completions');
    const ollama = await ask(providers.get('ollama-local'));
    assert.deepEqual(ollama.map((m) => [m.id, m.name, m.api]), [['llama3:8b', 'llama3:8b (Ollama not running, 65536 context)', 'ollama-chat']]);
    assert.equal(runtime.status.get('lmstudio').probe.absent, true);
    const said = [];
    await localModelsHandler(runtime, { reservedIds: () => new Set(), save: async () => {} })('', { ui: { notify: (text) => said.push(text) }, modelRegistry: { refresh: async () => {} } });
    assert.match(said[0], /LM Studio \[lmstudio.*installed, not running; 2 models on disk/);
    assert.match(said[0], /Start it with \/local-models start lmstudio/);
    assert.match(said[0], /Ollama Local \[ollama-local.*installed, not running; 1 model on disk/);
    runtime.close();
  });
});

test('a detected port change re-registers that server; models.json still wins over detection', async () => {
  const { deps, state } = fakeInstallDeps({ files: lmsFiles(4321) });
  await withAgent({}, async (dir) => {
    const { pi, providers } = host();
    const runtime = registerLocalModels(pi, dir, { installDeps: deps });
    assert.equal(providers.get('lmstudio').baseUrl, 'http://127.0.0.1:4321/v1');
    state.files['/home/user/.lmstudio/.internal/http-server-config.json'] = JSON.stringify({ port: 4444 });
    runtime.sync();
    assert.equal(providers.get('lmstudio').baseUrl, 'http://127.0.0.1:4444/v1');
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { lmstudio: { baseUrl: 'http://127.0.0.1:5555' } } }));
    runtime.sync();
    assert.equal(providers.get('lmstudio').baseUrl, 'http://127.0.0.1:5555/v1');
    runtime.close();
  });
});

test('the last good listing is saved and seeds the next start, so a saved default model resolves before any server answers', async () => {
  const lm = await listen((req) => (req.url === '/api/v1/models' ? { models: [
    { type: 'llm', key: 'qwen', display_name: 'Qwen', loaded_instances: [{ id: 'qwen', config: { context_length: 65536 } }] },
    { type: 'llm', key: 'idle', max_context_length: 40000, loaded_instances: [] },
  ] } : undefined));
  const settings = (baseUrl) => ({ 'settings.json': { localModels: { autoDetect: false, servers: [{ id: 'lmstudio', kind: 'lmstudio', baseUrl }] } } });
  const { deps } = fakeInstallDeps();
  try {
    await withAgent(settings(lm.url), async (dir) => {
      const first = host();
      const one = registerLocalModels(first.pi, dir, { installDeps: deps });
      assert.deepEqual(await first.providers.get('lmstudio').refreshModels({ allowNetwork: false }), [], 'the failure this fixes: nothing is known before the first answer');
      assert.deepEqual((await ask(first.providers.get('lmstudio'))).map((m) => m.id), ['qwen', 'idle']);
      one.close();
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'written in one step');
      assert.equal(fs.statSync(path.join(dir, 'local-models-cache.json')).mode & 0o077, 0, 'only the owner can read it');
      await lm.close();
      const second = host();
      const two = registerLocalModels(second.pi, dir, { installDeps: deps });
      const seeded = await second.providers.get('lmstudio').refreshModels({ allowNetwork: false });
      assert.deepEqual(seeded.map((m) => [m.id, m.contextWindow, m.api]), [['qwen', 65536, 'openai-completions'], ['idle', 40000, 'openai-completions']]);
      assert.equal('tooSmall' in seeded[0], false, 'the seeded rows are the catalog rows');
      two.close();
      // Another address, or a damaged file, is no head start.
      const otherPort = await closedPort();
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings(`http://127.0.0.1:${otherPort}`)['settings.json']));
      const third = host();
      const moved = registerLocalModels(third.pi, dir, { installDeps: deps });
      assert.deepEqual(await third.providers.get('lmstudio').refreshModels({ allowNetwork: false }), []);
      moved.close();
      fs.writeFileSync(path.join(dir, 'local-models-cache.json'), '{not json');
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings(lm.url)['settings.json']));
      const fourth = host();
      const damaged = registerLocalModels(fourth.pi, dir, { installDeps: deps });
      assert.deepEqual(await fourth.providers.get('lmstudio').refreshModels({ allowNetwork: false }), []);
      damaged.close();
    });
  } finally { await lm.close().catch(() => {}); }
});

test('LM Studio load on use: loads with the registered context, leaves a loaded model alone, explains the rest', async () => {
  let rows;
  const lm = await listen((req, body) => {
    if (req.url === '/api/v1/models') return { models: rows };
    if (req.url === '/api/v1/models/load') {
      if (body.model === 'refused') return 500;
      rows = rows.map((row) => (row.key === body.model ? { ...row, loaded_instances: [{ id: row.key, config: { context_length: body.context_length } }] } : row));
      return { status: 'loaded', instance_id: body.model };
    }
  });
  const { deps } = fakeInstallDeps();
  const model = (id, contextWindow = 65536, provider = 'lmstudio') => ({ provider, id, contextWindow });
  const turn = async (handler, current) => {
    const notes = [];
    await handler({ type: 'before_agent_start', signal: ABORT() }, { model: current, ui: { notify: (text, level) => notes.push([text, level]) }, modelRegistry: {} });
    return notes;
  };
  try {
    await withAgent({ 'settings.json': { localModels: { autoDetect: false, servers: [{ id: 'lmstudio', kind: 'lmstudio', baseUrl: lm.url }, { id: 'other', kind: 'openai', baseUrl: `${lm.url}/v1` }] } } }, async (dir) => {
      const { pi, handlers } = host();
      const runtime = registerLocalModels(pi, dir, { installDeps: deps });
      const handler = handlers.before_agent_start;
      rows = [
        { type: 'llm', key: 'qwen', display_name: 'Qwen', max_context_length: 262144, loaded_instances: [] },
        { type: 'llm', key: 'loaded-ok', max_context_length: 262144, loaded_instances: [{ id: 'loaded-ok', config: { context_length: 65536 } }] },
        { type: 'llm', key: 'loaded-small', max_context_length: 262144, loaded_instances: [{ id: 'loaded-small', config: { context_length: 4096 } }] },
        { type: 'llm', key: 'refused', loaded_instances: [] },
      ];
      assert.deepEqual(await turn(handler, model('qwen')), [['Loading Qwen in LM Studio with 65536 tokens of context…', 'info']]);
      assert.deepEqual(lm.hits.filter((hit) => hit.method === 'POST').map((hit) => hit.body), [{ model: 'qwen', context_length: 65536 }]);
      const afterLoad = lm.hits.length;
      assert.deepEqual(await turn(handler, model('qwen')), [], 'now loaded: nothing to do');
      assert.equal(lm.hits.slice(afterLoad).some((hit) => hit.method === 'POST'), false);
      assert.deepEqual(await turn(handler, model('loaded-ok')), []);
      const small = await turn(handler, model('loaded-small'));
      assert.match(small[0][0], /loaded in LM Studio with 4096 tokens of context, too small for YunusPi.*lms unload loaded-small.*lms load loaded-small --context-length 65536/);
      assert.equal(lm.hits.filter((hit) => hit.method === 'POST').length, 1, 'the user\'s instance is never unloaded or reloaded');
      const refused = await turn(handler, model('refused'));
      assert.match(refused[1][0], /could not load refused: LM Studio says no/);
      assert.deepEqual(await turn(handler, model('qwen', 65536, 'other')), [], 'another kind of server is none of its business');
      assert.deepEqual(await turn(handler, model('not-in-lm-studio')), [], 'an id LM Studio does not have is left to the request');
      assert.deepEqual(await turn(handler, undefined), []);
      runtime.close();
    });
    await lm.close();
    const port = await closedPort();
    await withAgent({ 'models.json': { providers: { lmstudio: { baseUrl: `http://127.0.0.1:${port}` } } } }, async (dir) => {
      const { pi, handlers } = host();
      const runtime = registerLocalModels(pi, dir, { installDeps: deps });
      const notes = await turn(handlers.before_agent_start, model('qwen'));
      assert.deepEqual(notes.map(([text]) => text), ['LM Studio is not running. Start it with /local-models start lmstudio, or press Start under Settings > Local models.']);
      runtime.close();
    });
  } finally { await lm.close().catch(() => {}); }
});

test('PI_LOCAL_MODELS=off registers no load handler; isLocalProvider knows this computer and configured servers', async () => {
  const { deps } = fakeInstallDeps();
  await withAgent({ 'settings.json': { localModels: { servers: [{ id: 'box-vllm', kind: 'openai', baseUrl: `http://${[192, 168, 1, 20].join('.')}:8000/v1` }] } } }, async (dir) => {
    process.env.PI_LOCAL_MODELS = 'off';
    const off = host();
    registerLocalModels(off.pi, dir, { installDeps: deps }).close();
    assert.equal(off.handlers.before_agent_start, undefined);
    delete process.env.PI_LOCAL_MODELS;
    const { pi } = host();
    const runtime = registerLocalModels(pi, dir, { installDeps: deps });
    assert.deepEqual(
      ['lmstudio', 'ollama-local', 'box-vllm', 'openai', 'anthropic'].map((provider) => isLocalProvider({ provider })),
      [true, true, true, false, false],
    );
    assert.equal(isLocalProvider({ provider: 'custom', baseUrl: 'http://127.0.0.1:9000/v1' }), true);
    assert.equal(isLocalProvider({ provider: 'custom', baseUrl: 'https://api.example.com/v1' }), false);
    runtime.close();
  });
});

test('/local-models start works for the detected servers only, starts nothing else and then lists the models', async () => {
  const port = await closedPort();
  const { deps, state } = fakeInstallDeps({ files: lmsFiles(port), commands: { '/home/user/.lmstudio/bin/lms ls --json': lmsRows }, answering: (_url, fake) => fake.started.length > 0 });
  await withAgent({}, async (dir) => {
    const { pi } = host();
    const runtime = registerLocalModels(pi, dir, { installDeps: deps });
    await runtime.ready;
    const said = [];
    const ctx = { ui: { notify: (text, level) => said.push([level, text]) }, modelRegistry: { refresh: async () => {} } };
    const handler = localModelsHandler(runtime, { reservedIds: () => new Set(), save: async () => {} });
    await handler('start box-vllm', ctx);
    await handler('start', ctx);
    assert.deepEqual(state.started, []);
    assert.match(said[0][1], /works for the servers found on this computer: lmstudio, ollama-local/);
    await handler('start lmstudio', ctx);
    assert.deepEqual(state.started, ['/home/user/.lmstudio/bin/lms server start']);
    assert.ok(said.some(([, text]) => text.startsWith('Starting LM Studio')));
    assert.ok(said.some(([, text]) => text.includes(`LM Studio is running at http://127.0.0.1:${port}`)));
    runtime.close();
  });
});
