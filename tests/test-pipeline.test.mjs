import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'yaml';
import { QUICK_TESTS, shardFiles, testConcurrency, testPlan } from '../scripts/test.mjs';
import { annotation } from '../scripts/ci-failure-reporter.mjs';

const root = path.resolve(import.meta.dirname, '..');
const files = fs.readdirSync(path.join(root, 'tests')).filter(name => name.endsWith('.test.mjs')).map(name => `tests/${name}`).sort();
const plan = options => testPlan({ files, quick: true, ...options });

test('routine checks are bounded, prerequisite-free, and include every changed or newly added test', () => {
  const fresh = 'tests/new-feature.test.mjs';
  const result = plan({ files: [...files, fresh], changed: [fresh, 'tests/goal-state.test.mjs', 'docs/INSTALL.md'] });
  assert.equal(result.full, false);
  assert.deepEqual(result.selected, [...new Set([...QUICK_TESTS, fresh])].sort());
  assert.ok(result.selected.length < files.length / 8);
  assert.equal(plan({ changed: ['tests/deleted.test.mjs'] }).selected.includes('tests/deleted.test.mjs'), false);
});

test('only a run without --quick selects every test, whatever changed', () => {
  for (const changed of ['core/agent/src/index.js', 'package.json', '.github/workflows/public-safety.yml', 'scripts/test.mjs']) assert.equal(plan({ changed: [changed] }).full, false, changed);
  assert.deepEqual(plan({ quick: false }), { full: true, selected: files });
  assert.throws(() => plan({ files: [] }), /Missing registered test/);
});

test('test concurrency cannot silently turn a typo into unbounded process spawning', () => {
  assert.equal(testConcurrency(undefined, 64, true), 4, 'CI runners stay at four');
  assert.equal(testConcurrency(undefined, 1, true), 1);
  assert.equal(testConcurrency(undefined, 64, false), 8, 'a local machine is capped at eight');
  assert.equal(testConcurrency(undefined, 12, false), 8);
  assert.equal(testConcurrency(undefined, 6, false), 4, 'two cores stay free for the machine');
  assert.equal(testConcurrency(undefined, 1, false), 1);
  assert.equal(testConcurrency('2'), 2);
  for (const value of ['0', '99', '-1', '2oops', '']) assert.throws(() => testConcurrency(value), /CONCURRENCY/);
});

test('the test CLI rejects unknown tests and keeps to the short catalogue for unavailable Git history', () => {
  const run = args => spawnSync(process.execPath, [path.join(root, 'scripts/test.mjs'), ...args], { cwd: root, encoding: 'utf8', timeout: 10000 });
  const selected = run(['--quick', '--base', '0'.repeat(40), '--list']);
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(selected.stdout.trim().split('\n'), [...QUICK_TESTS].sort());
  assert.equal(run(['tests/absent.test.mjs', '--list']).status, 1);
  assert.equal(run(['--test-concurrency=999', '--list']).status, 1);
});

test('syntax checks fail visibly when the runtime parser is unavailable', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'syntax-dependency-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'scripts'));
  fs.cpSync(path.join(root, 'scripts/check-syntax.mjs'), path.join(fixture, 'scripts/check-syntax.mjs'));
  fs.writeFileSync(path.join(fixture, 'probe.ts'), 'export const valid = true;');
  const checked = spawnSync(process.execPath, [path.join(fixture, 'scripts/check-syntax.mjs'), 'probe.ts'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(checked.status, 1);
  assert.match(checked.stderr, /jiti is not installed/);
  assert.doesNotMatch(checked.stdout, /parse\.|skipped/);
});

function runnerFixture(t, source) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'test-cli-fixture-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  for (const file of ['scripts/test.mjs', 'agent/scripts/publish-public.mjs']) {
    fs.mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
    fs.cpSync(path.join(root, file), path.join(fixture, file));
  }
  fs.mkdirSync(path.join(fixture, 'tests'));
  fs.writeFileSync(path.join(fixture, 'tests/fixture.test.mjs'), source);
  return fixture;
}

test('failed tests reach the shell and disposable fixture roots are cleaned on failure', t => {
  const fixture = runnerFixture(t, `import test from 'node:test';import os from 'node:os';console.log('FIXTURE_TEMP='+os.tmpdir());test('fails',()=>{throw Error('expected fixture failure');});`);
  const result = spawnSync(process.execPath, [path.join(fixture, 'scripts/test.mjs')], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /expected fixture failure/);
  const tempRoot = /FIXTURE_TEMP=([^\r\n]+)/.exec(result.stdout)?.[1];
  assert.ok(tempRoot);
  assert.equal(fs.existsSync(tempRoot), false, 'failure must not leave a fixture directory behind');
});

test('a targeted SIGTERM reaps test descendants and the disposable test root', { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
  const grandchild = `
    const fs = require('node:fs'), os = require('node:os');
    const file = process.env.YUNUSPI_TEST_FIXTURE_READY;
    process.on('SIGTERM', () => {});
    fs.writeFileSync(file + '.tmp', JSON.stringify({ testPid: process.ppid, workerPid: process.pid, tempRoot: os.tmpdir() }));
    fs.renameSync(file + '.tmp', file);
    setTimeout(() => {}, 14000);
  `;
  const fixture = runnerFixture(t, `
    import test from 'node:test';
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    test('runs a nested job', async () => {
      await once(spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }), 'close');
    });
  `);
  const ready = path.join(fixture, 'ready.json');
  const launcher = spawn(process.execPath, [path.join(fixture, 'scripts/test.mjs')], {
    cwd: fixture, stdio: 'ignore', env: { ...process.env, YUNUSPI_TEST_FIXTURE_READY: ready },
  });
  const closed = once(launcher, 'close');
  const processIsAlive = pid => {
    try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)[0] !== 'Z'; }
    catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
  };
  let job;
  t.after(() => {
    launcher.kill('SIGKILL');
    if (!job) return;
    for (const pid of [job.workerPid, job.testPid]) {
      if (!processIsAlive(pid)) continue;
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    fs.rmSync(job.tempRoot, { recursive: true, force: true });
  });
  const limit = Date.now() + 10000;
  while (!fs.existsSync(ready) && Date.now() < limit && launcher.exitCode === null) await delay(20);
  assert.ok(fs.existsSync(ready), 'nested test job started');
  job = JSON.parse(fs.readFileSync(ready, 'utf8'));
  assert.ok(processIsAlive(job.workerPid));
  assert.ok(fs.existsSync(job.tempRoot));
  launcher.kill('SIGTERM');
  assert.deepEqual(await closed, [143, null]);
  const reapLimit = Date.now() + 1000;
  while ((processIsAlive(job.workerPid) || processIsAlive(job.testPid)) && Date.now() < reapLimit) await delay(20);
  assert.equal(processIsAlive(job.workerPid), false, 'nested job that ignores SIGTERM is gone');
  assert.equal(processIsAlive(job.testPid), false, 'test process is gone');
  assert.equal(fs.existsSync(job.tempRoot), false, 'interruption removes the disposable test root');
});

test('shards partition the selected tests exactly once and stay balanced by size', () => {
  const sizes = new Map(files.map((file, index) => [file, 100 + (index * 37) % 900]));
  const sizeOf = file => sizes.get(file);
  const parts = [1, 2, 3, 4].map(index => shardFiles(files, index, 4, sizeOf));
  assert.deepEqual(parts.flat().sort(), files);
  const loads = parts.map(part => part.reduce((sum, file) => sum + sizeOf(file), 0));
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 1000, `unbalanced shards: ${loads}`);
  for (const bad of [[0, 4], [5, 4], [1, 0], [1, 33], [1.5, 4]]) assert.throws(() => shardFiles(files, ...bad, sizeOf), /--shard/);
});

test('a push runs only the quick checks; the complete suite runs as shards weekly or on demand', () => {
  const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/public-safety.yml'), 'utf8'));
  assert.ok(workflow.on.schedule.length);
  assert.ok('workflow_dispatch' in workflow.on);
  assert.equal(workflow.on.push.tags, undefined, 'no tag starts a workflow');
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['minimum-node', 'shard']);
  assert.equal(workflow.jobs.shard.needs, undefined);
  assert.match(workflow.jobs.shard.if, /'schedule'.*'workflow_dispatch'/);
  assert.doesNotMatch(workflow.jobs.shard.if, /push|pull_request/);
  const count = workflow.jobs.shard.strategy.matrix.index.length;
  assert.ok(count >= 4 && workflow.jobs.shard.strategy['fail-fast'] === false);
  assert.match(workflow.jobs.shard.steps.map(step => step.run ?? '').join('\n'), new RegExp(`scripts/test\\.mjs --shard \\$\\{\\{ matrix.index \\}\\}/${count}`));
  const quick = workflow.jobs['minimum-node'].steps.map(step => step.run ?? '').join('\n');
  assert.match(quick, /scripts\/test\.mjs --quick --base/);
  assert.match(quick, /generate-capabilities-doc\.mjs.*--check/);
  assert.match(quick, /check-syntax\.mjs/);
  assert.doesNotMatch(quick, /apt-get|playwright install/);
  assert.match(workflow.concurrency.group, /github.event_name/);
});

test('CI check pipelines retain failing exit codes and publish failure tails', () => {
  for (const file of ['public-safety.yml', 'public-parallel.yml', 'linux.yml', 'desktop.yml']) {
    const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8'));
    assert.match(workflow.concurrency.group, /github\.workflow.*github\.event_name.*github\.ref/);
    assert.equal(workflow.concurrency['cancel-in-progress'], true);
    for (const job of Object.values(workflow.jobs)) {
      assert.ok(job['timeout-minutes'] >= 5);
      for (const step of job.steps.filter(step => /\| tee /.test(step.run ?? ''))) {
        assert.equal(step.shell, 'bash');
        assert.ok(step.id);
        assert.ok(job.steps.some(next => next.if?.includes(`steps.${step.id}.outcome == 'failure'`) && next.run?.includes('scripts/ci-failure-tail.mjs')), `${file}: ${step.id}`);
      }
    }
  }
  const desktop = parse(fs.readFileSync(path.join(root, '.github/workflows/desktop.yml'), 'utf8')).jobs.desktop.steps;
  const electron = desktop.find(step => step.with?.path === '~/.cache/electron');
  assert.match(electron.with.key, /runner\.os.*runner\.arch.*electron-version\.outputs\.version/);
  assert.doesNotMatch(electron.with.key, /hashFiles/, 'the Electron download depends on its version only');
});

test('a failed test becomes one escaped GitHub annotation naming its file', () => {
  const line = annotation({ name: 'handles: odd, names\n100%', file: path.join(root, 'tests/x.test.mjs'), details: { error: { cause: { message: 'expected 1, got 2\nstack' } } } }, root);
  assert.equal(line, '::error file=tests/x.test.mjs,title=handles%3A odd%2C names%0A100%25::expected 1%2C got 2\n');
});

test('a crashed child annotates its error line, not the Node source location printed before it', () => {
  const crash = 'node:internal/fs/cp/cp-sync:138\n    throw new ERR_FS_CP_EEXIST({\n    ^\n\nError [ERR_FS_CP_EEXIST]: Target already exists: cp returned EEXIST (/tmp/x/stage/a.txt already exists)\n    at checkPathsSync';
  const line = annotation({ name: 'installs', file: path.join(root, 'tests/x.test.mjs'), details: { error: { message: crash } } }, root);
  assert.match(line, /::Error \[ERR_FS_CP_EEXIST\]%3A Target already exists/);
  assert.doesNotMatch(line, /cp-sync/);
  assert.equal(annotation({ name: 'plain', details: { error: { message: 'expected 1, got 2' } } }, root), '::error title=plain::expected 1%2C got 2\n');
});

test('installer jobs require native builds on each architecture and reserve fresh builds for manual and weekly runs', () => {
  const read = file => parse(fs.readFileSync(path.join(root, '.github', file), 'utf8'));
  for (const [file, job] of [['linux', 'linux-install-smoke'], ['macos', 'macos'], ['windows', 'windows']]) {
    const workflow = read(`workflows/${file}.yml`);
    const { steps, strategy } = workflow.jobs[job];
    assert.deepEqual(strategy.matrix.include.map(row => row.arch).sort(), ['arm64', 'x64']);
    assert.ok(workflow.on.schedule.length && Object.hasOwn(workflow.on, 'workflow_dispatch'));
    const cache = steps.findIndex(step => step.uses === './.github/actions/installer-cache');
    const smoke = steps.findIndex(step => step.run?.includes('node scripts/install-smoke.mjs'));
    assert.ok(cache >= 0 && smoke > cache);
    assert.equal(steps[smoke].env.YUNUSPI_SMOKE_REQUIRE_RUST, '1');
  }
  const steps = read('actions/installer-cache/action.yml').runs.steps;
  const native = steps.find(step => step.id === 'native');
  assert.match(native.with.key, /runner.os.*runner.arch.*digest/);
  assert.equal(native.with['restore-keys'], undefined);
  const reuse = steps.find(step => step.run?.includes('YUNUSPI_SMOKE_REUSE_RUST=1'));
  assert.match(reuse.if, /cache-hit == 'true'/);
  assert.match(reuse.if, /'push'.*'pull_request'/);
  assert.doesNotMatch(reuse.if, /schedule|workflow_dispatch/);
});

test('native cache tracks embedded JS and assets, with conservative fallback for dynamic inputs', async () => {
  const { embeddedInputs } = await import('../scripts/ci-native-inputs.mjs');
  const files = ['core-rs/example/src/lib.rs'];
  const inputs = embeddedInputs(files, () => `
    include_str!("prompts/local.txt");
    include_str!(
      "../../../core/example/prompt.js"
    );
    include_bytes!("../../../core/example/data.bin");
  `);
  assert.deepEqual(inputs, ['core/example/data.bin', 'core/example/prompt.js']);
  assert.equal(embeddedInputs(files, () => 'include_str!(concat!("a", "b"))'), null);
  assert.equal(embeddedInputs(['core-rs/example/build.rs'], () => ''), null);
});

test('native digest invalidates on compiler, embedded and uncertain inputs but not unrelated UI edits', async t => {
  const { nativeDigest } = await import('../scripts/ci-native-inputs.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-inputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const digest = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
    return nativeDigest(dir, 'compiler');
  };
  git('init', '-q');
  for (const file of ['scripts/ci-native-inputs.mjs', 'scripts/install.mjs', '.github/actions/installer-cache/action.yml', 'asset.txt']) write(file, 'sample');
  write('core-rs/lib.rs', 'include_str!("../asset.txt");');
  const original = digest();
  assert.notEqual(nativeDigest(dir, 'new compiler'), original);
  write('ui.js', 'ui');
  assert.equal(digest(), original);
  write('asset.txt', 'new asset');
  assert.notEqual(digest(), original);
  for (const code of ['include_str! /* comment */ ("../asset.txt");', '// include_str!("../absent");']) {
    write('core-rs/lib.rs', code);
    const fallback = digest();
    write('ui.js', code);
    assert.notEqual(digest(), fallback);
  }
});
