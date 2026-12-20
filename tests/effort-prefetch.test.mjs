// Speculative effort judging: the input handler starts the tier question,
// the run consumes it only when its own gates ask the same question about the
// same text. Transport is mocked; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const jev = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/jev-client.ts')).href);
const extensionUrl = pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href;

const savedEnv = { ...process.env };
process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'effort-prefetch-test-'));
// Auto selects a registered model; these tests mock the typed Jev route.
fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ team: { decision: 'jev' } }));
process.env.OPENROUTER_API_KEY = 'sk-or-test';
process.env.PI_COST_BUDGET_USD = 'off';
process.env.PI_JEV = 'off';
delete process.env.PI_OFFLINE;
delete process.env.PIJEV_EFFORT;
delete process.env.PI_CONTEXT_GOVERNOR;

const HEALTH = Symbol.for('yunus-pi.health.v1');
const SYSTEM_PROMPT = 'system prompt '.repeat(600);
const EASY = 'what does the json flag mean';
const ANSWERS = (simple = 0.94, deep = 0.04) => ({
  simple: { type: 'noul', noul: simple },
  deep: { type: 'noul', noul: deep },
});
const OK = () => ({ model: 'typesafe/jev-1.14-20261014', answers: ANSWERS(), usage: { input_tokens: 30, cost: 0.00000126 } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Records every decision request and the abort signal the transport was given. */
function mockJev(handler = async () => OK()) {
  const calls = [], signals = [];
  jev.resetJevClient();
  jev.configureJevClient({
    fetchImpl: async (url, options) => {
      if (String(url).includes('/api/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [] }) };
      const body = JSON.parse(options.body);
      calls.push(body);
      signals.push(options.signal);
      const answer = await handler(body);
      if (answer?.status) return { ok: false, status: answer.status, text: async () => String(answer.body ?? ''), json: async () => ({}) };
      return { ok: true, status: 200, json: async () => answer };
    },
    now: () => Date.now(),
    schedule: () => ({}),
    openMs: 50,
    requestTimeoutMs: 5_000,
  });
  return { calls, signals };
}

function fakePi(initial = 'high') {
  const hooks = new Map();
  let thinking = initial;
  return {
    hooks,
    thinking: () => thinking,
    pi: {
      on(event, handler) {
        if (!hooks.has(event)) hooks.set(event, []);
        hooks.get(event).push(handler);
      },
      registerTool() {},
      registerCommand() {},
      appendEntry() {},
      getThinkingLevel() { return thinking; },
      setThinkingLevel(level) { thinking = level; },
    },
  };
}

function fakeCtx(overrides = {}) {
  return {
    hasUI: true,
    ui: { notify() {} },
    model: { provider: 'deepseek', id: 'deepseek-flash', reasoning: true, contextWindow: 1_000_000, cost: { input: 0.3, cacheRead: 0.006 } },
    sessionManager: { getSessionId: () => 'effort-prefetch-session', getBranch: () => [] },
    cwd: process.env.PI_CODING_AGENT_DIR,
    ...overrides,
  };
}

async function start({ initial = 'high', ctx: ctxOverrides } = {}) {
  process.env.PI_JEV = 'on';
  const { default: register } = await import(extensionUrl);
  const f = fakePi(initial);
  register(f.pi);
  const ctx = fakeCtx(ctxOverrides);
  const health = [];
  const previous = globalThis[HEALTH];
  globalThis[HEALTH] = (kind, data) => health.push({ kind, data });
  for (const handler of f.hooks.get('session_start') ?? []) handler({ type: 'session_start' }, ctx);
  const cleanup = () => {
    if (previous === undefined) delete globalThis[HEALTH]; else globalThis[HEALTH] = previous;
    if (savedEnv.PI_JEV === undefined) delete process.env.PI_JEV; else process.env.PI_JEV = savedEnv.PI_JEV;
  };
  return { ...f, ctx, health, cleanup };
}

const emitInput = (f, text, extra = {}) => {
  for (const handler of f.hooks.get('input') ?? []) handler({ type: 'input', source: 'interactive', text, ...extra }, f.ctx);
};
const emitRun = async (f, prompt, signal) => {
  for (const handler of f.hooks.get('before_agent_start') ?? []) {
    await handler({ type: 'before_agent_start', prompt, systemPrompt: SYSTEM_PROMPT, signal }, f.ctx);
  }
};
async function runTurn(f, text, { delayMs = 0, signal, runPrompt = text } = {}) {
  const started = performance.now();
  emitInput(f, text);
  if (delayMs) await sleep(delayMs);
  await emitRun(f, runPrompt, signal);
  return performance.now() - started;
}
const feedUsage = (f, promptTokens) => {
  for (const handler of f.hooks.get('message_end') ?? []) handler({
    type: 'message_end',
    message: { role: 'assistant', usage: { input: 100, output: 50, cacheRead: Math.max(0, promptTokens - 100), cacheWrite: 0, reasoning: 0, cost: { total: 0.0001 } } },
  }, f.ctx);
};

test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

test('the question starts at input; the run consumes it once and applies the serial outcome', async () => {
  const slow = async () => { await sleep(300); return OK(); };
  const measure = async (ctxOverrides) => {
    const mock = mockJev(slow);
    const f = await start({ ctx: ctxOverrides });
    try {
      const elapsed = await runTurn(f, EASY, { delayMs: 150 });
      return { elapsed, level: f.thinking(), calls: mock.calls.length };
    } finally { f.cleanup(); }
  };
  const serial = await measure({});
  const prefetched = await measure({ isIdle: () => true });

  assert.equal(serial.calls, 1, 'the serial path asks once');
  assert.equal(prefetched.calls, 1, 'the prefetched answer is reused, not asked again');
  assert.equal(prefetched.level, serial.level, 'same decision as the serial sequence');
  assert.equal(prefetched.level, 'minimal');
  assert.ok(prefetched.elapsed < 450, `prefetch should not wait for the 150 ms gap (took ${Math.round(prefetched.elapsed)} ms)`);
  assert.ok(serial.elapsed > 420, `the serial reference really starts after the gap (took ${Math.round(serial.elapsed)} ms)`);
  assert.ok(prefetched.elapsed < serial.elapsed - 60, 'prefetch overlaps the judge with the gap');
});

test('a run whose prompt was rewritten cancels the prefetched question and asks about the real text', async () => {
  const mock = mockJev(async () => { await sleep(80); return OK(); });
  const f = await start({ ctx: { isIdle: () => true } });
  try {
    emitInput(f, EASY);
    await sleep(50); // the early request is on the wire before the run rewrites the prompt
    await emitRun(f, `${EASY} and explain the output`);
    assert.equal(mock.calls.length, 2, 'the stale question is aborted and the real prompt is asked directly');
    assert.equal(mock.signals[0].aborted, true, 'the cancelled question carries an aborted signal');
    assert.equal(f.thinking(), 'minimal');
  } finally { f.cleanup(); }
});

test('a steering or queued message, a command, a busy context and a child start no question', async () => {
  const cases = [
    ['steer', async () => {
      const mock = mockJev();
      const f = await start({ ctx: { isIdle: () => true } });
      try { emitInput(f, EASY, { streamingBehavior: 'steer' }); await sleep(80); return { mock, f }; } catch (error) { f.cleanup(); throw error; }
    }],
    ['command', async () => {
      const mock = mockJev();
      const f = await start({ ctx: { isIdle: () => true } });
      try { emitInput(f, '/help'); await sleep(80); return { mock, f }; } catch (error) { f.cleanup(); throw error; }
    }],
    ['busy', async () => {
      const mock = mockJev();
      const f = await start({ ctx: { isIdle: () => false } });
      try { emitInput(f, EASY); await sleep(80); return { mock, f }; } catch (error) { f.cleanup(); throw error; }
    }],
    ['child', async () => {
      const previous = process.env.PI_SUBAGENT_CHILD;
      process.env.PI_SUBAGENT_CHILD = '1';
      const mock = mockJev();
      const f = await start({ ctx: { isIdle: () => true } });
      try {
        emitInput(f, EASY);
        await sleep(80);
        if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previous;
        return { mock, f };
      } catch (error) {
        if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previous;
        f.cleanup();
        throw error;
      }
    }],
  ];
  for (const [name, run] of cases) {
    const { mock, f } = await run();
    try { assert.equal(mock.calls.length, 0, `${name} never starts the early question`); }
    finally { f.cleanup(); }
  }
});

test('a cached prefix held at the ceiling asks nothing, before or after the change', async () => {
  const mock = mockJev();
  const f = await start({ ctx: { isIdle: () => true } });
  try {
    await runTurn(f, 'debug the parser race condition');
    feedUsage(f, 60_000);
    emitInput(f, EASY);
    await sleep(80);
    assert.equal(mock.calls.length, 0, 'the cache gate stops the early question');
    await emitRun(f, EASY);
    assert.equal(f.thinking(), 'high');
    assert.equal(mock.calls.length, 0, 'the run agrees: every demotion would re-read the warm prefix');
  } finally { f.cleanup(); }
});

test('a failing judge keeps the configured level whether the answer came early or late', async () => {
  const mock = mockJev(async () => ({ status: 500, body: 'upstream error' }));
  const f = await start({ ctx: { isIdle: () => true } });
  try {
    await runTurn(f, EASY, { delayMs: 150 });
    assert.equal(f.thinking(), 'high', 'a failure never moves the level');
    assert.deepEqual(mock.calls.map(call => call.model), [jev.JEV_LATEST_VERSIONED], 'the failed prefetched Jev question was not asked again');
  } finally { f.cleanup(); }
});

test('an aborted run aborts the prefetched question and leaves the level alone', async () => {
  const mock = mockJev(async () => { await sleep(300); return OK(); });
  const f = await start({ ctx: { isIdle: () => true } });
  const controller = new AbortController();
  try {
    const run = runTurn(f, EASY, { delayMs: 150, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await run;
    assert.equal(f.thinking(), 'high');
    assert.equal(mock.signals[0].aborted, true, 'the run signal reaches the early question');
  } finally { f.cleanup(); }
});
