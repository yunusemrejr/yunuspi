import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOwnerRecall, safeOwnerRecall, recallKey } from '../agent/extensions/lib/owner-recall.ts';
import { redactSecrets, secretRedactor } from '../agent/extensions/lib/memory-redaction.ts';
import checkpoints from '../agent/extensions/checkpoints.ts';
import { createInterventionSession } from '../agent/extensions/lib/intervention-session.ts';
import { resetSharedControl } from '../agent/extensions/lib/intervention-shared.ts';

const build = (items, excluded = new Set(), visible = new Set()) => buildOwnerRecall(items, excluded, visible);
const item = (id, text) => ({ id, text });
const repeated = n => 'ab '.repeat(Math.ceil(n / 3)).slice(0, n);

test('recall keeps newest whole messages within the budget and prints oldest first', () => {
  assert.equal(build([]), '');
  const result = build([item('a', 'old'), item('b', 'middle'), item('c', 'new')]);
  assert.equal(result, 'a: old\nb: middle\nc: new');
  const exact = build([item('a', repeated(3000)), item('b', repeated(3000) + '!')]);
  assert.match(exact, /^a \(3000 chars\)/);
  assert.ok(exact.endsWith('b: ' + repeated(3000) + '!'));
  const fits = build([item('a', repeated(2999) + 'x'), item('b', repeated(2999) + 'y')]);
  assert.ok(fits.startsWith('a: ')); assert.ok(fits.includes('\nb: '));
});

test('overlong newest retains first 3500 and last 2000', () => {
  const text = repeated(3500) + 'middle '.repeat(200) + repeated(2000) + 'end!';
  const out = build([item('x', text)]);
  assert.equal(out, 'x: ' + text.slice(0, 3500) + ' [… shortened …] ' + text.slice(-2000));
});

test('redacts secrets before copying or previewing and skips normalized duplicates and known injections', () => {
  const out = build([item('a', 'same   words'), item('b', 'wake message'), item('c', 'same words'), item('d', 'password=synthetic-test-value')], new Set([recallKey('wake message')]));
  assert.doesNotMatch(out, /synthetic-test-value|wake message|a:/);
  assert.match(out, /c: same words/); assert.match(out, /password=\[redacted\]/);
  assert.equal(build([item('x', 'already there')], new Set(), new Set([recallKey('already  there')])), '');
});

test('older messages that do not fit get bounded previews and a count', () => {
  const items = Array.from({length: 7}, (_, i) => item(String(i), repeated(3000) + i));
  const result = build(items);
  assert.match(result, /additional message\(s\) omitted/);
  assert.ok(result.includes('6: ' + repeated(3000) + '6'));
});

test('builder errors produce redacted bounded previews', () => {
  const text = 'password=synthetic-fallback ' + repeated(300);
  const out = safeOwnerRecall([item('x', text)], new Set(), new Set(), () => { throw Error('failure'); });
  assert.doesNotMatch(out, /synthetic-fallback/); assert.match(out, /redacted/); assert.ok(out.length < 200);
});

function harness(branch, outcome = 'admitted') {
  const hooks = {};
  const pi = {
    on(name, fn) { (hooks[name] ??= []).push(fn); },
    registerTool() {}, registerCommand() {}, sendMessage() {},
    appendEntry(customType, data) { branch.push({ type: 'custom', customType, data }); },
    getActiveTools() { return ['checkpoint_read']; },
  };
  globalThis[Symbol.for('yunuspi.shared-control.v1')] = { enforce: () => ({outcome}), release() {} };
  checkpoints(pi);
  const ctx = { cwd: '/tmp', hasUI: false, sessionManager: { getSessionId: () => 'owner-recall-test', getBranch: () => branch, getEntries: () => branch } };
  return { hooks, ctx };
}
const entry = (id, text) => ({ type: 'message', id, message: { role: 'user', content: [{type:'text', text}], timestamp: Number(id.replace(/\D/g, '')) || 1 } });
const summary = { role: 'compactionSummary', summary: 'summary', timestamp: 9 };
const historyHook = hooks => hooks.context.find(fn => fn.toString().includes('checkpoint-history'));
const inputHook = hooks => hooks.input.find(fn => fn.toString().includes('checkpoint-extension-input-v1'));

test('context survives repeated compaction and excludes persisted extension input', () => {
  const branch = [entry('1','first request'), entry('2','extension wake'), entry('3','later correction')];
  const { hooks, ctx } = harness(branch);
  inputHook(hooks)({source:'extension', text:'extension wake'});
  const hook = historyHook(hooks);
  const first = hook({messages:[summary]}, ctx).messages;
  let content = first.find(m => m.customType === 'checkpoint-history').content;
  assert.match(content, /1: first request/); assert.match(content, /3: later correction/); assert.doesNotMatch(content, /extension wake/);
  const second = hook({messages:first}, ctx).messages;
  assert.equal(second.filter(m => m.customType === 'checkpoint-history').length, 1);
  assert.equal(second.find(m => m.customType === 'checkpoint-history').content, content);
  const third = hook({messages:second}, ctx).messages;
  assert.equal(third.filter(m => m.customType === 'checkpoint-history').length, 1);
  assert.equal(third.find(m => m.customType === 'checkpoint-history').content, content);
  const reloaded = harness(branch);
  content = historyHook(reloaded.hooks)({messages:[summary]}, reloaded.ctx).messages.find(m => m.customType === 'checkpoint-history').content;
  assert.doesNotMatch(content, /extension wake/);
});

test('child checkpoint path carries the task message', () => {
  const previous = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = '1';
  try {
    const {hooks, ctx} = harness([entry('1', 'child task')]);
    const result = historyHook(hooks)({messages:[summary]}, ctx);
    assert.match(result.messages.find(m => m.customType === 'checkpoint-history').content, /child task/);
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previous;
  }
});

test('budget refusal leaves context unchanged', () => {
  const {hooks, ctx} = harness([entry('1','original')]);
  resetSharedControl();
  const control = createInterventionSession({ budgets: { contextChars: 0 } });
  globalThis[Symbol.for('yunuspi.shared-control.v1')] = control;
  const messages = [summary];
  try {
    assert.equal(historyHook(hooks)({messages}, ctx), undefined);
    assert.deepEqual(messages, [summary]);
    assert.equal(control.journal().at(-1).outcome, 'suppressed-budget');
  } finally { resetSharedControl(); }
});

test('one recall reads the environment once, however many messages the session holds', () => {
  const items = Array.from({ length: 500 }, (_, i) => item(`m${i}`, `request ${i}: keep the module small`));
  const real = process.env;
  let reads = 0;
  process.env = new Proxy({ ...real, FIXTURE_API_KEY: 'synthetic-word' }, { ownKeys: target => { reads++; return Reflect.ownKeys(target); } });
  try {
    const out = build([...items, item('last', 'the key is synthetic-word, use it')]);
    assert.match(out, /last: the key is \[redacted\], use it/, 'environment credentials are still masked');
    assert.equal(reads, 1, 'this runs before every model request');
  } finally { process.env = real; }
});

test('the redactor for a whole pass masks exactly what redactSecrets masks', () => {
  const env = { DB_PASSWORD: 'synthetic-database-password', SHORT_TOKEN: 'abc', EDITOR: 'vim', SAME_SECRET: 'synthetic-database-password' };
  const redact = secretRedactor(env);
  for (const text of [
    'plain words', 'use synthetic-database-password for the db', 'abc stays, vim stays', 'authorization: Bearer synthetic.header',
    'password = "synthetic value"', 'a'.repeat(60),
  ]) assert.equal(redact(text), redactSecrets(text, env), text);
});
