import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseProcMeminfo, parseProcPressureSome10, parseVmStat, readMemoryMb, evaluatePressureLevel, effectiveConcurrency, waitForSystemCapacity, createPressureMonitor, memoryStarved } from '../agent/extensions/lib/system-pressure.ts';
import { acquireChildAdmission } from '../agent/extensions/pi-subagents/src/runs/shared/child-admission.ts';
import { adaptiveDispatchDefaults } from '../agent/extensions/pi-subagents/src/runs/shared/adaptive-dispatch.ts';
import { waitForManagedBashCapacity, MAX_ACTIVE_JOBS } from '../agent/extensions/managed-bash.ts';

const metrics = {memAvailableMb: 8192, memUsedPct: 40, cpuLoadRatio: .4, psiMemorySome10: 0, psiCpuSome10: 0, gpuBusyPct: 0, gpuVramUsedPct: 0};
const snapshot = level => ({level, metrics, sampledAt: Date.now()});
test('Linux parsers and missing data', () => {
  assert.deepEqual(parseProcMeminfo('MemTotal:  8388608 kB\nMemAvailable:  4194304 kB\n'), {memTotalMb:8192, memAvailableMb:4096});
  assert.equal(parseProcMeminfo('MemTotal: 42 kB'), undefined);
  assert.equal(parseProcPressureSome10('full avg10=70.00 avg60=0\nsome avg10=12.34 avg60=4'), 12.34);
  assert.equal(parseProcPressureSome10('full avg10=2'), undefined);
});
// A busy Mac: 16 KiB pages, 73 MiB free outright and 2.4 GiB inactive and speculative, ready to be reused.
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                4663.
Pages active:                            151893.
Pages inactive:                          146380.
Pages speculative:                         5198.
Pages throttled:                              0.
Pages wired down:                         96429.
Pages purgeable:                           2109.
"Translation faults":                 330906783.
Pages stored in compressor:              431592.
Pages occupied by compressor:            110339.
`;
test('macOS memory counts what can be reused, not only the pages free outright', () => {
  const available = (4663 + 146380 + 5198) * 16384 / 1048576;
  assert.equal(parseVmStat(VM_STAT).memAvailableMb, available);
  assert.equal(parseVmStat('Pages free: 12.\nPages inactive: 3.\n'), undefined);
  assert.equal(parseVmStat('Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 256.\nPages inactive: 256.\n').memAvailableMb, 2);
  assert.equal(readMemoryMb({ platform: 'darwin', vmStat: () => VM_STAT }).availableMb, available);
  // The tool missing or answering nonsense leaves the operating system's own figure.
  const own = os.freemem() / 1048576;
  for (const vmStat of [() => { throw new Error('ENOENT'); }, () => 'unrelated output']) assert.ok(Math.abs(readMemoryMb({ platform: 'darwin', vmStat }).availableMb - own) < 512);
  // The CI runner's reading: on 7 GiB it read 98.9% used with 73 MiB free, critical, and bash waited for relief that never came.
  const total = 7168, used = free => (total - free) / total * 100;
  const free = 4663 * 16384 / 1048576;
  assert.equal(evaluatePressureLevel({ ...metrics, memAvailableMb: free, memUsedPct: used(free) }), 'critical');
  assert.equal(evaluatePressureLevel({ ...metrics, memAvailableMb: available, memUsedPct: used(available) }), 'elevated');
});
test('hysteresis and threshold escalation', () => {
  for (const [key, enter, hold, exit, level] of [
    ['memAvailableMb', 900, 1200, 8192, 'critical'], ['memUsedPct', 86, 80, 40, 'high'], ['gpuBusyPct', 86, 80, 0, 'elevated'],
    ['cpuLoadRatio', 3.5, 3, .4, 'critical'], ['psiMemorySome10', 25, 20, 0, 'high'], ['gpuVramUsedPct', 96, 92, 0, 'critical'],
  ]) {
    assert.equal(evaluatePressureLevel({...metrics,[key]:enter}), level);
    assert.equal(evaluatePressureLevel({...metrics,[key]:hold}, level), level);
    assert.notEqual(evaluatePressureLevel({...metrics,[key]:exit}, level), level);
  }
  assert.equal(evaluatePressureLevel({...metrics,memUsedPct:93}, 'elevated'), 'critical');
  assert.deepEqual(['normal','elevated','high','critical'].map(level=>effectiveConcurrency(5,level)), [5,3,1,0]);
  assert.equal(effectiveConcurrency(0,'normal'),0);
  assert.equal(createPressureMonitor()().metrics.memAvailableMb > 0,true);
});
test('capacity wait admits, waits, aborts and times out', async () => {
  assert.equal((await waitForSystemCapacity({sampler:()=>snapshot('normal')})).admitted,true);
  let level='critical'; setTimeout(()=>level='normal',15);
  assert.equal((await waitForSystemCapacity({sampler:()=>snapshot(level),initialDelayMs:5,maxDelayMs:10,maxWaitMs:200})).admitted,true);
  const controller=new AbortController(); setTimeout(()=>controller.abort(),10);
  assert.equal((await waitForSystemCapacity({sampler:()=>snapshot('critical'), signal:controller.signal})).reason,'aborted');
  assert.equal((await waitForSystemCapacity({sampler:()=>snapshot('critical'), maxWaitMs:15})).reason,'timeout');
  const deadline=Date.now()+10;
  assert.equal((await waitForSystemCapacity({sampler:()=>snapshot(Date.now() < deadline ? 'critical' : 'normal'), deadlineAt:deadline, initialDelayMs:50})).admitted,true);
  assert.equal((await waitForSystemCapacity({sampler:()=>snapshot('critical'), deadlineAt:Date.now()+10, initialDelayMs:50})).reason,'timeout');
});
test('child waits without a lease, throttles high pressure, and admits after relief', async t => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pressure-admission-')); t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let level='critical'; const pressureSampler=()=>snapshot(level);
  const waiting=acquireChildAdmission({directory,capacity:3,waitMs:1000,pressureSampler});
  await delay(20);
  assert.deepEqual(fs.readdirSync(directory).filter(name=>name.startsWith('slot-v1-')), []);
  level='high'; const first=await waiting; assert.equal(first.kind,'admitted');
  const blocked=await acquireChildAdmission({directory,capacity:3,waitMs:0,pressureSampler}); assert.equal(blocked.kind,'capacity');
  level='normal'; const second=await acquireChildAdmission({directory,capacity:3,waitMs:0,pressureSampler}); assert.equal(second.kind,'admitted');
  first.lease.release(); second.lease.release();
});
test('adaptive widths yield to explicit request and configuration', () => {
  const request={tasks:Array.from({length:4},()=>({task:'Fix typo'}))};
  assert.equal(adaptiveDispatchDefaults(request,{},undefined,snapshot('high')).params.concurrency,1);
  assert.equal(adaptiveDispatchDefaults({...request,concurrency:4},{},undefined,snapshot('critical')).params.concurrency,4);
  assert.equal(adaptiveDispatchDefaults(request,{parallel:{concurrency:3}},undefined,snapshot('high')).params.concurrency,3);
});
test('managed bash waits for pressure and queue and handles abort and timeout', async () => {
  let level='critical'; setTimeout(()=>level='normal',15);
  await waitForManagedBashCapacity({pressureSampler:()=>snapshot(level),pressureWaitMs:500});
  let active=MAX_ACTIVE_JOBS; setTimeout(()=>active--,15);
  await waitForManagedBashCapacity({pressureSampler:()=>snapshot('normal'),activeCount:()=>active,queueWaitMs:300});
  await assert.rejects(waitForManagedBashCapacity({pressureSampler:()=>snapshot('normal'),activeCount:()=>MAX_ACTIVE_JOBS,queueWaitMs:10}),/active-job limit/);
  const controller=new AbortController(); setTimeout(()=>controller.abort(),10);
  await assert.rejects(waitForManagedBashCapacity({signal:controller.signal,pressureSampler:()=>snapshot('critical')}),/aborted/);
});
test('a busy CPU delays a shell command briefly and runs it; memory running out still refuses', async () => {
  // 2026-12-13: after a burst of short processes the one-minute load stayed above 3.5x for a minute
  // and `npm test` was refused after 10 s with 27 GB of memory free.
  const at = (extra) => ({ level: 'critical', metrics: { ...metrics, ...extra }, sampledAt: Date.now() });
  const busyCpu = at({ cpuLoadRatio: 6.6, psiCpuSome10: 70 });
  assert.equal(evaluatePressureLevel(busyCpu.metrics), 'critical');
  const started = Date.now();
  const release = await waitForManagedBashCapacity({ pressureSampler: () => busyCpu, pressureWaitMs: 40 });
  assert.equal(typeof release, 'function'); release();
  assert.ok(Date.now() - started >= 30, 'the pause still happens');
  for (const starved of [{ memAvailableMb: 900 }, { memUsedPct: 95 }, { psiMemorySome10: 60 }, { gpuVramUsedPct: 97 }]) {
    assert.equal(memoryStarved({ ...metrics, ...starved }), true);
    await assert.rejects(waitForManagedBashCapacity({ pressureSampler: () => at({ cpuLoadRatio: 6.6, ...starved }), pressureWaitMs: 20 }), /timed out waiting for critical host pressure/);
  }
  assert.equal(memoryStarved(busyCpu.metrics), false);
});
test('a busy CPU delays a subagent briefly and starts it; memory running out still refuses', async t => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pressure-child-')); t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const at = (extra) => ({ level: 'critical', metrics: { ...metrics, ...extra }, sampledAt: Date.now() });
  const start = (pressureSampler, waitMs) => acquireChildAdmission({ directory, capacity: 3, waitMs, pressureSampler });
  const started = Date.now();
  const busy = await start(() => at({ psiCpuSome10: 98.7, cpuLoadRatio: 1.7 }), 10_000);
  assert.equal(busy.kind, 'admitted', busy.error);
  assert.ok(Date.now() - started >= 1_000 && Date.now() - started < 6_000, `the pause is short: ${Date.now() - started} ms`);
  busy.lease.release();
  const starved = await start(() => at({ psiCpuSome10: 98.7, memUsedPct: 95 }), 60);
  assert.equal(starved.kind, 'capacity');
  assert.match(starved.error, /waiting for critical host pressure/);
  let sample = 0; // Memory runs out during the pause: the whole wait applies again.
  const later = await start(() => at(sample++ ? { memAvailableMb: 900 } : { psiCpuSome10: 98.7 }), 2_300);
  assert.equal(later.kind, 'capacity');
});
test('pressure off bypasses sampling decisions and admission overrides preserve capacity', async t => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pressure-off-')); t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const prior=process.env.PI_SYSTEM_PRESSURE;
  try {
    process.env.PI_SYSTEM_PRESSURE='off';
    assert.equal(createPressureMonitor()().level,'normal');
    assert.equal((await waitForSystemCapacity({sampler:()=>snapshot('critical'),maxWaitMs:0})).admitted,true);
    const result=await acquireChildAdmission({directory,capacity:1,waitMs:0,pressureSampler:()=>{throw new Error('should not sample');}});
    assert.equal(result.kind,'admitted'); result.lease.release();
    await waitForManagedBashCapacity({pressureSampler:()=>{throw new Error('should not sample');},activeCount:()=>0});
  } finally {
    if (prior === undefined) delete process.env.PI_SYSTEM_PRESSURE; else process.env.PI_SYSTEM_PRESSURE=prior;
  }
  const ignored=await acquireChildAdmission({directory,capacity:1,waitMs:0,ignoreSystemPressure:true,pressureSampler:()=>{throw new Error('should not sample');}});
  assert.equal(ignored.kind,'admitted'); ignored.lease.release();
});
test('managed bash reserves the last free slot across concurrent admissions', async () => {
  const options={pressureSampler:()=>snapshot('normal'),activeCount:()=>MAX_ACTIVE_JOBS-1,reserve:true,queueWaitMs:20};
  const first=await waitForManagedBashCapacity(options);
  try { await assert.rejects(waitForManagedBashCapacity(options),/active-job limit/); }
  finally { first(); }
  const next=await waitForManagedBashCapacity(options); next();
});
