import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { completeSimple } from '@yunuspi/ai/compat';

const root = path.resolve(import.meta.dirname, '..');
const costGovernorUrl = pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href;
const microUrl = pathToFileURL(path.join(root, 'agent/extensions/micro-intelligence.ts')).href;

const { default: registerCostGovernor, deterministicFastEffortTier } = await import(costGovernorUrl);
const { default: registerMicro, resolveContextWaitCapMs, settleMicroAnalyses, lastMicroRequest } = await import(microUrl);

const HEALTH = Symbol.for('yunus-pi.health.v1');

const savedEnv = { ...process.env };
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-paths-test-'));

test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('deterministicFastEffortTier accepts bounded mechanical prompts and rejects complex/guarded inputs', () => {
  const savedFastPath = process.env.PI_EFFORT_FAST_PATH;
  delete process.env.PI_EFFORT_FAST_PATH;
  try {
    assert.equal(deterministicFastEffortTier('Fix typo in README.md'), 'easy');
    assert.equal(deterministicFastEffortTier('    Fix typo in README.md'), undefined);
    assert.equal(deterministicFastEffortTier('Format indentation in one-line comment'), 'easy');
    assert.equal(deterministicFastEffortTier('Simple whitespace cleanup'), 'easy');

    // Guard rejections
    assert.equal(deterministicFastEffortTier(''), undefined);
    assert.equal(deterministicFastEffortTier('   \n  '), undefined);
    assert.equal(deterministicFastEffortTier(`Fix typo ${'x '.repeat(220)}`), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo in ```ts\nconst x = 1;\n```'), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo in ~~~ts\nconst x = 1;\n~~~'), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo:\n- first item\n- second item'), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo:\n+ first item\n+ second item'), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo:\n1. first item\n2. second item'), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo in README.md', { failures: 1 }), undefined);
    assert.equal(deterministicFastEffortTier('Fix typo in README.md', { fastPathEnabled: false }), undefined);

    for (const disabled of ['0', 'off', 'false', 'no']) {
      process.env.PI_EFFORT_FAST_PATH = disabled;
      assert.equal(deterministicFastEffortTier('Fix typo in README.md'), undefined, `PI_EFFORT_FAST_PATH=${disabled}`);
    }
    assert.equal(deterministicFastEffortTier('Fix typo in README.md', { fastPathEnabled: true }), 'easy');
    delete process.env.PI_EFFORT_FAST_PATH;

    // Complex / critical / debug / refactor / multi-file rejections
    assert.equal(deterministicFastEffortTier('Debug the intermittent race condition in worker queue'), undefined);
    assert.equal(deterministicFastEffortTier('Migrate authentication billing credentials'), undefined);
    assert.equal(deterministicFastEffortTier('Refactor the parser and update the compiler'), undefined);
    assert.equal(deterministicFastEffortTier('Update foo.ts and bar.ts to align types'), undefined);
    assert.equal(deterministicFastEffortTier('Architect a distributed cache with failover'), undefined);
  } finally {
    if (savedFastPath === undefined) delete process.env.PI_EFFORT_FAST_PATH;
    else process.env.PI_EFFORT_FAST_PATH = savedFastPath;
  }
});

function fakePi(initial = 'high') {
  const hooks = new Map();
  const entries = [];
  let thinking = initial;
  const pi = {
    on(event, handler) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
    },
    registerTool() {},
    registerCommand() {},
    appendEntry(type, data) { entries.push({ type, data }); },
    getThinkingLevel() { return thinking; },
    setThinkingLevel(level) {
      const previous = thinking;
      thinking = level;
      for (const handler of hooks.get('thinking_level_select') ?? []) {
        handler({ type: 'thinking_level_select', level, previousLevel: previous });
      }
    },
  };
  return { pi, hooks, entries, thinking: () => thinking };
}

function setupEffortHarness({ fastPathEnv } = {}) {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'cg-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ team: { decision: 'openrouter/deepseek/deepseek-v4-flash' } }));
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevJev = process.env.PI_JEV;
  const prevCost = process.env.PI_COST_BUDGET_USD;
  const prevFast = process.env.PI_EFFORT_FAST_PATH;
  const prevOffline = process.env.PI_OFFLINE;
  const prevSensitive = process.env.PI_DECISIONS_SENSITIVE;
  const prevSubagent = process.env.PI_SUBAGENT_CHILD;
  const prevJevEffort = process.env.PIJEV_EFFORT;
  const prevPolicy = process.env.PI_EFFORT_POLICY;
  const prevAdaptiveEffort = process.env.PI_ADAPTIVE_EFFORT;
  const prevGovernor = process.env.PI_CONTEXT_GOVERNOR;

  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_JEV = 'on';
  process.env.PI_COST_BUDGET_USD = 'off';
  delete process.env.PI_OFFLINE;
  delete process.env.PI_DECISIONS_SENSITIVE;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PIJEV_EFFORT;
  delete process.env.PI_EFFORT_POLICY;
  delete process.env.PI_ADAPTIVE_EFFORT;
  delete process.env.PI_CONTEXT_GOVERNOR;
  if (fastPathEnv === undefined) delete process.env.PI_EFFORT_FAST_PATH;
  else process.env.PI_EFFORT_FAST_PATH = fastPathEnv;

  let completeSimpleCalls = 0;
  const decisionModel = {
    provider: 'openrouter',
    id: 'deepseek/deepseek-v4-flash',
    api: 'openai-completions',
    maxTokens: 1200,
    contextWindow: 128_000,
    reasoning: true,
    cost: { input: 0.1, cacheRead: 0.01 },
  };
  const sessionModel = {
    provider: 'deepseek',
    id: 'deepseek-chat',
    reasoning: true,
    contextWindow: 1_000_000,
    cost: { input: 0.3, cacheRead: 0.006 },
  };

  const f = fakePi('high');
  registerCostGovernor(f.pi);

  const ctx = {
    hasUI: true,
    ui: { notify() {} },
    model: sessionModel,
    cwd: dir,
    sessionManager: { getSessionId: () => `fast-effort-${path.basename(dir)}`, getBranch: () => [], appendCustomEntry() {} },
    modelRegistry: {
      getAvailable: () => [decisionModel],
      completeSimple: async () => {
        completeSimpleCalls += 1;
        return {
          stopReason: 'stop',
          content: [{ type: 'text', text: JSON.stringify({ simple: 0.92, deep: 0.05 }) }],
          usage: { input: 25 },
        };
      },
    },
  };

  const health = [];
  const prevHealth = globalThis[HEALTH];
  globalThis[HEALTH] = (kind, data) => health.push({ kind, data });

  for (const handler of f.hooks.get('session_start') ?? []) handler({ type: 'session_start' }, ctx);

  const turn = async (text) => {
    for (const handler of f.hooks.get('input') ?? []) handler({ type: 'input', source: 'interactive', text }, ctx);
    for (const handler of f.hooks.get('before_agent_start') ?? []) {
      await handler({ type: 'before_agent_start', prompt: text, systemPrompt: 'system '.repeat(400) }, ctx);
    }
  };

  const cleanup = () => {
    if (prevHealth === undefined) delete globalThis[HEALTH]; else globalThis[HEALTH] = prevHealth;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevJev === undefined) delete process.env.PI_JEV; else process.env.PI_JEV = prevJev;
    if (prevCost === undefined) delete process.env.PI_COST_BUDGET_USD; else process.env.PI_COST_BUDGET_USD = prevCost;
    if (prevFast === undefined) delete process.env.PI_EFFORT_FAST_PATH; else process.env.PI_EFFORT_FAST_PATH = prevFast;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = prevOffline;
    if (prevSensitive === undefined) delete process.env.PI_DECISIONS_SENSITIVE; else process.env.PI_DECISIONS_SENSITIVE = prevSensitive;
    if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevSubagent;
    if (prevJevEffort === undefined) delete process.env.PIJEV_EFFORT; else process.env.PIJEV_EFFORT = prevJevEffort;
    if (prevPolicy === undefined) delete process.env.PI_EFFORT_POLICY; else process.env.PI_EFFORT_POLICY = prevPolicy;
    if (prevAdaptiveEffort === undefined) delete process.env.PI_ADAPTIVE_EFFORT; else process.env.PI_ADAPTIVE_EFFORT = prevAdaptiveEffort;
    if (prevGovernor === undefined) delete process.env.PI_CONTEXT_GOVERNOR; else process.env.PI_CONTEXT_GOVERNOR = prevGovernor;
  };

  return { ...f, ctx, health, turn, calls: () => completeSimpleCalls, cleanup };
}

test('cost-governor fast-path steps down mechanical prompts with zero aux-model calls', async () => {
  const h = setupEffortHarness();
  try {
    await h.turn('Fix typo in README.md');
    assert.equal(h.thinking(), 'minimal');
    assert.equal(h.calls(), 0, 'fast-path must bypass aux-model completeSimple');
    assert.ok(h.health.some((e) => e.kind === 'effort.change' && e.data.to === 'minimal' && /fast-path/.test(e.data.reason)));
    assert.ok(h.entries.some((e) => e.type === 'jev-effort-v1' && e.data.autoLevel === 'minimal'));

    // Repeated mechanical prompt keeps minimal without bouncing or calling aux model
    await h.turn('Simple whitespace cleanup');
    assert.equal(h.thinking(), 'minimal');
    assert.equal(h.calls(), 0);

    // Complex prompt restores ceiling without fast-path
    await h.turn('debug the parser race condition and migrate the loader');
    assert.equal(h.thinking(), 'high');
    assert.equal(h.calls(), 0);

    // Ambiguous / non-mechanical short question does NOT take fast-path and calls aux model
    await h.turn('what does the json flag mean');
    assert.equal(h.calls(), 1, 'non-mechanical prompt must still consult aux model');
    assert.equal(h.thinking(), 'minimal');
  } finally {
    h.cleanup();
  }
});

test('cost-governor skips fast-path after tool errors on extension follow-up', async () => {
  const h = setupEffortHarness();
  try {
    await h.turn('debug the parser race condition');
    assert.equal(h.thinking(), 'high');
    for (const handler of h.hooks.get('tool_result') ?? []) {
      await handler({ type: 'tool_result', isError: true, toolName: 'bash', content: [] }, h.ctx);
    }
    // Extension follow-up skips `input` reset so effortTurnErrors stays > 0.
    for (const handler of h.hooks.get('before_agent_start') ?? []) {
      await handler({ type: 'before_agent_start', prompt: 'Fix typo in README.md', systemPrompt: 'system '.repeat(400) }, h.ctx);
    }
    assert.equal(h.calls(), 1, 'after tool error, mechanical follow-up must not fast-path');
  } finally {
    h.cleanup();
  }
});

test('cost-governor respects PI_EFFORT_FAST_PATH=0 kill switch', async () => {
  const h = setupEffortHarness({ fastPathEnv: '0' });
  try {
    await h.turn('Fix typo in README.md');
    assert.equal(h.calls(), 1, 'with fast-path disabled, mechanical prompt falls back to aux model');
    assert.equal(h.thinking(), 'minimal');
  } finally {
    h.cleanup();
  }
});

test('resolveContextWaitCapMs clamps finite values and defaults invalid or empty inputs to 1500', () => {
  assert.equal(resolveContextWaitCapMs(undefined), 1500);
  assert.equal(resolveContextWaitCapMs(''), 1500);
  assert.equal(resolveContextWaitCapMs('   '), 1500);
  assert.equal(resolveContextWaitCapMs('not-a-number'), 1500);
  assert.equal(resolveContextWaitCapMs('-1'), 1500);
  assert.equal(resolveContextWaitCapMs('NaN'), 1500);
  assert.equal(resolveContextWaitCapMs('Infinity'), 1500);
  assert.equal(resolveContextWaitCapMs('0'), 0);
  assert.equal(resolveContextWaitCapMs('60'), 60);
  assert.equal(resolveContextWaitCapMs('1500'), 1500);
  assert.equal(resolveContextWaitCapMs('8000'), 8000);
  assert.equal(resolveContextWaitCapMs('25000'), 8000);
});

function sseAnswer(text) {
  const base = { id: 'synthetic-completion', object: 'chat.completion.chunk', created: 1, model: 'advisor' };
  const rows = [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } },
  ];
  return new Response(rows.map((r) => `data: ${JSON.stringify(r)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function setupMicroFixture(t, { delayMs = 500, waitCapEnv = '60' } = {}) {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'micro-'));
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevExcl = process.env.PI_MODEL_EXCLUSIONS_PATH;
  const prevHealthFile = process.env.PI_PROVIDER_STATE_FILE;
  const prevLean = process.env.PI_LEAN_GATES;
  const prevAdaptive = process.env.PI_ADAPTIVE_EXECUTION;
  const prevWait = process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS;
  const prevMicro = process.env.PI_MICRO_INTELLIGENCE;
  const prevSubagent = process.env.PI_SUBAGENT_CHILD;

  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_MODEL_EXCLUSIONS_PATH = path.join(dir, 'exclusions.json');
  process.env.PI_PROVIDER_STATE_FILE = path.join(dir, 'health.json');
  process.env.PI_LEAN_GATES = 'on';
  process.env.PI_ADAPTIVE_EXECUTION = 'off';
  delete process.env.PI_MICRO_INTELLIGENCE;
  delete process.env.PI_SUBAGENT_CHILD;
  if (waitCapEnv === undefined) delete process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS;
  else process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS = waitCapEnv;

  const model = {
    provider: 'fast-path-fixture',
    id: 'advisor',
    name: 'Synthetic advisor',
    api: 'openai-completions',
    baseUrl: 'https://synthetic.invalid/v1',
    contextWindow: 65536,
    maxTokens: 16384,
    reasoning: true,
    input: ['text'],
    thinkingLevelMap: { off: null },
    compat: { supportsReasoningEffort: true, maxTokensField: 'max_completion_tokens' },
    cost: { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 },
  };
  const sessionId = `micro-fast-${path.basename(dir)}`;
  const hooks = new Map();
  const health = [];
  const prevHealth = globalThis[HEALTH];
  globalThis[HEALTH] = (kind, data) => health.push({ kind, data });

  let transportAborted = false;
  const answer = JSON.stringify({ intent: 'Inspect synthetic parser', taskLabel: 'Parser review', confidence: 0.9, explicitConstraints: ['Preserve API.'] });
  const complete = async (selected, context, options) => completeSimple(selected, context, {
    ...options,
    apiKey: 'synthetic-key',
    fetch: async (_url, init) => {
      init.signal?.addEventListener?.('abort', () => { transportAborted = true; }, { once: true });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        init.signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (init.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      return sseAnswer(answer);
    },
  });

  const ctx = {
    cwd: dir,
    model,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getBranch: () => [] },
    modelRegistry: {
      getAvailable: () => [model],
      find: () => model,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'synthetic-key' }),
      completeSimple: complete,
    },
    ui: { setStatus() {} },
  };

  registerMicro(
    {
      on: (name, handler) => {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(handler);
      },
      registerTool() {},
      registerMessageRenderer() {},
      events: { emit() {} },
      sendMessage: async () => {},
    },
    { classify: () => undefined, warmup() {} },
  );

  const lifecycle = new AbortController();
  t.after(async () => {
    lifecycle.abort(new Error('Fixture cleanup'));
    for (const h of hooks.get('session_shutdown') ?? []) await h({}, ctx);
    await settleMicroAnalyses();
    if (prevHealth === undefined) delete globalThis[HEALTH]; else globalThis[HEALTH] = prevHealth;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevExcl === undefined) delete process.env.PI_MODEL_EXCLUSIONS_PATH; else process.env.PI_MODEL_EXCLUSIONS_PATH = prevExcl;
    if (prevHealthFile === undefined) delete process.env.PI_PROVIDER_STATE_FILE; else process.env.PI_PROVIDER_STATE_FILE = prevHealthFile;
    if (prevLean === undefined) delete process.env.PI_LEAN_GATES; else process.env.PI_LEAN_GATES = prevLean;
    if (prevAdaptive === undefined) delete process.env.PI_ADAPTIVE_EXECUTION; else process.env.PI_ADAPTIVE_EXECUTION = prevAdaptive;
    if (prevWait === undefined) delete process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS; else process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS = prevWait;
    if (prevMicro === undefined) delete process.env.PI_MICRO_INTELLIGENCE; else process.env.PI_MICRO_INTELLIGENCE = prevMicro;
    if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevSubagent;
  });

  for (const h of hooks.get('session_start') ?? []) await h({ reason: 'new' }, ctx);
  const prompt = 'Inspect the synthetic parser. Preserve the API.';
  return {
    health,
    transportAborted: () => transportAborted,
    analysis: () => lastMicroRequest(`owner-${sessionId}`)?.promptAnalysis,
    startInput(requestId, signal = new AbortController().signal) {
      const event = {
        source: 'interactive',
        text: prompt,
        originalText: prompt,
        requestId,
        turnId: `turn-${requestId}`,
        processId: 'synthetic-process',
        sessionId,
        guardianOwnerId: `owner-${sessionId}`,
        signal: AbortSignal.any([lifecycle.signal, signal]),
      };
      for (const h of hooks.get('input') ?? []) h(event, ctx);
      return { event, turnSignal: signal };
    },
    async runContext(event, contextSignal) {
      let result;
      for (const h of hooks.get('context') ?? []) {
        const res = await h({
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          requestMessages: [{ requestId: event.requestId, turnId: event.turnId, messageIndex: 0 }],
        }, { ...ctx, signal: contextSignal });
        if (res !== undefined) result = res;
      }
      return result;
    },
    async endAgent() {
      for (const h of hooks.get('agent_end') ?? []) await h({}, ctx);
    },
  };
}

test('micro-intelligence context wait cap fails open under slow analysis without aborting ctx.signal or inflight request', async (t) => {
  const f = await setupMicroFixture(t, { delayMs: 800, waitCapEnv: '60' });
  const turnController = new AbortController();
  const { event } = f.startInput('bounded-wait-1', turnController.signal);

  const started = performance.now();
  const result = await f.runContext(event, turnController.signal);
  const elapsedMs = performance.now() - started;

  assert.equal(result, undefined, 'timed-out context wait must fail open');
  assert.ok(elapsedMs < 500, `expected bounded context wait < 500ms (well below 800ms slow analysis), got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(turnController.signal.aborted, false, 'ctx.signal must not be aborted on wait timeout');
  assert.equal(f.transportAborted(), false, 'inflight analysis controller must not be aborted on wait timeout');
  assert.ok(
    f.health.some((e) => e.kind === 'ml.prompt.context_wait_timeout' && e.data.waitCapMs === 60 && e.data.pending === 1 && e.data.count === 1),
    'context wait timeout must emit ml.prompt.context_wait_timeout health metric',
  );

  // Subsequent tool-loop context pass in the same turn must not re-stall.
  const secondStarted = performance.now();
  const secondResult = await f.runContext(event, turnController.signal);
  const secondElapsedMs = performance.now() - secondStarted;
  assert.equal(secondResult, undefined);
  assert.ok(secondElapsedMs < 80, `expected subsequent context pass not to re-stall, got ${secondElapsedMs.toFixed(1)}ms`);

  // Let the 800ms background analysis finish cleanly to verify it was not aborted.
  await settleMicroAnalyses();
  assert.equal(f.transportAborted(), false);
  assert.equal(f.analysis()?.source, 'model');
});

test('micro-intelligence agent_end aborts a timed-out analysis that is still inflight', async (t) => {
  const f = await setupMicroFixture(t, { delayMs: 800, waitCapEnv: '40' });
  const turnController = new AbortController();
  const { event } = f.startInput('timed-out-abandon', turnController.signal);

  await f.runContext(event, turnController.signal);
  assert.equal(f.transportAborted(), false);
  await f.endAgent();
  await settleMicroAnalyses();
  assert.equal(f.transportAborted(), true, 'agent_end must abort unconsumed timed-out inflight analysis');
});

test('micro-intelligence context wait timeout counts only still-pending analyses when another settled', async (t) => {
  let callIndex = 0;
  const dir = fs.mkdtempSync(path.join(tempRoot, 'micro-mixed-'));
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevExcl = process.env.PI_MODEL_EXCLUSIONS_PATH;
  const prevHealthFile = process.env.PI_PROVIDER_STATE_FILE;
  const prevLean = process.env.PI_LEAN_GATES;
  const prevAdaptive = process.env.PI_ADAPTIVE_EXECUTION;
  const prevWait = process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS;
  const prevMicro = process.env.PI_MICRO_INTELLIGENCE;
  const prevSubagent = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_MODEL_EXCLUSIONS_PATH = path.join(dir, 'exclusions.json');
  process.env.PI_PROVIDER_STATE_FILE = path.join(dir, 'health.json');
  process.env.PI_LEAN_GATES = 'on';
  process.env.PI_ADAPTIVE_EXECUTION = 'off';
  process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS = '60';
  delete process.env.PI_MICRO_INTELLIGENCE;
  delete process.env.PI_SUBAGENT_CHILD;

  const model = {
    provider: 'fast-path-fixture',
    id: 'advisor',
    name: 'Synthetic advisor',
    api: 'openai-completions',
    baseUrl: 'https://synthetic.invalid/v1',
    contextWindow: 65536,
    maxTokens: 16384,
    reasoning: true,
    input: ['text'],
    thinkingLevelMap: { off: null },
    compat: { supportsReasoningEffort: true, maxTokensField: 'max_completion_tokens' },
    cost: { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 },
  };
  const sessionId = `micro-mixed-${path.basename(dir)}`;
  const hooks = new Map();
  const health = [];
  const prevHealth = globalThis[HEALTH];
  globalThis[HEALTH] = (kind, data) => health.push({ kind, data });
  const answer = JSON.stringify({ intent: 'Inspect synthetic parser', taskLabel: 'Parser review', confidence: 0.9, explicitConstraints: [] });
  const ctx = {
    cwd: dir,
    model,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getBranch: () => [] },
    modelRegistry: {
      getAvailable: () => [model],
      find: () => model,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'synthetic-key' }),
      completeSimple: async (selected, context, options) => completeSimple(selected, context, {
        ...options,
        apiKey: 'synthetic-key',
        fetch: async (_url, init) => {
          const idx = ++callIndex;
          const delay = idx === 1 ? 5 : 400;
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, delay);
            init.signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          if (init.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          return sseAnswer(answer);
        },
      }),
    },
    ui: { setStatus() {} },
  };
  registerMicro(
    {
      on: (name, handler) => {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(handler);
      },
      registerTool() {},
      registerMessageRenderer() {},
      events: { emit() {} },
      sendMessage: async () => {},
    },
    { classify: () => undefined, warmup() {} },
  );
  const lifecycle = new AbortController();
  t.after(async () => {
    lifecycle.abort(new Error('Fixture cleanup'));
    for (const h of hooks.get('session_shutdown') ?? []) await h({}, ctx);
    await settleMicroAnalyses();
    if (prevHealth === undefined) delete globalThis[HEALTH]; else globalThis[HEALTH] = prevHealth;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevExcl === undefined) delete process.env.PI_MODEL_EXCLUSIONS_PATH; else process.env.PI_MODEL_EXCLUSIONS_PATH = prevExcl;
    if (prevHealthFile === undefined) delete process.env.PI_PROVIDER_STATE_FILE; else process.env.PI_PROVIDER_STATE_FILE = prevHealthFile;
    if (prevLean === undefined) delete process.env.PI_LEAN_GATES; else process.env.PI_LEAN_GATES = prevLean;
    if (prevAdaptive === undefined) delete process.env.PI_ADAPTIVE_EXECUTION; else process.env.PI_ADAPTIVE_EXECUTION = prevAdaptive;
    if (prevWait === undefined) delete process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS; else process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS = prevWait;
    if (prevMicro === undefined) delete process.env.PI_MICRO_INTELLIGENCE; else process.env.PI_MICRO_INTELLIGENCE = prevMicro;
    if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevSubagent;
  });

  for (const h of hooks.get('session_start') ?? []) await h({ reason: 'new' }, ctx);
  const prompt = 'Inspect the synthetic parser. Preserve the API.';
  const mkEvent = (id) => ({
    source: 'interactive',
    text: prompt,
    originalText: prompt,
    requestId: id,
    turnId: `turn-${id}`,
    processId: 'synthetic-process',
    sessionId,
    guardianOwnerId: `owner-${sessionId}`,
    signal: lifecycle.signal,
  });
  const e1 = mkEvent('fast-req-1');
  const e2 = mkEvent('slow-req-2');
  for (const h of hooks.get('input') ?? []) h(e1, ctx);
  for (const h of hooks.get('input') ?? []) h(e2, ctx);
  // Wait long enough for fast-req-1 (5ms) to settle while slow-req-2 (400ms) stays inflight.
  await new Promise((r) => setTimeout(r, 25));

  for (const h of hooks.get('context') ?? []) {
    await h({
      messages: [
        { role: 'user', content: [{ type: 'text', text: prompt }] },
        { role: 'user', content: [{ type: 'text', text: prompt }] },
      ],
      requestMessages: [
        { requestId: e1.requestId, turnId: e1.turnId, messageIndex: 0 },
        { requestId: e2.requestId, turnId: e2.turnId, messageIndex: 1 },
      ],
    }, { ...ctx, signal: lifecycle.signal });
  }
  const timeoutEvent = health.find((e) => e.kind === 'ml.prompt.context_wait_timeout');
  assert.ok(timeoutEvent, 'expected timeout health event');
  assert.equal(timeoutEvent.data.pending, 1, 'only the still-inflight request must be counted as pending');
  await settleMicroAnalyses();
});

test('micro-intelligence context wait cap 0 skips waiting immediately', async (t) => {
  const f = await setupMicroFixture(t, { delayMs: 400, waitCapEnv: '0' });
  const turnController = new AbortController();
  const { event } = f.startInput('zero-wait-1', turnController.signal);

  const started = performance.now();
  const result = await f.runContext(event, turnController.signal);
  const elapsedMs = performance.now() - started;

  assert.equal(result, undefined);
  assert.ok(elapsedMs < 50, `expected zero wait cap to return immediately, got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(turnController.signal.aborted, false);
  assert.equal(f.health.some((e) => e.kind === 'ml.prompt.context_wait_timeout'), false);
  await settleMicroAnalyses();
});
