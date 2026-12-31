#!/usr/bin/env node
// Installs only the reviewed public agent tree; never imports local credentials.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { activePiProcesses } from '../agent/scripts/lib/active-core-processes.mjs';
import { defaultCoreFile, rustCoreBinary, rustCoreRelative } from '../agent/scripts/lib/rust-core.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = path.join(repo, 'agent');
const win32 = process.platform === 'win32';
/** The core the launchers start when YUNUSPI_CORE is unset: 'rust' or 'js'. Written to runtime/default-core only when the Rust core was built. */
export const DEFAULT_CORE = 'rust';
// Prints "Phase <name>: <seconds> s"; scripts/install-smoke.mjs lists these lines in the CI step summary.
function phase(name, action) {
  const started = performance.now();
  try { return action(); }
  finally { console.log(`Phase ${name}: ${((performance.now() - started) / 1000).toFixed(1)} s`); }
}

function inside(child, parent, paths = path) {
  const relative = paths.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
}

export function receiptKey(relative, platform = process.platform) {
  return platform === 'win32' ? relative.replaceAll('\\', '/') : relative;
}

export function readManagedFiles(value, invalid, { platform = process.platform, excluded = () => false } = {}) {
  const files = Object.create(null);
  const names = new Set();
  for (const [key, hash] of Object.entries(value)) {
    const relative = receiptKey(key, platform);
    const name = platform === 'win32' ? relative.toLowerCase() : relative;
    if (names.has(name) || relative.includes('\\') || relative.includes('\0')
      || relative.split('/').some(part => !part || part === '..' || part === '.'
        || (platform === 'win32' && (part.includes(':') || /[. ]$/.test(part))))
      || excluded(relative) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw Error(invalid);
    names.add(name);
    files[relative] = hash;
  }
  return files;
}

export function installModuleLinks(directory, { platform = process.platform, io = fs } = {}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path;
  const runtimeModules = paths.join(directory, 'runtime', 'node_modules');
  if (windows) io.mkdirSync(runtimeModules, { recursive: true });
  for (const parent of ['extensions', 'npm']) {
    const link = paths.join(directory, parent, 'node_modules');
    io.symlinkSync(windows ? paths.resolve(runtimeModules) : '../runtime/node_modules', link, windows ? 'junction' : 'dir');
    if (windows) {
      const resolved = io.realpathSync(link), root = io.realpathSync(directory);
      if (!inside(resolved, root, paths) || paths.relative(resolved, root) === '') throw Error(`Dependency junction resolves outside the installation: ${link}`);
    }
  }
}

/**
 * npm links every workspace package into runtime/node_modules. On Windows those links are junctions with
 * absolute targets, so after the staging folder is renamed they still point into it. Point each one at the
 * package's final place. A real folder under that name is left alone.
 */
export function repairWorkspaceLinks(directory, { io = fs, paths = path } = {}) {
  const runtime = paths.join(directory, 'runtime');
  const read = file => JSON.parse(io.readFileSync(file, 'utf8'));
  const folders = [];
  for (const pattern of read(paths.join(runtime, 'package.json')).workspaces ?? []) {
    if (!pattern.endsWith('/*')) { folders.push(paths.join(runtime, ...pattern.split('/'))); continue; }
    const parent = paths.join(runtime, ...pattern.slice(0, -2).split('/'));
    if (!io.existsSync(parent)) continue;
    for (const entry of io.readdirSync(parent, { withFileTypes: true })) if (entry.isDirectory()) folders.push(paths.join(parent, entry.name));
  }
  let repaired = 0;
  for (const folder of folders) {
    const manifest = paths.join(folder, 'package.json');
    if (!io.existsSync(manifest)) continue;
    const { name } = read(manifest);
    if (typeof name !== 'string' || !/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) continue;
    const link = paths.join(runtime, 'node_modules', ...name.split('/'));
    let found = null;
    try { found = io.lstatSync(link); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (found && !found.isSymbolicLink()) continue;
    if (found) { try { io.unlinkSync(link); } catch { io.rmdirSync(link); } }
    io.mkdirSync(paths.dirname(link), { recursive: true });
    io.symlinkSync(folder, link, 'junction');
    repaired++;
  }
  return repaired;
}

export function writeWindowsShims(bin, execPath = process.execPath) {
  const contents = `@echo off\r\n"${execPath.replaceAll('%', '%%')}" "%~dp0..\\scripts\\pi-launch.mjs" "%~dp0..\\runtime\\core\\coding-agent\\dist\\cli.js" %*\r\n`;
  for (const name of ['yunuspi.cmd', 'pi.cmd']) fs.writeFileSync(path.join(bin, name), contents);
}

/** Linux keeps the bash launcher and GNU flock; Windows has .cmd shims; every other platform runs the Node launcher through a POSIX shim. */
export const launcherKind = (platform = process.platform) => platform === 'linux' ? 'bash' : platform === 'win32' ? 'cmd' : 'node-shim';
/** Only Linux takes the kernel flock; the pid-file session lease is the lock everywhere else. */
export const usesSessionLease = (platform = process.platform) => platform !== 'linux';

/** The Node is found again if the recorded one moved (Homebrew replaces its Cellar directory on upgrade). */
export function writePosixNodeShims(bin, execPath = process.execPath) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(path.join(bin, 'yunuspi'), `#!/bin/sh
self=$0
while [ -h "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
AGENT=$(cd "$(dirname "$self")/.." && pwd -P) || exit 1
NODE=${quote(execPath)}
[ -x "$NODE" ] || NODE=$(command -v node) || { echo 'YunusPi cannot find Node.js; reinstall with node scripts/install.mjs.' >&2; exit 1; }
exec "$NODE" "$AGENT/scripts/pi-launch.mjs" "$AGENT/runtime/core/coding-agent/dist/cli.js" "$@"
`, { mode: 0o755 });
  fs.symlinkSync('yunuspi', path.join(bin, 'pi'));
}

export async function renameForInstall(from, to, { platform = process.platform, rename = fs.renameSync, wait = delay } = {}) {
  for (let retries = 0; ; retries++) {
    try { rename(from, to); return; }
    catch (error) {
      if (platform !== 'win32' || retries === 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await wait(200);
    }
  }
}

// A killed or powered-off installer cannot run its catch block, so the move of private state out of the renamed
// backup is described on disk first. The journal sits beside the target, is fsynced before the first rename and
// removed once the target is active again; recoverInstall() reads it at the next start and finishes or undoes
// the work from whatever the file system shows, so every step is safe to repeat.
const journalFile = target => `${target}.install-journal`;
const entryId = info => ({ dev: String(info.dev), ino: String(info.ino) });
const sameInode = (info, id) => !!info && !!id && String(info.dev) === id.dev && String(info.ino) === id.ino;
const lstatOrNull = file => { try { return fs.lstatSync(file, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function writeInstallJournal(target, { backup, stage, entries }) {
  const file = journalFile(target), temporary = `${file}.tmp`;
  const record = { version: 1, pid: process.pid, startedAt: new Date().toISOString(), target, backup, stage, stageId: entryId(fs.lstatSync(stage, { bigint: true })), entries };
  const fd = fs.openSync(temporary, 'w', 0o600);
  try { fs.writeSync(fd, `${JSON.stringify(record)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  syncDirectory(path.dirname(file));
}
export function removeInstallJournal(target) {
  const file = journalFile(target);
  fs.rmSync(file, { force: true });
  syncDirectory(path.dirname(file));
}
function readInstallJournal(target) {
  let text;
  try { text = fs.readFileSync(journalFile(target), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const fail = why => Error(`Unfinished-install journal ${journalFile(target)} is not usable (${why}); nothing was changed. Inspect ${target}.backup-* and ${target} by hand, then remove the journal.`);
  let record;
  try { record = JSON.parse(text); } catch { throw fail('not valid JSON'); }
  const parent = path.dirname(target), name = path.basename(target);
  const sibling = (value, prefix) => typeof value === 'string' && path.dirname(value) === parent && path.basename(value).startsWith(prefix);
  const plain = entry => typeof entry === 'string' && entry && !path.isAbsolute(entry) && !entry.split(/[\\/]/).some(part => !part || part === '.' || part === '..');
  if (record?.version !== 1 || record.target !== target || !sibling(record.backup, `${name}.backup-`) || !sibling(record.stage, '.yunuspi-install-')
    || !Array.isArray(record.entries) || !record.entries.every(plain) || !/^\d+$/.test(record.stageId?.dev ?? '') || !/^\d+$/.test(record.stageId?.ino ?? '')) throw fail('unexpected content');
  return record;
}
// Unknown is never dead: only a process that is gone, or a recycled id that no longer runs an installer, frees the journal.
function installerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (error) { return error.code === 'EPERM'; }
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').includes('install'); } catch { return true; }
}
async function moveIfAbsent(from, to, rename) {
  if (!lstatOrNull(from)) return 'missing';
  if (lstatOrNull(to)) return 'conflict';
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
  return 'moved';
}
/** Finish or undo an interrupted installation. Returns null without a journal, else { action, conflicts, parked }. */
export async function recoverInstall(target, { rename = renameForInstall, alive = installerAlive } = {}) {
  const record = readInstallJournal(target);
  if (!record) return null;
  if (alive(record.pid)) throw Error(`Another installer (process ${record.pid}) is still working on ${target}.`);
  const { backup, stage, stageId, entries } = record;
  const conflicts = [];
  const moveAll = async (from, to) => {
    for (const relative of entries) if (await moveIfAbsent(path.join(from, relative), path.join(to, relative), rename) === 'conflict') conflicts.push(relative);
  };
  const stageHoldsEntries = () => entries.some(relative => lstatOrNull(path.join(stage, relative)));
  const targetInfo = lstatOrNull(target);
  const finish = async (action, parked) => {
    removeInstallJournal(target);
    return { action, conflicts, parked };
  };
  // The staged tree is already the target: only the journal was left behind.
  if (sameInode(targetInfo, stageId)) return finish('activated');
  if (!lstatOrNull(backup)) {
    // The old tree was never renamed, so no private state moved; the staging copy is only the installer's own temporary.
    if (!targetInfo) throw Error(`Cannot recover ${target}: neither the installation nor ${backup} exists. The journal was kept.`);
    if (lstatOrNull(stage) && !stageHoldsEntries()) fs.rmSync(stage, { recursive: true, force: true });
    return finish('not-started');
  }
  const stageComplete = !!lstatOrNull(stage) && !!lstatOrNull(path.join(stage, 'installation.json'));
  if (stageComplete) {
    await moveAll(backup, stage);
    let parked;
    if (targetInfo) {
      // Something else (a session that started in the gap) took the place; keep it, never delete it.
      parked = `${target}.interrupted-${Date.now()}`;
      await rename(target, parked);
    }
    await rename(stage, target);
    return finish('completed', parked);
  }
  await moveAll(stage, backup);
  if (!targetInfo) await rename(backup, target);
  if (lstatOrNull(stage) && !stageHoldsEntries()) fs.rmSync(stage, { recursive: true, force: true });
  return finish('restored');
}
// Test hook: stop the installer without any clean-up, the way a kill or a power cut does.
function crashPoint(name) {
  if (process.env.NODE_ENV === 'test' && process.env.YUNUSPI_TEST_KILL_AT === name) process.kill(process.pid, 'SIGKILL');
}

function environmentReader(source, platform) {
  return platform === 'win32'
    ? name => source[Object.keys(source).find(key => key.toLowerCase() === name.toLowerCase())]
    : name => source[name];
}

/** The per-user cache folder of the platform; build artifacts that are slow to make again live under it. */
export function userCacheRoot(source = process.env, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path, get = environmentReader(source, platform);
  return platform === 'win32'
    ? get('LOCALAPPDATA') || paths.join(os.homedir(), 'AppData', 'Local')
    : platform === 'darwin'
      ? paths.join(get('HOME') || os.homedir(), 'Library', 'Caches')
      : get('XDG_CACHE_HOME') || paths.join(get('HOME') || os.homedir(), '.cache');
}

export function browserCache(source = process.env, platform = process.platform) {
  // Match isolatedBrowserEnvironment in agent/extensions/lib/browser-session.ts.
  const paths = platform === 'win32' ? path.win32 : path, get = environmentReader(source, platform);
  const installed = get('PLAYWRIGHT_BROWSERS_PATH');
  if (installed === '0') return '0';
  return paths.resolve(get('INIT_CWD') || process.cwd(), installed || paths.join(userCacheRoot(source, platform), 'ms-playwright'));
}

export function rustupHint(platform = process.platform) {
  return platform === 'win32'
    ? 'install Rust from https://rustup.rs (rustup-init.exe)'
    : "install Rust with: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh";
}

/**
 * Builds the Rust core from the runtime copy of core-rs and copies the binary to runtime/rust. Never throws: a missing
 * cargo or a failed build returns { built: false, reason } and the install stays on the JavaScript core. Dependencies
 * are compiled into a target folder under the user cache, so a later install only rebuilds the workspace crates.
 */
export function buildRustCore({ runtime, offline = false, env = process.env, platform = process.platform, spawn = spawnSync, clock = () => performance.now() }) {
  const crates = path.join(runtime, 'core-rs'), manifest = path.join(crates, 'Cargo.toml');
  const failed = reason => ({ built: false, binary: null, reason });
  if (!fs.existsSync(manifest)) return failed('core-rs is not in this source tree');
  const targetDir = env.CARGO_TARGET_DIR ? path.resolve(env.CARGO_TARGET_DIR) : path.join(userCacheRoot(env, platform), 'yunuspi', 'rust-target');
  const started = clock();
  const built = path.join(targetDir, 'release', `yunuspi-core${platform === 'win32' ? '.exe' : ''}`);
  // Only the isolated Actions smoke can opt into an exact compiler + source cache hit.
  const reused = env.YUNUSPI_SMOKE_REUSE_RUST === '1' && env.GITHUB_ACTIONS === 'true' &&
    Boolean(env.CARGO_TARGET_DIR) && fs.existsSync(built);
  if (!reused) {
    // Cargo's --offline only covers crates. Its rustup proxy may fetch the pinned compiler first.
    const cargoEnv = offline ? { ...env, RUSTUP_AUTO_INSTALL: '0' } : env;
    const probe = spawn('cargo', ['--version'], { encoding: 'utf8', env: cargoEnv, timeout: 30_000 });
    if (probe.error || probe.status !== 0) return failed(`cargo is not on PATH (${rustupHint(platform)})`);
    try { fs.mkdirSync(targetDir, { recursive: true }); }
    catch (error) { return failed(`Rust target directory unavailable: ${error.message}`); }
    // rustup 1.28 no longer installs the toolchain named in rust-toolchain.toml on first use; it must not update itself.
    if (!offline) spawn('rustup', ['toolchain', 'install', '--no-self-update'], { cwd: crates, env, stdio: 'inherit', timeout: 900_000 });
    const build = spawn('cargo', ['build', '--release', '--locked', ...(offline ? ['--offline'] : []), '--manifest-path', manifest, '-p', 'yunuspi-core'],
      { cwd: crates, env: { ...cargoEnv, CARGO_TARGET_DIR: targetDir }, stdio: 'inherit', timeout: 2_400_000 });
    if (build.error || build.status !== 0) return failed(`cargo build failed (${build.error?.message ?? build.signal ?? `exit ${build.status}`})`);
  }
  if (!fs.existsSync(built)) return failed(`cargo built no ${path.basename(built)} in ${targetDir}`);
  const binary = rustCoreBinary(path.dirname(runtime), platform);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.copyFileSync(built, binary);
  if (platform !== 'win32') fs.chmodSync(binary, 0o755);
  return { built: true, reused, binary: rustCoreRelative(platform), seconds: Number(((clock() - started) / 1000).toFixed(1)), targetDir };
}

function assertTree(directory, skipped = new Set(['node_modules', '__pycache__'])) {
  const rootInfo = fs.lstatSync(directory);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw Error(`Source root must be a regular directory: ${path.relative(repo, directory)}`);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw Error(`Source contains a link or special file: ${path.relative(repo, file)}`);
    if (stat.isDirectory()) assertTree(file, skipped);
  }
}
function assertAncestors(destination) {
  for (let cursor = destination; ; cursor = path.dirname(cursor)) {
    try { if (fs.lstatSync(cursor).isSymbolicLink()) throw Error(`Destination ancestor is a symlink: ${cursor}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (cursor === path.dirname(cursor)) break;
  }
}
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// These directories are private runtime state, and may contain model weights,
// virtual environments, sessions, or other data large enough that copying
// them on every update is both slow and unnecessary. They are moved intact
// from the renamed private backup into the staged installation after all
// source/dependency checks pass.
// Private roots move intact; a state-preserving update never follows a
// symlink inside them. User skill links in the mixed `skills/` tree are
// recreated as links, while a managed-source collision still fails closed.
const PRIVATE_STATE_DIRECTORIES = new Set([
  'sessions', 'memory', 'logs', 'backups', 'tasks', 'work', 'artifacts',
  'worktrees', 'missions', 'local-models', 'local-tools', 'project-intelligence',
  'projects', 'reminders', 'sys-prompts', 'task-state', 'settings',
  'popups', 'checkpoints', 'expert', 'inference-slots', 'sibling-bridge',
  'web-search-cache', 'web-search-pacing', 'deployment-stage-owned-core',
  'competence', 'organize',
  // Existing live installations may also have these small private roots.
  '.pi', 'cache', 'agent', 'public-template',
]);
const hasLstat = file => { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
// A backup that still holds a non-empty private folder (an update that carried no state, or one that was
// interrupted) is the only copy of that data: pruning leaves it alone.
const REGENERABLE_STATE = new Set(['cache', 'public-template']);
export function privateStateIn(directory) {
  return [...PRIVATE_STATE_DIRECTORIES].filter(name => {
    if (REGENERABLE_STATE.has(name)) return false;
    const info = lstatOrNull(path.join(directory, name));
    if (!info) return false;
    if (!info.isDirectory()) return true;
    try { return fs.readdirSync(path.join(directory, name)).length > 0; } catch { return true; }
  });
}
function sourceInventory(directory, core = false) {
  const files = Object.create(null);
  const visit = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      // __pycache__ is a Python bytecode cache, ignored by .gitignore and
      // regenerated on demand; tracking it makes every later run look like a
      // local edit and blocks the update.
      if (entry.name === 'node_modules' || entry.name === '__pycache__' || (core && entry.name === 'dist') || (core && current === directory && entry.name === 'build.json')) continue;
      const file = path.join(current, entry.name);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw Error(`Source inventory contains a link or special file: ${path.relative(directory, file)}`);
      if (entry.isDirectory()) visit(file);
      else files[receiptKey(path.relative(directory, file))] = digest(file);
    }
  };
  visit(directory);
  return files;
}
// Carry private local state only between installations. This inventory never
// enters the public source tree and stores paths/digests, never file contents.
function carryState(previous, stage, incoming, incomingCore, incomingDesktop) {
  const receiptFile = path.join(previous, 'installation.json');
  if (!fs.existsSync(receiptFile) || !fs.lstatSync(receiptFile).isFile() || fs.lstatSync(receiptFile).isSymbolicLink())
    throw Error('State-preserving update requires an installation receipt; review a manual migration or use the explicit fresh backup installation.');
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  const validMap = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length;
  if (receipt.product !== 'YunusPi' || !validMap(receipt.managedFiles) || !validMap(receipt.managedCoreFiles))
    throw Error('State-preserving update requires managed-file hashes; review a manual migration or use the explicit fresh backup installation.');
  const excluded = relative => {
    const key = win32 ? relative.toLowerCase() : relative;
    return ['runtime', 'bin', 'installation.json'].includes(key.split('/')[0])
      || ['extensions/node_modules', 'npm/node_modules'].includes(key);
  };
  const tracked = readManagedFiles(receipt.managedFiles, 'Invalid managed-file inventory; preserve the installation for review.', { excluded });
  const trackedCore = readManagedFiles(receipt.managedCoreFiles, 'Invalid managed-core inventory; preserve the installation for review.');
  const previousCore = path.join(previous, 'runtime/core');
  assertAncestors(previousCore);
  const actualCore = sourceInventory(previousCore, true);
  for (const relative of new Set([...Object.keys(trackedCore), ...Object.keys(actualCore)])) {
    if (actualCore[relative] === trackedCore[relative] || actualCore[relative] === incomingCore[relative]) continue;
    throw Error(`Local owned-core source conflicts with the incoming release: ${relative}. Port the local change into the reviewed source checkout before updating; the current installation is retained.`);
  }
  const previousDesktop = path.join(previous, 'runtime/desktop');
  assertAncestors(previousDesktop);
  if (fs.existsSync(previousDesktop)) {
    if (!validMap(receipt.managedDesktopFiles)) throw Error('Installed desktop source has no managed inventory. Review local GUI changes before updating.');
    const trackedDesktop = readManagedFiles(receipt.managedDesktopFiles, 'Invalid managed desktop inventory.');
    const actualDesktop = sourceInventory(previousDesktop);
    for (const relative of new Set([...Object.keys(trackedDesktop), ...Object.keys(actualDesktop)])) {
      if (actualDesktop[relative] === trackedDesktop[relative] || actualDesktop[relative] === incomingDesktop[relative]) continue;
      throw Error(`Local desktop source conflicts with the incoming release: ${relative}. Port or review the local change before updating; the current installation is retained.`);
    }
  }
  const conflict = relative => { throw Error(`Local source conflicts with the incoming release: ${relative}. Port or review the local change before updating; the current installation is retained.`); };
  const deferred = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), relative = receiptKey(path.relative(previous, file));
      if (excluded(relative) || entry.name === '__pycache__') continue;
      const stat = fs.lstatSync(file), destination = path.join(stage, relative);
      if (!relative.includes('/') && PRIVATE_STATE_DIRECTORIES.has(relative)) {
        if (!stat.isDirectory()) throw Error(`Private state root must be a directory: ${relative}`);
        if (hasLstat(destination)) conflict(relative);
        deferred.push(relative);
        continue;
      }
      if (stat.isSymbolicLink()) {
        // User-owned skill links are state, not managed source. Preserve the
        // link itself without following it; an incoming file of the same name
        // still conflicts rather than being replaced by a link.
        if (relative.startsWith('skills/')) {
          if (incoming[relative] || hasLstat(destination)) conflict(relative);
          fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
          const linkTarget = fs.readlinkSync(file);
          // Windows needs a junction to recreate a directory link without the
          // symlink privilege; the target must be resolved against the link's
          // own folder, not the installer's working directory.
          const target = path.isAbsolute(linkTarget) ? linkTarget : path.resolve(path.dirname(file), linkTarget);
          let directoryLink = false;
          if (win32) {
            try { directoryLink = fs.statSync(file).isDirectory(); } catch { directoryLink = false; }
          }
          if (directoryLink) fs.symlinkSync(target, destination, 'junction');
          else fs.symlinkSync(linkTarget, destination);
          continue;
        }
        throw Error(`Cannot preserve a symlink or special state file: ${relative}`);
      }
      if (!stat.isDirectory() && !stat.isFile()) throw Error(`Cannot preserve a special state file: ${relative}`);
      if (stat.isDirectory()) {
        if (incoming[relative]) conflict(relative);
        fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
        visit(file);
        continue;
      }
      const actual = digest(file), baseline = tracked[relative], next = incoming[relative];
      if (baseline && actual === baseline) continue; // replace/remove managed source
      if ((baseline && next !== baseline && next !== actual) || (!baseline && next && next !== actual)) conflict(relative);
      if (fs.existsSync(destination) && fs.lstatSync(destination).isDirectory()) conflict(relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.copyFileSync(file, destination);
      if (!win32) fs.chmodSync(destination, stat.mode & 0o700);
    }
  };
  visit(previous);
  for (const [relative, baseline] of Object.entries(tracked)) {
    if (fs.existsSync(path.join(previous, relative))) continue;
    if (incoming[relative] && incoming[relative] !== baseline) conflict(relative);
    fs.rmSync(path.join(stage, relative), { force: true });
  }
  return deferred;
}
if (import.meta.main) await install();

async function install() {
const args = process.argv.slice(2);
let apply = false, backupExisting = false, preserveState = false, deps = false, needle = false, offline = false, browser = false, target = path.join(os.homedir(), '.pi', 'agent');
// Tarball/zip updates carry no .git metadata, so the updater passes the
// SHA-pinned source identity explicitly instead.
let flagCommit = null, sourceRepo = null, sourceBranch = null;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--apply') apply = true;
  else if (arg === '--backup-existing') backupExisting = true;
  else if (arg === '--preserve-state') preserveState = true;
  else if (arg === '--install-deps') deps = true;
  else if (arg === '--offline') { offline = true; deps = true; }
  else if (arg === '--with-browser') { browser = true; deps = true; }
  else if (arg === '--with-needle') needle = true;
  else if (arg === '--skip-needle') needle = false;
  // Retired with the local language model; accepted so older updaters still run.
  else if (arg === '--skip-local-lm') continue;
  else if (arg === '--target' && args[i + 1] && !args[i + 1].startsWith('--')) target = path.resolve(args[++i]);
  else if (arg === '--source-commit' && args[i + 1] && !args[i + 1].startsWith('--')) flagCommit = args[++i].trim().toLowerCase();
  else if (arg === '--source-repo' && args[i + 1] && !args[i + 1].startsWith('--')) sourceRepo = args[++i].trim();
  else if (arg === '--source-branch' && args[i + 1] && !args[i + 1].startsWith('--')) sourceBranch = args[++i].trim();
  else if (arg === '--help') {
    console.log('node scripts/install.mjs [--apply] [--install-deps|--offline] [--backup-existing] [--preserve-state] [--with-needle|--skip-needle] [--with-browser] [--source-commit SHA --source-repo owner/name --source-branch branch] [--target PATH]\nDefault is a read-only dry run. --install-deps builds the repository-owned YunusPi core. --offline uses cached npm dependencies and skips optional asset downloads. --target is for staging; full harness runtime expects ~/.pi/agent.\n--with-browser installs dependencies and downloads Playwright Chromium. It cannot be combined with --offline.\nNeedle3 local-semantic assets are OFF by default in the lean harness; pass --with-needle to download (~36MB, pinned official build); a failed download warns and never fails the install (repair later with: node <agent>/extensions/lib/needle-assets.mjs repair).');
    return;
  } else throw Error(`Unknown or incomplete argument: ${arg}`);
}
if (browser && offline) throw Error('--with-browser requires a download and cannot be combined with --offline.');
if (flagCommit !== null && !/^[a-f0-9]{7,40}$/.test(flagCommit)) throw Error('--source-commit must be a 7-40 character hexadecimal commit SHA.');
if (sourceRepo !== null && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(sourceRepo)) throw Error('--source-repo must be an owner/name repository.');
if (sourceBranch !== null && (!/^[A-Za-z0-9._/-]{1,200}$/.test(sourceBranch) || sourceBranch.includes('..'))) throw Error('--source-branch must be a plain branch name.');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 19)) throw Error('Use Node.js 22.19 or newer; Node.js 24+ is recommended.');
if (!fs.existsSync(path.join(source, 'extensions', 'manifest.json'))) throw Error('Public agent tree missing; use a complete source checkout.');
assertTree(source);
assertTree(path.join(repo, 'core'), new Set(['node_modules', '__pycache__', 'dist']));
if (fs.existsSync(path.join(repo, 'docs'))) assertTree(path.join(repo, 'docs'));
for (const file of ['package.json', 'package-lock.json', 'scripts/build-core.mjs']) {
  const stat = fs.lstatSync(path.join(repo, file));
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error(`Missing regular owned-core build input: ${file}`);
}
const coreManifest = JSON.parse(fs.readFileSync(path.join(repo, 'core/coding-agent/package.json'), 'utf8'));
if (coreManifest.name !== '@yunuspi/coding-agent') throw Error('Expected the YunusPi-owned core; external Pi packages are not supported');
assertAncestors(target);
if (inside(target, repo) || inside(repo, target)) throw Error('Destination must not overlap this repository.');
if (target === path.parse(target).root || target === os.homedir()) throw Error('Destination must be a dedicated agent directory.');
// An installer killed between the backup rename and the activation leaves the private state split across the
// backup and the staged tree. Settle that before looking at the target.
if (apply) {
  const recovered = await recoverInstall(target);
  if (recovered) {
    const where = recovered.action === 'completed' ? `finished: the update is active at ${target}` : recovered.action === 'restored' ? `undone: the previous installation is back${fs.existsSync(target) ? ` at ${target}` : ''}` : recovered.action === 'activated' ? 'already complete' : 'nothing had been moved';
    console.log(`Recovered an interrupted installation (${where}).`);
    if (recovered.parked) console.log(`A tree that appeared at ${target} in the meantime was kept at ${recovered.parked}.`);
    for (const relative of recovered.conflicts) console.warn(`Kept both copies of ${relative}: it exists in the backup and in the new tree. Compare them before removing the backup.`);
  }
} else if (fs.existsSync(journalFile(target))) console.warn(`An unfinished installation was found (${journalFile(target)}); --apply will finish or undo it before anything else.`);
const existing = fs.existsSync(target);
const initialDestination = existing ? fs.lstatSync(target) : null;
if (initialDestination && !initialDestination.isDirectory()) throw Error('Existing destination is not a directory.');
const revision = fs.existsSync(path.join(repo, '.git')) ? spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }) : null;
// A checkout records its own HEAD; a SHA-pinned source archive records the
// commit the updater pinned through --source-commit.
const sourceCommit = revision && !revision.error && revision.status === 0 && /^[a-f0-9]{40}$/.test(revision.stdout.trim()) ? revision.stdout.trim() : flagCommit;
if (existing && !backupExisting) throw Error('Destination exists. Use a new target, or explicitly --backup-existing after stopping Pi. No files were changed.');
if (preserveState && (!existing || !backupExisting)) throw Error('--preserve-state requires an existing installation and --backup-existing.');
console.log(`${apply ? 'Install' : 'Dry run'}: public agent tree and YunusPi-owned core → ${target}`);
console.log(`Dependencies: ${deps ? `npm ci --ignore-scripts + build:core (${offline ? 'offline cache only' : 'third-party dependency download'})` : 'not installed'}; existing installation: ${existing ? (preserveState ? 'private backup plus staged state preservation' : 'will be renamed to a private backup, fresh defaults') : 'none'}`);
console.log(`Needle3 local-semantic assets: ${needle && !offline ? 'pinned official build (~36MB download)' : 'skipped (offline or --skip-needle)'}`);
if (preserveState) console.log('Private state and compatible local customizations will carry forward; source conflicts or unsafe links reject the update.');
if (browser) console.log('Playwright Chromium: download after installing dependencies.');
if (!apply) return;
// Every update keeps the previous installation for rollback. Without a bound
// these accumulated (28 copies, about 10 GB). After a successful activation,
// keep only the newest YUNUSPI_BACKUP_RETAIN (default 2, 1..20) automatic
// backups, always including the one just made. Manually named backups,
// symlinks and non-directories are never touched; a failed removal only warns.
function pruneAutomaticBackups(target, current) {
  const retain = /^(?:[1-9]|1\d|20)$/.test(process.env.YUNUSPI_BACKUP_RETAIN ?? '') ? Number(process.env.YUNUSPI_BACKUP_RETAIN) : 2;
  const parent = path.dirname(target), pattern = new RegExp(`^${path.basename(target).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.backup-(\\d+)-(\\d+)$`);
  const automatic = fs.readdirSync(parent).map(name => ({ name, match: pattern.exec(name) })).filter(({ name, match }) => {
    if (!match) return false;
    try { const info = fs.lstatSync(path.join(parent, name)); return info.isDirectory() && !info.isSymbolicLink(); } catch { return false; }
  }).sort((a, b) => Number(b.match[1]) - Number(a.match[1]));
  const keep = new Set([...automatic.slice(0, retain).map(entry => entry.name), path.basename(current)]);
  for (const { name } of automatic) {
    if (keep.has(name)) continue;
    const holds = privateStateIn(path.join(parent, name));
    if (holds.length) { console.log(`Kept old automatic backup ${path.join(parent, name)}: it still holds private state (${holds.slice(0, 4).join(', ')}${holds.length > 4 ? ', …' : ''}).`); continue; }
    try { fs.rmSync(path.join(parent, name), { recursive: true, force: true }); console.log(`Removed old automatic backup ${path.join(parent, name)}`); }
    catch (error) { console.warn(`Could not remove old backup ${name}: ${error.message}`); }
  }
}
function assertIdleCore() {
  if (!existing || process.platform !== 'linux') return;
  const installedCore = path.join(target, 'runtime/core/coding-agent');
  if (!fs.existsSync(installedCore)) return;
  const active = activePiProcesses(installedCore, { details: true });
  if (active.length) {
    const lines = active.map(({ pid, kind, cwd }) => `  PID ${pid}: ${kind}${cwd ? `, working directory ${JSON.stringify(cwd)}` : ''}`);
    throw Error(['YunusPi core processes are active; installation was not replaced.', ...lines, 'Quit YunusPi desktop, or finish and close these sessions, then run the same command again.', 'Open sessions are saved: after the update the desktop reopens them, and a turn that was cut short offers Continue turn.'].join('\n'));
  }
}
assertIdleCore();
// Stop replacements while a maintained launcher holds the installation's lease.
// The inherited descriptor stays attached to the old directory after its rename.
let release;
if (existing && usesSessionLease()) {
  assertAncestors(path.join(target, 'logs', 'harness-session.lease'));
  const { acquireExclusive } = await import('../agent/scripts/lib/session-lease.mjs');
  release = await acquireExclusive(target, { timeoutMs: 1000 });
} else if (existing) {
  const lock = path.join(target, 'logs/harness-session.lock');
  assertAncestors(lock);
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  let held = false;
  try {
    const current = fs.fstatSync(9), expected = fs.statSync(lock);
    held = process.env.YUNUSPI_INSTALL_LOCK_HELD === '1' && current.dev === expected.dev && current.ino === expected.ino
      && spawnSync('flock', ['-n', '9'], { stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 9] }).status === 0;
  } catch {}
  if (!held) {
    const locked = spawnSync('/bin/bash', ['-c', 'exec 9>"$1"; flock -n -E 75 9 || exit $?; export YUNUSPI_INSTALL_LOCK_HELD=1; exec "$2" "${@:3}"', 'yunuspi-install-lock', lock, process.execPath, fileURLToPath(import.meta.url), ...args], { stdio: 'inherit' });
    if (locked.status === 75) console.error('YunusPi sessions are active; installation was not replaced.');
    process.exit(locked.status ?? 1);
  }
}
let stage;
let backup, deferredState = [], movedState = [], retainStage = false;
try {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  stage = fs.mkdtempSync(path.join(path.dirname(target), '.yunuspi-install-'));
  const managedFiles = sourceInventory(source);
  const managedCoreFiles = sourceInventory(path.join(repo, 'core'), true);
  const managedDesktopFiles = fs.existsSync(path.join(repo, 'desktop')) ? sourceInventory(path.join(repo, 'desktop')) : {};
  // `stage` already exists (private, from mkdtemp). Newer Node releases make cpSync's errorOnExist reject an existing
  // destination directory itself, so copy the children: the same tree, with per-entry exist checks, on every release.
  const keepSource = file => !path.relative(source, file).split(path.sep).some(part => ['node_modules', '__pycache__'].includes(part));
  for (const name of fs.readdirSync(source)) if (keepSource(path.join(source, name))) fs.cpSync(path.join(source, name), path.join(stage, name), { recursive: true, force: false, errorOnExist: true, filter: keepSource });
  if (!win32) fs.chmodSync(stage, 0o700);
  for (const name of ['settings', 'models']) {
    const sample = path.join(repo, 'config', `${name}.example.json`);
    if (!fs.lstatSync(sample).isFile() || fs.lstatSync(sample).isSymbolicLink()) throw Error(`Missing regular public ${name} example`);
    const content = fs.readFileSync(sample, 'utf8');
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error(`Invalid public ${name} example`);
    fs.writeFileSync(path.join(stage, `${name}.json`), content, { flag: 'wx', mode: 0o600 });
  }
  if (preserveState) deferredState = carryState(target, stage, managedFiles, managedCoreFiles, managedDesktopFiles);
  const runtime = path.join(stage, 'runtime');
  fs.mkdirSync(path.join(runtime, 'scripts'), { recursive: true });
  // The mixed skills directory can contain local overrides. Keep the shipped
  // reference available without ever repairing a user's files in place.
  const rulebook = 'skills/delivery-review/SKILL.md';
  if (managedFiles[rulebook]) fs.copyFileSync(path.join(source, rulebook), path.join(runtime, 'delivery-review.md'));
  fs.writeFileSync(path.join(runtime, '.npmrc'), 'ignore-scripts=true\naudit=false\nfund=false\n');
  fs.mkdirSync(path.join(runtime, 'agent/npm'), { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'scripts/build-core.mjs']) fs.copyFileSync(path.join(repo, name), path.join(runtime, name));
  for (const name of ['README.md', 'CHANGELOG.md', 'AGENTS.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'UPSTREAM-PORTING.md']) {
    const file = path.join(repo, name);
    if (!fs.existsSync(file)) continue;
    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) throw Error(`Documentation input must be a regular file: ${name}`);
    fs.copyFileSync(file, path.join(runtime, name));
  }
  if (fs.existsSync(path.join(repo, 'docs'))) {
    const docsRoot = path.join(repo, 'docs');
    fs.cpSync(docsRoot, path.join(runtime, 'docs'), { recursive: true, filter: file => !path.relative(docsRoot, file).split(path.sep).some(part => ['node_modules', '__pycache__'].includes(part)) });
  }
  if (fs.existsSync(path.join(repo, 'desktop'))) {
    assertTree(path.join(repo, 'desktop'));
    fs.cpSync(path.join(repo, 'desktop'), path.join(runtime, 'desktop'), { recursive: true });
    fs.copyFileSync(path.join(repo, 'scripts/setup-desktop.mjs'), path.join(runtime, 'scripts/setup-desktop.mjs'));
  }
  // The repository root is the single source for installed export safeguards
  // and documentation, so the installed copy stays on the same revision as the
  // runtime. No mirror tree exists to override it.
  const templateRoot = repo;
  if (!fs.lstatSync(templateRoot).isDirectory() || fs.lstatSync(templateRoot).isSymbolicLink()) throw Error('Release template root must be a regular directory');
  const templateTarget = path.join(runtime, 'release-template');
  fs.mkdirSync(templateTarget);
  for (const name of ['.github', '.githooks', '.gitignore', '.npmrc', 'config', 'desktop', 'docs', 'scripts', 'tests', 'package.json', 'package-lock.json', 'README.md', 'CHANGELOG.md', 'AGENTS.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'UPSTREAM-PORTING.md']) {
    const file = path.join(templateRoot, name);
    if (!fs.existsSync(file)) continue;
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw Error(`Release template must be regular source: ${name}`);
    if (info.isDirectory()) assertTree(file);
    fs.cpSync(file, path.join(templateTarget, name), { recursive: true, filter: item => !path.relative(file, item).split(path.sep).some(part => ['node_modules', '__pycache__'].includes(part)) });
  }
  for (const name of ['package.json', 'package-lock.json']) {
    const file = path.join(source, 'npm', name);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(runtime, 'agent/npm', name));
  }
  fs.cpSync(path.join(repo, 'core'), path.join(runtime, 'core'), { recursive: true, filter: file => !path.relative(path.join(repo, 'core'), file).split(path.sep).some(part => ['node_modules', '__pycache__', 'dist', '.git'].includes(part)) });
  const crates = path.join(repo, 'core-rs');
  if (fs.existsSync(crates)) {
    assertTree(crates, new Set(['node_modules', '__pycache__', 'target']));
    fs.cpSync(crates, path.join(runtime, 'core-rs'), { recursive: true, filter: file => !path.relative(crates, file).split(path.sep).some(part => ['target', 'node_modules', '__pycache__', '.git'].includes(part)) });
  }
  let rustCore = { built: false, binary: null, reason: 'dependencies not installed (no --install-deps)' };
  if (deps) {
    const { runNpm } = await import('./lib/npm.mjs');
    const result = phase('npm ci', () => runNpm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', offline ? '--offline' : '--prefer-offline'], { cwd: runtime, stdio: 'inherit', timeout: 900_000 }));
    if (result.error || result.status !== 0) throw Error(`Dependency install failed: ${result.error?.message ?? result.status}`);
    const build = phase('build:core', () => runNpm(['run', 'build:core'], { cwd: runtime, stdio: 'inherit', timeout: 300000, env: { ...process.env, ...(sourceCommit ? { YUNUSPI_SOURCE_COMMIT: sourceCommit } : {}) } }));
    if (build.error || build.status !== 0) throw Error(`Owned core build failed: ${build.error?.message ?? build.status}`);
    if (fs.existsSync(path.join(runtime, 'desktop'))) {
      const desktop = phase('desktop runtime (Electron download)', () => spawnSync(process.execPath, [path.join(runtime, 'scripts/setup-desktop.mjs'), ...(offline ? ['--offline', '--source-root', repo] : [])], { cwd: runtime, stdio: 'inherit', timeout: 300_000 }));
      if (desktop.error || desktop.status !== 0) throw Error(`Desktop runtime setup failed: ${desktop.error?.message ?? desktop.status}`);
    }
  }
  if (deps) {
    const started = performance.now();
    rustCore = phase('rust core', () => buildRustCore({ runtime, offline }));
    if (rustCore.reused) console.log('Rust core reused from the exact CI build cache.');
    else if (rustCore.built) console.log(`Rust core built in ${((performance.now() - started) / 1000).toFixed(1)} s; dependencies cached in ${rustCore.targetDir}, so the next install is faster.`);
    else console.log(`Rust core not built: ${rustCore.reason}. This install runs the JavaScript core.`);
  } else if (fs.existsSync(crates)) {
    console.warn('Warning: --install-deps was not passed, so the Rust core was not built; this install defaults to the JavaScript core. Re-run with --apply --install-deps to build and enable the Rust core.');
  }
  // The default core only when it was built here, so a machine without Rust starts quietly on the JavaScript core.
  fs.writeFileSync(defaultCoreFile(stage), `${rustCore.built ? DEFAULT_CORE : 'js'}\n`);
  if (!win32) installModuleLinks(stage);
  const bin = path.join(stage, 'bin');
  fs.mkdirSync(bin);
  const launcher = launcherKind();
  if (launcher !== 'bash' && !fs.existsSync(path.join(stage, 'scripts/pi-launch.mjs'))) throw Error('The Node launcher is missing from the public agent tree.');
  if (launcher === 'cmd') writeWindowsShims(bin);
  else if (launcher === 'node-shim') writePosixNodeShims(bin);
  else {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(path.join(stage, 'bin/yunuspi'), `#!/usr/bin/env bash
set -euo pipefail
AGENT="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"
export PI_CODING_AGENT_DIR="\${PI_CODING_AGENT_DIR:-$AGENT}"
export PATH="$AGENT/bin:$PATH"
export PI_SUBAGENT_PI_BINARY="$AGENT/bin/yunuspi"
export YUNUSPI_CORE_ROOT="$AGENT/runtime/core/coding-agent"
exec /bin/bash "$AGENT/scripts/pi-launch.sh" ${quote(process.execPath)} "$YUNUSPI_CORE_ROOT/dist/cli.js" "$@"
`, { mode: 0o755 });
    fs.symlinkSync('yunuspi', path.join(stage, 'bin/pi'));
  }
  fs.writeFileSync(path.join(stage, 'installation.json'), JSON.stringify({ product: 'YunusPi', core: coreManifest.name, coreVersion: coreManifest.version, source: 'repository-owned', sourceCommit, sourceRepo: sourceRepo ?? null, sourceBranch: sourceBranch ?? null, installedAt: new Date().toISOString(), built: deps, rustCore: { binary: rustCore.binary, built: rustCore.built, ...(rustCore.built ? {} : { reason: rustCore.reason }) }, managedFiles, managedCoreFiles, managedDesktopFiles }, null, 2) + '\n', { mode: 0o600 });
  // Recheck at the mutation boundary; never follow destination symlinks.
  assertIdleCore();
  assertAncestors(target);
  if (fs.existsSync(target)) {
    if (!backupExisting || !existing) throw Error('Destination appeared during installation; refusing replacement.');
    const currentDestination = fs.lstatSync(target);
    if (currentDestination.dev !== initialDestination.dev || currentDestination.ino !== initialDestination.ino) throw Error('Destination changed during installation; refusing replacement.');
    backup = `${target}.backup-${Date.now()}-${process.pid}`;
    if (fs.existsSync(backup)) throw Error('Backup destination already exists.');
    if (!fs.lstatSync(target).isDirectory()) throw Error('Existing destination is not a directory.');
    writeInstallJournal(target, { backup, stage, entries: deferredState });
    crashPoint('after-journal');
    await renameForInstall(target, backup);
    crashPoint('after-backup');
  }
  let activated = false;
  try {
    if (backup && !win32) fs.chmodSync(backup, 0o700);
    // Avoid copying private sessions, logs, worktrees, and model environments.
    // Move each directory only after the backup rename and retain a reverse
    // journal so a failed activation can restore the prior layout.
    for (const relative of deferredState) {
      const destination = path.join(stage, relative);
      const sourceState = path.join(backup, relative);
      if (!hasLstat(sourceState) || hasLstat(destination)) throw Error(`Private state changed during installation: ${relative}`);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      await renameForInstall(sourceState, destination);
      movedState.push({ sourceState, destination });
      crashPoint(`after-move-${movedState.length}`);
    }
    if (process.env.NODE_ENV === 'test' && process.env.YUNUSPI_TEST_FAIL_AFTER_STATE_MOVE === '1')
      throw Error('Injected activation failure after private-state moves');
    crashPoint('before-activate');
    await renameForInstall(stage, target);
    crashPoint('after-activate');
    activated = true;
    if (win32) { installModuleLinks(target); repairWorkspaceLinks(target); }
    if (backup) removeInstallJournal(target);
  }
  catch (error) {
    let recoveryError;
    if (activated) {
      try { await renameForInstall(target, stage); }
      catch (restoreError) {
        retainStage = true;
        error.message += `; activation rollback failed: ${restoreError.message}; installation data retained at ${target}${backup ? ` and ${backup}` : ''}`;
        throw error;
      }
    }
    for (const { sourceState, destination } of movedState.reverse()) {
      try {
        if (process.env.NODE_ENV === 'test' && process.env.YUNUSPI_TEST_FAIL_STATE_ROLLBACK === '1')
          throw Error('Injected private-state rollback failure');
        if (hasLstat(destination) && !hasLstat(sourceState)) await renameForInstall(destination, sourceState);
      } catch (restoreError) { recoveryError ??= restoreError; }
    }
    if (backup && !fs.existsSync(target)) {
      try { await renameForInstall(backup, target); } catch (restoreError) { recoveryError ??= restoreError; }
    }
    if (recoveryError) {
      retainStage = true;
      error.message += `; private-state rollback failed: ${recoveryError.message}; staged data retained at ${stage}`;
    } else if (backup) removeInstallJournal(target);
    throw error;
  }
  if (backup) pruneAutomaticBackups(target, backup);
  const launch = win32 ? `Launch ${path.join(target, 'bin', 'yunuspi.cmd')}.` : `Launch ${target}/bin/yunuspi; add ${target}/bin to PATH.`;
  console.log(`Public files installed. ${backup ? `Previous managed installation preserved at ${backup}. ` : ''}${deps ? launch : 'Source copied only. Install dependencies and build before launching; see docs/INSTALL.md.'}`);
  if (deps && process.env.PI_EXTENSION_BUNDLES !== '0') {
    // Build every installed extension's bundle once, so the first start imports one file per extension instead of
    // recompiling each import closure through jiti. This only fills <target>/cache/extension-bundles and never
    // fails the install: the loader rebuilds lazily and falls back to jiti per extension.
    try {
      const installedLoader = path.join(target, 'runtime/core/coding-agent/dist/core/extensions/loader.js');
      const loader = await import(pathToFileURL(installedLoader).href);
      if (typeof loader.buildInstalledExtensionBundles !== 'function') throw Error(`the installed loader at ${installedLoader} has no bundle builder`);
      const summary = await loader.buildInstalledExtensionBundles(target);
      console.log(`extension bundles: ${summary.built} built, ${summary.current} current, ${summary.fallbacks.length} left to jiti`);
      for (const fallback of summary.fallbacks) console.log(`  ${path.relative(path.join(target, 'extensions'), fallback.entry)}: ${String(fallback.reason).slice(0, 240)}`);
    } catch (error) {
      console.log(`extension bundles: not built (${String(error?.message ?? error).slice(0, 300)})`);
    }
  }
  if (deps && target === path.join(os.homedir(), '.pi/agent') && fs.existsSync(path.join(target, 'runtime/desktop')) && process.platform === 'linux') {
    const registration = spawnSync(process.execPath, [path.join(target, 'runtime/scripts/setup-desktop.mjs'), '--register-only'], { stdio: 'inherit', timeout: 60_000 });
    if (registration.status !== 0) console.warn('Desktop entry registration did not complete; the installed launcher remains available.');
  }
} finally {
  try {
    if (stage && !retainStage) fs.rmSync(stage, { recursive: true, force: true });
    else if (retainStage) console.error(`Installer retained staged data for manual recovery: ${stage}`);
  } finally {
    await release?.();
  }
}
// Needle3 assets: pinned, checksummed, atomic. A missing manager (minimal
// fixture trees), offline network, or corrupt download warns and never fails
// the install: Needle degrades gracefully and repairs on demand.
if (needle && !offline) {
  try {
    const manager = await import(pathToFileURL(path.join(target, 'extensions/lib/needle-assets.mjs')).href).catch(() => null);
    if (!manager?.installAssets) {
      console.log('Needle3 assets: manager unavailable in this distribution; skipping (repair later with needle-assets.mjs).');
    } else {
      const receipt = await manager.installAssets({ agentDir: target });
      console.log(`Needle3 assets: ${receipt.installed ? receipt.note : 'already installed and verified'}.`);
    }
  } catch (error) {
    console.log(`Needle3 assets: download unavailable (${String(error?.message ?? error).slice(0, 160)}). Install continues without local semantics; repair later with: node ${target}/extensions/lib/needle-assets.mjs repair`);
  }
}
// The automatic local language model (Qwen3.5-0.8B line selection and
// relevance judgements, and SmolLM2 before it) is retired: stop and remove its
// user services and the weights preserved with local-models state.
{
  const notes = [];
  if (!win32 && path.resolve(target) === path.join(os.homedir(), '.pi', 'agent')) {
    const units = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
    for (const unit of ['pi-local-lm.service', 'pi-smol-preprocessor.service']) {
      if (!fs.existsSync(path.join(units, unit))) continue;
      spawnSync('systemctl', ['--user', 'disable', '--now', unit], { stdio: 'ignore', timeout: 20_000 });
      fs.rmSync(path.join(units, unit), { force: true });
      spawnSync('systemctl', ['--user', 'reset-failed', unit], { stdio: 'ignore', timeout: 20_000 });
      notes.push(`removed ${unit}`);
    }
    if (notes.length) spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 20_000 });
  }
  for (const dir of ['qwen3.5-0.8b', 'smollm2-135m']) {
    const assets = path.join(target, 'local-models', dir);
    if (!fs.existsSync(assets)) continue;
    fs.rmSync(assets, { recursive: true, force: true });
    notes.push(`removed local-models/${dir}`);
  }
  if (notes.length) console.log(`Retired local language model: ${notes.join('; ')}.`);
}

if (browser) {
  const runtime = path.join(target, 'runtime');
  const env = { ...process.env };
  if (win32) for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'playwright_browsers_path') delete env[key];
  }
  env.PLAYWRIGHT_BROWSERS_PATH = browserCache();
  // npm ci already installed the exact Playwright version from package-lock.json.
  const result = spawnSync(process.execPath, [path.join(runtime, 'node_modules/playwright/cli.js'), 'install', 'chromium'],
    { cwd: runtime, env, stdio: 'inherit', timeout: 300_000 });
  if (result.error || result.status !== 0) throw Error(`YunusPi was installed, but the Playwright Chromium download failed: ${result.error?.message ?? result.signal ?? result.status}`);
}
const doctor = path.join(target, 'scripts', 'doctor.mjs');
if (fs.existsSync(doctor)) {
  const result = spawnSync(process.execPath, [doctor, '--brief'], { stdio: 'inherit', timeout: 60_000 });
  if (result.error || result.signal) console.warn(`Doctor did not complete: ${result.error?.message ?? result.signal}`);
}
if (win32) {
  const psBin = path.join(target, 'bin').replaceAll("'", "''");
  console.log(`[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';${psBin}', 'User')`);
  console.log('yunuspi doctor');
}
}
