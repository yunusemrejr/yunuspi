import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configureLauncher } from '../agent/scripts/pi-launch.mjs';

const scriptsSource = fileURLToPath(new URL('../agent/scripts/', import.meta.url));
const expectedMissing = 'YunusPi core is not built. Run npm ci --ignore-scripts and npm run build:core inside agent/runtime, or reinstall with --install-deps.';

function setup(t) {
  // The launcher reports the resolved folder; on macOS the temp folder sits behind a /var -> /private/var link.
  const agent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi launcher ')));
  t.after(() => fs.rmSync(agent, { recursive: true, force: true, maxRetries: 3 }));
  const scripts = path.join(agent, 'scripts');
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  for (const name of ['pi-launch.mjs', 'pi-launch.sh', 'lib/session-lease.mjs', 'lib/rust-core.mjs']) fs.copyFileSync(path.join(scriptsSource, name), path.join(scripts, name));
  const entry = path.join(agent, 'entry #.mjs');
  fs.writeFileSync(entry, `console.log(JSON.stringify({
    argv: process.argv, env: Object.fromEntries([
      'PI_CODING_AGENT_DIR', 'YUNUSPI_CORE_ROOT', 'PI_SUBAGENT_PI_BINARY', 'PATH', 'YUNUSPI_APPROVAL_MODE', 'NODE_COMPILE_CACHE',
    ].map(name => [name, process.env[name]])),
  }));`);
  const baseEnv = { ...process.env, PI_CODING_AGENT_DIR: agent, NODE_COMPILE_CACHE: '', YUNUSPI_APPROVAL_MODE: 'inherited' };
  delete baseEnv.NODE_OPTIONS;
  delete baseEnv.YUNUSPI_CORE_ROOT;
  delete baseEnv.PI_SUBAGENT_PI_BINARY;
  function run(args, { shell = false, entryPath = entry, env = baseEnv } = {}) {
    const launch = shell ? ['bash', [path.join(scripts, 'pi-launch.sh'), process.execPath, entryPath, ...args]]
      : [process.execPath, [path.join(scripts, 'pi-launch.mjs'), entryPath, ...args]];
    const result = spawnSync(...launch, { cwd: agent, encoding: 'utf8', env, timeout: 10_000 });
    assert.ifError(result.error);
    return result;
  }
  return { agent, scripts, entry, run, baseEnv };
}

function coreOutput(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Node launcher has Linux shell/shim argument and environment parity', { skip: process.platform !== 'linux' }, t => {
  const { agent, entry, run, baseEnv } = setup(t);
  const args = ['--interactive-approvals', 'update', '--models', 'argument with spaces'];
  // The installed shell shim sets these defaults before calling pi-launch.sh.
  const shellEnv = { ...baseEnv, YUNUSPI_CORE_ROOT: path.join(agent, 'runtime/core/coding-agent'),
    PI_SUBAGENT_PI_BINARY: path.join(agent, 'bin/yunuspi'), PATH: `${path.join(agent, 'bin')}:${baseEnv.PATH}` };
  const node = coreOutput(run(args));
  assert.deepEqual(node, coreOutput(run(args, { shell: true, env: shellEnv })));
  assert.deepEqual(node.argv, [process.execPath, entry, ...args.slice(1)]);
  assert.equal(node.env.YUNUSPI_APPROVAL_MODE, 'interactive');
  assert(!fs.existsSync(path.join(agent, 'cache')), 'explicit empty cache setting was not honored');
});

test('injected Windows defaults use the .cmd shim and the existing Path key', () => {
  const agent = String.raw`C:\Agent Home`;
  const env = { Path: String.raw`C:\Windows\System32` };
  configureLauncher(env, agent, 'win32');
  assert.deepEqual(env, { Path: String.raw`C:\Agent Home\bin;C:\Windows\System32`, PI_CODING_AGENT_DIR: agent,
    PI_SUBAGENT_PI_BINARY: String.raw`C:\Agent Home\bin\yunuspi.cmd`, YUNUSPI_CORE_ROOT: String.raw`C:\Agent Home\runtime\core\coding-agent` });
  const overrides = { PI_SUBAGENT_PI_BINARY: 'custom.cmd', YUNUSPI_CORE_ROOT: 'other' };
  configureLauncher(overrides, agent, 'win32');
  assert.equal(overrides.PI_SUBAGENT_PI_BINARY, 'custom.cmd');
  assert.equal(overrides.YUNUSPI_CORE_ROOT, 'other');
});

test('core updates and doctor dispatch before checking the entry and propagate exit codes', t => {
  const { scripts, run } = setup(t);
  fs.writeFileSync(path.join(scripts, 'core-update.mjs'), `console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 7;`);
  fs.writeFileSync(path.join(scripts, 'doctor.mjs'), `console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 9;`);
  for (const shell of process.platform === 'linux' ? [false, true] : [false]) {
    const options = { shell, entryPath: 'missing' };
    const update = run(['update', '--offline', '--source', 'source with spaces'], options);
    assert.equal(update.status, 7, update.stderr);
    assert.deepEqual(JSON.parse(update.stdout), ['--offline', '--source', 'source with spaces']);
    for (const flags of [['--check', '--json'], ['--json', '--latest']]) {
      for (const prefix of [[], ['--unattended']]) {
        const result = run([...prefix, 'update', ...flags], options);
        assert.equal(result.status, 7, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), flags);
      }
    }
    for (const flag of ['--models', '--extensions']) {
      assert.deepEqual(coreOutput(run(['update', flag], { shell })).argv.slice(2), ['update', flag]);
    }
    const doctor = run(['doctor', 'argument with spaces'], options);
    assert.equal(doctor.status, 9, doctor.stderr);
    assert.deepEqual(JSON.parse(doctor.stdout), ['argument with spaces']);
  }
});

test('approval modes override inherited policy and consume only the first flag', t => {
  const { run } = setup(t);
  for (const [flag, mode] of [['--unattended', 'unattended'], ['--interactive-approvals', 'interactive']]) {
    const result = coreOutput(run([flag, 'prompt', '--unattended']));
    assert.equal(result.env.YUNUSPI_APPROVAL_MODE, mode);
    assert.deepEqual(result.argv.slice(2), ['prompt', '--unattended']);
  }
  assert.equal(coreOutput(run(['prompt'])).env.YUNUSPI_APPROVAL_MODE, 'inherited');
});

test('missing entry and missing doctor have actionable errors', t => {
  const { run } = setup(t);
  for (const shell of process.platform === 'linux' ? [false, true] : [false]) {
    const missing = run([], { shell, entryPath: '' });
    assert.equal(missing.status, 1);
    assert.equal(missing.stderr.trim(), expectedMissing);
    const doctor = run(['doctor'], { shell });
    assert.equal(doctor.status, 1);
    assert.equal(doctor.stderr.trim(), 'doctor is not installed');
  }
});

test('unset cache and agent directory use launcher defaults', t => {
  const { agent, run, baseEnv } = setup(t);
  const env = { ...baseEnv };
  delete env.PI_CODING_AGENT_DIR;
  delete env.NODE_COMPILE_CACHE;
  assert.equal(coreOutput(run([], { env })).env.PI_CODING_AGENT_DIR, agent);
  assert(fs.statSync(path.join(agent, 'cache', 'node-compile-cache')).isDirectory());
  assert.deepEqual(fs.readdirSync(path.join(agent, 'logs', 'harness-session.lease')), []);
});
