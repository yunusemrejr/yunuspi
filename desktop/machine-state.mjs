// What the machine was doing when a window hung or its renderer died: the
// numbers that tell a starved machine (no memory, swap full, load far above
// the core count) from a renderer that grew too large on its own.
import fs from 'node:fs';
import os from 'node:os';

const gb = bytes => `${(bytes / 2 ** 30).toFixed(1)} GB`;

/**
 * One line for the diagnostics log. `metrics` is Electron's app.getAppMetrics()
 * and `pid` the renderer's process id; both are optional so a caller without
 * them still gets the machine's side.
 */
export function machineState({ metrics = [], pid, system = os, meminfo = () => fs.readFileSync('/proc/meminfo', 'utf8') } = {}) {
  const parts = [];
  const workingSetKb = metrics.find(entry => entry.pid === pid)?.memory?.workingSetSize;
  if (workingSetKb > 0) parts.push(`renderer ${Math.round(workingSetKb / 1024)} MB`);
  parts.push(`memory free ${gb(system.freemem())} of ${gb(system.totalmem())}`);
  try {
    const text = meminfo();
    const kb = name => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)?.[1]);
    const total = kb('SwapTotal'), free = kb('SwapFree');
    if (total > 0 && free >= 0) parts.push(`swap free ${gb(free * 1024)} of ${gb(total * 1024)}`);
  } catch { /* swap is read from /proc, which only Linux has */ }
  const load = system.loadavg()[0];
  if (load > 0) parts.push(`load ${load.toFixed(1)} on ${system.cpus().length} cores`);
  return parts.join(', ');
}
