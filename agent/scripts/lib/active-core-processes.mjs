import fs from 'node:fs';
import path from 'node:path';
import { liveSharedHolders } from './session-lease.mjs';

const PROBE_FLAGS = new Set(['--version', '-v', '--help', '-h']);

/** Direct CLI or desktop entrypoints do not necessarily hold the launcher's
 * flock. Keep this check shared by updates and installed-source verification. */
export function activePiProcesses(core, { details = false, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const pids = liveSharedHolders(path.resolve(core, '../../..'));
    return details ? pids.map(pid => ({ pid, kind: 'session' })) : pids;
  }
  if (platform !== 'linux') throw Error('Cannot attest idle YunusPi processes on this platform');
  const canonicalCore = fs.realpathSync(core);
  const belongs = file => file === canonicalCore || file.startsWith(canonicalCore + path.sep);
  const ownedRuntimeLayout = path.basename(canonicalCore) === 'coding-agent' && path.basename(path.dirname(canonicalCore)) === 'core';
  const runtimeRoot = ownedRuntimeLayout ? path.resolve(canonicalCore, '../..') : undefined;
  const desktop = runtimeRoot ? path.join(runtimeRoot, 'desktop') : undefined;
  // Only the owned runtime layout has sibling desktop/rust binaries. Avoid treating
  // unrelated sibling directories as part of a standalone core fixture/install.
  const desktopEntries = desktop && fs.existsSync(desktop)
    ? new Set(['main.mjs', 'launch.mjs'].map(name => path.join(fs.realpathSync(desktop), name))) : new Set();
  const electronFile = runtimeRoot ? path.join(runtimeRoot, 'node_modules/electron/dist/electron') : undefined;
  const electron = desktopEntries.size && electronFile && fs.existsSync(electronFile) && fs.lstatSync(electronFile).isFile()
    ? fs.realpathSync(electronFile) : undefined;
  const rustCoreFile = runtimeRoot ? path.join(runtimeRoot, 'rust/yunuspi-core') : undefined;
  const rustCoreExe = rustCoreFile && fs.existsSync(rustCoreFile) && fs.lstatSync(rustCoreFile).isFile()
    ? fs.realpathSync(rustCoreFile) : undefined;
  const rustHostFile = runtimeRoot ? path.join(runtimeRoot, 'core-rs/host/extension-host.mjs') : undefined;
  const rustHostEntry = rustHostFile && fs.existsSync(rustHostFile) ? fs.realpathSync(rustHostFile) : undefined;
  const found = [];
  const add = (entry, kind) => {
    const pid = Number(entry);
    if (!details) { found.push(pid); return; }
    let cwd;
    try { cwd = fs.readlinkSync(`/proc/${entry}/cwd`); }
    catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
    found.push({ pid, kind, cwd });
  };
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const exePath = (electron || rustCoreExe)
        ? fs.readlinkSync(`/proc/${entry}/exe`).replace(/ \(deleted\)$/, '')
        : undefined;
      // Electron can flatten its entire command line into argv[0]. Its exact
      // installed executable still owns this runtime if the CLI parent dies.
      // Include its helpers too: they may still use this distribution's files.
      if (electron && exePath === electron) {
        add(entry, 'desktop'); continue;
      }
      const args = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (rustCoreExe && exePath === rustCoreExe) {
        const rustProbe = args.length === 2 && PROBE_FLAGS.has(args[1]);
        if (!rustProbe) add(entry, 'terminal session');
        continue;
      }
      const applicationArg = args.findIndex((arg, index) => index > 0 && !arg.startsWith('-'));
      const desktopArg = args.slice(1, applicationArg).some(arg => /^(?:-[epc]|--(?:eval|print|check))(?:=|$)/.test(arg)) ? -1 : applicationArg;
      let cwd, desktopEntry = false, rustHost = false;
      const coreArg = args.findIndex((arg, index) => {
        if (!arg || arg.startsWith('-') || arg.includes('\n') || arg.includes('\r')) return false;
        try {
          cwd ??= fs.realpathSync(`/proc/${entry}/cwd`);
          const file = path.resolve(cwd, arg);
          if (belongs(file)) return true;
          if (rustHostEntry && file === rustHostEntry) { rustHost = true; return true; }
          if (index === desktopArg && desktopEntries.has(file)) { desktopEntry = true; return true; }
          const canonical = fs.realpathSync(file);
          if (belongs(canonical)) return true;
          if (rustHostEntry && canonical === rustHostEntry) { rustHost = true; return true; }
          if (index === desktopArg && desktopEntries.has(canonical)) { desktopEntry = true; return true; }
          return false;
        } catch (error) {
          if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG'].includes(error.code)) return false;
          throw error;
        }
      });
      // A bare version or help probe holds no session; a polling `yunuspi --version` must not block an update forever.
      const probe = !desktopEntry && !rustHost && coreArg >= 0 && args.length === coreArg + 2 && PROBE_FLAGS.has(args[coreArg + 1]);
      if (coreArg >= 0 && !probe) add(entry, desktopEntry ? 'desktop' : 'terminal session');
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return found;
}
