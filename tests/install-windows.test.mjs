import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browserCache, buildRustCore, DEFAULT_CORE, installModuleLinks, readManagedFiles, receiptKey, renameForInstall, repairWorkspaceLinks, rustupHint, userCacheRoot, writeWindowsShims } from '../scripts/install.mjs';
import { chooseCore, defaultCoreFile, rustCoreBinary } from '../agent/scripts/lib/rust-core.mjs';
import { runNpm } from '../scripts/lib/npm.mjs';

test('writes identical CRLF shims and doubles percent in the Node path', t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi shim test '));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  writeWindowsShims(bin, String.raw`C:\Program Files\Node %test%\node.exe`);
  const command = String.raw`"C:\Program Files\Node %%test%%\node.exe" "%~dp0..\scripts\pi-launch.mjs" "%~dp0..\runtime\core\coding-agent\dist\cli.js" %*`;
  assert.deepEqual(fs.readdirSync(bin).sort(), ['pi.cmd', 'yunuspi.cmd']);
  const crlf = String.fromCharCode(13, 10);
  for (const name of ['pi.cmd', 'yunuspi.cmd']) assert.equal(fs.readFileSync(path.join(bin, name), 'utf8'), ['@echo off', command, ''].join(crlf));
});

test('normalizes native receipt paths and reads portable receipts on either platform', () => {
  const error = 'Invalid inventory', hash = 'a'.repeat(64);
  const native = String.raw`extensions\nested\file.ts`, portable = 'extensions/nested/file.ts';
  const win = { platform: 'win32' };
  assert.equal(receiptKey(native, win.platform), portable);
  const fromWindows = readManagedFiles({ [native]: hash }, error, win);
  assert.deepEqual(fromWindows, readManagedFiles({ [portable]: hash }, error, win));
  assert.equal(readManagedFiles(fromWindows, error, { platform: 'linux' })[portable], hash);
  assert.throws(() => readManagedFiles({ [native]: hash, [portable]: hash }, error, win), /Invalid inventory/);
  for (const key of [String.raw`..\escape`, String.raw`C:\escape`, String.raw`\\server\share`, 'extensions/file:stream']) {
    assert.throws(() => readManagedFiles({ [key]: hash }, error, win), /Invalid inventory/);
  }
});

test('chooses npm CLI, cmd fallback, or direct spawn without moving cwd into argv', () => {
  const execPath = String.raw`C:\Program Files\Node\node.exe`, cwd = String.raw`D:\Target with spaces\runtime`;
  const cli = String.raw`C:\Program Files\Node\node_modules\npm\bin\npm-cli.js`;
  const args = ['run', 'build:core'];
  const options = { platform: 'win32', execPath, spawn: (...args) => args, cwd };
  assert.deepEqual(runNpm(args, { ...options, exists: file => { assert.equal(file, cli); return true; } }), [execPath, [cli, ...args], { cwd }]);
  assert.deepEqual(runNpm(args, { ...options, exists: () => false }), ['cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...args], { cwd }]);
  assert.throws(() => runNpm(['run', 'one&two'], { ...options, exists: () => false }), /shell-safe/);
  assert.deepEqual(runNpm(args, { ...options, platform: 'linux' }), ['npm', args, { cwd }]);
});

test('uses the harness Playwright cache and handles Windows environment casing', () => {
  const base = path.win32.join('D:/', 'Local App Data');
  assert.equal(browserCache({ localAppData: base }, 'win32'), path.win32.join(base, 'ms-playwright'));
  assert.equal(browserCache({ Playwright_Browsers_Path: 'cache', Init_Cwd: base }, 'win32'), path.win32.join(base, 'cache'));
  assert.equal(browserCache({ Playwright_Browsers_Path: '0' }, 'win32'), '0');
  assert.equal(browserCache({ XDG_CACHE_HOME: os.tmpdir() }, 'linux'), path.join(os.tmpdir(), 'ms-playwright'));
  assert.equal(browserCache({ HOME: os.tmpdir() }, 'darwin'), path.join(os.tmpdir(), 'Library', 'Caches', 'ms-playwright'));
});

test('uses absolute junctions on Windows and relative symlinks on Linux', () => {
  const directory = String.raw`D:\Target with spaces`;
  const runtime = path.win32.join(directory, 'runtime/node_modules');
  const links = [];
  const io = {
    symlinkSync: (...args) => links.push(args),
    mkdirSync: (dir, opts) => assert.deepEqual([dir, opts], [runtime, { recursive: true }]),
    realpathSync: file => file === directory ? directory : runtime,
  };
  installModuleLinks(directory, { platform: 'win32', io });
  assert.deepEqual(links.splice(0), ['extensions', 'npm'].map(parent => [runtime, path.win32.join(directory, parent, 'node_modules'), 'junction']));
  installModuleLinks('agent', { platform: 'linux', io });
  assert.deepEqual(links.splice(0), ['extensions', 'npm'].map(parent => ['../runtime/node_modules', path.join('agent', parent, 'node_modules'), 'dir']));
  assert.throws(() => installModuleLinks(directory, { platform: 'win32', io: { ...io, realpathSync: file => file === directory ? directory : directory + ' other' } }), /resolves outside/);
});

test('retries only transient Windows renames, five times at 200 ms intervals', async () => {
  const failure = code => Object.assign(new Error(code), { code });
  const waits = [], attempts = [];
  const options = { platform: 'win32', wait: async ms => { waits.push(ms); } };
  const busy = ['EPERM', 'EBUSY', 'EACCES'];
  await renameForInstall('from', 'to', { ...options, rename: (...args) => {
    attempts.push(args);
    if (attempts.length <= busy.length) throw failure(busy[attempts.length - 1]);
  } });
  assert.deepEqual(attempts, Array.from({ length: 4 }, () => ['from', 'to']));
  assert.deepEqual(waits.splice(0), [200, 200, 200]);
  await assert.rejects(renameForInstall('from', 'to', { ...options, rename: () => { throw failure('EPERM'); } }), { code: 'EPERM' });
  assert.deepEqual(waits.splice(0), [200, 200, 200, 200, 200]);
  await assert.rejects(renameForInstall('from', 'to', { ...options, rename: () => { throw failure('ENOENT'); } }), { code: 'ENOENT' });
  await assert.rejects(renameForInstall('from', 'to', { ...options, platform: 'linux', rename: () => { throw failure('EPERM'); } }), { code: 'EPERM' });
  assert.deepEqual(waits, []);
});

test('workspace links left pointing into the staging folder are pointed at the installed packages', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-workspace-links-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runtime = path.join(directory, 'runtime');
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  write(path.join(runtime, 'package.json'), { workspaces: ['core/*', 'agent/npm'] });
  write(path.join(runtime, 'core', 'ai', 'package.json'), { name: '@example/ai' });
  write(path.join(runtime, 'core', 'tui', 'package.json'), { name: '@example/tui' });
  write(path.join(runtime, 'agent', 'npm', 'package.json'), { name: 'example-npm' });
  write(path.join(runtime, 'core', 'odd', 'package.json'), { name: '../escape' });
  const modules = path.join(runtime, 'node_modules');
  fs.mkdirSync(path.join(modules, '@example'), { recursive: true });
  // What npm leaves behind on Windows after the staging folder is renamed: a link to a folder that is gone.
  fs.symlinkSync(path.join(directory, 'gone-stage', 'runtime', 'core', 'ai'), path.join(modules, '@example', 'ai'), 'junction');
  // A real copy under the package name stays as it is.
  write(path.join(modules, '@example', 'tui', 'package.json'), { name: '@example/tui', copied: true });

  assert.equal(repairWorkspaceLinks(directory), 2);
  assert.equal(fs.realpathSync(path.join(modules, '@example', 'ai')), fs.realpathSync(path.join(runtime, 'core', 'ai')));
  assert.equal(fs.realpathSync(path.join(modules, 'example-npm')), fs.realpathSync(path.join(runtime, 'agent', 'npm')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(modules, '@example', 'tui', 'package.json'), 'utf8')).copied, true);
  assert.equal(fs.existsSync(path.join(runtime, 'escape')), false);
  assert.equal(repairWorkspaceLinks(directory), 2, 'a second run gives the same links');
});

test('chooses the core from YUNUSPI_CORE, the installed default and the binary', () => {
  const agent = path.join(os.tmpdir(), 'agent'), binary = rustCoreBinary(agent, 'linux');
  const cli = path.join(agent, 'runtime/core/coding-agent/dist/cli.js'), rpc = path.join(agent, 'runtime/core/coding-agent/dist/rpc-entry.js');
  const choose = (env, entry, args, { present = true, installed = '' } = {}) => chooseCore({
    env, agentDir: agent, entry, args, platform: 'linux', exists: file => present && file === binary, readDefault: () => installed,
  });
  // The installed default applies until the variable overrides it, and an unset default means js.
  assert.equal(choose({}, cli, ['-p', 'hi']).core, 'js');
  assert.equal(choose({}, cli, ['-p', 'hi'], { installed: 'rust' }).core, 'rust');
  assert.equal(choose({ YUNUSPI_CORE: 'js' }, cli, ['-p', 'hi'], { installed: 'rust' }).core, 'js');
  const print = choose({ YUNUSPI_CORE: 'rust' }, cli, ['-p', 'hi']);
  assert.deepEqual([print.core, print.binary, print.args, print.notice], ['rust', binary, ['-p', 'hi'], null]);
  // The desktop worker starts rpc-entry.js, which the binary serves as --mode rpc.
  assert.deepEqual(choose({ YUNUSPI_CORE: 'rust' }, rpc, ['--no-session']).args, ['--mode', 'rpc', '--no-session']);
  // --export writes a session as HTML, which the binary serves without a session of its own.
  const exported = choose({ YUNUSPI_CORE: 'rust' }, cli, ['--export', 'session.jsonl', 'out.html']);
  assert.deepEqual([exported.core, exported.args], ['rust', ['--export', 'session.jsonl', 'out.html']]);
  // --gui and --version stay on the JavaScript core but pass the choice on to the desktop.
  for (const args of [['--gui'], ['--version'], []]) {
    const kept = choose({ YUNUSPI_CORE: 'rust' }, cli, args);
    assert.deepEqual([kept.core, kept.requested, kept.notice], ['js', 'rust', null]);
  }
  // A missing binary falls back with one line and tells children to use js.
  const missing = choose({ YUNUSPI_CORE: 'rust' }, cli, ['-p', 'hi'], { present: false });
  assert.deepEqual([missing.core, missing.requested, missing.binary], ['js', 'js', null]);
  assert.match(missing.notice, /Rust core is not installed.*running the JavaScript core/);
  assert.match(choose({ YUNUSPI_CORE: 'go' }, cli, ['-p', 'hi']).notice, /YUNUSPI_CORE=go is not rust or js/);
  assert.equal(rustCoreBinary(String.raw`C:\agent`, 'win32'), String.raw`C:\agent\runtime\rust\yunuspi-core.exe`);
});

test('the installer default core is a named constant the launchers read from runtime/default-core', () => {
  assert.equal(DEFAULT_CORE, 'rust');
  assert.equal(defaultCoreFile('/agent', 'linux'), '/agent/runtime/default-core');
});

test('a missing cargo leaves the install on the JavaScript core with the rustup hint', t => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi rust test '));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  fs.mkdirSync(path.join(runtime, 'core-rs'));
  fs.writeFileSync(path.join(runtime, 'core-rs', 'Cargo.toml'), '[workspace]\n');
  const noCargo = fs.mkdtempSync(path.join(runtime, 'empty-path-'));
  const result = buildRustCore({ runtime, env: { PATH: noCargo, HOME: runtime, CARGO_TARGET_DIR: path.join(runtime, 'core-rs', 'Cargo.toml') } });
  assert.equal(result.built, false);
  assert.match(result.reason, /cargo is not on PATH.*rustup/);
  assert.equal(fs.existsSync(path.join(runtime, 'rust')), false);
  assert.match(rustupHint('win32'), /rustup\.rs/);
  assert.match(rustupHint('linux'), /sh\.rustup\.rs/);
  assert.equal(buildRustCore({ runtime: path.join(runtime, 'nowhere') }).reason, 'core-rs is not in this source tree');
});

test('builds with --locked, honours --offline, copies the binary and reuses the target folder', t => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi rust build '));
  t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
  const runtime = path.join(agent, 'runtime'), targetDir = path.join(agent, 'target');
  fs.mkdirSync(path.join(runtime, 'core-rs'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'core-rs', 'Cargo.toml'), '[workspace]\n');
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push([command, args, options.env?.CARGO_TARGET_DIR, options.cwd, options.env?.RUSTUP_AUTO_INSTALL]);
    if (command === 'cargo' && args[0] === 'build') {
      fs.mkdirSync(path.join(targetDir, 'release'), { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'release', 'yunuspi-core'), 'binary');
    }
    return { status: 0 };
  };
  for (const offline of [false, true]) {
    const result = buildRustCore({ runtime, offline, env: { CARGO_TARGET_DIR: targetDir }, platform: 'linux', spawn });
    assert.deepEqual([result.built, result.binary], [true, 'runtime/rust/yunuspi-core']);
    assert.equal(fs.readFileSync(path.join(runtime, 'rust', 'yunuspi-core'), 'utf8'), 'binary');
    const build = calls.findLast(([command, args]) => command === 'cargo' && args[0] === 'build');
    assert.deepEqual(build[1], ['build', '--release', '--locked', ...(offline ? ['--offline'] : []), '--manifest-path', path.join(runtime, 'core-rs', 'Cargo.toml'), '-p', 'yunuspi-core']);
    assert.equal(build[2], targetDir);
    assert.equal(build[3], path.join(runtime, 'core-rs'), 'rustup must see the pinned toolchain');
    assert.equal(build[4], offline ? '0' : undefined);
    assert.equal(calls.findLast(([cmd, args]) => cmd === 'cargo' && args[0] === '--version')[4], build[4]);
    assert.equal(result.reused, false);
  }
  // Offline never asks rustup to download a toolchain: only the first (online) run did.
  assert.equal(calls.filter(([command]) => command === 'rustup').length, 1);
  const env = { CARGO_TARGET_DIR: targetDir, YUNUSPI_SMOKE_REUSE_RUST: '1' };
  assert.equal(buildRustCore({ runtime, env, platform: 'linux', spawn }).reused, false);
  env.GITHUB_ACTIONS = 'true';
  fs.unlinkSync(path.join(runtime, 'rust', 'yunuspi-core'));
  const hit = buildRustCore({ runtime, env, platform: 'linux', spawn: () => assert.fail('unexpected rebuild') });
  assert.equal(hit.reused, true);
  assert.equal(fs.readFileSync(path.join(runtime, 'rust', 'yunuspi-core'), 'utf8'), 'binary');
  fs.unlinkSync(path.join(targetDir, 'release', 'yunuspi-core'));
  assert.equal(buildRustCore({ runtime, env, platform: 'linux', spawn }).reused, false);
  const invalid = buildRustCore({ runtime, env: { CARGO_TARGET_DIR: path.join(runtime, 'core-rs', 'Cargo.toml') }, spawn });
  assert.equal(invalid.built, false);
  assert.match(invalid.reason, /target directory unavailable/);
  const failing = buildRustCore({ runtime, env: {}, spawn: (command, args) => ({ status: command === 'cargo' && args[0] === 'build' ? 101 : 0 }) });
  assert.deepEqual([failing.built, failing.reason], [false, 'cargo build failed (exit 101)']);
});

test('uses the platform cache folder for the Rust target', () => {
  assert.equal(userCacheRoot({ XDG_CACHE_HOME: '/x' }, 'linux'), '/x');
  assert.equal(userCacheRoot({ HOME: '/h' }, 'darwin'), path.join('/h', 'Library', 'Caches'));
  assert.equal(userCacheRoot({ localappdata: String.raw`D:\L` }, 'win32'), String.raw`D:\L`);
});

test('pi-launch.sh runs the Rust binary, falls back with one line, and keeps --gui on node', { skip: process.platform !== 'linux' }, t => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi launch test '));
  t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
  fs.mkdirSync(path.join(agent, 'scripts'));
  fs.copyFileSync(new URL('../agent/scripts/pi-launch.sh', import.meta.url), path.join(agent, 'scripts', 'pi-launch.sh'));
  const dist = path.join(agent, 'runtime/core/coding-agent/dist');
  fs.mkdirSync(dist, { recursive: true });
  for (const name of ['cli.js', 'rpc-entry.js']) fs.writeFileSync(path.join(dist, name), '');
  const node = path.join(agent, 'fake-node');
  fs.writeFileSync(node, '#!/bin/sh\necho "node $* core=$YUNUSPI_CORE rust=${YUNUSPI_RUST_CORE:-}"\n', { mode: 0o755 });
  const binary = path.join(agent, 'runtime/rust/yunuspi-core');
  const run = (entry, args, env = {}) => spawnSync('/bin/bash', [path.join(agent, 'scripts/pi-launch.sh'), node, path.join(dist, entry), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: agent, PI_CODING_AGENT_DIR: agent, ...env },
  });
  // Default js: node runs the entry, with no binary yet.
  assert.equal(run('cli.js', ['-p', 'hi']).stdout.trim(), `node ${path.join(dist, 'cli.js')} -p hi core=js rust=`);
  // Rust chosen, binary missing: one line on stderr, then the JavaScript core.
  const fallback = run('cli.js', ['-p', 'hi'], { YUNUSPI_CORE: 'rust' });
  assert.match(fallback.stdout, /^node .* core=js/);
  assert.equal(fallback.stderr.trim().split('\n').length, 1);
  assert.match(fallback.stderr, /Rust core is not installed/);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '#!/bin/sh\necho "rust $* core=$YUNUSPI_CORE rust=$YUNUSPI_RUST_CORE"\n', { mode: 0o755 });
  assert.equal(run('cli.js', ['-p', 'hi'], { YUNUSPI_CORE: 'rust' }).stdout.trim(), `rust -p hi core=rust rust=${binary}`);
  assert.equal(run('rpc-entry.js', ['--no-session'], { YUNUSPI_CORE: 'rust' }).stdout.trim(), `rust --mode rpc --no-session core=rust rust=${binary}`);
  // The installed default is used when the variable is unset; --gui stays on node and keeps the choice for the desktop.
  fs.writeFileSync(path.join(agent, 'runtime/default-core'), 'rust\n');
  assert.match(run('cli.js', ['-p', 'hi']).stdout, /^rust /);
  assert.equal(run('cli.js', ['--gui']).stdout.trim(), `node ${path.join(dist, 'cli.js')} --gui core=rust rust=${binary}`);
  assert.equal(run('cli.js', ['-p', 'hi'], { YUNUSPI_CORE: 'js' }).stdout.startsWith('node '), true);
});

test('pi-launch.mjs hands print and RPC launches to the Rust binary and returns its exit status', { skip: process.platform === 'win32' }, t => {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi launch mjs '));
  t.after(() => fs.rmSync(agent, { recursive: true, force: true }));
  const binary = rustCoreBinary(agent);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '#!/bin/sh\necho "rust $* core=$YUNUSPI_CORE rust=$YUNUSPI_RUST_CORE"\nexit 7\n', { mode: 0o755 });
  const launcher = fileURLToPath(new URL('../agent/scripts/pi-launch.mjs', import.meta.url));
  const entry = path.join(agent, 'runtime/core/coding-agent/dist/rpc-entry.js');
  const run = env => spawnSync(process.execPath, [launcher, entry, '--no-session'], { encoding: 'utf8', env: { PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, ...env } });
  const result = run({ YUNUSPI_CORE: 'rust' });
  assert.equal(result.stdout.trim(), `rust --mode rpc --no-session core=rust rust=${binary}`);
  assert.equal(result.status, 7);
  // Without the choice the JavaScript entry is required, and it is not built here.
  assert.match(run({}).stderr, /YunusPi core is not built/);
});
