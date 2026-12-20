// Jev-backed thinking-level routing: pure policy, the shared typed decision,
// and the cost-governor wiring. Transport is mocked; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const effort = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/effort-policy.mjs')).href);
const jev = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/jev-client.ts')).href);
const decisions = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/micro-intelligence/jev-decisions.ts')).href);
const extensionUrl = pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href;

const savedEnv = { ...process.env };
process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-effort-test-'));
// Auto selects a registered model; these tests mock the typed Jev route.
fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ team: { decision: 'jev' } }));
process.env.OPENROUTER_API_KEY = 'sk-or-test';
process.env.PI_COST_BUDGET_USD = 'off';
process.env.PI_JEV = 'off';
delete process.env.PI_OFFLINE;
delete process.env.PIJEV_EFFORT;
delete process.env.PI_CONTEXT_GOVERNOR;

const HEALTH = Symbol.for('yunus-pi.health.v1');
const ANSWERS = (simple = 0.94, deep = 0.04) => ({
  simple: { type: 'noul', noul: simple },
  deep: { type: 'noul', noul: deep },
});

function mockJev(handler = async () => ({ model: 'typesafe/jev-1.14-20261014', answers: ANSWERS(), usage: { input_tokens: 30, cost: 0.00000126 } })) {
  const calls = [];
  jev.resetJevClient();
  jev.configureJevClient({
    fetchImpl: async (url, options) => {
      if (String(url).includes('/api/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [] }) };
      calls.push(JSON.parse(options.body));
      const answer = await handler(JSON.parse(options.body));
      if (answer?.status) return { ok: false, status: answer.status, text: async () => String(answer.body ?? ''), json: async () => ({}) };
      return { ok: true, status: 200, json: async () => answer };
    },
    now: () => Date.now(),
    schedule: () => ({}),
    openMs: 50,
    requestTimeoutMs: 5_000,
  });
  return calls;
}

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
      for (const handler of hooks.get('thinking_level_select') ?? []) handler({ type: 'thinking_level_select', level, previousLevel: previous });
    },
  };
  return { pi, hooks, entries, thinking: () => thinking };
}

function fakeCtx(overrides = {}) {
  const notifications = [];
  return {
    hasUI: true,
    ui: { notify: (text, kind) => notifications.push({ text, kind }) },
    model: { provider: 'deepseek', id: 'deepseek-flash', reasoning: true, contextWindow: 1_000_000, cost: { input: 0.3, cacheRead: 0.006 } },
    sessionManager: { getSessionId: () => 'jev-effort-session', getBranch: () => [] },
    cwd: process.env.PI_CODING_AGENT_DIR,
    notifications,
    ...overrides,
  };
}

async function start(overrides) {
  const saved = process.env.PI_JEV;
  process.env.PI_JEV = 'on';
  const { default: register } = await import(extensionUrl);
  const f = fakePi(overrides?.initial);
  register(f.pi);
  const ctx = fakeCtx(overrides?.ctx);
  const health = [];
  const previous = globalThis[HEALTH];
  globalThis[HEALTH] = (kind, data) => health.push({ kind, data });
  for (const handler of f.hooks.get('session_start') ?? []) handler({ type: 'session_start' }, ctx);
  const turn = async (text, systemPrompt = 'system prompt '.repeat(600)) => {
    for (const handler of f.hooks.get('input') ?? []) handler({ type: 'input', source: 'interactive', text }, ctx);
    for (const handler of f.hooks.get('before_agent_start') ?? []) await handler({ type: 'before_agent_start', prompt: text, systemPrompt }, ctx);
  };
  const usage = (promptTokens) => {
    for (const handler of f.hooks.get('message_end') ?? []) handler({
      type: 'message_end',
      message: { role: 'assistant', usage: { input: 100, output: 50, cacheRead: Math.max(0, promptTokens - 100), cacheWrite: 0, reasoning: 0, cost: { total: 0.0001 } } },
    }, ctx);
  };
  const cleanup = () => {
    if (previous === undefined) delete globalThis[HEALTH]; else globalThis[HEALTH] = previous;
    if (saved === undefined) delete process.env.PI_JEV; else process.env.PI_JEV = saved;
  };
  return { ...f, ctx, health, turn, usage, cleanup };
}

test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

test('classification sends goal rounds, complex work and long input to the ceiling', () => {
  assert.equal(effort.classifyEffortRequest('[goal gabc, continuation 2/6] keep working').kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest('Boosts in force — 3D + Video').kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest('debug the parser race condition').kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest('migrate the authentication billing flow').kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest(`${'long request '.repeat(200)}`).kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest('```ts\nconst x = 1\n```').kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest('ok').kind, 'inherit');
  assert.equal(effort.classifyEffortRequest('what does the json flag mean').kind, 'judge');
  assert.equal(effort.classifyEffortRequest('please implement a new feature').kind, 'judge');
  assert.equal(effort.classifyEffortRequest('The tests in this repo fail. Find the root causes, fix the library code (do not change the tests), and run npm test until everything passes. Report what you fixed.').kind, 'ceiling', 'a long work request skips the model round trip');
  assert.equal(effort.classifyEffortRequest('rename the variable foo to bar in the config loader and then run the formatter over the whole src directory please').kind, 'judge', 'a mechanical cue still asks');
});

test('only two agreeing Jev scores authorize a tier; the level is clamped by ceiling and never off', () => {
  assert.equal(effort.interpretEffortAnswers({ simple: { noul: 0.95 }, deep: { noul: 0.05 } }).tier, 'easy');
  assert.equal(effort.interpretEffortAnswers({ simple: { noul: 0.65 }, deep: { noul: 0.28 } }).tier, 'moderate');
  assert.equal(effort.interpretEffortAnswers({ simple: { noul: 0.6 }, deep: { noul: 0.55 } }).ok, false);
  assert.equal(effort.interpretEffortAnswers({ simple: { noul: 0.95 } }).ok, false, 'a missing score is not evidence');
  assert.equal(effort.effortLevelForTier('easy', 'high', { shortPlain: true }), 'minimal');
  assert.equal(effort.effortLevelForTier('easy', 'high'), 'low');
  assert.equal(effort.effortLevelForTier('moderate', 'max'), 'medium');
  assert.equal(effort.effortLevelForTier('easy', 'minimal'), 'minimal', 'never below the configured ceiling');
  assert.equal(effort.effortLevelForTier('easy', 'off'), 'off', 'off stays off; never a mode flip');
});

test('the cache gate allows raises and only cheap demotions', () => {
  assert.equal(effort.gateEffortSwitch('high', 'low', 999_999).level, 'high', 'a raise always passes');
  assert.equal(effort.gateEffortSwitch('low', 'high', 1_000).level, 'low');
  assert.equal(effort.gateEffortSwitch('low', 'high', 9_000).level, 'high');
  assert.equal(effort.gateEffortSwitch('low', 'high', 9_000).gated, 'cache');
  assert.equal(effort.effortMissTokens('low', new Map([['low', 5_000]]), 12_000), 7_000);
  assert.equal(effort.effortMissTokens('low', new Map(), 12_000), 12_000);
});

test('the shared typed decision returns a tier from the Jev scores', async () => {
  const judged = await decisions.askTypedDecision('effort-tier', { state: { request: 'what does the json flag mean' } }, {
    judge: async () => ({ ok: true, answers: ANSWERS(), usage: { model: 'typesafe/jev-1.14-20261014', inputTokens: 40, costUsd: 0.000001, ms: 3, cached: false } }),
  });
  assert.equal(judged.ok, true);
  assert.equal(judged.verdict.tier, 'easy');
  const ambiguous = await decisions.askTypedDecision('effort-tier', { state: { request: 'maybe change this' } }, {
    judge: async () => ({ ok: true, answers: ANSWERS(0.6, 0.55), usage: { model: 'x', inputTokens: 1, ms: 1, cached: false } }),
  });
  assert.equal(ambiguous.ok, false);
});

test('a simple human turn steps down through Jev and the next complex turn restores the ceiling', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'minimal', 'a short judged-simple turn steps down from high');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, jev.JEV_LATEST_VERSIONED, 'the pinned Jev release is requested');
    assert.ok(f.health.some(event => event.kind === 'effort.change' && event.data.to === 'minimal'));
    assert.ok(f.entries.some(entry => entry.type === 'jev-effort-v1' && entry.data.autoLevel === 'minimal'));

    await f.turn('debug the parser race condition and migrate the loader');
    assert.equal(f.thinking(), 'high', 'a complex turn restores the configured ceiling without asking Jev');
    assert.equal(calls.length, 1);
  } finally { f.cleanup(); }
});

test('an easy turn on an on/off thinking model runs without thinking and a complex turn turns it back on', async () => {
  mockJev();
  const onOff = { provider: 'ant-ling', id: 'Ling-3.2-flash', reasoning: true, contextWindow: 256_000, cost: { input: 0.1, cacheRead: 0.02 }, thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: 'enabled', high: null, xhigh: null, max: null } };
  const f = await start({ initial: 'medium', ctx: { model: onOff } });
  try {
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'off', 'every level is the same full thinking there, so an easy turn drops it');
    await f.turn('debug the parser race condition and migrate the loader');
    assert.equal(f.thinking(), 'medium', 'a complex turn restores the configured level');
  } finally { f.cleanup(); }
});

test('a subagent child judges its own task: it starts at the session ceiling and steps down for an easy task', async () => {
  const calls = mockJev();
  const previous = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = '1';
  const f = await start();
  try {
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'minimal', 'the child steps down exactly like a main-session turn');
    assert.equal(calls.length, 1);
  } finally {
    f.cleanup();
    if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previous;
  }
});

test('an ambiguous answer, a failed judge or a goal round never changes the level', async () => {
  const ambiguous = mockJev(async () => ({ model: 'typesafe/jev-1.14-20261014', answers: ANSWERS(0.62, 0.5), usage: { input_tokens: 10, cost: 0 } }));
  let f = await start();
  try {
    await f.turn('maybe tidy this up somehow');
    assert.equal(f.thinking(), 'high');
    assert.equal(ambiguous.length, 1);
  } finally { f.cleanup(); }

  const failed = mockJev(async () => ({ status: 500, body: 'upstream error' }));
  f = await start();
  try {
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'high', 'a failed judge keeps the configured ceiling');
    assert.deepEqual(failed.map(call => call.model), [jev.JEV_LATEST_VERSIONED], 'an explicit Jev route does not fall back to Kev');
  } finally { f.cleanup(); }

  const goal = mockJev();
  f = await start();
  try {
    await f.turn('[goal gabc, continuation 1/6] do the remaining work');
    assert.equal(f.thinking(), 'high');
    assert.equal(goal.length, 0, 'goal rounds are not judged');
  } finally { f.cleanup(); }
});

test('a costly re-read holds the ceiling and is reported as an effort hold', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    await f.turn('debug the parser race condition');
    f.usage(60_000);
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'high', 'a demotion that would re-read the whole warm prefix is refused');
    assert.ok(f.health.some(event => event.kind === 'effort.held' && /jev step to minimal/.test(event.data.reason)));
    assert.equal(calls.length, 0, 'no judge call when every possible demotion is unaffordable');
  } finally { f.cleanup(); }
});

test('explicit deeper steering into the next request restores the ceiling despite a warm cache', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'minimal');
    f.usage(60_000);
    await f.turn('Think carefully about it.');
    assert.equal(f.thinking(), 'high');
    assert.equal(calls.length, 1, 'the explicit request never asks Jev to override it');
  } finally { f.cleanup(); }
});

test('a manual thinking selection wins for the rest of the session', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    await f.turn('debug the parser race condition');
    f.usage(1_000);
    f.pi.setThinkingLevel('medium');
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'medium');
    assert.equal(calls.length, 0, 'a human selection disables judged routing');
  } finally { f.cleanup(); }
});

test('two tool errors restore the ceiling at once', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    await f.turn('what does the json flag mean');
    assert.equal(f.thinking(), 'minimal');
    const toolError = async () => {
      for (const handler of f.hooks.get('tool_result') ?? []) await handler({ type: 'tool_result', isError: true, toolName: 'bash', content: [] }, f.ctx);
    };
    await toolError();
    await toolError();
    assert.equal(f.thinking(), 'high', 'a judged-simple turn that starts failing goes back to the ceiling');
    assert.equal(calls.length, 1);
  } finally { f.cleanup(); }
});

test('a reopened session restores the configured ceiling, not the automatic level it saved', async () => {
  const saved = { type: 'custom', customType: 'jev-effort-v1', data: { version: 1, ceiling: 'max', autoLevel: 'low', manual: false } };
  const calls = mockJev();
  const previousJev = process.env.PI_JEV;
  process.env.PI_JEV = 'on';
  const { default: register } = await import(extensionUrl);
  const f = fakePi('low');
  register(f.pi);
  const ctx = fakeCtx({ sessionManager: { getSessionId: () => 'resume', getBranch: () => [saved] } });
  try {
    for (const handler of f.hooks.get('session_start') ?? []) handler({ type: 'session_start' }, ctx);
    assert.equal(f.thinking(), 'max', 'the human ceiling is restored on reopen');
    assert.equal(calls.length, 0, 'restoring the ceiling needs no judge call');
  } finally {
    try {
      // A later turn is still judged from the restored ceiling.
      for (const handler of f.hooks.get('input') ?? []) handler({ type: 'input', source: 'interactive', text: 'what does the json flag mean' }, ctx);
      for (const handler of f.hooks.get('before_agent_start') ?? []) await handler({ type: 'before_agent_start', prompt: 'what does the json flag mean', systemPrompt: 'x'.repeat(2_000) }, ctx);
      assert.equal(f.thinking(), 'minimal');
    } finally {
      if (previousJev === undefined) delete process.env.PI_JEV; else process.env.PI_JEV = previousJev;
    }
  }
});

test('PIJEV_EFFORT=off disables judged routing without touching the rest', async () => {
  process.env.PIJEV_EFFORT = 'off';
  const calls = mockJev();
  const saved = process.env.PI_JEV;
  process.env.PI_JEV = 'on';
  try {
    const { default: register } = await import(extensionUrl);
    const f = fakePi('high');
    register(f.pi);
    const ctx = fakeCtx();
    for (const handler of f.hooks.get('session_start') ?? []) handler({ type: 'session_start' }, ctx);
    for (const handler of f.hooks.get('input') ?? []) handler({ type: 'input', source: 'interactive', text: 'what does the json flag mean' }, ctx);
    for (const handler of f.hooks.get('before_agent_start') ?? []) await handler({ type: 'before_agent_start', prompt: 'what does the json flag mean', systemPrompt: 'x'.repeat(2_000) }, ctx);
    assert.equal(f.thinking(), 'high');
    assert.equal(calls.length, 0);
  } finally {
    delete process.env.PIJEV_EFFORT;
    if (saved === undefined) delete process.env.PI_JEV; else process.env.PI_JEV = saved;
  }
});


test('the first request may step down even when its system prompt is large: nothing is cached yet', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    // A real harness request carries ~30k tokens of system prompt and schemas.
    // On the first request that prefix is not cached at any level, so moving
    // effort re-reads nothing already paid for; the switch budget must not
    // block the one visible decision a short session gets.
    await f.turn('what does the json flag mean', 'system prompt '.repeat(4000));
    assert.equal(f.thinking(), 'minimal');
    assert.ok(!f.health.some(event => event.kind === 'effort.held'), 'a cold prefix is not reported as a costly re-read');
    assert.equal(calls.length, 1);
  } finally { f.cleanup(); }
});

// A subagent's assignment is judged by the decision model on the child's first
// turn only; length and code in the brief no longer send it to the ceiling.
async function asChild(run) {
  const previous = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = '1';
  try { return await run(); } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previous;
  }
}
const LONG_CODE_BRIEF = `Read the loader and list every exported function with its file and line.\n\`\`\`ts\nexport const load = () => 1;\n\`\`\`\n${'Report each name once, in source order, with its line number. '.repeat(40)}`;

test('assignment classification ignores length and code but keeps the critical and goal cues', () => {
  assert.ok(LONG_CODE_BRIEF.length > 1500);
  assert.equal(effort.classifyEffortRequest(LONG_CODE_BRIEF).kind, 'ceiling', 'a user request this long still skips the judge');
  assert.equal(effort.classifyEffortRequest(LONG_CODE_BRIEF, { assignment: true }).kind, 'judge');
  assert.equal(effort.classifyEffortRequest('Find the files that read the settings and list them, then summarise each in two lines of plain words so the caller can pick.', { assignment: true }).kind, 'judge');
  assert.equal(effort.classifyEffortRequest('Rotate the production credentials in the billing service', { assignment: true }).kind, 'ceiling');
  assert.equal(effort.classifyEffortRequest('[goal gabc, continuation 2/6] keep going', { assignment: true }).kind, 'ceiling');
});

test('the assignment excerpt keeps the first 2000 and last 1000 characters of a brief over 3000', () => {
  const brief = `${'a'.repeat(2000)}${'m'.repeat(900)}${'z'.repeat(1000)}`;
  assert.equal(brief.length, 3900);
  const excerpt = effort.assignmentExcerpt(brief);
  assert.ok(excerpt.startsWith('a'.repeat(2000)) && excerpt.endsWith('z'.repeat(1000)));
  assert.equal(excerpt.includes('m'), false);
  assert.equal(excerpt.length, 3000 + effort.ASSIGNMENT_EXCERPT_MARK.length);
  const exactly = 'x'.repeat(3000);
  assert.equal(effort.assignmentExcerpt(exactly), exactly);
});

test('the assignment-tier decision reads the same bars as effort-tier and asks about the assignment', async () => {
  const asked = [];
  const judge = (answers) => async (_site, _state, questions) => {
    asked.push(questions);
    return { ok: true, answers, usage: { model: 'x', inputTokens: 1, ms: 1, cached: false } };
  };
  const easy = await decisions.askTypedDecision('assignment-tier', { state: { request: 'list the exports' } }, { judge: judge(ANSWERS()) });
  assert.equal(easy.verdict.tier, 'easy');
  const moderate = await decisions.askTypedDecision('assignment-tier', { state: { request: 'list the exports' } }, { judge: judge(ANSWERS(0.65, 0.28)) });
  assert.equal(moderate.verdict.tier, 'moderate');
  const unsure = await decisions.askTypedDecision('assignment-tier', { state: { request: 'list the exports' } }, { judge: judge(ANSWERS(0.6, 0.55)) });
  assert.equal(unsure.ok, false);
  assert.match(asked[0].deep.instructions, /^Does this assignment need careful multi-step reasoning: diagnosing a fault, designing something, weighing trade-offs, or verifying subtle behaviour\?$/);
  assert.match(asked[0].simple.instructions, /^Is this assignment mechanical: find, read, list or extract something, run a given command, or apply an edit that is already specified\?$/);
});

test('a child with a long brief that holds code steps down when the decision model calls it mechanical', async () => {
  const calls = mockJev();
  await asChild(async () => {
    const f = await start();
    try {
      await f.turn(LONG_CODE_BRIEF);
      assert.equal(calls.length, 1, 'the judge is asked even though the brief is long and holds code');
      assert.match(JSON.stringify(calls[0].questions), /Is this assignment mechanical/);
      assert.equal(f.thinking(), 'low', 'an easy assignment that is not short steps to low');
      assert.ok(f.health.some(event => event.kind === 'effort.change' && event.data.to === 'low'));
      assert.ok(f.entries.some(entry => entry.type === 'jev-effort-v1' && entry.data.autoLevel === 'low'));
    } finally { f.cleanup(); }
  });
});

test('a child steps to medium for a moderate verdict and never below the configured floor', async () => {
  mockJev(async () => ({ model: 'typesafe/jev-1.14-20261014', answers: ANSWERS(0.65, 0.28), usage: { input_tokens: 10, cost: 0 } }));
  await asChild(async () => {
    const f = await start({ initial: 'xhigh' });
    try {
      await f.turn(LONG_CODE_BRIEF);
      assert.equal(f.thinking(), 'medium');
    } finally { f.cleanup(); }
  });
  mockJev();
  await asChild(async () => {
    const f = await start({ initial: 'minimal' });
    try {
      await f.turn(LONG_CODE_BRIEF);
      assert.equal(f.thinking(), 'minimal', 'a launch level below the judge floor is never raised or turned off');
    } finally { f.cleanup(); }
  });
});

test('a child keeps its launch level when the decision model abstains or fails', async () => {
  mockJev(async () => ({ model: 'typesafe/jev-1.14-20261014', answers: ANSWERS(0.62, 0.5), usage: { input_tokens: 10, cost: 0 } }));
  await asChild(async () => {
    const f = await start();
    try {
      await f.turn(LONG_CODE_BRIEF);
      assert.equal(f.thinking(), 'high');
    } finally { f.cleanup(); }
  });
  const failed = mockJev(async () => ({ status: 500, body: 'upstream error' }));
  await asChild(async () => {
    const f = await start();
    try {
      await f.turn(LONG_CODE_BRIEF);
      assert.equal(f.thinking(), 'high');
      assert.deepEqual(failed.map(call => call.model), [jev.JEV_LATEST_VERSIONED], 'the child inherits the explicit Jev route');
    } finally { f.cleanup(); }
  });
});

test('a child judges its first turn only and sends a long brief as its head and tail', async () => {
  const calls = mockJev();
  await asChild(async () => {
    const f = await start();
    try {
      const brief = `HEAD ${'a '.repeat(1050)} MIDDLE-MARKER ${'b '.repeat(450)} ${'c '.repeat(550)} TAIL`;
      await f.turn(brief);
      assert.equal(calls.length, 1);
      const sent = calls[0].state.request;
      assert.ok(sent.startsWith('HEAD ') && sent.endsWith(' TAIL'));
      assert.equal(sent.includes('MIDDLE-MARKER'), false, 'the middle of a long brief is not sent');
      assert.equal(sent.length, 3000 + effort.ASSIGNMENT_EXCERPT_MARK.length);
      await f.turn('and now list the exports of the loader');
      assert.equal(calls.length, 1, 'a later turn of the same child is not judged again');
      assert.equal(f.thinking(), 'low');
    } finally { f.cleanup(); }
  });
});

test('the main session is unchanged: a long request with code goes to the ceiling without a judge call', async () => {
  const calls = mockJev();
  const f = await start();
  try {
    await f.turn(LONG_CODE_BRIEF);
    assert.equal(calls.length, 0);
    assert.equal(f.thinking(), 'high');
    await f.turn('what does the json flag mean');
    assert.match(JSON.stringify(calls[0].questions), /Is this request simple, mechanical or conversational/, 'the user-request wording is still used outside a child');
  } finally { f.cleanup(); }
});

test('a forked child keeps the launch level and a task context block does not decide the level', async () => {
  const calls = mockJev();
  await asChild(async () => {
    const forked = await start({ ctx: { sessionManager: { getSessionId: () => 'fork', getBranch: () => [{ type: 'message', message: { role: 'assistant', usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.0001 } } } }] } } });
    try {
      await forked.turn('list the exports of the loader');
      assert.equal(calls.length, 0, 'the replayed history is cached at the launch level: no judge call');
      assert.equal(forked.thinking(), 'high');
    } finally { forked.cleanup(); }
    const f = await start();
    try {
      await f.turn('list the exports of the loader\n\nTask context (shared Task State Graph, advisory — verify before relying):\naudit the security of the billing flow');
      assert.equal(calls.length, 1, 'cue words in the appended context do not skip the judge');
      assert.doesNotMatch(JSON.stringify(calls[0].state), /billing/);
      assert.equal(f.thinking(), 'minimal', 'a short plain easy brief steps to minimal');
    } finally { f.cleanup(); }
  });
});

test('DeepSeek cannot reuse an old effort mark after a rewrite or a reported eviction', async () => {
  for (const provider of ['deepseek', 'openrouter']) for (const cause of ['compact', 'eviction']) {
    mockJev();
    const model = { ...fakeCtx().model, provider, id: 'deepseek-v4-flash' };
    const f = await start({ ctx: { model } });
    try {
      await f.turn('what does the json flag mean');
      assert.equal(f.thinking(), 'minimal');
      f.usage(60000);
      if (cause === 'compact') f.hooks.get('session_compact')[0]({}, f.ctx);
      await f.turn('debug the parser race condition');
      assert.equal(f.thinking(), 'high');
      f.hooks.get('message_end')[0]({ message: { role: 'assistant', model: model.id, provider, stopReason: 'stop',
        usage: { input: 61000, cacheRead: 0, cacheReadReported: true } } }, f.ctx);
      await f.turn('what does the json flag mean');
      assert.equal(f.thinking(), 'high', provider + ' ' + cause);
    } finally { f.cleanup(); }
  }
});
