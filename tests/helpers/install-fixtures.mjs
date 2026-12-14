// An in-memory computer for local-installs.ts: files, folders, programs and a clock, so detection and starting are tested
// for Linux, macOS and Windows without touching the real machine.
import path from 'node:path';

export const DIR = { dir: true };

/**
 * `files` maps an absolute path to its text, or to DIR for an empty folder; every parent folder exists by itself.
 * `commands` maps `program arg arg` to the stdout of a successful run (anything else fails).
 * `answering(url, calls)` says when a server answers; `started` lists the programs spawned.
 */
export function fakeInstallDeps({ platform = 'linux', home = '/home/user', env = {}, files = {}, commands = {}, answering = () => false, spawnError } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const state = { files: { ...files }, mtimes: {}, clock: 1_000_000, runs: [], started: [], asked: [] };
  const folders = () => {
    const found = new Set(Object.entries(state.files).filter(([, value]) => value === DIR).map(([file]) => file));
    for (const file of Object.keys(state.files)) for (let dir = p.dirname(file); !found.has(dir); dir = p.dirname(dir)) { found.add(dir); if (p.dirname(dir) === dir) break; }
    return found;
  };
  const deps = {
    env: { ...env }, platform, home,
    stat(file) {
      const mtimeMs = state.mtimes[file] ?? 1;
      if (typeof state.files[file] === 'string') return { dir: false, mtimeMs };
      return folders().has(file) ? { dir: true, mtimeMs } : undefined;
    },
    readDir(dir) {
      if (!folders().has(dir)) return undefined;
      return [...new Set(Object.keys(state.files).filter((file) => file !== dir && p.dirname(file) === dir).concat([...folders()].filter((folder) => folder !== dir && p.dirname(folder) === dir)).map((file) => p.basename(file)))];
    },
    readText(file, maxBytes) {
      const text = state.files[file];
      return typeof text === 'string' && text.length <= maxBytes ? text : undefined;
    },
    async run(command, args) {
      const line = [command, ...args].join(' ');
      state.runs.push(line);
      return line in commands ? { ok: true, stdout: commands[line] } : { ok: false, stdout: '' };
    },
    async spawnDetached(command, args) {
      state.started.push([command, ...args].join(' '));
      return spawnError ? { ok: false, error: spawnError } : { ok: true };
    },
    async answers(url) { state.asked.push(url); return answering(url, state); },
    now: () => state.clock,
    async sleep(ms) { state.clock += ms; },
  };
  return { deps, state };
}
