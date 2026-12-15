import assert from 'node:assert/strict';
import test from 'node:test';
import register, { outline } from '../agent/extensions/session-turns.ts';

const message = (role, content, extras) => ({ type: 'message', message: { role, content, ...extras } });
const user = text => message('user', text);
const reply = (text, stopReason = 'stop') => message('assistant', [{ type: 'text', text }], { stopReason });
const entries = [
  user('Find the build failure'),
  message('assistant', [{ type: 'thinking', thinking: 'hidden reasoning' }, { type: 'toolCall', arguments: { command: 'hidden command' } }, { type: 'text', text: 'Investigating' }], { stopReason: 'toolUse' }),
  message('toolResult', 'hidden result', { isError: true }),
  { type: 'custom', data: 'hidden context' },
  reply('Missing compiler on ARM64.'),
  { type: 'compaction', summary: 'hidden summary' },
  user('[goal-tracked foo] Goal: Retry\n\nAcceptance criteria: hidden rules'),
  user('[goal foo, continuation 1/5] hidden instruction'),
  reply('Partial answer', 'aborted'),
  user([{ type: 'image', data: 'hidden pixels' }]),
];

test('outline searches settled replies across compactions without leaking raw blocks or partial answers', () => {
  const turns = outline(entries);
  assert.deepEqual(turns.map(t => t.prompt), ['[Image]', 'Retry', 'Find the build failure']);
  assert.equal(turns[1].state, 'Interrupted');
  assert.equal(turns[2].errors, 1);
  assert.equal(turns[2].tools, 1);
  assert.equal(outline(entries, 'arm64')[0].number, 1);
  assert.doesNotMatch(JSON.stringify(turns), /hidden|Investigating|Partial/);
  assert.equal(outline(entries, 'hidden').length, 0);
});

test('picker pages both ways, handles cancel and prints only bounded, terminal-safe text', async () => {
  let run;
  register({ registerCommand(name, spec) { assert.equal(name, 'turns'); run = spec.handler; } });
  const branch = [...entries, ...Array.from({ length: 10 }, (_, i) => user('Task ' + i)),
    user('\u001b[31mRed\u001b[0m ' + '🙂'.repeat(2000)), reply('a'.repeat(4000) + 'needle')];
  const notices = [];
  const picks = ['Older turns', 'Newer turns', undefined];
  const ctx = { hasUI: true, sessionManager: { getBranch: () => branch }, ui: {
    notify: text => notices.push(text),
    select: async (title, options) => {
      assert.ok(options.length <= 12);
      const pick = picks.shift();
      if (pick) assert.ok(options.includes(pick));
      return pick;
    },
  } };
  await run('', ctx);
  assert.deepEqual(picks, []);
  assert.deepEqual(notices, []);
  await run('needle', ctx);
  assert.match(notices[0], /Turn 14\nRed/);
  assert.ok(notices[0].length < 1800 && notices[0].isWellFormed());
  assert.match(notices[0], /needle/);
  assert.doesNotMatch(notices[0], /\u001b/);
  await run('#1', ctx);
  assert.match(notices[1], /Missing compiler/);
  await run('#999', ctx);
  assert.match(notices[2], /No such turn/);
  await run('unknown query', ctx);
  assert.match(notices[3], /No matching/);
  ctx.ui.select = async (_, options) => options[1];
  await run('Task', ctx);
  assert.match(notices[4], /Task 8/);
});

test('empty inputs cannot attach unrelated replies, and continuations finish the same goal', () => {
  const [last, first] = outline([user('build'), reply('a\n  b'), user('   '), reply('unrelated'),
    user('[goal-tracked abc] Goal: ship'), user('[goal abc, continuation 1/5] next'), reply('done')]);
  assert.equal(first.answer, 'a\n  b');
  assert.equal(last.prompt, 'ship');
  assert.equal(last.answer, 'done');
});

test('noninteractive matching pages retain original turn numbers', async t => {
  let run;
  register({ registerCommand(_, spec) { run = spec.handler; } });
  const log = t.mock.method(console, 'log', () => {});
  const entries = Array.from({length: 13}, (_, i) => user('Build ' + i));
  const ctx = { hasUI: false, sessionManager: { getBranch: () => entries } };
  await run('Build', ctx);
  await run('--page 2 Build', ctx);
  assert.match(log.mock.calls[0].arguments[0], /--page 2 Build/);
  assert.match(log.mock.calls[1].arguments[0], /#1  Build 0/);
  assert.doesNotMatch(log.mock.calls[1].arguments[0], /#4  Build/);
});
