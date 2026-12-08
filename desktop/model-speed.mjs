// Speed and cache use of each model as this machine saw it, read from the person's own session
// files (the CLI's ~/.pi/agent/sessions and the desktop's transcripts). An assistant message there
// carries the tokens it produced and read from cache; its entry time minus the message's own start
// time is how long the turn took, first-token wait included. Bounded (newest files, tail of each),
// cached in a small JSON, and never needed by the picker to draw.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameReplacing } from '../core/coding-agent/src/utils/platform-fs.js';

const FILE = 'model-speed.json';
const MIN_TURNS = 5;          // fewer turns say nothing about a model
const MIN_OUTPUT = 200;       // tokens: shorter turns are mostly the wait for the first token
const MAX_TURN_MS = 600_000;  // a turn that took longer was waiting on something else
const MAX_DEPTH = 3;

const median = values => { const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; };

/** Every .jsonl under the roots (a few levels deep), newest first, at most `limit`. */
export async function newestSessionFiles(roots, limit) {
  const found = [];
  const walk = async (dir, depth) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try { found.push({ file: full, mtime: (await fs.promises.stat(full)).mtimeMs }); } catch { /* vanished */ }
      }
    }
  };
  for (const root of roots) await walk(root, 0);
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map(entry => entry.file);
}

/** The last `bytes` of a file as lines; the first line is dropped when the read started inside it. */
async function tailLines(file, bytes) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes), length = size - start, buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const lines = buffer.toString('utf8').split('\n');
    return { lines: start > 0 ? lines.slice(1) : lines, read: length };
  } finally { await handle.close(); }
}

/** One assistant entry as a turn { route, output, input, cacheRead, ms }, or null when it is not a measurable turn. */
export function turnOf(line) {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return null;
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  const message = entry?.message;
  if (entry?.type !== 'message' || message?.role !== 'assistant' || typeof message.provider !== 'string' || typeof message.model !== 'string') return null;
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return null;
  const usage = message.usage ?? {}, ended = Date.parse(entry.timestamp), ms = ended - message.timestamp;
  const count = value => (Number.isFinite(value) && value >= 0 ? value : 0);
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TURN_MS) return null;
  return { route: `${message.provider}/${message.model}`, output: count(usage.output), input: count(usage.input), cacheRead: count(usage.cacheRead), ms };
}

/** Per route: median output tokens per second over long turns, and the share of input read from cache; each only with enough turns. */
export function summarize(turns) {
  const byRoute = new Map();
  for (const turn of turns) {
    const slot = byRoute.get(turn.route) ?? { rates: [], cacheRead: 0, input: 0, cacheTurns: 0 };
    if (turn.output >= MIN_OUTPUT) slot.rates.push(turn.output / (turn.ms / 1000));
    if (turn.input + turn.cacheRead > 0) { slot.cacheRead += turn.cacheRead; slot.input += turn.input; slot.cacheTurns++; }
    byRoute.set(turn.route, slot);
  }
  const routes = {};
  for (const [route, slot] of byRoute) {
    const entry = {};
    if (slot.rates.length >= MIN_TURNS) Object.assign(entry, { tokensPerSecond: Math.round(median(slot.rates) * 10) / 10, turns: slot.rates.length });
    if (slot.cacheTurns >= MIN_TURNS) Object.assign(entry, { cacheHit: Math.round(slot.cacheRead / (slot.input + slot.cacheRead) * 1000) / 1000, cacheTurns: slot.cacheTurns });
    if (Object.keys(entry).length) routes[route] = entry;
  }
  return routes;
}

async function scan({ roots, maxFiles, tailBytes, maxTotalBytes }) {
  const turns = [];
  let total = 0, files = 0;
  for (const file of await newestSessionFiles(roots, maxFiles)) {
    if (total >= maxTotalBytes) break;
    try {
      const { lines, read } = await tailLines(file, Math.min(tailBytes, maxTotalBytes - total));
      total += read; files++;
      for (const line of lines) { const turn = turnOf(line); if (turn) turns.push(turn); }
    } catch { /* an unreadable file is skipped */ }
    await new Promise(resolve => setImmediate(resolve)); // the main process keeps answering between files
  }
  return { files, turns: turns.length, routes: summarize(turns) };
}

function writeCache(file, value) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameReplacing(tmp, file);
  } catch { try { fs.rmSync(tmp, { force: true }); } catch {} }
}
function readCache(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isFinite(parsed?.at) && parsed.routes && typeof parsed.routes === 'object' ? parsed : null;
  } catch { return null; }
}

export function createModelSpeeds({ roots, cacheDir, now = Date.now, ttlMs = 900_000, maxFiles = 60, tailBytes = 4_000_000, maxTotalBytes = 96_000_000 }) {
  const file = path.join(cacheDir, FILE);
  let inflight = null;
  const refresh = () => (inflight ??= scan({ roots, maxFiles, tailBytes, maxTotalBytes })
    .then(result => { const value = { at: now(), ...result }; writeCache(file, value); return value; })
    .finally(() => { inflight = null; }));
  return {
    // The last scan at once when there is one (a stale one starts a new scan behind it); only the very first call waits.
    async get() {
      const cached = readCache(file);
      if (cached) {
        if (now() - cached.at >= ttlMs) refresh().catch(() => {});
        return { routes: cached.routes, files: cached.files, turns: cached.turns, at: cached.at };
      }
      const fresh = await refresh();
      return { routes: fresh.routes, files: fresh.files, turns: fresh.turns, at: fresh.at };
    },
  };
}
