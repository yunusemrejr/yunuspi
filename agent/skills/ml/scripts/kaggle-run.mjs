#!/usr/bin/env node
// Runs ML jobs on Kaggle's free accelerators through the official `kaggle` CLI: write the kernel
// metadata, push, wait with backoff, fetch the output. Start `run` as one background command and
// read its compact result instead of polling the status turn by turn.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

export const ACCELERATORS = ["NvidiaTeslaT4", "NvidiaL4", "NvidiaTeslaA100", "TpuV5E8", "TpuV6E8"];
export const EXIT = { ok: 0, fail: 1, error: 2, timeout: 3 };

const INSTALL_STEP = "run: uv tool install kaggle --with six";
const LOGIN_STEP = "ask the user to run: kaggle auth login";
const TERMINAL = new Set(["complete", "error", "cancel"]);
const MAX_STATUS_FAILURES = 3;
const MAX_FILE_LINES = 20;
const MAX_CAPTURE = 32 * 1024 * 1024;
const LOG_LINES = 40;
const LOG_WIDTH = 300;
const LOG_CHARS = { complete: 1600, error: 6000 };

const OWNER_RE = /^[A-Za-z0-9][\w-]*$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REF_RE = /^[A-Za-z0-9][\w-]*\/[A-Za-z0-9][\w-]*$/;
const DATASET_RE = /^[A-Za-z0-9][\w-]*\/[A-Za-z0-9][\w.-]*(?:\/\d+)?$/;
const COMPETITION_RE = /^[a-z0-9][a-z0-9-]*$/;
const MODEL_RE = /^[\w.-]+\/[\w.-]+\/[\w.-]+\/[\w.-]+\/\d+$/;

/** An expected failure: the message goes to stderr and `code` becomes the exit code. */
export class Fail extends Error {
  constructor(message, code = EXIT.fail) {
    super(message);
    this.code = code;
  }
}

const clip = (text, width) => (text.length > width ? `${text.slice(0, width - 1)}…` : text);
const posix = (p) => p.split(path.sep).join("/");

// ---------- pure helpers ----------

/** Reads `kaggle kernels status` text. Matches case-insensitively and never fixes the enum:
 *  anything unrecognised counts as running (known: false). */
export function parseStatus(text) {
  const out = String(text ?? "");
  const quoted = (/\bhas status\b[\s:=]*"?([^"\n]*)/i.exec(out) ?? /\bstatus\b[\s:=]*"?([^"\n]*)/i.exec(out))?.[1];
  const label = (quoted ?? out.split("\n")[0]).trim();
  const l = label.toLowerCase();
  const state = /cancel/.test(l) ? "cancel" : /error|fail/.test(l) ? "error" : /complete/.test(l) ? "complete" : /queue/.test(l) ? "queued" : /running/.test(l) ? "running" : null;
  const message = /failure message[\s:=]*"?([^\n]*?)"?\s*$/im.exec(out)?.[1]?.trim() || undefined;
  return { state: state ?? "running", known: state !== null, label, message };
}

const statusKey = (st) => (st.known ? st.state : `?${st.label.toLowerCase()}`);

function statusText(st) {
  if (!st.known) return `status "${clip(st.label, 80)}" (not recognised, treated as running)`;
  return st.message ? `${st.state}: ${clip(st.message, 200)}` : st.state;
}

export const slugFromTitle = (title) => String(title).trim().toLowerCase().replace(/\s+/g, "-");

/** Delay before poll number `attempt` (0-based): 15 s, 60 s, then 120 s. */
export function backoffMs(attempt, { minMs = 15_000, maxMs = 120_000, factor = 4 } = {}) {
  return Math.min(maxMs, minMs * factor ** attempt);
}

/** `KAGGLE_RUN_POLL_MS` fixes every delay (used to shrink waits in tests). */
export function pollDelayMs(attempt, env = process.env) {
  const raw = env.KAGGLE_RUN_POLL_MS;
  if (raw === undefined || raw === "") return backoffMs(attempt);
  const fixed = Number(raw);
  if (!Number.isFinite(fixed) || fixed <= 0) throw new Fail(`KAGGLE_RUN_POLL_MS: expected a positive number of milliseconds, arrived ${JSON.stringify(raw)}`);
  return fixed;
}

/** Log text as lines: unwraps Kaggle's JSON array of {stream_name, time, data}, drops colour
 *  codes, keeps the last frame of carriage-return progress bars, drops blank lines. */
export function logLines(raw) {
  let text = String(raw ?? "");
  if (text.trimStart().startsWith("[")) {
    try {
      const entries = JSON.parse(text);
      if (Array.isArray(entries) && entries.length && entries.every((e) => typeof e?.data === "string")) text = entries.map((e) => e.data).join("");
    } catch {
      // not JSON: use the text as it is
    }
  }
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.replace(/\r+$/, "").split("\r").pop())
    .filter((line) => line.trim());
}

/** Last `lines` log lines, each clipped to `width`, dropping the oldest until under `maxChars`. */
export function tailLines(raw, { lines = LOG_LINES, width = LOG_WIDTH, maxChars = Infinity } = {}) {
  const kept = logLines(raw).slice(-lines).map((line) => clip(line, width));
  while (kept.length > 1 && kept.join("\n").length > maxChars) kept.shift();
  return kept;
}

export function formatElapsed(totalSec) {
  const s = Math.max(0, Math.round(totalSec));
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export function parseConfigUsername(text) {
  const name = /^\s*-?\s*username\s*[:=]\s*(\S+)\s*$/im.exec(String(text ?? ""))?.[1];
  return name && name.toLowerCase() !== "none" ? name : null;
}

export function acceleratorWarning(accelerator) {
  return ACCELERATORS.includes(accelerator) ? null : `unknown accelerator ${JSON.stringify(accelerator)}; known: ${ACCELERATORS.join(", ")}. Kaggle will reject it if it is not available`;
}

/** Where Kaggle credentials can come from here. Looks at names and paths only, never at contents. */
export function detectCredentials({ env = process.env, home = os.homedir(), platform = process.platform, isFile = isNonEmptyFile } = {}) {
  if (env.KAGGLE_API_TOKEN) return { found: true, source: "KAGGLE_API_TOKEN env" };
  const dirs = [env.KAGGLE_CONFIG_DIR, path.join(home, ".kaggle"), platform === "linux" ? path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "kaggle") : null].filter(Boolean);
  const files = [
    ["access_token", "access token"],
    ["access_token.txt", "access token"],
    ["credentials.json", "kaggle auth login"],
    ["kaggle.json", "legacy API key"],
  ];
  for (const [file, kind] of files) {
    for (const dir of dirs) {
      const candidate = path.join(dir, file);
      if (isFile(candidate)) return { found: true, source: `${candidate} (${kind})` };
    }
  }
  if (env.KAGGLE_USERNAME && env.KAGGLE_KEY) return { found: true, source: "KAGGLE_USERNAME and KAGGLE_KEY env (legacy API key)" };
  return { found: false, source: null };
}

function isNonEmptyFile(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** kernel-metadata.json content for `init`. Collects every problem into one error. */
export function buildMetadata({ owner, title, codeFile, accelerator, internet = false, isPublic = false, datasets = [], competitions = [], models = [] }) {
  const problems = [];
  const warnings = [];
  const expect = (what, expected, arrived) => problems.push(`${what}: expected ${expected}, arrived ${JSON.stringify(arrived)}`);

  if (!OWNER_RE.test(owner ?? "")) expect("owner", "letters, digits, '-' or '_'", owner);
  const slug = slugFromTitle(title ?? "");
  if ((title ?? "").trim().length < 5) expect("title", "at least 5 characters", title);
  else if (!SLUG_RE.test(slug)) expect("title", `a title whose slug uses only a-z, 0-9 and '-' (slug is ${JSON.stringify(slug)})`, title);

  const ext = path.extname(codeFile ?? "").toLowerCase();
  if (ext !== ".py" && ext !== ".ipynb") expect("--code", "a .py script or .ipynb notebook", codeFile);

  if (accelerator) {
    const warning = acceleratorWarning(accelerator);
    if (warning) warnings.push(warning);
  }
  for (const d of datasets) if (!DATASET_RE.test(d)) expect("--dataset", "owner/slug", d);
  for (const c of competitions) if (!COMPETITION_RE.test(c)) expect("--competition", "a competition slug (a-z, 0-9, '-')", c);
  for (const m of models) if (!MODEL_RE.test(m)) expect("--model", "owner/model/framework/instance/version", m);
  if (problems.length) throw new Fail(problems.join("\n"));

  const metadata = {
    id: `${owner}/${slug}`,
    title: title.trim(),
    code_file: codeFile,
    language: "python",
    kernel_type: ext === ".ipynb" ? "notebook" : "script",
    is_private: !isPublic,
    enable_gpu: Boolean(accelerator && /^nvidia/i.test(accelerator)),
    enable_internet: internet,
    ...(accelerator ? { machine_shape: accelerator } : {}),
    dataset_sources: datasets,
    competition_sources: competitions,
    kernel_sources: [],
    model_sources: models,
  };
  return { metadata, warnings };
}

/** Checks a kernel-metadata.json read from disk before `run` pushes it. */
export function checkRunMetadata(meta) {
  const id = meta?.id;
  if (typeof id !== "string" || !REF_RE.test(id)) throw new Fail(`kernel-metadata.json id: expected "owner/slug", arrived ${JSON.stringify(id)}`);
  if (typeof meta.code_file !== "string" || !meta.code_file) throw new Fail(`kernel-metadata.json code_file: expected a file name, arrived ${JSON.stringify(meta.code_file)}`);
  return { ref: id, slug: id.split("/")[1], codeFile: meta.code_file };
}

// ---------- the kaggle CLI ----------

const kaggleBin = () => process.env.KAGGLE_BIN || "kaggle";

/** Runs the CLI with an argument array (never a shell). Resolves with the outcome, never rejects. */
export function kaggle(args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
    const child = spawn(kaggleBin(), args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
    let stdout = "";
    let stderr = "";
    let error = null;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d) => void (stdout.length < MAX_CAPTURE && (stdout += d)));
    child.stderr.setEncoding("utf8").on("data", (d) => void (stderr.length < MAX_CAPTURE && (stderr += d)));
    child.on("error", (e) => (error = e));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, error, timedOut });
    });
  });
}

function nextStep(text) {
  if (/no module named ['"]?six/i.test(text)) return "run: uv tool install --force kaggle --with six";
  if (/authentication required|unauthorized|\b40[13]\b|invalid credentials/i.test(text)) return LOGIN_STEP;
  return null;
}

function describeFailure(what, r, { withHint = true } = {}) {
  const text = `${r.stderr}\n${r.stdout}`;
  const hint = nextStep(text);
  const tail = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(-6).map((l) => clip(l, 200)).join(" | ");
  const reason = r.error ? `cannot start ${JSON.stringify(kaggleBin())} (${r.error.code ?? r.error.message})` : r.timedOut ? "timed out" : `${r.code === null ? "was killed" : `exited ${r.code}`}: ${tail}`;
  return `${what} ${reason}${hint && withHint ? `\nnext: ${hint}` : ""}`;
}

async function kernelStatus(ref) {
  const r = await kaggle(["kernels", "status", ref]);
  return r.code === 0 && !r.error ? parseStatus(r.stdout) : { failed: describeFailure("kaggle kernels status", r) };
}

/** Polls until the kernel is complete, errored or cancelled, or `timeoutMs` has passed. Calls
 *  `onChange(status, elapsedSec)` once per status change; an unrecognised status is reported once. */
export async function waitForKernel(ref, { timeoutMs, startedAt = Date.now(), onChange = () => {}, getStatus = kernelStatus, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), env = process.env } = {}) {
  const deadline = startedAt + timeoutMs;
  const elapsed = () => Math.round((Date.now() - startedAt) / 1000);
  let last = null;
  let failures = 0;
  for (let attempt = 0; ; attempt++) {
    const st = await getStatus(ref);
    if (st.failed) {
      if (++failures >= MAX_STATUS_FAILURES) throw new Fail(`${failures} status checks in a row failed; last: ${st.failed}`);
    } else {
      failures = 0;
      if (statusKey(st) !== last) {
        last = statusKey(st);
        onChange(st, elapsed());
      }
      if (TERMINAL.has(st.state)) return { ...st, elapsedSec: elapsed() };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { state: "timeout", known: true, label: "timeout", elapsedSec: elapsed() };
    await sleep(Math.min(pollDelayMs(attempt, env), remaining));
  }
}

function listFiles(dir, limit = 5000) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= limit) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push({ name: posix(path.relative(dir, full)), size: fs.statSync(full).size });
    }
  };
  walk(dir);
  return found;
}

/** Downloads the output, lists it and takes the log tail (the downloaded log, else `kernels logs`). */
async function fetchOutput(ref, outDir, logChars) {
  fs.mkdirSync(outDir, { recursive: true });
  const r = await kaggle(["kernels", "output", ref, "-p", outDir, "-o", "-q"], { timeoutMs: 30 * 60_000 });
  if (r.code !== 0 || r.error) throw new Fail(describeFailure("kaggle kernels output", r));
  const files = listFiles(outDir);
  const slug = ref.split("/")[1].toLowerCase();
  const logFile = files.find((f) => f.name.toLowerCase() === `${slug}.log`) ?? files.find((f) => !f.name.includes("/") && f.name.endsWith(".log"));
  let logText = "";
  let logNote;
  if (logFile) logText = fs.readFileSync(path.join(outDir, logFile.name), "utf8");
  else {
    const l = await kaggle(["kernels", "logs", ref], { timeoutMs: 5 * 60_000 });
    if (l.code === 0 && !l.error) logText = l.stdout;
    else logNote = describeFailure("kaggle kernels logs", l);
  }
  return {
    outDir,
    fileCount: files.length,
    files: files.slice(0, MAX_FILE_LINES),
    logFile: logFile?.name ?? null,
    logTail: tailLines(logText, { maxChars: logChars }),
    ...(logNote ? { logNote } : {}),
  };
}

function renderFetch(ref, res) {
  const where = path.relative(process.cwd(), res.outDir);
  const shown = where && !where.startsWith("..") && !path.isAbsolute(where) ? where : res.outDir;
  const lines = [`fetched ${ref} -> ${shown} (${res.fileCount} file${res.fileCount === 1 ? "" : "s"})`];
  for (const f of res.files) lines.push(`  ${clip(f.name, 100)}  ${formatSize(f.size)}`);
  if (res.fileCount > res.files.length) lines.push(`  ... ${res.fileCount - res.files.length} more`);
  if (res.logTail.length) lines.push(`log tail${res.logFile ? ` (full log: ${res.logFile})` : ""}:`, ...res.logTail.map((l) => `  ${l}`));
  else lines.push(res.logNote ? `log: ${res.logNote}` : "log: empty");
  return lines;
}

// ---------- commands ----------

function reporter(json) {
  const transitions = [];
  return {
    transitions,
    stamp(sec, text) {
      transitions.push({ t: sec, status: text });
      if (!json) console.log(`[${formatElapsed(sec)}] ${text}`);
    },
  };
}

async function cmdDoctor({ values: { json } }) {
  const checks = [];
  const v = await kaggle(["--version"], { timeoutMs: 30_000 });
  const version = /\d+\.\d+\.\d+\S*/.exec(v.stdout)?.[0];
  if (v.code === 0 && !v.error) checks.push({ name: "kaggle CLI", ok: true, detail: version ?? clip(v.stdout.trim(), 60) });
  else checks.push({ name: "kaggle CLI", ok: false, detail: v.error ? "not found" : "does not start", next: nextStep(`${v.stderr}\n${v.stdout}`) ?? INSTALL_STEP, why: `kaggle CLI: expected a working ${JSON.stringify(kaggleBin())}, arrived ${v.error ? (v.error.code ?? v.error.message) : describeFailure("kaggle --version", v, { withHint: false })}` });

  const creds = detectCredentials();
  checks.push(creds.found ? { name: "credentials", ok: true, detail: `yes (${creds.source})` } : { name: "credentials", ok: false, detail: "no", next: LOGIN_STEP, why: "credentials: expected KAGGLE_API_TOKEN or a Kaggle login file, arrived none" });

  let quota = [];
  if (checks.every((c) => c.ok)) {
    const q = await kaggle(["quota"], { timeoutMs: 60_000 });
    if (q.code === 0 && !q.error) quota = q.stdout.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(0, 12).map((l) => clip(l, 120));
    else checks.push({ name: "quota", ok: false, detail: "unavailable", next: nextStep(`${q.stderr}\n${q.stdout}`) ?? LOGIN_STEP, why: describeFailure("kaggle quota", q, { withHint: false }) });
  }
  const failed = checks.filter((c) => !c.ok);
  if (json) console.log(JSON.stringify({ ok: !failed.length, checks, quota }));
  else {
    for (const c of checks) console.log(`${c.name}: ${c.detail}`);
    if (quota.length) console.log(["quota:", ...quota.map((l) => `  ${l}`)].join("\n"));
  }
  if (!failed.length) return EXIT.ok;
  for (const c of failed) console.error(`${c.why}\nnext: ${c.next}`);
  return EXIT.fail;
}

function resolveCodeFile(dir, code) {
  const candidates = [path.resolve(dir, code), path.resolve(code)];
  const found = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
  if (!found) throw new Fail(`--code: expected a file inside ${dir}, arrived ${JSON.stringify(code)} (looked for ${[...new Set(candidates)].join(" and ")})`);
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(found));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Fail(`--code: expected a file inside ${dir}, arrived ${found}; copy it into ${dir} first`);
  return posix(rel);
}

async function resolveOwner(given) {
  if (given) return given;
  const r = await kaggle(["config", "view"], { timeoutMs: 30_000 });
  const name = r.code === 0 && !r.error ? parseConfigUsername(r.stdout) : null;
  if (!name) throw new Fail(`owner: expected --owner or a signed-in kaggle CLI, arrived no username from "kaggle config view"\nnext: pass --owner, or ${nextStep(`${r.stderr}\n${r.stdout}`) ?? LOGIN_STEP}`);
  return name;
}

async function cmdInit({ values, positionals: [dirArg] }) {
  const dir = path.resolve(dirArg);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Fail(`<dir>: expected an existing directory holding the code file, arrived ${JSON.stringify(dirArg)}`);
  if (!values.code) throw new Fail("--code: expected the script or notebook inside <dir>, arrived nothing");
  if (values.cpu && values.accelerator) throw new Fail(`--cpu and --accelerator: expected one of them, arrived both (${values.accelerator})`);
  const codeFile = resolveCodeFile(dir, values.code);
  const owner = await resolveOwner(values.owner);
  const title = values.title ?? path.basename(codeFile, path.extname(codeFile)).replace(/[_\s]+/g, " ");
  const { metadata, warnings } = buildMetadata({
    owner,
    title,
    codeFile,
    accelerator: values.cpu ? undefined : values.accelerator,
    internet: values.internet,
    isPublic: values.public,
    datasets: values.dataset ?? [],
    competitions: values.competition ?? [],
    models: values.model ?? [],
  });
  const file = path.join(dir, "kernel-metadata.json");
  try {
    fs.writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`, { flag: values.force ? "w" : "wx" });
  } catch (e) {
    if (e.code === "EEXIST") throw new Fail(`${file}: expected no existing file, arrived one; pass --force to overwrite it`);
    throw e;
  }
  for (const w of warnings) console.error(`warning: ${w}`);
  if (values.json) console.log(JSON.stringify({ ok: true, file, metadata, warnings }));
  else console.log(`wrote ${file}\n  ${metadata.id} | ${metadata.kernel_type} | ${metadata.machine_shape ?? "cpu"} | ${metadata.is_private ? "private" : "public"} | internet ${metadata.enable_internet ? "on" : "off"}`);
  return EXIT.ok;
}

function minutes(raw, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1440) throw new Fail(`--timeout-min: expected a number of minutes above 0 and up to 1440, arrived ${JSON.stringify(raw)}`);
  return n;
}

function checkRef(ref) {
  if (!REF_RE.test(ref)) throw new Fail(`<owner/slug>: expected a kernel like "alice/my-run", arrived ${JSON.stringify(ref)}`);
  return ref;
}

function outcome(wait) {
  return wait.state === "complete" ? EXIT.ok : wait.state === "timeout" ? EXIT.timeout : EXIT.error;
}

async function cmdWait({ values, positionals: [refArg] }) {
  const ref = checkRef(refArg);
  const timeoutMin = minutes(values["timeout-min"], 120);
  const rep = reporter(values.json);
  const result = await waitForKernel(ref, { timeoutMs: timeoutMin * 60_000, onChange: (st, sec) => rep.stamp(sec, statusText(st)) });
  if (values.json) console.log(JSON.stringify({ ok: result.state === "complete", ref, state: result.state, elapsedSec: result.elapsedSec, transitions: rep.transitions }));
  else if (result.state === "timeout") console.error(`timeout: ${ref} not finished after ${formatElapsed(result.elapsedSec)}; it keeps running on Kaggle. Wait again with: wait ${ref}`);
  return outcome(result);
}

async function cmdFetch({ values, positionals: [refArg] }) {
  const ref = checkRef(refArg);
  const outDir = path.resolve(values.out ?? path.join("kaggle-out", ref.split("/")[1]));
  const res = await fetchOutput(ref, outDir, LOG_CHARS.complete);
  if (values.json) console.log(JSON.stringify({ ok: true, ref, ...res }));
  else console.log(renderFetch(ref, res).join("\n"));
  return EXIT.ok;
}

async function cmdRun({ values, positionals: [dirArg] }) {
  const startedAt = Date.now();
  const dir = path.resolve(dirArg);
  const metaFile = path.join(dir, "kernel-metadata.json");
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  } catch (e) {
    throw new Fail(`${metaFile}: expected readable JSON (create it with "init"), arrived ${e.code ?? e.message}`);
  }
  const { ref, slug, codeFile } = checkRunMetadata(meta);
  if (!fs.existsSync(path.join(dir, codeFile))) throw new Fail(`code_file: expected ${JSON.stringify(codeFile)} inside ${dir}, arrived nothing`);
  const timeoutMin = minutes(values["timeout-min"], 120);
  const outDir = path.resolve(values.out ?? path.join("kaggle-out", slug));
  const rep = reporter(values.json);
  const warning = values.accelerator && acceleratorWarning(values.accelerator);
  if (warning) console.error(`warning: ${warning}`);
  const since = () => Math.round((Date.now() - startedAt) / 1000);

  const pushArgs = ["kernels", "push", "-p", dir, "-t", String(Math.ceil(timeoutMin * 60)), ...(values.accelerator ? ["--accelerator", values.accelerator] : [])];
  const push = await kaggle(pushArgs, { timeoutMs: 15 * 60_000 });
  const pushText = `${push.stdout}\n${push.stderr}`;
  if (push.code !== 0 || push.error || /kernel push error|could not be added/i.test(pushText)) throw new Fail(describeFailure("kaggle kernels push", push));
  const version = /version\s+(\d+)/i.exec(push.stdout)?.[1];
  rep.stamp(since(), `pushed ${ref}${version ? ` (version ${version})` : ""}`);

  const wait = await waitForKernel(ref, { timeoutMs: timeoutMin * 60_000, startedAt, onChange: (st, sec) => rep.stamp(sec, statusText(st)) });
  const result = { ok: wait.state === "complete", ref, state: wait.state, elapsedSec: wait.elapsedSec, transitions: rep.transitions };
  if (wait.state === "timeout") {
    if (values.json) console.log(JSON.stringify(result));
    else console.error(`timeout: ${ref} not finished after ${formatElapsed(wait.elapsedSec)}; it keeps running on Kaggle. Then: wait ${ref} and fetch ${ref}`);
    return EXIT.timeout;
  }
  let fetched = null;
  try {
    fetched = await fetchOutput(ref, outDir, wait.state === "complete" ? LOG_CHARS.complete : LOG_CHARS.error);
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    if (wait.state === "complete") throw e;
    console.error(`kaggle-run: ${e.message}`);
  }
  if (values.json) console.log(JSON.stringify({ ...result, ...(fetched ?? {}) }));
  else if (fetched) console.log(renderFetch(ref, fetched).join("\n"));
  return outcome(wait);
}

// ---------- entry ----------

const jsonFlag = { json: { type: "boolean" } };
const COMMANDS = {
  doctor: { positionals: 0, options: { ...jsonFlag }, run: cmdDoctor },
  init: {
    positionals: 1,
    options: {
      code: { type: "string" },
      title: { type: "string" },
      owner: { type: "string" },
      accelerator: { type: "string" },
      cpu: { type: "boolean" },
      internet: { type: "boolean" },
      public: { type: "boolean" },
      dataset: { type: "string", multiple: true },
      competition: { type: "string", multiple: true },
      model: { type: "string", multiple: true },
      force: { type: "boolean" },
      ...jsonFlag,
    },
    run: cmdInit,
  },
  run: { positionals: 1, options: { accelerator: { type: "string" }, "timeout-min": { type: "string" }, out: { type: "string" }, ...jsonFlag }, run: cmdRun },
  wait: { positionals: 1, options: { "timeout-min": { type: "string" }, ...jsonFlag }, run: cmdWait },
  fetch: { positionals: 1, options: { out: { type: "string" }, ...jsonFlag }, run: cmdFetch },
};

export const USAGE = `usage: kaggle-run <command> [options]
  doctor [--json]                       CLI, credentials, quota
  init <dir> --code <file> [--title T] [--owner O] [--accelerator ACC | --cpu] [--internet] [--public]
        [--dataset owner/slug]... [--competition slug]... [--model owner/model/framework/instance/version]... [--force]
  run <dir> [--accelerator ACC] [--timeout-min N] [--out DIR]    push, wait, fetch (N default 120)
  wait <owner/slug> [--timeout-min N]   exit 0 complete, 2 error or cancelled, 3 timeout
  fetch <owner/slug> [--out DIR]        output files and log tail (default out: ./kaggle-out/<slug>/)
accelerators: ${ACCELERATORS.join(", ")}
exit codes: 0 ok, 1 failure, 2 kernel error or cancelled, 3 timeout`;

export function parseCommand(argv) {
  const [name, ...rest] = argv;
  const command = COMMANDS[name];
  if (!command) throw new Fail(`command: expected one of ${Object.keys(COMMANDS).join(", ")}, arrived ${JSON.stringify(name ?? "")}\n${USAGE}`);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: command.options, allowPositionals: true });
  } catch (e) {
    throw new Fail(`${name}: ${e.message}\n${USAGE}`);
  }
  if (parsed.positionals.length !== command.positionals) throw new Fail(`${name}: expected ${command.positionals} positional argument${command.positionals === 1 ? "" : "s"}, arrived ${parsed.positionals.length}\n${USAGE}`);
  return { command, ...parsed };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    console.log(USAGE);
    return EXIT.ok;
  }
  try {
    const { command, values, positionals } = parseCommand(argv);
    return await command.run({ values, positionals, json: values.json });
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    console.error(`kaggle-run: ${e.message}`);
    return e.code;
  }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename);
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = await main();
