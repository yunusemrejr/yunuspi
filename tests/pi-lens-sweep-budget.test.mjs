import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';

const bundle = fs.readFileSync(new URL('../agent/extensions/pi-lens/dist/index.js', import.meta.url), 'utf8');
const start = bundle.indexOf('    const sweepCap =', bundle.indexOf('    const written = [...recognizedWritten, ...opaquePaths];'));
const end = bundle.indexOf('    if (event.isError !== true && !getFlag("no-read-guard"))', start);
assert.ok(start >= 0 && end > start, 'sweep block exists');
const sweep = bundle.slice(start, end);

async function run({env = {}, count = 12, elapsedPerBatch = 0} = {}) {
  const written = Array.from({length: count}, (_, i) => `file${i}`);
  const recorded = [], started = [], content = [], budget = {remaining: 100};
  let active = 0, maxActive = 0, now = 0;
  const context = vm.createContext({
    process: {env}, written, syntheticWriteContent: content, syntheticAttachmentBudget: budget,
    event: {content: [{type: 'text', text: 'original'}]}, runtime2: {},
    deps: {readGuard: {recordWritten: file => recorded.push(file)}}, getFlag: () => false,
    Date: {now: () => now},
    handleToolResult: async ({event, _attachmentBudget}) => {
      assert.equal(_attachmentBudget, budget);
      started.push(event.input.path);
      maxActive = Math.max(maxActive, ++active);
      // Finish each batch in reverse order to check ordered output.
      await new Promise(resolve => setTimeout(resolve, (3 - Number(event.input.path.slice(4)) % 3) * 2));
      _attachmentBudget.remaining--;
      if (--active === 0) now += elapsedPerBatch;
      return {content: [...event.content, {type: 'text', text: event.input.path}]};
    },
  });
  await vm.runInContext(`(async () => { ${sweep} })()`, context);
  return {written, recorded, started, content, maxActive, budget};
}

test('defaults bound sweep to eight files, three concurrent, and record every write', async () => {
  const r = await run();
  assert.deepEqual(r.recorded, r.written);
  assert.deepEqual(r.started, r.written.slice(0, 8));
  assert.equal(r.maxActive, 3);
  assert.deepEqual(r.content.slice(0, 8).map(x => x.text), r.written.slice(0, 8));
  assert.match(r.content[8].text, /4 of 12 changed files.*8 files \/ 3500ms/);
  assert.equal(r.budget.remaining, 92);
});

test('default time budget stops before the next batch and counts all skipped files', async () => {
  const r = await run({elapsedPerBatch: 3501});
  assert.equal(r.started.length, 3);
  assert.equal(r.recorded.length, 12);
  assert.match(r.content[3].text, /9 of 12 changed files.*3500ms/);
});

test('environment overrides and concurrency clamp apply', async () => {
  const r = await run({env: {PI_LENS_TOOL_RESULT_SWEEP_CAP: '10', PI_LENS_TOOL_RESULT_SWEEP_BUDGET_MS: '7', PI_LENS_TOOL_RESULT_SWEEP_CONCURRENCY: '20'}, elapsedPerBatch: 8});
  assert.equal(r.maxActive, 6);
  assert.equal(r.started.length, 6);
  assert.match(r.content[6].text, /6 of 12 changed files.*10 files \/ 7ms/);
  const serial = await run({env: {PI_LENS_TOOL_RESULT_SWEEP_CAP: '2', PI_LENS_TOOL_RESULT_SWEEP_CONCURRENCY: '1'}});
  assert.equal(serial.maxActive, 1);
  assert.equal(serial.started.length, 2);
});

test('bundle passes node syntax check', () => {
  execFileSync(process.execPath, ['--check', new URL('../agent/extensions/pi-lens/dist/index.js', import.meta.url).pathname]);
});
