#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { enableCompileCache } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireShared } from './lib/session-lease.mjs';
import { chooseCore } from './lib/rust-core.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const missingCore = 'YunusPi core is not built. Run npm ci --ignore-scripts and npm run build:core inside agent/runtime, or reinstall with --install-deps.';

export function configureLauncher(env, agentDir, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const bin = paths.join(agentDir, 'bin');
  env.PI_CODING_AGENT_DIR = agentDir;
  env.YUNUSPI_CORE_ROOT ??= paths.join(agentDir, 'runtime', 'core', 'coding-agent');
  env.PI_SUBAGENT_PI_BINARY ??= paths.join(bin, platform === 'win32' ? 'yunuspi.cmd' : 'yunuspi');
  const pathKey = platform === 'win32' ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH' : 'PATH';
  env[pathKey] = env[pathKey] ? `${bin}${paths.delimiter}${env[pathKey]}` : bin;
}

/** Runs the Rust binary with this process's streams, passing termination signals on, and resolves with its exit status. */
function runRustCore(binary, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: 'inherit', env, windowsHide: true });
    const forward = signal => child.kill(signal);
    const signals = ['SIGINT', 'SIGTERM'];
    for (const signal of signals) process.on(signal, forward);
    const done = finish => (...value) => { for (const signal of signals) process.off(signal, forward); finish(...value); };
    child.once('error', done(reject));
    child.once('exit', done((code, signal) => resolve(code ?? (signal ? 128 : 1))));
  });
}

async function main([entry, ...args]) {
  const env = process.env;
  const agentDir = env.PI_CODING_AGENT_DIR || path.dirname(scriptsDir);
  configureLauncher(env, agentDir);

  if (args[0] === '--unattended' || args[0] === '--interactive-approvals') {
    env.YUNUSPI_APPROVAL_MODE = args.shift() === '--unattended' ? 'unattended' : 'interactive';
  }
  // The installer takes an exclusive lease, so dispatch before acquireShared.
  if ((args[0] === 'update' && args.some(arg => ['--source', '--check', '--latest'].includes(arg))) || args[0] === 'doctor') {
    const command = args.shift();
    const script = path.join(scriptsDir, command === 'doctor' ? 'doctor.mjs' : 'core-update.mjs');
    if (command === 'doctor' && !fs.statSync(script, { throwIfNoEntry: false })?.isFile()) throw Error('doctor is not installed');
    const result = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal && process.platform !== 'win32') process.kill(process.pid, result.signal);
    return result.status ?? 1;
  }

  const choice = chooseCore({ env, agentDir, entry, args });
  env.YUNUSPI_CORE = choice.requested;
  if (choice.binary) env.YUNUSPI_RUST_CORE = choice.binary;
  if (choice.notice) console.error(choice.notice);
  if (choice.core === 'rust') {
    await acquireShared(agentDir, { onWait: () => console.error('YunusPi is waiting for a harness update or verification to finish...') });
    return runRustCore(choice.binary, choice.args, env);
  }
  if (!entry || !fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) throw Error(missingCore);
  if (!Object.hasOwn(env, 'NODE_COMPILE_CACHE')) {
    const cache = path.join(agentDir, 'cache', 'node-compile-cache');
    try {
      fs.mkdirSync(cache, { recursive: true });
      enableCompileCache(cache);
    } catch { /* The compile cache is optional. */ }
  }
  await acquireShared(agentDir, { onWait: () => console.error('YunusPi is waiting for a harness update or verification to finish...') });
  const url = pathToFileURL(entry);
  process.argv = [process.execPath, fileURLToPath(url), ...args];
  await import(url.href);
}

// Windows hands over the path as it was typed (drive letter case, a junction on the way), so compare real paths.
function runAsScript() {
  if (!process.argv[1]) return false;
  const real = file => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
  const given = real(process.argv[1]), own = real(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? given.toLowerCase() === own.toLowerCase() : given === own;
}

if (runAsScript()) {
  try {
    const status = await main(process.argv.slice(2));
    if (status !== undefined) process.exitCode = status;
  } catch (error) {
    console.error(error.stack && error.message !== missingCore && error.message !== 'doctor is not installed' ? error.stack : error.message);
    process.exitCode = 1;
  }
}
