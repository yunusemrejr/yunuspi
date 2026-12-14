/**
 * LM Studio and Ollama as installed on this computer: where they are, which port
 * they use, which models are on disk, and how to start them.
 *
 * Detection only reads: a few stat calls, small JSON files and one
 * `lms ls --json`. Starting a server is a separate function that runs only when
 * the user asks (`/local-models start <id>`, the desktop Start button). Every
 * input of the machine (environment, platform, files, processes, the network)
 * arrives through `InstallDeps`, so tests cover Linux, macOS and Windows
 * without touching the real one.
 */
import { execFile, spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

export type InstallKind = 'lmstudio' | 'ollama';

export interface InstalledModel {
  /** The id the server's API uses. */
  id: string;
  display: string;
  /** The model's own context maximum, when the files say so. */
  maxContext?: number;
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  sizeBytes?: number;
}

export interface LocalInstall {
  kind: InstallKind;
  installed: boolean;
  /** The loopback address the server uses, whether or not it is running. */
  baseUrl: string;
  /** What was found and where, one short line each. */
  evidence: string[];
  /** Chat models on disk. Embedding, rerank and speech models are left out. */
  models: InstalledModel[];
  /** What the user can run to start the server. */
  startHint: string;
  /** Whether YunusPi can start it itself. */
  canStart: boolean;
}

export interface InstallDeps {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  home: string;
  /** A file or folder; undefined when it is not there. */
  stat(file: string): { dir: boolean; mtimeMs: number } | undefined;
  /** Names in a folder; undefined when it cannot be read. */
  readDir(dir: string): string[] | undefined;
  /** Text of a small file; undefined when it is missing, unreadable or larger than `maxBytes`. */
  readText(file: string, maxBytes: number): string | undefined;
  /** Run a program without a shell and collect its output. */
  run(command: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string }>;
  /** Start a program that keeps running after this one stops, with no shell. */
  spawnDetached(command: string, args: string[]): Promise<{ ok: boolean; error?: string }>;
  /** Whether the server answers a GET at this address. */
  answers(url: string, timeoutMs: number): Promise<boolean>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Embedding, rerank and speech models are not chat models; a name check is all a model on disk allows. */
export const NOT_A_CHAT_MODEL = /embed|rerank|whisper|tts/i;

export const DETECTION_TTL_MS = 60_000;
export const START_WAIT_MS = 20_000;
const LMS_TIMEOUT_MS = 5_000;
const MAX_MODELS = 512;
const MAX_DISK_FILES = 256;
const MAX_STAMP_ENTRIES = 600;
const SMALL_JSON_BYTES = 64 * 1024;
const MANIFEST_BYTES = 256 * 1024;
const DEFAULT_LMSTUDIO_PORT = 1234;
const DEFAULT_OLLAMA = 'http://127.0.0.1:11434';

const isRecord = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);
const usableId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const whole = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);

/** The host names a request to this computer may use. `host` is as a URL writes it ([::1] with brackets). */
export function isLoopbackHostname(host: string): boolean {
  return host === 'localhost' || host === 'localhost.' || host === '[::1]' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
}

function realDeps(): InstallDeps {
  return {
    env: process.env,
    platform: process.platform,
    home: os.homedir(),
    stat(file) {
      try { const info = statSync(file); return { dir: info.isDirectory(), mtimeMs: info.mtimeMs }; } catch { return undefined; }
    },
    readDir(dir) {
      try { return readdirSync(dir); } catch { return undefined; }
    },
    readText(file, maxBytes) {
      try {
        if (statSync(file).size > maxBytes) return undefined;
        return readFileSync(file, 'utf8').replace(/^﻿/, '');
      } catch { return undefined; }
    },
    run: (command, args, timeoutMs) => new Promise((resolve) => {
      execFile(command, args, { timeout: timeoutMs, maxBuffer: 4_000_000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? '') }));
    }),
    spawnDetached: (command, args) => new Promise((resolve) => {
      try {
        const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.once('error', (error) => resolve({ ok: false, error: error.message }));
        child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
      } catch (error: any) { resolve({ ok: false, error: String(error?.message ?? error) }); }
    }),
    answers: async (url, timeoutMs) => {
      try { return (await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })).ok; } catch { return false; }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

let sharedDeps: InstallDeps | undefined;
/** One set of real deps per process, so the detection cache is shared by every caller. */
const processDeps = (): InstallDeps => (sharedDeps ??= realDeps());

const pathFor = (deps: InstallDeps) => (deps.platform === 'win32' ? nodePath.win32 : nodePath.posix);

function readJson(deps: InstallDeps, file: string, maxBytes = SMALL_JSON_BYTES): any {
  const text = deps.readText(file, maxBytes);
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The folder, with each subfolder down to `depth`, as `name:mtime` pairs: any change inside moves the stamp. */
function treeStamp(deps: InstallDeps, dir: string, depth: number): string {
  const join = pathFor(deps).join;
  const parts: string[] = [];
  const walk = (folder: string, level: number): void => {
    const info = deps.stat(folder);
    if (!info?.dir || parts.length >= MAX_STAMP_ENTRIES) return;
    parts.push(`${folder}:${info.mtimeMs}`);
    if (level >= depth) return;
    for (const name of deps.readDir(folder) ?? []) walk(join(folder, name), level + 1);
  };
  walk(dir, 0);
  return parts.join('|');
}

// --- LM Studio -----------------------------------------------------------------------------------------------

interface LmStudioLocation { home: string; installed: boolean; lms?: string; port: number; baseUrl: string; evidence: string[] }

/** `~/.lmstudio`, or the folder a `.lmstudio-home-pointer` file in the home directory names. */
function lmStudioLocation(deps: InstallDeps): LmStudioLocation {
  const p = pathFor(deps);
  const pointer = deps.readText(p.join(deps.home, '.lmstudio-home-pointer'), 4096)?.trim();
  const pointed = pointer && pointer.length <= 1024 && !/[\u0000-\u001f]/.test(pointer) && p.isAbsolute(pointer) ? pointer : undefined;
  const home = pointed ?? p.join(deps.home, '.lmstudio');
  const installed = deps.stat(home)?.dir === true;
  const lmsPath = p.join(home, 'bin', deps.platform === 'win32' ? 'lms.exe' : 'lms');
  const lms = installed && deps.stat(lmsPath) ? lmsPath : undefined;
  const config = installed ? readJson(deps, p.join(home, '.internal', 'http-server-config.json')) : undefined;
  const configured = isRecord(config) ? whole(config.port) : undefined;
  const port = configured !== undefined && configured <= 65535 ? configured : DEFAULT_LMSTUDIO_PORT;
  return {
    home, installed, lms, port, baseUrl: `http://127.0.0.1:${port}`,
    evidence: installed ? [`LM Studio folder ${home}`, ...(lms ? [`lms command ${lms}`] : []), `server port ${port}`] : [],
  };
}

const lmStudioModelsDir = (deps: InstallDeps, location: LmStudioLocation): string => {
  const p = pathFor(deps);
  const settings = readJson(deps, p.join(location.home, 'settings.json'));
  const folder = isRecord(settings) ? settings.downloadsFolder : undefined;
  return typeof folder === 'string' && folder.length <= 1024 && p.isAbsolute(folder) ? folder : p.join(location.home, 'models');
};

/** The downloaded chat models, as `lms ls --json` lists them; undefined when the command fails, times out or prints something else. */
async function lmStudioModels(deps: InstallDeps, lms: string): Promise<InstalledModel[] | undefined> {
  const out = await deps.run(lms, ['ls', '--json'], LMS_TIMEOUT_MS);
  if (!out.ok) return undefined;
  let rows: unknown;
  try { rows = JSON.parse(out.stdout); } catch { return undefined; }
  if (!Array.isArray(rows)) return undefined;
  const models: InstalledModel[] = [];
  for (const row of rows.slice(0, MAX_MODELS)) {
    if (!isRecord(row) || (row.type !== 'llm' && row.type !== 'vlm') || !usableId(row.modelKey) || NOT_A_CHAT_MODEL.test(row.modelKey)) continue;
    models.push({
      id: row.modelKey,
      display: typeof row.displayName === 'string' && row.displayName ? row.displayName.slice(0, 120) : row.modelKey,
      ...(whole(row.maxContextLength) ? { maxContext: whole(row.maxContextLength) } : {}),
      ...(row.vision === true || row.type === 'vlm' ? { vision: true } : {}),
      ...(typeof row.trainedForToolUse === 'boolean' ? { tools: row.trainedForToolUse } : {}),
      ...(whole(row.sizeBytes) ? { sizeBytes: whole(row.sizeBytes) } : {}),
    });
  }
  return models;
}

/**
 * The models folder read directly, for when `lms` is missing or fails: `<publisher>/<repo>/<file>.gguf`. The model id is
 * `<publisher>/<repo>`, which LM Studio's API accepts. Nothing is opened; only names are read.
 */
function lmStudioModelsOnDisk(deps: InstallDeps, dir: string): InstalledModel[] {
  const join = pathFor(deps).join;
  const models = new Map<string, InstalledModel>();
  const folders = (folder: string) => (deps.readDir(folder) ?? []).filter((name) => deps.stat(join(folder, name))?.dir);
  let files = 0;
  for (const publisher of folders(dir)) {
    for (const repo of folders(join(dir, publisher))) {
      const id = `${publisher}/${repo}`;
      if (!usableId(id) || NOT_A_CHAT_MODEL.test(id) || models.has(id)) continue;
      for (const name of deps.readDir(join(dir, publisher, repo)) ?? []) {
        if (!/\.gguf$/i.test(name) || /^mmproj-/i.test(name) || NOT_A_CHAT_MODEL.test(name) || deps.stat(join(dir, publisher, repo, name))?.dir) continue;
        if (++files > MAX_DISK_FILES) return [...models.values()];
        models.set(id, { id, display: repo });
        break;
      }
    }
  }
  return [...models.values()];
}

// --- Ollama --------------------------------------------------------------------------------------------------

/**
 * The address OLLAMA_HOST names (`0.0.0.0`, `127.0.0.1:11434`, `http://host:port`, `:8080`, `[::1]`), moved to the
 * loopback interface when it is a bind-everything address. A host on another machine is not looked for automatically.
 */
function ollamaEndpoint(raw: string | undefined): { baseUrl: string; note?: string } {
  const text = raw?.trim();
  if (!text) return { baseUrl: DEFAULT_OLLAMA };
  const explicit = /^https?:\/\//i.exec(text)?.[0].toLowerCase();
  const scheme = explicit === 'https://' ? 'https' : 'http';
  // As Ollama itself reads OLLAMA_HOST: no scheme means port 11434, an explicit scheme without a port means 80 or 443.
  const defaultPort = !explicit ? 11434 : scheme === 'https' ? 443 : 80;
  const bare = text.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(bare) ?? /^([^:]*)(?::(\d+))?$/.exec(bare);
  if (!match) return { baseUrl: DEFAULT_OLLAMA, note: 'OLLAMA_HOST is not an address YunusPi understands' };
  const port = match[2] ? Number(match[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { baseUrl: DEFAULT_OLLAMA, note: 'OLLAMA_HOST has an invalid port' };
  const wildcard = ['', '0.0.0.0', '::', '0:0:0:0:0:0:0:0'].includes(match[1]);
  const host = wildcard ? '127.0.0.1' : match[1].includes(':') ? `[${match[1]}]` : match[1];
  if (!isLoopbackHostname(host)) return { baseUrl: DEFAULT_OLLAMA, note: `OLLAMA_HOST points at ${host}, which is not this computer; add it with /local-models add ollama` };
  return { baseUrl: `${scheme}://${host}:${port}` };
}

interface OllamaLocation {
  binary?: string;
  /** The macOS app bundle or the Windows tray app. */
  app?: string;
  snap: boolean;
  systemd: boolean;
  baseUrl: string;
  installed: boolean;
  modelDirs: string[];
  evidence: string[];
}

function ollamaLocation(deps: InstallDeps): OllamaLocation {
  const p = pathFor(deps);
  const { env, platform, home } = deps;
  const exe = platform === 'win32' ? 'ollama.exe' : 'ollama';
  // A relative entry (or an empty one, which means the working folder) would let a file in the current folder be started.
  const onPath = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter((dir) => dir && p.isAbsolute(dir)).map((dir) => p.join(dir, exe));
  const localApp = env.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
  const fixed = platform === 'win32' ? [p.join(localApp, 'Programs', 'Ollama', 'ollama.exe')]
    : platform === 'darwin' ? ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']
    : ['/snap/bin/ollama', '/usr/local/bin/ollama', '/usr/bin/ollama'];
  const binary = [...onPath, ...fixed].find((candidate) => deps.stat(candidate) && !deps.stat(candidate)?.dir);
  const bundle = platform === 'darwin' && deps.stat('/Applications/Ollama.app')?.dir ? '/Applications/Ollama.app' : undefined;
  const trayApp = platform === 'win32' ? p.join(localApp, 'Programs', 'Ollama', 'ollama app.exe') : undefined;
  const app = bundle ?? (trayApp && deps.stat(trayApp) ? trayApp : undefined);
  const snap = platform === 'linux' && (deps.stat('/snap/bin/ollama') !== undefined || deps.stat('/var/snap/ollama')?.dir === true);
  const systemd = platform === 'linux' && ['/etc/systemd/system/ollama.service', '/usr/lib/systemd/system/ollama.service'].some((unit) => deps.stat(unit));
  const endpoint = ollamaEndpoint(env.OLLAMA_HOST);
  const custom = env.OLLAMA_MODELS?.trim();
  const own = p.join(home, '.ollama', 'models');
  const snapDir = '/var/snap/ollama/common/models';
  const systemDir = '/usr/share/ollama/.ollama/models';
  // The folder the server of this install reads comes first; the others catch an install that was moved.
  const modelDirs = [...new Set([...(custom && p.isAbsolute(custom) ? [custom] : []), ...(snap ? [snapDir] : []), ...(systemd ? [systemDir] : []), own, ...(platform === 'linux' ? [snapDir, systemDir] : [])])];
  const installed = Boolean(binary || app || snap || systemd);
  return {
    binary, app, snap, systemd, baseUrl: endpoint.baseUrl, installed, modelDirs,
    evidence: installed ? [
      ...(binary ? [`ollama command ${binary}`] : []),
      ...(app ? [`Ollama app ${app}`] : []),
      ...(snap ? ['Ollama snap package'] : []),
      ...(systemd ? ['Ollama system service'] : []),
      ...(endpoint.note ? [endpoint.note] : []),
    ] : [],
  };
}

/** `registry.ollama.ai/library/llama3/8b` is `llama3:8b`; another namespace or registry stays in the name. */
export function ollamaModelName(registry: string, namespace: string, model: string, tag: string): string {
  const library = registry === 'registry.ollama.ai';
  const prefix = library ? (namespace === 'library' ? '' : `${namespace}/`) : `${registry}/${namespace}/`;
  return `${prefix}${model}:${tag}`;
}

/** The models whose manifests are in one Ollama models folder: `<dir>/manifests/<registry>/<namespace>/<model>/<tag>`. */
function ollamaManifestModels(deps: InstallDeps, dir: string): InstalledModel[] {
  const join = pathFor(deps).join;
  const models: InstalledModel[] = [];
  const base = join(dir, 'manifests');
  const folders = (folder: string) => (deps.readDir(folder) ?? []).filter((name) => deps.stat(join(folder, name))?.dir);
  for (const registry of folders(base)) {
    for (const namespace of folders(join(base, registry))) {
      for (const model of folders(join(base, registry, namespace))) {
        for (const tag of deps.readDir(join(base, registry, namespace, model)) ?? []) {
          if (models.length >= MAX_MODELS) return models;
          const file = join(base, registry, namespace, model, tag);
          if (deps.stat(file)?.dir) continue;
          const id = ollamaModelName(registry, namespace, model, tag);
          if (!usableId(id) || NOT_A_CHAT_MODEL.test(id)) continue;
          const manifest = readJson(deps, file, MANIFEST_BYTES);
          if (!isRecord(manifest)) continue;
          const layers = [manifest.config, ...(Array.isArray(manifest.layers) ? manifest.layers : [])];
          const sizeBytes = layers.reduce((sum: number, layer) => sum + (isRecord(layer) ? whole(layer.size) ?? 0 : 0), 0);
          models.push({ id, display: id, ...(sizeBytes ? { sizeBytes } : {}) });
        }
      }
    }
  }
  return models;
}

function ollamaStartHint(location: OllamaLocation, platform: NodeJS.Platform): string {
  if (location.snap) return 'sudo snap start ollama';
  if (location.systemd) return 'sudo systemctl start ollama';
  if (platform === 'darwin' && location.app) return 'open -a Ollama';
  if (platform === 'win32' && location.app) return 'Start the Ollama app';
  return 'ollama serve';
}

// --- detection -----------------------------------------------------------------------------------------------

/**
 * The addresses the two servers use on this computer, without listing any model. Cheap and synchronous, so servers can
 * be registered with the right port before the first model list is read.
 */
export function localEndpoints(deps: InstallDeps = processDeps()): { lmstudio: string; ollama: string } {
  return { lmstudio: lmStudioLocation(deps).baseUrl, ollama: ollamaEndpoint(deps.env.OLLAMA_HOST).baseUrl };
}

interface Cached { at: number; stamp: string; install: LocalInstall }
const caches = new WeakMap<InstallDeps, Map<InstallKind, Cached>>();
const inflight = new WeakMap<InstallDeps, Map<InstallKind, { stamp: string; promise: Promise<LocalInstall> }>>();

async function detectLmStudio(deps: InstallDeps, location: LmStudioLocation): Promise<LocalInstall> {
  const listed = location.lms ? await lmStudioModels(deps, location.lms) : undefined;
  const models = listed ?? (location.installed ? lmStudioModelsOnDisk(deps, lmStudioModelsDir(deps, location)) : []);
  return {
    kind: 'lmstudio', installed: location.installed, baseUrl: location.baseUrl, evidence: location.evidence, models,
    startHint: 'lms server start', canStart: location.lms !== undefined,
  };
}

function detectOllama(deps: InstallDeps, location: OllamaLocation): LocalInstall {
  let models: InstalledModel[] = [];
  const evidence = [...location.evidence];
  for (const dir of location.modelDirs) {
    const found = deps.stat(dir)?.dir ? ollamaManifestModels(deps, dir) : [];
    if (!found.length) continue;
    models = found;
    evidence.push(`models folder ${dir}`);
    break;
  }
  return {
    kind: 'ollama', installed: location.installed, baseUrl: location.baseUrl, evidence, models,
    startHint: ollamaStartHint(location, deps.platform),
    // A snap or system service has its own models folder and user; a second server run as this user would be a different one.
    canStart: location.installed && !location.snap && !location.systemd && (location.binary !== undefined || location.app !== undefined),
  };
}

/**
 * LM Studio and Ollama as installed here. The answer is kept for 60 seconds and dropped sooner when the models folder
 * of LM Studio or the manifests folder of Ollama changes.
 */
export async function detectLocalInstalls(deps: InstallDeps = processDeps()): Promise<LocalInstall[]> {
  const cache = caches.get(deps) ?? new Map<InstallKind, Cached>();
  caches.set(deps, cache);
  const running = inflight.get(deps) ?? new Map();
  inflight.set(deps, running);
  const lm = lmStudioLocation(deps);
  const ollama = ollamaLocation(deps);
  const stamps: Record<InstallKind, string> = {
    lmstudio: lm.installed ? `${lm.baseUrl}|${treeStamp(deps, lmStudioModelsDir(deps, lm), 3)}` : 'absent',
    ollama: ollama.installed ? `${ollama.baseUrl}|${ollama.modelDirs.map((dir) => treeStamp(deps, pathFor(deps).join(dir, 'manifests'), 3)).join('#')}` : 'absent',
  };
  const build: Record<InstallKind, () => Promise<LocalInstall>> = {
    lmstudio: () => detectLmStudio(deps, lm),
    ollama: async () => detectOllama(deps, ollama),
  };
  const one = (kind: InstallKind): Promise<LocalInstall> => {
    const cached = cache.get(kind);
    if (cached && cached.stamp === stamps[kind] && deps.now() - cached.at < DETECTION_TTL_MS) return Promise.resolve(cached.install);
    const pending = running.get(kind);
    if (pending?.stamp === stamps[kind]) return pending.promise;
    const promise = build[kind]().then((install) => {
      cache.set(kind, { at: deps.now(), stamp: stamps[kind], install });
      return install;
    }).finally(() => { if (running.get(kind)?.promise === promise) running.delete(kind); });
    running.set(kind, { stamp: stamps[kind], promise });
    return promise;
  };
  return Promise.all([one('lmstudio'), one('ollama')]);
}

// --- starting ------------------------------------------------------------------------------------------------

export interface StartResult { ok: boolean; message: string }

async function waitUntilAnswering(deps: InstallDeps, url: string): Promise<boolean> {
  const deadline = deps.now() + START_WAIT_MS;
  while (deps.now() < deadline) {
    if (await deps.answers(url, 1_000)) return true;
    await deps.sleep(500);
  }
  return false;
}

/**
 * Start LM Studio's server or Ollama's, because the user asked. Never goes through a shell. A snap or system-service
 * install of Ollama is not started: a server run as this user would read a different models folder, so the command
 * for the user to run is returned instead.
 */
export async function startLocalServer(kind: InstallKind, deps: InstallDeps = processDeps()): Promise<StartResult> {
  const install = (await detectLocalInstalls(deps)).find((entry) => entry.kind === kind);
  const label = kind === 'lmstudio' ? 'LM Studio' : 'Ollama';
  if (!install?.installed) return { ok: false, message: `${label} was not found on this computer.` };
  const probe = kind === 'lmstudio' ? `${install.baseUrl}/v1/models` : `${install.baseUrl}/api/version`;
  if (await deps.answers(probe, 1_000)) return { ok: true, message: `${label} is already running at ${install.baseUrl}.` };
  let command: string;
  let args: string[];
  if (kind === 'lmstudio') {
    const lms = lmStudioLocation(deps).lms;
    if (!lms) return { ok: false, message: 'The lms command of LM Studio was not found. Open LM Studio once, then start its server from the Developer tab.' };
    [command, args] = [lms, ['server', 'start']];
  } else {
    const location = ollamaLocation(deps);
    if (location.snap || location.systemd) return { ok: false, message: `Ollama runs as a system service here. Start it yourself: ${install.startHint}` };
    if (deps.platform === 'darwin' && location.app) [command, args] = ['open', ['-a', 'Ollama']];
    else if (deps.platform === 'win32' && location.app) [command, args] = [location.app, []];
    else if (location.binary) [command, args] = [location.binary, ['serve']];
    else return { ok: false, message: 'The ollama command was not found. Start Ollama yourself.' };
  }
  const started = await deps.spawnDetached(command, args);
  if (!started.ok) return { ok: false, message: `${label} could not be started: ${started.error ?? 'unknown error'}` };
  if (!(await waitUntilAnswering(deps, probe))) return { ok: false, message: `${label} did not answer at ${install.baseUrl} within ${START_WAIT_MS / 1000} s. Start it yourself: ${install.startHint}` };
  return { ok: true, message: `${label} is running at ${install.baseUrl}.` };
}
