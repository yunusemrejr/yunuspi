#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';
// Without --download-electron a cache miss fails instead of fetching a desktop binary.
const electronMirror = 'http://127.0.0.1:0/';
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function argumentsForSmoke(args) {
  let keep = false, download = false, existing;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--keep' && !keep) keep = true;
    else if (args[i] === '--download-electron' && !download) download = true;
    else if (args[i] === '--skip-install' && !existing && args[i + 1] && !args[i + 1].startsWith('--')) existing = args[++i];
    else throw Error('Usage: node scripts/install-smoke.mjs [--keep] [--download-electron] [--skip-install <scratch target>]');
  }
  return { keep, download, existing };
}

// With --download-electron an absolute electron_config_cache from the caller (the CI cache folder) replaces the
// scratch cache, so the pinned Electron archive is downloaded once and reused; everything else stays in the scratch.
function electronCache(scratch, download) {
  const shared = process.env.electron_config_cache;
  return download && shared && path.isAbsolute(shared) ? path.resolve(shared) : path.join(scratch, 'electron-cache');
}

function scratchEnvironment(scratch, download) {
  const inherited = /^(PATH|PATHEXT|SystemRoot|SystemDrive|ComSpec|WINDIR|ProgramFiles(?:\(x86\))?|ProgramW6432|OS|LANG|LC_[A-Z_]+|CARGO_HOME|RUSTUP_HOME|CARGO_TARGET_DIR|RUSTUP_TOOLCHAIN)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.test(key) && key.toUpperCase() !== 'PATH'));
  const dirs = Object.fromEntries(Object.entries({
    HOME: 'home', USERPROFILE: 'home', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache', XDG_STATE_HOME: 'state', XDG_RUNTIME_DIR: 'run',
    APPDATA: 'appdata', LOCALAPPDATA: 'localappdata', TMPDIR: 'tmp', TMP: 'tmp', TEMP: 'tmp',
  }).map(([key, name]) => [key, path.join(scratch, name)]));
  dirs.electron_config_cache = electronCache(scratch, download);
  for (const dir of new Set(Object.values(dirs))) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The scratch HOME would hide the Rust toolchain, the crate cache and npm's cache, so those stay the real ones:
  // npm's cache is content-addressed and warmed by setup-node, as a reinstall on a used machine would find it.
  const npmCache = process.env.npm_config_cache
    || (process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'npm-cache') : path.join(os.homedir(), '.npm'));
  const kept = { npm_config_cache: npmCache, CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup') };
  return { ...env, ...kept, ...dirs, PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
    npm_config_userconfig: path.join(scratch, 'npmrc'), npm_config_globalconfig: path.join(scratch, 'global-npmrc'),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(scratch, 'no-session-bus')}`,
    CI: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', ...(download ? {} : { ELECTRON_MIRROR: electronMirror }) };
}

function seedElectronCache(destination) {
  // setup-desktop installs the pinned runtime through @electron/get. Cache it
  // locally first so the install cannot fall through to a GitHub download.
  const version = manifest.devDependencies.electron;
  const item = `electron-v${version}-${process.platform}-${process.arch}.zip`;
  const key = mirror => createHash('sha256').update(`${mirror}v${version}`).digest('hex');
  const cache = process.env.electron_config_cache || (win
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron', 'Cache')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches', 'electron')
      : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'electron'));
  const archive = path.join(cache, key('https://github.com/electron/electron/releases/download/'), item);
  if (!fs.existsSync(archive)) throw Error(`Pinned Electron archive is not cached: ${archive}. Run npm run setup:desktop first, set electron_config_cache to a populated cache, or pass --download-electron.`);
  const isolated = path.join(destination, key(electronMirror));
  fs.mkdirSync(isolated, { recursive: true });
  fs.copyFileSync(archive, path.join(isolated, item));
}

function installedCommand(target, args, options) {
  const launcher = path.join(target, 'bin', win ? 'yunuspi.cmd' : 'yunuspi');
  if (!win) return run(launcher, args, options);
  // These are fixed smoke arguments, not user input. Expand the full script
  // path inside quotes, and pass cmd.exe its /s outer quotes verbatim.
  assert(args.every(arg => /^[\w.,-]+$/.test(arg)), 'Unsafe Windows smoke argument');
  return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', `""%YUNUSPI_SMOKE_LAUNCHER%" ${args.join(' ')}"`], {
    ...options, windowsVerbatimArguments: true, env: { ...options.env, YUNUSPI_SMOKE_LAUNCHER: launcher },
  });
}

async function keyless(target, scratch, options) {
  const model = 'smoke-fixture';
  const provider = 'smoke-example';
  const sample = 'yunuspi-read-fixture';
  const answer = `yunuspi-smoke ${sample}`;
  const workspace = path.join(scratch, 'workspace');
  const agent = path.join(scratch, 'fixture-agent');
  fs.mkdirSync(workspace);
  fs.mkdirSync(agent);
  const file = path.join(workspace, 'sample.txt');
  fs.writeFileSync(file, `${sample}\n`);
  const shellTool = win ? 'powershell' : 'bash';
  const calls = [
    { id: 'smoke-shell', name: shellTool, args: { command: 'echo yunuspi-smoke' }, expected: 'yunuspi-smoke' },
    { id: 'smoke-read', name: 'read', args: { path: file }, expected: sample },
  ];
  let request = 0, fixtureError;
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const part of req) {
        body += part;
        assert(body.length < 1_000_000, 'Fixture request is too large');
      }
      const input = JSON.parse(body);
      assert.equal(input.model, model);
      const step = request++;
      assert(step <= calls.length, 'Fixture received an unexpected model request');
      if (step > 0) {
        const tool = input.messages.at(-1);
        const previous = calls[step - 1];
        assert.equal(tool.role, 'tool');
        assert.equal(tool.tool_call_id, previous.id);
        assert(tool.content.trim() === previous.expected, `${previous.name} did not return the expected result: ${tool.content}`);
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
        id: `smoke-${step}`, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      const call = calls[step];
      if (call) chunk({ role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] });
      else chunk({ role: 'assistant', content: answer });
      chunk({}, call ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    } catch (error) {
      fixtureError ??= error;
      res.writeHead(400).end('Invalid smoke fixture request');
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProvider: provider, defaultModel: model, defaultThinkingLevel: 'off', retry: { enabled: false } }));
    fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { [provider]: {
      api: 'openai-completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'synthetic-example-key',
      models: [{ id: model, name: 'Local fixture', contextWindow: 100_000, maxTokens: 2000 }],
    } } }));
    const { stdout } = await installedCommand(target, ['--offline', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', `${shellTool},read`, '-p', 'smoke-fixture'], {
      ...options, cwd: workspace, env: { ...options.env, PI_CODING_AGENT_DIR: agent },
    }).catch(error => { throw fixtureError ?? error; });
    if (fixtureError) throw fixtureError;
    assert.equal(request, 3, 'Expected two tool calls and a final model request');
    assert(stdout.includes(answer), `Missing fixture response: ${stdout.trim()}`);
    // The session is saved, as in everyday use: a platform that cannot write it fails here.
    const saved = fs.readdirSync(path.join(agent, 'sessions'), { recursive: true }).filter(name => name.endsWith('.jsonl'));
    assert.equal(saved.length, 1, 'Expected the run to save one session transcript');
    assert(fs.readFileSync(path.join(agent, 'sessions', saved[0]), 'utf8').includes(answer), 'The saved transcript is missing the answer');
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}

function failureOutput(error) {
  return [error.stderr, error.stdout, error.message].filter(Boolean).map(text => String(text).trim()).filter(Boolean).join('\n');
}

function listOutsideTarget(scratch, target) {
  const parts = path.relative(scratch, target).split(path.sep);
  let dir = scratch;
  const entries = [];
  for (const part of parts) {
    entries.push(...fs.readdirSync(dir).filter(name => name !== part).map(name => path.relative(scratch, path.join(dir, name))));
    dir = path.join(dir, part);
  }
  const desktop = path.join(scratch, 'home', '.local', 'share', 'applications');
  if (fs.existsSync(desktop)) entries.push(...fs.readdirSync(desktop).map(name => path.relative(scratch, path.join(desktop, name))));
  console.log(`Scratch entries outside target: ${entries.sort().join(', ')}`);
}

function writeTimings(timings, nativeBuild) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary || !timings.length) return;
  const rows = timings.map(([name, secs]) => `| ${name} | ${secs} |`).join('\n');
  fs.appendFileSync(summary, `### Installer smoke timings (${process.platform} ${process.arch})\n\nNative core · ${nativeBuild}\n\n| Phase | Seconds |\n|---|---|\n${rows}\n\n`);
}

async function main() {
  const { keep, download, existing } = argumentsForSmoke(process.argv.slice(2));
  const temporary = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(temporary, 'yunuspi smoke '));
  console.log(`Scratch: ${scratch}`);
  let failed = false;
  let nativeBuild = existing ? 'existing installation' : 'unavailable';
  const timings = [];
  const seconds = started => ((performance.now() - started) / 1000).toFixed(1);
  async function step(name, action, tolerated = false) {
    const started = performance.now();
    try { const detail = await action(); console.log(`PASS ${name}${detail ? ` (${detail})` : ''} [${seconds(started)} s]`); return true; }
    catch (error) {
      console.error(failureOutput(error));
      console.log(`FAIL ${name}${tolerated ? ' (allowed on Windows unless YUNUSPI_SMOKE_STRICT=1)' : ''} [${seconds(started)} s]`);
      if (!tolerated) failed = true;
      return false;
    } finally { timings.push([name, seconds(started)]); }
  }
  try {
    const env = scratchEnvironment(scratch, download);
    let target = path.join(env.HOME, '.pi', 'agent');
    const options = { cwd: scratch, env, timeout: 90_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
    const installed = await step('install', async () => {
      if (existing) {
        const proposed = path.relative(temporary, path.resolve(existing));
        assert(proposed && !proposed.startsWith(`..${path.sep}`) && proposed !== '..' && !path.isAbsolute(proposed), '--skip-install must point inside the system temporary directory');
        target = fs.realpathSync(existing);
        const actual = path.relative(temporary, target);
        assert(actual && !actual.startsWith(`..${path.sep}`) && actual !== '..' && !path.isAbsolute(actual), '--skip-install cannot follow a path outside the system temporary directory');
        assert(fs.existsSync(path.join(target, 'installation.json')), '--skip-install requires an installed scratch target');
        return 'reused scratch install';
      }
      if (process.env.GITHUB_ACTIONS === 'true' && process.env.YUNUSPI_SMOKE_REUSE_RUST === '1') {
        Object.assign(env, { GITHUB_ACTIONS: 'true', YUNUSPI_SMOKE_REUSE_RUST: '1' });
      }
      if (!download) seedElectronCache(env.electron_config_cache);
      const { stdout } = await run(process.execPath, [path.join(root, 'scripts', 'install.mjs'), '--apply', '--install-deps', '--skip-needle'], { ...options, timeout: 1_800_000 });
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith('Rust core reused')) {
          nativeBuild = 'exact cache hit';
          console.log(line);
        }
        const match = /^Phase (.+): ([\d.]+) s$/.exec(line);
        if (match) { console.log(line); timings.push([`install: ${match[1]}`, match[2]]); }
      }
      assert(fs.existsSync(path.join(target, 'installation.json')), 'Installer did not create the scratch target');
      const { rustCore } = JSON.parse(fs.readFileSync(path.join(target, 'installation.json'), 'utf8'));
      if (rustCore?.built && nativeBuild === 'unavailable') nativeBuild = 'built from source';
      console.log(`Rust core: ${rustCore?.built ? `${nativeBuild} (${rustCore.binary})` : `not built (${rustCore?.reason ?? 'no receipt'})`}`);
      // CI sets this on every runner that has the toolchain, so a silent fall back to the JavaScript core fails the job.
      if (process.env.YUNUSPI_SMOKE_REQUIRE_RUST === '1') {
        assert.equal(rustCore?.built, true, `installation.json rustCore.built is not true: ${rustCore?.reason ?? 'no rustCore entry'}`);
        assert(fs.existsSync(path.join(target, rustCore.binary)), `The recorded Rust binary is missing: ${rustCore.binary}`);
      }
      // Populate the exact cache only from a successfully installed native binary.
      // Cargo's dependency cache can contain an older executable on a source miss.
      if (process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_TEMP && rustCore?.built) {
        const native = path.join(process.env.RUNNER_TEMP, 'yunuspi-native');
        fs.mkdirSync(native, { recursive: true });
        fs.copyFileSync(path.join(target, rustCore.binary), path.join(native, path.basename(rustCore.binary)));
      }
      listOutsideTarget(scratch, target);
    });
    if (installed) {
      await step('version', async () => {
        const { stdout } = await installedCommand(target, ['--version'], options);
        const [name, version] = stdout.trim().split(' ');
        assert.equal(name, 'YunusPi');
        assert.equal(version, manifest.version);
        return manifest.version;
      });
      await step('verify-harness', async () => {
        const { stdout, stderr } = await run(process.execPath, [path.join(target, 'scripts', 'verify-harness.mjs')], {
          ...options, env: { ...env, PI_CODING_AGENT_DIR: target },
        });
        if (!/^RESULT: PASS(?:\s|$)/m.test(stdout)) throw Object.assign(Error('Missing RESULT: PASS'), { stdout, stderr });
        return 'RESULT: PASS';
      }, win && process.env.YUNUSPI_SMOKE_STRICT !== '1');
      await step('keyless shell and read', () => keyless(target, scratch, options));
    } else {
      for (const name of ['version', 'verify-harness', 'keyless shell and read']) console.log(`FAIL ${name} (install unavailable)`);
    }
  } finally {
    if (!keep) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    writeTimings(timings, nativeBuild);
  }
  if (failed) process.exitCode = 1;
}

try { await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
