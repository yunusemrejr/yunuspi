import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createUpstreamCatalog } = await import(pathToFileURL(path.join(root, 'desktop/openrouter-upstreams.mjs')).href);
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/openrouter-endpoints-glm.json'), 'utf8'));
const TTL = 600_000;

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-upstreams-'));
  return { dir, cacheFile: path.join(dir, 'openrouter-upstreams.json'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// A fetch double that answers with `body` and records every call.
function fakeFetch(body, { status = 200 } = {}) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { impl, calls };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}

function catalogFor(ws, fetchImpl, time = clock(), extra = {}) {
  return createUpstreamCatalog({ cacheDir: ws.dir, fetchImpl, now: time.now, ...extra });
}

test('reads the real listing shape into slugs and USD per 1M token prices', async () => {
  const ws = workspace();
  try {
    const { impl } = fakeFetch(fixture);
    const result = await catalogFor(ws, impl).list('z-ai/glm-4.6');
    assert.equal(result.modelId, 'z-ai/glm-4.6');
    assert.deepEqual(result.upstreams, ['deepinfra', 'venice', 'z-ai']);
    assert.deepEqual(result.upstreamDetails.deepinfra, { name: 'DeepInfra', promptPrice: 0.4, completionPrice: 1.6, cacheReadPrice: 0.08, context: 202752, quantization: 'fp4' });
    assert.deepEqual(result.upstreamDetails.venice, { name: 'Venice', promptPrice: 0.43, completionPrice: 1.75, cacheReadPrice: 0.08, context: 198000, quantization: 'fp4' });
    assert.deepEqual(result.upstreamDetails['z-ai'], { name: 'Z.AI', promptPrice: 0.6, completionPrice: 2.2, cacheReadPrice: 0.11, context: 202752, quantization: 'fp4' });
    assert.equal('error' in result, false);
  } finally {
    ws.cleanup();
  }
});

test('sorts by prompt price ascending whatever the listing order', async () => {
  const ws = workspace();
  try {
    const reversed = { data: { endpoints: [...fixture.data.endpoints].reverse() } };
    const { impl } = fakeFetch(reversed);
    const result = await catalogFor(ws, impl).list('z-ai/glm-4.6');
    assert.deepEqual(result.upstreams, ['deepinfra', 'venice', 'z-ai']);
  } finally {
    ws.cleanup();
  }
});

test('details hold only keys the listing gives; one slug per provider keeps the cheapest endpoint', async () => {
  const ws = workspace();
  try {
    const sparse = {
      data: {
        endpoints: [
          { tag: 'acme/fp8', provider_name: 'Acme', pricing: { prompt: '0.000002', completion: '0.000004' }, context_length: 0, quantization: null },
          { tag: 'acme/turbo', provider_name: 'Acme', pricing: { prompt: '0.000001' }, context_length: 32000, quantization: 'int8' },
          { tag: 'nopricing', provider_name: 'NoPrice', pricing: {} },
          { provider_name: 'NoTag', pricing: { prompt: '0.1' } },
        ],
      },
    };
    const { impl } = fakeFetch(sparse);
    const result = await catalogFor(ws, impl).list('acme/model');
    assert.deepEqual(result.upstreams, ['acme', 'nopricing']);
    assert.deepEqual(result.upstreamDetails.acme, { name: 'Acme', promptPrice: 1, context: 32000, quantization: 'int8' });
    assert.deepEqual(result.upstreamDetails.nopricing, { name: 'NoPrice' });
  } finally {
    ws.cleanup();
  }
});

test('a cache hit within the TTL makes no second request', async () => {
  const ws = workspace();
  try {
    const time = clock();
    const { impl, calls } = fakeFetch(fixture);
    const catalog = catalogFor(ws, impl, time);
    await catalog.list('z-ai/glm-4.6');
    time.advance(TTL - 1);
    const again = await catalog.list('z-ai/glm-4.6');
    assert.equal(calls.length, 1);
    assert.deepEqual(again.upstreams, ['deepinfra', 'venice', 'z-ai']);
  } finally {
    ws.cleanup();
  }
});

test('a cache older than the TTL is refetched', async () => {
  const ws = workspace();
  try {
    const time = clock();
    const { impl, calls } = fakeFetch(fixture);
    const catalog = catalogFor(ws, impl, time);
    await catalog.list('z-ai/glm-4.6');
    time.advance(TTL);
    await catalog.list('z-ai/glm-4.6');
    assert.equal(calls.length, 2);
  } finally {
    ws.cleanup();
  }
});

test('a corrupt cache file is ignored and replaced', async () => {
  const ws = workspace();
  try {
    fs.writeFileSync(ws.cacheFile, '{not json');
    const { impl, calls } = fakeFetch(fixture);
    const result = await catalogFor(ws, impl).list('z-ai/glm-4.6');
    assert.equal(calls.length, 1);
    assert.deepEqual(result.upstreams, ['deepinfra', 'venice', 'z-ai']);
    assert.equal(JSON.parse(fs.readFileSync(ws.cacheFile, 'utf8'))['z-ai/glm-4.6'].upstreams.length, 3);
    assert.equal(fs.statSync(ws.cacheFile).mode & 0o777, 0o600);
  } finally {
    ws.cleanup();
  }
});

test('a network failure returns the saved slugs with an error and does not reject', async () => {
  const ws = workspace();
  try {
    const impl = async () => { throw new TypeError('fetch failed'); };
    const result = await catalogFor(ws, impl).list('z-ai/glm-4.6', ['deepinfra', 'custom-host']);
    assert.deepEqual(result.upstreams, ['deepinfra', 'custom-host']);
    assert.deepEqual(result.upstreamDetails, {});
    assert.equal(result.error, 'Could not reach OpenRouter for the upstream list.');
  } finally {
    ws.cleanup();
  }
});

test('a timeout is reported as a timeout and aborts the request', async () => {
  const ws = workspace();
  try {
    let aborted = false;
    const impl = (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
    });
    const result = await catalogFor(ws, impl, clock(), { timeoutMs: 20 }).list('z-ai/glm-4.6', ['deepinfra']);
    assert.equal(aborted, true);
    assert.deepEqual(result.upstreams, ['deepinfra']);
    assert.equal(result.error, 'OpenRouter did not answer the upstream list in time.');
  } finally {
    ws.cleanup();
  }
});

test('non-200 and unreadable replies fall back with an error', async () => {
  const ws = workspace();
  try {
    const notFound = fakeFetch({ error: 'nope' }, { status: 404 });
    const missing = await catalogFor(ws, notFound.impl).list('z-ai/glm-4.6');
    assert.deepEqual(missing.upstreams, []);
    assert.equal(missing.error, 'OpenRouter answered with status 404 for this model.');

    const garbage = await catalogFor(ws, fakeFetch('<html>').impl).list('z-ai/glm-4.6');
    assert.equal(garbage.error, 'OpenRouter sent an upstream list that could not be read.');

    const shapeless = await catalogFor(ws, fakeFetch({ data: {} }).impl).list('z-ai/glm-4.6');
    assert.equal(shapeless.error, 'OpenRouter sent an upstream list that could not be read.');
  } finally {
    ws.cleanup();
  }
});

test('a stale cache is served with the error when the refresh fails', async () => {
  const ws = workspace();
  try {
    const time = clock();
    await catalogFor(ws, fakeFetch(fixture).impl, time).list('z-ai/glm-4.6');
    time.advance(2 * TTL);
    const failing = async () => { throw new TypeError('fetch failed'); };
    const result = await catalogFor(ws, failing, time).list('z-ai/glm-4.6', ['custom-host']);
    assert.deepEqual(result.upstreams, ['deepinfra', 'venice', 'z-ai', 'custom-host']);
    assert.equal(result.upstreamDetails.deepinfra.promptPrice, 0.4);
    assert.equal(result.error, 'Could not reach OpenRouter for the upstream list.');
  } finally {
    ws.cleanup();
  }
});

test('an invalid model id is rejected before any request', async () => {
  const ws = workspace();
  try {
    const { impl, calls } = fakeFetch(fixture);
    const catalog = catalogFor(ws, impl);
    for (const bad of ['', 'noslash', '../etc/passwd', 'a/b?x=1', 'a/b/c', ' z-ai/glm-4.6', 42, undefined]) {
      await assert.rejects(() => catalog.list(bad), { message: 'Invalid model id.' });
    }
    assert.equal(calls.length, 0);
  } finally {
    ws.cleanup();
  }
});

test('concurrent calls for one model share one request', async () => {
  const ws = workspace();
  try {
    const { impl, calls } = fakeFetch(fixture);
    const catalog = catalogFor(ws, impl);
    const results = await Promise.all([catalog.list('z-ai/glm-4.6'), catalog.list('z-ai/glm-4.6', ['deepinfra']), catalog.list('Z-AI/GLM-4.6')]);
    assert.equal(calls.length, 1);
    assert.deepEqual(results[1].upstreams, ['deepinfra', 'venice', 'z-ai']);
  } finally {
    ws.cleanup();
  }
});

test('authenticated speeds use the cheapest non-tier endpoint and never cache the key', async () => {
  const ws = workspace();
  try {
    const body = { data: { endpoints: [
      { tag: 'acme/flex', service_tier: 'flex', pricing: { prompt: '0.0000001' }, throughput_last_30m: { p50: 999 } },
      { tag: 'acme/standard', pricing: { prompt: '0.000002' }, throughput_last_30m: { p50: 109.6 }, latency_last_30m: { p50: 1300 } },
      { tag: 'acme/expensive', pricing: { prompt: '0.000003' }, throughput_last_30m: { p50: 42 } },
    ] } };
    const { impl, calls } = fakeFetch(body);
    const result = await catalogFor(ws, impl, clock(), { apiKey: async () => 'synthetic-key' }).list('acme/model');
    assert.deepEqual(result.upstreamDetails.acme, { promptPrice: 2, tokensPerSecond: 110, firstTokenMs: 1300 });
    assert.equal(result.hasApiKey, true);
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/models/acme/model/endpoints');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-key');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(fs.readFileSync(ws.cacheFile, 'utf8').includes('synthetic-key'), false);
  } finally { ws.cleanup(); }
});

test('retries unauthorized authenticated requests anonymously', async () => {
  for (const status of [401, 403]) {
    const ws = workspace();
    try {
      const calls = [];
      const impl = async (url, options) => {
        calls.push({ url, options });
        return new Response(JSON.stringify(fixture), { status: calls.length === 1 ? status : 200 });
      };
      const result = await catalogFor(ws, impl, clock(), { apiKey: async () => 'synthetic-key' }).list('z-ai/glm-4.6');
      assert.equal(calls.length, 2);
      assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-key');
      assert.equal(calls[1].options.headers.Authorization, undefined);
      assert.equal(result.upstreamDetails.deepinfra.promptPrice, 0.4);
    } finally { ws.cleanup(); }
  }
});

test('a fresh anonymous cache is refreshed when a key becomes available', async () => {
  const ws = workspace();
  try {
    let key;
    const { impl, calls } = fakeFetch(fixture);
    const catalog = catalogFor(ws, impl, clock(), { apiKey: async () => key });
    assert.equal((await catalog.list('z-ai/glm-4.6')).hasApiKey, false);
    key = 'synthetic-key';
    assert.equal((await catalog.list('z-ai/glm-4.6')).hasApiKey, true);
    await catalog.list('z-ai/glm-4.6');
    assert.equal(calls.length, 2);
  } finally { ws.cleanup(); }
});

test('AuthStorage resolves credential indirection before the catalog sends it', async () => {
  const ws = workspace();
  const envName = 'YUNUSPI_TEST_UPSTREAM_KEY';
  process.env[envName] = 'resolved-synthetic-key';
  try {
    const { AuthStorage } = await import(pathToFileURL(path.join(root, 'core/coding-agent/dist/core/auth-storage.js')).href);
    const storage = AuthStorage.inMemory({ openrouter: { type: 'api_key', key: `$${envName}` } });
    const { impl, calls } = fakeFetch(fixture);
    const catalog = catalogFor(ws, impl, clock(), { apiKey: async () => (await storage.read('openrouter'))?.key });
    await catalog.list('z-ai/glm-4.6');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer resolved-synthetic-key');
    assert.equal(fs.readFileSync(ws.cacheFile, 'utf8').includes('resolved-synthetic-key'), false);
  } finally { delete process.env[envName]; ws.cleanup(); }
});

test('the request URL is built from encoded path segments', async () => {
  const ws = workspace();
  try {
    const { impl, calls } = fakeFetch({ data: { endpoints: [] } });
    const catalog = catalogFor(ws, impl);
    await catalog.list('z-ai/glm-4.6');
    await catalog.list('meta-llama/llama-3.3-70b-instruct:free');
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/models/z-ai/glm-4.6/endpoints');
    assert.equal(calls[1].url, 'https://openrouter.ai/api/v1/models/meta-llama/llama-3.3-70b-instruct%3Afree/endpoints');
    assert.equal(calls[0].options.signal instanceof AbortSignal, true);
  } finally {
    ws.cleanup();
  }
});

test('saved slugs are kept once, lower-cased, and appended after the listed ones', async () => {
  const ws = workspace();
  try {
    const { impl } = fakeFetch(fixture);
    const result = await catalogFor(ws, impl).list('z-ai/glm-4.6', ['DeepInfra', 'custom-host', 'custom-host', 'bad slug!', 7]);
    assert.deepEqual(result.upstreams, ['deepinfra', 'venice', 'z-ai', 'custom-host']);
    assert.equal('custom-host' in result.upstreamDetails, false);
  } finally {
    ws.cleanup();
  }
});

test('an upstream whose quantization OpenRouter reports as "unknown" shows none', async () => {
  const ws = workspace();
  try {
    const unknown = structuredClone(fixture);
    for (const endpoint of unknown.data.endpoints) endpoint.quantization = 'unknown';
    const { impl } = fakeFetch(unknown);
    const result = await catalogFor(ws, impl).list('z-ai/glm-4.6');
    for (const detail of Object.values(result.upstreamDetails)) assert.equal(detail.quantization, undefined);
  } finally {
    ws.cleanup();
  }
});
