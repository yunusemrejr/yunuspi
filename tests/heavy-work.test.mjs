import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { heavyTurn, heavyWhat, idleShare, liveHeavy, machineWorkers, registerHeavy } from '../agent/extensions/lib/heavy-work.ts';

const folder = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-heavy-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return path.join(dir, 'heavy'); };
const calm = () => ({ level: 'normal', sampledAt: 0, metrics: { memAvailableMb: 20000, memUsedPct: 40, cpuLoadRatio: 0.2, psiMemorySome10: 0, psiCpuSome10: 0, gpuBusyPct: 0, gpuVramUsedPct: 0 } });

test('heavy work is judged by the programs a command runs', () => {
  assert.equal(heavyWhat('cd app && nice -n 10 npm test'), 'tests');
  assert.equal(heavyWhat('CI=1 timeout 300 python3 -m pytest -q'), 'tests');
  assert.equal(heavyWhat('ffmpeg -i a.mp4 b.mp4'), 'render');
  assert.equal(heavyWhat('npm ci'), 'install');
  for (const light of ['git commit -m "make the npm test faster"', 'grep -rn "cargo build" docs', 'ffmpeg --version', 'ls', "cat <<'E' > x\nnpm test\nE"]) assert.equal(heavyWhat(light), undefined, light);
});

test('a job is visible while it runs, without its arguments, and gone afterwards', t => {
  const dir = folder(t), job = registerHeavy('shell', 'tests', { dir });
  const [record] = liveHeavy(dir);
  assert.equal(record.harness, 'yunuspi'); assert.equal(record.pid, process.pid); assert.equal(record.label, 'tests');
  job.release(); job.release();
  assert.deepEqual(liveHeavy(dir), []);
});

test('a record of a finished process, a reused pid or a broken file is removed', async t => {
  const dir = folder(t), child = spawn(process.execPath, ['-e', '0']);
  const job = registerHeavy('shell', 'build', { dir, pid: child.pid });
  await new Promise(resolve => child.once('exit', resolve));
  assert.deepEqual(liveHeavy(dir), []);
  job.release();
  fs.writeFileSync(path.join(dir, 'ogpi-12-0011aabb.json'), '{broken');
  if (process.platform === 'linux') fs.writeFileSync(path.join(dir, 'ogpi-12-0011aabc.json'), JSON.stringify({ v: 1, harness: 'ogpi', session: '', pid: process.pid, procStart: '1', kind: 'shell', what: 'tests', label: 'tests', started: Date.now() }));
  assert.deepEqual(liveHeavy(dir), []);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a heavy command waits for its turn, then runs with a note; a light one never waits', async t => {
  const dir = folder(t), first = registerHeavy('shell', 'tests', { dir });
  let clock = Date.now(), sleeps = 0;
  const options = { dir, cores: 4, env: { PI_HEAVY_WAIT_S: '2' }, sampler: calm, now: () => clock, sleep: async ms => { sleeps++; clock += ms; } };
  assert.deepEqual(await heavyTurn('git status', options), {});
  assert.equal(sleeps, 0);
  const turn = await heavyTurn('npm test', options);
  assert.match(turn.note, /1 heavy job runs already \(yunuspi tests/);
  assert.ok(sleeps >= 2);
  turn.handle.release(); first.release();
  const free = await heavyTurn('npm test', options);
  assert.equal(free.note, undefined);
  free.handle.release();
});

test('the load a finished job left behind holds nothing up; a busy processor does', async t => {
  let clock = Date.now(), sleeps = 0, free = 0.95;
  const loaded = () => ({ ...calm(), metrics: { ...calm().metrics, cpuLoadRatio: 2 } });
  const options = { dir: folder(t), cores: 4, env: { PI_HEAVY_WAIT_S: '2' }, sampler: loaded, idle: async () => free, now: () => clock, sleep: async ms => { sleeps++; clock += ms; } };
  const after = await heavyTurn('npm test', options);
  assert.equal(after.note, undefined, 'the previous test run ended, so the machine is not busy');
  assert.equal(sleeps, 0);
  after.handle.release();
  free = 0.1;
  const beside = await heavyTurn('npm test', options);
  assert.match(beside.note, /machine busy: load 2\.0 per core/);
  assert.ok(sleeps >= 2);
  beside.handle.release();
});

test('the free share compares idle time with the clock, so waiting for a disk is not free', async () => {
  const usable = async (processors, ...idlePerCpu) => {
    let clock = 0;
    return idleShare(async ms => { clock += ms; }, () => idlePerCpu.map(part => ({ times: { idle: 1000 + clock * part } })), () => clock, processors);
  };
  const share = (...idlePerCpu) => usable(idlePerCpu.length, ...idlePerCpu);
  assert.equal(await share(1, 1), 1);
  assert.equal(await share(1, 0), 0.5);
  assert.equal(await share(0, 0), 0, 'neither running nor idle: waiting for input or output');
  assert.equal(await usable(1, 0, 1, 1, 1), 0, 'idle processors this process may not use make no room');
  assert.equal(await usable(2, 0, 1, 1, 1), 0.5);
});

test('a stopped wait registers nothing', async t => {
  const dir = folder(t), busy = registerHeavy('shell', 'render', { dir }), stop = new AbortController();
  const turn = await heavyTurn('npm test', { dir, cores: 4, env: {}, sampler: calm, signal: stop.signal, sleep: async () => stop.abort() });
  assert.deepEqual(turn, {});
  assert.equal(liveHeavy(dir).length, 1);
  busy.release();
});

test('workers of every harness count toward the machine limit', t => {
  const dir = folder(t), job = registerHeavy('worker', 'model', { dir });
  fs.writeFileSync(path.join(dir, 'yunusclaude-12-0011aabb.json'), JSON.stringify({ v: 1, harness: 'yunusclaude', session: 's', pid: process.pid, procStart: '', kind: 'worker', what: 'model', label: 'worker', started: Date.now() }));
  assert.deepEqual(machineWorkers(dir, { PI_WORKERS_MACHINE: '7' }), { machine: 2, limit: 7 });
  job.release();
});
