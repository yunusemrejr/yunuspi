/** Routes the effort judge leaves alone for a while after they failed it. Advisory memory in the agent directory:
 * a missing or corrupt file means no holds, and a lost update costs one extra failed request, so no lock. The clock
 * and the directory are arguments. */
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicDurable } from "./durable-fs.ts";

export type RouteHold = { until: number; fails: number; reason: string };

const FILE = "decision-route-holds.json";
const FIRST_MS = 10 * 60_000;
const CAP_MS = 6 * 3_600_000;
const FORGET_MS = 24 * 3_600_000;
const MAX_ROUTES = 64;

const holdsPath = (dir: string) => path.join(dir, FILE);

export function readHolds(dir: string): Map<string, RouteHold> {
  const holds = new Map<string, RouteHold>();
  try {
    const stored = JSON.parse(fs.readFileSync(holdsPath(dir), "utf8"));
    if (stored?.version !== 1 || typeof stored.routes !== "object" || stored.routes === null) return holds;
    for (const [route, hold] of Object.entries<any>(stored.routes)) {
      if (Number.isFinite(hold?.until) && Number.isInteger(hold.fails) && hold.fails >= 1 && typeof hold.reason === "string") holds.set(route, { until: hold.until, fails: hold.fails, reason: hold.reason });
    }
  } catch { /* missing or corrupt: nothing is held */ }
  return holds;
}

export const isHeld = (holds: Map<string, RouteHold>, route: string, now: number) => (holds.get(route)?.until ?? 0) > now;

function writeHolds(dir: string, holds: Map<string, RouteHold>, now: number): void {
  const kept = [...holds].filter(([, hold]) => hold.until > now - FORGET_MS).sort((a, b) => b[1].until - a[1].until).slice(0, MAX_ROUTES);
  try { writeFileAtomicDurable(holdsPath(dir), JSON.stringify({ version: 1, routes: Object.fromEntries(kept) }), { mode: 0o600 }); }
  catch { /* advisory: the next failure sets it again */ }
}

/** 10 minutes, 40, 160, then six hours; the count carries on while the last hold ended less than a day ago. A hold still running is left as it is. */
export function holdRoute(dir: string, route: string, reason: string, now: number): void {
  const holds = readHolds(dir);
  const prior = holds.get(route);
  if (prior && prior.until > now) return;
  const fails = prior && now - prior.until < FORGET_MS ? prior.fails + 1 : 1;
  holds.set(route, { until: now + Math.min(CAP_MS, FIRST_MS * 4 ** (fails - 1)), fails, reason });
  writeHolds(dir, holds, now);
}

export function releaseRoute(dir: string, route: string): void {
  const holds = readHolds(dir);
  if (holds.delete(route)) writeHolds(dir, holds, Date.now());
}
