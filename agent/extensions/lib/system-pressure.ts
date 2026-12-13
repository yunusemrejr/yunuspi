import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export type PressureLevel = "normal" | "elevated" | "high" | "critical";
export interface PressureMetrics {
  memAvailableMb: number; memUsedPct: number; cpuLoadRatio: number;
  psiMemorySome10: number; psiCpuSome10: number; gpuBusyPct: number; gpuVramUsedPct: number;
}
export interface SystemPressureSnapshot { level: PressureLevel; metrics: PressureMetrics; sampledAt: number }

export function parseProcMeminfo(text: string): { memTotalMb: number; memAvailableMb: number } | undefined {
  const values = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(MemTotal|MemAvailable):\s*(\d+)\s+kB\s*$/.exec(line);
    if (match) values.set(match[1], Number(match[2]) / 1024);
  }
  const memTotalMb = values.get("MemTotal"), memAvailableMb = values.get("MemAvailable");
  return memTotalMb && memAvailableMb !== undefined ? { memTotalMb, memAvailableMb } : undefined;
}
/** `vm_stat` on macOS: the memory the system hands out again on demand without swapping. `os.freemem()` there counts only
 * pages free outright, so a Mac that has been up for a while (every runner too) reads as nearly out of memory while
 * gigabytes of inactive pages wait to be reused. Free, speculative and inactive pages are what psutil calls available. */
export function parseVmStat(text: string): { memAvailableMb: number } | undefined {
  const pageSize = /page size of (\d+) bytes/.exec(text)?.[1];
  const pages = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^Pages (free|speculative|inactive):\s+(\d+)\.?\s*$/.exec(line);
    if (match) pages.set(match[1], Number(match[2]));
  }
  if (!pageSize || !pages.has("free") || !pages.has("inactive")) return undefined;
  const reclaimable = pages.get("free")! + pages.get("inactive")! + (pages.get("speculative") ?? 0);
  return { memAvailableMb: reclaimable * Number(pageSize) / 1048576 };
}
let vmStatRead = { at: 0, text: "" };
/** The system tool, by its fixed path: one read a second is plenty for the guard's two-second samples. */
function runVmStat(): string {
  const now = Date.now();
  if (now - vmStatRead.at < 1000) return vmStatRead.text;
  const text = execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 1500, maxBuffer: 65536, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  vmStatRead = { at: now, text };
  return text;
}
/** Total memory and the part of it a new process can use, in MiB, by each platform's own account of it. */
export function readMemoryMb(options: { platform?: NodeJS.Platform; vmStat?: () => string } = {}): { totalMb: number; availableMb: number } {
  const platform = options.platform ?? process.platform;
  const linux = platform === "linux" ? parseProcMeminfo(read("/proc/meminfo")) : undefined;
  let mac: number | undefined;
  if (platform === "darwin") { try { mac = parseVmStat((options.vmStat ?? runVmStat)())?.memAvailableMb; } catch { /* os.freemem answers below */ } }
  return { totalMb: linux?.memTotalMb ?? os.totalmem() / 1048576, availableMb: linux?.memAvailableMb ?? mac ?? os.freemem() / 1048576 };
}
export function parseProcPressureSome10(text: string): number | undefined {
  const line = text.split(/\r?\n/).find(value => /^some\s/.test(value));
  const match = line && /(?:^|\s)avg10=(\d+(?:\.\d+)?)(?:\s|$)/.exec(line);
  return match ? Number(match[1]) : undefined;
}
const LEVEL_RANK: Record<PressureLevel, number> = { normal: 0, elevated: 1, high: 2, critical: 3 };
/** Memory (RAM, memory stalls, GPU memory) is in or just under the critical band. CPU load is left
 * out on purpose: a busy CPU slows work down, memory running out takes the machine with it. */
export function memoryStarved(m: PressureMetrics): boolean {
  return m.memAvailableMb <= 1400 || m.memUsedPct >= 88 || m.psiMemorySome10 >= 35 || m.gpuVramUsedPct >= 90;
}
export function evaluatePressureLevel(m: PressureMetrics, previousLevel: PressureLevel = "normal"): PressureLevel {
  const rank = LEVEL_RANK[previousLevel] ?? 0;
  const critical = m.memAvailableMb < 1024 || m.memUsedPct >= 93 || m.cpuLoadRatio >= 3.5 || m.psiMemorySome10 >= 50 || m.psiCpuSome10 >= 65 || m.gpuVramUsedPct >= 96;
  const criticalExit = !memoryStarved(m) && m.cpuLoadRatio < 2.8 && m.psiCpuSome10 < 45;
  if (critical || (rank >= 3 && !criticalExit)) return "critical";
  const high = m.memAvailableMb < 2048 || m.memUsedPct >= 85 || m.cpuLoadRatio >= 2 || m.psiMemorySome10 >= 25 || m.psiCpuSome10 >= 40 || m.gpuBusyPct >= 95 || m.gpuVramUsedPct >= 90;
  const highExit = m.memAvailableMb > 2560 && m.memUsedPct < 78 && m.cpuLoadRatio < 1.6 && m.psiMemorySome10 < 15 && m.psiCpuSome10 < 25 && m.gpuBusyPct < 82 && m.gpuVramUsedPct < 82;
  if (high || (rank >= 2 && !highExit)) return "high";
  const elevated = m.memAvailableMb < 3584 || m.memUsedPct >= 75 || m.cpuLoadRatio >= 1.35 || m.psiMemorySome10 >= 10 || m.psiCpuSome10 >= 20 || m.gpuBusyPct >= 85;
  const elevatedExit = m.memAvailableMb > 4096 && m.memUsedPct < 68 && m.cpuLoadRatio < 1.1 && m.psiMemorySome10 < 5 && m.psiCpuSome10 < 12 && m.gpuBusyPct < 72;
  if (elevated || (rank >= 1 && !elevatedExit)) return "elevated";
  return "normal";
}
const read = (file: string): string => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
let nvidia = { busy: 0, vram: 0, updatedAt: 0 }, nvidiaAt = 0, nvidiaPending = false;
function probeNvidia(force = false): void {
  const now = Date.now();
  const minInterval = force ? 250 : 5000;
  if (process.platform !== "linux" || !fs.existsSync("/dev/nvidiactl") || nvidiaPending || now - nvidiaAt < minInterval) return;
  nvidiaPending = true; nvidiaAt = now;
  execFile("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"], { timeout: 1500, maxBuffer: 16384, windowsHide: true }, (error, stdout) => {
    if (!error) {
      let busy = 0, vram = 0, sawValid = false;
      for (const line of stdout.split("\n")) {
        const parts = line.split(",").map(s => Number.parseFloat(s.trim()));
        const [gpuBusy, used, total] = parts;
        if (Number.isFinite(gpuBusy)) { busy = Math.max(busy, gpuBusy); sawValid = true; }
        if (Number.isFinite(used) && Number.isFinite(total) && total > 0) { vram = Math.max(vram, used / total * 100); sawValid = true; }
      }
      if (sawValid) nvidia = { busy, vram, updatedAt: Date.now() };
    } else if (nvidia.updatedAt && Date.now() - nvidia.updatedAt > 30_000) {
      nvidia = { busy: 0, vram: 0, updatedAt: 0 };
    }
    nvidiaPending = false;
  });
}
export function createPressureMonitor(options: { ttlMs?: number } = {}) {
  let cached: SystemPressureSnapshot | undefined;
  return (sampleOptions: { force?: boolean; ttlMs?: number } = {}): SystemPressureSnapshot => {
    const now = Date.now();
    if (process.env.PI_SYSTEM_PRESSURE === "off") {
      return { level: "normal", metrics: { memAvailableMb: Number.POSITIVE_INFINITY, memUsedPct: 0, cpuLoadRatio: 0, psiMemorySome10: 0, psiCpuSome10: 0, gpuBusyPct: 0, gpuVramUsedPct: 0 }, sampledAt: now };
    }
    if (!sampleOptions.force && cached && now - cached.sampledAt < (sampleOptions.ttlMs ?? options.ttlMs ?? 2000)) return cached;
    const { totalMb: total, availableMb: available } = readMemoryMb();
    const load = Number.parseFloat(process.platform === "linux" ? read("/proc/loadavg").split(/\s/)[0] : "") || os.loadavg()[0] || 0;
    let busy = 0, vram = 0;
    if (process.platform === "linux") {
      let cards: string[] = []; try { cards = fs.readdirSync("/sys/class/drm").filter(name => /^card\d+$/.test(name)); } catch { /* no DRM */ }
      for (const card of cards) {
        const dir = path.join("/sys/class/drm", card, "device");
        const gpu = Number.parseFloat(read(path.join(dir, "gpu_busy_percent")));
        const used = Number.parseFloat(read(path.join(dir, "mem_info_vram_used"))), size = Number.parseFloat(read(path.join(dir, "mem_info_vram_total")));
        if (Number.isFinite(gpu)) busy = Math.max(busy, gpu);
        // Small (<=1 GiB) integrated GPU carveouts sit ~80% full from desktop compositors
        // while spilling freely to unified RAM (already measured by MemAvailable). Only
        // count carveout VRAM when the GPU is actively under load.
        if (Number.isFinite(used) && size > 0 && (size > 1_073_741_824 || (Number.isFinite(gpu) && gpu >= 25))) {
          vram = Math.max(vram, used / size * 100);
        }
      }
      probeNvidia(Boolean(sampleOptions.force)); busy = Math.max(busy, nvidia.busy); vram = Math.max(vram, nvidia.vram);
    }
    const metrics: PressureMetrics = { memAvailableMb: available, memUsedPct: total > 0 ? Math.max(0, (total - available) / total * 100) : 0, cpuLoadRatio: load / Math.max(1, os.availableParallelism?.() ?? os.cpus().length), psiMemorySome10: parseProcPressureSome10(read("/proc/pressure/memory")) ?? 0, psiCpuSome10: parseProcPressureSome10(read("/proc/pressure/cpu")) ?? 0, gpuBusyPct: busy, gpuVramUsedPct: vram };
    const level = process.env.PI_SYSTEM_PRESSURE === "off" ? "normal" : evaluatePressureLevel(metrics, cached?.level);
    const snapshot = { level, metrics, sampledAt: now };
    if (process.env.PI_SYSTEM_PRESSURE !== "off") cached = snapshot;
    return snapshot;
  };
}
export const sampleSystemPressure = createPressureMonitor();
export default sampleSystemPressure;
export function effectiveConcurrency(baseCap: number, level: PressureLevel): number {
  if (baseCap <= 0) return 0;
  return level === "critical" ? 0 : level === "high" ? 1 : level === "elevated" ? Math.max(1, Math.ceil(baseCap / 2)) : baseCap;
}
export async function waitForSystemCapacity(options: { signal?: AbortSignal; maxWaitMs?: number; deadlineAt?: number; sampler?: () => SystemPressureSnapshot; onWait?: (snapshot: SystemPressureSnapshot, waitedMs: number) => void; initialDelayMs?: number; maxDelayMs?: number } = {}): Promise<{ admitted: boolean; waitedMs: number; reason?: "aborted" | "timeout"; snapshot: SystemPressureSnapshot }> {
  const start = Date.now(), deadline = Math.min(options.deadlineAt ?? Infinity, start + (options.maxWaitMs ?? Infinity));
  const maxDelay = Math.max(1, options.maxDelayMs ?? 2000);
  const sampler = options.sampler ?? (() => sampleSystemPressure({ force: true }));
  let interval = Math.min(maxDelay, Math.max(1, options.initialDelayMs ?? 250));
  let hasWaited = false;
  for (;;) {
    const snapshot = sampler(), waitedMs = Date.now() - start;
    if (options.signal?.aborted) return { admitted: false, waitedMs, reason: "aborted", snapshot };
    if (process.env.PI_SYSTEM_PRESSURE === "off") return { admitted: true, waitedMs, snapshot };
    if (snapshot.level !== "critical") return { admitted: true, waitedMs, snapshot };
    if (hasWaited && Date.now() >= deadline) return { admitted: false, waitedMs, reason: "timeout", snapshot };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { admitted: false, waitedMs, reason: "timeout", snapshot };
    options.onWait?.(snapshot, waitedMs);
    try { await delay(Math.min(remaining, maxDelay, Math.max(1, interval * (0.8 + Math.random() * 0.4))), undefined, { signal: options.signal }); }
    catch (error) { if (!options.signal?.aborted) throw error; return { admitted: false, waitedMs: Date.now() - start, reason: "aborted", snapshot }; }
    hasWaited = true;
    interval = Math.min(maxDelay, interval * 2);
  }
}
export function formatPressureSummary(snapshot: SystemPressureSnapshot): string {
  const m = snapshot.metrics;
  return `${snapshot.level} host pressure (memory ${m.memUsedPct.toFixed(1)}% used, ${Math.round(m.memAvailableMb)} MiB available; CPU load ${m.cpuLoadRatio.toFixed(2)}x; memory PSI ${m.psiMemorySome10.toFixed(1)}%; GPU ${m.gpuBusyPct.toFixed(1)}%, VRAM ${m.gpuVramUsedPct.toFixed(1)}%)`;
}
