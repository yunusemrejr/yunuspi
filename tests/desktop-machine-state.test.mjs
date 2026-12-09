import test from 'node:test';
import assert from 'node:assert/strict';
import { machineState } from '../desktop/machine-state.mjs';

const system = { freemem: () => 2 * 2 ** 30, totalmem: () => 32 * 2 ** 30, loadavg: () => [16.44, 9, 4], cpus: () => Array(12).fill({}) };

test('a hang report carries the renderer size, free memory, swap and load', () => {
  const line = machineState({
    metrics: [{ pid: 7, memory: { workingSetSize: 100 } }, { pid: 42, memory: { workingSetSize: 1_843_200 } }],
    pid: 42, system, meminfo: () => 'MemTotal:  1 kB\nSwapTotal:       8388608 kB\nSwapFree:              0 kB\n',
  });
  assert.equal(line, 'renderer 1800 MB, memory free 2.0 GB of 32.0 GB, swap free 0.0 GB of 8.0 GB, load 16.4 on 12 cores');
});

test('a machine without /proc, swap, load figures or renderer metrics still reports its memory', () => {
  const quiet = { ...system, loadavg: () => [0, 0, 0] };
  assert.equal(machineState({ system: quiet, meminfo: () => { throw new Error('ENOENT'); } }), 'memory free 2.0 GB of 32.0 GB');
  assert.equal(machineState({ pid: 9, metrics: [{ pid: 9 }], system: quiet, meminfo: () => 'SwapTotal: 0 kB\nSwapFree: 0 kB\n' }), 'memory free 2.0 GB of 32.0 GB');
});

test('the real machine yields one printable line', () => {
  assert.match(machineState(), /^memory free \d+\.\d GB of \d+\.\d GB[ -~]*$/);
});
