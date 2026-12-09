import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-resume-'));
process.env.PI_TASK_STATE_DIR = path.join(root, 'tasks');
const oldHome = os.homedir;
os.homedir = () => root;
syncBuiltinESMExports();
const durable = await import('../agent/extensions/lib/durable-fs.ts');
const resume = await import('../agent/extensions/lib/resume-snapshot.ts');
const { default: extension } = await import('../agent/extensions/task-state.ts');
const { clearTaskStateServices } = await import('../agent/extensions/lib/task-state/service.ts');
const reminders = await import('../agent/extensions/lib/reminders-state.ts');
test.after(() => { clearTaskStateServices(); os.homedir = oldHome; syncBuiltinESMExports(); fs.rmSync(root, { recursive: true, force: true }); });

test('durable writes replace files, read failures are classified, and per-key writes serialize after failure', async () => {
  const file = path.join(root, 'atomic', 'state.json');
  assert.deepEqual(durable.readJsonSafe(file), { ok: false, missing: true });
  durable.writeFileAtomicDurable(file, '{"v":1}');
  durable.writeFileAtomicDurable(file, Buffer.from('{"v":2}'));
  assert.deepEqual(durable.readJsonSafe(file), { ok: true, data: { v: 2 } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, '{');
  assert.equal(durable.readJsonSafe(file).missing, false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
  const writer = durable.createSerializedWriter(), order = [];
  const first = writer.run('a', async () => { order.push(1); await new Promise(r => setTimeout(r, 10)); order.push(2); throw Error('failure'); });
  const second = writer.run('a', () => { order.push(3); return 4; });
  await assert.rejects(first); assert.equal(await second, 4); assert.deepEqual(order, [1, 2, 3]);
});

const snapshot = (sid, extra = {}) => ({ version: 1, sessionId: sid, cwd: root, pid: process.pid, host: os.hostname(), status: 'active', objective: 'Finish work', openSteps: ['check'], modifiedFiles: ['src/a'], verification: [{ command: 'npm test', status: 'passed', at: 1 }], blockers: [], journalCursor: { taskSeq: 4, updatedAt: 1 }, gitHead: 'abc', updatedAt: Date.now(), ...extra });
test('snapshots cap arrays, validate corruption, reconcile drift, and exclude live foreign sessions', () => {
  const base = path.join(root, 'snapshots'), s = snapshot('one', { openSteps: Array(30).fill('x'.repeat(200)), modifiedFiles: Array(30).fill('file'), verification: Array(10).fill({ command: 'npm test', status: 'passed', at: 1 }), blockers: Array(10).fill('blocked') });
  resume.writeResumeSnapshot(base, s);
  assert.equal(resume.readResumeSnapshot(base, 'one').openSteps.length, 12);
  assert.equal(resume.readResumeSnapshot(base, 'one').modifiedFiles.length, 25);
  assert.equal(resume.readResumeSnapshot(base, 'one').verification.length, 8);
  assert.equal(resume.readResumeSnapshot(base, 'one').blockers.length, 6);
  assert.equal(resume.resumeSnapshotDigest(s), resume.resumeSnapshotDigest({ ...s, updatedAt: s.updatedAt + 1 }));
  assert.equal(resume.isProcessAlive(process.pid, undefined, os.hostname()), true);
  assert.equal(resume.isProcessAlive(2147483647, undefined, os.hostname()), false);
  assert.equal(resume.findLatestInterruptedSnapshot(base, root), undefined);
  const dead = snapshot('dead', { pid: 2147483647 }); resume.writeResumeSnapshot(base, dead);
  assert.equal(resume.findLatestInterruptedSnapshot(base, root).sessionId, 'dead');
  const result = resume.reconcileResumeSnapshot(s, { liveTaskSeq: 5, liveGitHead: 'def' });
  assert.equal(result.staleNotes.length, 2); assert.ok(result.summary.length <= 900); assert.match(result.summary, /\[Session Resume\]/);
  fs.writeFileSync(resume.resumeSnapshotPath(base, 'one'), '{');
  assert.equal(resume.readResumeSnapshot(base, 'one'), undefined);
  fs.writeFileSync(resume.resumeSnapshotPath(base, 'one'), JSON.stringify({ ...s, journalCursor: null }));
  assert.equal(resume.readResumeSnapshot(base, 'one'), undefined);
});

test('turn saves a deduplicated snapshot and resumed session receives one message and can clear it', async () => {
  const sid = 'resume-test';
  function harness() {
    const handlers = new Map(), tools = new Map();
    const ctx = { cwd: root, sessionManager: { getSessionId: () => sid, getBranch: () => [] }, ui: { notify() {} } };
    extension({ on: (name, fn) => handlers.set(name, fn), registerTool: tool => tools.set(tool.name, tool), registerCommand() {} });
    return { ctx, tools, emit: (name, event = {}) => handlers.get(name)?.(event, ctx) };
  }
  const a = harness(); await a.emit('session_start');
  await a.emit('input', { source: 'interactive', text: 'Finish the task' });
  await a.emit('turn_end', { message: {} });
  const file = resume.resumeSnapshotPath(process.env.PI_TASK_STATE_DIR, sid);
  assert.equal(resume.readResumeSnapshot(process.env.PI_TASK_STATE_DIR, sid).status, 'active');
  const original = fs.readFileSync(file, 'utf8'); await a.emit('turn_end', { message: {} }); assert.equal(fs.readFileSync(file, 'utf8'), original);
  await a.emit('session_shutdown'); clearTaskStateServices();
  resume.writeResumeSnapshot(process.env.PI_TASK_STATE_DIR, snapshot(sid, { cwd: root }));
  const b = harness(); await b.emit('session_start', { reason: 'resume' });
  const message = await b.emit('before_agent_start'); assert.match(message.message.content, /\[Session Resume\]/); assert.equal(message.message.display, false);
  assert.equal(await b.emit('before_agent_start'), undefined);
  const tool = b.tools.get('task_state');
  assert.match((await tool.execute('1', { action: 'resume' }, undefined, undefined, b.ctx)).content[0].text, /Finish work/);
  await tool.execute('2', { action: 'resume', clear: true }, undefined, undefined, b.ctx);
  assert.equal(fs.existsSync(file), false);
  await b.emit('session_shutdown');
  assert.equal(fs.existsSync(file), false);
});

test('reminder state without pending delivery is written with flush enabled', () => {
  const original = fs.writeFileSync; let flushed = false;
  fs.writeFileSync = function(file, data, options) { if (typeof file === 'string' && file.endsWith('.tmp')) flushed = options?.flush === true; return original.apply(this, arguments); };
  syncBuiltinESMExports();
  try { assert.equal(reminders.writeRemindersState('durable', reminders.defaultRemindersState()), true); assert.equal(flushed, true); }
  finally { fs.writeFileSync = original; syncBuiltinESMExports(); }
});

test('desktop continuation includes a fresh snapshot and falls back when it is corrupt', async () => {
  const sid = 'desktop-resume', base = process.env.PI_TASK_STATE_DIR;
  const source = fs.readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf("    case 'continueTurn': {"), source.indexOf("    case 'abort': {"));
  assert.ok(block.includes("worker.request('prompt'"));
  const requests = [], session = { turnState: 'interrupted', projectId: 'p' };
  const worker = { busy: false, request: async (_type, input) => { requests.push(input.message); } };
  const dispatch = runInNewContext(`(async input => { switch ('continueTurn') { ${block} } })`, {
    store: { session: () => session, project: () => ({ path: root }) }, workerFor: async () => worker,
    idle() {}, closing: new Map(), quitting: false, workers: new Map([[sid, worker]]), saveTurnState() {},
    process, os, path, createHash, fs,
  });
  resume.writeResumeSnapshot(base, snapshot(sid));
  await dispatch({ id: sid });
  assert.match(requests[0], /Objective: Finish work/); assert.match(requests[0], /src\/a/); assert.match(requests[0], /npm test \(passed\)/);
  fs.writeFileSync(resume.resumeSnapshotPath(base, sid), '{');
  await dispatch({ id: sid });
  assert.equal(requests[1], 'Continue the interrupted turn. Check whether unfinished tools took effect before repeating them.');
});

test('completed session supersedes older crashed snapshot and cross-session clear stays cleared across turn_end', async () => {
  const cwd = path.join(root, 'retire-test');
  fs.mkdirSync(cwd, { recursive: true });
  const base = process.env.PI_TASK_STATE_DIR;
  resume.writeResumeSnapshot(base, snapshot('crashed-s1', { cwd, status: 'active', pid: 99999999, updatedAt: 1000 }));
  assert.equal(resume.findLatestInterruptedSnapshot(base, cwd, { sessionId: 'fresh-s2' })?.sessionId, 'crashed-s1');
  resume.writeResumeSnapshot(base, snapshot('fresh-s2', { cwd, status: 'completed', pid: process.pid, updatedAt: 2000 }));
  assert.equal(resume.findLatestInterruptedSnapshot(base, cwd, { sessionId: 'fresh-s2' }), undefined);
  assert.equal(resume.findLatestInterruptedSnapshot(base, cwd, { sessionId: 'fresh-s3' }), undefined);

  const cwd2 = path.join(root, 'clear-test');
  fs.mkdirSync(cwd2, { recursive: true });
  resume.writeResumeSnapshot(base, snapshot('crashed-c1', { cwd: cwd2, status: 'active', pid: 99999999, updatedAt: 1000 }));
  const handlers = new Map(), tools = new Map();
  const ctx = { cwd: cwd2, sessionManager: { getSessionId: () => 'resumer-c2', getBranch: () => [] } };
  extension({ on: (name, fn) => handlers.set(name, fn), registerTool: tool => tools.set(tool.name, tool), registerCommand() {} });
  await handlers.get('session_start')?.({}, ctx);
  const tool = tools.get('task_state');
  assert.match((await tool.execute('1', { action: 'resume' }, undefined, undefined, ctx)).content[0].text, /crashed-c1/);
  await tool.execute('2', { action: 'resume', clear: true }, undefined, undefined, ctx);
  assert.equal(fs.existsSync(resume.resumeSnapshotPath(base, 'crashed-c1')), false);
  await handlers.get('turn_end')?.({ message: {} }, ctx);
  assert.equal(fs.existsSync(resume.resumeSnapshotPath(base, 'resumer-c2')), false);
  await handlers.get('session_shutdown')?.({}, ctx);
  clearTaskStateServices();
});
