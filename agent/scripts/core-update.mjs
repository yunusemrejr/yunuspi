#!/usr/bin/env node
// YunusPi updates install YunusPi-owned source. `--source` installs a reviewed
// local checkout offline; without `--source` the updater checks the pinned
// GitHub repository, downloads that commit's archive and installs it.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

export { activePiProcesses } from './lib/active-core-processes.mjs';

const USAGE = 'Usage: yunuspi update [--source /path/to/reviewed/yunuspi [--offline] [--skip-needle]] | yunuspi update --latest [--json] | yunuspi update --check [--json]';
const INSTALL_FLAGS = ['--apply', '--backup-existing', '--preserve-state'];

function defaultAgentDir(agent = process.env.PI_CODING_AGENT_DIR) {
  return path.resolve(agent || path.join(os.homedir(), '.pi/agent'));
}

export function updateInvocation(args, agent = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi/agent')) {
  let source, offline = false, skipNeedle = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source' && args[i + 1] && !args[i + 1].startsWith('--')) source = path.resolve(args[++i]);
    else if (args[i] === '--offline') offline = true;
    else if (args[i] === '--skip-needle') skipNeedle = true;
    else throw Error(USAGE);
  }
  if (!source) {
    if (args.length) throw Error(USAGE);
    return null;
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'core/coding-agent/package.json'), 'utf8'));
  if (manifest.name !== '@yunuspi/coding-agent') throw Error('Update source must own @yunuspi/coding-agent');
  const installer = path.join(source, 'scripts/install.mjs');
  const stat = fs.lstatSync(installer);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Update source needs a regular reviewed installer');
  return [installer, ...INSTALL_FLAGS, '--target', path.resolve(agent), offline ? '--offline' : '--install-deps', ...(skipNeedle ? ['--skip-needle'] : [])];
}

// The updater ships with the owned core; an unpacked source tree and an
// installed tree keep it in different places, so probe both.
function updaterModule(agentDir) {
  const candidates = [
    path.join(agentDir, 'runtime/core/coding-agent/dist/core/updater.js'),
    path.join(agentDir, 'runtime/core/coding-agent/src/core/updater.js'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../core/coding-agent/dist/core/updater.js'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../core/coding-agent/src/core/updater.js'),
  ];
  for (const file of candidates) if (fs.existsSync(file)) return import(pathToFileURL(file).href);
  throw Error('The updater module is missing from this installation; reinstall from a reviewed source.');
}

export async function checkAgentUpdate(options = {}) {
  const agentDir = defaultAgentDir(options.agent);
  const updater = await updaterModule(agentDir);
  const result = await updater.checkForUpdates({ agentDir, repo: options.repo, branch: options.branch, force: options.force, fetchImpl: options.fetchImpl });
  return { ...result, agentDir };
}

export function formatUpdateStatus(result) {
  const lines = [`YunusPi update check (${result.repo}@${result.branch})`];
  if (result.status === 'offline') lines.push('Offline: PI_OFFLINE disables update checks. Install a reviewed checkout with --source.');
  else if (result.status === 'error') lines.push(`Check failed: ${result.error}`);
  lines.push(`Installed: ${result.currentVersion ?? 'unknown version'}${result.currentCommit ? ` (${result.currentCommit.slice(0, 12)})` : ''}`);
  if (result.latestVersion || result.latestCommit) lines.push(`Latest: ${result.latestVersion ?? 'unknown version'}${result.latestCommit ? ` (${result.latestCommit.slice(0, 12)})` : ''}`);
  if (result.commitMessage) lines.push(`Message: ${result.commitMessage}`);
  if (result.commitDate) lines.push(`Date: ${result.commitDate}`);
  if (result.status === 'ok') lines.push(result.available ? `Update available. Run: yunuspi update --latest` : 'Already up to date.');
  return lines.join('\n');
}

// One click: check, stage the exact commit, install it, then verify the tree
// that was just installed (the running process belongs to the old tree).
export async function runGithubUpdate(options = {}) {
  const agentDir = defaultAgentDir(options.agent);
  const log = options.log ?? ((line) => console.log(line));
  const check = await checkAgentUpdate({ ...options, agentDir, force: true });
  if (check.status === 'offline') throw Error('Offline: PI_OFFLINE disables GitHub updates. Use --source /path/to/reviewed/yunuspi.');
  if (check.status === 'error') throw Error(`Update check failed: ${check.error}`);
  if (!check.available || !check.latestCommit) return { ...check, installed: false };
  const updater = await updaterModule(agentDir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-update-'));
  // Keep stdout parseable for --json even while child processes report progress.
  const stdio = options.json ? ['inherit', 2, 2] : 'inherit';
  try {
    log(`Downloading ${check.repo}@${check.latestCommit.slice(0, 12)} ...`);
    const staged = await updater.stageUpdateFromGitHub({ repo: check.repo, sha: check.latestCommit, tmpDir, fetchImpl: options.fetchImpl });
    const installer = path.join(staged.stagedSourceDir, 'scripts/install.mjs');
    log(`Installing ${staged.stagedSourceDir} -> ${agentDir} ...`);
    const installed = spawnSync(process.execPath, [
      installer, ...INSTALL_FLAGS, '--install-deps', '--target', agentDir,
      '--source-commit', check.latestCommit, '--source-repo', check.repo, '--source-branch', check.branch,
    ], { stdio });
    if (installed.error) throw installed.error;
    if (installed.status !== 0) throw Error(`Installer exited with ${installed.signal ?? installed.status}; the previous installation is preserved.`);
    const verifier = path.join(agentDir, 'scripts/verify-harness.mjs');
    if (fs.existsSync(verifier)) {
      log(`Verifying ${agentDir} ...`);
      const verified = spawnSync(process.execPath, [verifier], { stdio, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } });
      if (verified.error) console.error(`Verification could not run: ${verified.error.message}`);
      else if (verified.status !== 0 && process.platform !== 'win32') throw Error(`Verification did not pass (${verified.signal ?? verified.status}); installation completed.`);
    }
    return { ...check, installed: true, sha: check.latestCommit };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// After a successful install, print the installed tree's own verification
// result. The update command runs the old tree's code, so it invokes the script
// that was just installed against the target.
function printVerification(target) {
  const script = path.join(target, 'scripts/verify-harness.mjs');
  if (!fs.existsSync(script)) {
    console.log(`Verification: not run (${script} is missing from the installed tree).`);
    return;
  }
  console.log(`\nVerifying ${target} ...`);
  const verify = spawnSync(process.execPath, [script], {
    stdio: 'inherit',
    env: { ...process.env, PI_CODING_AGENT_DIR: target },
  });
  if (verify.error) console.error(`Verification could not run: ${verify.error.message}`);
  else if (process.platform === 'win32' && verify.status !== 0) {
    console.error(`Verification did not pass (${verify.signal ?? verify.status}); installation completed.`);
  }
}

function usage() {
  console.log(`YunusPi owns its core: no automatic background core updates or upstream version checks are performed.\nAsk for an update explicitly:\n  yunuspi update --check [--json]                 check the pinned repository for a newer commit\n  yunuspi update --latest [--json]                download and install that commit (one click)\n  yunuspi update --source /path/to/reviewed/yunuspi [--offline] [--skip-needle]\nUpdates download the SHA-pinned YunusPi archive, install it over this tree and run the installed verifier. Private state and compatible customizations carry forward. Source conflicts reject the update; the previous managed installation and configuration are preserved as a private backup.`);
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const flags = args.filter((arg) => arg !== '--json');
  if (args.length === 0 || flags.includes('--help')) {
    usage();
    return;
  }
  if (flags.includes('--check') || flags.includes('--latest')) {
    const latest = flags.includes('--latest');
    if (flags.length !== 1) throw Error(USAGE);
    const run = latest
      ? runGithubUpdate({ agentDir: defaultAgentDir(), json, log: json ? () => {} : (line) => console.log(line) })
      : checkAgentUpdate({ agentDir: defaultAgentDir(), force: true });
    run.then((result) => {
      if (json) console.log(JSON.stringify(result, null, 2));
      else if (latest) console.log(result.installed ? `Updated to ${result.sha.slice(0, 12)}.` : 'Already up to date.');
      else console.log(formatUpdateStatus(result));
      if (!latest && result.status !== 'ok') process.exitCode = result.status === 'offline' ? 0 : 1;
    }).catch((error) => {
      if (json) console.log(JSON.stringify({ status: 'error', available: false, error: error.message }, null, 2));
      else console.error(error.message);
      process.exitCode = 1;
    });
    return;
  }
  const invocation = updateInvocation(args);
  if (!invocation) {
    usage();
    return;
  }
  // The reviewed installer owns the session lock (flock on Linux, the
  // session lease on Windows). Holding it here would block the installer.
  const result = spawnSync(process.execPath, invocation, {stdio: 'inherit'});
  if (result.error) throw result.error;
  const target = invocation[invocation.indexOf('--target') + 1];
  if (result.status === 0 && target) printVerification(target);
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    if (process.argv.slice(2).includes('--json')) console.log(JSON.stringify({ status: 'error', available: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
