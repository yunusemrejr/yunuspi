import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openRouterMemoryEmbedder, configuredMemoryEmbedder, embedMemory, validMemoryVectors, DEFAULT_MEMORY_EMBEDDING_MODEL } from '../agent/extensions/lib/project-memory-embedder.ts';
import { openProjectStore } from '../agent/extensions/lib/project-vector-store.ts';
import { indexEvent, indexFile, reindexEmbeddings, redactSecrets } from '../agent/extensions/lib/project-memory-index.ts';
import { retrieveProjectMemory, retrieveFamily, retrieveFamilyViews } from '../agent/extensions/lib/project-memory-retrieve.ts';
import { recallProjectContext, PROJECT_MEMORY_RECALL } from '../agent/extensions/lib/project-memory-context.ts';
import piVectorMemory from '../agent/extensions/pi-vector-memory.ts';
import { createAdaptiveExecutionController, registerAdaptiveExecution } from '../agent/extensions/lib/adaptive-execution.ts';
import { sessionObservability } from '../agent/extensions/lib/session-observability.ts';

// Node 22 ends a test file once only unreferenced timers remain, and these deadline tests run on those.
const keepAlive = setInterval(() => {}, 1_000);
test.after(() => clearInterval(keepAlive));

const response = (vectors, model = 'Qwen/Qwen3-Embedding-8B', usage = { prompt_tokens: 12, cost: 0.000001 }) => new Response(JSON.stringify({ model, data: vectors.map((embedding, index) => ({ index, embedding })).reverse(), usage }));
const remote = (fetchImpl, extra = {}) => openRouterMemoryEmbedder({ env: {}, key: () => 'synthetic-key', fetch: fetchImpl, ...extra });
const local = (id = 'needle3', fn = async texts => texts.map(() => [1, 0])) => ({ id, backend: 'needle', model: id, embed: fn });
function storeFor(t, name = 'project') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-spaces-'));
  const db = path.join(dir, 'memory.sqlite');
  const store = openProjectStore(db, { projectId: name });
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, db, dir };
}
const remember = (store, text, embedder, extra = {}) => indexEvent(store, store.projectId, { kind: 'decision', text, ...extra }, { embedder });
const put = (store, id, embedder = 'needle3', embedding = [1, 0], text = `Historical architectural evidence for ${id}`) => store.upsertChunk({ id, project_id: store.projectId, source_type: 'decision', text, content_hash: id, embedder, embedding });
const waitFor = async (ready, tries = 200) => {
  for (let i = 0; i < tries; i++) {
    if (await ready()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for async flush');
};

test('project recall observes cancellation triggered inside the recall hook and handles late rejection', async t => {
  const owner=sessionObservability(),previous=owner[PROJECT_MEMORY_RECALL],controller=new AbortController();
  t.after(()=>{if(previous===undefined)delete owner[PROJECT_MEMORY_RECALL];else owner[PROJECT_MEMORY_RECALL]=previous;});
  let rejectLate,guard;
  owner[PROJECT_MEMORY_RECALL]=async(_cwd,_query,role,signal)=>{
    assert.equal(role,'observer'); controller.abort(); assert.equal(signal.aborted,true);
    return new Promise((_resolve,reject)=>{rejectLate=reject;});
  };
  try {
    const pending=recallProjectContext('/synthetic/project','Recall the architecture constraints for this task','observer',controller.signal);
    assert.equal(await Promise.race([pending,new Promise((_resolve,reject)=>{guard=setTimeout(()=>reject(Error('recall missed cancellation')),500);})]),'');
    rejectLate(Error('late memory transport rejection'));await new Promise(resolve=>setImmediate(resolve));
  } finally {clearTimeout(guard);}
});

test('automatic indexing retains local semantics during a remote outage and backfills the selected space incrementally', async t => {
 const {store}=storeFor(t);let calls=0,localCalls=0,now=0,healthy=false;
 const remoteBackend=remote(async(_url,opts)=>{calls++;return healthy?response(JSON.parse(opts.body).input.map(()=>[0,1,0])):new Response('',{status:503});},{now:()=>now});
 const e=configuredMemoryEmbedder({}, {openrouter:remoteBackend,needle:local('needle3',async texts=>{localCalls++;return texts.map(()=>[1,0]);})});
 await remember(store,'Reuse existing orchestration owners instead of adding parallel services.');
 await remember(store,'Keep the established subsystem boundary for independent review.');
 const first=await reindexEmbeddings(store,e,{fallback:true});
 assert.equal(first.embedded,0);assert.equal(first.fallbackEmbedded,2);assert.equal(first.remaining,2);
 assert.equal(store.embeddingSpaces().find(s=>s.id==='needle3').count,2);
 const recalled=await retrieveProjectMemory(store,'Existing design contracts',{embedder:e,rerank:false});
 assert.ok(recalled.stats.degraded.includes('compatible-local-fallback'));
 assert.equal(calls,1,'cooldown prevents another remote request');
 const before=localCalls;const retry=await reindexEmbeddings(store,e,{fallback:true});
 assert.equal(retry.fallbackEmbedded,0);assert.equal(localCalls,before,'unchanged local fallback vectors are reused');
 healthy=true;now=61000;
 const resumed=await reindexEmbeddings(store,e,{limit:1});
 assert.equal(resumed.embedded,1);assert.equal(resumed.remaining,1);
 assert.equal(store.embeddingSpaces().find(s=>s.id==='needle3').count,1);
 assert.equal(store.embeddingSpaces().find(s=>s.id===e.id).dim,3);
 assert.equal((await reindexEmbeddings(store,e)).remaining,0);
 assert.equal(store.embeddingSpaces().find(s=>s.id==='needle3').count,0);
});

test('explicit remote migrations and cancelled indexing never substitute another vector space', async t=>{
 const {store}=storeFor(t);let localCalls=0;
 await remember(store,'A durable historical constraint remains lexically available.');
 const e=configuredMemoryEmbedder({}, {openrouter:remote(async()=>new Response('',{status:503})),needle:local('needle3',async()=>{localCalls++;return [[1,0]];})});
 const result=await reindexEmbeddings(store,e);
 assert.equal(result.fallbackEmbedded,0);assert.equal(localCalls,0);assert.equal(store.counts().embedded,0);
 assert.equal((await reindexEmbeddings(store,e,{fallback:true,signal:AbortSignal.abort()})).cancelled,true);
 assert.equal(localCalls,0);assert.equal(store.lexicalSearch('durable',5).length,1);
 const {describeIntelligenceActivity}=await import('../agent/extensions/lib/activity-indicators.ts');
 const activity=describeIntelligenceActivity('ml.project-memory.embedding',{decision:'unavailable',reason:'timeout',durationMs:8000});
 assert.equal(activity.status,'skip');assert.match(activity.detail,/timeout/);assert.match(activity.detail,/lexical retrieval remains available/);
 assert.doesNotMatch(activity.detail,/local.*fallback/);
});

test('OpenRouter uses embeddings endpoint, default model, ordered batches, dedupe and actual usage', async () => {
  const bodies = [];
  const e = remote(async (url, opts) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/embeddings');
    assert.equal(opts.method, 'POST'); assert.equal(opts.redirect, 'error');
    const body = JSON.parse(opts.body); bodies.push(body);
    return response(body.input.map(text => [Number(text.split(' ').at(-1)) + 1, 1, 0]));
  });
  const input = Array.from({ length: 35 }, (_, i) => `durable note ${i}`);
  const result = await embedMemory(e, [...input, input[0]]);
  assert.equal(result.space.model, DEFAULT_MEMORY_EMBEDDING_MODEL);
  assert.equal(result.space.backend, 'openrouter'); assert.equal(result.space.dim, 3);
  assert.deepEqual(bodies.map(b => b.input.length), [16, 16, 3]);
  assert.ok(bodies.every(b => b.model === DEFAULT_MEMORY_EMBEDDING_MODEL && b.encoding_format === 'float'));
  assert.deepEqual(result.vectors[34], [35, 1, 0]); assert.deepEqual(result.vectors[35], result.vectors[0]);
  result.vectors[0][0] = 999;
  assert.deepEqual(await e.embed([input[0]]), [[1, 1, 0]], 'cached vectors cannot be mutated by callers');
  assert.equal(bodies.length, 3); assert.equal(e.status().tokens, 36); assert.equal(e.status().calls, 3);
  assert.ok(e.status().costUsd > 0); assert.equal(e.status().cacheHits, 1);
});

test('configurable embedding model has its own full vector-space identity', async () => {
  const e = remote(async (_url, opts) => { const b = JSON.parse(opts.body); assert.equal(b.model, 'example/embedding-v2'); return response([[0, 1]], b.model); }, { env: { PI_MEMORY_EMBEDDING_MODEL: 'example/embedding-v2' } });
  assert.equal((await embedMemory(e, ['architecture convention'])).space.id, 'openrouter:example/embedding-v2:v1');
});

test('remote boundary redacts credentials, environment secrets, headers and private keys before truncation', async () => {
  const env = { APP_TOKEN: 'short-secret-value', MY_API_KEY: 'synthetic-env-key-value' };
  const token = 'ak_' + 'x'.repeat(28);
  const input = token + '\nAuthorization: Bearer supersecret\npassword="synthetic small secret" token=abc123 credentials: xyz987\nhttps://u:' + 'pw@example.test/\neyJhbGciOiJIUzI1NiJ9.eyJzZWNyZXQiOiJtZSJ9.signature\nshort-secret-value synthetic-env-key-value synthetic-key\n-----BEGIN ' + 'PRIVATE KEY-----\nPRIVATE MATERIAL\n-----END PRIVATE KEY-----';
  let sent;
  const e = remote(async (_url, opts) => { sent = JSON.parse(opts.body).input[0]; return response([[1, 1]]); }, { env });
  assert.ok(await e.embed([input]));
  for (const secret of [token, 'supersecret', 'small secret', 'abc123', 'xyz987', 'u:pw', 'signature', 'short-secret-value', 'synthetic-env-key-value', 'synthetic-key', 'PRIVATE MATERIAL']) assert.ok(!sent.includes(secret), secret);
  assert.match(sent, /redacted/);
  assert.match(redactSecrets('API_KEY: "synthetic-small"'), /redacted/);
});

for (const [name, fetchImpl, reason] of [
  ['authentication', async () => new Response('', { status: 401 }), 'http-401'],
  ['rate limit', async () => new Response('', { status: 429, headers: { 'retry-after': '12' } }), 'http-429'],
  ['provider outage', async () => new Response('', { status: 503 }), 'http-503'],
  ['model unavailable', async () => new Response('', { status: 404 }), 'http-404'],
  ['network', async () => { throw Error('private provider echo'); }, 'network-or-json'],
  ['malformed JSON', async () => new Response('{'), 'network-or-json'],
  ['empty response', async () => response([]), 'partial-batch'],
  ['partial batch', async () => response([[1, 0]]), 'partial-batch'],
  ['NaN', async () => response([[NaN, 1], [1, 0]]), 'malformed-vectors'],
  ['infinite', async () => response([[Infinity, 1], [1, 0]]), 'malformed-vectors'],
  ['zero vector', async () => response([[0, 0], [1, 0]]), 'malformed-vectors'],
  ['unequal dimension', async () => response([[1, 0], [1, 0, 0]]), 'malformed-vectors'],
  ['wrong model', async () => response([[1, 0], [1, 0]], 'other/model'), 'model-mismatch'],
  ['duplicate index', async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] })), 'invalid-index'],
]) test(`OpenRouter ${name} degrades and cools without leaking response text`, async () => {
  let calls = 0, now = 0;
  const e = remote((...args) => { calls++; return fetchImpl(...args); }, { now: () => now });
  assert.equal(await e.embed(['historical issue', 'architectural convention']), null);
  assert.equal(e.status().lastError, reason);
  assert.equal(await e.embed(['another request']), null); assert.equal(calls, 1);
  assert.equal(e.status().state, 'cooling');
  now = 300_001; await e.embed(['a later request']); assert.equal(calls, 2);
});

test('no key, offline, invalid config, cancelled input and sparse vectors never request', async () => {
  let calls = 0; const fetch = async () => { calls++; return response([[1]]); };
  for (const opts of [{ key: () => undefined }, { env: { PI_OFFLINE: 'true' } }, { model: 'bad model' }]) {
    const e = remote(fetch, opts); assert.equal(await e.embed(['some durable fact']), null); assert.ok(e.status().lastError);
  }
  const c = new AbortController(); c.abort();
  assert.equal(await remote(fetch).embed(['some durable fact'], { signal: c.signal }), null);
  assert.equal(calls, 0);
  assert.equal(validMemoryVectors(new Array(2), 2), false);
  assert.equal(validMemoryVectors([[1, , 2]], 1), false);
});

test('deadline and cancellation abort HTTP, release active slot, and never cache partial batches', async () => {
  const waiting = async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const e = remote(waiting, { timeoutMs: 15 });
  assert.equal(await e.embed(['durable fact']), null); assert.equal(e.status().lastError, 'timeout');
  const c = new AbortController(), cancelled = remote(waiting);
  const pending = cancelled.embed(['durable fact'], { signal: c.signal }); c.abort();
  assert.equal(await pending, null); assert.equal(cancelled.status().lastError, 'cancelled'); assert.equal(cancelled.status().retryInMs, 0);
  let calls = 0;
  const partial = remote(async (_url, { body }) => { calls++; return calls === 1 ? response(JSON.parse(body).input.map(() => [1, 0])) : response([]); });
  assert.equal(await partial.embed(Array.from({ length: 17 }, (_, i) => `fact ${i}`)), null);
  assert.equal(await partial.embed(['fact 0']), null, 'the first successful batch is not falsely cached after an incomplete operation');
});

test('dimensions are observed then pinned, including across later requests', async () => {
  let dim = 3;
  const e = remote(async () => response([new Array(dim).fill(1)]));
  assert.equal((await e.embed(['first document']))[0].length, 3);
  dim = 4; assert.equal(await e.embed(['second document']), null);
  assert.equal(e.status().lastError, 'dimension-mismatch'); assert.equal(e.status().dimension, 3);
});

test('auto is local-first, pins a space, uses remote only when local is unavailable', async () => {
  let healthy = true, remoteCalls = 0;
  const n = local('needle3', async texts => healthy ? texts.map(() => [1, 0]) : null);
  const r = remote(async (_url, { body }) => { remoteCalls++; return response(JSON.parse(body).input.map(() => [0, 1])); });
  const auto = configuredMemoryEmbedder({ PI_MEMORY_EMBEDDER: 'auto' }, { needle: n, openrouter: r });
  assert.equal((await embedMemory(auto, ['first useful fact'])).space.id, 'needle3'); assert.equal(remoteCalls, 0);
  healthy = false; assert.equal(await embedMemory(auto, ['later fact']), null); assert.equal(remoteCalls, 0, 'no per-query model switching');
  const fallback = configuredMemoryEmbedder({ PI_MEMORY_EMBEDDER: 'auto' }, { needle: n, openrouter: r });
  assert.equal((await embedMemory(fallback, ['first useful fact'])).space.model, DEFAULT_MEMORY_EMBEDDING_MODEL);
  healthy = true; assert.equal((await embedMemory(fallback, ['second useful fact'])).space.backend, 'openrouter');
  assert.equal(configuredMemoryEmbedder({ PI_MEMORY_EMBEDDER: 'needle' }, { needle: n, openrouter: r }), n);
  assert.equal((await embedMemory(configuredMemoryEmbedder({}, { needle: n, openrouter: r }), ['default remote recall'])).space.model, DEFAULT_MEMORY_EMBEDDING_MODEL);
  assert.equal((await embedMemory(configuredMemoryEmbedder({ PI_MEMORY_EMBEDDER: 'invalid' }), ['text'])), null);
});

test('Needle and Qwen vectors coexist without cross-model or cross-dimension comparison', async t => {
  const { store } = storeFor(t);
  put(store, 'needle', 'needle3', [1, 0], 'Old local vector about cache reuse');
  const e = remote(async (_url, { body }) => response(JSON.parse(body).input.map(() => [1, 0])));
  await remember(store, 'Stable remote architectural decisions', e);
  assert.equal(store.embeddingSpaces().length, 2);
  assert.deepEqual(store.vectorSearch([1, 0]), [], 'dimension alone is not a space');
  assert.deepEqual(store.vectorSearch([1, 0], { embedder: 'needle3' }).map(h => h.id), ['needle']);
  const result = await retrieveProjectMemory(store, 'paraphrased design guidance', { embedder: e, rerank: false });
  assert.equal(result.stats.vector, 1); assert.ok(!result.hits.some(h => h.chunk.id === 'needle' && h.signals.vectorRank !== null));
  assert.equal(store.setEmbedding('needle', 'needle3', [1, 0, 0]), false);
  assert.equal(store.setEmbedding('needle', 'needle3', [0, 1], undefined, 'wrong-hash'), false);
  assert.ok(store.getChunk('needle').embedded_at);
});

test('explicit remote selection falls back only to compatible stored Needle vectors, then lexical', async t => {
  const { store } = storeFor(t); put(store, 'needle', 'needle3', [1, 0], 'Exact memory of regression and cache reuse');
  const failed = remote(async () => { throw Error('outage'); });
  const e = configuredMemoryEmbedder({ PI_MEMORY_EMBEDDER: 'openrouter' }, { needle: local(), openrouter: failed });
  const result = await retrieveProjectMemory(store, 'memory regression', { embedder: e, rerank: false });
  assert.equal(failed.status().calls, 0, 'never embed a query when this remote space has no documents');
  assert.equal(result.stats.space, 'needle3'); assert.ok(result.stats.degraded.includes('compatible-local-fallback'));
  const lexical = await retrieveProjectMemory(store, 'regression', { embedder: configuredMemoryEmbedder({ PI_MEMORY_EMBEDDER: 'openrouter' }, { needle: local('needle3', async () => null), openrouter: failed }), rerank: false });
  assert.equal(lexical.hits[0].chunk.id, 'needle'); assert.equal(lexical.stats.vector, 0);
});

test('model switching backfills unchanged hashes in bounded resumable batches', async t => {
  const { store } = storeFor(t);
  for (let i = 0; i < 20; i++) put(store, `old${i}`);
  let calls = 0; const e = remote(async (_url, { body }) => { calls++; return response(JSON.parse(body).input.map(() => [0, 1, 1])); });
  const first = await reindexEmbeddings(store, e, { limit: 7 });
  assert.equal(first.embedded, 7); assert.equal(first.remaining, 13); assert.equal(calls, 1);
  const c = new AbortController(); c.abort();
  assert.equal((await reindexEmbeddings(store, e, { limit: 7, signal: c.signal })).cancelled, true);
  assert.equal(calls, 1);
  const next = await reindexEmbeddings(store, e, { limit: 20 });
  assert.equal(next.embedded, 13); assert.equal(next.remaining, 0); assert.equal(calls, 2);
  assert.equal((await reindexEmbeddings(store, e)).embedded, 0); assert.equal(calls, 2);
  assert.equal(store.counts().chunks, 20); assert.equal(store.embeddingSpaces().find(s => s.id === 'needle3').count, 0);
  const changed = remote(async (_url, { body }) => response(JSON.parse(body).input.map(() => [1, 0])), { model: 'other/model' });
  // A model echo must match the override, otherwise migration leaves old vectors intact.
  assert.equal((await reindexEmbeddings(store, changed)).embedded, 0);
  assert.equal(store.embeddingSpaces().find(s => s.id === e.id).count, 20);
});

test('persisted remote dimension mismatch falls back to compatible local vectors', async t => {
  const { store } = storeFor(t);
  const r = remote(async () => response([[1, 0, 0]]));
  put(store, 'remote', r.id, [1, 0]);
  put(store, 'local', 'needle3', [0, 1]);
  const result = await retrieveProjectMemory(store, 'earlier architectural constraints', {
    embedder: configuredMemoryEmbedder({}, { openrouter: r, needle: local() }), rerank: false,
  });
  assert.equal(result.stats.space, 'needle3');
  assert.ok(result.stats.degraded.includes('dimension-mismatch'));
  assert.ok(result.stats.degraded.includes('compatible-local-fallback'));
  assert.ok(result.hits.every(hit => hit.chunk.id !== 'remote' || hit.signals.vectorRank === null));
});

test('legacy secret paths cannot consume the bounded backfill allowance', async t => {
  const { store } = storeFor(t);
  store.upsertChunk({ id: 'secret', project_id: store.projectId, source_type: 'decision', source_path: '.env', importance: 1,
    text: 'A legacy configuration entry must stay local', content_hash: 'legacy-secret' });
  const durable = await remember(store, 'Durable public architectural constraints');
  const inputs = [];
  const r = remote(async (_url, { body }) => { inputs.push(...JSON.parse(body).input); return response([[1, 0]]); });
  const result = await reindexEmbeddings(store, r, { limit: 1 });
  assert.equal(result.embedded, 1); assert.equal(result.remaining, 0);
  assert.ok(inputs.every(text => !text.includes('legacy configuration')));
  assert.equal(store.getChunk('secret').has_embedding, false);
  await remember(store, 'A new configuration entry must also stay local', r, { path: 'credentials.json' });
  assert.equal(r.status().calls, 1);
  assert.equal(store.lexicalSearch('the a and of to with in is are for we our durable constraints')[0].id, durable.ids[0]);
});

test('interrupted migration resumes from the next incompatible chunk without redoing successful batches', async t => {
  const { store } = storeFor(t); for (let i = 0; i < 35; i++) put(store, `old${i}`);
  let calls = 0; const c = new AbortController();
  const e = remote(async (_url, { body }) => { calls++; if (calls === 2) c.abort(); return response(JSON.parse(body).input.map(() => [1, 1])); });
  const first = await reindexEmbeddings(store, e, { limit: 35, signal: c.signal });
  assert.equal(first.embedded, 16); assert.equal(first.remaining, 19); assert.equal(first.cancelled, true);
  assert.equal((await reindexEmbeddings(store, e, { limit: 35 })).embedded, 19);
  assert.equal(store.counts().chunks, 35);
});

test('unchanged file indexing backfills incompatible vectors but never repeats compatible embeddings', async t => {
  const { store } = storeFor(t); let calls = 0;
  const input = { path: 'src/route.ts', content: 'export const routeCache = new Map(); // preserve locality and bounded retries' };
  await indexFile(store, store.projectId, input, { embedder: local() });
  const e = remote(async (_url, { body }) => { calls++; return response(JSON.parse(body).input.map(() => [1, 1])); });
  const migrated = await indexFile(store, store.projectId, input, { embedder: e });
  assert.equal(migrated.skippedDup, 1); assert.equal(migrated.embedded, 1); assert.equal(calls, 1);
  await indexFile(store, store.projectId, input, { embedder: e }); assert.equal(calls, 1);
  assert.equal((await indexFile(store, store.projectId, { path: '.env', content: 'PASSWORD=very-secret-data' }, { embedder: e })).inserted, 0);
  await indexEvent(store, store.projectId, { kind: 'tool_result', text: 'Transient terminal output should remain lexical only' }, { embedder: e });
  assert.equal(calls, 1); assert.equal((await reindexEmbeddings(store, e)).embedded, 0);
});

test('family and role views share one query vector; exact identifiers skip embedding and reranking', async t => {
  const a = storeFor(t, 'a').store, b = storeFor(t, 'b').store;
  let calls = 0; const e = { id: 'test', embed: async texts => { calls++; return texts.map(() => [1, 0]); } };
  await remember(a, 'project_memory_reembed maintains migration progress', e, { sourceType: 'bug' });
  await remember(b, 'Reuse abstractions for coordinated architecture changes', e, { sourceType: 'architecture' });
  calls = 0; const family = [{ store: a, relation: 'self' }, { store: b, relation: 'ancestor' }];
  assert.equal((await retrieveFamily(family, 'coherent design coordination', { embedder: e, rerank: false })).hits.length, 2); assert.equal(calls, 1);
  calls = 0; const views = await retrieveFamilyViews(family, 'older lessons remembered indirectly', { embedder: e });
  assert.equal(calls, 1); assert.equal(views.observer[0].chunk.source_type, 'bug'); assert.equal(views.subagent[0].chunk.source_type, 'architecture');
  calls = 0; const exact = await retrieveFamily(family, 'project_memory_reembed', { embedder: e, rerank: { rank: async () => { throw Error('unnecessary rerank'); } } });
  assert.equal(calls, 0); assert.equal(exact.hits[0].chunk.source_type, 'bug');
});

test('schema v1 upgrades add metadata without rebuilding lexical state', t => {
  const { store, db } = storeFor(t); put(store, 'legacy'); store.close();
  const raw = new DatabaseSync(db); raw.exec("DROP TABLE embedding_spaces; ALTER TABLE chunks DROP COLUMN embedded_at; UPDATE meta SET value='1' WHERE key='schema_version'"); raw.close();
  const migrated = openProjectStore(db, { projectId: 'project' });
  assert.equal(migrated.lexicalSearch('historical')[0].id, 'legacy');
  assert.equal(migrated.embeddingSpaces()[0].backend, 'needle'); assert.ok(migrated.getChunk('legacy').embedded_at);
  migrated.close();
});

test('extension exposes status, search and session-scoped recall without service failure', async t => {
  const { dir } = storeFor(t); const hooks = new Map(), tools = new Map();
  const pi = { on: (name, fn) => hooks.set(name, fn), registerTool: def => tools.set(def.name, def), registerCommand() {} };
  const e = remote(async () => new Response('', { status: 503 }));
  piVectorMemory(pi, { env: { PI_PROJECTS_DIR: path.join(dir, 'projects') }, embedder: e });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'fixture' } };
  hooks.get('session_start')({}, ctx);
  const call = (action, params = {}) => tools.get('project_memory').execute('t', { action, ...params }, undefined, undefined, ctx);
  // Memory arrives automatically: a settled prompt persists lexically while the embedding provider is down.
  hooks.get('input')({ source: 'user', text: 'An architecture decision survived a remote provider outage' }, ctx);
  hooks.get('agent_settled')({}, ctx);
  await waitFor(async () => (await call('status')).details.health.lastError === 'http-503');
  const status = await call('status');
  assert.equal(status.details.health.lastError, 'http-503'); assert.equal(status.details.counts.chunks, 1); assert.equal(status.details.counts.embedded, 0);
  assert.match(status.content[0].text, /qwen\/qwen3-embedding-8b/); assert.match(status.content[0].text, /lexical retrieval: healthy/);
  assert.ok((await call('search', { query: 'architecture decision' })).details.hits.length);
  assert.ok((await recallProjectContext(dir, 'architecture decision survived outage', 'observer')).includes('architecture decision'));
  assert.ok(globalThis[PROJECT_MEMORY_RECALL]);
  hooks.get('session_shutdown')({}, ctx); await new Promise(r => setImmediate(r)); assert.equal(globalThis[PROJECT_MEMORY_RECALL], undefined);
});

test('automatic recall preserves lexical history when semantic work consumes its soft deadline',async t=>{
 const keepAlive=setInterval(()=>{},1000);t.after(()=>clearInterval(keepAlive));
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();let queries=0;
 const e=local('fixture',async(texts,opts={})=>{
  if(opts.inputType!=='query')return texts.map(()=>[1,0]);
  queries++;
  return new Promise(resolve=>opts.signal.addEventListener('abort',()=>resolve(null),{once:true}));
 });
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:e});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'deadline'}};
 hooks.get('session_start')({},ctx);
 t.after(()=>hooks.get('session_shutdown')({},ctx));
 hooks.get('input')({source:'user',text:'Reuse architecture decisions and existing routing boundaries.'},ctx);
 hooks.get('agent_settled')({},ctx);
 await waitFor(async()=>(await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx)).details.counts.embedded===1);
 await new Promise(r=>setTimeout(r,20));
 const result=await recallProjectContext(dir,'Find architecture decisions about routing boundaries','observer');
 assert.match(result,/Reuse architecture decisions/);assert.equal(queries,1);
 assert.match(await recallProjectContext(dir,'Find architecture decisions about routing boundaries','subagent'),/Reuse architecture decisions/);
 assert.equal(queries,1,'role consumers share the degraded result, too');
});

test('embedding charges use the existing auxiliary ledger, including paid malformed responses', async () => {
  const receipts = [];
  let valid = true;
  const e = remote(async () => response(valid ? [[1, 0]] : [], undefined, { prompt_tokens: 10, cost: 0.000001 }), { accounting: () => row => receipts.push(row) });
  await e.embed(['first historical fact']); valid = false; await e.embed(['second historical fact']);
  assert.deepEqual(receipts.map(r => r.status), ['pending','completed','pending','failed']);
  const { collectAuxiliaryModelUsage } = await import('../agent/extensions/lib/cost-evidence.ts');
  const usage = collectAuxiliaryModelUsage(receipts.map(data => ({ type: 'custom', customType: 'auxiliary-model-usage-v1', data })));
  assert.equal(usage.rows.length, 2); assert.equal(usage.truncated, false);
  assert.equal(usage.rows.reduce((sum,r) => sum+r.tokens, 0), 20);
  assert.equal(usage.rows.reduce((sum,r) => sum+r.evidence.reported, 0), 0.000002);
});

test('OpenRouter embedding receipts retain separately billed BYOK charges and missing sides', async () => {
  const { collectSessionCost } = await import('../core/coding-agent/src/core/session-accounting.js');
  const fixtures = [
    {usage:{cost:.125, is_byok:true, cost_details:{upstream_inference_cost:.25}}, total:.375, label:'$0.375000'},
    {usage:{cost:0, is_byok:true}, total:0, label:'$0.000+?'},
    {usage:{is_byok:true, cost_details:{upstream_inference_cost:.25}}, total:.25, label:'$0.250000+?'},
    {usage:{cost:0, is_byok:true, cost_details:{upstream_inference_cost:0}}, total:0, label:'$0.000'},
    {usage:{cost:.125, is_byok:false, cost_details:{upstream_inference_cost:.25}}, total:.125, label:'$0.125000'},
    {usage:{cost:.125, is_byok:true, cost_details:{upstream_inference_cost:'0.25'}}, total:.125, label:'$0.125000+?'},
    {usage:{cost:.125, is_byok:true, cost_details:{upstream_inference_cost:.25}}, total:.375, label:'$0.375000', malformed:true},
  ];
  for (const fixture of fixtures) {
    const receipts = [];
    let posts = 0;
    const e = remote(async (url, options) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/embeddings');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      posts++;
      return response(fixture.malformed ? [] : [[1,0]], undefined, {prompt_tokens:10, total_tokens:10, ...fixture.usage});
    }, {accounting:() => receipt => receipts.push(receipt)});
    assert.deepEqual(await e.embed(['Synthetic paid memory']), fixture.malformed ? null : [[1,0]]);
    assert.equal(posts, 1);
    assert.deepEqual(receipts.map(row=>row.status), ['pending', fixture.malformed ? 'failed' : 'completed']);
    assert.equal(receipts[0].id, receipts[1].id);
    const entries = JSON.parse(JSON.stringify(receipts.map(data => ({type:'custom', customType:'auxiliary-model-usage-v1', data}))));
    const cost = collectSessionCost([...entries, ...entries]);
    assert.equal(cost.formatted, fixture.label);
    assert.equal(cost.reported, fixture.total);
    assert.equal(cost.pending, 0);
    assert.equal(e.status().costUsd, fixture.total);
  }
});

test('OpenRouter billing received after cancellation survives without caching the stale vectors', async () => {
  const controller = new AbortController(), entered = Promise.withResolvers(), released = Promise.withResolvers();
  const receipts = [];
  let calls = 0;
  const e = remote(async () => {
    if (++calls === 1) { entered.resolve(); await released.promise; }
    return response([[1,0]], undefined, { prompt_tokens:10, cost:.04 });
  }, { accounting:() => receipt => receipts.push(receipt) });
  const embedding = e.embed(['synthetic billing lifecycle'], { signal:controller.signal });
  await entered.promise;
  controller.abort();
  released.resolve();
  assert.equal(await embedding,null);
  assert.equal(e.status().dimension,0);
  assert.deepEqual(receipts.map(row=>row.status),['pending','cancelled']);
  assert.equal(receipts[0].id,receipts[1].id);
  assert.equal(receipts[1].usage.cost.total,.04);
  assert.deepEqual(await e.embed(['synthetic billing lifecycle']),[[1,0]]);
  assert.equal(calls,2,'the cancelled response did not cache the vectors');
});

test('project memory keeps late billing with the submitting session after owner switch', async t => {
  const { dir } = storeFor(t);
  const a = path.join(dir, 'old'), b = path.join(dir, 'new');
  fs.mkdirSync(a); fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, '.pi-project-id'), 'old');
  fs.writeFileSync(path.join(b, '.pi-project-id'), 'new');
  const previousDir = process.env.PI_CODING_AGENT_DIR, previousKey = process.env.OPENROUTER_API_KEY;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.OPENROUTER_API_KEY = 'synthetic-memory-test';
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = previousKey;
  });
  const sent = Promise.withResolvers(), release = Promise.withResolvers(), terminal = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/embeddings');
    sent.resolve(options.signal);
    await release.promise;
    return response(JSON.parse(options.body).input.map(() => [1,0]), undefined, { prompt_tokens:10, cost:.04 });
  });
  const saved = { old:[], new:[] }, hooks = new Map(), tools = new Map();
  let active = 'old';
  piVectorMemory({ on:(name,hook)=>hooks.set(name,hook), registerTool:tool=>tools.set(tool.name,tool), registerCommand(){},
    appendEntry(){ assert.fail('the bound ledger must own hosted requests'); },
    bindAuxiliaryUsage() {
      const owner = active;
      return receipt => { saved[owner].push(receipt); if(receipt.status !== 'pending') terminal.resolve(); return true; };
    },
  }, { env:{ PI_PROJECTS_DIR:path.join(dir,'projects'), PI_MEMORY_EMBEDDER:'openrouter' } });
  const ctx = cwd => ({ cwd, sessionManager:{ getSessionId:()=>path.basename(cwd) } });
  hooks.get('session_start')({},ctx(a));
  try {
    hooks.get('input')({source:'user',text:'Preserve the existing database ownership and transactional boundaries.'},ctx(a));
    hooks.get('agent_settled')({},ctx(a));
    const networkSignal = await sent.promise;
    assert.deepEqual(saved.old.map(row=>row.status),['pending']);
    active = 'new';
    hooks.get('session_start')({},ctx(b));
    assert.equal(networkSignal.aborted,true);
    release.resolve();
    await terminal.promise;
    assert.deepEqual(saved.old.map(row=>row.status),['pending','cancelled']);
    assert.equal(saved.old[1].usage.cost.total,.04);
    assert.deepEqual(saved.new,[]);
    const status = await tools.get('project_memory').execute('status',{action:'status'},undefined,undefined,ctx(b));
    assert.equal(status.details.counts.embedded,0);
  } finally {
    release.resolve();
    await hooks.get('session_shutdown')({},ctx(b));
  }
});

test('a fork leaves in-flight memory bills with the source session and preserves summary receipts', async () => {
  const { SessionManager } = await import('../core/coding-agent/src/core/session-manager.js');
  const source = SessionManager.inMemory(process.cwd());
  const leaf = source.appendMessage({role:'user',content:'Synthetic branch',timestamp:0});
  const owners = ['project-memory','project-memory-rerank','compaction'];
  for (const owner of owners) source.appendSummaryUsageReceipt({id:owner,owner,status:'pending'});
  const saved = source.getEntries();
  source.createBranchedSession(leaf);
  assert.deepEqual(saved.filter(entry=>entry.accountingOnly).map(entry=>entry.data.owner),owners);
  assert.deepEqual(source.getEntries().filter(entry=>entry.accountingOnly).map(entry=>entry.data.owner),['compaction']);
});

test('session switches fence remote indexing and discard queued records from the previous project', async t => {
  const { dir } = storeFor(t); const projects = path.join(dir, 'projects');
  const a = path.join(dir,'a'), b = path.join(dir,'b'); fs.mkdirSync(a); fs.mkdirSync(b);
  fs.writeFileSync(path.join(a,'.pi-project-id'),'a'); fs.writeFileSync(path.join(b,'.pi-project-id'),'b');
  const hooks = new Map(), tools = new Map(); let release;
  const embedder = local('fixture', async () => new Promise(resolve => { release = () => resolve([[1,0]]); }));
  piVectorMemory({ on: (n,f) => hooks.set(n,f), registerTool: d => tools.set(d.name,d), registerCommand() {} }, { env: { PI_PROJECTS_DIR: projects }, embedder });
  const ctx = cwd => ({ cwd, sessionManager: { getSessionId: () => cwd } });
  hooks.get('session_start')({},ctx(a));
  hooks.get('input')({ source:'user', text:'Private project A historical decision' },ctx(a));
  hooks.get('input')({ source:'user', text:'Another queued project A request' },ctx(a));
  hooks.get('agent_settled')({},ctx(a));
  for(let i=0;i<30&&!release;i++) await new Promise(r=>setImmediate(r));
  hooks.get('session_start')({},ctx(b)); release(); await new Promise(r=>setTimeout(r,5));
  const status = await tools.get('project_memory').execute('t',{action:'status'},undefined,undefined,ctx(b));
  assert.equal(status.details.counts.chunks,0); assert.equal(status.details.queue,0);
  hooks.get('session_shutdown')({},ctx(b)); await new Promise(r=>setImmediate(r));
});

test('settled events persist lexical evidence before one shared embedding batch', async t => {
  const { dir } = storeFor(t), hooks = new Map(), tools = new Map(), calls = [];
  const cwd = path.join(dir, 'events'); fs.mkdirSync(cwd); fs.writeFileSync(path.join(cwd, '.pi-project-id'), 'events');
  let release;
  const e = local('fixture', async texts => { calls.push(texts); return new Promise(resolve => { release = () => resolve(texts.map(() => [1, 0])); }); });
  piVectorMemory({ on: (n,f) => hooks.set(n,f), registerTool: d => tools.set(d.name,d), registerCommand() {} }, { env: { PI_PROJECTS_DIR: path.join(dir,'projects') }, embedder:e });
  const ctx = { cwd, sessionManager: { getSessionId: () => 'events' } };
  hooks.get('session_start')({},ctx);
  for (const text of ['Remember the architectural boundary', 'Keep the regression fix in shared routing', 'Preserve earlier user corrections']) hooks.get('input')({source:'user',text},ctx);
  hooks.get('agent_settled')({},ctx);
  for (let i=0;i<30&&!release;i++) await new Promise(r=>setImmediate(r));
  const status = await tools.get('project_memory').execute('status',{action:'status'},undefined,undefined,ctx);
  assert.equal(status.details.counts.chunks,3); assert.equal(status.details.counts.embedded,0);
  assert.equal(calls.length,1); assert.equal(calls[0].length,3);
  release(); await new Promise(r=>setImmediate(r));
  const after = await tools.get('project_memory').execute('status',{action:'status'},undefined,undefined,ctx);
  assert.equal(after.details.counts.embedded,3);
  hooks.get('session_shutdown')({},ctx); await new Promise(r=>setImmediate(r));
});

function adaptiveMemory(t, task = 'Correct a one-line README spelling typo') {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adaptive-memory-')),projects=path.join(dir,'projects');
 fs.writeFileSync(path.join(dir,'.pi-project-id'),'adaptive-memory');
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'adaptive-session',getSessionFile:()=>path.join(dir,'session.jsonl')}};
 const priorMode=process.env.PI_ADAPTIVE_EXECUTION;process.env.PI_ADAPTIVE_EXECUTION='on';
 const execution=createAdaptiveExecutionController();execution.begin({task},'task');
 const dispose=registerAdaptiveExecution(ctx,()=>execution.profile());
 const hooks=new Map(),tools=new Map(),requests=[],receipts=[];
 const e=remote(async(_url,{body})=>{const payload=JSON.parse(body);requests.push(payload);return response(payload.input.map(()=>[1,0]));},{accounting:()=>receipt=>receipts.push(receipt)});
 piVectorMemory({on:(name,handler)=>hooks.set(name,handler),registerTool:tool=>tools.set(tool.name,tool),registerCommand(){}},{env:{PI_PROJECTS_DIR:projects},embedder:e});
 hooks.get('session_start')({},ctx);
 t.after(async()=>{await hooks.get('session_shutdown')({},ctx);dispose();fs.rmSync(dir,{recursive:true,force:true});priorMode===undefined?delete process.env.PI_ADAPTIVE_EXECUTION:process.env.PI_ADAPTIVE_EXECUTION=priorMode;});
 const call=(name,args={})=>tools.get(name).execute('memory-test',args,undefined,undefined,ctx);
 const status=async()=>(await call('project_memory',{action:'status'})).details;
 const input=text=>hooks.get('input')({source:'interactive',text},ctx);
 const settled=async()=>{hooks.get('agent_settled')({},ctx);await new Promise(resolve=>setImmediate(resolve));};
 const saved=async()=>{const state=await status();return openProjectStore(path.join(projects,state.projectId,'memory.sqlite'),{projectId:state.projectId});};
 return {dir,ctx,hooks,requests,receipts,execution,dispose,call,status,input,settled,saved};
}

test('direct automatic memory flush persists raw text, atoms, lexical recall and provenance with zero remote embeddings',async t=>{
 const f=adaptiveMemory(t);
 const prompt='Correct the one-line orchard README spelling typo and preserve its wording.';
 f.input(prompt);
 f.hooks.get('tool_call')({toolName:'edit',toolCallId:'readme-edit',input:{path:'README.md'}},f.ctx);
 f.hooks.get('tool_result')({toolName:'edit',toolCallId:'readme-edit',isError:false},f.ctx);
 f.hooks.get('agent_end')({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Corrected the orchard README spelling typo and checked the complete file.'}]}]},f.ctx);
 await f.settled();
 f.hooks.get('session_compact')({compactionEntry:{summary:'The orchard README spelling typo was corrected; preserve its existing wording and the observed readback.'}},f.ctx);
 await new Promise(resolve=>setImmediate(resolve));
 await f.settled(); // Existing backlog alone must not start an optional request.
 const status=await f.status();
 assert.equal(status.queue,0);assert.equal(status.counts.chunks,4);assert.equal(status.counts.embedded,0);
 assert.ok(status.atoms.atoms>=4);assert.equal(status.atoms.embedded,0);
 assert.equal(f.requests.length,0);assert.equal(f.receipts.length,0,'no pending auxiliary charge is created');
 const store=await f.saved();
 try {
  const rows=store.listRecent(10);
  assert.ok(rows.some(row=>row.source_type==='user_request'&&row.text===prompt));
  const edited=rows.find(row=>row.source_type==='code');assert.equal(edited.source_path,'README.md');
  const outcome=rows.find(row=>row.title==='Assistant outcome (unverified)');assert.equal(outcome.confidence,.5);assert.equal(outcome.authority,.5);
  assert.ok(rows.some(row=>row.source_type==='session_summary'));
  assert.ok(rows.every(row=>row.session_id==='adaptive-session'&&row.content_hash&&row.timestamp));
  assert.ok(store.lexicalSearch('orchard spelling').length>0);
 } finally {store.close();}
 f.input('Preserve the remaining direct orchard continuity note before shutting down.');
 await f.hooks.get('session_shutdown')({},f.ctx);
 assert.equal(f.requests.length,0,'shutdown drains native lexical work without starting deferred inference');
 const persisted=await f.saved();try{assert.equal(persisted.counts().chunks,5);}finally{persisted.close();}
});

test('disposing a known direct profile during lexical persistence cannot start deferred semantic cleanup',async t=>{
 const f=adaptiveMemory(t);
 f.input('Preserve the orchard README spelling correction and its observed direct readback.');
 f.hooks.get('agent_settled')({},f.ctx); // Native indexOne yields before embedding admission.
 f.dispose(); // Matches adaptive owner reset during settled/shutdown cleanup.
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.requests.length,0);assert.equal(f.receipts.length,0);
 assert.equal((await f.status()).counts.chunks,1);assert.equal((await f.status()).counts.embedded,0);
 await f.hooks.get('session_shutdown')({},f.ctx);
 assert.equal(f.requests.length,0,'native drain remains lexical after profile disposal');
 const store=await f.saved();try{assert.ok(store.lexicalSearch('orchard readback').length);assert.equal(store.listRecent(1)[0].session_id,'adaptive-session');}finally{store.close();}
});

test('a replacement session identity cannot supply admission to an old in-flight memory owner',async t=>{
 const f=adaptiveMemory(t);
 f.input('Preserve the old direct orchard spelling correction with its original session provenance.');
 f.hooks.get('agent_settled')({},f.ctx);
 f.ctx.sessionManager={getSessionId:()=> 'replacement-session',getSessionFile:()=>path.join(f.dir,'replacement.jsonl')};
 const replacement=createAdaptiveExecutionController();replacement.begin({task:'Redesign multiple services and their architecture'});
 const dispose=registerAdaptiveExecution(f.ctx,()=>replacement.profile());t.after(dispose);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.requests.length,0,'new complex admission cannot leak into the previous writer');
 const store=await f.saved();try{assert.equal(store.listRecent(1)[0].session_id,'adaptive-session');}finally{store.close();}
 f.hooks.get('session_start')({},f.ctx);
 await f.settled();
 assert.equal(f.requests.length,1,'the actual replacement owner may resume bounded semantic backlog');
});

test('live escalation during persistence refreshes captured direct admission before optional embedding',async t=>{
 const f=adaptiveMemory(t);
 f.input('Preserve the orchard correction after the actual edit encountered an unresolved failure.');
 f.hooks.get('agent_settled')({},f.ctx);
 f.execution.observe({ok:false,failureKey:'observed-native-edit-failure'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.requests.length,1);assert.equal((await f.status()).counts.embedded,1);
});

test('complex automatic indexing keeps native bounded embedding and backlog recovery',async t=>{
 const f=adaptiveMemory(t,'Redesign multiple services and their cross-file architecture');
 assert.equal(f.execution.profile().tier,'complex');
 for(let i=0;i<12;i++)f.input(`Preserve orchard architecture constraint number ${i} before implementing service boundaries.`);
 await f.settled();
 const status=await f.status();
 assert.equal(status.counts.chunks,12);assert.equal(status.queue,0);
 assert.equal(status.counts.embedded,8);assert.equal(f.requests.length,1,'the current batch retains the native eight-chunk cap');
 await f.settled();assert.equal((await f.status()).counts.embedded,12);assert.equal(f.requests.length,2,'a later native bounded batch repairs the deferred four-chunk tail');
 await f.settled();assert.equal(f.requests.length,2,'compatible vectors are not embedded again');
});

test('failure escalation resumes deferred indexing and verified simplification defers new semantic work',async t=>{
 const f=adaptiveMemory(t);
 f.input('Preserve the orchard typo correction and its existing wording.');await f.settled();assert.equal(f.requests.length,0);
 f.execution.observe({ok:false,failureKey:'actual-edit-error'});
 assert.equal(f.execution.profile().tier,'direct');assert.equal(f.execution.profile().failures,1);
 await f.settled();assert.equal(f.requests.length,1);assert.equal((await f.status()).counts.embedded,1,'unresolved failure can recover existing backlog');
 f.execution.observe({ok:true,verified:true});
 f.input('Preserve the second direct orchard wording correction.');await f.settled();
 assert.equal((await f.status()).counts.chunks,2);assert.equal((await f.status()).counts.embedded,1);assert.equal(f.requests.length,1);
 f.execution.begin({task:'Redesign multiple services and their cross-file architecture',scope:'subtask'},'subtask:architecture');
 await f.settled();assert.equal((await f.status()).counts.embedded,2);assert.equal(f.requests.length,2,'an escalated subtask resumes the native bounded backlog');
});

test('Qwen query instructions are separate from document vectors and empty indexes make no requests', async t => {
  const { store } = storeFor(t); const inputs = [];
  const e = remote(async (_url,{body}) => { const b=JSON.parse(body); inputs.push(...b.input); return response(b.input.map(()=>[1,0])); });
  await retrieveProjectMemory(store,'Earlier architecture choices',{embedder:e,rerank:false}); assert.equal(inputs.length,0);
  await remember(store,'Reuse the existing project capability instead of making another subsystem',e);
  await retrieveProjectMemory(store,'Why are we duplicating another architecture layer?',{embedder:e,rerank:false});
  assert.ok(!inputs[0].startsWith('Instruct:')); assert.match(inputs[1],/^Instruct:.*\nQuery: /);
  const count=inputs.length; await retrieveProjectMemory(store,'Why are we duplicating another architecture layer?',{embedder:e,rerank:false}); assert.equal(inputs.length,count);
});


test('slow automatic query embeddings finish after lexical fallback and serve later role consumers', async t => {
 const {dir}=storeFor(t), hooks=new Map(), tools=new Map(); let release, querySignal, calls=0;
 const e=local('fixture',async(texts,opts={})=>{
  if(opts.inputType!=='query')return texts.map(()=>[1,0]);
  calls++;querySignal=opts.signal;
  return new Promise(resolve=>{release=()=>resolve([[1,0]]);opts.signal.addEventListener('abort',()=>resolve(null),{once:true});});
 });
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:e});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'slow-query'}};
 hooks.get('session_start')({},ctx);t.after(()=>hooks.get('session_shutdown')({},ctx));
 hooks.get('input')({source:'user',text:'The orchard service stores transactions durably.'},ctx);
 hooks.get('agent_settled')({},ctx);
 await waitFor(async()=>(await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx)).details.counts.embedded===1);
 await new Promise(r=>setTimeout(r,20));
 const start=Date.now();const first=await recallProjectContext(dir,'How should purchases survive a machine restart?','observer');
 assert.ok(Date.now()-start<1200);assert.equal(first,'','paraphrase has no lexical overlap');
 assert.equal(querySignal.aborted,false,'foreground lexical deadline must not cancel reusable semantic work');
 const background=recallProjectContext(dir,'How should purchases survive a machine restart?','observer',undefined,{background:true});
 release();await new Promise(r=>setImmediate(r));
 assert.match(await recallProjectContext(dir,'How should purchases survive a machine restart?','subagent'),/orchard/);
 assert.match(await background,/orchard/,'background reviewer consumes the completed semantic result');
 assert.equal(calls,1);
});

test('one settled hook persists the whole bounded queue and real compaction entries', async t => {
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:null});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'burst'}};
 hooks.get('session_start')({},ctx);t.after(()=>hooks.get('session_shutdown')({},ctx));
 for(let i=0;i<20;i++)hooks.get('input')({source:'user',text:`Preserve orchard constraint number ${i} for later work`},ctx);
 hooks.get('agent_settled')({},ctx);
 await new Promise(r=>setTimeout(r,20));
 let status=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 assert.equal(status.details.counts.chunks,20);assert.equal(status.details.queue,0);
 hooks.get('session_compact')({compactionEntry:{summary:'The orchard persistence layer now records a durable transaction before sending the delivery receipt.'}},ctx);
 await new Promise(r=>setTimeout(r,20));
 status=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 assert.equal(status.details.counts.types.session_summary,1);
});


test('settled assistant reports become unverified observations and historical requests cannot override the current task', async t => {
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:local()});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'outcome'}};
 hooks.get('session_start')({},ctx);t.after(()=>hooks.get('session_shutdown')({},ctx));
 hooks.get('input')({source:'user',text:'Please replace orchard receipts with durable transaction records.'},ctx);
 hooks.get('agent_end')({messages:[{role:'assistant',stopReason:'error',content:[{type:'text',text:'The orchard persistence changes were completed and fully tested.'}]}]},ctx);
 hooks.get('agent_settled')({},ctx);await new Promise(r=>setTimeout(r,20));
 let status=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 assert.equal(status.details.counts.types.observation,undefined);
 hooks.get('agent_end')({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'The orchard receipt regression was fixed by reusing durable transaction records.'}]}]},ctx);
 hooks.get('agent_settled')({},ctx);await new Promise(r=>setTimeout(r,20));
 status=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 assert.equal(status.details.counts.types.observation,1);
 const recalled=await recallProjectContext(dir,'Inspect the orchard receipts without changing records.','main');
 assert.match(recalled,/current user request takes precedence/);assert.match(recalled,/may already be completed or superseded/);
 assert.match(recalled,/unverified assistant report/);assert.match(recalled,/earlier user request/);
});

test('a settled turn without new events repairs prior unembedded history', async t => {
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();let online=false;
 const e=local('fixture',async texts=>online?texts.map(()=>[1,0]):null);
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:e});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'backlog'}};
 hooks.get('session_start')({},ctx);t.after(()=>hooks.get('session_shutdown')({},ctx));
 hooks.get('input')({source:'user',text:'Reuse durable orchard transactions for receipt retries.'},ctx);
 hooks.get('agent_settled')({},ctx);
 await waitFor(async()=>(await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx)).details.counts.chunks===1);
 await new Promise(r=>setTimeout(r,20));
 online=true;hooks.get('agent_settled')({},ctx);await new Promise(r=>setTimeout(r,20));
 const status=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 assert.equal(status.details.counts.embedded,1);assert.equal(status.details.backfill.remaining,0);
});


test('shutdown fences pending local embeddings, closes the owner, and preserves its lexical queue', async t => {
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();let began,signal;
 const started=new Promise(resolve=>began=resolve);
 const e=local('fixture',async(_texts,opts)=>{signal=opts.signal;began();return new Promise(()=>{});});
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:e});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'closing'}};
 hooks.get('session_start')({},ctx);
 hooks.get('input')({source:'user',text:'Preserve the orchard receipt ownership boundary.'},ctx);
 hooks.get('agent_settled')({},ctx);await started;
 hooks.get('input')({source:'user',text:'Preserve the remaining orchard delivery requirement.'},ctx);
 const before=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 await Promise.race([hooks.get('session_shutdown')({},ctx),new Promise((_,reject)=>setTimeout(()=>reject(Error('shutdown waited for abandoned inference')),250))]);
 assert.equal(signal.aborted,true);
 assert.equal(globalThis[PROJECT_MEMORY_RECALL],undefined);
 const saved=openProjectStore(path.join(dir,'projects',before.details.projectId,'memory.sqlite'),{projectId:before.details.projectId});
 try {assert.equal(saved.counts().chunks,2);assert.equal(saved.counts().embedded,0);}finally{saved.close();}
});

test('project switches cancel in-flight semantic recall and never return the previous project evidence', async t => {
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();let querySignal,begin;
 const started=new Promise(resolve=>begin=resolve);
 const e=local('fixture',async(texts,opts={})=>{
  if(opts.inputType!=='query')return texts.map(()=>[1,0]);querySignal=opts.signal;begin();return new Promise(()=>{});
 });
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env:{PI_PROJECTS_DIR:path.join(dir,'projects')},embedder:e});
 const a=path.join(dir,'a'),b=path.join(dir,'b');fs.mkdirSync(a);fs.mkdirSync(b);fs.writeFileSync(path.join(a,'.pi-project-id'),'a');fs.writeFileSync(path.join(b,'.pi-project-id'),'b');
 const ctx=cwd=>({cwd,sessionManager:{getSessionId:()=>cwd}});
 hooks.get('session_start')({},ctx(a));
 hooks.get('input')({source:'user',text:'The orchard transaction boundary belongs only to the first project.'},ctx(a));
 hooks.get('agent_settled')({},ctx(a));
 await waitFor(async()=>(await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx(a))).details.counts.embedded===1);
 await new Promise(r=>setTimeout(r,20));
 const pending=recallProjectContext(a,'Recall the orchard transaction boundary','main');await started;
 hooks.get('session_start')({},ctx(b));
 assert.equal(await pending,'');assert.equal(querySignal.aborted,true);
 assert.equal(await recallProjectContext(b,'Recall the orchard transaction boundary','main'),'');
 await hooks.get('session_shutdown')({},ctx(b));
});


test('a caller deadline reports timeout and cooldown, while an owner abort remains cancellation', async () => {
 const e=remote(async(_url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
 const keepAlive=setTimeout(()=>{},100);
 try {assert.equal(await e.embed(['Synthetic receipt durability'],{signal:AbortSignal.timeout(10)}),null);}finally{clearTimeout(keepAlive);}
 assert.equal(e.status().lastError,'timeout');assert.ok(e.status().retryInMs>0);
});

test('automatic views retain current candidates when historical exact matches rank first', async t => {
 const {store}=storeFor(t);
 for(let i=0;i<45;i++){put(store,`old${i}`,'',undefined,`orchard.receipt historical detail ${i}`);store.markSuperseded(`old${i}`,'replacement','2026-01-01');}
 put(store,'current','',undefined,'orchard receipt current design');
 const views=await retrieveFamilyViews([{store,relation:'self'}],'orchard.receipt',{rerank:false});
 assert.ok(views.main.some(hit=>hit.chunk.id==='current'));
 const explicit=await retrieveProjectMemory(store,'orchard.receipt',{rerank:false,includeSuperseded:true});
 assert.ok(explicit.hits.some(hit=>hit.chunk.id.startsWith('old')));
});

test('named recall is isolated from family recall, cancels its waiter, and refreshes external commits', async t => {
 const {dir}=storeFor(t),hooks=new Map(),tools=new Map();
 const env={PI_PROJECTS_DIR:path.join(dir,'projects')};
 piVectorMemory({on:(n,f)=>hooks.set(n,f),registerTool:d=>tools.set(d.name,d),registerCommand(){}},{env,embedder:null});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'cache-test'}};
 hooks.get('session_start')({},ctx);t.after(()=>hooks.get('session_shutdown')({},ctx));
 const status=await tools.get('project_memory').execute('s',{action:'status'},undefined,undefined,ctx);
 const id=status.details.projectId;
 const external=openProjectStore(path.join(env.PI_PROJECTS_DIR,id,'memory.sqlite'),{projectId:id});t.after(()=>external.close());
 put(external,'first','',undefined,'orchard receipt first decision');
 const project={id};const named=sessionObservability()[Symbol.for('yunus-pi.project-memory-project-recall.v1')];
 assert.equal(typeof named,'function');
 const query='orchard receipt decision';
 assert.match(await named(project,query,'main',new AbortController().signal),/first decision/);
 put(external,'second','',undefined,'orchard receipt second decision');
 assert.match(await named(project,query,'main',new AbortController().signal),/second decision/);
 assert.match(await recallProjectContext(dir,query,'main'),/second decision/);
 put(external,'third','',undefined,'orchard receipt third decision');
 external.markSuperseded('first','third','2026-01-01');
 external.markSuperseded('second','third','2026-01-01');
 assert.match(await recallProjectContext(dir,query,'main'),/third decision/);
 const aborted=new AbortController();aborted.abort();
 assert.equal(await named(project,query,'main',aborted.signal), '');
 const controller=new AbortController();
 const waiting=named(project,query,'main',controller.signal,false,new Promise(()=>{}));
 controller.abort();
 assert.equal(await Promise.race([waiting,new Promise((_,reject)=>setTimeout(()=>reject(Error('named waiter ignored cancellation')),250))]),'');
});
