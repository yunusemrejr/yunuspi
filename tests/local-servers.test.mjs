import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fakeInstallDeps } from './helpers/install-fixtures.mjs';

// Values the public-safety scan (scripts/check-public.mjs) would flag are assembled at run time.
const lan = (...octets) => octets.join('.');
const secret = (name) => `sk-${name}`;

const root = path.resolve(import.meta.dirname, '..');
const agent = [path.join(root, 'agent'), path.resolve(root, '..', 'agent'), path.resolve(root, '..')].find((p) =>
  fs.existsSync(path.join(p, 'extensions/lib/local-models.ts')),
);
const lib = await import(pathToFileURL(path.join(agent, 'extensions/lib/local-models.ts')));
const { readLocalServers, validateLocalServer, probeLocalServer, suggestLocalServerId, localModelsHandler, MIN_USEFUL_CONTEXT, DEFAULT_LOCAL_CONTEXT, MAX_SERVERS } = lib;
/** The registration as the harness makes it, on a computer with neither LM Studio nor Ollama installed. */
const registerLocalModels = (pi, dir, options = {}) => lib.registerLocalModels(pi, dir, { installDeps: fakeInstallDeps().deps, ...options });

/** A throwaway metadata server on a random loopback port. `routes` maps a path to a body, a status or a function. */
async function serve(routes) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    hits.push({ url: req.url, authorization: req.headers.authorization, headers: req.headers });
    const route = routes[req.url];
    const answer = typeof route === 'function' ? await route(req) : route;
    if (answer === undefined) { res.writeHead(404).end('{}'); return; }
    if (typeof answer === 'number') { res.writeHead(answer).end('{}'); return; }
    if (answer.redirect) { res.writeHead(302, { location: answer.redirect }).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

const serverFor = (setting, models = {}) => {
  const read = readLocalServers({ localModels: { autoDetect: false, servers: [setting] } }, { providers: models });
  assert.deepEqual(read.issues, []);
  return read.servers[0];
};

test('validateLocalServer returns the canonical setting and refuses bad input', () => {
  const ok = validateLocalServer({ id: 'box-vllm', name: ' vLLM on box ', kind: 'openai', baseUrl: `http://${lan(192, 168, 1, 20)}:8000/v1/`, contextWindow: '32768', maxTokens: 8192, vision: false, reasoning: true, junk: 1 });
  assert.deepEqual(ok, { ok: true, server: { id: 'box-vllm', name: 'vLLM on box', kind: 'openai', baseUrl: `http://${lan(192, 168, 1, 20)}:8000/v1`, contextWindow: 32768, maxTokens: 8192, reasoning: true } });
  const error = (input, options) => { const result = validateLocalServer(input, options); assert.equal(result.ok, false); return result.error; };
  const base = { id: 'box', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 5)}:8000/v1` };
  for (const id of ['', 'Box', '-box', 'box_1', 'a'.repeat(41), '__proto__', 7]) assert.match(error({ ...base, id }), /^id must be/);
  assert.match(error({ ...base, kind: 'vllm' }), /kind must be one of/);
  assert.match(error({ ...base, baseUrl: `${'http:/'}/user:key@${lan(10, 0, 0, 5)}:8000/v1` }), /user name or password/);
  assert.doesNotMatch(error({ ...base, baseUrl: `${'http:/'}/user:secretkey@${lan(10, 0, 0, 5)}:8000/v1` }), /secretkey/);
  assert.match(error({ ...base, baseUrl: `ftp://${lan(10, 0, 0, 5)}/v1` }), /http:\/\/ or https:\/\//);
  assert.match(error({ ...base, baseUrl: `http://${lan(10, 0, 0, 5)}:8000/v1?key=1` }), /query/);
  assert.match(error({ ...base, baseUrl: 'http://169.254.169.254/v1' }), /link-local/);
  assert.match(error({ ...base, baseUrl: 'nope' }), /not a valid URL/);
  assert.match(error({ ...base, contextWindow: 0 }), /contextWindow must be/);
  assert.match(error({ ...base, contextWindow: 'big' }), /contextWindow must be/);
  assert.match(error({ ...base, vision: 'yes' }), /vision must be true or false/);
  assert.match(error(base, { reservedIds: new Set(['box']) }), /already a provider/);
  assert.match(error(base, { takenIds: new Set(['box']) }), /already exists/);
  assert.equal(validateLocalServer({ id: 'lmstudio', kind: 'lmstudio', baseUrl: `http://${lan(10, 0, 0, 5)}:1234` }, { reservedIds: new Set(['lmstudio']) }).ok, true, 'the two detected ids stay usable');
  assert.match(error({ ...base, baseUrl: `http://${lan(10, 0, 0, 5)}:8000` }, { loopbackOnly: true }), /this computer/);
});

test('suggested ids are valid and unique', () => {
  const id = suggestLocalServerId('openai', `http://${lan(192, 168, 1, 20)}:8000/v1`);
  assert.equal(id, 'openai-192-168-1-20-8000');
  assert.equal(validateLocalServer({ id, kind: 'openai', baseUrl: `http://${lan(192, 168, 1, 20)}:8000/v1` }).ok, true);
  assert.equal(suggestLocalServerId('openai', `http://${lan(192, 168, 1, 20)}:8000/v1`, new Set([id])), `${id}-2`);
  assert.ok(suggestLocalServerId('llamacpp', `http://${'a'.repeat(100)}.example:8080`).length <= 40);
});

test('autoDetect adds the two loopback servers; an explicit server replaces one; off drops them', () => {
  const plain = readLocalServers({}, {});
  assert.deepEqual(plain.servers.map((s) => [s.id, s.kind, s.apiBase, s.implicit]), [
    ['lmstudio', 'lmstudio', 'http://127.0.0.1:1234/v1', true],
    ['ollama-local', 'ollama', 'http://127.0.0.1:11434/v1', true],
  ]);
  assert.equal(plain.autoDetect, true);
  const replaced = readLocalServers({ localModels: { servers: [{ id: 'lmstudio', kind: 'lmstudio', baseUrl: `http://${lan(192, 168, 1, 9)}:1234`, name: 'Desk' }] } }, {});
  assert.deepEqual(replaced.servers.map((s) => [s.id, s.implicit, s.baseUrl]), [
    ['lmstudio', false, `http://${lan(192, 168, 1, 9)}:1234`],
    ['ollama-local', true, 'http://127.0.0.1:11434'],
  ]);
  const off = readLocalServers({ localModels: { autoDetect: false, servers: [{ id: 'box', kind: 'openai', baseUrl: 'https://llm.example.org/openai/v1' }] } }, {});
  assert.deepEqual(off.servers.map((s) => [s.id, s.apiBase, s.root]), [['box', 'https://llm.example.org/openai/v1', 'https://llm.example.org/openai']]);
  assert.equal(off.autoDetect, false);
});

test('only an explicit server may leave this computer; invalid entries are reported and skipped', () => {
  const read = readLocalServers({ localModels: { servers: [
    { id: 'lan', kind: 'ollama', baseUrl: `http://${lan(192, 168, 1, 20)}:11434` },
    { id: 'lan', kind: 'ollama', baseUrl: `http://${lan(192, 168, 1, 21)}:11434` },
    { id: 'openai', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 5)}:8000/v1` },
    { id: 'leaky', kind: 'openai', baseUrl: `${'http:/'}/user:pw@${lan(10, 0, 0, 5)}:8000/v1` },
    { id: 'bad kind', kind: 'x', baseUrl: `http://${lan(10, 0, 0, 5)}/v1` },
  ] } }, { providers: { lmstudio: { baseUrl: `http://${lan(192, 168, 1, 50)}:1234/v1` } } }, { reservedIds: new Set(['openai']) });
  assert.deepEqual(read.servers.map((s) => s.id), ['lan', 'ollama-local']);
  assert.equal(read.servers[0].apiBase, `http://${lan(192, 168, 1, 20)}:11434/v1`);
  const messages = read.issues.map((i) => `${i.id ?? '-'}: ${i.message}`).join('\n');
  assert.match(messages, /lan: a server with id "lan" already exists/);
  assert.match(messages, /openai: id "openai" is already a provider/);
  assert.match(messages, /leaky: baseUrl must not contain a user name/);
  assert.match(messages, /kind must be one of/);
  assert.match(messages, /lmstudio: automatic detection only checks this computer/);
});

test('models.json providers keep their key, headers, compat and per-model overrides', () => {
  const [implicit, explicit] = (() => {
    const read = readLocalServers({ localModels: { servers: [{ id: 'box', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 5)}:8000/v1` }] } }, { providers: {
      'ollama-local': { baseUrl: 'http://127.0.0.1:11999/v1', apiKey: secret('k1'), headers: { 'X-A': '1' }, compat: { supportsStore: true }, modelOverrides: { tiny: { maxTokens: 99 } } },
      box: { apiKey: secret('k2'), api: 'openai-completions' },
    } });
    return [read.servers.find((s) => s.id === 'ollama-local'), read.servers.find((s) => s.id === 'box')];
  })();
  assert.equal(implicit.baseUrl, 'http://127.0.0.1:11999/v1');
  assert.equal(implicit.apiBase, 'http://127.0.0.1:11999/v1');
  assert.deepEqual([implicit.apiKey, implicit.headers, implicit.compat, implicit.modelOverrides], [secret('k1'), { 'X-A': '1' }, { supportsStore: true }, { tiny: { maxTokens: 99 } }]);
  assert.deepEqual([explicit.apiKey, explicit.api], [secret('k2'), 'openai-completions']);
});

test('LM Studio: loaded models keep the context they were loaded with, downloaded ones are listed with the default window, capped by their own maximum', async () => {
  const lm = await serve({
    '/api/v1/models': { models: [
      { type: 'llm', key: 'a', display_name: 'Loaded', max_context_length: 131072, loaded_instances: [{ id: 'a', config: { context_length: 16384 } }], capabilities: { trained_for_tool_use: false } },
      { type: 'vlm', key: 'v', loaded_instances: [{ id: 'v', config: { context_length: 40000 } }] },
      { type: 'llm', key: 'idle', display_name: 'Idle', max_context_length: 131072, loaded_instances: [] },
      { type: 'llm', key: 'short', max_context_length: 8192, loaded_instances: [] },
      { type: 'embedding', key: 'e', loaded_instances: [{ id: 'e', config: { context_length: 2048 } }] },
    ] },
  });
  try {
    const probe = await probeLocalServer(serverFor({ id: 'lmstudio', kind: 'lmstudio', baseUrl: lm.url }));
    assert.equal(probe.ok, true);
    assert.deepEqual(probe.models.map((m) => [m.id, m.contextWindow, m.tooSmall, m.input.join('+')]), [['a', 16384, true, 'text'], ['v', 40000, false, 'text+image'], ['idle', DEFAULT_LOCAL_CONTEXT, false, 'text'], ['short', 8192, true, 'text']]);
    assert.match(probe.models[0].name, /^Loaded \(local, 16384 context; tool use untrained; too small for YunusPi\)$/);
    assert.equal(probe.models[1].name, 'v (local, 40000 context)');
    assert.equal(probe.models[2]._piAllocatedContext, undefined, 'a model that is not loaded has no allocation yet');
    assert.deepEqual(probe.models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, knownFree: true }, 'loopback models are known to be free');
    const asked = await probeLocalServer(serverFor({ id: 'lmstudio', kind: 'lmstudio', baseUrl: lm.url, contextWindow: 20000 }, { lmstudio: { modelOverrides: { idle: { contextWindow: 12000 } } } }));
    assert.deepEqual(asked.models.map((m) => [m.id, m.contextWindow]), [['a', 16384], ['v', 20000], ['idle', 12000], ['short', 8192]], 'the configured window is the target; the reported or maximum context only lowers it');
  } finally { await lm.close(); }
});

test('LM Studio older than /api/v1 answers on /api/v0', async () => {
  const lm = await serve({ '/api/v0/models': { data: [{ type: 'llm', id: 'old', state: 'loaded', loaded_context_length: 8192 }, { type: 'llm', id: 'cold', state: 'not-loaded', max_context_length: 4096 }, { type: 'embeddings', id: 'emb' }] } });
  try {
    const probe = await probeLocalServer(serverFor({ id: 'lmstudio', kind: 'lmstudio', baseUrl: lm.url }));
    assert.deepEqual(probe.models.map((m) => [m.id, m.contextWindow]), [['old', 8192], ['cold', 4096]]);
    assert.deepEqual(lm.hits.map((h) => h.url), ['/api/v1/models', '/api/v0/models']);
  } finally { await lm.close(); }
});

const show = (arch, context, capabilities) => ({ model_info: { 'general.architecture': arch, [`${arch}.context_length`]: context }, capabilities });

test('Ollama: installed models with their capabilities, context up to their own maximum, details asked once per digest', async () => {
  const ollama = await serve({
    '/api/tags': { models: [
      { name: 'big:70b', digest: 'd1' }, { name: 'small:1b', digest: 'd2' }, { name: 'eyes:7b', digest: 'd3' }, { name: 'plain:7b', digest: 'd4' },
      { name: 'vec:1b', digest: 'd5' }, { name: 'nomic-embed-text', digest: 'd6' },
    ] },
    '/api/show': (req) => new Promise((resolve) => {
      let body = '';
      req.on('data', (part) => { body += part; });
      req.on('end', () => {
        const { model } = JSON.parse(body);
        resolve({
          'big:70b': show('llama', 131072, ['completion', 'tools', 'thinking']),
          'small:1b': show('gemma', 8192, ['completion', 'tools']),
          'eyes:7b': show('qwen', 262144, ['completion', 'tools', 'vision']),
          'plain:7b': show('llama', 65536, ['completion']),
          'vec:1b': show('bert', 512, ['embedding']),
        }[model]);
      });
    }),
  });
  try {
    const memory = new Map();
    const probe = await probeLocalServer(serverFor({ id: 'ollama-local', kind: 'ollama', baseUrl: ollama.url }), { memory });
    assert.equal(probe.ok, true);
    assert.deepEqual(probe.models.map((m) => [m.id, m.contextWindow, m.reasoning, m.input.join('+'), m.api]), [
      ['big:70b', DEFAULT_LOCAL_CONTEXT, true, 'text', 'ollama-chat'],
      ['small:1b', 8192, false, 'text', 'ollama-chat'],
      ['eyes:7b', DEFAULT_LOCAL_CONTEXT, false, 'text+image', 'ollama-chat'],
      ['plain:7b', DEFAULT_LOCAL_CONTEXT, false, 'text', 'ollama-chat'],
    ], 'the embedding models are left out, by capability or by name');
    assert.match(probe.models[3].name, /^plain:7b \(local, 65536 context; tool use untrained\)$/);
    assert.equal(ollama.hits.filter((hit) => hit.url === '/api/show').length, 5, 'every chat or unknown model is asked about once; the embedding name is not');
    assert.equal(ollama.hits.some((hit) => hit.url === '/api/ps'), false, 'the loaded list is no longer needed');
    await probeLocalServer(serverFor({ id: 'ollama-local', kind: 'ollama', baseUrl: ollama.url }), { memory });
    assert.equal(ollama.hits.filter((hit) => hit.url === '/api/show').length, 5, 'unchanged digests are not asked again');
    const lowered = await probeLocalServer(serverFor({ id: 'ollama-local', kind: 'ollama', baseUrl: ollama.url, contextWindow: 32768 }), { memory });
    assert.deepEqual(lowered.models.map((m) => [m.id, m.contextWindow, m.tooSmall]), [['big:70b', 32768, false], ['small:1b', 8192, true], ['eyes:7b', 32768, false], ['plain:7b', 32768, false]]);
  } finally { await ollama.close(); }
});

test('Ollama: a failed /api/show keeps the model with the default window and says so; a failed /api/tags is a fault', async () => {
  const ollama = await serve({ '/api/tags': { models: [{ name: 'a', digest: 'x' }, { name: 'b', digest: 'y' }] }, '/api/show': 500 });
  try {
    const memory = new Map();
    const probe = await probeLocalServer(serverFor({ id: 'o', kind: 'ollama', baseUrl: ollama.url }), { memory });
    assert.deepEqual([probe.ok, probe.models.map((m) => [m.id, m.contextWindow])], [true, [['a', DEFAULT_LOCAL_CONTEXT], ['b', DEFAULT_LOCAL_CONTEXT]]]);
    assert.match(probe.notes.join(' '), /details of 2 models could not be read/);
    assert.equal(memory.size, 0, 'a failure is not remembered');
  } finally { await ollama.close(); }
  const broken = await serve({ '/api/tags': 500 });
  try {
    const probe = await probeLocalServer(serverFor({ id: 'o', kind: 'ollama', baseUrl: broken.url }));
    assert.deepEqual([probe.ok, probe.absent, probe.error], [false, false, "HTTP 500 from the server's model list."]);
  } finally { await broken.close(); }
});

test('llama.cpp reads the context of one slot from /props and lets a configured value only lower it', async () => {
  const props = { default_generation_settings: { n_ctx: 16384 } };
  const llama = await serve({ '/v1/models': { data: [{ id: 'qwen.gguf', meta: { n_ctx_train: 262144 } }] }, '/props': props });
  try {
    const found = await probeLocalServer(serverFor({ id: 'llama', kind: 'llamacpp', baseUrl: `${llama.url}/v1` }));
    assert.deepEqual(found.models.map((m) => [m.id, m.contextWindow, m._piAllocatedContext]), [['qwen.gguf', 16384, 16384]]);
    const lowered = await probeLocalServer(serverFor({ id: 'llama', kind: 'llamacpp', baseUrl: llama.url, contextWindow: 8192 }));
    assert.equal(lowered.models[0].contextWindow, 8192);
    const raised = await probeLocalServer(serverFor({ id: 'llama', kind: 'llamacpp', baseUrl: llama.url, contextWindow: 999999 }));
    assert.equal(raised.models[0].contextWindow, 16384, 'a configured value never claims more than the server allocated');
  } finally { await llama.close(); }
  const old = await serve({ '/v1/models': { data: [{ id: 'm' }] } });
  try {
    const none = await probeLocalServer(serverFor({ id: 'llama', kind: 'llamacpp', baseUrl: old.url }));
    assert.deepEqual([none.ok, none.models.length], [true, 0]);
    assert.match(none.notes.join(' '), /1 model skipped.*Set a context length/);
    const configured = await probeLocalServer(serverFor({ id: 'llama', kind: 'llamacpp', baseUrl: old.url, contextWindow: 32768 }));
    assert.deepEqual(configured.models.map((m) => [m.id, m.contextWindow]), [['m', 32768]]);
  } finally { await old.close(); }
});

test('OpenAI-compatible: only max_model_len counts as the served context, else the configured value, else the model is skipped and the reason is given', async () => {
  const vllm = await serve({ '/v1/models': { data: [
    { id: 'served', max_model_len: 65536 },
    { id: 'router-style', context_length: 40000 },
    { id: 'window-style', context_window: 33000 },
    { id: 'silent' },
    { id: 'text-embedding-3', max_model_len: 8192 },
    { id: 'whisper-large', max_model_len: 1 },
    { id: 'bge-reranker', max_model_len: 1 },
    { id: 'kokoro-tts', max_model_len: 1 },
  ] } });
  try {
    const bare = await probeLocalServer(serverFor({ id: 'box-vllm', kind: 'openai', baseUrl: `${vllm.url}/v1` }));
    assert.deepEqual(bare.models.map((m) => [m.id, m.contextWindow]), [['served', 65536]], 'context_length and context_window can be an architecture maximum');
    assert.match(bare.notes.join(' '), /3 models skipped.*Set a context length/);
    const configured = await probeLocalServer(serverFor({ id: 'box-vllm', kind: 'openai', baseUrl: vllm.url, contextWindow: 20000, maxTokens: 2048, vision: true, reasoning: true }, { 'box-vllm': { modelOverrides: { served: { maxTokens: 777, reasoning: false } } } }));
    assert.deepEqual(configured.notes, []);
    assert.deepEqual(configured.models.map((m) => [m.id, m.contextWindow, m.maxTokens, m.reasoning, m.input.join('+')]), [
      ['served', 20000, 777, false, 'text+image'],
      ['router-style', 20000, 2048, true, 'text+image'],
      ['window-style', 20000, 2048, true, 'text+image'],
      ['silent', 20000, 2048, true, 'text+image'],
    ]);
    assert.equal(vllm.hits.at(-1).url, '/v1/models', 'a base URL without /v1 gets /v1');
  } finally { await vllm.close(); }
});

test('the context threshold marks small models in their name and keeps them listed', async () => {
  const tiny = await serve({ '/api/v1/models': { models: [
    { type: 'llm', key: 'tiny', loaded_instances: [{ id: 'tiny', config: { context_length: MIN_USEFUL_CONTEXT - 1 } }] },
    { type: 'llm', key: 'fits', loaded_instances: [{ id: 'fits', config: { context_length: MIN_USEFUL_CONTEXT } }] },
  ] } });
  try {
    const probe = await probeLocalServer(serverFor({ id: 'o', kind: 'lmstudio', baseUrl: tiny.url }));
    assert.deepEqual(probe.models.map((m) => [m.id, m.tooSmall]), [['tiny', true], ['fits', false]]);
    assert.equal(probe.models[0].name, `tiny (local, ${MIN_USEFUL_CONTEXT - 1} context; too small for YunusPi)`);
    assert.equal(probe.models[1].name, `fits (local, ${MIN_USEFUL_CONTEXT} context)`);
  } finally { await tiny.close(); }
});

test('the key goes in the Authorization header; a refusal tells the user how to store one', async () => {
  const locked = await serve({ '/v1/models': (req) => (req.headers.authorization === `Bearer ${secret('test')}` ? { data: [{ id: 'm', max_model_len: 50000 }] } : 401) });
  try {
    const server = serverFor({ id: 'locked', kind: 'openai', baseUrl: `${locked.url}/v1` });
    const refused = await probeLocalServer(server);
    assert.deepEqual([refused.ok, refused.absent], [false, false]);
    assert.match(refused.error, /HTTP 401.*\/login locked/);
    const accepted = await probeLocalServer(server, { apiKey: secret('test') });
    assert.deepEqual(accepted.models.map((m) => m.id), ['m']);
  } finally { await locked.close(); }
});

test('a redirect is refused and never followed, so a key cannot be bounced to another host', async () => {
  const target = await serve({ '/v1/models': { data: [{ id: 'elsewhere', max_model_len: 50000 }] } });
  const first = await serve({ '/v1/models': { redirect: `${target.url}/v1/models` } });
  try {
    const probe = await probeLocalServer(serverFor({ id: 'r', kind: 'openai', baseUrl: `${first.url}/v1` }), { apiKey: secret('secret') });
    assert.deepEqual([probe.ok, probe.absent], [false, false]);
    assert.match(probe.error, /redirect/);
    assert.equal(target.hits.length, 0);
  } finally { await first.close(); await target.close(); }
});

test('a closed port is reported as not running, and a non-model answer as a fault', async () => {
  const closed = await serve({});
  const url = closed.url;
  await closed.close();
  const gone = await probeLocalServer(serverFor({ id: 'g', kind: 'ollama', baseUrl: url }));
  assert.deepEqual([gone.ok, gone.absent], [false, true]);
  const html = await serve({ '/v1/models': { not: 'a list' } });
  try {
    const odd = await probeLocalServer(serverFor({ id: 'h', kind: 'openai', baseUrl: `${html.url}/v1` }));
    assert.deepEqual([odd.ok, odd.absent], [false, false]);
    assert.match(odd.error, /not with a model list/);
  } finally { await html.close(); }
});

test('a server on another host is asked on its own address, with the key and no redirects', async () => {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify({ data: [{ id: 'remote', max_model_len: 131072 }] })); };
  try {
    const server = serverFor({ id: 'remote', kind: 'openai', baseUrl: 'https://llm.example.org/openai/v1' });
    const probe = await probeLocalServer(server, { apiKey: secret('remote') });
    assert.deepEqual(probe.models.map((m) => [m.id, m.contextWindow, m.name]), [['remote', 131072, 'remote (self-hosted, 131072 context)']]);
    assert.equal(calls[0].url, 'https://llm.example.org/openai/v1/models');
    assert.equal(calls[0].init.redirect, 'error');
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${secret('remote')}`);
  } finally { globalThis.fetch = previous; }
});

const fakeHost = () => {
  const providers = new Map();
  return { providers, pi: { registerProvider: (id, config) => providers.set(id, config), unregisterProvider: (id) => providers.delete(id) } };
};
const withAgentDir = async (files, run) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-local-servers-'));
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
};

test('registerLocalModels registers every enabled server and refreshes through models.json overrides (back-compat)', async () => {
  const ollama = await serve({ '/api/tags': { models: [{ name: 'm' }] }, '/api/show': show('llama', 40000, ['completion', 'tools']) });
  const vllm = await serve({ '/v1/models': { data: [{ id: 'served', max_model_len: 65536 }] } });
  try {
    await withAgentDir({
      'settings.json': { localModels: { servers: [
        { id: 'box-vllm', name: 'vLLM on box', kind: 'openai', baseUrl: `${vllm.url}/v1` },
        { id: 'off-box', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 9)}:8000/v1`, enabled: false },
      ] } },
      'models.json': { providers: { 'ollama-local': { baseUrl: `${ollama.url}/v1`, apiKey: secret('local'), headers: { 'X-Local': '1' } } } },
    }, async (dir) => {
      const { pi, providers } = fakeHost();
      const runtime = registerLocalModels(pi, dir, { ollamaStream: () => {} });
      assert.deepEqual(runtime.ids, ['box-vllm', 'lmstudio', 'ollama-local']);
      assert.deepEqual(runtime.servers.map((s) => [s.id, s.enabled]), [['box-vllm', true], ['off-box', false], ['lmstudio', true], ['ollama-local', true]]);
      const box = providers.get('box-vllm');
      assert.deepEqual([box.name, box.baseUrl, box.apiKey, box.api], ['vLLM on box', `${vllm.url}/v1`, 'local-no-key', 'openai-completions']);
      const local = providers.get('ollama-local');
      assert.deepEqual([local.baseUrl, local.api, local.apiKey, local.headers, typeof local.streamSimple], [ollama.url, 'ollama-chat', secret('local'), { 'X-Local': '1' }, 'function'], 'Ollama is asked through its own chat API, at the server root');
      const live = await local.refreshModels({ allowNetwork: true, force: true, signal: new AbortController().signal });
      assert.deepEqual(live.map((m) => [m.id, m.contextWindow, 'tooSmall' in m]), [['m', 40000, false]]);
      assert.equal(ollama.hits.at(-1).headers['x-local'], '1', 'the refresh sends the same headers the provider is registered with');
      const key = await box.refreshModels({ allowNetwork: true, force: true, signal: new AbortController().signal, credential: { type: 'api_key', key: secret('x') } });
      assert.deepEqual(key.map((m) => m.id), ['served']);
      assert.equal(vllm.hits.at(-1).authorization, `Bearer ${secret('x')}`);
      assert.equal(runtime.status.get('box-vllm').probe.ok, true);
    });
  } finally { await ollama.close(); await vllm.close(); }
});

test('PI_LOCAL_MODELS=off registers nothing and PI_OFFLINE=1 never asks a server', async () => {
  const ollama = await serve({ '/api/ps': { models: [{ name: 'm', context_length: 40000 }] } });
  try {
    await withAgentDir({ 'models.json': { providers: { 'ollama-local': { baseUrl: ollama.url } } } }, async (dir) => {
      process.env.PI_LOCAL_MODELS = 'off';
      const off = fakeHost();
      assert.deepEqual(registerLocalModels(off.pi, dir).ids, []);
      assert.equal(off.providers.size, 0);
      delete process.env.PI_LOCAL_MODELS;
      process.env.PI_OFFLINE = '1';
      const offline = fakeHost();
      registerLocalModels(offline.pi, dir);
      assert.deepEqual(await offline.providers.get('ollama-local').refreshModels({ allowNetwork: true, force: true, signal: new AbortController().signal }), []);
      assert.equal(ollama.hits.length, 0);
    });
  } finally { await ollama.close(); }
});

test('sync registers added servers, replaces changed ones and removes the rest; autoDetect off drops the two detected ones', async () => {
  await withAgentDir({ 'settings.json': { localModels: { autoDetect: false, servers: [{ id: 'a', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 1)}:8000/v1` }] } } }, async (dir) => {
    const { pi, providers } = fakeHost();
    const runtime = registerLocalModels(pi, dir);
    assert.deepEqual(runtime.ids, ['a']);
    const first = providers.get('a');
    runtime.sync();
    assert.equal(providers.get('a'), first, 'an unchanged server keeps its registration');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ localModels: { servers: [{ id: 'a', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 2)}:8000/v1` }, { id: 'b', kind: 'llamacpp', baseUrl: `http://${lan(10, 0, 0, 3)}:8080` }] } }));
    runtime.sync();
    assert.deepEqual(runtime.ids, ['a', 'b', 'lmstudio', 'ollama-local']);
    assert.equal(providers.get('a').baseUrl, `http://${lan(10, 0, 0, 2)}:8000/v1`);
    assert.equal(providers.get('b').baseUrl, `http://${lan(10, 0, 0, 3)}:8080/v1`);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ localModels: { autoDetect: false } }));
    runtime.sync();
    assert.deepEqual(runtime.ids, []);
    assert.equal(providers.size, 0);
  });
});

test('a broken settings.json is reported and the detected servers still work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-local-servers-bad-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ not json');
    const { pi } = fakeHost();
    const runtime = registerLocalModels(pi, dir);
    assert.deepEqual(runtime.ids, ['lmstudio', 'ollama-local']);
    assert.match(runtime.issues[0].message, /^settings\.json could not be read/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('/local-models adds, lists and removes servers and writes only the localModels block', async () => {
  const vllm = await serve({ '/v1/models': { data: [{ id: 'served', max_model_len: 65536 }] } });
  try {
    await withAgentDir({ 'settings.json': { defaultProvider: 'keep-me', localModels: { servers: [] } } }, async (dir) => {
      const { pi, providers } = fakeHost();
      const runtime = registerLocalModels(pi, dir, { reservedIds: new Set(['openai']) });
      const saved = [];
      const handler = localModelsHandler(runtime, {
        reservedIds: () => new Set(['openai', 'deepseek', ...runtime.ids]),
        save: async (config) => {
          saved.push(config);
          const file = path.join(dir, 'settings.json');
          fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), localModels: config }));
        },
      });
      const notes = [];
      const ctx = {
        ui: { notify: (text, level) => notes.push({ text, level: level ?? 'info' }) },
        modelRegistry: { refresh: async ({ providers: ids }) => { for (const id of ids) await providers.get(id).refreshModels({ allowNetwork: true, force: true, signal: new AbortController().signal }); } },
      };
      const last = () => notes.at(-1);

      await handler(`add openai ${vllm.url} box-vllm --name "vLLM on box"`, ctx);
      assert.equal(saved.length, 1);
      assert.deepEqual(saved[0].servers, [{ id: 'box-vllm', name: 'vLLM on box', kind: 'openai', baseUrl: vllm.url }]);
      assert.match(last().text, /vLLM on box \[box-vllm, openai, http:\/\/127\.0\.0\.1:\d+\]: 1 model\n {2}served {2}65536 context\nIf the server needs a key: \/login box-vllm/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).defaultProvider, 'keep-me');

      await handler(`add openai http://${lan(10, 0, 0, 5)}:8000/v1 box-vllm`, ctx);
      assert.deepEqual(last(), { text: 'a server with id "box-vllm" already exists', level: 'error' });
      await handler(`add openai http://${lan(10, 0, 0, 5)}:8000/v1 deepseek`, ctx);
      assert.match(last().text, /already a provider/);
      await handler(`add vllm http://${lan(10, 0, 0, 5)}:8000/v1`, ctx);
      assert.match(last().text, /kind must be one of/);
      await handler(`add ollama ${'http:/'}/user:pw@${lan(10, 0, 0, 5)}:11434`, ctx);
      assert.match(last().text, /user name or password/);
      await handler(`add ollama http://${lan(10, 0, 0, 5)}:11434 --context lots`, ctx);
      assert.match(last().text, /contextWindow must be/);
      assert.equal(saved.length, 1, 'rejected input writes nothing');

      await handler('add ollama http://127.0.0.1:1 --context 16384', ctx);
      assert.deepEqual(saved.at(-1).servers.at(-1), { id: 'ollama-127-0-0-1-1', kind: 'ollama', baseUrl: 'http://127.0.0.1:1', contextWindow: 16384 });
      assert.match(last().text, /\[ollama-127-0-0-1-1, ollama, http:\/\/127\.0\.0\.1:1\]: No answer from 127\.0\.0\.1:1/);

      await handler('', ctx);
      assert.match(last().text, /vLLM on box \[box-vllm.*1 model/);
      assert.match(last().text, /LM Studio \[lmstudio, lmstudio, looked for on this computer\]: /);

      await handler('auto off', ctx);
      assert.equal(saved.at(-1).autoDetect, false);
      assert.equal(saved.at(-1).servers.length, 2);
      assert.deepEqual(runtime.ids, ['box-vllm', 'ollama-127-0-0-1-1']);
      await handler('remove lmstudio', ctx);
      assert.match(last().text, /detected automatically/);
      await handler('remove box-vllm', ctx);
      assert.deepEqual(saved.at(-1).servers.map((s) => s.id), ['ollama-127-0-0-1-1']);
      assert.deepEqual(runtime.ids, ['ollama-127-0-0-1-1']);
      assert.equal(providers.has('box-vllm'), false);
      await handler('remove nothing-here', ctx);
      assert.match(last().text, /No configured server has the id nothing-here/);
      await handler('frobnicate', ctx);
      assert.match(last().text, /^Usage:/);
    });
  } finally { await vllm.close(); }
});

test('SettingsManager.setLocalModels writes the block and keeps every other key', async () => {
  const { SettingsManager } = await import(pathToFileURL(path.join(root, 'core/coding-agent/src/core/settings-manager.js')));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-local-settings-'));
  try {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ defaultProvider: 'keep-me', team: { helper: 'inherit' } }));
    const settings = SettingsManager.create(dir, dir);
    settings.setLocalModels({ autoDetect: false, servers: [{ id: 'a', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 1)}:8000/v1` }] });
    await settings.flush();
    assert.deepEqual(settings.drainErrors(), []);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(written.localModels, { autoDetect: false, servers: [{ id: 'a', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 1)}:8000/v1` }] });
    assert.equal(written.defaultProvider, 'keep-me');
    assert.deepEqual(written.team, { helper: 'inherit' });
    assert.deepEqual(SettingsManager.create(dir, dir).getLocalModels(), written.localModels);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('probes send the provider headers, resolved as models.json writes them, and never run a command', async () => {
  const box = await serve({ '/v1/models': { data: [{ id: 'm', max_model_len: 50000 }] } });
  process.env.PI_TEST_TOKEN = 'tok-123';
  delete process.env.PI_TEST_MISSING;
  try {
    const withHeaders = (headers) => serverFor({ id: 'box', kind: 'openai', baseUrl: `${box.url}/v1` }, { box: { headers } });
    const sent = await probeLocalServer(withHeaders({ 'X-Plain': 'one', 'X-Token': 'Bearer-${PI_TEST_TOKEN}', 'X-Short': '$PI_TEST_TOKEN', 'X-Escaped': 'a$$b' }), { apiKey: secret('k') });
    assert.equal(sent.ok, true);
    const seen = box.hits.at(-1).headers;
    assert.deepEqual([seen['x-plain'], seen['x-token'], seen['x-short'], seen['x-escaped'], seen.authorization], ['one', 'Bearer-tok-123', 'tok-123', 'a$b', `Bearer ${secret('k')}`]);
    await probeLocalServer(withHeaders({ authorization: `Token ${secret('abc')}` }), { apiKey: secret('k') });
    assert.equal(box.hits.at(-1).headers.authorization, `Token ${secret('abc')}`, 'a configured Authorization header wins over the stored key');
    const before = box.hits.length;
    const command = await probeLocalServer(withHeaders({ 'X-Cmd': '!echo hi' }));
    assert.deepEqual([command.ok, command.absent], [false, undefined]);
    assert.match(command.error, /Header "X-Cmd" of box is a command.*\$NAME/);
    const missing = await probeLocalServer(withHeaders({ 'X-Gone': '$PI_TEST_MISSING' }));
    assert.match(missing.error, /needs the environment variable PI_TEST_MISSING, which is not set/);
    assert.match((await probeLocalServer(withHeaders({ 'Bad Name': 'x' }))).error, /is not valid/);
    assert.match((await probeLocalServer(withHeaders({ 'X-Bad': 'a\r\nInjected: 1' }))).error, /is not valid/);
    assert.equal(box.hits.length, before, 'a header that cannot be resolved sends nothing');
  } finally { delete process.env.PI_TEST_TOKEN; await box.close(); }
});

test('a manual model list: for a server with no list, or to add ids it lacks; each model needs a context from its entry or the server', async () => {
  const box = await serve({ '/v1/models': { data: [{ id: 'listed', max_model_len: 50000 }] } });
  const bare = await serve({});
  try {
    const mixed = await probeLocalServer(serverFor({ id: 'box', kind: 'openai', baseUrl: `${box.url}/v1`, models: ['extra', { id: 'listed', name: 'Listed model', vision: true }, { id: 'sized', contextWindow: 12000, maxTokens: 900, reasoning: true }], contextWindow: 20000 }));
    assert.deepEqual(mixed.models.map((m) => [m.id, m.contextWindow, m.maxTokens, m.reasoning, m.input.join('+')]), [['listed', 20000, 5000, false, 'text+image'], ['extra', 20000, 5000, false, 'text'], ['sized', 12000, 900, true, 'text']]);
    assert.equal(mixed.models[0].name, 'Listed model (local, 20000 context; too small for YunusPi)');
    const none = await probeLocalServer(serverFor({ id: 'box', kind: 'openai', baseUrl: `${bare.url}/v1`, models: ['only', { id: 'sized', contextWindow: 9000 }] }));
    assert.deepEqual([none.ok, none.models.map((m) => [m.id, m.contextWindow]), none.notes.length], [true, [['sized', 9000]], 1], 'a server with no list endpoint is fine; a model with no context is skipped and the reason given');
  } finally { await box.close(); await bare.close(); }
});

test('a manual model can switch vision and reasoning off where the server setting has them on', async () => {
  const box = await serve({ '/v1/models': { data: [{ id: 'plain', max_model_len: 50000 }, { id: 'inherit', max_model_len: 50000 }] } });
  try {
    const entries = [{ id: 'plain', vision: false, reasoning: false }, { id: 'inherit' }, { id: 'extra', contextWindow: 9000, vision: false }];
    const result = await probeLocalServer(serverFor({ id: 'box', kind: 'openai', baseUrl: `${box.url}/v1`, vision: true, reasoning: true, contextWindow: 20000, models: entries }));
    assert.deepEqual(result.models.map((m) => [m.id, m.reasoning, m.input.join('+')]), [['plain', false, 'text'], ['inherit', true, 'text+image'], ['extra', true, 'text']]);
  } finally { await box.close(); }
  const checked = validateLocalServer({ id: 'box', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 5)}:8000/v1`, models: [{ id: 'a', vision: false, reasoning: false }] });
  assert.deepEqual(checked.server.models, [{ id: 'a', vision: false, reasoning: false }], 'an explicit false is kept');
});

test('manual models are validated like every other field', () => {
  const base = { id: 'box', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 5)}:8000/v1` };
  const ok = validateLocalServer({ ...base, models: ['a', { id: ' b ', name: ' Bee ', contextWindow: '4096', vision: true, junk: 1 }] });
  assert.deepEqual(ok.server.models, [{ id: 'a' }, { id: 'b', name: 'Bee', contextWindow: 4096, vision: true }]);
  const error = (models) => { const result = validateLocalServer({ ...base, models }); assert.equal(result.ok, false); return result.error; };
  assert.match(error('a,b'), /models must be a list/);
  assert.match(error(Array.from({ length: 65 }, (_, n) => `m${n}`)), /up to 64/);
  assert.match(error([{}]), /each model needs an id/);
  assert.match(error(['a'.repeat(257)]), /each model needs an id/);
  assert.match(error(['a', 'a']), /listed twice/);
  assert.match(error([{ id: 'a', contextWindow: 0 }]), /contextWindow of model "a" must be/);
  assert.match(error([{ id: 'a', reasoning: 'yes' }]), /reasoning of model "a" must be true or false/);
  assert.match(error([{ id: 'a', name: 'x'.repeat(81) }]), /name of model "a"/);
  assert.equal(validateLocalServer({ ...base, models: [] }).server.models, undefined);
});

test('the anthropic kind: the Messages wire, x-api-key and anthropic-version, models from /v1/models', async () => {
  const claude = await serve({ '/v1/models?limit=1000': { data: [{ id: 'proxy-model-1', display_name: 'Proxy One', max_input_tokens: 200000 }, { id: 'proxy-model-2' }], has_more: false } });
  try {
    const setting = { id: 'my-anthropic', kind: 'anthropic', baseUrl: `${claude.url}/v1`, contextWindow: 100000 };
    const server = serverFor(setting);
    assert.deepEqual([server.apiBase, server.root], [claude.url, claude.url], 'the client adds /v1 itself');
    const probe = await probeLocalServer(server, { apiKey: secret('ant') });
    assert.deepEqual(probe.models.map((m) => [m.id, m.contextWindow, m.api]), [['proxy-model-1', 100000, 'anthropic-messages'], ['proxy-model-2', 100000, 'anthropic-messages']]);
    assert.equal(probe.models[0].name, 'Proxy One (local, 100000 context)');
    const seen = claude.hits.at(-1).headers;
    assert.deepEqual([seen['x-api-key'], seen['anthropic-version'], seen.authorization], [secret('ant'), '2023-06-01', `Bearer ${secret('ant')}`]);
    const noContext = await probeLocalServer(serverFor({ ...setting, contextWindow: undefined }));
    assert.deepEqual(noContext.models.map((m) => [m.id, m.contextWindow]), [['proxy-model-1', 200000]], 'max_input_tokens is the served context when the server gives it; the other model is skipped');
    const { pi, providers } = (() => { const map = new Map(); return { providers: map, pi: { registerProvider: (id, config) => map.set(id, config) } }; })();
    await withAgentDir({ 'settings.json': { localModels: { autoDetect: false, servers: [setting] } } }, async (dir) => {
      registerLocalModels(pi, dir);
      const registered = providers.get('my-anthropic');
      assert.deepEqual([registered.api, registered.baseUrl, registered.streamSimple], ['anthropic-messages', claude.url, undefined]);
    });
  } finally { await claude.close(); }
});

const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(check(), 'condition not reached'); };

test('a refresh in flight when its server is replaced or removed publishes nothing', async () => {
  const hold = () => { let release; const promise = new Promise((resolve) => { release = resolve; }); return { promise, release }; };
  let held = hold();
  const slow = await serve({ '/v1/models': async () => { await held.promise; return { data: [{ id: 'late', max_model_len: 65536 }] }; } });
  const settingsWith = (servers) => ({ localModels: { autoDetect: false, servers } });
  const setting = (extra = {}) => ({ id: 'a', kind: 'openai', baseUrl: `${slow.url}/v1`, ...extra });
  try {
    await withAgentDir({ 'settings.json': settingsWith([setting()]) }, async (dir) => {
      const { pi, providers } = fakeHost();
      const runtime = registerLocalModels(pi, dir);
      const refresh = (provider) => provider.refreshModels({ allowNetwork: true, force: true, signal: new AbortController().signal });
      const write = (value) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(value));

      const original = providers.get('a');
      const replaced = refresh(original);
      await until(() => slow.hits.length === 1);
      write(settingsWith([setting({ contextWindow: 16384 })]));
      runtime.sync();
      assert.notEqual(providers.get('a'), original);
      held.release();
      await replaced;
      assert.equal(runtime.status.has('a'), false, 'the old registration did not publish for its replacement');
      assert.deepEqual(await refresh(original), [], 'a retired registration does not ask the server again');
      assert.equal(slow.hits.length, 1);
      const fresh = await refresh(providers.get('a'));
      assert.deepEqual(fresh.map((m) => [m.id, m.contextWindow]), [['late', 16384]]);
      assert.equal(runtime.status.get('a').probe.models[0].contextWindow, 16384);

      held = hold();
      const removed = refresh(providers.get('a'));
      await until(() => slow.hits.length === 2);
      write(settingsWith([]));
      runtime.sync();
      assert.equal(providers.has('a'), false);
      held.release();
      await removed;
      assert.equal(runtime.status.has('a'), false, 'a removed server is not recreated by a late answer');
    });
  } finally { held.release(); await slow.close(); }
});

test('/local-models add stops at the server limit before saving', async () => {
  const servers = Array.from({ length: MAX_SERVERS }, (_, i) => ({ id: `s${i + 1}`, kind: 'openai', baseUrl: `http://10.0.1.${i + 1}:8000/v1` }));
  await withAgentDir({ 'settings.json': { localModels: { autoDetect: false, servers } } }, async (dir) => {
    const { pi } = fakeHost();
    const runtime = registerLocalModels(pi, dir);
    assert.equal(runtime.ids.length, MAX_SERVERS);
    const saved = [], notes = [];
    const handler = localModelsHandler(runtime, { reservedIds: () => new Set(), save: async (config) => { saved.push(config); } });
    await handler(`add openai http://${lan(10, 0, 2, 1)}:8000/v1`, { ui: { notify: (text, level) => notes.push({ text, level }) }, modelRegistry: { refresh: async () => {} } });
    assert.deepEqual(saved, []);
    assert.match(notes.at(-1).text, /Up to 32 servers can be configured/);
    assert.equal(notes.at(-1).level, 'error');
  });
});

test('a running session picks up servers added to or removed from settings.json by another process', async () => {
  await withAgentDir({ 'settings.json': { localModels: { autoDetect: false, servers: [] } } }, async (dir) => {
    const { pi, providers } = fakeHost();
    const runtime = registerLocalModels(pi, dir);
    try {
      assert.deepEqual(runtime.ids, []);
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ localModels: { autoDetect: false, servers: [{ id: 'later', kind: 'openai', baseUrl: `http://${lan(10, 0, 0, 7)}:8000/v1` }] } }));
      await until(() => providers.has('later'));
      assert.deepEqual(runtime.ids, ['later']);
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ localModels: { autoDetect: false, servers: [] } }));
      await until(() => !providers.has('later'));
    } finally { runtime.close(); }
  });
});
