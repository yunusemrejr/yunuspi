// Which core a launcher starts: the JavaScript core or the Rust binary `yunuspi-core`.
// The installer (scripts/install.mjs) builds the binary into <agent>/runtime/rust and writes the default choice to
// <agent>/runtime/default-core; agent/scripts/pi-launch.sh does the same selection in bash.
import fs from 'node:fs';
import path from 'node:path';

const pathsFor = platform => platform === 'win32' ? path.win32 : path.posix;

/** Where the installer puts the built binary, relative to the agent directory with forward slashes. */
export const rustCoreRelative = (platform = process.platform) => `runtime/rust/yunuspi-core${platform === 'win32' ? '.exe' : ''}`;

export const rustCoreBinary = (agentDir, platform = process.platform) => pathsFor(platform).join(agentDir, ...rustCoreRelative(platform).split('/'));

export const defaultCoreFile = (agentDir, platform = process.platform) => pathsFor(platform).join(agentDir, 'runtime', 'default-core');

const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;

function readDefaultCore(agentDir, platform) {
  try { return fs.readFileSync(defaultCoreFile(agentDir, platform), 'utf8').trim(); } catch { return ''; }
}

/** Flags of the JavaScript command line that `yunuspi-core` does not have: it would drop them or the prompt after them. */
const JS_ONLY = new Set([
  '--api-key', '--continue', '-c', '--fork', '--help', '-h', '--list-models', '--models', '--name', '-n', '--no-builtin-tools', '-nbt',
  '--prompt-template', '--resume', '-r', '--skill', '--theme', '--use-theme', '--tui-mode', '--verbose', '--version', '-v',
]);

/**
 * The binary serves print mode and RPC (the desktop worker starts rpc-entry.js). Everything else, such as `--gui`,
 * `--version`, `--help` or a print run with a JS_ONLY flag, stays on the JavaScript core even when the Rust core is
 * chosen; `--gui` still passes the choice on to the desktop through YUNUSPI_CORE.
 */
function rustServes(entry, args) {
  if (/^rpc-entry\.js$/.test(pathsFor('win32').basename(entry ?? ''))) return true;
  const optionArgs = [];
  for (const arg of args) {
    if (arg === '--') break;
    optionArgs.push(arg.split('=', 1)[0]);
  }
  if (optionArgs.some(flag => JS_ONLY.has(flag))) return false;
  return optionArgs.some(flag => flag === '-p' || flag === '--print' || flag === '--mode' || flag === '--export');
}

/**
 * Decide the core for one launch. `requested` is YUNUSPI_CORE, else the installed default, else js.
 * Returns the core to run, the binary and arguments for rust, the YUNUSPI_CORE value children should inherit,
 * and one line for stderr when rust was chosen but cannot start.
 */
export function chooseCore({ env, agentDir, entry, args, platform = process.platform, exists = isFile, readDefault = readDefaultCore }) {
  const binary = rustCoreBinary(agentDir, platform);
  const present = exists(binary);
  const named = (env.YUNUSPI_CORE ?? '').trim() || readDefault(agentDir, platform) || 'js';
  const result = { core: 'js', requested: 'js', binary: present ? binary : null, args, notice: null };
  if (named !== 'rust' && named !== 'js') {
    result.notice = `YunusPi: YUNUSPI_CORE=${named} is not rust or js; running the JavaScript core.`;
    return result;
  }
  result.requested = named;
  if (named === 'js' || !rustServes(entry, args)) return result;
  if (!present) {
    result.requested = 'js';
    result.notice = `YunusPi: the Rust core is not installed (${binary}); running the JavaScript core. Install Rust with rustup and run the installer again to build it.`;
    return result;
  }
  const rpc = /^rpc-entry\.js$/.test(pathsFor('win32').basename(entry ?? ''));
  return { ...result, core: 'rust', args: rpc ? ['--mode', 'rpc', ...args] : args };
}
