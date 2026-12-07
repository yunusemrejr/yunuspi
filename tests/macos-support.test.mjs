import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserCache, launcherKind, usesSessionLease, writePosixNodeShims } from '../scripts/install.mjs';
import { isolatedBrowserEnvironment } from '../agent/extensions/lib/browser-session.ts';
import { createComputerUseSession } from '../agent/extensions/lib/computer-use.ts';
import { installedLauncher, workerCommand } from '../desktop/launch.mjs';
import { SANDBOX_EXEC, resolvedRoots, seatbeltCommand, seatbeltProfile } from '../agent/extensions/lib/seatbelt-profile.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const guardUrl = pathToFileURL(path.join(root, 'agent/extensions/lib/self-mutation-guard.ts')).href;
const darwin = process.platform === 'darwin';

test('lock and launcher are chosen per platform: flock and the bash launcher only on Linux', () => {
  assert.deepEqual(['linux', 'darwin', 'win32', 'freebsd'].map(launcherKind), ['bash', 'node-shim', 'cmd', 'node-shim']);
  assert.deepEqual(['linux', 'darwin', 'win32', 'freebsd'].map(usesSessionLease), [false, true, true, true]);
});

test('the Playwright browser cache is ~/Library/Caches on macOS and ~/.cache (or XDG_CACHE_HOME) on Linux', () => {
  const cwd = process.cwd();
  assert.equal(browserCache({ HOME: '/Users/user', INIT_CWD: cwd }, 'darwin'), '/Users/user/Library/Caches/ms-playwright');
  assert.equal(browserCache({ HOME: '/Users/user', XDG_CACHE_HOME: '/elsewhere', INIT_CWD: cwd }, 'darwin'), '/Users/user/Library/Caches/ms-playwright');
  assert.equal(browserCache({ HOME: '/home/user', INIT_CWD: cwd }, 'linux'), '/home/user/.cache/ms-playwright');
  assert.equal(browserCache({ HOME: '/home/user', XDG_CACHE_HOME: '/x', INIT_CWD: cwd }, 'linux'), '/x/ms-playwright');
  assert.equal(browserCache({ HOME: '/Users/user', PLAYWRIGHT_BROWSERS_PATH: '0' }, 'darwin'), '0');
});

test('isolated browser sessions look for Chromium in ~/Library/Caches on macOS and keep the Linux cache elsewhere', () => {
  const source = { PATH: '/usr/bin', HOME: '/Users/user', XDG_CACHE_HOME: '/ignored', INIT_CWD: process.cwd() };
  const mac = isolatedBrowserEnvironment('/tmp/session', false, source, 'darwin');
  assert.equal(mac.PLAYWRIGHT_BROWSERS_PATH, '/Users/user/Library/Caches/ms-playwright');
  assert.equal(mac.HOME, '/tmp/session');
  if (process.platform === 'darwin') return;
  assert.equal(isolatedBrowserEnvironment('/tmp/session', false, source, 'linux').PLAYWRIGHT_BROWSERS_PATH, '/ignored/ms-playwright');
});

test('the macOS shim starts the Node launcher with the installed core, through a link, and finds Node again when the recorded one moved', { skip: process.platform === 'win32' }, t => {
  const agent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi shim ')));
  t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
  fs.mkdirSync(path.join(agent, 'scripts/lib'), { recursive: true });
  for (const name of ['pi-launch.mjs', 'lib/session-lease.mjs', 'lib/rust-core.mjs']) fs.copyFileSync(path.join(root, 'agent/scripts', name), path.join(agent, 'scripts', name));
  const core = path.join(agent, 'runtime/core/coding-agent/dist');
  fs.mkdirSync(core, { recursive: true });
  fs.writeFileSync(path.join(core, 'cli.js'), `console.log(JSON.stringify({ args: process.argv.slice(2), agent: process.env.PI_CODING_AGENT_DIR, core: process.env.YUNUSPI_CORE_ROOT, binary: process.env.PI_SUBAGENT_PI_BINARY, path: process.env.PATH.split(':')[0] }));`);
  fs.mkdirSync(path.join(agent, 'bin'));
  writePosixNodeShims(path.join(agent, 'bin'));
  assert.equal(fs.readlinkSync(path.join(agent, 'bin/pi')), 'yunuspi');
  const outside = path.join(agent, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(path.join(agent, 'bin/pi'), path.join(outside, 'yp'));
  const env = { ...process.env, NODE_COMPILE_CACHE: '' };
  delete env.PI_CODING_AGENT_DIR; delete env.YUNUSPI_CORE_ROOT; delete env.PI_SUBAGENT_PI_BINARY;
  for (const command of [path.join(agent, 'bin/yunuspi'), path.join(agent, 'bin/pi'), path.join(outside, 'yp')]) {
    const result = spawnSync(command, ['one two', '--x'], { encoding: 'utf8', env, cwd: outside });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      args: ['one two', '--x'], agent,
      core: path.join(agent, 'runtime/core/coding-agent'), binary: path.join(agent, 'bin/yunuspi'), path: path.join(agent, 'bin'),
    });
  }
  assert.ok(fs.readdirSync(path.join(agent, 'logs/harness-session.lease')).length === 0, 'the lease is released on exit');
  // A Node path with a quote, recorded then gone: the shim still quotes it and falls back to PATH.
  fs.mkdirSync(path.join(agent, 'bin2'));
  writePosixNodeShims(path.join(agent, 'bin2'), "/gone/it's/node");
  fs.cpSync(path.join(agent, 'bin2/yunuspi'), path.join(agent, 'bin/yunuspi'), { force: true });
  const fallback = spawnSync(path.join(agent, 'bin/yunuspi'), ['y'], { encoding: 'utf8', env: { ...env, PATH: `${path.dirname(process.execPath)}:${env.PATH}` } });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.deepEqual(JSON.parse(fallback.stdout).args, ['y']);
});

test('the Seatbelt profile denies writes, links and renames for the protected roots and their parents only', () => {
  const profile = seatbeltProfile(['/Users/user/.pi', '/Users/user/.agents/skills', '/Users/user/.pi']);
  assert.equal(profile, [
    '(version 1)',
    '(allow default)',
    '(deny file-write* (subpath "/Users/user/.agents/skills") (subpath "/Users/user/.pi"))',
    '(deny file-link (subpath "/Users/user/.agents/skills") (subpath "/Users/user/.pi"))',
    '(deny file-write-unlink (literal "/Users") (literal "/Users/user") (literal "/Users/user/.agents"))',
  ].join('\n'));
});

test('the Seatbelt profile escapes quotes and backslashes and refuses what it cannot state', () => {
  assert.match(seatbeltProfile(['/Users/user/a"b/c\\d']), /\(subpath "\/Users\/user\/a\\"b\/c\\\\d"\)/);
  assert.throws(() => seatbeltProfile(['/Users/user/a\nb']), /control characters/);
  assert.throws(() => seatbeltProfile(['relative/path']), /absolute paths/);
  assert.throws(() => seatbeltProfile(['/']), /filesystem root/);
  assert.throws(() => seatbeltProfile([]), /at least one protected root/);
});

test('the Seatbelt command runs the program inside the profile, resolves each root, and fails closed without sandbox-exec', () => {
  const realpath = value => value.replace(/^\/tmp/, '/private/tmp');
  assert.deepEqual(resolvedRoots(['/tmp/h', '/Users/user/.pi'], realpath).sort(), ['/Users/user/.pi', '/private/tmp/h', '/tmp/h']);
  const plain = seatbeltCommand(['/tmp/h'], 'git', ['status'], { exists: () => true, realpath });
  assert.equal(plain.command, SANDBOX_EXEC);
  assert.equal(plain.args[0], '-p');
  assert.match(plain.args[1], /\(subpath "\/private\/tmp\/h"\) \(subpath "\/tmp\/h"\)/);
  assert.deepEqual(plain.args.slice(2), ['/usr/bin/env', 'PI_HARNESS_MUTATION_DENIED=1', 'git', 'status']);
  const ready = seatbeltCommand(['/tmp/h'], 'git', ['status'], { exists: () => true, realpath, readyToken: 'a'.repeat(32) });
  assert.deepEqual(ready.args.slice(2, 4), ['/bin/sh', '-c']);
  assert.deepEqual(ready.args.slice(5), ['yunuspi-mount-ready', 'a'.repeat(32), '/usr/bin/env', 'PI_HARNESS_MUTATION_DENIED=1', 'git', 'status']);
  assert.throws(() => seatbeltCommand(['/tmp/h'], 'git', [], { exists: () => false }), /needs \/usr\/bin\/sandbox-exec, which was not found/);
});

test('guardedCommand on darwin refuses to run a command unguarded when Seatbelt is missing', { skip: darwin }, () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'yp-mac-guard-'));
  try {
    const env = { ...process.env };
    for (const name of ['PI_HARNESS_MUTATION_DENIED', 'PI_SUBAGENT_CHILD', 'NODE_TEST_CONTEXT']) delete env[name];
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
      `const g=await import(${JSON.stringify(guardUrl)});
       try { g.guardedCommand('echo', ['hi'], { platform: 'darwin' }); console.log('{}'); }
       catch (error) { console.log(JSON.stringify({ error: error.message })); }`], { cwd: project, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /sandbox-exec, which was not found/);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('macOS runtime: a guarded shell cannot write inside the protected root or move its parents but can work in a project', { skip: !darwin }, t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp-seatbelt-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const outer = path.join(base, 'outer'), harness = path.join(outer, 'harness'), project = path.join(base, 'project');
  fs.mkdirSync(harness, { recursive: true });
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(harness, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(outer, 'sibling.txt'), 'keep\n');
  const run = (script, cwd = project) => {
    const guarded = seatbeltCommand([harness], '/bin/sh', ['-c', script], { readyToken: 'b'.repeat(32) });
    const result = spawnSync(guarded.command, guarded.args, { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.ok(result.stdout.startsWith(`\x1e${'b'.repeat(32)}\n`), `admission token first, got ${JSON.stringify(result.stdout)} ${result.stderr}`);
    return { ...result, stdout: result.stdout.slice(34) };
  };
  const ok = script => { const result = run(script); assert.equal(result.status, 0, `${script}: ${result.stderr}`); return result; };
  const denied = script => { const result = run(script); assert.notEqual(result.status, 0, `${script} should have been refused`); assert.match(result.stderr, /not permitted|denied|read-only/i, script); };
  ok('echo built > out.txt && mkdir sub && echo x > sub/y && mv out.txt out2.txt && rm out2.txt');
  assert.equal(ok('echo $PI_HARNESS_MUTATION_DENIED').stdout, '1\n');
  assert.equal(ok(`cat ${JSON.stringify(path.join(harness, 'settings.json'))}`).stdout, '{}\n');
  denied(`echo hacked > ${JSON.stringify(path.join(harness, 'new.txt'))}`);
  denied(`echo hacked >> ${JSON.stringify(path.join(harness, 'settings.json'))}`);
  denied(`mkdir ${JSON.stringify(path.join(harness, 'sub'))}`);
  denied(`rm ${JSON.stringify(path.join(harness, 'settings.json'))}`);
  denied(`mv ${JSON.stringify(path.join(harness, 'settings.json'))} ${JSON.stringify(path.join(project, 'moved.json'))}`);
  denied(`chmod 777 ${JSON.stringify(path.join(harness, 'settings.json'))}`);
  denied(`ln ${JSON.stringify(path.join(harness, 'settings.json'))} ${JSON.stringify(path.join(project, 'alias.json'))}`);
  denied(`mv ${JSON.stringify(harness)} ${JSON.stringify(path.join(project, 'harness-moved'))}`);
  denied(`mv ${JSON.stringify(outer)} ${JSON.stringify(path.join(base, 'outer-moved'))}`);
  assert.equal(fs.readFileSync(path.join(harness, 'settings.json'), 'utf8'), '{}\n');
  assert.deepEqual(fs.readdirSync(harness), ['settings.json']);
  assert.ok(fs.existsSync(path.join(outer, 'sibling.txt')));
  assert.deepEqual(fs.readdirSync(project), ['sub']);
});

test('computer_use says plainly that it is Linux only when called on macOS', async () => {
  const result = await createComputerUseSession({ platform: 'darwin' }).execute({ action: 'status' });
  assert.equal(result.isError, true);
  assert.match(JSON.parse(result.content[0].text).error, /needs a Linux desktop .* not available on macOS/);
});

test('desktop session workers start through the Node launcher on macOS and the bash launcher only on Linux', () => {
  const args = ['/agent/runtime/core/coding-agent/dist/cli.js', '--mode', 'rpc'];
  const present = () => true;
  assert.deepEqual(workerCommand({ agentDir: '/Users/user/.pi/agent', node: '/opt/node', args, platform: 'darwin', exists: present }),
    { command: '/opt/node', args: ['/Users/user/.pi/agent/scripts/pi-launch.mjs', ...args] });
  assert.deepEqual(workerCommand({ agentDir: '/Users/user/.pi/agent', node: '/opt/node', args, platform: 'darwin', exists: () => false }), { command: '/opt/node', args });
  assert.equal(workerCommand({ agentDir: '/home/user/.pi/agent', node: '/opt/node', args, platform: 'linux', exists: present }).command, '/bin/bash');
  assert.equal(installedLauncher('/Users/user/.pi/agent', 'darwin'), '/Users/user/.pi/agent/bin/yunuspi');
});
