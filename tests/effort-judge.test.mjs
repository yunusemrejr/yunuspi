import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-effort-judge-'));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
delete process.env.PI_JEV;
delete process.env.PI_DECISIONS_SENSITIVE;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const jiti = createJiti(import.meta.dirname);
const { askEffortJudge } = await jiti.import('../agent/extensions/lib/effort-judge.ts');
const jev = await jiti.import('../agent/extensions/lib/jev-client.ts');
process.env.OPENROUTER_API_KEY = 'sk-or-test';
jev.configureJevClient({fetchImpl: async () => ({ok:false,status:503,text:async()=> 'unavailable',json:async()=>({})})});
const { holdRoute, readHolds, isHeld, releaseRoute } = await jiti.import('../agent/extensions/lib/decision-route-holds.ts');
const holdsFile = path.join(dir, 'decision-route-holds.json');
beforeEach(() => fs.rmSync(holdsFile, { force: true }));
const questions = { simple: { type: 'noul', instructions: 'Is the request simple?' } };
function setting(decision) { fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({team:{decision}})); }
const opts = { signal: new AbortController().signal };
const model = { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash', api: 'openai-completions', maxTokens: 1200 };

test('an exact configured route gets one bounded tool-free judgment; identical session evidence is free to reuse', async () => {
  setting('openrouter/deepseek/deepseek-v4-flash');
  let calls = 0;
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'mock', appendCustomEntry() {} }, modelRegistry: {
    getAvailable: () => [model],
    completeSimple: async (target, input, options) => {
      calls++;
      assert.equal(target, model);
      assert.equal(input.tools, undefined);
      assert.equal(options.maxRetries, 0);
      assert.equal(options.maxTokens, 160);
      assert.deepEqual(options.onPayload({provider:{sort:'latency'}}).provider,{sort:'latency',data_collection:'deny'});
      return { stopReason: 'stop', content: [{type:'text',text:'{"simple":0.95}'}], usage: {input:30} };
    },
  } };
  const first = await askEffortJudge(ctx, 'effort', {request:'Fix a typo'}, questions, opts);
  assert.equal(first.ok, true);
  assert.equal(first.answers.simple.noul, 0.95);
  assert.equal(first.usage.costUsd, undefined);
  const again = await askEffortJudge(ctx, 'effort', {request:'Fix a typo'}, questions, opts);
  assert.equal(again.usage.cached, true);
  assert.equal(calls, 1);
});

test('off, private evidence and forbidden paid routes dispatch nothing', async () => {
  const ctx = { cwd: dir, modelRegistry: { getAvailable: () => [model, {...model, id:'anthropic/claude-example'}], completeSimple: () => assert.fail('must not dispatch') } };
  setting('off');
  assert.equal((await askEffortJudge(ctx,'effort',{request:'Fix a typo'},questions,opts)).skipped,'disabled');
  setting('openrouter/deepseek/deepseek-v4-flash');
  assert.equal((await askEffortJudge(ctx,'effort',{request:'Review private key'},questions,opts)).skipped,'decision-private-or-large');
  setting('openrouter/anthropic/claude-example');
  assert.equal((await askEffortJudge(ctx,'effort',{request:'Fix a typo'},questions,opts)).skipped,'decision-route-blocked');
});

test('a malformed or truncated model answer does not become an effort verdict', async () => {
  setting('openrouter/deepseek/deepseek-v4-flash');
  const ctx = { cwd: dir, modelRegistry: { getAvailable: () => [model], completeSimple: async () => ({
    stopReason:'stop', content:[{type:'text',text:'{"simple":2}'}],
  }) } };
  assert.equal((await askEffortJudge(ctx,'effort',{request:'Fix a bad typo'},questions,opts)).skipped,'decision-invalid');
});

test('the decision deadline does not wait for a stuck transport', async () => {
  setting('openrouter/deepseek/deepseek-v4-flash');
  let seenSignal;
  const ctx = { cwd: dir, modelRegistry: { getAvailable: () => [model], completeSimple: (_m, _c, options) => {
    seenSignal = options.signal;
    return new Promise(() => {});
  } } };
  const result = await askEffortJudge(ctx, 'effort', {request:'Fix a stuck unit test'}, questions, {timeoutMs:20});
  assert.equal(result.skipped, 'decision-timeout-or-cancelled');
  assert.equal(seenSignal.aborted, true);
});

test('semantically equivalent state with whitespace drift reuses cached decision', async () => {
  setting('openrouter/deepseek/deepseek-v4-flash');
  let calls = 0;
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'norm-cache', appendCustomEntry() {} }, modelRegistry: {
    getAvailable: () => [model],
    completeSimple: async () => {
      calls++;
      return { stopReason: 'stop', content: [{type:'text',text:'{"simple":0.8}'}], usage: {input:20} };
    },
  } };
  const first = await askEffortJudge(ctx, 'effort', {request:'  Fix   a\n  spacing typo  '}, questions, opts);
  const second = await askEffortJudge(ctx, 'effort', {request:'Fix a spacing typo'}, questions, opts);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.usage.cached, true);
  assert.equal(calls, 1);
});

test('auto decision mode fails over once on transient/invalid failure but never on provider policy refusal', async () => {
  setting('auto');
  const backup = { provider: 'openrouter', id: 'qwen/qwen-3-flash', api: 'openai-completions', maxTokens: 1200 };
  const seen = [];
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'auto-failover', appendCustomEntry() {} }, modelRegistry: {
    getAvailable: () => [model, backup],
    completeSimple: async (target) => {
      seen.push(target.id);
      if (seen.length === 1) return { stopReason: 'stop', content: [{type:'text',text:'not-json'}], usage: {} };
      return { stopReason: 'stop', content: [{type:'text',text:'{"simple":0.9}'}], usage: {input:18} };
    },
  } };
  const ok = await askEffortJudge(ctx, 'effort', {request:'Check failover path'}, questions, opts);
  assert.equal(ok.ok, true);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);

  const seenRefusal = [];
  const ctxRefusal = { cwd: dir, sessionManager: { getSessionId: () => 'auto-refusal', appendCustomEntry() {} }, modelRegistry: {
    getAvailable: () => [model, backup],
    completeSimple: async (target) => {
      seenRefusal.push(target.id);
      return { stopReason: 'error', errorMessage: 'content_policy_violation', content: [], usage: {} };
    },
  } };
  const skipped = await askEffortJudge(ctxRefusal, 'effort', {request:'Refused prompt'}, questions, opts);
  assert.equal(skipped.ok, false);
  assert.equal(seenRefusal.length, 1, 'policy refusal must not trigger silent decision failover');
});

const MIN = 60_000;
const A = { provider: 'testlab', id: 'alpha-flash', api: 'openai-completions', maxTokens: 1200, cost: { input: 0, output: 0 } };
const B = { provider: 'testlab', id: 'beta-flash', api: 'openai-completions', maxTokens: 1200, cost: { input: 1, output: 1 } };
const routeA = 'testlab/alpha-flash';
const verdict = { stopReason: 'stop', content: [{ type: 'text', text: '{"simple":0.7}' }], usage: { input: 5 } };
const seed = routes => fs.writeFileSync(holdsFile, JSON.stringify({ version: 1, routes }));
const stored = () => JSON.parse(fs.readFileSync(holdsFile, 'utf8')).routes;
let asked = 0;
/** A registry whose models answer through `reply(model)`; `entries` collects the session entries. */
function rig(models, reply) {
  const rigged = { seen: [], entries: [] };
  const session = `rig-${asked++}`;
  rigged.ctx = { cwd: dir, sessionManager: { getSessionId: () => session, appendCustomEntry: (type, data) => rigged.entries.push({ type, ...data }) },
    modelRegistry: { getAvailable: () => models, completeSimple: async (target, _input, options) => { rigged.seen.push(target.id); return reply(target, options); } } };
  return rigged;
}
const ask = (rigged, request = `Fix typo ${asked++}`, extra = {}) => askEffortJudge(rigged.ctx, 'effort', { request }, questions, { ...extra });

test('a route that answers 429 is held for ten minutes, the next one judges, and the entry says why', async () => {
  setting('auto');
  const rigged = rig([A, B], target => { if (target === A) throw new Error('429 Too Many Requests'); return verdict; });
  const before = Date.now();
  const result = await ask(rigged);
  assert.equal(result.ok, true);
  assert.deepEqual(rigged.seen, ['alpha-flash', 'beta-flash']);
  const hold = stored()[routeA];
  assert.equal(hold.fails, 1);
  assert.ok(hold.until >= before + 10 * MIN && hold.until <= Date.now() + 10 * MIN, 'ten minutes from the failure');
  assert.equal(hold.reason, 'http 429', 'the kind of failure, never the provider\'s text');
  assert.equal(Object.keys(stored()).length, 1, 'the route that answered is not held');
  const failed = rigged.entries.find(entry => entry.status === 'failed');
  assert.equal(failed.model, 'alpha-flash');
  assert.equal(failed.error, '429 Too Many Requests');
  assert.equal(rigged.entries.find(entry => entry.status === 'completed').error, undefined);
});

test('an answer won by failover is reused by the same ask once the first route is held', async () => {
  setting('auto');
  const rigged = rig([A, B], target => { if (target === A) throw new Error('429'); return verdict; });
  const request = 'Same request twice';
  assert.equal((await ask(rigged, request)).ok, true);
  const again = await askEffortJudge(rigged.ctx, 'effort', { request }, questions, {});
  assert.equal(again.usage.cached, true);
  assert.deepEqual(rigged.seen, ['alpha-flash', 'beta-flash']);
});

test('a later ask sends nothing to a held route', async () => {
  setting('auto');
  seed({ [routeA]: { until: Date.now() + 5 * MIN, fails: 1, reason: '429' } });
  const rigged = rig([A, B], () => verdict);
  assert.equal((await ask(rigged)).ok, true);
  assert.deepEqual(rigged.seen, ['beta-flash']);
});

test('a failure after the hold expired doubles twice over; a success clears the record', async () => {
  setting('auto');
  seed({ [routeA]: { until: Date.now() - 1000, fails: 1, reason: '429' } });
  const failing = rig([A, B], target => { if (target === A) return { stopReason: 'error', errorMessage: '429 again', content: [] }; return verdict; });
  assert.equal((await ask(failing)).ok, true);
  assert.deepEqual(failing.seen, ['alpha-flash', 'beta-flash']);
  const hold = stored()[routeA];
  assert.equal(hold.fails, 2);
  assert.ok(Math.abs(hold.until - (Date.now() + 40 * MIN)) < 10_000, 'forty minutes');
  assert.equal(failing.entries.find(entry => entry.status === 'failed').error, '429 again');

  seed({ [routeA]: { until: Date.now() - 1000, fails: 2, reason: '429' } });
  const healed = rig([A, B], () => verdict);
  assert.equal((await ask(healed)).ok, true);
  assert.deepEqual(healed.seen, ['alpha-flash']);
  assert.equal(Object.hasOwn(stored(), routeA), false);
});

test('every candidate held, or the pinned route held, sends nothing and says unavailable', async () => {
  const held = { until: Date.now() + 5 * MIN, fails: 1, reason: '429' };
  seed({ [routeA]: held, 'testlab/beta-flash': held });
  setting('auto');
  const all = rig([A, B], () => assert.fail('must not dispatch'));
  assert.equal((await ask(all)).skipped, 'decision-unavailable');
  setting(routeA);
  const pinned = rig([A, B], () => assert.fail('must not dispatch'));
  assert.equal((await ask(pinned)).skipped, 'decision-unavailable');
  assert.deepEqual([...all.seen, ...pinned.seen], []);
});

test('the caller abort and a provider policy refusal set no hold', async () => {
  setting('auto');
  const refused = rig([A, B], () => ({ stopReason: 'error', errorMessage: 'content_policy_violation', content: [] }));
  assert.equal((await ask(refused)).ok, false);
  assert.equal(fs.existsSync(holdsFile), false);

  const caller = new AbortController();
  const stuck = rig([A, B], () => { setTimeout(() => caller.abort(), 10); return new Promise(() => {}); });
  assert.equal((await ask(stuck, undefined, { signal: caller.signal })).ok, false);
  assert.deepEqual(stuck.seen, ['alpha-flash']);
  assert.equal(fs.existsSync(holdsFile), false);
});

test('the judge deadline and a reply that is not a verdict do hold the route', async () => {
  setting('auto');
  const slow = rig([A, B], target => (target === A ? new Promise(() => {}) : verdict));
  await ask(slow, undefined, { timeoutMs: 20 });
  assert.equal(stored()[routeA].reason, 'deadline');
  fs.rmSync(holdsFile);
  const garbled = rig([A, B], target => (target === A ? { stopReason: 'stop', content: [{ type: 'text', text: 'not-json' }] } : verdict));
  assert.equal((await ask(garbled)).ok, true);
  assert.equal(stored()[routeA].reason, 'invalid verdict');
  fs.rmSync(holdsFile);
  const cut = rig([A, B], target => (target === A ? { stopReason: 'length', content: [] } : verdict));
  assert.equal((await ask(cut)).ok, true);
  assert.equal(stored()[routeA].reason, 'incomplete');
});

test('an answer releases a hold another session set while the request was out', async () => {
  setting('auto');
  fs.rmSync(holdsFile, { force: true });
  const rigged = rig([A, B], target => {
    if (target === A) holdRoute(dir, routeA, 'http 429', Date.now());
    return verdict;
  });
  assert.equal((await ask(rigged)).ok, true);
  assert.deepEqual(rigged.seen, ['alpha-flash']);
  assert.equal(stored()[routeA], undefined);
});

test('a corrupt holds file means no holds and is replaced by the next valid one', async () => {
  setting('auto');
  for (const junk of ['not json {', '[]', '{"version":1,"routes":{"testlab/alpha-flash":"x"}}', '{"version":2,"routes":{"testlab/alpha-flash":{"until":9e15,"fails":1,"reason":"x"}}}']) {
    fs.writeFileSync(holdsFile, junk);
    const rigged = rig([A, B], target => { if (target === A) throw new Error('boom'); return verdict; });
    assert.equal((await ask(rigged)).ok, true);
    assert.deepEqual(rigged.seen, ['alpha-flash', 'beta-flash'], junk);
    assert.equal(stored()[routeA].fails, 1);
  }
});

test('a key-shaped error text is redacted, one line and at most 160 characters in the entry and the hold', async () => {
  setting('auto');
  const key = ['sk', 'fixture0value1for2the3redaction4test'].join('-'); // assembled here so no key-shaped text sits in the source
  const rigged = rig([A, B], target => { if (target === A) return { stopReason: 'error', errorMessage: `401 bad key ${key}\nsecond line ${'word '.repeat(60)}`, content: [] }; return verdict; });
  await ask(rigged);
  const failed = rigged.entries.find(entry => entry.status === 'failed');
  assert.match(failed.error, /^401 bad key \[redacted\] second line [word ]+$/);
  assert.equal(failed.error.length, 160);
  assert.equal(fs.readFileSync(holdsFile, 'utf8').includes(key), false);
  assert.equal(stored()[routeA].reason, 'http 401', 'the hold keeps the kind only: provider text can quote the request');
});

test('hold length grows 10 min, 40 min, 160 min and stops at six hours; an active hold is not extended', () => {
  const t0 = Date.UTC(2026, 11, 13);
  let now = t0;
  const lengths = [];
  for (let i = 0; i < 5; i++) {
    holdRoute(dir, 'p/m', 'fail', now);
    const hold = readHolds(dir).get('p/m');
    lengths.push((hold.until - now) / MIN);
    now = hold.until + 1;
  }
  assert.deepEqual(lengths, [10, 40, 160, 360, 360]);
  assert.equal(readHolds(dir).get('p/m').fails, 5);
  holdRoute(dir, 'p/m', 'again', now);
  const active = readHolds(dir).get('p/m');
  holdRoute(dir, 'p/m', 'concurrent', now + MIN);
  assert.deepEqual(readHolds(dir).get('p/m'), active);
  assert.equal(isHeld(readHolds(dir), 'p/m', now + MIN), true);
  assert.equal(isHeld(readHolds(dir), 'p/m', active.until), false);
});

test('a hold that expired over a day ago starts again at ten minutes and is dropped on the next write', () => {
  const now = Date.UTC(2026, 11, 13);
  seed({ 'p/old': { until: now - 25 * 60 * MIN, fails: 3, reason: 'x' }, 'p/recent': { until: now - 23 * 60 * MIN, fails: 3, reason: 'x' } });
  holdRoute(dir, 'p/new', 'fail', now);
  assert.deepEqual(Object.keys(stored()).sort(), ['p/new', 'p/recent']);
  seed({ 'p/old': { until: now - 25 * 60 * MIN, fails: 3, reason: 'x' } });
  holdRoute(dir, 'p/old', 'fail', now);
  assert.equal(stored()['p/old'].fails, 1);
  seed({ 'p/recent': { until: now - 23 * 60 * MIN, fails: 3, reason: 'x' } });
  holdRoute(dir, 'p/recent', 'fail', now);
  assert.equal(stored()['p/recent'].fails, 4);
  releaseRoute(dir, 'p/recent');
  assert.equal(Object.hasOwn(stored(), 'p/recent'), false);
});

test('at most 64 routes are kept, the oldest hold is dropped first', () => {
  const t0 = Date.UTC(2026, 11, 13);
  for (let i = 0; i < 70; i++) holdRoute(dir, `p/m${i}`, 'fail', t0 + i * 1000);
  const routes = Object.keys(stored());
  assert.equal(routes.length, 64);
  assert.equal(routes.includes('p/m0'), false);
  assert.equal(routes.includes('p/m5'), false);
  assert.equal(routes.includes('p/m6'), true);
  assert.equal(routes.includes('p/m69'), true);
});
