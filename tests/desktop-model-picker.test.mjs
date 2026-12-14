// The model picker's pure parts: version order behind `latest`, provider colour and facts, measured speed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';
import { providerHue, providerMonogram, costFact, cacheFact, rowFacts, upstreamSpeed, sortUpstreams } from '../desktop/renderer/provider-marks.mjs';
import { turnOf, summarize, createModelSpeeds } from '../desktop/model-speed.mjs';
import { providerKind } from '../desktop/model-choices.mjs';

const tiers = await createJiti(import.meta.dirname).import('../agent/extensions/lib/model-tiers.ts');
const ref = route => ({ provider: route.slice(0, route.indexOf('/')), id: route.slice(route.indexOf('/') + 1) });

test('versions order 6 < 6.1 < 6.2 < 6.10, and dates, sizes and snapshots are not versions', () => {
  const order = ['gpt-6-terra', 'gpt-6.1-terra', 'gpt-6.2-terra', 'gpt-6.10-terra'];
  for (let i = 1; i < order.length; i++) assert.ok(tiers.compareModelVersions(order[i], order[i - 1]) > 0, order[i]);
  assert.deepEqual(tiers.versionOf('claude-3-5-sonnet-20241022'), [3, 5]);
  assert.deepEqual(tiers.versionOf('gpt-6-terra-2026-12-01'), [6]);
  assert.deepEqual(tiers.versionOf('qwen3-30b-a3b-instruct'), [3]);
  assert.deepEqual(tiers.versionOf('gpt-4-0613'), [4]);
  assert.deepEqual(tiers.versionOf('minimax-m4'), [4]);
});

test('latest-<tier> resolves to the newest listed id and the label names it', () => {
  const list = ['openai-codex/gpt-6-sol', 'openai-codex/gpt-6.1-sol', 'openai-codex/gpt-6.2-sol', 'openai-codex/gpt-6.10-sol', 'openai-codex/gpt-6.10-sol-pro'].map(ref);
  assert.equal(tiers.latestOfTier('openai-codex', 'sol', list), 'openai-codex/gpt-6.10-sol');
  assert.deepEqual(tiers.tierOptions(list), [{ setting: 'openai-codex/latest-sol', label: 'latest sol → gpt-6.10-sol' }]);
  const dated = ['x/claude-3-5-sonnet', 'x/claude-3-7-sonnet'].map(ref);
  assert.equal(tiers.latestOfTier('x', 'sonnet', dated), 'x/claude-3-7-sonnet');
});

test('tier options cover every provider with a meaningful latest and keep the codex ones', () => {
  const list = [
    'openai-codex/gpt-6-astra', 'openai-codex/gpt-6.1-sol',
    'openai/gpt-6-sol', 'openai/gpt-6.2-sol', 'openai/gpt-6.2-sol-pro', 'openai/gpt-6-luna',
    'radius/gpt-6.1-sol', 'radius/gpt-6.2-sol',
    'openrouter/openai/gpt-6.1-sol', 'openrouter/openai/gpt-6.2-sol', 'openrouter/openai/gpt-6-sol:batch',
    'openrouter/qwen/qwen3.7-flash', 'openrouter/qwen/qwen3.8-flash', 'openrouter/google/gemini-3-flash', 'openrouter/google/gemini-2-flash',
  ].map(ref);
  const settings = tiers.tierOptions(list).map(o => `${o.setting} = ${o.label}`);
  assert.deepEqual(settings, [
    'openai-codex/latest-astra = latest astra → gpt-6-astra',
    'openai-codex/latest-sol = latest sol → gpt-6.1-sol',
    'openai/latest-sol = latest sol → gpt-6.2-sol',
    'radius/latest-sol = latest sol → gpt-6.2-sol',
    'openrouter/latest-sol = latest sol → openai/gpt-6.2-sol',
  ].sort());
  assert.deepEqual(tiers.tierOptions(list, 'openai-codex').map(o => o.setting), ['openai-codex/latest-astra', 'openai-codex/latest-sol']);
  assert.ok(!settings.some(s => s.includes('latest-flash')), 'a tier shared by two vendors on a router is not offered');
  assert.ok(!settings.some(s => s.includes('latest-luna')), 'one version is not a "latest" outside the family providers');
});

test('provider hues are deterministic, fixed for known providers, and stay out of the OpenRouter orange for unknown slugs', () => {
  assert.equal(providerHue('openrouter'), 55);
  assert.equal(providerHue('openai-codex'), providerHue('openai'));
  assert.equal(providerHue('some-new-host'), providerHue('some-new-host'));
  for (const slug of ['a', 'bb', 'nebius', 'sambanova', 'hyperbolic', 'x-1', 'lambda']) { const hue = providerHue(slug); assert.ok(hue >= 0 && hue < 360 && !(hue > 20 && hue < 80), `${slug} ${hue}`); }
  const fixed = ['openai', 'openrouter', 'deepseek', 'qwen', 'google', 'xai', 'moonshot', 'minimax', 'zai', 'cerebras', 'groq', 'ollama', 'auto'].map(providerHue);
  assert.equal(new Set(fixed).size, fixed.length);
  assert.equal(providerMonogram('openrouter'), 'OR');
  assert.equal(providerMonogram('foo-bar'), 'Fb');
});

test('facts: price, cache price, context and honest speed sources; unknown prices are omitted', () => {
  assert.equal(costFact({ input: 0.2, output: 1.2 }), '$0.20 in / $1.20 out per 1M');
  assert.equal(costFact({ input: 0, output: 0 }), 'free');
  assert.equal(costFact({ input: 0, output: 0, missing: ['input', 'output'] }), '');
  assert.equal(cacheFact({ input: 1, output: 2, cacheRead: 0.02 }), 'cache $0.020');
  assert.equal(cacheFact({ input: 1, output: 2, cacheRead: 0 }), '');
  const facts = rowFacts({ route: { cost: { input: 1, output: 2, cacheRead: 0.1 }, contextWindow: 272000 }, measured: { tokensPerSecond: 141.9, turns: 40, cacheHit: 0.977, cacheTurns: 40 }, upstream: { via: 'deepinfra', basis: 'fastest', tokensPerSecond: 96, firstTokenMs: 600 } });
  assert.deepEqual(facts.map(f => f.key), ['price', 'cache', 'context', 'speed-upstream', 'speed-measured', 'cache-hit']);
  assert.match(facts.find(f => f.key === 'speed-measured').text, /142 tok\/s here/);
  assert.match(facts.find(f => f.key === 'cache-hit').text, /98% cached/);
  assert.deepEqual(rowFacts({}), []);
});

test('upstream speed prefers the pinned slug, else the fastest; the sort puts unreported speeds last', () => {
  const details = { a: { tokensPerSecond: 50 }, b: { tokensPerSecond: 120 }, c: {} };
  assert.deepEqual(upstreamSpeed(details, 'a'), { via: 'a', basis: 'pinned', tokensPerSecond: 50 });
  assert.equal(upstreamSpeed(details, '').via, 'b');
  assert.equal(upstreamSpeed({ c: {} }), null);
  assert.deepEqual(sortUpstreams(['a', 'c', 'b'], details, 'speed'), ['b', 'a', 'c']);
  assert.deepEqual(sortUpstreams(['a', 'c', 'b'], details, 'price'), ['a', 'c', 'b']);
});

test('provider kinds: subscription, router, local, key', () => {
  assert.equal(providerKind('openai-codex', { oauth: new Set(['openai-codex']) }), 'subscription');
  assert.equal(providerKind('openrouter'), 'router');
  assert.equal(providerKind('custom', { local: true }), 'local');
  assert.equal(providerKind('deepseek'), 'api');
  assert.equal(providerKind('auto'), 'auto');
});

const line = (provider, model, output, ms, usage = {}) => JSON.stringify({ type: 'message', timestamp: new Date(1_000_000 + ms).toISOString(), message: { role: 'assistant', provider, model, stopReason: 'stop', timestamp: 1_000_000, usage: { output, input: 100, cacheRead: 900, ...usage } } });

test('a turn gives tokens per second from its own start and end; errors and absurd durations are dropped', () => {
  assert.equal(turnOf(line('p', 'm', 500, 5000)).ms, 5000);
  assert.equal(turnOf(line('p', 'm', 500, 0)), null);
  assert.equal(turnOf(line('p', 'm', 500, 700_000)), null);
  assert.equal(turnOf(JSON.stringify({ type: 'message', message: { role: 'user' } })), null);
  assert.equal(turnOf('not json "usage" "assistant"'), null);
});

test('summaries need five turns, use the median of long turns and weight cache hits by tokens', () => {
  const turns = n => Array.from({ length: n }, () => turnOf(line('p', 'm', 500, 5000)));
  assert.deepEqual(summarize(turns(4)), {});
  assert.deepEqual(summarize(turns(5)), { 'p/m': { tokensPerSecond: 100, turns: 5, cacheHit: 0.9, cacheTurns: 5 } });
  const short = Array.from({ length: 9 }, () => turnOf(line('p', 'm', 50, 1000)));
  assert.equal(summarize(short)['p/m'].tokensPerSecond, undefined);
  assert.equal(summarize(short)['p/m'].cacheHit, 0.9);
});

test('the scanner reads newest session files, caches the result and serves it again without scanning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yp-speed-'));
  try {
    fs.mkdirSync(path.join(dir, 'sessions', 'cwd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', 'cwd', 'a.jsonl'), Array.from({ length: 6 }, () => line('p', 'm', 500, 5000)).join('\n') + '\n');
    const speeds = createModelSpeeds({ roots: [path.join(dir, 'sessions')], cacheDir: dir });
    assert.equal((await speeds.get()).routes['p/m'].tokensPerSecond, 100);
    fs.rmSync(path.join(dir, 'sessions'), { recursive: true });
    assert.equal((await speeds.get()).routes['p/m'].tokensPerSecond, 100, 'served from the cache file');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('subscription rows never quote metered prices and unknown output is not free', () => {
 const facts = rowFacts({route:{kind:'subscription',cost:{input:5,output:20,cacheRead:1}}});
 assert.deepEqual(facts.map(f=>f.text), ['Subscription']);
 assert.equal(costFact({input:0,output:0,missing:['output']}),'free in / n/a out per 1M');
});
