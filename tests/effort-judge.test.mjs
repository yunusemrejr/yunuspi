import test, { after } from 'node:test';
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
const { askEffortJudge } = await createJiti(import.meta.dirname).import('../agent/extensions/lib/effort-judge.ts');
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
