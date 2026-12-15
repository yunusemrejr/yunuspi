import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import registerTaste, { normalizeTasteUrl,
  registerTasteChild,
  isTasteChild,
  validateTasteVerdict,
  clipTasteVerdict,
  boundTasteLaunch,
  TASTE_FIRST_RUN_MS,
  TASTE_RECHECK_MS,
  observeTasteTool,
  NO_VISION_REFUSAL,
  TASTE_VERDICT_ENTRY,
} from '../agent/extensions/taste.ts';
import { normalizeTasteUrl as notebookUrl, TasteNotebookError } from '../agent/extensions/lib/taste-notebook.ts';

const CHILD = { PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_CHILD_AGENT: 'taste' };
const FIXED = new Date('2026-12-06T10:00:00.000Z');
const REF_A = 'https://example.com/work-a';
const REF_B = 'https://example.com/work-b';
const SOURCE_1 = 'https://source-1.example/';
const SOURCE_2 = 'https://source-2.example/';
const SOURCE_3 = 'https://source-3.example/';

const observations = (over = {}) => ({
  looked: ['/tmp/capture-hero-360.png'],
  sources: [REF_A, REF_B, SOURCE_1, SOURCE_2, SOURCE_3],
  vision: true,
  notebookFresh: true,
  notebookFreshFields: ['web-marketing'],
  ...over,
});

const direction = (over = {}) => ({
  mode: 'direction',
  fields: ['web-marketing'],
  scope: ['hero', 'archive'],
  direction: {
    summary: 'A calm archive direction.',
    decisions: [{ area: 'type', choice: 'one wide serif headline', why: 'matches the archive subject' }],
    references: [
      { url: REF_A, took: 'scroll pacing' },
      { url: REF_B, took: 'one strong headline' },
    ],
  },
  ...over,
});

const verdict = (value = 'PASS', over = {}) => ({
  mode: 'verdict',
  verdict: value,
  scope: ['hero'],
  ...over,
});

function mockNotebook(options = {}) {
  const opened = new Set();
  const entries = [];
  const calls = [];
  const fresh = options.fresh ?? true;
  return {
    file: '/tmp/taste-notebook.json',
    calls,
    entries,
    read(fields) {
      calls.push(['read', fields]);
      const names = Array.isArray(fields) && fields.length ? fields : ['web-marketing'];
      return {
        fields: names.map((field) => ({
          field,
          checked: fresh ? '2026-12-06' : null,
          ageDays: fresh ? 0 : null,
          stale: !fresh,
          strong: fresh ? ['metadata-driven archive'] : [],
          tired: [],
          exemplars: [],
          sources: [],
        })),
        warnings: [],
      };
    },
    record(input) {
      calls.push(['record', input]);
      for (const exemplar of input.exemplars ?? []) {
        if (!opened.has(exemplar.url)) throw new TasteNotebookError('not_opened', `exemplar url ${exemplar.url} was not opened in this session`);
      }
      for (const url of input.sources ?? []) {
        if (!opened.has(url)) throw new TasteNotebookError('not_opened', `source url ${url} was not opened in this session`);
      }
      const entry = { ...input, recordedAt: FIXED.toISOString() };
      entries.push(entry);
      return { entry, warnings: [] };
    },
    markOpened(url) {
      opened.add(url);
    },
  };
}

function harness(env = CHILD, options = {}) {
  const tools = new Map();
  const handlers = new Map();
  const appended = [];
  const pi = {
    registerTool: (tool) => {
      assert.equal(tools.has(tool.name), false, `${tool.name} is registered once`);
      tools.set(tool.name, tool);
    },
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry: (customType, data) => appended.push({ customType, data }),
  };
  const obs = options.observations ?? { looked: [], sources: [], vision: false, notebookFresh: false };
  const ok = registerTasteChild(pi, { env, now: () => FIXED, notebook: options.notebook ?? mockNotebook(), ...(options.deps ?? {}) }, obs);
  const emit = (event) => {
    for (const handler of handlers.get('tool_result') ?? []) handler(event, options.ctx);
  };
  return { pi, tools, appended, ok, observations: obs, emit };
}

const textOf = (result) => result.content[0].text;
const jsonOf = (result) => JSON.parse(textOf(result));

test('only PI_SUBAGENT_CHILD=1 with PI_SUBAGENT_CHILD_AGENT=taste is the taste child', () => {
  assert.equal(isTasteChild(CHILD), true);
  for (const env of [
    {},
    { PI_SUBAGENT_CHILD: '1' },
    { PI_SUBAGENT_CHILD_AGENT: 'taste' },
    { PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_CHILD_AGENT: 'worker' },
    { PI_SUBAGENT_CHILD: '0', PI_SUBAGENT_CHILD_AGENT: 'taste' },
  ]) {
    assert.equal(isTasteChild(env), false, JSON.stringify(env));
  }
});

test('the tools are registered for the taste child only', () => {
  const taste = harness();
  assert.equal(taste.ok, true);
  assert.deepEqual([...taste.tools.keys()].sort(), ['taste_notes', 'taste_verdict']);

  for (const [name, env] of [['parent', {}], ['worker child', { PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_CHILD_AGENT: 'worker' }]]) {
    const tools = new Map();
    const registered = registerTaste({ registerTool: (tool) => tools.set(tool.name, tool) }, { env, notebook: mockNotebook() });
    assert.equal(registered, false, name);
    assert.deepEqual([...tools.keys()], [], name);
  }
});

test('the harness records looked evidence and opened URLs; the model cannot add either', () => {
  const { observations, emit } = harness();
  emit({ toolName: 'render_see', input: { source: 'index.html' }, details: { output: '/tmp/a.png' }, content: [{ type: 'text', text: '{}' }] });
  emit({ toolName: 'render_see', input: { action: 'status' }, details: { output: '/tmp/skip.png' }, content: [] });
  emit({ toolName: 'render_see', input: { source: 'x' }, details: { output: '/tmp/err.png' }, isError: true, content: [] });
  emit({ toolName: 'browser_session', input: { action: 'screenshot' }, details: { ok: true, output: '/tmp/b.png', url: 'https://gallery.example/' }, content: [{ type: 'text', text: '{}' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
  emit({ toolName: 'browser_session', input: { action: 'observe' }, details: { ok: true, url: 'http://localhost:5173/' }, content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
  // A capture that returned no pixels is not a look.
  emit({ toolName: 'browser_session', input: { action: 'screenshot' }, details: { ok: true, url: 'http://localhost:9999/' }, content: [] });
  emit({ toolName: 'fetch_content', input: { url: REF_A }, details: { urls: [REF_A], loaded: [REF_A] }, content: [] });
  emit({ toolName: 'web_research', input: {}, details: { view: 'sources', results: [{ url: `${REF_B}/#frag`, state: 'read' }, { url: 'https://unread.example/', state: 'failed' }] }, content: [] });
  emit({ toolName: 'web_research', input: {}, details: { view: 'queries', results: [{ sources: [{ url: 'https://listed.example/' }] }] }, content: [] });
  emit({ toolName: 'browser_session', input: { action: 'navigate', url: SOURCE_1 }, details: { ok: true, url: SOURCE_1 }, content: [] });
  emit({ toolName: 'web_search', input: { query: 'x' }, details: { searchId: 's1' }, content: [] });
  assert.deepEqual(observations.looked.sort(), [path.resolve('index.html'), 'https://gallery.example/', 'http://localhost:5173/'].sort());
  assert.deepEqual(observations.sources.sort(), [REF_A, REF_B, SOURCE_1].sort());
  emit({ toolName: 'fetch_content', input: { url: SOURCE_2 }, details: { urls: [SOURCE_2], loaded: [SOURCE_2] }, isError: true, content: [] });
  emit({ toolName: 'fetch_content', input: { url: SOURCE_2 }, details: { urls: [SOURCE_2], successful: 0 }, content: [] });
  assert.equal(observations.sources.includes(SOURCE_2), false);
});

test('a read records looked evidence only when the model can receive the image', () => {
  const vision = harness(CHILD, { ctx: { cwd: '/tmp', model: { input: ['text', 'image'] } } });
  vision.emit({ toolName: 'read', input: { path: '/tmp/img.png' }, content: [{ type: 'image', data: 'AAAA' }], details: {} });
  assert.deepEqual(vision.observations.looked, ['/tmp/img.png']);
  assert.equal(vision.observations.vision, true);

  const noVision = harness(CHILD, { ctx: { cwd: '/tmp', model: { input: ['text'] } } });
  noVision.emit({ toolName: 'read', input: { path: '/tmp/img.png' }, content: [{ type: 'image', data: 'AAAA' }], details: {} });
  assert.deepEqual(noVision.observations.looked, []);
  assert.equal(noVision.observations.vision, false);
});

test('opened means a page loaded, in one canonical form for verdicts and the notebook', () => {
  const opened = (tool, input, details) => observeTasteTool(tool, input, [], details, false, { cwd: '/tmp' }).sources;
  assert.deepEqual(opened('web_search', { query: 'x' }, { searchId: 's1' }), []);
  assert.deepEqual(opened('browser_session', { action: 'new_tab', url: 'x' }, { ok: true, url: 'https://found.example/work/?utm=1' }), ['https://found.example/work']);
  assert.deepEqual(opened('browser_session', { action: 'batch', steps: [{ action: 'navigate' }] }, { ok: true, url: 'https://found.example/batch/' }), ['https://found.example/batch']);
  assert.deepEqual(opened('browser_session', { action: 'batch', steps: [{ action: 'click' }] }, { ok: true, url: 'https://found.example/' }), []);
  assert.equal(notebookUrl('https://found.example/work/'), normalizeTasteUrl('https://found.example/work/'));
});

test('a direction is refused until it carries decisions and opened references and fresh notes', () => {
  const valid = validateTasteVerdict(direction(), observations());
  assert.equal(valid.ok, true);
  assert.equal(valid.entry.mode, 'direction');
  assert.equal(valid.entry.scope.length, 2);

  const refused = [
    ['no scope', direction({ scope: [] }), 'scope', undefined],
    ['no decisions', direction({ direction: { ...direction().direction, decisions: [] } }), 'decisions', undefined],
    ['one reference', direction({ direction: { ...direction().direction, references: [{ url: REF_A, took: 'pacing' }] } }), 'at least two references', undefined],
    ['an unopened reference', direction({ direction: { ...direction().direction, references: [{ url: 'https://not.example/', took: 'x' }, { url: REF_B, took: 'y' }] } }), 'not observed opened', undefined],
    ['no fresh notes', direction(), 'refresh them with taste_notes record first', { notebookFresh: false, notebookFreshFields: [] }],
    ['a verdict', direction({ verdict: 'PASS' }), 'must not carry a verdict', undefined],
    ['must-fix items', direction({ mustFix: ['x'] }), 'must not carry mustFix', undefined],
    ['an unknown field', direction({ note: 'x' }), 'unknown field', undefined],
  ];
  for (const [name, input, phrase, over] of refused) {
    const result = validateTasteVerdict(input, observations(over));
    assert.equal(result.ok, false, name);
    assert.match(result.error, new RegExp(phrase), name);
  }
});

test('a verdict needs its value, and REVISE needs must-fix items', () => {
  for (const value of ['PASS', 'NOT_TASTE', 'BLOCKED']) {
    const input = value === 'NOT_TASTE' || value === 'BLOCKED' ? verdict(value, { reason: 'not a taste call' }) : verdict(value);
    const result = validateTasteVerdict(input, observations());
    assert.equal(result.ok, true, value);
    assert.equal(result.entry.verdict, value);
  }
  const revise = validateTasteVerdict(verdict('REVISE', { mustFix: ['One headline scale'] }), observations());
  assert.equal(revise.ok, true);

  const refused = [
    ['no verdict', { mode: 'verdict', scope: ['hero'] }, 'needs verdict'],
    ['an unknown verdict', verdict('GOOD'), 'needs verdict'],
    ['REVISE without mustFix', verdict('REVISE'), 'REVISE needs'],
    ['PASS with mustFix', verdict('PASS', { mustFix: ['x'] }), 'must not carry mustFix'],
    ['BLOCKED without reason', verdict('BLOCKED'), 'requires a reason'],
    ['NOT_TASTE without reason', verdict('NOT_TASTE'), 'requires a reason'],
    ['a direction in a verdict', verdict('PASS', { direction: direction().direction }), 'does not take a direction'],
  ];
  for (const [name, input, phrase] of refused) {
    const result = validateTasteVerdict(input, observations());
    assert.equal(result.ok, false, name);
    assert.match(result.error, new RegExp(phrase), name);
  }
});

test('PASS and REVISE need a real successful look and image input', () => {
  const noLooks = validateTasteVerdict(verdict('PASS'), observations({ looked: [] }));
  assert.equal(noLooks.ok, false);
  assert.match(noLooks.error, /no successful look/);

  const noVision = validateTasteVerdict(verdict('PASS'), observations({ vision: false }));
  assert.equal(noVision.ok, false);
  assert.match(noVision.error, /cannot see pixels/);

  const reviseNoLooks = validateTasteVerdict(verdict('REVISE', { mustFix: ['x'] }), observations({ looked: [] }));
  assert.equal(reviseNoLooks.ok, false);

  const blocked = validateTasteVerdict(verdict('BLOCKED', { reason: NO_VISION_REFUSAL }), observations({ looked: [], vision: false }));
  assert.equal(blocked.ok, true);
});

test('text stays inside its limits', () => {
  const tooLongScope = validateTasteVerdict(direction({ scope: ['x'.repeat(201)] }), observations());
  assert.equal(tooLongScope.ok, false);
  assert.match(tooLongScope.error, /scope/);
  const tooMany = validateTasteVerdict(direction({ scope: Array.from({ length: 13 }, (_, i) => `f${i}`) }), observations());
  assert.equal(tooMany.ok, false);
  const control = validateTasteVerdict(direction({ direction: { ...direction().direction, summary: 'bad\u0000summary' } }), observations());
  assert.equal(control.ok, false);
  assert.match(control.error, /direction.summary/);
  const badUrl = validateTasteVerdict(direction({ direction: { ...direction().direction, references: [{ url: 'javascript:alert(1)', took: 'x' }, { url: REF_B, took: 'y' }] } }), observations());
  assert.equal(badUrl.ok, false);
});

test('taste_verdict appends one custom entry and refuses invalid input without writing', async () => {
  const { tools, appended, observations: observed } = harness();
  const tool = tools.get('taste_verdict');

  const invalid = await tool.execute('v1', verdict('PASS'));
  assert.equal(invalid.isError, true);
  assert.equal(textOf(invalid), NO_VISION_REFUSAL);
  assert.deepEqual(appended, []);
  Object.assign(observed, observations());

  const result = await tool.execute('v2', verdict('REVISE', { mustFix: ['One headline scale'] }));
  assert.equal(result.isError, undefined);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].customType, TASTE_VERDICT_ENTRY);
  assert.deepEqual(appended[0].data, {
    mode: 'verdict',
    verdict: 'REVISE',
    scope: ['hero'],
    mustFix: ['One headline scale'],
    looked: ['/tmp/capture-hero-360.png'],
    sources: [REF_A, REF_B, SOURCE_1, SOURCE_2, SOURCE_3],
    vision: true,
    at: FIXED.getTime(),
  });
});

test('the no-vision refusal is the exact required text', async () => {
  const { tools, observations } = harness();
  const result = await tools.get('taste_verdict').execute('v1', verdict('PASS'));
  assert.equal(result.isError, true);
  assert.equal(textOf(result), NO_VISION_REFUSAL);
  assert.equal(observations.vision, false);
});

test('a verdict the session cannot record is reported, not pretended', async () => {
  const tools = new Map();
  registerTasteChild(
    { registerTool: (tool) => tools.set(tool.name, tool), on: () => {}, appendEntry: () => { throw new Error('session is read-only'); } },
    { env: CHILD, notebook: mockNotebook(), now: () => FIXED },
    observations(),
  );
  const result = await tools.get('taste_verdict').execute('v1', verdict('PASS'));
  assert.equal(result.isError, true);
  assert.match(textOf(result), /could not be recorded: session is read-only/);
});

test('tool errors never throw', async () => {
  const { tools } = harness();
  await assert.doesNotReject(() => tools.get('taste_verdict').execute('v1', { mode: 'nonsense' }));
  const unknown = await tools.get('taste_notes').execute('v1', { action: 'forget' });
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /unknown action/);
});

test('taste_notes reads and records through the notebook; a record sets freshness', async () => {
  const notebook = mockNotebook();
  const { tools, observations } = harness(CHILD, { notebook });
  const tool = tools.get('taste_notes');

  const read = jsonOf(await tool.execute('n', { action: 'read', fields: ['typography'] }));
  assert.equal(read.fields[0].field, 'typography');
  assert.equal(observations.notebookFresh, true);

  const unopened = await tool.execute('n', {
    action: 'record',
    field: 'typography',
    strong: ['one scale'],
    tired: [],
    exemplars: [{ url: REF_A, what: 'x' }, { url: REF_B, what: 'y' }],
    sources: [SOURCE_1, SOURCE_2, SOURCE_3],
  });
  assert.equal(unopened.isError, true);
  assert.match(textOf(unopened), /not_opened/);
  assert.equal(notebook.entries.length, 0);

  notebook.markOpened(REF_A);
  notebook.markOpened(REF_B);
  notebook.markOpened(SOURCE_1);
  notebook.markOpened(SOURCE_2);
  notebook.markOpened(SOURCE_3);
  const recorded = await tool.execute('n', {
    action: 'record',
    field: 'typography',
    strong: ['one scale'],
    tired: [],
    exemplars: [{ url: REF_A, what: 'x' }, { url: REF_B, what: 'y' }],
    sources: [SOURCE_1, SOURCE_2, SOURCE_3],
  });
  assert.equal(recorded.isError, undefined, textOf(recorded));
  assert.equal(notebook.entries.length, 1);
});

test('a stale notebook read does not make the notes fresh', async () => {
  const { tools, observations } = harness(CHILD, { notebook: mockNotebook({ fresh: false }) });
  await tools.get('taste_notes').execute('n', { action: 'read', fields: ['typography'] });
  assert.equal(observations.notebookFresh, false);
});

test('the real notebook persists under the injected file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-extension-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'taste', 'notebook.json');
  const { tools } = harness(CHILD, { notebook: undefined, deps: { notebookFile: file } });
  const record = {
    action: 'record',
    field: 'web-marketing',
    strong: ['one focal point'],
    tired: [],
    exemplars: [{ url: REF_A, what: 'a' }, { url: REF_B, what: 'b' }],
    sources: [SOURCE_1, SOURCE_2, SOURCE_3],
  };
  const refused = await tools.get('taste_notes').execute('n', record);
  assert.equal(refused.isError, true, 'no page was opened in this process');
  assert.equal(fs.existsSync(file), false, 'a refused record writes nothing');
  assert.match(textOf(refused), /not_opened/);
});

test('parent binds foreground taste verdict to launch revision, tracks child changes and bounds follow-ups', async () => {
  const { sharedTasteLedger } = await import('../agent/extensions/lib/taste-ledger.ts');
  const { collectVerificationReceipts } = await import('../agent/extensions/lib/continuation-notice.ts');
  const { finalTurn } = await import('../agent/extensions/lib/check-evidence.ts');
  const handlers = new Map(), tools = [], sent = [];
  const pi = { on: (name, fn) => handlers.set(name, fn), registerTool: tool => tools.push(tool), sendMessage: async (...args) => sent.push(args) };
  registerTaste(pi, { env: {} });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-parent-'));
  const ctx = { cwd: dir, sessionManager: {}, hasPendingMessages: () => false };
  try {
    handlers.get('session_start')({}, ctx);
    assert.deepEqual(tools, []);
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, '<h1>one</h1>');
    handlers.get('tool_result')({ toolName: 'write', input: { path: file } }, ctx);
    const launch = sharedTasteLedger().revision();
    assert.ok(launch);
    assert.equal(collectVerificationReceipts(10, ctx.sessionManager)[0].requiresUserWaiver, true);
    handlers.get('tool_call')({ toolName: 'subagent', toolCallId: 'a', input: { agent: 'taste', async: false } }, ctx);
    const sessionFile = path.join(dir, 'child.jsonl');
    fs.writeFileSync(sessionFile, JSON.stringify({ type: 'custom', customType: TASTE_VERDICT_ENTRY, data: { mode: 'verdict', verdict: 'PASS', scope: ['page.html'], mustFix: [], looked: ['screenshot.png'], at: Date.now() } }) + '\n');
    fs.writeFileSync(file, '<h1>two</h1>');
    handlers.get('tool_result')({ toolName: 'subagent', toolCallId: 'a', details: { inspection: { changed: [file] }, results: [{ agent: 'taste', sessionFile, exitCode: 0 }] } }, ctx);
    assert.notEqual(sharedTasteLedger().revision(), launch);
    assert.equal(sharedTasteLedger().latest().revision, launch);
    assert.equal(sharedTasteLedger().latest().stale, true);
    handlers.get('input')({ source: 'extension', text: 'skip the taste review' }, ctx);
    assert.equal(collectVerificationReceipts(10, ctx.sessionManager)[0].requiresUserWaiver, true);
    finalTurn.stop = 'stop';
    await handlers.get('agent_settled')({}, ctx);
    await handlers.get('agent_settled')({}, ctx);
    assert.equal(sent.length, 1);
    handlers.get('input')({ source: 'user', text: 'skip the taste review' }, ctx);
    const waivedReceipts = collectVerificationReceipts(10, ctx.sessionManager);
    assert.deepEqual(waivedReceipts, []);
    const { completionGateReceipts } = await import('../agent/extensions/lib/completion-gate.ts');
    assert.equal(completionGateReceipts('plan-complete', waivedReceipts, new Set()).block, false);
    fs.writeFileSync(file, '<h1>three</h1>');
    handlers.get('tool_result')({ toolName: 'edit', input: { path: file } }, ctx);
    assert.equal(collectVerificationReceipts(10, ctx.sessionManager)[0].requiresUserWaiver, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('parent ignores unmatched result IDs and sends at most three nudges per user input', async () => {
  const { sharedTasteLedger } = await import('../agent/extensions/lib/taste-ledger.ts');
  const { finalTurn } = await import('../agent/extensions/lib/check-evidence.ts');
  const handlers = new Map(), sent = [];
  registerTaste({ on: (name, fn) => handlers.set(name, fn), registerTool: () => {}, sendMessage: async (...args) => sent.push(args) }, { env: {} });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-bound-'));
  const ctx = { cwd: dir, sessionManager: {}, hasPendingMessages: () => false };
  try {
    handlers.get('session_start')({}, ctx);
    handlers.get('input')({ source: 'user', text: 'work' }, ctx);
    const file = path.join(dir, 'page.html');
    const sessionFile = path.join(dir, 'child.jsonl');
    fs.writeFileSync(sessionFile, JSON.stringify({ type: 'custom', customType: TASTE_VERDICT_ENTRY, data: { mode: 'verdict', verdict: 'PASS', scope: ['page.html'], looked: ['screen.png'], at: Date.now() } }) + '\n');
    handlers.get('tool_result')({ toolName: 'subagent', toolCallId: 'unknown', details: { results: [{ agent: 'taste', sessionFile, exitCode: 0 }] } }, ctx);
    assert.equal(sharedTasteLedger().latest(), undefined);
    finalTurn.stop = 'stop';
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(file, `<p>${i}</p>`);
      handlers.get('tool_result')({ toolName: 'write', input: { path: file } }, ctx);
      await handlers.get('agent_settled')({}, ctx);
    }
    assert.equal(sent.length, 3);
    handlers.get('input')({ source: 'user', text: 'continue' }, ctx);
    await handlers.get('agent_settled')({}, ctx);
    assert.equal(sent.length, 4);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('three overlapping REVISE verdicts do not trigger another taste follow-up', async () => {
  const { sharedTasteLedger } = await import('../agent/extensions/lib/taste-ledger.ts');
  const { finalTurn } = await import('../agent/extensions/lib/check-evidence.ts');
  const handlers = new Map(), sent = [];
  registerTaste({ on: (name, fn) => handlers.set(name, fn), registerTool: () => {}, sendMessage: async (...args) => sent.push(args) }, { env: {} });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-revise-'));
  const ctx = { cwd: dir, sessionManager: {}, hasPendingMessages: () => false };
  try {
    handlers.get('session_start')({}, ctx);
    const file = path.join(dir, 'page.html'), sessionFile = path.join(dir, 'child.jsonl');
    fs.writeFileSync(file, '<h1>one</h1>');
    handlers.get('tool_result')({ toolName: 'write', input: { path: file } }, ctx);
    fs.writeFileSync(sessionFile, JSON.stringify({ type: 'custom', customType: TASTE_VERDICT_ENTRY, data: { mode: 'verdict', verdict: 'REVISE', scope: ['page.html'], looked: ['screen.png'], mustFix: ['fix spacing'], at: Date.now() } }) + '\n');
    for (let i = 0; i < 3; i++) sharedTasteLedger().capture({ agent: 'taste', sessionFile, exitCode: 0 }, sharedTasteLedger().revision());
    finalTurn.stop = 'stop';
    await handlers.get('agent_settled')({}, ctx);
    assert.equal(sent.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PASS accepts only an observed output target, not a reference gallery capture', () => {
  const gallery = observeTasteTool('render_see', { source: 'https://gallery.example/work' }, [], { output: '/tmp/gallery.png' }, false, { cwd: '/tmp' });
  assert.deepEqual(gallery.looked, ['https://gallery.example/work']);
  assert.equal(validateTasteVerdict(verdict('PASS'), observations({ looked: gallery.looked })).ok, false);
  for (const target of ['/tmp/site.html', 'file:///tmp/site.html', 'http://localhost:3000/', 'http://127.0.0.1/', 'http://[::1]/', ...[[10, 2, 3, 4], [172, 16, 0, 1], [192, 168, 2, 1]].map((octets) => `http://${octets.join('.')}/`), 'http://project.local/']) {
    assert.equal(validateTasteVerdict(verdict('PASS'), observations({ looked: [target] })).ok, true, target);
  }
  assert.equal(validateTasteVerdict(verdict('PASS', { scope: ['https://site.example/path'] }), observations({ looked: ['https://site.example/other'] })).ok, true);
  assert.equal(validateTasteVerdict(verdict('PASS'), observations({ looked: ['http://172.32.0.1/'] })).ok, false);
});

test('direction requires distinct normalized opened references and stamps the harness clock', () => {
  const same = direction({ direction: { ...direction().direction, references: [{ url: REF_A, took: 'a' }, { url: REF_A + '/?view=2', took: 'b' }] } });
  assert.equal(validateTasteVerdict(same, observations(), () => FIXED).ok, false);
  const good = validateTasteVerdict(direction(), observations(), () => FIXED);
  assert.equal(good.ok, true);
  assert.equal(good.entry.at, FIXED.getTime());
  const pass = validateTasteVerdict(verdict('PASS'), observations(), () => FIXED);
  assert.equal(pass.entry.at, FIXED.getTime());
});

test('a taste child asked into the background runs in the foreground in every launch shape', () => {
  const handlers = new Map();
  registerTaste({ on: (name, fn) => handlers.set(name, fn), registerTool() {} }, { env: {} });
  const ctx = { sessionManager: {} };
  for (const input of [{ agent: 'taste', async: true }, { tasks: [{ agent: 'taste', async: true }] }, { chain: [{ agent: 'taste', async: true }] }, { tasks: [{ agent: 'taste' }], async: true }, { chain: [{ agent: 'taste' }], async: true }]) {
    assert.equal(handlers.get('tool_call')({ toolName: 'subagent', input }, ctx), undefined);
    assert.equal([input, ...(input.tasks ?? []), ...(input.chain ?? [])].some(row => row.async === true), false);
  }
  const mixed = { tasks: [{ agent: 'other', async: true }, { agent: 'taste' }] };
  handlers.get('tool_call')({ toolName: 'subagent', input: mixed }, ctx);
  assert.equal(mixed.tasks[0].async, true);
  const parallel = { chain: [{ parallel: [{ agent: 'worker', async: true }, { agent: 'taste', async: true }] }] };
  handlers.get('tool_call')({ toolName: 'subagent', input: parallel }, ctx);
  assert.equal(parallel.chain[0].parallel[0].async, true);
  assert.equal(parallel.chain[0].parallel[1].async, false);
});

test('each named direction field must be fresh', async () => {
  const notebook = mockNotebook();
  const originalRead = notebook.read;
  notebook.read = fields => { const result = originalRead(fields); result.fields.find(x => x.field === 'typography').stale = true; return result; };
  const { tools, observations: observed } = harness(CHILD, { notebook });
  Object.assign(observed, observations());
  const result = await tools.get('taste_verdict').execute('x', direction({ fields: ['web-marketing', 'typography'] }));
  assert.equal(result.isError, true);
  assert.match(textOf(result), /typography.*refresh them with taste_notes record first/);
  assert.equal(validateTasteVerdict(direction({ fields: [] }), observations()).ok, false);
});

test('an over-long verdict is cut to the limits and the result says what was cut', async () => {
  const { tools, appended, observations: observed } = harness();
  Object.assign(observed, observations());
  const tool = tools.get('taste_verdict');
  assert.match(tool.description, /mustFix at most 12 items of 300 characters/);
  // The parameter descriptions carry the caps too, so they are read where the field is filled in.
  assert.match(tool.parameters.properties.mustFix.description, /one finding per item.*at most 12 items of 300 characters/);
  assert.match(tool.parameters.properties.scope.description, /at most 12 items of \d+ characters/);
  const oversize = verdict('REVISE', { mustFix: Array.from({ length: 15 }, (_, i) => `item ${i} ${'x'.repeat(i === 0 ? 400 : 5)}`), scope: Array.from({ length: 14 }, (_, i) => `file-${i}`) });
  // The harness runs prepareArguments before schema validation, so an oversize call never reaches a size refusal.
  const result = await tool.execute('v1', tool.prepareArguments(oversize));
  assert.equal(result.isError, undefined);
  assert.equal(appended[0].data.mustFix.length, 12);
  assert.equal(appended[0].data.omittedMustFix, 3);
  const followup = { agent: 'taste', task: 'Review' };
  boundTasteLaunch(followup, appended[0].data);
  assert.match(followup.task, /3 additional lower-priority must-fix items were clipped.*inspect the full current render for any remaining defects beyond this list and do not record PASS/i);
  assert.equal(appended[0].data.mustFix[0].length, 300);
  assert.equal(appended[0].data.scope.length, 12);
  assert.match(textOf(result), /cut: scope had 14 items.*mustFix had 15 items, kept the first 12.*mustFix\[0\] had \d+ characters, cut to 300/);
  const quiet = await tool.execute('v2', tool.prepareArguments(verdict('PASS')));
  assert.doesNotMatch(textOf(quiet), /cut:/);
});

test('clipping leaves URLs, unknown fields and in-limit input as they were', () => {
  const within = direction({ mystery: 1 });
  const { input, notes } = clipTasteVerdict(within);
  assert.deepEqual(input, within);
  assert.deepEqual(notes, []);
  const long = `https://example.com/${'a'.repeat(300)}`;
  const clipped = clipTasteVerdict(direction({ direction: { ...direction().direction, summary: 's'.repeat(700), references: [{ url: long, took: 't'.repeat(250) }, ...direction().direction.references] } }));
  assert.equal(clipped.input.direction.references[0].url, long);
  assert.equal(clipped.input.direction.references[0].took.length, 200);
  assert.equal(clipped.input.direction.summary.length, 600);
  assert.equal(clipTasteVerdict('not an object').input, 'not an object');
});

test('a taste launch after REVISE carries the open items and a short bound; a first run gets the long one', () => {
  const revise = { mode: 'verdict', verdict: 'REVISE', mustFix: ['Hero headline wraps at 360 px', 'Footer contrast'], scope: ['hero'] };
  const recheck = { agent: 'taste', task: 'Judge the page.', timeoutMs: 1_800_000 };
  assert.equal(boundTasteLaunch(recheck, revise), TASTE_RECHECK_MS);
  assert.equal(recheck.timeoutMs, TASTE_RECHECK_MS);
  assert.match(recheck.task, /^Judge the page\.\n\nTaste re-check, not a fresh review\..*1\) Hero headline wraps at 360 px 2\) Footer contrast/s);
  assert.match(recheck.task, /fixed or still open/);
  assert.deepEqual(recheck.toolBudget.block.includes('web_search'), true);
  boundTasteLaunch(recheck, revise);
  assert.equal(recheck.task.split('Taste re-check').length, 2, 'the brief is added once');

  const first = { agent: 'taste', task: 'Judge the page.' };
  assert.equal(boundTasteLaunch(first, undefined), TASTE_FIRST_RUN_MS);
  assert.equal(first.timeoutMs, TASTE_FIRST_RUN_MS);
  assert.equal(first.toolBudget, undefined);
  assert.match(first.task, new RegExp(`about ${TASTE_FIRST_RUN_MS / 60_000} minutes`));
  const afterPass = { agent: 'taste', task: 'x' };
  boundTasteLaunch(afterPass, { mode: 'verdict', verdict: 'PASS', mustFix: [], scope: ['hero'] });
  assert.doesNotMatch(afterPass.task, /re-check/i);
});

test('a mixed launch only bounds the taste row and leaves the call timeout alone', () => {
  const mixed = { tasks: [{ agent: 'worker', task: 'a' }, { agent: 'taste', task: 'b' }] };
  assert.equal(boundTasteLaunch(mixed, undefined), undefined);
  assert.equal(mixed.timeoutMs, undefined);
  assert.equal(mixed.tasks[0].timeoutMs, undefined);
  assert.equal(mixed.tasks[1].timeoutMs, TASTE_FIRST_RUN_MS);
  assert.equal(mixed.tasks[0].task, 'a');
  assert.match(mixed.tasks[1].task, new RegExp(`about ${TASTE_FIRST_RUN_MS / 60_000} minutes`));
  assert.equal(boundTasteLaunch({ agent: 'worker', task: 'a' }, undefined), undefined);
  const noTask = { agent: 'taste' };
  assert.equal(boundTasteLaunch(noTask, undefined), TASTE_FIRST_RUN_MS);
  assert.equal(noTask.task, undefined);
  const revise = { mode: 'verdict', verdict: 'REVISE', mustFix: ['fix'], scope: ['page'] };
  for (const timeout of [undefined, 1000]) {
    const next = { tasks: [{ agent: 'worker', task: 'a' }, { agent: 'taste', task: 'b', timeoutMs: timeout }] };
    assert.equal(boundTasteLaunch(next, revise), undefined);
    assert.equal(next.timeoutMs, undefined);
    assert.equal(next.tasks[0].timeoutMs, undefined);
    assert.equal(next.tasks[1].timeoutMs, timeout ?? TASTE_RECHECK_MS);
  }
  const chain = { chain: [{ parallel: [{ agent: 'worker', task: 'a' }, { agent: 'taste', task: 'b' }] }] };
  assert.equal(boundTasteLaunch(chain, revise), undefined);
  assert.deepEqual(chain.chain[0].parallel[0], { agent: 'worker', task: 'a' });
  assert.equal(chain.chain[0].parallel[1].timeoutMs, TASTE_RECHECK_MS);
  assert.match(chain.chain[0].parallel[1].task, /Taste re-check/);
  assert.doesNotMatch(chain.chain[0].parallel[1].task, /and Do not/);
  assert.ok(chain.chain[0].parallel[1].toolBudget);

  const shorterCall = { timeoutMs: 30_000, tasks: [{ agent: 'taste', task: 'Judge' }] };
  assert.equal(boundTasteLaunch(shorterCall, undefined), TASTE_FIRST_RUN_MS);
  assert.equal(shorterCall.timeoutMs, 30_000);
  assert.equal(shorterCall.tasks[0].timeoutMs, 30_000);

  const clippedRecheck = { agent: 'taste', task: 'Recheck' };
  boundTasteLaunch(clippedRecheck, { mode: 'verdict', verdict: 'REVISE', mustFix: ['Fix contrast'], omittedMustFix: 3, scope: ['page'] });
  assert.match(clippedRecheck.task, /3 additional lower-priority must-fix items were clipped.*do not record PASS/i);
  assert.doesNotMatch(clippedRecheck.task, /and Do not/);
});

test('two failed starts record an outage the agent can finish with, one failed start does not', async () => {
  const { sharedTasteLedger } = await import('../agent/extensions/lib/taste-ledger.ts');
  const { collectVerificationReceipts } = await import('../agent/extensions/lib/continuation-notice.ts');
  const { completionGateReceipts } = await import('../agent/extensions/lib/completion-gate.ts');
  const { finalTurn } = await import('../agent/extensions/lib/check-evidence.ts');
  const handlers = new Map(), sent = [];
  registerTaste({ on: (name, fn) => handlers.set(name, fn), registerTool() {}, sendMessage: async (...args) => sent.push(args) }, { env: {} });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-outage-'));
  const ctx = { cwd: dir, sessionManager: {}, hasPendingMessages: () => false };
  try {
    handlers.get('session_start')({}, ctx);
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, '<h1>one</h1>');
    handlers.get('tool_result')({ toolName: 'write', input: { path: file } }, ctx);
    const launch = (id) => handlers.get('tool_call')({ toolName: 'subagent', toolCallId: id, input: { agent: 'taste', task: 't' } }, ctx);
    const fails = (id) => handlers.get('tool_result')({ toolName: 'subagent', toolCallId: id, details: { results: [{ agent: 'taste', error: 'model not found: taste-route' }] } }, ctx);
    launch('a'); fails('a');
    let receipts = collectVerificationReceipts(10, ctx.sessionManager);
    assert.equal(receipts[0].state, 'unavailable');
    assert.equal(receipts[0].requiresUserWaiver, true);
    launch('b'); fails('b');
    receipts = collectVerificationReceipts(10, ctx.sessionManager);
    assert.equal(receipts[0].state, 'outage');
    assert.match(receipts[0].line, /outage, not a verdict.*name it in the final report.*2 failed starts.*model not found/);
    assert.equal(receipts[0].requiresUserWaiver, undefined, 'an outage is not a verdict the user must waive');
    const first = completionGateReceipts('plan-complete', receipts, new Set());
    assert.equal(first.block, true);
    assert.equal(completionGateReceipts('plan-complete', receipts, new Set([first.key])).waived, true, 'a repeated completion is the recorded waiver');
    finalTurn.stop = 'stop';
    await handlers.get('agent_settled')({}, ctx);
    assert.deepEqual(sent, [], 'an outage is not nudged');
    fs.writeFileSync(file, '<h1>two</h1>');
    handlers.get('tool_result')({ toolName: 'edit', input: { path: file } }, ctx);
    assert.equal(collectVerificationReceipts(10, ctx.sessionManager)[0].state, 'unavailable', 'new work is not covered by the old outage');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
