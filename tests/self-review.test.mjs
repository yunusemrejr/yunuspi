// Final self-review: once per owner prompt, only after work, after the check gate, never in a child.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';

process.env.PI_LOOK_GATE = '0';
const jiti = createJiti(import.meta.dirname);
const { createSelfReview, sharedSelfReview, SELF_REVIEW } = await jiti.import('../agent/extensions/lib/self-review.ts');
const { default: checkGate } = await jiti.import('../agent/extensions/check-gate.ts');

test('due after an edit or eight calls, given once, reset by a new prompt', () => {
  const r = createSelfReview();
  for (let i = 0; i < 7; i++) r.tool(false);
  assert.equal(r.take('settle'), false, 'seven look-ups are a plain question');
  r.tool(false);
  assert.equal(r.take('settle'), true);
  assert.equal(r.take('settle'), false, 'never twice for one prompt');
  r.newPrompt();
  assert.equal(r.take('settle'), false, 'a withdrawing prompt without new work owes nothing');
  r.tool(true);
  assert.equal(r.take('settle'), true);
});

test('a running goal is reviewed at its completion, not at a settle in between', () => {
  const r = createSelfReview();
  r.tool(true); r.goal(true);
  assert.equal(r.take('settle'), false);
  assert.equal(r.take('goal'), true);
  assert.equal(r.take('goal'), false);
  r.goal(false);
  assert.equal(r.take('settle'), false);
});

test('PI_SELF_REVIEW=0 turns it off', () => {
  const r = createSelfReview(); r.tool(true);
  process.env.PI_SELF_REVIEW = '0';
  try { assert.equal(r.take('settle'), false); } finally { delete process.env.PI_SELF_REVIEW; }
  assert.equal(r.take('settle'), true);
});

let ids = 0;
function session(child = false) {
  const handlers = new Map(), sent = [];
  const pi = { on: (n, f) => handlers.set(n, [...(handlers.get(n) ?? []), f]), events: { on() {} }, async sendMessage(m, o) { sent.push({ ...m, ...o }); } };
  const before = process.env.PI_SUBAGENT_CHILD;
  if (child) process.env.PI_SUBAGENT_CHILD = '1';
  try { checkGate(pi); } finally { if (before === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = before; }
  const emit = async (n, e = {}) => { for (const f of handlers.get(n) ?? []) await f(e, { cwd: '/work', sessionManager: { getBranch: () => [], getSessionId: () => 's' } }); };
  return { emit, sent,
    prompt: (text, source = 'interactive') => emit('input', { text, source }),
    tool: async (toolName, input, extra = {}) => {
      const toolCallId = extra.toolCallId ?? `call-${++ids}`;
      await emit('tool_call', { toolName, input, toolCallId });
      await emit('tool_result', { toolName, input, toolCallId, isError: false, content: [{ type: 'text', text: 'ok' }], ...extra });
    },
    /** The two halves of one call, so a test can interleave several as a parallel batch does. */
    begin: (toolName, input, toolCallId) => emit('tool_call', { toolName, input, toolCallId }),
    end: (toolName, input, toolCallId, extra = {}) => emit('tool_result', { toolName, input, toolCallId, isError: false, content: [{ type: 'text', text: 'ok' }], ...extra }),
    finish: async (stopReason = 'stop', text = 'Done.') => { await emit('message_end', { message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } }); await emit('agent_settled'); } };
}

test('checked work gets one review, as one continuation', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('change the notes');
  await s.tool('write', { path: 'a.md' });
  await s.finish();
  assert.deepEqual(s.sent.map(m => m.content), [SELF_REVIEW]);
  assert.equal(s.sent[0].triggerTurn, true);
  await s.prompt('continue', 'extension');
  await s.finish();
  assert.equal(s.sent.length, 1, 'the continuation itself is not a new prompt');
});

test('the check gate speaks first; the review waits for the next settle', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('change the code');
  await s.tool('edit', { path: 'a.ts' });
  await s.finish();
  assert.equal(s.sent.length, 1);
  assert.notEqual(s.sent[0].content, SELF_REVIEW);
  await s.tool('bash', { command: 'npm test' }, { isError: true, details: { exitCode: 1 }, content: [{ type: 'text', text: '1 failed' }] });
  await s.finish();
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].content, SELF_REVIEW, 'a failed run is no pass after the edit');
});

// Live trial 2026-12-13 (/tmp/yp-trial1): write, run once with its exit echoed, answer was 3 calls; the review made it 9.
test('a small job that ended on a passing run gets no review', () => {
  const r = createSelfReview();
  r.tool(true); r.started('a'); r.tool(false); r.passed('a');
  assert.equal(r.take('settle'), false, 'write, run, answer');
  r.newPrompt();
  r.tool(false); r.tool(false); r.tool(true); r.started('b'); r.tool(false); r.passed('b');
  assert.equal(r.take('settle'), false, 'read, failed run, edit, passing run: four calls, still wholly in view');
});

test('the review stays when nothing passed after the last edit, or the job is long', () => {
  const r = createSelfReview();
  r.tool(true); r.tool(false);
  assert.equal(r.take('settle'), true, 'an edit and a run that did not pass');
  r.newPrompt();
  r.tool(true); r.started('c'); r.passed('c'); r.tool(true);
  assert.equal(r.take('settle'), true, 'a pass before the last edit says nothing about it');
  r.newPrompt();
  r.tool(true); r.started('d'); r.passed('d');
  for (let i = 0; i < 6; i++) r.tool(false);
  assert.equal(r.take('settle'), false, 'seven calls');
  r.tool(false);
  assert.equal(r.take('settle'), true, 'eight calls');
  r.newPrompt();
  r.started('e'); r.passed('e');
  r.tool(true);
  assert.equal(r.take('settle'), true, 'a run before any edit');
});

test('the review asks for the answer to the owner first', () => {
  assert.match(SELF_REVIEW, /write the final message for the owner: the result they asked for first/i);
  assert.match(SELF_REVIEW, /mention only what it changed\.$/);
});

const SCRIPT_OUTPUT = '2\n3\n5\n7\n11\n13\n17\n19\n23\n29\nexit=0';
test('trial 1: write, one passing run with its exit echoed, no review', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('Create primes.py that prints the first 10 primes, run it, and tell me the last line.');
  await s.tool('write', { path: 'primes.py' });
  await s.tool('bash', { command: 'python3 primes.py; echo "exit=$?"' }, { content: [{ type: 'text', text: SCRIPT_OUTPUT }], details: { exitCode: 0 } });
  await s.finish('stop', '29');
  assert.deepEqual(s.sent.map(m => m.content), []);
});

test('trial 3: read, failed run, edit, passing run, no review', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('Fix the failing test.');
  await s.tool('read', { path: 'a.js' });
  await s.tool('bash', { command: 'npm test' }, { isError: true, details: { exitCode: 1 }, content: [{ type: 'text', text: '1 failed' }] });
  await s.tool('edit', { path: 'a.js' });
  await s.tool('bash', { command: 'npm test; echo exit=$?' }, { content: [{ type: 'text', text: 'all 3 passed\nexit=0' }], details: { exitCode: 0 } });
  await s.finish('stop', 'Fixed.');
  assert.deepEqual(s.sent.map(m => m.content), []);
});

test('a run that wrote a file, or came before the last edit, does not close the job', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('change the notes');
  await s.tool('write', { path: 'a.md' });
  await s.tool('bash', { command: 'python3 gen.py > out.txt; echo "exit=$?"' }, { content: [{ type: 'text', text: 'exit=0' }], details: { exitCode: 0 } });
  await s.finish();
  assert.deepEqual(s.sent.map(m => m.content), [SELF_REVIEW], 'its output file is a new edit');
  sharedSelfReview().newPrompt();
  const t = session(); await t.emit('session_start');
  await t.prompt('change the notes');
  await t.tool('write', { path: 'a.md' });
  await t.tool('bash', { command: 'python3 gen.py; echo "exit=$?"' }, { content: [{ type: 'text', text: 'exit=0' }], details: { exitCode: 0 } });
  await t.tool('write', { path: 'b.md' });
  await t.finish();
  assert.deepEqual(t.sent.map(m => m.content), [SELF_REVIEW], 'the run came before the last edit');
});

test('a failed command that writes a file ends the pass before it, and still adds no review to a read-only job', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('change the code');
  await s.tool('edit', { path: 'a.ts' });
  await s.tool('bash', { command: 'npm test; echo "exit=$?"' }, { content: [{ type: 'text', text: 'all 3 passed\nexit=0' }], details: { exitCode: 0 } });
  await s.tool('bash', { command: 'echo x > a.ts; false' }, { isError: true, details: { exitCode: 1 } });
  await s.finish();
  assert.deepEqual(s.sent.map(m => m.content).filter(c => c === SELF_REVIEW), [SELF_REVIEW], 'the file changed after the pass');
  sharedSelfReview().newPrompt();
  const q = session(); await q.emit('session_start');
  await q.prompt('what is in the folder?');
  await q.tool('bash', { command: 'ls > listing.txt; false' }, { isError: true, details: { exitCode: 1 } });
  await q.finish();
  assert.deepEqual(q.sent.map(m => m.content), [], 'a failed write is no edit: a question stays a question');
  const r = createSelfReview();
  r.tool(true); r.started('x'); r.passed('x');
  r.tool(false, true);
  assert.equal(r.take('settle'), true, 'the unit rule: wrote clears the pass');
  const w = createSelfReview();
  w.tool(false, true);
  assert.equal(w.take('settle'), false, 'wrote alone is not an edit');
});

test('a pass counts only for a command that began after the last file change', async () => {
  const run = { command: 'npm test; echo "exit=$?"' }, passes = { content: [{ type: 'text', text: 'all 3 passed\nexit=0' }], details: { exitCode: 0 } };
  const started = session(); await started.emit('session_start');
  await started.prompt('change the code');
  await started.begin('edit', { path: 'a.ts' }, 'e1');
  await started.begin('bash', run, 'b1');
  await started.end('edit', { path: 'a.ts' }, 'e1');
  await started.end('bash', run, 'b1', passes);
  await started.finish();
  assert.ok(started.sent.some(m => m.content === SELF_REVIEW), 'the run began before the edit landed');
  sharedSelfReview().newPrompt();
  const after = session(); await after.emit('session_start');
  await after.prompt('change the code');
  await after.begin('edit', { path: 'a.ts' }, 'e1');
  await after.end('edit', { path: 'a.ts' }, 'e1');
  await after.begin('bash', run, 'b1');
  await after.end('bash', run, 'b1', passes);
  await after.finish();
  assert.deepEqual(after.sent.map(m => m.content), [], 'the run began after the edit landed');
  sharedSelfReview().newPrompt();
  const unseen = session(); await unseen.emit('session_start');
  await unseen.prompt('change the code');
  await unseen.tool('edit', { path: 'a.ts' });
  await unseen.end('bash', run, 'never-began', passes);
  await unseen.finish();
  assert.ok(unseen.sent.some(m => m.content === SELF_REVIEW), 'a result nobody saw begin is not counted');
});

test('the commands remembered as begun are bounded and cleared by a new prompt', () => {
  const r = createSelfReview();
  r.tool(true);
  r.started('first');
  for (let i = 0; i < 64; i++) r.started(`later-${i}`);
  r.passed('first');
  assert.equal(r.take('settle'), true, 'the oldest began entry was forgotten');
  r.newPrompt();
  r.started('kept'); r.newPrompt(); r.tool(true); r.passed('kept');
  assert.equal(r.take('settle'), true, 'a command begun under the previous prompt does not vouch for this one');
});

test('questions, interrupted turns and children get none', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('what does this do?');
  for (let i = 0; i < 4; i++) await s.tool('read', { path: 'a.ts' });
  await s.finish();
  await s.prompt('change it');
  await s.tool('write', { path: 'a.md' });
  await s.finish('aborted');
  assert.equal(s.sent.length, 0);
  sharedSelfReview().newPrompt();
  const c = session(true);
  await c.prompt('task'); await c.tool('write', { path: 'a.md' }); await c.finish();
  assert.equal(c.sent.length, 0);
});

test('a failed edit is no work', async () => {
  const s = session(); await s.emit('session_start');
  await s.prompt('change it');
  await s.tool('edit', { path: 'a.md' }, { isError: true });
  await s.finish();
  assert.equal(s.sent.length, 0);
});
