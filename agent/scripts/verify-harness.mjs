#!/usr/bin/env node
/** YunusPi installation integrity checks. Owned core behavior lives in source;
 * verification never downloads a core or rewrites its implementation.
 * --fix repairs local harness configuration only; --smoke opts into inference.
 */

import {
  execFile,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from 'node:crypto';
import { activePiProcesses } from "./core-update.mjs";
import { resolveOwnedCore } from "./lib/owned-core.mjs";
import { runRuntimeCheckChild } from "./lib/runtime-check.mjs";
import { findShadowed } from "./skill-mirrors.mjs";

// WHY promisified execFile over a hand-rolled spawn wrapper: the runtime
// already gives timeout (SIGTERM after N ms), maxBuffer output capping, and
// a rejection path that surfaces stderr — the 35-line wrapper it replaces
// re-implemented all three and was used by exactly one caller.
const execFileP = promisify(execFile);

// Windows installs usually expose `py -3` or `python`, not `python3`. Probe
// once, share the result across parallel files, and treat "no interpreter"
// as unverified rather than a syntax error.
let pythonInvocation;
async function resolvePython() {
  if (pythonInvocation !== undefined) return pythonInvocation;
  // `py -3` first: the Microsoft Store `python`/`python3` aliases can open the
  // Store instead of running an interpreter.
  const candidates =
    process.platform === "win32"
      ? [
          { command: "py", prefix: ["-3"] },
          { command: "python", prefix: [] },
          { command: "python3", prefix: [] },
        ]
      : [{ command: "python3", prefix: [] }];
  for (const candidate of candidates) {
    try {
      await execFileP(candidate.command, [...candidate.prefix, "--version"], {
        timeout: 10_000,
        maxBuffer: 32_000,
      });
      return (pythonInvocation = candidate);
    } catch {
      /* try the next interpreter name */
    }
  }
  return (pythonInvocation = null);
}

// Parses every ES module in one child. `--check` takes one file per process, and a process per
// file meant some 340 Node processes at once: about 10 GB of memory, and on a slow machine each
// outlived its timeout, so every file was reported as a syntax error. SourceTextModule only
// parses here; nothing is linked or run.
const MODULE_SYNTAX_CHECKER = `
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import nodeModule from "node:module";
import vm from "node:vm";
const failures = {};
let located = 0;
for (const file of JSON.parse(fs.readFileSync(0, "utf8"))) {
  let source;
  try {
    const text = fs.readFileSync(file, "utf8");
    // Node's --check parses .ts as JavaScript; stripping first keeps every position.
    source = /\\.m?ts$/.test(file) ? nodeModule.stripTypeScriptTypes(text, { mode: "strip" }) : text;
    new vm.SourceTextModule(source, { identifier: file });
  } catch (error) {
    failures[file] = String(error?.stack ?? error);
    // A caught parse error has lost its line; --check prints it, for the first few failures.
    if (source === undefined || ++located > 10) continue;
    const shown = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: source, encoding: "utf8", timeout: 30_000 });
    if (shown.stderr) failures[file] = shown.stderr.replaceAll("[stdin]", file);
  }
}
process.stdout.write(JSON.stringify(failures));
`;
const isModuleSource = (file) => /\.(?:m?ts|mjs)$/.test(file);

/** The syntax errors of ES module files (.ts, .mts, .mjs), by file; empty when all parse. */
async function checkModuleSyntax(files) {
  if (!files.length) return {};
  const pending = execFileP(
    process.execPath,
    ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", MODULE_SYNTAX_CHECKER],
    { timeout: 120_000, maxBuffer: 8_000_000 },
  );
  // A child that ends early breaks the pipe; the await below reports how it ended.
  pending.child.stdin.on("error", () => {});
  pending.child.stdin.end(JSON.stringify(files));
  return JSON.parse((await pending).stdout);
}

// Syntax-only checks: never import Python or start a service while verifying.
async function checkSourceSyntax(file) {
  const options = { timeout: 30_000, maxBuffer: 1_000_000 };
  if (file.endsWith(".json")) JSON.parse(fs.readFileSync(file, "utf8"));
  else if (file.endsWith(".py")) {
    const python = await resolvePython();
    if (!python)
      return "Python syntax was not checked: no Python interpreter found (tried py -3, python, python3)";
    await execFileP(
      python.command,
      [
        ...python.prefix,
        "-c",
        "import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_bytes(), filename=sys.argv[1])",
        file,
      ],
      options,
    );
  }
  else if (file.endsWith(".sh")) {
    // Windows starts through the Node launcher and has no /bin/bash to parse these with.
    if (process.platform !== "win32")
      await execFileP("/bin/bash", ["-n", file], options);
  }
  else if (file.endsWith(".service")) {
    // Static shape first: always available, catches gross corruption
    // (truncation, wrong file) without emulating systemd. Full semantic
    // verification still runs below whenever a user bus exists.
    const lines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith(";"));
    if (
      !lines.some((line) => /^\[service\]$/i.test(line)) ||
      !lines.some((line) => /^execstart\s*=/i.test(line))
    )
      throw new Error(`service unit ${path.basename(file)} lacks a [Service] section or ExecStart`);
    // systemd-analyze --user needs a user bus; containers and sandboxes have
    // none. That is "cannot validate here", not a unit syntax error: real
    // unit errors name the offending setting, bus failures name the bus.
    try {
      await execFileP("systemd-analyze", ["--user", "verify", file], options);
    } catch (e) {
      const msg = (e.stderr || e.message || "").toString();
      if (
        e.code === "ENOENT" ||
        /failed to allocate user lookup socket|failed to connect to bus|d-bus.*(not available|cannot)|cannot connect.*bus/i.test(
          msg,
        )
      )
        return "systemd user bus unavailable; only static shape checked";
      throw e;
    }
  }
  else if (/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(file))
    await execFileP(
      "node",
      ["--experimental-strip-types", "--check", file],
      options,
    );
  else throw new Error("Unsupported syntax verifier for " + path.extname(file));
}

const HOME = os.homedir();
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(HOME, ".pi", "agent");
const EXT_DIR = path.join(AGENT_DIR, "extensions");
const NPM_DIR = path.join(AGENT_DIR, "npm");

const args = new Set(process.argv.slice(2));
const FIX = args.has("--fix");
const SMOKE = args.has("--smoke");
const STAGED = args.has("--staged");

let failures = 0;
let repaired = 0;
const ok = (msg) => console.log(`  ✓ ${msg}`);
const bad = (msg) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};
const fixed = (msg) => {
  repaired++;
  console.log(`  ✓ ${msg}`);
};
const info = (msg) => console.log(`  · ${msg}`);

// ── Load-state truth tables (single source: extensions/manifest.json) ─
// WHY a manifest: the fork migration retired the npm copies of these
// packages; the ONLY way an update resurrects them is package.json
// (npm install) or settings.packages (pi loads them). All asserted in
// sections [1]/[2] must fail loudly so re-introduction is a conscious edit
// of the manifest. Retiring an extension now means ONE change: delete the
// file on disk AND its entry here — the inventory is never hard-coded in
// this file (that is how lists go stale — see the manifest retired[] tombstones
// for the 2026-08-31 lesson).
const MANIFEST_PATH = path.join(EXT_DIR, "manifest.json");

/** Load the canonical extension inventory (extensions/manifest.json).
 *  Returns {ok, ...arrays}; on missing/corrupt manifest the inventory is
 *  empty and sections [1]/[2] degrade to a clear failure + skip (never a
 *  fake pass, never a TypeError crash). */
function loadManifest() {
  const empty = {
    ok: false,
    extensions: [],
    lib: [],
    forks: {},
    foldedMarkers: [],
    npmPackages: [],
    vendoredDeps: [],
    retired: [],
  };
  let raw;
  try {
    raw = fs.readFileSync(MANIFEST_PATH, "utf-8");
  } catch {
    bad(
      `canonical manifest missing: ${MANIFEST_PATH} — restore it (delete nothing silently: an empty manifest would pass everything)`,
    );
    return empty;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    bad(`canonical manifest corrupt: ${MANIFEST_PATH} — ${e.message}`);
    return empty;
  }
  const problems = [];
  if (!Array.isArray(data.extensions)) problems.push("extensions[]");
  if (!Array.isArray(data.lib)) problems.push("lib[]");
  if (
    data.supportFiles !== undefined &&
    (!Array.isArray(data.supportFiles) ||
      data.supportFiles.some(
        (p) =>
          typeof p !== "string" ||
          path.isAbsolute(p) ||
          p.split(/[\\/]/).includes(".."),
      ))
  )
    problems.push("supportFiles[]");
  if (
    !data.forks ||
    typeof data.forks !== "object" ||
    Array.isArray(data.forks)
  )
    problems.push("forks{}");
  if (!Array.isArray(data.foldedMarkers)) problems.push("foldedMarkers[]");
  if (!Array.isArray(data.npmPackages)) problems.push("npmPackages[]");
  if (!Array.isArray(data.vendoredDeps)) problems.push("vendoredDeps[]");
  if (!Array.isArray(data.retired)) problems.push("retired[]");
  if (problems.length > 0) {
    bad(
      `canonical manifest missing keys: ${MANIFEST_PATH} — ${problems.join(", ")}`,
    );
    return empty;
  }
  return { ...data, ok: true };
}

// WHY an example name is NOT used here: this file is itself a scan target
// for the retired-name check below, so code comments must stay name-free.

/** Component-boundary matcher for a retired name. Hyphens, dots and
 * underscores belong to filenames, so a newer prefixed filename must not
 * count as resurrection of an unrelated retired basename. The one glob form
 *  matches both the literal prose form (asterisk, as in the provider
 *  auto-catalog set) and real files of that family. */
function retireNameRe(name) {
  const core = name
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\*/g, "(?:[a-z0-9-]+|\\*)");
  return new RegExp(`(?:^|[^A-Za-z0-9_.-])${core}(?:$|[^A-Za-z0-9_.-])`);
}

/** A mention of a retired name counts as a deletion record ONLY when the
 *  same line (or, for .md files, the enclosing section heading) reads as
 *  one — e.g. the "Deleted systems / do not recreate" and changelog
 *  sections legitimately name retired things. */
const RETIRE_RECORD_RE =
  /retir|delet|remov|supersed|orphan|no longer|never expected|do not recreate|scrub|dropped|moved to backups|changelog|changes \(/i;

/** Registries/docs scanned for stale mentions of retired components. History
 *  (memory/, backups/, sessions/, artifacts/, missions/) is excluded on
 *  purpose: past-tense journals legitimately name retired things. */
function retireDocFiles() {
  const files = [];
  for (const md of ["HARNESS-MAINTENANCE.md", "EXTENSION-FORK-PLAN.md"]) {
    const p = path.join(AGENT_DIR, md);
    if (fs.existsSync(p)) files.push(p);
  }
  for (const dir of ["scripts"]) {
    const p = path.join(AGENT_DIR, dir);
    if (!fs.existsSync(p)) continue;
    for (const f of fs.readdirSync(p)) {
      if (/\.(mjs|sh)$/.test(f)) files.push(path.join(p, f));
    }
  }
  return files.sort();
}

/** Retired component resurrected on disk? Checks the live extension roots —
 *  any file/dir whose name matches (glob-aware). */
function retireResurrections(name) {
  const re = retireNameRe(name);
  const hits = [];
  for (const [label, dir] of [
    ["extensions", EXT_DIR],
    ["extensions/lib", path.join(EXT_DIR, "lib")],
    ["npm/node_modules", path.join(NPM_DIR, "node_modules")],
  ]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(".")) continue;
      if (re.test(f)) hits.push(`${label}/${f}`);
    }
  }
  return hits;
}

function findPiPackage() {
  try { return resolveOwnedCore(); } catch { return null; }
}

/** Exercise the selected installation, never an unrelated executable on PATH. */
async function runSmokeTest(agentDir, timeoutMs = 180_000) {
  const target = path.resolve(agentDir);
  return await new Promise((resolve) => {
    // Windows has no Bash launcher: start the Node launcher the .cmd shim wraps.
    const launcher = process.platform === "win32"
      ? [path.join(target, "scripts", "pi-launch.mjs"), path.join(target, "runtime", "core", "coding-agent", "dist", "cli.js")]
      : [];
    const child = spawn(
      launcher.length ? process.execPath : path.join(target, "bin", "yunuspi"),
      [...launcher, "-p", "--no-session", "--mode", "text", "Reply with exactly: OK"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PI_CODING_AGENT_DIR: target, NO_COLOR: "1" },
        cwd: target,
        windowsHide: true,
        detached: process.platform !== "win32", // group leader → group kill
      },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => { stdout = (stdout + d).slice(-65_536); });
    child.stderr?.on("data", (d) => { stderr = (stderr + d).slice(-65_536); });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.on("error", (err) =>
      finish({
        killed: false,
        code: null,
        signal: null,
        error: err,
        stdout,
        stderr,
      }),
    );
    child.on("close", (code, signal) =>
      finish({ killed: false, code, signal, stdout, stderr }),
    );
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      finish({
        killed: true,
        code: child.exitCode ?? null,
        signal: "SIGKILL",
        stdout,
        stderr,
      });
    }, timeoutMs);
  });
}

async function main() {
  console.log("== YunusPi harness verification ==");
  const piPkg = findPiPackage();
  if (piPkg) {
    try {
      const pj = JSON.parse(
        fs.readFileSync(path.join(piPkg, "package.json"), "utf-8"),
      );
      if (pj.name !== "@yunuspi/coding-agent") throw Error("external core identity");
      ok(`YunusPi core: ${pj.name} ${pj.version} (${piPkg})`);
    } catch {
      bad(`pi package at ${piPkg} has an unreadable package.json`);
    }
  } else {
    bad("YunusPi-owned core is missing; install the reviewed source with --install-deps");
  }

  // ── 0. Canonical inventory (single source: extensions/manifest.json) ─
  const manifest = loadManifest();
  const EXPECTED_EXTENSIONS = manifest.extensions;
  const EXPECTED_LIB = manifest.lib;
  const FORKED = manifest.forks;
  const FOLDED_MARKERS = manifest.foldedMarkers;
  const NPM_MANAGED = manifest.npmPackages;
  // Direct deps agent/npm/package.json must contain: the vendored runtime
  // dependency root the forks import through the extensions/node_modules
  // symlink (exact pins — nothing in this tree may float or auto-update).
  const EXPECTED_DEPS = [...manifest.vendoredDeps].sort();

  // ── 1. Extensions present + parse ────────────────────────────────────
  console.log("\n[1] Extensions");
  if (fs.existsSync(EXT_DIR)) {
    const present = fs.readdirSync(EXT_DIR).filter((f) => f.endsWith(".ts"));
    if (manifest.ok) {
      // Both directions on purpose: retirement is ONE edit (manifest entry +
      // disk file), and anything pi would auto-load from extensions/ must be
      // registered — the harness never keeps a second hand-maintained list.
      const unknown = present.filter((f) => !EXPECTED_EXTENSIONS.includes(f));
      for (const f of EXPECTED_EXTENSIONS) {
        if (!present.includes(f))
          bad(
            `missing extension: ${f} (still registered in manifest — retire it there too)`,
          );
      }
      for (const f of unknown)
        bad(
          `extension file not in manifest: ${f} — register or delete it (never hand-edit verify-harness.mjs)`,
        );
      for (const f of EXPECTED_LIB) {
        if (!fs.existsSync(path.join(EXT_DIR, "lib", f)))
          bad(`missing lib module: lib/${f}`);
      }
      for (const dir of Object.keys(FORKED)) {
        if (!fs.existsSync(path.join(EXT_DIR, path.basename(dir))))
          bad(`missing fork: ${dir}`);
      }
      ok(
        `${present.length} extension files + ${Object.keys(FORKED).length} forks present (per extensions/manifest.json)`,
      );
    } else {
      info("inventory checks skipped: manifest.json unreadable (see above)");
    }
    const libDir = path.join(EXT_DIR, "lib");
    // Keep verification fail-closed when an update removes or replaces the
    // library directory.  The manifest check above reports the missing
    // modules, but an unguarded readdirSync here used to abort the verifier
    // before it emitted RESULT, which made health automation treat a crash as
    // an unknown (and sometimes falsely healthy) state.
    let libFiles = [];
    try {
      if (fs.existsSync(libDir) && fs.statSync(libDir).isDirectory()) {
        libFiles = fs.readdirSync(libDir).filter((f) => f.endsWith(".ts"));
      } else {
        bad(`extension library directory missing: ${libDir}`);
      }
    } catch (e) {
      bad(`extension library directory unreadable: ${libDir} — ${e.message}`);
    }
    if (manifest.ok) {
      for (const file of libFiles.filter(
        (file) => !EXPECTED_LIB.includes(file),
      ))
        bad(
          `extension library not in manifest: lib/${file} — register or remove it`,
        );
    }
    const parseTargets = [
      ...(manifest.supportFiles ?? []).map((f) => path.join(AGENT_DIR, f)),
      ...present.map((f) => path.join(EXT_DIR, f)),
      ...libFiles.map((f) => path.join(libDir, f)),
    ];
    const moduleTargets = parseTargets.filter(isModuleSource);
    const describe = (p, text) => `${path.basename(p)}: ${String(text).slice(0, 400)}`;
    const [moduleResults, otherResults] = await Promise.all([
      checkModuleSyntax(moduleTargets).then(
        (failures) => Object.entries(failures).map(([p, text]) => describe(p, text)),
        (e) => [`${moduleTargets.length} module files (the checker did not finish): ${String(e.stderr || e.message).slice(0, 400)}`],
      ),
      // The rest is a few Python, shell, JSON and unit files: one small process each.
      Promise.all(
        parseTargets.filter((p) => !isModuleSource(p)).sort().map(async (p) => {
          try {
            const skipped = await checkSourceSyntax(p);
            return skipped ? { skipped: `${path.basename(p)}: ${skipped}` } : null;
          } catch (e) {
            return describe(p, e.stderr || e.message);
          }
        }),
      ),
    ]);
    const parseResults = [...moduleResults.sort(), ...otherResults];
    for (const failure of parseResults.filter((r) => typeof r === "string"))
      bad(`syntax error in ${failure}`);
    for (const skip of parseResults.filter(
      (r) => typeof r === "object" && r !== null,
    ))
      info(`validation skipped for ${skip.skipped}`);
    if (!parseResults.some(Boolean))
      ok(
        `all ${parseTargets.length} extension/lib/support files validate (JS/TS/Python syntax, JSON data and systemd units)`,
      );
  } else {
    bad(`extensions dir missing: ${EXT_DIR}`);
  }

  // ── 2. Load-state drift (forks retired, nothing resurrects them) ─────
  console.log("\n[2] Load-state drift");
  let settingsPkgs = [];
  let deps = [];
  try {
    settingsPkgs =
      JSON.parse(
        fs.readFileSync(path.join(AGENT_DIR, "settings.json"), "utf-8"),
      ).packages ?? [];
  } catch (e) {
    bad(`settings.json unreadable — cannot check packages: ${e.message}`);
  }
  try {
    const declared =
      JSON.parse(fs.readFileSync(path.join(NPM_DIR, "package.json"), "utf-8"))
        .dependencies ?? {};
    const locked =
      JSON.parse(
        fs.readFileSync(path.join(NPM_DIR, "package-lock.json"), "utf-8"),
      ).packages?.[""]?.dependencies ?? {};
    deps = Object.keys(declared).sort();
    for (const [name, version] of Object.entries(declared)) {
      if (
        typeof version !== "string" ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)
      )
        bad(`vendored dependency must be exact-pinned: ${name}`);
      if (locked[name] !== version) bad(`vendored lockfile drift: ${name}`);
      const installed = JSON.parse(
        fs.readFileSync(
          path.join(NPM_DIR, "node_modules", name, "package.json"),
          "utf-8",
        ),
      ).version;
      if (installed !== version)
        bad(
          `vendored installed-version drift: ${name} (expected ${version}, got ${installed})`,
        );
    }
  } catch (e) {
    bad(`npm/package.json unreadable — cannot check deps: ${e.message}`);
  }
  if (manifest.ok) {
    const wantSettings = NPM_MANAGED.map((p) => `npm:${p}`).sort();
    if (
      JSON.stringify([...settingsPkgs].sort()) === JSON.stringify(wantSettings)
    ) {
      ok(`settings.packages = ${wantSettings.join(", ")}`);
    } else {
      bad(
        `settings.packages drifted: got [${settingsPkgs.join(", ")}], want [${wantSettings.join(", ")}] — update extensions/manifest.json ONLY if the change is intentional`,
      );
    }
    if (JSON.stringify(deps) === JSON.stringify(EXPECTED_DEPS)) {
      ok(`npm/package.json deps = ${EXPECTED_DEPS.join(", ")}`);
    } else {
      bad(
        `npm/package.json deps drifted: got [${deps.join(", ")}], want [${EXPECTED_DEPS.join(", ")}]`,
      );
    }
    const banned = Object.values(FORKED);
    for (const name of banned) {
      const inSettings = settingsPkgs.some(
        (p) => p === `npm:${name}` || p.endsWith(`/${name}`),
      );
      const inDeps = deps.includes(name);
      const inModules = fs.existsSync(path.join(NPM_DIR, "node_modules", name));
      if (inSettings || inDeps || inModules) {
        bad(
          `resurrection: ${name} ${[
            inSettings && "in settings.packages",
            inDeps && "in package.json",
            inModules && "installed in node_modules",
          ]
            .filter(Boolean)
            .join(
              " + ",
            )} — it is FORKED into extensions/; remove it (or update extensions/manifest.json deliberately)`,
        );
      }
    }
    if (
      !banned.some((n) => deps.includes(n) || settingsPkgs.includes(`npm:${n}`))
    ) {
      ok(`${banned.length} forked package names absent from load paths`);
    }
    for (const { file, marker, label } of FOLDED_MARKERS) {
      const p = path.join(AGENT_DIR, file);
      if (!fs.existsSync(p)) {
        bad(`folded-marker check: ${file} missing`);
      } else if (fs.readFileSync(p, "utf-8").includes(marker)) {
        ok(`folded into fork: ${label}`);
      } else {
        bad(
          `folded patch lost in fork source: ${label} (${marker} not in ${file})`,
        );
      }
    }
  } else {
    info("load-state checks skipped: manifest.json unreadable (see above)");
  }

  // ── 3. Owned runtime: the build contains source behavior, never patch targets.
  console.log("\n[3] Owned core and launcher");
  if (piPkg) {
    for (const file of ["src/cli.js", "dist/cli.js", "src/core/agent-session.js"]) {
      if (fs.existsSync(path.join(piPkg, file))) ok(`owned core file: ${file}`);
      else bad(`owned core build/source missing: ${file}`);
    }
  }
  const installedRuntime = path.join(AGENT_DIR, "runtime/core/coding-agent");
  if (fs.existsSync(installedRuntime)) {
    // Windows has a .cmd shim and macOS a POSIX shim that hand the installed core to the Node launcher; Linux has the Bash launcher.
    const windows = process.platform === "win32";
    const launcher = path.join(AGENT_DIR, "bin", windows ? "yunuspi.cmd" : "yunuspi");
    const selectsOwnedCore = windows
      ? '"%~dp0..\\scripts\\pi-launch.mjs" "%~dp0..\\runtime\\core\\coding-agent\\dist\\cli.js"'
      : process.platform === "linux"
        ? 'YUNUSPI_CORE_ROOT="$AGENT/runtime/core/coding-agent"'
        : '"$AGENT/scripts/pi-launch.mjs" "$AGENT/runtime/core/coding-agent/dist/cli.js"';
    if (fs.existsSync(launcher) && fs.readFileSync(launcher, "utf8").includes(selectsOwnedCore))
      ok("YunusPi launcher selects the installation-owned core");
    else bad("YunusPi launcher missing or drifted; reinstall the reviewed source");
  } else info("source checkout: installer launcher is checked after installation");
  const desktopRoot = path.join(AGENT_DIR, 'runtime/desktop');
  if (fs.existsSync(desktopRoot)) {
    try {
      const receipt = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'installation.json'), 'utf8'));
      const files = Object.entries(receipt.managedDesktopFiles ?? {});
      if (!files.length) throw Error('desktop source inventory missing');
      for (const [relative, hash] of files) {
        if (path.isAbsolute(relative) || relative.split(/[\\/]/).some(p => p === '..' || p === '.')) throw Error('unsafe desktop source inventory');
        const file = path.join(desktopRoot, relative);
        if (fs.lstatSync(file).isSymbolicLink() || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash) throw Error(`desktop source drift: ${relative}`);
      }
      ok(`desktop source: ${files.length} files match the installation receipt`);
      if (!fs.existsSync(path.join(AGENT_DIR, 'runtime/node_modules/electron/path.txt'))) throw Error('Electron distribution missing');
      ok('Electron runtime is installed');
    } catch (error) { bad(`Desktop integrity: ${error.message}`); }
  }
  info("core repair and automatic update watchers are retired; change owned source and rebuild");

  // ── 4. Config + memory store parse ───────────────────────────────────
  console.log("\n[4] Config + memory");
  for (const f of ["settings.json", "models.json", "models-store.json"]) {
    const p = path.join(AGENT_DIR, f);
    if (fs.existsSync(p)) {
      try {
        JSON.parse(fs.readFileSync(p, "utf-8"));
        ok(`${f} parses`);
      } catch (e) {
        bad(`${f} corrupt: ${e.message}`);
      }
    }
  }
  const modelsPath = path.join(AGENT_DIR, "models.json");
  if (fs.existsSync(modelsPath)) {
    const mode = fs.statSync(modelsPath).mode & 0o777;
    if (process.platform === "win32") {
      // Mode bits say nothing on Windows; the file sits under the user profile, which its access lists keep private.
      ok("models.json is under the user profile (Windows access lists apply; mode bits not checked)");
    } else if ((mode & 0o077) === 0) {
      ok("models.json permissions are private (0600-class)");
    } else if (FIX) {
      fs.chmodSync(modelsPath, 0o600);
      fixed(`models.json permissions hardened (${mode.toString(8)} -> 600)`);
    } else {
      bad(
        `models.json permissions are ${mode.toString(8)}; credentials require 600 (run with --fix)`,
      );
    }
  }
  try {
    const s = JSON.parse(
      fs.readFileSync(path.join(AGENT_DIR, "settings.json"), "utf-8"),
    );
    if (s.compaction?.keepRecentTokens > 20000) {
      info(
        `compaction.keepRecentTokens=${s.compaction.keepRecentTokens} (stock default 20000 — restore if not intentional)`,
      );
    }
  } catch {
    /* already reported */
  }
  const MEM_DIR = path.join(AGENT_DIR, "memory");
  let memOk = 0,
    memBad = 0;
  if (fs.existsSync(MEM_DIR)) {
    for (const f of fs
      .readdirSync(MEM_DIR)
      .filter((f) => f.endsWith(".json"))) {
      try {
        JSON.parse(fs.readFileSync(path.join(MEM_DIR, f), "utf-8"));
        memOk++;
      } catch {
        memBad++;
        bad(`memory file corrupt: ${f}`);
      }
    }
  }
  if (memOk > 0) ok(`${memOk} memory files parse`);
  if (memBad === 0 && memOk === 0) info("no memory files present");

  // ── 5. Model stickiness ──────────────────────────────────────────────
  console.log("\n[5] Model selection ownership");
  // Structural check of direct API calls, not a proof about aliases or runtime
  // authorization. Include maintained forks; top-level-only scans missed both
  // the recovery owner and the user-confirmed profile switch.
  const modelSelectionOwners = new Map([
    ["pi-subagents/src/extension/autonomous-recovery.ts", "bounded recovery"],
    ["free-models.ts", "child moves off a rate-limited free model to its next recovery route"],
    [
      "pi-subagents/src/slash/slash-commands.ts",
      "user-confirmed profile switch",
    ],
  ]);
  const observedOwners = new Set();
  let stickinessBad = 0;
  function checkModelSelection(dir) {
    if (!fs.existsSync(dir)) return; // Inventory checks report missing paths.
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git"].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        checkModelSelection(file);
        continue;
      }
      if (!entry.isFile() || !/\.(?:ts|js|mjs)$/.test(entry.name)) continue;
      const relative = path.relative(EXT_DIR, file).split(path.sep).join("/");
      const text = fs.readFileSync(file, "utf-8");
      const re = /\bpi\s*\.\s*setModel\s*\(/g;
      for (const m of text.matchAll(re)) {
        const lineStart = text.lastIndexOf("\n", m.index) + 1;
        const lineEnd = text.indexOf("\n", m.index);
        const line = text
          .slice(lineStart, lineEnd < 0 ? text.length : lineEnd)
          .trim();
        if (line.startsWith("*") || line.startsWith("//")) continue;
        if (modelSelectionOwners.has(relative)) {
          observedOwners.add(relative);
          continue;
        }
        stickinessBad++;
        bad(
          `${relative}: direct pi.setModel call on line ${text.slice(0, m.index).split("\n").length} — outside declared model-selection owners`,
        );
      }
    }
  }
  checkModelSelection(EXT_DIR);
  for (const owner of observedOwners)
    info(
      `model-selection owner: ${owner} (${modelSelectionOwners.get(owner)})`,
    );
  if (stickinessBad === 0)
    ok(
      "direct pi.setModel scan: no calls outside declared owners (structural coverage only)",
    );

  // ── 6. Third-party lifecycle scripts remain disabled in installed workspaces.
  console.log("\n[6] Dependency lifecycle policy");
  const npmPolicy = path.join(AGENT_DIR, "runtime/.npmrc");
  if (fs.existsSync(path.join(AGENT_DIR, "runtime"))) {
    if (fs.existsSync(npmPolicy) && /^ignore-scripts\s*=\s*true\s*$/m.test(fs.readFileSync(npmPolicy, "utf8")))
      ok("runtime npm lifecycle scripts disabled; core builds use the explicit owned build command");
    else bad("runtime lifecycle policy missing; reinstall the reviewed YunusPi source");
  } else info("source checkout: use npm ci --ignore-scripts before build:core");

  // ── 7. Duplicate package-skill prune (user ~/skills wins) ────────────
  console.log("\n[7] Duplicate package-skill prune (user skills win)");
  try {
    const userSkillRoots = [
      path.join(HOME, "skills"),
      path.join(AGENT_DIR, "skills"),
    ];
    const pkgSkillsRoot = path.join(NPM_DIR, "node_modules");
    const pruned = [];
    if (fs.existsSync(pkgSkillsRoot)) {
      for (const pkgDir of fs.readdirSync(pkgSkillsRoot)) {
        if (pkgDir.startsWith(".") || pkgDir.startsWith("@")) continue;
        const skillsDir = path.join(pkgSkillsRoot, pkgDir, "skills");
        if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory())
          continue;
        for (const name of fs.readdirSync(skillsDir)) {
          const pkgSkill = path.join(skillsDir, name);
          if (!fs.existsSync(path.join(pkgSkill, "SKILL.md"))) continue;
          const userWins = userSkillRoots.some((r) =>
            fs.existsSync(path.join(r, name, "SKILL.md")),
          );
          if (!userWins) continue;
          pruned.push(`${pkgDir}/skills/${name}`);
          if (FIX) {
            fs.rmSync(pkgSkill, { recursive: true, force: true });
          }
        }
      }
    }
    if (pruned.length === 0) {
      ok("no package skills shadowed by user skills");
    } else if (FIX) {
      fixed(
        `pruned ${pruned.length} duplicate package skill(s): ${pruned.join(", ")} (user copies win)`,
      );
    } else {
      bad(
        `${pruned.length} package skill(s) duplicate user ~/skills copies — run --fix to prune: ${pruned.join(", ")}`,
      );
    }
  } catch (e) {
    bad(`skill prune failed: ${String(e.message ?? e)}`);
  }
  // Skills under the user's own paths win over the shipped copies by design, so an older copy hides every later
  // improvement to the shipped skill. Informational: a customized skill is a legitimate reason to differ.
  try {
    const shadowed = findShadowed({ agentDir: AGENT_DIR, home: HOME });
    if (shadowed.length === 0) ok("no skill under your own skill paths hides a different shipped copy");
    else
      info(
        `${shadowed.length} skill(s) under your own skill paths win over a different shipped copy (${shadowed.slice(0, 6).map((entry) => entry.name).join(", ")}${shadowed.length > 6 ? ", …" : ""}); review with node ${path.join(AGENT_DIR, "scripts", "skill-mirrors.mjs")}, refresh with --apply (originals are backed up)`,
      );
  } catch (e) {
    info(`skill shadow check skipped: ${String(e.message ?? e)}`);
  }

  // ── 8. harness-backup command (script + extension survive updates) ────
  console.log("\n[8] harness-backup command");
  {
    const scriptPath = path.join(AGENT_DIR, "scripts", "harness-backup.mjs");
    if (fs.existsSync(scriptPath)) {
      try {
        execFileSync("node", ["--check", scriptPath], { stdio: "pipe" });
        const src = fs.readFileSync(scriptPath, "utf-8");
        if (!src.includes("NEVER_PRINT_SECRETS")) {
          bad("harness-backup.mjs lost its secret-redaction marker");
        } else if (
          /console\.(log|error|warn)\s*\([^)]*process\.env/.test(src)
        ) {
          bad(
            "harness-backup.mjs console.* uses process.env (may leak values)",
          );
        } else {
          ok(
            "scripts/harness-backup.mjs present, parses, redaction marker intact",
          );
        }
      } catch (e) {
        bad(
          `harness-backup.mjs syntax error: ${(e.stderr || e.message).toString().slice(0, 400)}`,
        );
      }
    } else {
      bad("scripts/harness-backup.mjs missing");
    }
  }

  // ── 9. Retired-component reference scan ──────────────────────────────
  console.log("\n[9] Retired-component reference scan");
  // WHY a live tombstone table: retiring a component used to be two
  // independent edits (delete the file, scrub the docs) that could silently
  // diverge — a name could linger in a registry comment or backup list long
  // after the component was gone. The table lives in the manifest (the one
  // inventory), so the retirement workflow is: delete the component + remove
  // it from its list + tombstone it in retired[]; this scan then reports
  // every stale mention the cleanup missed. History files are NOT scanned
  // — they are a journal, not a registry.
  if (manifest.ok) {
    const retired = manifest.retired;
    let refBad = 0;
    if (retired.length === 0) {
      ok("retired table empty — nothing tombstoned");
    } else {
      // Shape check (a malformed tombstone silently scans nothing).
      for (const r of retired) {
        if (!r || typeof r.name !== "string" || typeof r.retired !== "string")
          bad(
            "retired[] entry missing name/retired strings — fix the manifest",
          );
      }
      // 9a. Re-registered while retired?
      for (const r of retired) {
        const n = r.name;
        const rereg = [
          manifest.extensions.includes(n) && "extensions[]",
          manifest.lib.includes(n) && "lib[]",
          Object.keys(manifest.forks).some((k) => path.basename(k) === n) &&
            "forks{}",
          manifest.npmPackages.includes(n) && "npmPackages[]",
        ].filter(Boolean);
        if (rereg.length > 0)
          bad(
            `retired name re-registered in manifest ${rereg.join(" + ")}: ${n}`,
          );
      }
      // 9b. Resurrection guard (file reappeared on disk).
      for (const r of retired) {
        for (const hit of retireResurrections(r.name))
          bad(
            `retired file reappeared on disk: ${hit} — delete it or un-retire it in extensions/manifest.json`,
          );
      }
      // 9c. Stale-mention scan over registries/docs.
      const docFiles = retireDocFiles();
      if (docFiles.length === 0) {
        bad(
          "no scan targets found (HARNESS-MAINTENANCE.md / scripts missing?)",
        );
      }
      // Built once: a pattern per name per line was 1.5 million compilations.
      const retiredMentions = retired.map((r) => [r.name, retireNameRe(r.name)]);
      for (const file of docFiles) {
        let text;
        try {
          text = fs.readFileSync(file, "utf-8");
        } catch (e) {
          bad(`cannot read scan target ${file}: ${e.message}`);
          continue;
        }
        const isMd = file.endsWith(".md");
        const lines = text.split("\n");
        let sectionRecord = false;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (isMd && /^#{1,6}\s+/.test(line)) {
            sectionRecord = RETIRE_RECORD_RE.test(line);
          }
          if (RETIRE_RECORD_RE.test(line) || (isMd && sectionRecord)) continue;
          for (const [name, mention] of retiredMentions) {
            if (mention.test(line)) {
              refBad++;
              bad(
                `${path.relative(AGENT_DIR, file)}:${i + 1}: stale mention of retired "${name}" — ${line.trim().slice(0, 120)}`,
              );
            }
          }
        }
      }
      if (refBad === 0 && docFiles.length > 0)
        ok(
          `${retired.length} retired names clean across ${docFiles.length} docs/scripts (deletion records only)`,
        );
    }
  } else {
    info("retired scan skipped: manifest.json unreadable (see above)");
  }

  // ── 10. Runtime behavior (child process, 60s) ─────────────────────────
  // Inventory and syntax checks cannot prove the customizations are in force:
  // the built prompt may have lost the owner rule, an upstream rename may have
  // silenced a hook, or dist may lag src. Run the runtime check in a child so a
  // stuck import cannot hang verification; a problem is a failure.
  console.log("\n[10] Runtime behavior");
  {
    const script = path.join(import.meta.dirname, "lib", "runtime-check.mjs");
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "yunuspi-runtime-home-"));
    let report = null;
    try {
      const result = await runRuntimeCheckChild({
        script,
        coreDir: piPkg ?? undefined,
        agentDir: AGENT_DIR,
        timeoutMs: 60_000,
        env: { HOME: tempHome, USERPROFILE: tempHome },
      });
      if (result.timedOut)
        bad("runtime check timed out after 60s — installed behavior is unproven");
      else if (result.error)
        bad(`runtime check failed to spawn: ${result.error.message}`);
      else {
        try {
          report = JSON.parse(result.stdout);
        } catch {
          const first = (result.stderr || result.stdout || "").split("\n").find(Boolean) || "(no output)";
          bad(
            `runtime check produced no readable result (exit ${result.code}): ${first.slice(0, 300)}`,
          );
        }
      }
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    if (report) {
      // Problems first, then one line per item group. Each problem line counts
      // as a failure; the group line only summarizes it.
      for (const problem of report.problems ?? [])
        bad(`${problem.label ?? problem.item}: ${problem.detail}`);
      for (const item of report.items ?? []) {
        const line = `${item.label}: ${item.summary}`;
        if (item.state === "problem")
          console.log(
            `  ✗ ${line} (${item.problems.length} problem${item.problems.length === 1 ? "" : "s"})`,
          );
        else if (item.state === "not checked") info(`${item.label}: not checked — ${item.summary}`);
        else ok(line);
      }
    }
  }

  // ── 11. Optional smoke test ──────────────────────────────────────────
  if (SMOKE) {
    console.log("\n[11] Smoke test (1 tiny LLM call)");
    const smoke = await runSmokeTest(AGENT_DIR);
    if (
      smoke.code === 0 &&
      !smoke.killed &&
      !smoke.error &&
      /(?:^|\n)OK\s*(?:\n|$)/.test(smoke.stdout)
    )
      ok("installed yunuspi smoke test passed (extensions load, model responds)");
    else if (smoke.killed) bad(`smoke test timed out after 180s (SIGKILLed)`);
    else if (smoke.error)
      bad(`smoke test failed to spawn: ${smoke.error.message}`);
    else
      bad(
        `smoke test failed (exit ${smoke.code}, signal ${smoke.signal}): ${(smoke.stderr || smoke.stdout || "(no output)").slice(0, 400)}`,
      );
  } else {
    info("smoke test skipped (pass --smoke to run one tiny LLM call)");
  }

  const summary =
    failures === 0
      ? repaired > 0
        ? `PASS (${repaired} issue(s) repaired)`
        : "PASS"
      : `${failures} issue(s) need attention`;
  // RESULT remains a compatibility-stable structural exit summary. Make the
  // coverage boundary explicit so a plain PASS cannot be mistaken for the
  // behavioral regression suite or a live provider smoke test.
  console.log(
    `COVERAGE: ${SMOKE ? "structural + live provider smoke (behavioral suite not run)" : "structural only (behavioral suite and live provider smoke not run)"}`,
  );
  console.log(`\nRESULT: ${summary}`);
  process.exit(failures === 0 ? 0 : 1);
}

// One lock for scheduled updates, manual verification and periodic repair.
// FD 9 is inherited from the owning shell; validate it before trusting the flag.
const lockPath = path.join(AGENT_DIR, "logs", "harness-update.lock");
fs.mkdirSync(path.dirname(lockPath), { recursive: true });
let locked = false;
try {
  const held = fs.fstatSync(9),
    expected = fs.statSync(lockPath);
  locked =
    process.env.PI_HARNESS_LOCK_HELD === "1" &&
    held.ino === expected.ino &&
    held.dev === expected.dev &&
    spawnSync("flock", ["-n", "9"], {
      stdio: [
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        9,
      ],
    }).status === 0;
} catch {
  /* direct invocation must acquire the lock */
}
if (process.platform !== "linux") {
  // No flock outside Linux. The session lease (pid files) is the lock there: a
  // repair holds it exclusively and is deferred while a session is live.
  (async () => {
    let release;
    if (FIX) {
      const { acquireExclusive } = await import("./lib/session-lease.mjs");
      try {
        release = await acquireExclusive(AGENT_DIR, { timeoutMs: 0 });
      } catch {
        console.error(
          "Pi sessions active; repairs deferred (exit 75). Re-run after sessions end, or use `verify-harness.mjs --staged` to validate without writing.",
        );
        process.exitCode = 75;
        return;
      }
    }
    try {
      await main();
    } finally {
      await release?.();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else if (locked) {
  (async () => {
    if (FIX) {
      const sessionLock = path.join(AGENT_DIR, "logs", "harness-session.lock");
      let sessionHeld = false;
      try {
        const held = fs.fstatSync(8),
          expected = fs.statSync(sessionLock);
        sessionHeld =
          process.env.PI_HARNESS_SESSION_LOCK_HELD === "1" &&
          held.ino === expected.ino &&
          held.dev === expected.dev &&
          spawnSync("flock", ["-n", "8"], {
            stdio: [
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              8,
            ],
          }).status === 0;
      } catch {}
      if (!sessionHeld) {
        const child = spawn(
          "/bin/bash",
          [
            "-c",
            'exec 8>"$1" || exit 1; flock -n -E 75 8 || exit $?; export PI_HARNESS_SESSION_LOCK_HELD=1; exec "$2" "${@:3}"',
            "harness-session-lock",
            sessionLock,
            process.execPath,
            ...process.argv.slice(1),
          ],
          {
            stdio: [
              "inherit",
              "inherit",
              "inherit",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              "ignore",
              9,
            ],
          },
        );
        child.on("error", (error) => {
          console.error(error.message);
          process.exitCode = 1;
        });
        child.on("exit", (code) => {
          // Exit 75 means the exclusive session lease is held by a live session,
          // so a writing repair was deferred. Say so explicitly and point at the
          // read-only alternative instead of a bare non-zero exit.
          if (code === 75)
            console.error(
              "Pi sessions active; repairs deferred (exit 75). Re-run after sessions end, or use `verify-harness.mjs --staged` to validate without writing.",
            );
          process.exitCode = code ?? 1;
        });
        return;
      }
      const core = findPiPackage();
      if (!STAGED && core && activePiProcesses(core).length) {
        console.error(
          "Pi sessions active; repairs deferred (exit 75). Re-run after sessions end, or use `verify-harness.mjs --staged` to validate without writing.",
        );
        process.exitCode = 75;
        return;
      }
    }
    await main();
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  const child = spawn(
    "/bin/bash",
    [
      "-c",
      'exec 9>"$1" || exit 1; flock -w 120 -E 75 9 || exit $?; export PI_HARNESS_LOCK_HELD=1; exec "$2" "${@:3}"',
      "harness-lock",
      lockPath,
      process.execPath,
      ...process.argv.slice(1),
    ],
    { stdio: "inherit" },
  );
  child.on("error", (e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
