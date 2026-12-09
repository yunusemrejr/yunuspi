import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stubDecisions } from './fixtures/decision-stub.mjs';

const { default: artDirection } = await import('../agent/extensions/art-direction.ts');
const jev = await import('../agent/extensions/lib/jev-client.ts');

const CREATIVE_TOOLS = ['render_see', 'ui_explore', 'visual_review', 'image_understand', 'browser_session', 'creative_direct'];
const SELECTION = 'adaptive-pipeline-selection';
let sessions = 0;

/** A session with the creative extension loaded, the given tools registered, and the wire holding only `read`. */
async function session(t, { registered = CREATIVE_TOOLS, said = [] } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'art-direction-obligations-')));
  const hooks = new Map(), selections = [], notes = [], messages = [{ role: 'user', content: 'Build the page.', timestamp: 1 }];
  const id = `obligations-${++sessions}`;
  const ctx = { cwd: root, sessionManager: { getSessionId: () => id, getBranch: () => said.map(text => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } })) }, ui: { notify: (text, level) => notes.push({ text, level }) } };
  const pi = {
    on: (name, fn) => hooks.set(name, fn), registerTool() {}, appendEntry() {},
    getAllTools: () => ['read', ...registered].map(name => ({ name })), getActiveTools: () => ['read'],
    events: { on() {}, emit: (name, event) => { if (name === SELECTION) selections.push(event.names); } },
  };
  artDirection(pi);
  const update = (name, event) => hooks.get(name)(event, ctx);
  t.after(async () => { await update('session_shutdown', {}); await fs.rm(root, { recursive: true, force: true }); });
  await update('session_start', {});
  const write = async (name, body) => {
    const file = path.join(root, name);
    await fs.writeFile(file, `<html><main>${body}</main></html>`);
    await update('tool_call', { toolName: 'write', toolCallId: `w-${name}-${body}`, input: { path: file } });
    await update('tool_result', { toolName: 'write', toolCallId: `w-${name}-${body}`, isError: false });
  };
  const render = async () => (await update('context', { messages }))?.messages.find(m => m.customType === 'creative-verification-context')?.content;
  return { notes, selections, write, render, ctx };
}

const heardNotices = (t) => {
  const sink = Symbol.for('yunus-pi.health.v1'), before = globalThis[sink], heard = [];
  globalThis[sink] = (type, data) => { if (type === 'notice') heard.push(data); };
  t.after(() => { if (before === undefined) delete globalThis[sink]; else globalThis[sink] = before; });
  return heard;
};

test('the tools an obligation needs are put on the wire when it arises, once per revision', async t => {
  const s = await session(t);
  await s.write('index.html', 'a');
  assert.deepEqual([...s.selections.at(-1)].sort(), [...CREATIVE_TOOLS].sort(), 'the obligation arises with its tools asked for through the shared activation event');
  const arisen = s.selections.length;
  assert.ok(await s.render(), 'the obligation is raised');
  assert.equal(s.selections.length, arisen + 1, 'a host that did not put them on the wire is asked again at the first look');
  assert.deepEqual([...s.selections.at(-1)].sort(), [...CREATIVE_TOOLS].sort());
  await s.render(); await s.render();
  assert.equal(s.selections.length, arisen + 1, 'asked once for this revision');
  await s.write('index.html', 'b');
  const edited = s.selections.length;
  await s.render();
  assert.equal(s.selections.length, edited + 1, 'a new revision asks again');
});

test('an obligation whose tool this session lacks is dropped, and the user is told once', async t => {
  const s = await session(t, { registered: CREATIVE_TOOLS.filter(name => !['ui_explore', 'visual_review'].includes(name)) });
  await s.write('index.html', 'a');
  const reminder = await s.render();
  assert.equal(reminder, undefined, 'nothing is demanded that no tool here can produce');
  assert.ok(!s.selections.flat().some(name => ['ui_explore', 'visual_review'].includes(name)), 'a tool that is not registered is never requested');
  await s.render(); await s.write('index.html', 'b'); await s.render();
  assert.deepEqual(s.notes, [{ text: 'Skipped part of the rendered-page check: this session has no ui_explore, visual_review.', level: 'warning' }]);
});

test('the reminder is said when the obligation arises and again only when its state changes', async t => {
  const s = await session(t);
  await s.write('index.html', 'a');
  const first = await s.render();
  assert.match(first, /index\.html/);
  for (let i = 0; i < 4; i++) assert.equal(await s.render(), undefined, 'the same obligation is not repeated');
  await s.write('about.html', 'x');
  const changed = await s.render();
  assert.match(changed, /about\.html/, 'a new obligation is said');
  assert.equal(await s.render(), undefined);
});

test('each distinct reminder text is recorded once in the session log, with numbers and labels only', async t => {
  const heard = heardNotices(t);
  const s = await session(t);
  await s.write('index.html', 'a');
  const first = await s.render();
  await s.render(); await s.render();
  assert.equal(heard.length, 1);
  assert.deepEqual(heard[0], { type: 'creative-verification-context', chars: first.length, shown: false });
  await s.write('about.html', 'x');
  const second = await s.render();
  await s.render();
  assert.deepEqual(heard.map(row => row.chars), [first.length, second.length]);
  for (const row of heard) assert.deepEqual(Object.keys(row).sort(), ['chars', 'shown', 'type']);
});

test('a rendered-page check the user declined is neither demanded nor repeated, and they are told once', async t => {
  const asked = stubDecisions(t, jev, () => ({ declined: 0.96, required: 0.04 }));
  const s = await session(t, { said: ['Make the landing page, no screenshots please'] });
  await s.write('index.html', 'a');
  assert.equal(await s.render(), undefined);
  assert.equal(await s.render(), undefined);
  assert.equal(asked.length, 1, 'asked once for these messages');
  assert.deepEqual(s.notes, [{ text: 'Skipped the rendered-page check: you asked not to do it.', level: 'info' }]);
});

test('without a clear refusal the reminder is said as usual', async t => {
  stubDecisions(t, jev, () => ({ declined: 0.55, required: 0.45 }));
  const s = await session(t, { said: ['Make the landing page, screenshots are fine'] });
  await s.write('index.html', 'a');
  assert.match(await s.render(), /index\.html/);
  assert.deepEqual(s.notes, []);
});
