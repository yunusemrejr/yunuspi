// 29 Nov 2026: a plain worker's detour question goes to a cheap independent
// decider first; the Jev cascade stands behind it inside the same budget.
// Every judge request must deny data collection and mask secrets, and only a
// plain worker with a seen, non-sensitive, secret-free brief may use the first.
// Transport is mocked; no network, no spend.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'needed-first-'));
const FAKE_TOKEN = ['sk', 'ant', 'abcdefghijklmnopqrstuvwxyz012345'].join('-');
process.env.OPENROUTER_API_KEY = ['sk', 'or', 'test'].join('-');
delete process.env.PI_JEV;
delete process.env.PI_OFFLINE;
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_DECISIONS_SENSITIVE;
delete process.env.PI_JEV_SECOND_OPINION;

const root = path.resolve(import.meta.dirname, '..');
const load = (file) => import(pathToFileURL(path.join(root, 'agent/extensions', file)).href);
const jev = await load('lib/jev-client.ts');
const { Needed } = await load('lib/needed.ts');
const { default: registerNeeded } = await load('needed-check.ts');

const FIRST = jev.FIRST_MODEL;
const CWD = '/work/app';
const Q = { detour: { type: 'noul', instructions: 'Are the recent steps a detour?' } };
const jsonOk = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const httpFail = (status, text = '') => ({ ok: false, status, json: async () => ({}), text: async () => text });
const answers = (noul) => ({ answers: { detour: { type: 'noul', noul } }, usage: { input_tokens: 100 } });

function harness(respond) {
  const bodies = [];
  jev.resetJevClient();
  jev.configureJevClient({
    fetchImpl: async (url, options) => {
      if (String(url).includes('/api/v1/models')) return jsonOk({ data: [] });
      const body = JSON.parse(options.body);
      bodies.push({ body, signal: options.signal });
      return respond(body, options);
    },
    now: () => Date.now(),
    openMs: 50,
  });
  return { bodies, reset: () => jev.resetJevClient() };
}

test('a decisive first answer stands alone and costs its own price', async () => {
  const { bodies } = harness((body) => (body.model === FIRST ? jsonOk(answers(0.9)) : jsonOk(answers(0.2))));
  const result = await jev.askJev('detour', 'synthetic state', Q, { first: FIRST, timeoutMs: 1_500 });
  assert.equal(result.ok, true);
  assert.equal(result.usage.model, FIRST);
  assert.deepEqual(bodies.map(({ body }) => body.model), [FIRST], 'no Jev call follows a decisive first answer');
  assert.deepEqual(bodies[0].body.provider, { only: ['perplexity'], allow_fallbacks: false, data_collection: 'deny' });
  assert.equal(result.usage.inputTokens, 100);
  assert.ok(Math.abs(result.usage.costUsd - (100 / 1_000_000) * 0.02) < 1e-12, 'the first model has its own price');
  assert.equal(result.usage.costSource, 'estimate');
});

test('the decisive band is closed: .25 and .75 stand, .26 and .74 go on', async () => {
  for (const noul of [0.25, 0.75, 0.1, 0.9]) {
    const { bodies } = harness((body) => (body.model === FIRST ? jsonOk(answers(noul)) : jsonOk(answers(0.9))));
    const result = await jev.askJev('detour', `state ${noul}`, Q, { first: FIRST, timeoutMs: 1_500 });
    assert.equal(result.usage.model, FIRST, `${noul} is decisive`);
    assert.equal(bodies.length, 1);
  }
  for (const noul of [0.26, 0.5, 0.74]) {
    const { bodies } = harness((body) => (body.model === FIRST ? jsonOk(answers(noul)) : jsonOk(answers(0.9))));
    const result = await jev.askJev('detour', `state ${noul}`, Q, { first: FIRST, timeoutMs: 1_500 });
    assert.notEqual(result.usage.model, FIRST, `${noul} is unsure and Jev takes over`);
    assert.deepEqual(bodies.map(({ body }) => body.model).slice(0, 1), [FIRST]);
    assert.ok(bodies.length > 1);
  }
});

test('a failed first call gives way to Jev without touching the Jev breaker', async () => {
  for (const failure of ['throw', 400, 401, 402, 500]) {
    const { bodies } = harness((body) => {
      if (body.model !== FIRST) return jsonOk(answers(0.9));
      if (failure === 'throw') throw new Error('socket hang up');
      return httpFail(failure, 'first down');
    });
    const result = await jev.askJev('detour', `failure ${failure}`, Q, { first: FIRST, timeoutMs: 1_500 });
    assert.equal(result.ok, true, `first failure ${failure} fails open`);
    assert.notEqual(result.usage.model, FIRST);
    assert.equal(jev.jevHealth().state, 'closed', 'a first failure never opens the Jev breaker');
    assert.ok(jev.jevHealth().routes.every((route) => route.state === 'ready'), 'no Jev route cools down');
    assert.equal(bodies[0].body.model, FIRST);
  }
});

test('a malformed first answer goes on to Jev', async () => {
  const { bodies } = harness((body) => (body.model === FIRST
    ? jsonOk({ answers: { detour: { type: 'score', score: 0.9 } } })
    : jsonOk(answers(0.9))));
  const result = await jev.askJev('detour', 'malformed first', Q, { first: FIRST, timeoutMs: 1_500 });
  assert.equal(result.ok, true);
  assert.notEqual(result.usage.model, FIRST);
  assert.ok(bodies.length > 1);
});

test('a slow first answer gives way to Jev inside the same total budget', async () => {
  const { bodies } = harness((body, options) => {
    if (body.model !== FIRST) return jsonOk(answers(0.9));
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  const started = Date.now();
  const result = await jev.askJev('detour', 'slow first', Q, { first: FIRST, timeoutMs: 300 });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, true);
  assert.notEqual(result.usage.model, FIRST);
  assert.ok(elapsed >= 140 && elapsed < 300, `the first gets half the 300 ms budget (${elapsed} ms)`);
  assert.equal(bodies.length, 2, 'first then Jev');
});

test('an unsure first answer stands when Jev then has no answer', async () => {
  harness((body) => (body.model === FIRST ? jsonOk(answers(0.5)) : httpFail(500, 'down')));
  const result = await jev.askJev('detour', 'jev is down', Q, { first: FIRST, timeoutMs: 1_500 });
  assert.equal(result.ok, true);
  assert.equal(result.usage.model, FIRST, 'the valid unsure answer stands');
  assert.equal(result.answers.detour.noul, 0.5);
});

test('an unknown first model is a programming error', async () => {
  harness(() => jsonOk(answers(0.9)));
  await assert.rejects(
    jev.askJev('detour', 'state', Q, { first: 'example/not-a-first' }),
    /first must be perplexity\/pplx-decider-v1\.2/,
  );
});

test('every route denies data collection and masks secret strings recursively', async () => {
  const { bodies } = harness((body) => (body.model === FIRST ? jsonOk(answers(0.5)) : jsonOk(answers(0.9))));
  const state = {
    task: 'Check the login flow',
    env: { OPENROUTER_API_KEY: ['sk', 'or', 'super-secret-value-1234567890'].join('-') },
    note: 'Authorization: Bearer abcdefghijklmnop',
  };
  const result = await jev.askJev('detour', state, Q, { first: FIRST, timeoutMs: 1_500 });
  assert.equal(result.ok, true);
  assert.equal(bodies.length, 2, 'both the first and the Jev request were sent');
  for (const { body } of bodies) assert.equal(body.provider.data_collection, 'deny');
  assert.deepEqual(Object.keys(bodies[1].body.provider), ['data_collection'], 'a Jev request keeps no other provider keys');
  assert.equal(bodies[0].body.state.env.OPENROUTER_API_KEY, '[redacted]');
  assert.match(bodies[0].body.state.note, /\[redacted\]$/);
  assert.doesNotMatch(JSON.stringify(bodies), /super-secret|abcdefghijklmnop/);

  const text = harness((body) => (body.model === FIRST ? jsonOk(answers(0.5)) : jsonOk(answers(0.9))));
  await jev.askJev('detour', 'Fix it. pass' + 'word = "hunter2"', Q, { first: FIRST, timeoutMs: 1_500 });
  assert.doesNotMatch(JSON.stringify(text.bodies), /hunter2/);
  assert.match(JSON.stringify(text.bodies), /\[redacted\]/);
});

test('masking a near-cap input lengthens it but never past the judge cap', async () => {
  const secret = 'Bearer ab';
  const filler = 'z '.repeat(Math.floor((jev.JEV_MAX_INPUT_CHARS - JSON.stringify(['', Q]).length - secret.length) / 2));
  const state = `${filler}${secret}`;
  const { bodies } = harness(() => jsonOk(answers(0.9)));
  const result = await jev.askJev('detour', state, Q, { timeoutMs: 1_500 });
  assert.equal(result.ok, true);
  assert.ok(bodies[0].body.state.includes('[redacted]'), 'the short secret is masked');
  assert.ok(JSON.stringify([bodies[0].body.state, bodies[0].body.questions]).length <= jev.JEV_MAX_INPUT_CHARS);
});

// --- the extension's guards -------------------------------------------------

const read = (file) => ({ type: 'tool_result', toolName: 'read', input: { path: file }, content: [{ type: 'text', text: 'x' }], isError: false });

function wired(t, { child = false, brief, firstNoul = 0.9, jevNoul = 0.9, firstStatus, sensitiveEnv = false, jevOn = 'on' } = {}) {
  const saved = {
    PI_JEV: process.env.PI_JEV,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_DECISIONS_SENSITIVE: process.env.PI_DECISIONS_SENSITIVE,
  };
  const put = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  process.env.PI_JEV = jevOn;
  process.env.OPENROUTER_API_KEY = ['sk', 'or', 'test'].join('-');
  put('PI_SUBAGENT_CHILD', child ? '1' : undefined);
  put('PI_DECISIONS_SENSITIVE', sensitiveEnv ? '1' : undefined);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const [key, value] of Object.entries(saved)) put(key, value);
    jev.resetJevClient();
  };
  t.after(restore);
  const bodies = [];
  jev.resetJevClient();
  jev.configureJevClient({
    fetchImpl: async (url, options) => {
      if (String(url).includes('/api/v1/models')) return jsonOk({ data: [] });
      const body = JSON.parse(options.body);
      bodies.push(body);
      if (body.model === FIRST) {
        if (firstStatus) return httpFail(firstStatus, 'first down');
        return jsonOk(answers(firstNoul));
      }
      return jsonOk(answers(jevNoul));
    },
    now: () => Date.now(),
    openMs: 50,
    requestTimeoutMs: 5_000,
  });
  const hooks = new Map();
  const pi = { on(name, handler) { const list = hooks.get(name) ?? []; list.push(handler); hooks.set(name, list); } };
  const ctx = { cwd: CWD };
  const emit = async (name, event) => {
    const out = [];
    for (const handler of hooks.get(name) ?? []) { const r = await handler(event, ctx); if (r !== undefined) out.push(r); }
    return out;
  };
  registerNeeded(pi);
  // Emit the brief regardless of role: the worker gate must be what refuses it.
  const boot = () => (brief !== undefined ? emit('before_agent_start', { type: 'before_agent_start', prompt: brief }) : Promise.resolve([]));
  const drive = async (n = 18) => {
    let note = '';
    for (let i = 0; i < n; i++) {
      const out = await emit('tool_result', read(`src/mod${i % 4}/f${i}.ts`));
      if (out.length) note = out[0].content[1].text;
    }
    return note;
  };
  return { emit, bodies, boot, drive, restore, firstUsed: () => bodies.some((body) => body.model === FIRST) };
}

test('a plain worker asks the first decider and the note still arrives', async (t) => {
  const { boot, drive, bodies, firstUsed } = wired(t, { child: true, brief: 'Fix the login bug.' });
  await boot();
  const note = await drive();
  assert.equal(firstUsed(), true);
  assert.deepEqual(bodies.map((body) => body.model), [FIRST], 'a decisive first answer needs no Jev call');
  assert.equal(bodies[0].provider.data_collection, 'deny');
  assert.match(note, /^Is this needed\? Your brief: «Fix the login bug\.»/);
});

test('the main session never uses the first decider', async (t) => {
  const { emit, boot, drive, firstUsed } = wired(t, { brief: 'Fix the login bug.' });
  await boot();
  await emit('input', { type: 'input', text: 'Fix the login bug.', source: 'interactive' });
  await drive(20);
  assert.equal(firstUsed(), false);
});

test('an unknown role never uses the first decider', async (t) => {
  const { emit, boot, drive, firstUsed } = wired(t, { brief: 'Fix the login bug.' });
  await emit('input', { type: 'input', text: 'Fix the login bug.', source: 'interactive' });
  await boot();
  await drive(20);
  assert.equal(firstUsed(), false);
});

test('a worker whose brief was never seen never uses the first decider', async (t) => {
  const { drive, bodies } = wired(t, { child: true });
  await drive();
  assert.equal(bodies.length, 0, 'no brief, no question at all');
});

test('a worker with a blank brief never uses the first decider', async (t) => {
  const { boot, drive, firstUsed } = wired(t, { child: true, brief: '  ' });
  await boot();
  await drive();
  assert.equal(firstUsed(), false);
});

test('sensitive briefs, in several spellings, never use the first decider and mark nested children', async (t) => {
  const spellings = [
    'Sensitive: yes\nFix the login bug.',
    '- Sensitive: yes\nFix the login bug.',
    '* sensitive: yes\nFix the login bug.',
    '  SENSITIVE: YES\nFix the login bug.',
    'Fix the login bug.\nsensitive: yes',
  ];
  for (const brief of spellings) {
    const w = wired(t, { child: true, brief });
    try {
      await w.boot();
      await w.drive();
      assert.equal(w.firstUsed(), false, brief);
      assert.equal(w.bodies.length, 1, `${brief}: Jev still answers`);
      assert.equal(process.env.PI_DECISIONS_SENSITIVE, '1', `${brief}: nested children inherit sensitivity`);
    } finally { w.restore(); }
  }
});

test('an inherited sensitive marker blocks the first decider at start', async (t) => {
  const { boot, drive, firstUsed, bodies } = wired(t, { child: true, brief: 'Fix the login bug.', sensitiveEnv: true });
  await boot();
  await drive();
  assert.equal(firstUsed(), false);
  assert.equal(bodies.length, 1);
});

test('a brief that carries a secret never uses the first decider and the Jev request is masked', async (t) => {
  const brief = 'Fix the login bug with ' + FAKE_TOKEN;
  const { boot, drive, bodies, firstUsed } = wired(t, { child: true, brief });
  await boot();
  await drive();
  assert.equal(firstUsed(), false);
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(JSON.stringify(bodies), /sk-ant-abcdefghij/);
  assert.match(JSON.stringify(bodies), /\[redacted\]/);
});

test('a worker with an unsure first answer goes on to Jev', async (t) => {
  const { boot, drive, bodies, firstUsed } = wired(t, { child: true, brief: 'Fix the login bug.', firstNoul: 0.5 });
  await boot();
  await drive();
  assert.equal(firstUsed(), true);
  assert.ok(bodies.length >= 2, 'Jev was asked after the unsure first answer');
  for (const body of bodies) assert.equal(body.provider.data_collection, 'deny');
});

test('a worker is asked again after 30 seconds while the main session still waits 60', async () => {
  let t = 1_000_000;
  const asked = [];
  const needed = new Needed({ worker: true, now: () => t, ask: async (state) => { asked.push(state); return 0.5; } });
  needed.request('Fix the login bug.');
  for (let i = 0; i < 18; i++) await needed.observe({ toolName: 'read', input: { path: `src/mod${i % 4}/f${i}.ts` } }, CWD);
  assert.equal(asked.length, 1, 'the worker dry sign asks at 18');
  t += 29_000;
  for (let i = 18; i < 39; i++) await needed.observe({ toolName: 'read', input: { path: `src/mod${i % 4}/g${i}.ts` } }, CWD);
  assert.equal(asked.length, 1, '29 seconds is inside a worker gap of 30');
  t += 1_100;
  await needed.observe({ toolName: 'read', input: { path: 'src/other/h.ts' } }, CWD);
  assert.equal(asked.length, 2, 'after 30 seconds the worker may be asked again');
});

test('six concurrent first checks have one payer, one isolated decision, and no provider replay', async () => {
  const { bodies } = harness(async () => {
    await new Promise(resolve => setTimeout(resolve, 15));
    return jsonOk(answers(.91));
  });
  const ask = () => jev.askJev('detour', 'shared-worker-state', Q, { first: FIRST });
  const results = await Promise.all(Array.from({ length: 6 }, ask));
  assert.ok(results.every(r => r.ok && r.usage.model === FIRST));
  assert.equal(results.filter(r => !r.usage.cached).length, 1);
  assert.equal(results.reduce((n, r) => n + r.usage.inputTokens, 0), 100);
  results[0].answers.detour.noul = 0;
  assert.equal((await ask()).answers.detour.noul, .91);
  assert.equal(bodies.length, 1);
  const normal = await jev.askJev('detour', 'shared-worker-state', Q);
  assert.notEqual(normal.usage.model, FIRST, 'the main route never reuses a specialist verdict');
});

test('aborting one first-judge waiter leaves its sibling running', async () => {
  const { bodies } = harness(async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return jsonOk(answers(.92));
  });
  const stop = new AbortController();
  const a = jev.askJev('detour', 'cancel-one', Q, { first: FIRST, signal: stop.signal });
  const b = jev.askJev('detour', 'cancel-one', Q, { first: FIRST });
  stop.abort();
  assert.equal((await a).ok, false);
  assert.equal((await b).ok, true);
  assert.equal(bodies.length, 1);
});
