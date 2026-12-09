import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ACCELERATORS,
  Fail,
  backoffMs,
  buildMetadata,
  checkRunMetadata,
  detectCredentials,
  formatElapsed,
  formatSize,
  parseConfigUsername,
  parseStatus,
  pollDelayMs,
  slugFromTitle,
  tailLines,
  waitForKernel,
} from '../agent/skills/ml/scripts/kaggle-run.mjs';

const script = path.resolve(import.meta.dirname, '../agent/skills/ml/scripts/kaggle-run.mjs');

// ---------- pure functions ----------

test('parseStatus reads any casing and never trusts the enum', () => {
  const cases = [
    ['alice/run has status "KernelWorkerStatus.COMPLETE"', 'complete'],
    ['alice/run has status "complete"', 'complete'],
    ['alice/run has status "KernelWorkerStatus.QUEUED"', 'queued'],
    ['alice/run has status "Running"', 'running'],
    ['alice/run has status "CANCEL_REQUESTED"', 'cancel'],
    ['alice/run has status "KernelWorkerStatus.CANCEL_ACKNOWLEDGED"', 'cancel'],
    ['alice/run has status "KernelWorkerStatus.ERROR"', 'error'],
    ['alice/run has status "failed"', 'error'],
  ];
  for (const [text, state] of cases) {
    const st = parseStatus(text);
    assert.equal(st.state, state, text);
    assert.equal(st.known, true, text);
  }
  // the slug must not decide the state
  assert.equal(parseStatus('alice/error-complete-cancel has status "RUNNING"').state, 'running');
  const failed = parseStatus('alice/run has status "KernelWorkerStatus.ERROR"\nFailure message: "ValueError: boom"');
  assert.equal(failed.message, 'ValueError: boom');
  const odd = parseStatus('alice/run has status "KernelWorkerStatus.PAUSED"');
  assert.deepEqual([odd.state, odd.known], ['running', false]);
  assert.equal(odd.label, 'KernelWorkerStatus.PAUSED');
  assert.equal(parseStatus('').known, false);
});

test('slugFromTitle lowercases and dashes spaces', () => {
  assert.equal(slugFromTitle('  My Great  Run 2 '), 'my-great-run-2');
});

test('buildMetadata writes the Kaggle fields for a GPU job with sources', () => {
  const { metadata, warnings } = buildMetadata({
    owner: 'alice',
    title: 'Label Smoothing T4',
    codeFile: 'train.py',
    accelerator: 'NvidiaTeslaT4',
    datasets: ['bob/cats', 'bob/dogs/3'],
    competitions: ['titanic'],
    models: ['google/gemma/pytorch/2b/1'],
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(metadata, {
    id: 'alice/label-smoothing-t4',
    title: 'Label Smoothing T4',
    code_file: 'train.py',
    language: 'python',
    kernel_type: 'script',
    is_private: true,
    enable_gpu: true,
    enable_internet: false,
    machine_shape: 'NvidiaTeslaT4',
    dataset_sources: ['bob/cats', 'bob/dogs/3'],
    competition_sources: ['titanic'],
    kernel_sources: [],
    model_sources: ['google/gemma/pytorch/2b/1'],
  });
});

test('buildMetadata: notebook, TPU, public, CPU and unknown accelerator', () => {
  const tpu = buildMetadata({ owner: 'alice', title: 'Tpu probe', codeFile: 'nb/probe.ipynb', accelerator: 'TpuV5E8', isPublic: true, internet: true });
  assert.equal(tpu.metadata.kernel_type, 'notebook');
  assert.equal(tpu.metadata.enable_gpu, false);
  assert.equal(tpu.metadata.is_private, false);
  assert.equal(tpu.metadata.enable_internet, true);
  const cpu = buildMetadata({ owner: 'alice', title: 'Cpu smoke', codeFile: 'a.py' });
  assert.equal('machine_shape' in cpu.metadata, false);
  const odd = buildMetadata({ owner: 'alice', title: 'Odd one', codeFile: 'a.py', accelerator: 'NvidiaH900' });
  assert.match(odd.warnings[0], /unknown accelerator "NvidiaH900"/);
  assert.equal(odd.metadata.machine_shape, 'NvidiaH900');
  for (const known of ACCELERATORS) assert.deepEqual(buildMetadata({ owner: 'a', title: 'Known acc', codeFile: 'a.py', accelerator: known }).warnings, []);
});

test('buildMetadata reports every problem with expected and arrived', () => {
  assert.throws(
    () => buildMetadata({ owner: 'bad owner!', title: 'abc', codeFile: 'run.R', datasets: ['nodash'], competitions: ['Bad Slug'], models: ['a/b/c'] }),
    (err) => {
      assert.ok(err instanceof Fail);
      for (const part of ['owner: expected', 'title: expected at least 5 characters, arrived "abc"', '--code: expected a .py script', '--dataset: expected owner/slug, arrived "nodash"', '--competition', '--model: expected owner/model/framework/instance/version, arrived "a/b/c"']) {
        assert.ok(err.message.includes(part), `${part}\n${err.message}`);
      }
      return true;
    },
  );
  assert.throws(() => buildMetadata({ owner: 'alice', title: 'under_score title', codeFile: 'a.py' }), /slug is "under_score-title"/);
});

test('checkRunMetadata needs an owner/slug id and a code file', () => {
  assert.deepEqual(checkRunMetadata({ id: 'alice/my-run', code_file: 'a.py' }), { ref: 'alice/my-run', slug: 'my-run', codeFile: 'a.py' });
  assert.throws(() => checkRunMetadata({ id: 'my-run', code_file: 'a.py' }), /id: expected "owner\/slug", arrived "my-run"/);
  assert.throws(() => checkRunMetadata({ id: 'alice/my-run' }), /code_file/);
});

test('backoff is 15 s, 60 s, then 120 s; KAGGLE_RUN_POLL_MS fixes it', () => {
  assert.deepEqual([0, 1, 2, 3, 9].map((n) => backoffMs(n)), [15000, 60000, 120000, 120000, 120000]);
  assert.equal(pollDelayMs(5, {}), 120000);
  assert.equal(pollDelayMs(5, { KAGGLE_RUN_POLL_MS: '10' }), 10);
  assert.throws(() => pollDelayMs(0, { KAGGLE_RUN_POLL_MS: 'soon' }), /KAGGLE_RUN_POLL_MS/);
});

test('tailLines unwraps the JSON log, keeps the last progress frame, clips and caps', () => {
  const json = JSON.stringify([
    { stream_name: 'stdout', time: 1, data: 'epoch 1\n' },
    { stream_name: 'stdout', time: 2, data: '\u001b[32mepoch 2\u001b[0m\n' },
    { stream_name: 'stderr', time: 3, data: 'bar 10%\rbar 50%\rbar 100%\n' },
  ]);
  assert.deepEqual(tailLines(json), ['epoch 1', 'epoch 2', 'bar 100%']);
  assert.deepEqual(tailLines('a\n\nb\nc\n', { lines: 2 }), ['b', 'c']);
  assert.equal(tailLines('x'.repeat(500))[0].length, 300);
  assert.equal(tailLines('x'.repeat(500))[0].endsWith('…'), true);
  const many = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  assert.equal(tailLines(many).length, 40);
  assert.equal(tailLines(many).at(-1), 'line 99');
  assert.ok(tailLines(many, { maxChars: 30 }).join('\n').length <= 30);
  assert.deepEqual(tailLines(''), []);
  assert.deepEqual(tailLines('[not json'), ['[not json']);
});

test('formatting helpers', () => {
  assert.equal(formatElapsed(65), '01:05');
  assert.equal(formatElapsed(3725), '1:02:05');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(2048), '2.0 KB');
  assert.equal(formatSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(parseConfigUsername('Configuration values from /x\n- username: alice\n- auth_method: ACCESS_TOKEN'), 'alice');
  assert.equal(parseConfigUsername('- username: None'), null);
});

test('detectCredentials names the source and never reads contents', () => {
  const none = detectCredentials({ env: {}, home: '/h', platform: 'linux', isFile: () => false });
  assert.deepEqual(none, { found: false, source: null });
  const env = detectCredentials({ env: { KAGGLE_API_TOKEN: 'sekret-value' }, home: '/h', isFile: () => false });
  assert.deepEqual(env, { found: true, source: 'KAGGLE_API_TOKEN env' });
  const file = detectCredentials({ env: { KAGGLE_CONFIG_DIR: '/cfg' }, home: '/h', platform: 'linux', isFile: (f) => f === path.join('/h', '.kaggle', 'access_token') });
  assert.match(file.source, /access_token \(access token\)$/);
  const legacy = detectCredentials({ env: { KAGGLE_CONFIG_DIR: '/cfg' }, home: '/h', platform: 'linux', isFile: (f) => f === path.join('/cfg', 'kaggle.json') });
  assert.match(legacy.source, /kaggle\.json \(legacy API key\)$/);
});

test('waitForKernel reports each change once, prints an unknown status once and survives one failed check', async () => {
  const seq = [{ failed: 'network' }, { state: 'queued', known: true, label: 'QUEUED' }, { state: 'running', known: false, label: 'PAUSED' }, { state: 'running', known: false, label: 'PAUSED' }, { state: 'running', known: true, label: 'RUNNING' }, { state: 'complete', known: true, label: 'COMPLETE' }];
  const seen = [];
  const result = await waitForKernel('a/b', { timeoutMs: 60_000, getStatus: async () => seq.shift(), sleep: async () => {}, onChange: (st) => seen.push(st.label), env: {} });
  assert.equal(result.state, 'complete');
  assert.deepEqual(seen, ['QUEUED', 'PAUSED', 'RUNNING', 'COMPLETE']);
  await assert.rejects(waitForKernel('a/b', { timeoutMs: 60_000, getStatus: async () => ({ failed: 'auth' }), sleep: async () => {}, env: {} }), /3 status checks in a row failed; last: auth/);
  const stuck = await waitForKernel('a/b', { timeoutMs: 30, getStatus: async () => ({ state: 'running', known: true, label: 'RUNNING' }), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), env: { KAGGLE_RUN_POLL_MS: '5' } });
  assert.equal(stuck.state, 'timeout');
});

// ---------- end to end with a fake kaggle ----------

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const state = process.env.FAKE_STATE;
const mode = process.env.FAKE_MODE || 'ok';
fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify(args) + '\\n');
const out = (s) => process.stdout.write(s + '\\n');
const noauth = () => { out('Authentication required to call the Kaggle API.'); process.exit(1); };
const sequences = {
  ok: ['QUEUED', 'RUNNING', 'RUNNING', 'COMPLETE'], nolog: ['QUEUED', 'RUNNING', 'COMPLETE'],
  error: ['QUEUED', 'RUNNING', 'ERROR'], hang: ['RUNNING'], unknown: ['PAUSED', 'PAUSED', 'COMPLETE'],
};
const logEntries = () => {
  const lines = mode === 'error'
    ? ['epoch 1 loss=0.91', 'Traceback (most recent call last):', '  File "train.py", line 3, in <module>', 'ValueError: boom']
    : ['epoch 1 loss=0.91', 'epoch 2 loss=0.55', 'saved model.bin'];
  return JSON.stringify(lines.map((data, i) => ({ stream_name: 'stdout', time: i, data: data + '\\n' })));
};
const [cmd, sub] = args;
if (cmd === '--version') out('Kaggle CLI 2.2.5');
else if (cmd === 'config' && sub === 'view') { if (process.env.FAKE_NOAUTH) noauth(); out('Configuration values from /fake\\n- username: fakeuser\\n- auth_method: ACCESS_TOKEN'); }
else if (cmd === 'quota') { if (process.env.FAKE_NOAUTH) noauth(); out('GPU: 30.0 h per week, 12.5 h used\\nTPU: 20.0 h per week, 0 h used'); }
else if (cmd === 'kernels' && sub === 'push') {
  fs.writeFileSync(path.join(state, 'n'), '0');
  if (mode === 'pusherror') out('Kernel push error: Notebook not found');
  else out('Kernel version 4 successfully pushed.  Please check progress at https://www.kaggle.com/code/fakeuser/x');
} else if (cmd === 'kernels' && sub === 'status') {
  const n = Number(fs.readFileSync(path.join(state, 'n'), 'utf8'));
  fs.writeFileSync(path.join(state, 'n'), String(n + 1));
  const seq = sequences[mode] || sequences.ok;
  const word = seq[Math.min(n, seq.length - 1)];
  out(args[2] + ' has status "KernelWorkerStatus.' + word + '"');
  if (word === 'ERROR') out('Failure message: "Exception: boom"');
} else if (cmd === 'kernels' && sub === 'output') {
  const dir = args[args.indexOf('-p') + 1];
  fs.mkdirSync(path.join(dir, 'ckpt'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'model.bin'), Buffer.alloc(2048, 'x'));
  fs.writeFileSync(path.join(dir, 'ckpt', 'metrics.json'), '{"f1":0.7}');
  if (mode !== 'nolog') fs.writeFileSync(path.join(dir, args[2].split('/')[1] + '.log'), logEntries());
} else if (cmd === 'kernels' && sub === 'logs') out(logEntries());
else { process.stderr.write('fake kaggle: unsupported ' + args.join(' ') + '\\n'); process.exit(64); }
`;

const windows = process.platform === 'win32';
let root;
let fake;
const fresh = (name) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kaggle-run-test-')));
  fake = path.join(root, 'kaggle');
  fs.writeFileSync(fake, FAKE);
  fs.chmodSync(fake, 0o755);
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Runs the CLI in its own sandbox: empty HOME, fake kaggle, fast polling, no inherited KAGGLE_* variables. */
function cli(args, { name, env = {}, cwd } = {}) {
  const box = fresh(name);
  const state = fresh(`${name}-state`);
  const home = fresh(`${name}-home`);
  fs.writeFileSync(path.join(state, 'n'), '0');
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: cwd ?? box,
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, KAGGLE_CONFIG_DIR: path.join(home, 'cfg'), KAGGLE_BIN: fake, FAKE_STATE: state, KAGGLE_RUN_POLL_MS: '10', ...env },
  });
  const calls = fs.existsSync(path.join(state, 'calls.jsonl')) ? fs.readFileSync(path.join(state, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { ...result, box, home, calls };
}

function makeJob(name, extra = []) {
  const job = path.join(fresh(name), 'job');
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, 'train.py'), 'print("hi")\n');
  const init = cli(['init', job, '--code', 'train.py', '--owner', 'fakeuser', '--title', 'Demo Run', ...extra], { name: `${name}-init` });
  assert.equal(init.status, 0, init.stderr);
  return job;
}

test('doctor without credentials exits 1, names the next step and prints no secret', { skip: windows }, () => {
  const r = cli(['doctor'], { name: 'doctor-none' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /kaggle CLI: 2\.2\.5/);
  assert.match(r.stdout, /credentials: no/);
  assert.match(r.stderr, /next: ask the user to run: kaggle auth login/);
  assert.equal(r.calls.some((c) => c[0] === 'quota'), false);
});

test('doctor with credentials prints the source and the quota, never the token', { skip: windows }, () => {
  const viaEnv = cli(['doctor'], { name: 'doctor-env', env: { KAGGLE_API_TOKEN: 'SECRET-TOKEN-VALUE' } });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.match(viaEnv.stdout, /credentials: yes \(KAGGLE_API_TOKEN env\)/);
  assert.match(viaEnv.stdout, /GPU: 30\.0 h per week/);
  assert.equal((viaEnv.stdout + viaEnv.stderr).includes('SECRET-TOKEN-VALUE'), false);

  const home = fresh('doctor-file-home');
  fs.mkdirSync(path.join(home, '.kaggle'));
  fs.writeFileSync(path.join(home, '.kaggle', 'access_token'), 'SECRET-FILE-TOKEN');
  const viaFile = cli(['doctor', '--json'], { name: 'doctor-file', env: { HOME: home, USERPROFILE: home } });
  assert.equal(viaFile.status, 0, viaFile.stderr);
  assert.equal((viaFile.stdout + viaFile.stderr).includes('SECRET-FILE-TOKEN'), false);
  assert.equal(JSON.parse(viaFile.stdout).ok, true);
});

test('doctor rejects credentials the CLI refuses, and a missing CLI points at the install command', { skip: windows }, () => {
  const refused = cli(['doctor'], { name: 'doctor-refused', env: { KAGGLE_API_TOKEN: 'x', FAKE_NOAUTH: '1' } });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /next: ask the user to run: kaggle auth login/);
  const missing = cli(['doctor'], { name: 'doctor-missing', env: { KAGGLE_BIN: path.join(root, 'no-such-kaggle') } });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /kaggle CLI: not found/);
  assert.match(missing.stderr, /next: run: uv tool install kaggle --with six/);
});

test('init writes kernel-metadata.json and takes the owner from the signed-in CLI', { skip: windows }, () => {
  const dir = path.join(fresh('init-ok'), 'job');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'train.py'), 'print(1)\n');
  const r = cli(['init', dir, '--code', 'train.py', '--accelerator', 'NvidiaL4', '--dataset', 'bob/cats', '--competition', 'titanic', '--internet'], { name: 'init-ok-run' });
  assert.equal(r.status, 0, r.stderr);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'kernel-metadata.json'), 'utf8'));
  assert.equal(meta.id, 'fakeuser/train');
  assert.equal(meta.machine_shape, 'NvidiaL4');
  assert.equal(meta.enable_gpu, true);
  assert.equal(meta.enable_internet, true);
  assert.equal(meta.is_private, true);
  assert.deepEqual(meta.dataset_sources, ['bob/cats']);
  assert.ok(r.stdout.length < 300);
});

test('init refuses bad input with expected and arrived', { skip: windows }, () => {
  const dir = path.join(fresh('init-bad'), 'job');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'train.py'), 'print(1)\n');
  fs.writeFileSync(path.join(path.dirname(dir), 'outside.py'), 'print(2)\n');
  const bad = (args, pattern, name) => {
    const r = cli(['init', dir, '--owner', 'fakeuser', ...args], { name, cwd: path.dirname(dir) });
    assert.equal(r.status, 1, `${name}: ${r.stdout}`);
    assert.match(r.stderr, pattern, name);
    assert.equal(fs.existsSync(path.join(dir, 'kernel-metadata.json')), false, `${name} must not write`);
  };
  bad([], /--code: expected the script or notebook inside <dir>, arrived nothing/, 'no-code');
  bad(['--code', 'missing.py'], /--code: expected a file inside .*arrived "missing\.py"/, 'missing');
  bad(['--code', 'outside.py'], /expected a file inside .*copy it into/, 'outside');
  bad(['--code', 'train.py', '--title', 'abc'], /title: expected at least 5 characters, arrived "abc"/, 'short-title');
  bad(['--code', 'train.py', '--title', 'Valid Title', '--dataset', 'nodash'], /--dataset: expected owner\/slug, arrived "nodash"/, 'dataset');
  bad(['--code', 'train.py', '--cpu', '--accelerator', 'NvidiaTeslaT4'], /--cpu and --accelerator: expected one of them, arrived both/, 'both');
  bad(['--code', 'train.py', '--wat'], /Unknown option '--wat'/, 'unknown-option');
  const unknownAcc = cli(['init', dir, '--owner', 'fakeuser', '--code', 'train.py', '--accelerator', 'NvidiaH900'], { name: 'init-unknown-acc' });
  assert.equal(unknownAcc.status, 0);
  assert.match(unknownAcc.stderr, /warning: unknown accelerator "NvidiaH900"/);
  const again = cli(['init', dir, '--owner', 'fakeuser', '--code', 'train.py'], { name: 'init-again' });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /pass --force to overwrite/);
  const forced = cli(['init', dir, '--owner', 'fakeuser', '--code', 'train.py', '--force', '--cpu'], { name: 'init-force' });
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal('machine_shape' in JSON.parse(fs.readFileSync(path.join(dir, 'kernel-metadata.json'), 'utf8')), false);
});

test('init without --owner and without a login says what to do', { skip: windows }, () => {
  const dir = path.join(fresh('init-noauth'), 'job');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'train.py'), 'print(1)\n');
  const r = cli(['init', dir, '--code', 'train.py'], { name: 'init-noauth-run', env: { FAKE_NOAUTH: '1' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /owner: expected --owner or a signed-in kaggle CLI/);
  assert.match(r.stderr, /ask the user to run: kaggle auth login/);
});

test('run pushes, waits through queued, running and complete, then fetches', { skip: windows }, () => {
  const job = makeJob('run-ok');
  const r = cli(['run', job, '--accelerator', 'NvidiaTeslaT4', '--timeout-min', '1', '--out', 'results'], { name: 'run-ok-run' });
  assert.equal(r.status, 0, r.stderr);
  const stamps = [...r.stdout.matchAll(/^\[\d\d:\d\d\] (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(stamps, ['pushed fakeuser/demo-run (version 4)', 'queued', 'running', 'complete']);
  assert.match(r.stdout, /fetched fakeuser\/demo-run -> results \(3 files\)/);
  assert.match(r.stdout, /ckpt\/metrics\.json {2}10 B/);
  assert.match(r.stdout, /model\.bin {2}2\.0 KB/);
  assert.match(r.stdout, /log tail \(full log: demo-run\.log\):\n {2}epoch 1 loss=0\.91\n {2}epoch 2 loss=0\.55\n {2}saved model\.bin/);
  assert.ok(Buffer.byteLength(r.stdout) < 2048, `output ${Buffer.byteLength(r.stdout)} bytes`);
  const push = r.calls.find((c) => c[1] === 'push');
  assert.deepEqual(push.slice(2), ['-p', job, '-t', '60', '--accelerator', 'NvidiaTeslaT4']);
  const output = r.calls.find((c) => c[1] === 'output');
  assert.deepEqual(output.slice(2), ['fakeuser/demo-run', '-p', path.join(r.box, 'results'), '-o', '-q']);
  assert.ok(fs.existsSync(path.join(r.box, 'results', 'model.bin')));
});

test('run --json prints one object and uses ./kaggle-out/<slug>/ by default', { skip: windows }, () => {
  const job = makeJob('run-json');
  const r = cli(['run', job, '--json'], { name: 'run-json-run' });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'complete');
  assert.deepEqual(result.transitions.map((t) => t.status), ['pushed fakeuser/demo-run (version 4)', 'queued', 'running', 'complete']);
  assert.equal(result.outDir, path.join(r.box, 'kaggle-out', 'demo-run'));
  assert.equal(result.fileCount, 3);
  assert.deepEqual(result.logTail, ['epoch 1 loss=0.91', 'epoch 2 loss=0.55', 'saved model.bin']);
});

test('run ending in error exits 2 and shows the log tail', { skip: windows }, () => {
  const job = makeJob('run-error');
  const r = cli(['run', job], { name: 'run-error-run', env: { FAKE_MODE: 'error' } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /\] error: Exception: boom/);
  assert.match(r.stdout, /ValueError: boom/);
  assert.match(r.stdout, /Traceback \(most recent call last\)/);
});

test('run that outlives its timeout exits 3 and says the kernel keeps running', { skip: windows }, () => {
  const job = makeJob('run-timeout');
  const r = cli(['run', job, '--timeout-min', '0.004'], { name: 'run-timeout-run', env: { FAKE_MODE: 'hang' } });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /\] running/);
  assert.match(r.stderr, /timeout: fakeuser\/demo-run not finished after .* keeps running on Kaggle/);
  assert.equal(r.calls.some((c) => c[1] === 'output'), false);
});

test('run stops on a push error and on a missing or invalid metadata file', { skip: windows }, () => {
  const job = makeJob('run-pusherr');
  const pushed = cli(['run', job], { name: 'run-pusherr-run', env: { FAKE_MODE: 'pusherror' } });
  assert.equal(pushed.status, 1);
  assert.match(pushed.stderr, /kaggle kernels push exited 0: Kernel push error: Notebook not found/);
  assert.equal(pushed.calls.some((c) => c[1] === 'status'), false);
  const empty = fresh('run-empty');
  const none = cli(['run', empty], { name: 'run-nometa' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /kernel-metadata\.json: expected readable JSON/);
  fs.writeFileSync(path.join(empty, 'kernel-metadata.json'), JSON.stringify({ id: 'nope', code_file: 'a.py' }));
  const bad = cli(['run', empty], { name: 'run-badmeta' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /id: expected "owner\/slug", arrived "nope"/);
  const slow = cli(['run', job, '--timeout-min', '0'], { name: 'run-zero' });
  assert.match(slow.stderr, /--timeout-min: expected a number of minutes above 0/);
});

test('wait exits 0, 2 or 3 and an unknown status is printed once', { skip: windows }, () => {
  const ok = cli(['wait', 'fakeuser/demo-run'], { name: 'wait-ok' });
  assert.equal(ok.status, 0);
  assert.deepEqual([...ok.stdout.matchAll(/^\[\d\d:\d\d\] (.+)$/gm)].map((m) => m[1]), ['queued', 'running', 'complete']);
  const odd = cli(['wait', 'fakeuser/demo-run'], { name: 'wait-odd', env: { FAKE_MODE: 'unknown' } });
  assert.equal(odd.status, 0);
  assert.equal(odd.stdout.match(/not recognised, treated as running/g).length, 1);
  const error = cli(['wait', 'fakeuser/demo-run'], { name: 'wait-error', env: { FAKE_MODE: 'error' } });
  assert.equal(error.status, 2);
  const hang = cli(['wait', 'fakeuser/demo-run', '--timeout-min', '0.004'], { name: 'wait-hang', env: { FAKE_MODE: 'hang' } });
  assert.equal(hang.status, 3);
  const badRef = cli(['wait', 'no-slash'], { name: 'wait-badref' });
  assert.equal(badRef.status, 1);
  assert.match(badRef.stderr, /<owner\/slug>: expected a kernel like "alice\/my-run", arrived "no-slash"/);
});

test('fetch falls back to `kernels logs` when the output has no log file', { skip: windows }, () => {
  const r = cli(['fetch', 'fakeuser/demo-run', '--out', 'got'], { name: 'fetch-nolog', env: { FAKE_MODE: 'nolog' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fetched fakeuser\/demo-run -> got \(2 files\)/);
  assert.match(r.stdout, /log tail:\n {2}epoch 1 loss=0\.91/);
  assert.equal(r.calls.some((c) => c[1] === 'logs'), true);
});

test('no command and unknown commands exit 1 with the usage', { skip: windows }, () => {
  const none = cli([], { name: 'usage-none' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /command: expected one of doctor, init, run, wait, fetch/);
  const help = cli(['--help'], { name: 'usage-help' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: kaggle-run/);
});
