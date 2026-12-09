import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-qmd-embed-'));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_MEMORY_QMD_UPDATE = 'background';
const qmd = await import('../agent/extensions/pi-memory/qmd.ts');
const { _setExecFileForTest, _resetExecFileForTest } = await import('../agent/extensions/pi-memory/qmd-spawn.ts');
const { sessionObservability } = await import('../agent/extensions/lib/session-observability.ts');
const health = Symbol.for('yunus-pi.health.v1');

function launches() {
  const runs = [];
  _setExecFileForTest((file, args, options, done) => {
    const run = { args, options, done, killed: false, child: { kill() { run.killed = true; return true; } } };
    runs.push(run);
    return run.child;
  });
  return runs;
}
const stoppedBy = run => { const error = new Error('killed'); error.killed = true; run.done(error, '', ''); };

test.afterEach(() => { _resetExecFileForTest(); delete sessionObservability()[health]; });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('an embed that overruns is stopped, logged, and not restarted by its queued request', () => {
  const runs = launches(), events = [];
  sessionObservability()[health] = (kind, data) => events.push({ kind, data });
  qmd._setQmdAvailable(true);
  assert.equal(qmd.ensureQmdEmbed(), true);
  assert.ok(runs[0].options.timeout <= 3 * 60 * 1000, `embed bound ${runs[0].options.timeout} ms`);
  qmd.ensureQmdEmbed(); // a late write queues one more run
  stoppedBy(runs[0]);
  assert.equal(runs.length, 1, 'a stopped run resumes at the next trigger, not at once');
  assert.deepEqual(events.map(event => [event.kind, event.data.reason]), [['ml.memory.embed-stopped', 'timeout']]);
  runs[0].done(null, '', ''); // later triggers start fresh
  assert.equal(qmd.ensureQmdEmbed(), true);
  assert.equal(runs.length, 2);
  runs[1].done(null, '', '');
});

test('session end stops a running embed and drops the queued one', () => {
  const runs = launches(), events = [];
  sessionObservability()[health] = (kind, data) => events.push({ kind, data });
  qmd._setQmdAvailable(true);
  qmd.ensureQmdEmbed();
  qmd.ensureQmdEmbed();
  qmd.stopQmdEmbed();
  assert.equal(runs[0].killed, true, 'exit must not wait for the embed');
  stoppedBy(runs[0]);
  assert.equal(runs.length, 1);
  assert.equal(events[0].data.reason, 'shutdown');
});
