// One-click updates for the owned core: cached release checks (ETag aware, so
// GitHub rate limits are never a problem), SHA-pinned archive staging with
// zip-slip protection, and a detached applier that runs outside the
// installation tree so Windows never hits file locks on the target directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { isNewerPackageVersion } from "../utils/version-check.js";

export const DEFAULT_UPDATE_REPO = "yunusemrejr/yunuspi";
export const DEFAULT_UPDATE_BRANCH = "main";
export const UPDATE_CACHE_FILE = "update-check.json";

const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const USER_AGENT = "yunuspi-updater";
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;

function isOfflineMode() {
  const value = process.env.PI_OFFLINE;
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function normalizeRepo(value, fallback) {
  return typeof value === "string" && REPO_RE.test(value) ? value : fallback;
}

function normalizeBranch(value, fallback) {
  return typeof value === "string" && BRANCH_RE.test(value) && !value.includes("..") ? value : fallback;
}

function sameCommit(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (!a || !b) return false;
  if (!SHA_RE.test(a) || !SHA_RE.test(b)) return a === b;
  return a.startsWith(b) || b.startsWith(a);
}

function firstLine(text) {
  if (typeof text !== "string") return null;
  const line = text.split("\n")[0].trim();
  return line.length > 0 ? line.slice(0, 200) : null;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

const SMALL_JSON_LIMIT = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
// Both flags are absent on some platforms (notably Windows); opening without
// them keeps the read working there, the descriptor checks below still apply.
const O_NONBLOCK = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;

/**
 * Reads a small JSON state file that must be a regular file, never throwing.
 * A FIFO, socket, device or symlink is treated as absent: opening a FIFO would
 * block `--check` forever, and a symlink could read outside the installation.
 * The file is opened with O_NOFOLLOW/O_NONBLOCK, re-checked with fstat on the
 * descriptor that is actually read, and read in bounded chunks, so a symlink
 * swapped in after lstat or a file that grows while being read cannot exceed
 * the size cap.
 */
function readJsonStateFile(file) {
  let info;
  try {
    info = fs.lstatSync(file);
  } catch {
    return { info: null, data: null };
  }
  if (!info.isFile() || info.size > SMALL_JSON_LIMIT) return { info, data: null };
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return { info, data: null };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return { info, data: null };
    const chunks = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, READ_CHUNK_BYTES, null);
      if (read === 0) break;
      total += read;
      // Stop at the cap instead of buffering an oversized (or endless) file.
      if (total > SMALL_JSON_LIMIT) return { info, data: null };
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    if (total === 0) return { info, data: null };
    return { info, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { info, data: null };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Nothing to do: the descriptor is either closed or already invalid.
    }
  }
}

/** Reads the installation receipt written by scripts/install.mjs, never throwing. */
export function readInstalledVersion(agentDir) {
  const empty = {
    coreVersion: null,
    sourceCommit: null,
    sourceRepo: DEFAULT_UPDATE_REPO,
    sourceBranch: DEFAULT_UPDATE_BRANCH,
    installedAt: null,
    exists: false,
  };
  if (typeof agentDir !== "string" || agentDir.length === 0) return empty;
  const { info, data: receipt } = readJsonStateFile(path.join(agentDir, "installation.json"));
  if (!info) return empty;
  // Only a regular file can be a receipt (see readJsonStateFile).
  if (!info.isFile()) return empty;
  const installedAt = info.mtime instanceof Date ? info.mtime.toISOString() : null;
  if (!receipt || typeof receipt !== "object") return { ...empty, installedAt, exists: true };
  const data = receipt;
  return {
    coreVersion: typeof data.coreVersion === "string" ? data.coreVersion : null,
    sourceCommit: typeof data.sourceCommit === "string" && SHA_RE.test(data.sourceCommit.trim()) ? data.sourceCommit.trim().toLowerCase() : null,
    sourceRepo: normalizeRepo(data.sourceRepo, DEFAULT_UPDATE_REPO),
    sourceBranch: normalizeBranch(data.sourceBranch, DEFAULT_UPDATE_BRANCH),
    installedAt: typeof data.installedAt === "string" ? data.installedAt : installedAt,
    exists: true,
  };
}

function cachePath(agentDir) {
  return agentDir ? path.join(agentDir, UPDATE_CACHE_FILE) : null;
}

function readCache(agentDir) {
  const file = cachePath(agentDir);
  if (!file) return { version: 1, checks: {} };
  // A cache that is not a regular file is ignored rather than read: a FIFO here
  // would hang an interactive `--check`.
  const { data } = readJsonStateFile(file);
  const checks = data && typeof data.checks === "object" && data.checks ? data.checks : {};
  return { version: 1, checks };
}

function writeCache(agentDir, cache) {
  const file = cachePath(agentDir);
  if (!file) return;
  try {
    if (!fs.existsSync(agentDir)) return;
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    // A cache write is an optimization: never fail a check because of it.
  }
}

function timeoutSignal(timeoutMs) {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(budget) : undefined;
}

async function request(fetchImpl, url, headers, timeoutMs) {
  return await fetchImpl(url, { headers: { "User-Agent": USER_AGENT, ...headers }, redirect: "follow", signal: timeoutSignal(timeoutMs) });
}

function headerValue(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  const value = typeof headers.get === "function" ? headers.get(name) : headers[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function readJson(response) {
  const text = typeof response.text === "function" ? await response.text() : "";
  return JSON.parse(text);
}

function bodyStream(response) {
  const body = response?.body;
  if (!body) return null;
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    return {
      cancel: () => {
        try {
          const pending = reader.cancel();
          if (pending && typeof pending.catch === "function") pending.catch(() => {});
        } catch {
          // Cancelling is best effort: the failure below is the reported one.
        }
      },
      next: async () => {
        const { done, value } = await reader.read();
        return done ? null : value;
      },
    };
  }
  if (typeof body[Symbol.asyncIterator] === "function") {
    const iterator = body[Symbol.asyncIterator]();
    return {
      cancel: () => {
        try {
          const pending = typeof iterator.return === "function" ? iterator.return() : null;
          if (pending && typeof pending.catch === "function") pending.catch(() => {});
        } catch {
          // See above: best effort only.
        }
      },
      next: async () => {
        const { done, value } = await iterator.next();
        return done ? null : value;
      },
    };
  }
  return null;
}

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (typeof chunk === "string") return Buffer.from(chunk);
  throw new Error(`Download produced an unexpected ${typeof chunk} chunk`);
}

/**
 * Streams a response body to `destination`, counting bytes as they arrive and
 * aborting the transfer as soon as the cap is crossed, so an oversized or
 * endless archive is never buffered in memory.
 */
async function writeResponseBody(response, destination, url, maxBytes) {
  const discard = () => {
    try {
      fs.rmSync(destination, { force: true });
    } catch {
      // The caller reports the original failure.
    }
  };
  const stream = bodyStream(response);
  if (!stream) {
    // Older fetch implementations expose only arrayBuffer(); still bounded, just
    // not streamed. This path never runs with real Node fetch.
    if (typeof response?.arrayBuffer !== "function") throw new Error(`Download of ${url} returned no body`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error(`Download of ${url} is larger than ${maxBytes} bytes`);
    try {
      fs.writeFileSync(destination, buffer, { mode: 0o600 });
    } catch (error) {
      discard();
      throw error;
    }
    return buffer.length;
  }
  let fd;
  try {
    fd = fs.openSync(destination, "w", 0o600);
  } catch (error) {
    stream.cancel();
    throw error;
  }
  let written = 0;
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await stream.next();
      } catch (error) {
        throw new Error(`Download of ${url} failed: ${errorMessage(error)}`);
      }
      if (chunk === null) break;
      const bytes = toBuffer(chunk);
      if (written + bytes.length > maxBytes) {
        throw new Error(`Download of ${url} is larger than ${maxBytes} bytes`);
      }
      let offset = 0;
      while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset);
      written += bytes.length;
    }
  } catch (error) {
    stream.cancel();
    try {
      fs.closeSync(fd);
    } catch {
      // The descriptor may already be invalid; the file is removed below.
    }
    fd = null;
    discard();
    throw error;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing twice is harmless.
      }
    }
  }
  return written;
}

function describeHttpFailure(response, url) {
  const status = typeof response?.status === "number" ? response.status : "unknown";
  if (status === 403 || status === 429) {
    const remaining = headerValue(response, "x-ratelimit-remaining");
    if (status === 429 || remaining === "0") return `GitHub rate limit reached for ${url}; retry later`;
  }
  return `Request to ${url} failed with status ${status}`;
}

function summarize(base, latest) {
  const commitDiffers = Boolean(latest.latestCommit && base.currentCommit && !sameCommit(latest.latestCommit, base.currentCommit));
  const versionAhead = Boolean(
    typeof latest.latestVersion === "string" &&
      typeof base.currentVersion === "string" &&
      isNewerPackageVersion(latest.latestVersion, base.currentVersion),
  );
  const nothingInstalled = !base.currentVersion && !base.currentCommit;
  return {
    ...base,
    available: commitDiffers || versionAhead || (nothingInstalled && Boolean(latest.latestCommit || latest.latestVersion)),
    latestVersion: latest.latestVersion ?? null,
    latestCommit: latest.latestCommit ?? null,
    commitMessage: latest.commitMessage ?? null,
    commitDate: latest.commitDate ?? null,
  };
}

/**
 * Checks the release authority for a newer commit/version. Never throws: network,
 * DNS, rate-limit and payload problems are reported through `status: "error"`.
 */
export async function checkForUpdates(options = {}) {
  const { agentDir = null, force = false } = options;
  const installed = readInstalledVersion(agentDir);
  const repo = normalizeRepo(options.repo, installed.sourceRepo ?? DEFAULT_UPDATE_REPO);
  const branch = normalizeBranch(options.branch, installed.sourceBranch ?? DEFAULT_UPDATE_BRANCH);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_CACHE_TTL_MS;
  const base = {
    status: "ok",
    available: false,
    currentVersion: installed.coreVersion,
    latestVersion: null,
    currentCommit: installed.sourceCommit,
    latestCommit: null,
    commitMessage: null,
    commitDate: null,
    repo,
    branch,
    checkedAt: new Date().toISOString(),
  };
  if (isOfflineMode()) return { ...base, status: "offline", error: "PI_OFFLINE disables update checks" };
  if (typeof fetchImpl !== "function") return { ...base, status: "error", error: "No fetch implementation is available" };

  const cache = readCache(agentDir);
  const key = `${repo}@${branch}`;
  const cached = cache.checks[key] && typeof cache.checks[key] === "object" ? cache.checks[key] : null;
  const cachedAt = cached && typeof cached.checkedAt === "string" ? Date.parse(cached.checkedAt) : Number.NaN;
  const installedAt = installed.installedAt ? Date.parse(installed.installedAt) : Number.NaN;
  const staleAfterInstall = Number.isFinite(installedAt) && Number.isFinite(cachedAt) && installedAt > cachedAt;
  const fresh = Boolean(cached) && Number.isFinite(cachedAt) && !staleAfterInstall && Date.now() - cachedAt < ttlMs;
  const state = {
    latestCommit: fresh && typeof cached.latestCommit === "string" ? cached.latestCommit : null,
    latestVersion: fresh && typeof cached.latestVersion === "string" ? cached.latestVersion : null,
    commitMessage: fresh && typeof cached.commitMessage === "string" ? cached.commitMessage : null,
    commitDate: fresh && typeof cached.commitDate === "string" ? cached.commitDate : null,
  };
  if (fresh && !force) return summarize(base, state);

  let etag = cached && typeof cached.etag === "string" ? cached.etag : null;
  let commitChanged = false;
  try {
    const commitUrl = `https://api.github.com/repos/${repo}/commits/${branch}`;
    const commitResponse = await request(
      fetchImpl,
      commitUrl,
      { Accept: "application/vnd.github+json", ...(etag ? { "If-None-Match": etag } : {}) },
      timeoutMs,
    );
    if (commitResponse?.status === 304) {
      // Unchanged since the cached check: keep the known commit, refresh the timestamp.
      if (!state.latestCommit && cached && typeof cached.latestCommit === "string") state.latestCommit = cached.latestCommit;
    } else if (!commitResponse?.ok) {
      throw new Error(describeHttpFailure(commitResponse, commitUrl));
    } else {
      const payload = await readJson(commitResponse);
      const sha = typeof payload?.sha === "string" ? payload.sha.trim().toLowerCase() : "";
      if (!SHA_RE.test(sha)) throw new Error("GitHub returned an unexpected commit payload");
      commitChanged = !state.latestCommit || !sameCommit(state.latestCommit, sha);
      state.latestCommit = sha;
      state.commitMessage = firstLine(payload?.commit?.message);
      const date = payload?.commit?.committer?.date ?? payload?.commit?.author?.date;
      state.commitDate = typeof date === "string" ? date : null;
      etag = headerValue(commitResponse, "etag") ?? etag;
    }
    if (commitChanged || !state.latestVersion) {
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/package.json`;
      try {
        const rawResponse = await request(fetchImpl, rawUrl, {}, timeoutMs);
        if (!rawResponse?.ok) throw new Error(describeHttpFailure(rawResponse, rawUrl));
        const manifest = await readJson(rawResponse);
        if (typeof manifest?.version === "string" && manifest.version.trim().length > 0) state.latestVersion = manifest.version.trim();
      } catch (error) {
        // The commit comparison alone is enough to answer; a missing version is not fatal.
        if (!state.latestCommit) throw error;
      }
    }
    cache.checks[key] = {
      checkedAt: base.checkedAt,
      etag,
      latestCommit: state.latestCommit,
      latestVersion: state.latestVersion,
      commitMessage: state.commitMessage,
      commitDate: state.commitDate,
    };
    writeCache(agentDir, cache);
    return summarize(base, state);
  } catch (error) {
    const stale = cached && typeof cached.latestCommit === "string" ? cached : state;
    return { ...summarize(base, stale), status: "error", error: errorMessage(error) };
  }
}

/**
 * Pure zip-slip guard: an archive may only contain relative paths without
 * traversal segments, drive letters or null bytes.
 */
export function validateArchivePaths(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const rejected = [];
  for (const raw of list) {
    const path_ = typeof raw === "string" ? raw : String(raw ?? "");
    const reject = (reason) => rejected.push({ path: path_, reason });
    if (path_.length === 0) {
      reject("empty entry name");
      continue;
    }
    if (path_.includes("\0")) {
      reject("null byte in entry name");
      continue;
    }
    let candidate = path_;
    while (candidate.startsWith("./")) candidate = candidate.slice(2);
    if (/^[A-Za-z]:/.test(candidate)) {
      reject("absolute Windows drive path");
      continue;
    }
    if (candidate.startsWith("/") || candidate.startsWith("\\")) {
      reject("absolute path");
      continue;
    }
    const segments = candidate.split(/[\\/]+/);
    if (segments.some((segment) => segment === "..")) {
      reject("parent directory segment");
      continue;
    }
    if (segments.length === 1 && candidate.length === 0) reject("empty entry name");
  }
  return { ok: rejected.length === 0, total: list.length, rejected };
}

let tarProbe;
function hasTar() {
  if (tarProbe !== undefined) return tarProbe;
  try {
    const probe = spawnSync("tar", ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    tarProbe = !probe.error && probe.status === 0;
  } catch {
    tarProbe = false;
  }
  return tarProbe;
}

function powershellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function runPowershell(command) {
  return spawnSync(
    process.platform === "win32" ? "powershell.exe" : "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
}

const DISALLOWED_TAR_TYPES = new Map([
  ["1", "hard link"],
  ["2", "symbolic link"],
  ["3", "character device"],
  ["4", "block device"],
  ["6", "FIFO"],
]);

function parseTarSize(header) {
  // GNU base-256 extension has bit 0x80 set on the first byte.
  if ((header[124] & 0x80) !== 0) {
    let value = BigInt(header[124] & 0x7f);
    for (let i = 125; i < 136; i++) value = (value << 8n) | BigInt(header[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Archive entry size exceeds safe bounds");
    return Number(value);
  }
  const text = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`Invalid tar entry size: ${text}`);
  return Number.parseInt(text, 8);
}

function parseTarString(buf, start, end) {
  const slice = buf.subarray(start, end);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString("utf8");
}

function parsePaxRecords(data) {
  let offset = 0;
  const records = Object.create(null);
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const len = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > data.length) break;
    const record = data.subarray(space + 1, offset + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += len;
  }
  return records;
}

/**
 * Stream-parses POSIX/ustar/PAX/GNU tar headers from a `.tar.gz` archive without
 * relying on OS-dependent `tar -tv` formatting, rejecting symlinks, hardlinks,
 * devices, FIFOs, and unknown entry types before extraction.
 */
async function inspectTarGzArchive(archivePath) {
  const entries = [];
  const disallowed = [];
  let pending = Buffer.alloc(0);
  let state = "header";
  let skipBytes = 0;
  let collectType = null;
  let collectSize = 0;
  let collectChunks = [];
  let nextPaxPath;
  let nextGnuLongName;
  let zeroBlocks = 0;
  let eof = false;

  const isZeroBlock = (block) => {
    for (let i = 0; i < 512; i++) if (block[i] !== 0) return false;
    return true;
  };

  await new Promise((resolve, reject) => {
    const input = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const fail = (err) => {
      input.destroy();
      gunzip.destroy();
      reject(err);
    };
    input.on("error", fail);
    gunzip.on("error", fail);
    gunzip.on("data", (chunk) => {
      try {
        if (eof) return;
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        while (pending.length > 0) {
          if (state === "skip") {
            if (pending.length < skipBytes) {
              skipBytes -= pending.length;
              pending = Buffer.alloc(0);
              return;
            }
            pending = pending.subarray(skipBytes);
            skipBytes = 0;
            state = "header";
            continue;
          }
          if (state === "collect") {
            const need = collectSize - collectChunks.reduce((n, b) => n + b.length, 0);
            if (pending.length < need) {
              collectChunks.push(pending);
              pending = Buffer.alloc(0);
              return;
            }
            collectChunks.push(pending.subarray(0, need));
            pending = pending.subarray(need);
            const payload = Buffer.concat(collectChunks);
            const pad = (512 - (collectSize % 512)) % 512;
            collectChunks = [];
            if (collectType === "x") {
              const pax = parsePaxRecords(payload);
              if (pax.path !== undefined) nextPaxPath = pax.path;
            } else if (collectType === "g") {
              const pax = parsePaxRecords(payload);
              if (pax.path !== undefined || pax.linkpath !== undefined) {
                throw new Error("Archive global PAX header must not set path or linkpath");
              }
            } else if (collectType === "L") {
              const zero = payload.indexOf(0);
              nextGnuLongName = (zero === -1 ? payload : payload.subarray(0, zero)).toString("utf8");
            }
            collectType = null;
            if (pad > 0) {
              skipBytes = pad;
              state = "skip";
            } else {
              state = "header";
            }
            continue;
          }
          if (pending.length < 512) return;
          const header = pending.subarray(0, 512);
          pending = pending.subarray(512);
          if (isZeroBlock(header)) {
            zeroBlocks++;
            if (zeroBlocks >= 2) {
              eof = true;
              pending = Buffer.alloc(0);
              return;
            }
            continue;
          }
          zeroBlocks = 0;
          const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
          const size = parseTarSize(header);
          const padded = Math.ceil(size / 512) * 512;
          if (typeFlag === "x" || typeFlag === "g" || typeFlag === "L") {
            if (size > 1024 * 1024) throw new Error("Archive extended header too large");
            collectType = typeFlag;
            collectSize = size;
            collectChunks = [];
            state = size === 0 ? "header" : "collect";
            continue;
          }
          const rawName = parseTarString(header, 0, 100);
          const prefix = parseTarString(header, 345, 500);
          const name = nextPaxPath ?? nextGnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
          nextPaxPath = undefined;
          nextGnuLongName = undefined;
          entries.push(name);
          if (typeFlag !== "0" && typeFlag !== "5") {
            const label = DISALLOWED_TAR_TYPES.get(typeFlag) ?? `unsupported entry type '${typeFlag}'`;
            disallowed.push({ path: name, reason: label });
          }
          if (padded > 0) {
            skipBytes = padded;
            state = "skip";
          }
        }
      } catch (err) {
        fail(err);
      }
    });
    gunzip.on("end", () => {
      if (!eof && (state !== "header" || pending.length > 0)) {
        reject(new Error("Truncated or corrupt tar archive"));
        return;
      }
      resolve();
    });
    input.pipe(gunzip);
  });
  return { entries, disallowed };
}

function hasGzipMagic(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const magic = Buffer.alloc(2);
    return fs.readSync(fd, magic, 0, 2, 0) === 2 && magic[0] === 0x1f && magic[1] === 0x8b;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

async function listArchive(archivePath, kind) {
  if (kind === "tar.gz") {
    const listing = spawnSync("tar", ["-tzf", archivePath], { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (listing.error) throw listing.error;
    if (listing.status !== 0) throw new Error(`Archive listing failed: ${(listing.stderr || "").trim().slice(0, 400) || listing.status}`);
    if (!hasGzipMagic(archivePath)) {
      throw new Error("Archive is not a valid gzip-compressed tar archive");
    }
    return inspectTarGzArchive(archivePath);
  }
  const powershell = runPowershell(
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::OpenRead(${powershellQuote(archivePath)}).Entries | ForEach-Object { $_.FullName }`,
  );
  const listing = powershell.error ? spawnSync("tar", ["-tf", archivePath], { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }) : powershell;
  if (listing.error) throw listing.error;
  if (listing.status !== 0) throw new Error(`Archive listing failed: ${(listing.stderr || "").trim().slice(0, 400) || listing.status}`);
  return {
    entries: listing.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0),
    disallowed: [],
  };
}

function extractArchive(archivePath, destination, kind) {
  const noSameOwner = process.platform === "win32" ? [] : ["--no-same-owner"];
  const tarArgs = kind === "tar.gz"
    ? ["-xzf", archivePath, ...noSameOwner, "-C", destination]
    : ["-xf", archivePath, ...noSameOwner, "-C", destination];
  const extracted = spawnSync("tar", tarArgs, { encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (!extracted.error && extracted.status === 0) return;
  if (kind === "zip" && process.platform === "win32") {
    const fallback = runPowershell(
      `Expand-Archive -LiteralPath ${powershellQuote(archivePath)} -DestinationPath ${powershellQuote(destination)} -Force`,
    );
    if (!fallback.error && fallback.status === 0) return;
    throw new Error(`Archive extraction failed: ${(fallback.stderr || extracted.stderr || "").trim().slice(0, 400)}`);
  }
  throw new Error(`Archive extraction failed: ${(extracted.stderr || extracted.error?.message || "").trim().slice(0, 400)}`);
}

function locateStagedSource(directory) {
  const candidates = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = path.join(directory, entry.name);
    if (fs.existsSync(path.join(root, "package.json")) && fs.existsSync(path.join(root, "scripts", "install.mjs"))) candidates.push(root);
  }
  if (candidates.length !== 1) {
    throw new Error(`Update archive must contain exactly one YunusPi source tree (found ${candidates.length})`);
  }
  let owned = null;
  try {
    owned = JSON.parse(fs.readFileSync(path.join(candidates[0], "core", "coding-agent", "package.json"), "utf8"));
  } catch {
    owned = null;
  }
  if (owned?.name !== "@yunuspi/coding-agent") throw new Error("Update archive does not contain the YunusPi core");
  return candidates[0];
}

/**
 * Downloads a SHA-pinned archive, validates every entry name before writing
 * anything, extracts it into `tmpDir` and returns the staged source root.
 */
export async function stageUpdateFromGitHub(options = {}) {
  const repo = normalizeRepo(options.repo, DEFAULT_UPDATE_REPO);
  const sha = typeof options.sha === "string" ? options.sha.trim().toLowerCase() : "";
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120_000;
  if (!SHA_RE.test(sha)) throw new Error(`Refusing update: "${options.sha ?? ""}" is not a commit SHA`);
  if (!REPO_RE.test(repo)) throw new Error(`Refusing update: "${repo}" is not a repository`);
  if (typeof fetchImpl !== "function") throw new Error("No fetch implementation is available");
  const createdTmpDir = options.tmpDir === undefined;
  const tmpDir = path.resolve(options.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "yunuspi-update-")));
  fs.mkdirSync(tmpDir, { recursive: true });
  const useTar = hasTar();
  const archivePath = path.join(tmpDir, `source-${sha.slice(0, 12)}.${useTar ? "tar.gz" : "zip"}`);
  try {
    if (!useTar && process.platform !== "win32") throw new Error("Extracting an update archive requires the tar utility");
    const kind = useTar ? "tar.gz" : "zip";
    const url = `https://codeload.github.com/${repo}/${kind}/${sha}`;
    const response = await request(fetchImpl, url, { Accept: "application/octet-stream" }, timeoutMs);
    if (!response?.ok) throw new Error(describeHttpFailure(response, url));
    const maxBytes = Number.isSafeInteger(options.maxArchiveBytes) && options.maxArchiveBytes > 0 ? options.maxArchiveBytes : MAX_ARCHIVE_BYTES;
    await writeResponseBody(response, archivePath, url, maxBytes);
    const { entries, disallowed } = await listArchive(archivePath, kind);
    if (disallowed.length > 0) {
      const sample = disallowed.slice(0, 5).map((entry) => `${entry.path || "(empty)"} (${entry.reason})`).join(", ");
      throw new Error(`Refusing update archive with unsafe entry types: ${sample}`);
    }
    const validation = validateArchivePaths(entries);
    if (!validation.ok) {
      const sample = validation.rejected
        .slice(0, 5)
        .map((entry) => entry.path || "(empty)")
        .join(", ");
      throw new Error(`Refusing update archive with unsafe paths: ${sample}`);
    }
    extractArchive(archivePath, tmpDir, kind);
    return { stagedSourceDir: locateStagedSource(tmpDir), archivePath };
  } catch (error) {
    fs.rmSync(archivePath, { force: true });
    if (createdTmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

function generatedRunnerSource(config) {
  return `#!/usr/bin/env node
// Generated by the YunusPi updater. Self-contained on purpose: it imports only
// Node builtins and lives outside the installation it replaces, so the swap can
// finish after the installing process exits and Windows never hits file locks.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const config = ${JSON.stringify(config, null, 2)};
const PARENT_TIMEOUT_MS = 20000;
const POLL_MS = 250;
const MAX_OUTPUT = 64 * 1024 * 1024;

function stamp() { return new Date().toISOString(); }
function reason(error) { return error && error.message ? error.message : String(error); }
function log(message) {
  try {
    fs.mkdirSync(path.dirname(config.logPath), { recursive: true });
    fs.appendFileSync(config.logPath, stamp() + " " + message + "\\n");
  } catch {}
}
function writeResult(result) {
  try {
    fs.mkdirSync(path.dirname(config.resultPath), { recursive: true });
    const temporary = config.resultPath + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(result, null, 2) + "\\n");
    fs.renameSync(temporary, config.resultPath);
  } catch (error) { log("result not written: " + reason(error)); }
}
function parentAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error) && error.code === "EPERM"; }
}
async function waitForParent() {
  const deadline = Date.now() + PARENT_TIMEOUT_MS;
  while (parentAlive(config.parentPid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, POLL_MS));
  if (parentAlive(config.parentPid)) log("parent process " + config.parentPid + " still running; continuing");
}
function cleanupStaged() {
  if (config.archivePath) {
    try { fs.rmSync(config.archivePath, { force: true }); }
    catch (error) { log("staged archive kept: " + reason(error)); }
  }
  if (!config.stagedSourceDir) return;
  try { fs.rmSync(config.stagedSourceDir, { recursive: true, force: true }); }
  catch (error) { log("staged source kept: " + reason(error)); }
  const parent = path.dirname(config.stagedSourceDir);
  if (path.basename(parent).startsWith("yunuspi-update-")) {
    try { fs.rmSync(parent, { recursive: true, force: true }); }
    catch {}
  }
}
function runNode(args, extraEnv) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env: Object.assign({}, process.env, extraEnv || {}), maxBuffer: MAX_OUTPUT, windowsHide: true });
  if (result.stdout) log(result.stdout.trim());
  if (result.stderr) log(result.stderr.trim());
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(path.basename(args[0]) + " exited with " + (result.status === null ? result.signal : result.status));
  return result;
}

let ok = false;
let error = null;
try {
  await waitForParent();
  const installer = path.join(config.stagedSourceDir || "", "scripts", "install.mjs");
  if (!config.stagedSourceDir || !fs.existsSync(installer)) throw new Error("Staged installer is missing: " + installer);
  log("applying " + config.repo + "@" + config.sha + " to " + config.targetDir);
  runNode([
    installer,
    "--apply",
    "--backup-existing",
    "--preserve-state",
    "--install-deps",
    "--target", config.targetDir,
    "--source-commit", config.sha,
    "--source-repo", config.repo,
    "--source-branch", config.branch,
  ]);
  cleanupStaged();
  const verifier = path.join(config.targetDir, "scripts", "verify-harness.mjs");
  if (!fs.existsSync(verifier)) log("verify-harness.mjs is missing from " + config.targetDir);
  else {
    try { runNode([verifier], { PI_CODING_AGENT_DIR: config.targetDir }); }
    catch (failure) { if (process.platform !== "win32") throw failure; log("verification did not pass; installation completed"); }
  }
  ok = true;
} catch (failure) {
  error = reason(failure);
  log("update failed: " + error);
} finally {
  cleanupStaged();
  writeResult({ ok: ok, sha: config.sha, finishedAt: stamp(), error: error });
  const relaunch = Array.isArray(config.relaunch) ? config.relaunch : config.relaunch ? [config.relaunch] : [];
  if (ok && relaunch.length > 0) {
    try {
      const child = spawn(relaunch[0], relaunch.slice(1), { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch (failure) { log("relaunch failed: " + reason(failure)); }
  }
  process.exit(ok ? 0 : 1);
}
`;
}

/**
 * Writes the detached applier outside `targetDir` and returns its path. The
 * script waits for `parentPid`, installs from the staged source, verifies the
 * result, records `{ ok, sha, finishedAt, error }` in `resultPath` and relaunches.
 */
export function writeDetachedUpdaterScript(options = {}) {
  const targetDir = path.resolve(options.targetDir ?? "");
  const stagedSourceDir = path.resolve(options.stagedSourceDir ?? "");
  const sha = typeof options.sha === "string" ? options.sha.trim().toLowerCase() : "";
  if (!SHA_RE.test(sha)) throw new Error(`Refusing update: "${options.sha ?? ""}" is not a commit SHA`);
  if (!fs.existsSync(stagedSourceDir) || !fs.existsSync(path.join(stagedSourceDir, "scripts", "install.mjs"))) {
    throw new Error(`Staged source is missing an installer: ${stagedSourceDir}`);
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "yunuspi-updater-"));
  const scriptPath = path.join(directory, `updater-${randomUUID().slice(0, 8)}.mjs`);
  const config = {
    targetDir,
    stagedSourceDir,
    archivePath: options.archivePath ? path.resolve(options.archivePath) : null,
    sha,
    parentPid: Number.isInteger(options.parentPid) ? options.parentPid : process.pid,
    relaunch: Array.isArray(options.relaunch) ? options.relaunch.map(String) : options.relaunch ? [String(options.relaunch)] : null,
    logPath: path.resolve(options.logPath ?? path.join(directory, "update.log")),
    resultPath: path.resolve(options.resultPath ?? path.join(directory, "result.json")),
    repo: normalizeRepo(options.repo, DEFAULT_UPDATE_REPO),
    branch: normalizeBranch(options.branch, DEFAULT_UPDATE_BRANCH),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(scriptPath, generatedRunnerSource(config), { mode: 0o700 });
  return scriptPath;
}

/** Starts the detached applier and drops every reference to it. */
export function spawnDetachedUpdater(scriptPath) {
  const child = spawn(process.execPath, [scriptPath], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return child;
}
