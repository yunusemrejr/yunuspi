#!/usr/bin/env node
// One small catalogue for routine checks; the full suite is discovered, never curated.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createDistributionTempRoot } from '../agent/scripts/publish-public.mjs';

const root = path.resolve(import.meta.dirname, '..');
const runDeadlineMs = 15 * 60_000;
export const QUICK_TESTS = [
  'command-dispatch', 'core-robustness', 'preflight-stop-cancellation', 'provider-gate', 'provider-health-admission', 'provider-health-stall',
  'quality-review', 'project-vector-memory', 'memory-embedding-coverage', 'jev-client',
  'stream-lifecycle', 'rpc-client-lifecycle', 'guarded-process',
  'needle-embedding-cache', 'memory-guard', 'creative-evidence', 'creative-qa',
  'ui-doctrine', 'goal-state', 'completion-gate', 'motion-routing-sdk',
  'source-integrity', 'sync-versions', 'test-pipeline', 'check-gate',
].map(name => `tests/${name}.test.mjs`);

// --quick is the short catalogue plus the changed tests; without it every test runs.
export function testPlan({ files, changed = [], quick = false }) {
  const full = !quick;
  const selected = full ? files : [...new Set([...QUICK_TESTS, ...changed.filter(file => files.includes(file))])].sort();
  for (const file of selected) if (!files.includes(file)) throw Error(`Missing registered test: ${file}`);
  if (!selected.length) throw Error('No tests selected');
  return { full, selected };
}

/** Split files into `count` shards balanced by file size (a stable proxy for run time). */
export function shardFiles(selected, index, count, sizeOf = file => fs.statSync(path.join(root, file)).size) {
  if (!Number.isInteger(count) || count < 1 || count > 32 || !Number.isInteger(index) || index < 1 || index > count) throw Error('--shard expects i/n with 1 <= i <= n <= 32');
  const bins = Array.from({ length: count }, () => ({ load: 0, files: [] }));
  for (const file of [...selected].sort((a, b) => sizeOf(b) - sizeOf(a) || a.localeCompare(b))) {
    const bin = bins.reduce((lightest, candidate) => candidate.load < lightest.load ? candidate : lightest);
    bin.files.push(file);
    bin.load += sizeOf(file);
  }
  return bins[index - 1].files.sort();
}

/** Local machines run as many files at once as they can carry; CI runners stay at their own small core count.
 *  PI_PUBLIC_TEST_CONCURRENCY (1-16) always wins. */
export function testConcurrency(value, cores = os.availableParallelism(), ci = Boolean(process.env.CI)) {
  if (value === undefined) return Math.max(1, Math.min(ci ? 4 : 8, ci ? cores : cores - 2));
  if (!/^(?:[1-9]|1[0-6])$/.test(value)) throw Error('PI_PUBLIC_TEST_CONCURRENCY must be 1-16 (default: 8 locally, 4 on CI, never more than the core count)');
  return Number(value);
}

function runNativeTests(args, env) {
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', env, detached: group });
    let interrupted, timedOut = false, spawnError, escalation;
    const signalRun = signal => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    const interrupt = signal => {
      if (interrupted) { signalRun('SIGKILL'); return; }
      interrupted = signal;
      signalRun(signal);
      escalation = setTimeout(() => signalRun('SIGKILL'), 1000);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, interrupt);
    const deadline = setTimeout(() => {
      timedOut = true;
      signalRun('SIGKILL');
    }, runDeadlineMs);
    child.once('error', error => { spawnError = error; });
    child.once('close', (status, signal) => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      // The native runner can exit while a test's subprocess still runs.
      if (group) signalRun('SIGKILL');
      for (const name of signals) process.removeListener(name, interrupt);
      const exitSignal = interrupted ?? signal;
      if (spawnError) reject(spawnError);
      else if (timedOut) reject(new Error(`Test run timed out after ${runDeadlineMs}ms.`));
      else resolve(exitSignal ? 128 + os.constants.signals[exitSignal] : status ?? 1);
    });
  });
}

async function main(args) {
  let quick = false, list = false, base, shard;
  const explicit = [], native = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--quick') quick = true;
    else if (arg === '--list') list = true;
    else if (arg === '--base') base = args[++i] ?? '';
    else if (arg === '--shard') shard = /^(\d+)\/(\d+)$/.exec(args[++i] ?? '')?.slice(1).map(Number) ?? [0, 0];
    else if (/^tests\/[^/]+\.test\.mjs$/.test(arg)) explicit.push(arg);
    else if (/^--test-(?:name-pattern|skip-pattern|reporter|reporter-destination|timeout)(?:=|$)/.test(arg)) {
      const flag = arg.split('=')[0], value = arg.includes('=') ? arg.slice(flag.length + 1) : args[++i];
      if (!value || value.startsWith('--')) throw Error(`Missing value for ${flag}`);
      native.push(`${flag}=${value}`);
    } else if (['--test-only', '--experimental-test-coverage'].includes(arg)) native.push(arg);
    else throw Error(`Unknown test argument: ${arg}`);
  }
  const files = fs.readdirSync(path.join(root, 'tests')).filter(name => name.endsWith('.test.mjs')).map(name => `tests/${name}`).sort();
  let changed = [];
  if (base !== undefined && /^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base)) {
    try { changed = execFileSync('git', ['diff', '--name-only', '-z', base, 'HEAD', '--'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean); }
    catch { /* Unknown history: the short catalogue alone. */ }
  }
  const plan = testPlan({ files, changed, quick });
  if (explicit.length) {
    for (const file of explicit) if (!files.includes(file)) throw Error(`Unknown test: ${file}`);
    plan.selected = [...new Set(quick ? [...plan.selected, ...explicit] : explicit)].sort();
    if (!quick) plan.full = false;
  }
  if (shard) plan.selected = shardFiles(plan.selected, ...shard);
  if (list) { console.log(plan.selected.join('\n')); return; }
  const concurrency = testConcurrency(process.env.PI_PUBLIC_TEST_CONCURRENCY);
  const tempRoot = createDistributionTempRoot();
  try {
    console.log(`Running ${plan.selected.length} test files (${explicit.length && !quick ? 'focused' : plan.full ? 'full' : 'quick'}${shard ? `, shard ${shard.join('/')}` : ''}, concurrency ${concurrency})`);
    // On GitHub Actions a failed test also becomes an annotation, readable without log access.
    const reporter = path.join(root, 'scripts/ci-failure-reporter.mjs');
    const reporters = process.env.GITHUB_ACTIONS === 'true' && fs.existsSync(reporter) && !native.some(arg => arg.startsWith('--test-reporter'))
      ? ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${reporter}`, '--test-reporter-destination=stdout'] : [];
    // Real LibreOffice conversions take 10-20 s each and CI never installs it, so they are opt-in here
    // (PI_TEST_OFFICE=1). The compile cache lets the several hundred test processes share compiled modules.
    const compileCache = process.env.NODE_COMPILE_CACHE ?? (fs.existsSync(path.join(root, 'node_modules')) ? path.join(root, 'node_modules', '.cache', 'yunuspi-tests') : undefined);
    process.exitCode = await runNativeTests(
      ['--test', '--test-timeout=120000', `--test-concurrency=${concurrency}`, ...reporters, ...native, ...plan.selected],
      {
        ...process.env, NODE_TEST_CONTEXT: undefined, PI_NEEDLE_DISK_CACHE: 'off', TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot,
        // Wording that depends on the machine's yunskills launcher is tested with an explicit YUNSKILLS_BIN; every other test sees the machine without it.
        YUNSKILLS_BIN: process.env.YUNSKILLS_BIN ?? path.join(tempRoot, 'no-yunskills'),
        ...(process.env.PI_TEST_OFFICE === '1' ? {} : { YUNUSPI_SKIP_OFFICE_RENDER: process.env.YUNUSPI_SKIP_OFFICE_RENDER ?? '1' }),
        ...(compileCache ? { NODE_COMPILE_CACHE: compileCache } : {}),
      },
    );
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
