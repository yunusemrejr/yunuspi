import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import zlib from 'node:zlib';
import { stageUpdateFromGitHub } from '../core/coding-agent/src/core/updater.js';
import { shortPath } from '../core/coding-agent/src/modes/rpc/desktop-tool-line.js';
import { AgentWorker } from '../desktop/agent-worker.mjs';
import { createDiagnosticsLog } from '../desktop/diagnostics-log.mjs';
import { createModelChoices } from '../desktop/model-choices.mjs';
import { createUpstreamCatalog } from '../desktop/openrouter-upstreams.mjs';
import { SessionStore } from '../desktop/session-store.mjs';

const win = (...parts) => parts.join(path.win32.sep);

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-windows-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockBuiltin(t, module, key, fn) {
  const stub = t.mock.method(module, key, fn);
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
}

function windowsRename(t, names, permanent = false) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  const rename = fs.renameSync, attempts = new Map();
  mockBuiltin(t, fs, 'renameSync', (source, target) => {
    const name = path.basename(target);
    const count = (attempts.get(name) ?? 0) + 1;
    attempts.set(name, count);
    if (names.includes(name) && (permanent || count === 1)) {
      throw Object.assign(Error('File is in use'), { code: 'EPERM' });
    }
    return rename(source, target);
  });
  return attempts;
}

test('workspace saves and log rotations retry a Windows sharing violation', t => {
  const dir = temp(t);
  const attempts = windowsRename(t, ['workspace.json', 'diagnostics.log.1']);
  new SessionStore(dir).save();
  assert.equal(attempts.get('workspace.json'), 2);
  const log = createDiagnosticsLog(dir, { maxBytes: 10 });
  log.write('event', 'first entry');
  log.write('event', 'second entry');
  assert.equal(attempts.get('diagnostics.log.1'), 2);
  assert.match(fs.readFileSync(`${log.path}.1`, 'utf8'), /first entry/);
  assert.match(fs.readFileSync(log.path, 'utf8'), /second entry/);
});

for (const permanent of [false, true]) {
  test(`model and upstream writes ${permanent ? 'clean up after failed retries' : 'retry sharing violations'}`, async t => {
    const dir = temp(t);
    const names = ['model-choices-cache.json', 'models.json', 'openrouter-upstreams.json'];
    const [cacheFile, modelsJsonPath] = names.map(name => path.join(dir, name));
    const original = JSON.stringify({ marker: true });
    fs.writeFileSync(modelsJsonPath, original);
    const attempts = windowsRename(t, names, permanent);
    t.mock.method(Atomics, 'wait', () => 'timed-out');
    const choices = createModelChoices({
      prefs: {
        buildChoiceEntries: models => models,
        writeUpstreamPin: ({ writeModelsJson }) => { writeModelsJson({}); return {}; },
      },
      settings: async () => ({ getModelProviders: () => ({}), getOpenrouterUpstreams: () => ({}) }),
      listModels: async () => [], cacheFile, modelsJsonPath,
    });
    const catalog = createUpstreamCatalog({
      cacheDir: dir, fetchImpl: async () => Response.json({ data: { endpoints: [
        { tag: 'example/route', provider_name: 'Example', pricing: { prompt: '0.000001' } },
      ] } }),
    });
    await choices.choices({});
    const pin = choices.setUpstream({ modelId: 'example/model', upstream: null });
    if (permanent) await assert.rejects(pin, /File is in use/);
    else await pin;
    assert.deepEqual((await catalog.list('example/model')).upstreams, ['example']);
    for (const name of names) assert.ok(attempts.get(name) > 1, name);
    assert.deepEqual(fs.readdirSync(dir).sort(), permanent ? ['models.json'] : names.sort());
    assert.equal(fs.readFileSync(modelsJsonPath, 'utf8'), permanent ? original : '{}');
  });
}

test('desktop updater accepts external Node on either drive and hides its console', async () => {
  const main = fs.readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  const apply = main.slice(main.indexOf(`case 'apply_update':`), main.indexOf(`case 'chooseProject':`));
  const execs = [];
  const run = node => runInNewContext(`(async () => { switch ('apply_update') { ${apply} } })()`, {
    input: {}, updateApplying: false, quitting: false, quitReady: false, path: path.win32,
    process: { env: { YUNUSPI_NODE_BINARY: node }, versions: { electron: 'fixture' }, pid: 1 },
    agentDir: win('C:', 'agent'), root: win('C:', 'source'),
    checkUpdate: async () => ({ status: 'ok', available: true, latestCommit: 'a'.repeat(40), repo: 'owner/repo', branch: 'main' }),
    readInstalledVersion: () => ({ exists: true }), stageUpdateFromGitHub: async () => ({}),
    workers: new Map(), starting: new Map(), closeHistoryReaders: async () => {}, store: { flush() {} },
    writeDetachedUpdaterScript: () => win('C:', 'tmp', 'update.mjs'), pathToFileURL: () => ({ href: 'file:///fixture' }),
    execFileAsync: async (command, _args, options) => execs.push([command, options.windowsHide]),
    send() {}, app: { quit() {} },
  });
  const crossDrive = win('D:', 'node', 'node.exe'), sameDrive = win('C:', 'node', 'node.exe');
  await run(crossDrive);
  await run(sameDrive);
  await assert.rejects(run(win('C:', 'agent', 'node.exe')), /external Node.js executable is required/);
  await assert.rejects(run('node.exe'), /external Node.js executable is required/);
  assert.deepEqual(execs, [[crossDrive, true], [sameDrive, true]]);
});

function workerFixture(t) {
  const previous = process.env.SystemRoot;
  const systemRoot = process.env.SystemRoot = win('D:', 'Windows');
  t.after(() => { if (previous === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = previous; });
  const calls = [], killed = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 777, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => killed.push('fallback'),
  });
  const spawnProcess = (...args) => {
    if (args[0] === 'fixture') return child;
    const killer = Object.assign(new EventEmitter(), { unref() {} });
    calls.push({ args, killer });
    return killer;
  };
  const worker = new AgentWorker({ command: 'fixture', args: [], platform: 'win32', spawnProcess });
  t.after(() => child.emit('close', 0));
  return { worker, calls, killed, systemRoot };
}

test('taskkill runs from System32 and falls back on a failed exit or spawn', t => {
  const { worker, calls, killed, systemRoot } = workerFixture(t);
  worker.terminate('SIGTERM');
  assert.deepEqual(calls[0].args, [win(systemRoot, 'System32', 'taskkill.exe'), ['/PID', '777', '/T', '/F'], { stdio: 'ignore', windowsHide: true }]);
  calls[0].killer.emit('exit', 1);
  worker.terminate('SIGKILL');
  calls[1].killer.emit('error', Error('spawn failed'));
  worker.terminate('SIGKILL');
  calls[2].killer.emit('exit', 0);
  assert.equal(killed.length, 2);
});

test('worker stop has a deadline even when neither child nor taskkill exits', async t => {
  const { worker, calls } = workerFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = assert.rejects(worker.stop(), /session worker did not stop/);
  t.mock.timers.tick(14_000);
  assert.equal(calls.length, 2);
  await result;
});

test('tar probing, listing and extraction hide the Windows console', async t => {
  const dir = temp(t), commands = [], source = path.join(dir, 'source');
  mockBuiltin(t, childProcess, 'spawnSync', (command, [flag], options) => {
    commands.push([command, flag, options.windowsHide]);
    if (flag === '-xzf') {
      fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(source, 'core', 'coding-agent'), { recursive: true });
      fs.writeFileSync(path.join(source, 'package.json'), '{}');
      fs.writeFileSync(path.join(source, 'scripts', 'install.mjs'), '');
      fs.writeFileSync(path.join(source, 'core', 'coding-agent', 'package.json'), JSON.stringify({ name: '@yunuspi/coding-agent' }));
    }
    return { status: 0, stdout: 'source/package.json', stderr: '' };
  });
  const header = Buffer.alloc(512);
  header.write('source/package.json', 0, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write('00000000002\0', 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  const body = Buffer.alloc(512);
  body.write('{}', 0, 'utf8');
  const fixtureTarGz = zlib.gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
  const staged = await stageUpdateFromGitHub({ sha: 'a'.repeat(40), tmpDir: dir, fetchImpl: async () => new Response(fixtureTarGz) });
  assert.equal(staged.stagedSourceDir, source);
  assert.deepEqual(commands, [['tar', '--version', true], ['tar', '-tzf', true], ['tar', '-xzf', true]]);
});

test('tool targets shorten Windows paths without changing their separators', () => {
  assert.equal(shortPath(win('D:', 'a-very-long-directory-name', 'project', 'file.js'), 24), win('…', 'project', 'file.js'));
  assert.equal(shortPath('/a-very-long-directory-name/project/file.js', 24), '…/project/file.js');
  assert.equal(shortPath(win('C:', 'file.js')), win('C:', 'file.js'));
});
