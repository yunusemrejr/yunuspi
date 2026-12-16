import { sessionObservability } from './session-observability.ts';
/** Shared TypeSafe Jev judgment client, served through the configured
 * OpenRouter key. Jev answers typed questions (noul/choice/score) over a
 * state — no prose — which makes it a cheap mechanical judge for routing,
 * screening, ranking, verifying, classifying and triage.
 *
 * Resilience contract (every consumer keeps its heuristic path; Jev refines,
 * never gates):
 * - Jev and Kev split uncached work, with per-family cooldowns and same-call
 *   failover. Jev's alias cascade remains inside its route; a failed Jev alias
 *   is not a separate healthy model. Account-level failures stop both routes.
 * - Both routes failing opens the existing breaker. Recovery is bounded;
 *   a cooling route is retried by one real request after its cooldown.
 * - Coalesced waiters share the same physical requests. Billing belongs to
 *   the submitting session, and logical answers retain their Jev metrics.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { microMetrics } from './micro-intelligence/metrics.ts';
import { beginHarnessActivity } from './harness-activity.ts';
import { redactSecrets } from './memory-redaction.ts';

async function boundedJson(response: Response): Promise<any> {
  return response.body?.getReader ? JSON.parse(await boundedBody(response)) : response.json();
}

/** Response bodies from the network are read under a byte ceiling: a misbehaving upstream must not be able to buffer an unbounded payload into the session process. Test doubles without a stream fall back to their own accessors. */
const JEV_MAX_BODY_BYTES = 262_144;
async function boundedBody(response: Response, maxBytes = JEV_MAX_BODY_BYTES): Promise<string> {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel?.().catch(() => {}); throw Error("response too large"); }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) throw Error("response too large");
    return text;
  }
  const parts: Uint8Array[] = [];
  let bytes = 0, complete = false;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) { complete = true; break; }
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw Error("response too large");
      parts.push(part.value);
    }
    return new TextDecoder("utf-8").decode(Buffer.concat(parts));
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

import { uncertainChoice, fuseAnswers } from "./jev-fusion.ts";
import { agentDir } from "./basics.ts";

export const JEV_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";
export const JEV_MODELS_URL = "https://openrouter.ai/api/v1/models";
/** The alias OpenRouter serves as the newest Jev; resolved decisions report the
 * dated model they actually served (e.g. typesafe/jev-1.14-20261014). */
export const JEV_LATEST_ALIAS = "~typesafe/jev-latest";
/** Newest dated model seen on the decisions route (2026-10-18). The alias is
 * always tried first, so a newer release is used without a code change; this
 * pinned slug keeps a working fallback if the alias is rejected. */
export const JEV_LATEST_VERSIONED = "typesafe/jev-1.14-20261014";
/** Alias first, then the pinned current family, then the previous stable model. */
export const JEV_PREFERRED_SLUGS = [JEV_LATEST_ALIAS, JEV_LATEST_VERSIONED, "typesafe/jev-1.13"];
export const KEV_SLUG = "jaredpalmer/kev-4b";
export const JEV_PRICE_PER_M_INPUT = 0.042;
/** The cheap decider a plain subagent asks before the Jev cascade. It is an
 * independent provider with its own price, never a Jev or Kev alias: it never
 * joins the route table, the alternation, the breaker or the Jev answer cache. */
export const FIRST_MODEL = "perplexity/pplx-decider-v1.2";
export const FIRST_PRICE_PER_M_INPUT = 0.02;
export const DREX_MODEL = "nace-ai/drex-max-v2";
export const LIQUID_MODEL = "liquid/d1.3-ultra";
export const RAVEN_MODEL = "langchain/raven-1";
let ravenRetryAt = 0;
const FIRST_ROUTES: Record<string, { price: number; provider: Record<string, unknown> }> = {
  [RAVEN_MODEL]: { price: 0.0025, provider: { only: ["langchain"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 0.0025, completion: 0, request: 0.00075 } } },
  [FIRST_MODEL]: { price: FIRST_PRICE_PER_M_INPUT, provider: { only: ["perplexity"], allow_fallbacks: false, data_collection: "deny" } },
  [DREX_MODEL]: { price: 0.06, provider: { only: ["deepinfra/fp4"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 0.06, completion: 0 } } },
  [LIQUID_MODEL]: { price: 0.042, provider: { only: ["liquid"], allow_fallbacks: false, data_collection: "deny", max_price: { prompt: 0.042, completion: 0 } } },
};
/** Its slice of the call: at most this long, and never more than half the caller's budget. A check asked
 * half a minute apart meets a closed connection, and a new TLS handshake alone was measured at 0.5 s. */
export const FIRST_MAX_MS = 1_400;
/** A first answer stands alone only outside this band for every noul question. */
export const FIRST_UNSURE_LOW = 0.25;
export const FIRST_UNSURE_HIGH = 0.75;
export const JEV_REQUEST_TIMEOUT_MS = 15_000;
export const JEV_DISCOVERY_TTL_MS = 10 * 60 * 1000;
export const JEV_CACHE_TTL_MS = 30 * 60 * 1000;
const JEV_CACHE_MAX = 500;
const MAX_JEV_DEADLINE_MS = 60_000;
// Observed answers took up to 0.73 s; a 0.9 s caller cutoff says nothing about route health.
const JEV_ROUTE_TIMEOUT_FLOOR_MS = 4_000;
export const JEV_MAX_INPUT_CHARS = 32768;
export const JEV_REMOTE_PROVIDER = "OpenRouter";
export const JEV_INPUT_POLICY = `When the Jev/Kev judge is enabled, bounded task/request excerpts may be sent to ${JEV_REMOTE_PROVIDER}; the input is capped at ${JEV_MAX_INPUT_CHARS} characters. Set PI_JEV=off (or PI_JEV=0) to disable both remote judge routes.`;

export function jevEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !['1', 'true', 'yes'].includes((env.PI_OFFLINE ?? '').toLowerCase())
    && !['off', '0'].includes((env.PI_JEV ?? 'on').toLowerCase());
}

/** OpenRouter key: models.json provider entry ($VAR expanded), else env. */
export function openRouterKey(): string | undefined {
  try {
    const json = JSON.parse(
      readFileSync(join(agentDir(), "models.json"), "utf-8"),
    ) as { providers?: Record<string, { apiKey?: string }> };
    const raw = json.providers?.openrouter?.apiKey;
    if (typeof raw === "string" && raw.startsWith("$")) {
      const expanded = process.env[raw.slice(1)];
      if (expanded) return expanded;
    } else if (typeof raw === "string" && raw.length > 0) {
      return raw;
    }
  } catch {
    // Missing/unreadable config falls through to env.
  }
  return process.env.OPENROUTER_API_KEY ?? undefined;
}

export const estimateJevTokens = (chars: number): number =>
  Math.max(1, Math.ceil(Math.max(0, chars) / 4));

export const jevCostUsd = (inputTokens: number): number =>
  (Math.max(0, inputTokens) / 1_000_000) * JEV_PRICE_PER_M_INPUT;

/** Any decisions-route Jev family slug (alias, dated release or latest). The
 * chat-only `typesafe/jev-router` is a different product and is excluded. */
const JEV_FAMILY_SLUG = /^~?typesafe\/jev(?:-[\w.-]+)?$/i;

/** Input price evidence ($/M) for a judge slug. Only the documented Jev
 * family price is presumed; Kev and discovered aliases report unknown cost
 * unless the decisions response carries provider-reported usage. Assigning
 * Jev's price to another model manufactures auxiliary-cost accounting. */
export function resolveJevInputPricePerM(slug: string): number | undefined {
  return JEV_FAMILY_SLUG.test(slug) && !/jev-router$/i.test(slug) ? JEV_PRICE_PER_M_INPUT : undefined;
}

const fmtTokens = (n: number): string =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `${n}`;

/** TUI marker appended next to whatever a Jev call served. */
export function jevMark(
  site: string,
  detail: string,
  usage: { inputTokens: number; cached: boolean },
): string {
  const cost = usage.cached ? "cached 0 tok" : `${fmtTokens(usage.inputTokens)} tok`;
  return `[successfully routed with Jev · ${site}${detail ? ` · ${detail}` : ""} · ${cost}]`;
}

export type JevAnswer = {
  type: string;
  noul?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  score?: number;
  legend?: Record<string, string>;
  /** Present when a second judge was consulted and the answers were pooled (see jev-fusion.ts). */
  fusion?: { models: [string, string]; agree: boolean };
};

/** What each question came to, for the session log: the score, the yes-probability or the chosen label. */
const verdicts = (answers: Record<string, JevAnswer>): Record<string, number | string> =>
  Object.fromEntries(Object.entries(answers).flatMap(([name, answer]) => {
    const value = answer?.score ?? answer?.noul ?? answer?.choice;
    return value === undefined ? [] : [[name, value]];
  }));

/** Choice returns every option and a unit-sum distribution (TypeSafe's wire
 * contract). Do not turn absent alternatives into zero-probability evidence. */
export function readJevChoice(answer: { choice?: unknown; probabilities?: unknown; confidence?: unknown } | undefined, candidates: readonly string[]) {
  const probabilities=answer?.probabilities;
  const unit=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=1;
  if(!candidates.length||new Set(candidates).size!==candidates.length||!probabilities||typeof probabilities!=='object'||Array.isArray(probabilities))return;
  const values=probabilities as Record<string,unknown>,selected=answer?.choice;
  if(typeof selected!=='string'||!candidates.includes(selected)||Object.keys(values).length!==candidates.length
    ||candidates.some(id=>!Object.hasOwn(values,id)||!unit(values[id])))return;
  const entries=candidates.map(id=>[id,values[id] as number] as const);
  // Numerical tolerance only; this does not calibrate or renormalize scores.
  if(Math.abs(entries.reduce((sum,[,value])=>sum+value,0)-1)>1e-6)return;
  const probability=values[selected] as number,runnerUp=Math.max(0,...entries.filter(([id])=>id!==selected).map(([,value])=>value));
  if(probability<runnerUp)return;
  return {choice:selected,probabilities:Object.fromEntries(entries),probability,margin:probability-runnerUp,
    ...(unit(answer?.confidence)?{modelConfidence:answer.confidence}:{})};
}

export type JevAskResult =
  | {
      ok: true;
      answers: Record<string, JevAnswer>;
      usage: {
        model: string;
        inputTokens: number;
        /** Undefined when neither the provider nor route price evidence
         * establishes a cost; consumers must treat it as unknown, not zero. */
        costUsd: number | undefined;
        costSource?: "provider-reported" | "estimate";
        billingReceiptId?: string;
        ms: number;
        cached: boolean;
      };
    }
  | { ok: false; skipped: string };

type Deps = {
  fetchImpl: typeof fetch;
  now: () => number;
  openMs: number;
  requestTimeoutMs: number;
};

const deps: Deps = {
  fetchImpl: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  now: () => Date.now(),
  openMs: 5 * 60 * 1000,
  requestTimeoutMs: JEV_REQUEST_TIMEOUT_MS,
};

function configureJevClientLocal(partial: Partial<Deps>): void {
  Object.assign(deps, partial);
}

type JudgeFamily = "jev" | "kev";
const families: JudgeFamily[] = ["jev", "kev"];
const routeHealth = { jev: { retryAt: 0, active: 0, failures: 0 }, kev: { retryAt: 0, active: 0, failures: 0 } };
let nextFamily: JudgeFamily = "jev";
let generation = 0;
let stickySlug: string | undefined;
/** Dated model the decisions route reported for the latest alias, so health,
 * cost evidence and failover name the model that actually served the call. */
let resolvedSlug: string | undefined;
let breakerOpen = false;
let breakerOpenedAt = 0;
let breakerTrial: AbortSignal | undefined;
let lastError = "";
let discovered: { at: number; slugs: string[] } = { at: 0, slugs: [] };
let discoveryInflight: Promise<string[]> | null = null;
const cache = new Map<string, { answers: Record<string, JevAnswer>; inputTokens: number; model: string; at: number }>();
/** One physical timer schedules the hedge and bounds both requests. */
class SharedJevDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly startedAt = performance.now();
  private readonly hardDeadline = this.startedAt + MAX_JEV_DEADLINE_MS;
  private cutoff = this.hardDeadline;
  private hedge?: { startedAt: number; ready: () => void };
  private timer?: ReturnType<typeof setTimeout>;

  private hedgeCutoff(): number {
    return this.hedge
      ? this.hedge.startedAt + Math.max(1, Math.floor((this.cutoff - this.startedAt) * 0.45))
      : Infinity;
  }

  check(): void {
    if (this.signal.aborted) return;
    const now = performance.now();
    if (now >= this.cutoff) this.cancel(new DOMException("Jev cascade deadline exceeded", "TimeoutError"));
    else if (this.hedge && now >= this.hedgeCutoff()) {
      const { ready } = this.hedge;
      this.hedge = undefined;
      ready();
    }
  }

  setCutoff(liveDeadline: number): void {
    // A waiter arriving after the cascade deadline cannot resurrect its signal.
    this.check();
    if (this.signal.aborted) return;
    const next = Math.min(this.hardDeadline, liveDeadline);
    if (next === this.cutoff && this.timer !== undefined) return;
    this.cutoff = next;
    this.arm();
  }

  scheduleHedge(ready?: () => void): void {
    this.hedge = ready ? { startedAt: performance.now(), ready } : undefined;
    this.arm();
  }

  cancel(reason: unknown): void {
    if (this.signal.aborted) return;
    this.controller.abort(reason);
    this.dispose();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.dispose();
    this.check();
    if (this.signal.aborted) return;
    const next = Math.min(this.cutoff, this.hedgeCutoff());
    this.timer = setTimeout(() => this.arm(), Math.max(1, Math.ceil(next - performance.now())));
  }
}

type JevWaiter = { deadlineAt: number; settle: (result: JevAskResult) => void };
type InflightEntry = {
  deadline: SharedJevDeadline;
  waiters: Set<JevWaiter>;
  longestDeadline: number;
  longestCount: number;
  settled: boolean;
};
const inflight = new Map<string, InflightEntry>();

function resetJevClientLocal(): void {
  generation++;
  nextFamily = "jev";
  ravenRetryAt = 0;
  for (const route of Object.values(routeHealth)) Object.assign(route, { retryAt: 0, active: 0, failures: 0 });
  stickySlug = undefined;
  resolvedSlug = undefined;
  secondOpinionTokens = SECOND_OPINION_BURST; secondOpinionAt = 0;
  breakerOpen = false;
  breakerOpenedAt = 0;
  breakerTrial = undefined;
  lastError = "";
  discovered = { at: 0, slugs: [] };
  discoveryInflight = null;
  cache.clear();
  for (const entry of inflight.values()) entry.deadline.cancel(new DOMException('Jev client reset', 'AbortError'));
  inflight.clear();
}

function jevHealthLocal(): {
  state: "closed" | "open";
  slug?: string;
  /** Dated model reported by the route for the requested alias. */
  resolvedSlug?: string;
  lastError: string;
  nextProbeInMs: number;
  routes: Array<{ family: JudgeFamily; model: string; state: "ready" | "cooling" | "probing"; active: number; retryInMs: number }>;
} {
  return {
    routes: families.map(family => ({ family, model: family === "kev" ? KEV_SLUG : stickySlug ?? JEV_PREFERRED_SLUGS[0],
      state: routeHealth[family].retryAt > deps.now() ? "cooling" : routeHealth[family].retryAt && routeHealth[family].active ? "probing" : "ready",
      active: routeHealth[family].active, retryInMs: Math.max(0, routeHealth[family].retryAt - deps.now()) })),
    state: breakerOpen ? "open" : "closed",
    slug: stickySlug,
    ...(resolvedSlug ? { resolvedSlug } : {}),
    lastError,
    nextProbeInMs: breakerOpen
      ? Math.max(0, breakerOpenedAt + deps.openMs - deps.now())
      : 0,
  };
}

function cacheKey(slug: string, state: unknown, questions: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify([slug, state, questions]))
    .digest("hex");
}

function cacheGet(key: string): { answers: Record<string, JevAnswer>; inputTokens: number; model: string } | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (deps.now() < hit.at || deps.now() - hit.at >= JEV_CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  // Repeated useful judgments should outlive one-off traffic in the bounded
  // cache. Touch recency without extending the evidence's original lifetime.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: { answers: Record<string, JevAnswer>; inputTokens: number; model: string }): void {
  if (cache.size >= JEV_CACHE_MAX) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { ...value, answers: structuredClone(value.answers), at: deps.now() });
}

/** Any decisions-route Jev release OpenRouter lists; the chat-only router
 * product cannot answer typed decisions and must never join the cascade. */
const DISCOVERABLE_JEV_SLUG = /^~?typesafe\/jev-[\w.-]*\d[\w.-]*$/i;

/** Any jev variation OpenRouter lists, typesafe-authored first. */
async function discoverSlugs(): Promise<string[]> {
  if (deps.now() - discovered.at < JEV_DISCOVERY_TTL_MS) return discovered.slugs;
  if (discoveryInflight) return discoveryInflight;
  discoveryInflight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await deps.fetchImpl(JEV_MODELS_URL, { signal: controller.signal });
        if (!response.ok) return discovered.slugs;
        const body = await boundedJson(response) as { data?: Array<{ id?: string }> };
        const ids = (body.data ?? [])
          .map((entry) => entry?.id)
          .filter((id): id is string => typeof id === "string" && DISCOVERABLE_JEV_SLUG.test(id));
        ids.sort((a, b) => Number(b.startsWith("typesafe/")) - Number(a.startsWith("typesafe/")));
        discovered = { at: deps.now(), slugs: [...new Set(ids)] };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Discovery is opportunistic; the preferred slugs stand alone.
    } finally {
      discoveryInflight = null;
    }
    return discovered.slugs;
  })();
  return discoveryInflight;
}

/** Full cascade order: preferred slugs, then discovered variations. */
async function jevCascadeSlugsLocal(): Promise<string[]> {
  const found = await discoverSlugs();
  return [...new Set([JEV_LATEST_ALIAS, ...(resolvedSlug ? [resolvedSlug] : []), ...JEV_PREFERRED_SLUGS, ...found])];
}

/** A decision request that left the machine but gave no judgment. */
type FailedDecision = {
  model: string;
  outcome: "failed" | "cancelled" | "timeout";
  /** Zero when the provider never answered. */
  inputTokens: number;
  /** Only what the provider itself reported; there is no estimate for a call without an answer. */
  costUsd: number | undefined;
  costSource?: "provider-reported" | "estimate";
  billingReceiptId?: string;
  ms: number;
};

/** One entry per request started: `outcome` is "ok" unless the call gave no judgment. Readers
 * count a non-ok entry without tokens or price as a call, never as a priced one. */
function ledger(
  pi: unknown,
  entry: {
    site: string;
    model: string;
    outcome?: "ok" | FailedDecision["outcome"];
    inputTokens: number;
    costUsd: number | undefined;
    costSource?: "provider-reported" | "estimate";
    billingReceiptId?: string;
    ms: number;
    cached: boolean;
  },
): void {
  try {
    (pi as { appendEntry?: (type: string, data: unknown) => void })?.appendEntry?.("jev-usage-v1", { ...entry, outcome: entry.outcome ?? "ok" });
  } catch {
    // Accounting must never break the call it measures.
  }
}

type DecisionUsage = { inputTokens?: number; costUsd?: number; costSource?: "provider-reported" | "estimate" };
type DecisionReceipt = { id: string; owner: "jev"; provider: "openrouter"; model: string;
  status: "pending" | "completed" | "failed" | "cancelled" | "timeout"; site?: string; settledModel?: string; usage?: unknown };
type DecisionAccounting = (receipt: DecisionReceipt) => boolean;
function bindDecisionAccounting(pi: unknown, site: string): DecisionAccounting | undefined {
  const target = pi as { bindAuxiliaryUsage?: () => ((data: unknown) => boolean) | undefined;
    appendEntry?: (type: string, data: unknown) => void | boolean };
  let bound: ReturnType<NonNullable<typeof target.bindAuxiliaryUsage>>;
  try { bound = target?.bindAuxiliaryUsage?.(); } catch { return undefined; }
  const append = target?.appendEntry;
  if (!bound && typeof append !== "function") return undefined;
  return receipt => {
    const data = /^[\w.-]{1,48}$/.test(site) ? { ...receipt, site } : receipt;
    try { return (bound ? bound(data) : append?.call(target, "auxiliary-model-usage-v1", data)) !== false; }
    catch { return false; }
  };
}

/** Every string inside a judge input is masked with the repository's own
 * secret redactor. A secret-free input passes through byte for byte; a
 * structured state keeps its shape and only its string values change. */
function maskDecisionStrings(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(maskDecisionStrings);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => [key, maskDecisionStrings(entry)]));
  }
  return value;
}

/** Masked judge inputs, shrunk only when masking pushed the pair over the
 * judge's input cap (a short secret can be shorter than its marker). Masking
 * never refuses a request; the cap still bounds what leaves the machine. */
function maskDecisionInputs(
  state: unknown,
  questions: Record<string, unknown>,
): { state: unknown; questions: Record<string, unknown> } {
  let maskedState = maskDecisionStrings(state);
  const maskedQuestions = maskDecisionStrings(questions) as Record<string, unknown>;
  for (let guard = 0; guard < 16; guard++) {
    let over: number;
    try { over = JSON.stringify([maskedState, maskedQuestions]).length - JEV_MAX_INPUT_CHARS; }
    catch { break; }
    if (over <= 0) break;
    if (typeof maskedState === "string") { maskedState = trimMiddle(maskedState, Math.max(1000, maskedState.length - over - 200)); continue; }
    if (!maskedState || typeof maskedState !== "object" || Array.isArray(maskedState)) break;
    const next = { ...(maskedState as Record<string, unknown>) };
    const [name, value] = Object.entries(next)
      .filter(([, entry]) => typeof entry === "string" && (entry as string).length > 200)
      .sort((a, b) => (b[1] as string).length - (a[1] as string).length)[0] ?? [];
    if (!name) break;
    next[name] = trimMiddle(value as string, Math.max(200, (value as string).length - over - 100));
    maskedState = next;
  }
  return { state: maskedState, questions: maskedQuestions };
}

async function postDecisions(
  slug: string,
  state: unknown,
  questions: Record<string, unknown>,
  key: string,
  signal: AbortSignal,
  deadline: { check(): void },
  accounting?: DecisionAccounting,
  estimatedInputTokens?: number,
  options?: { provider?: Record<string, unknown>; onDispatch?: () => void; onFailed?: (call: FailedDecision) => void },
): Promise<{ answers: Record<string, JevAnswer>; model?: string; billingReceiptId?: string } & DecisionUsage> {
  // State and question text are masked before serialization: a secret that
  // reached a caller's evidence must not leave the machine with the judgment.
  const masked = maskDecisionInputs(state, questions);
  const ravenState = (() => {
    if (!masked.state || typeof masked.state !== "object" || Array.isArray(masked.state))
      return [{ role: "user", content: typeof masked.state === "string" ? masked.state : JSON.stringify(masked.state) }];
    const { request, ...trajectory } = masked.state as Record<string, unknown>;
    if (typeof request !== "string") return [{ role: "user", content: JSON.stringify(masked.state) }];
    return [{ role: "user", content: request }, { role: "assistant", content: JSON.stringify(trajectory) }];
  })();
  const payload = JSON.stringify({
    model: slug,
    state: slug === RAVEN_MODEL ? ravenState : masked.state,
    questions: masked.questions,
    // No judge call may reach a provider that trains on its input. Per-call
    // routing keys (only/allow_fallbacks) are kept; deny always wins.
    provider: { ...options?.provider, data_collection: "deny" },
  });
  deadline.check();
  signal.throwIfAborted();
  const finish = beginHarnessActivity('jev');
  let returned = false, dispatched = false, dispatchedAt = 0, refused = false;
  let bill: DecisionUsage = {};
  let settledModel: string | undefined;
  const id = accounting && randomUUID();
  const record = (status: DecisionReceipt['status']) => {
    if (!id) return false;
    const usage = status !== 'pending' && !dispatched ? { dispatchOutcome: 'not-dispatched' as const }
      : bill.inputTokens !== undefined || bill.costUsd !== undefined ? {
      ...(bill.inputTokens !== undefined ? { input: bill.inputTokens, output: 0 } : {}),
      ...(bill.costUsd !== undefined ? { cost: { total: bill.costUsd, source: bill.costSource, complete: true } } : {}),
    } : refused && status === "failed" ? { dispatchOutcome: "rejected" as const } : undefined;
    return accounting?.({ id, owner: 'jev', provider: 'openrouter', model: slug, status,
      ...(settledModel ? { settledModel } : {}), ...(usage ? { usage } : {}) }) === true;
  };
  const readUsage = (value: any) => {
    const inputTokens = value?.usage?.input_tokens, costUsd = value?.usage?.cost;
    bill = {
      ...(Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? { inputTokens } : {}),
      ...(typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd, costSource: 'provider-reported' } : {}),
    };
    if (JEV_FAMILY_SLUG.test(slug) && typeof value?.model === 'string' && JEV_SERVED_SLUG.test(value.model)) settledModel = value.model;
  };
  try {
    record("pending");
    deadline.check();
    signal.throwIfAborted();
    dispatched = true;
    dispatchedAt = deps.now();
    options?.onDispatch?.();
    const response = await deps.fetchImpl(JEV_DECISIONS_URL, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/yunusemrejr/yunuspi",
        "X-Title": "yunuspi",
      },
      body: payload,
      signal,
    });
    if (!response.ok) {
      const body = await boundedBody(response, 4096).catch(() => "");
      try {
        const errorBody = JSON.parse(body);
        readUsage(errorBody);
        // A single HTTP request, before any answers. Never infer billing from
        // error text, an opaque proxy response, a timeout or a partial reply.
        refused = [400, 401, 402, 403, 404, 413, 415, 422, 429].includes(response.status)
          && !!errorBody?.error && !errorBody.usage && !errorBody.id && !errorBody.answers;
      } catch { /* Error content is not billing evidence. */ }
      deadline.check();
      signal.throwIfAborted();
      // Provider error bodies may echo the submitted state. Retain only the
      // status and safe model-rejection category in health/UI diagnostics.
      const err = Error(`decisions ${response.status}${isModelRejection(response.status, body) ? ': invalid model' : ''}`) as Error & { status?: number };
      err.status = response.status;
      throw err;
    }
    const body = await boundedJson(response) as { answers?: Record<string, JevAnswer>; model?: string };
    readUsage(body);
    if ((slug === DREX_MODEL || slug === LIQUID_MODEL || slug === RAVEN_MODEL) && typeof body?.model === "string"
      && body.model !== slug && !new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9]{8}$`).test(body.model)) {
      throw Error("decisions: unexpected serving model");
    }
    deadline.check();
    signal.throwIfAborted();
    if (!body || typeof body !== "object" || !body.answers || typeof body.answers !== "object" || Array.isArray(body.answers))
      throw Error("decisions: malformed answers");
    // Validate the requested typed values before they reach routing, caches,
    // intent guards or review planning. HTTP success is not a valid judgment.
    const unit = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    for (const [name, question] of Object.entries(questions)) {
      const q = question as { type?: string; criteria?: Record<string, unknown> };
      const answer = body.answers[name];
      if (!Object.hasOwn(body.answers, name) || !answer || answer.type !== q.type
        || q.type === 'noul' && !unit(answer.noul)
        || q.type === 'score' && !Number.isFinite(answer.score)
        || q.type === 'choice' && (!q.criteria || !readJevChoice(answer,Object.keys(q.criteria)))) {
        throw Error('decisions: malformed answers');
      }
    }
    const model = settledModel;
    const inputTokens = bill.inputTokens ?? estimatedInputTokens;
    const rate = slug === RAVEN_MODEL ? 0.0025 : resolveJevInputPricePerM(model ?? slug);
    if (bill.costUsd === undefined && inputTokens !== undefined && rate !== undefined) {
      bill.costUsd = inputTokens / 1_000_000 * rate + (slug === RAVEN_MODEL ? 0.00075 : 0);
      bill.costSource = 'estimate';
    }
    const billingReceiptId = record('completed') ? id : undefined;
    returned = true;
    return { answers: body.answers, model, inputTokens, costUsd: bill.costUsd, costSource: bill.costSource, billingReceiptId };
  } finally {
    const cancelled = signal.aborted && signal.reason?.name !== 'TimeoutError';
    if (!returned) {
      const outcome = cancelled ? 'cancelled' : signal.aborted ? 'timeout' : 'failed';
      const recorded = record(outcome);
      // A request refused before it was sent is no call: nothing was billed and no time was spent.
      // When the receipt was refused, the session that sent the request is no longer current and
      // the entry would land in another transcript.
      if (dispatched && (!id || recorded)) options?.onFailed?.({
        model: settledModel ?? slug, outcome, inputTokens: bill.inputTokens ?? 0, costUsd: bill.costUsd,
        ...(bill.costSource ? { costSource: bill.costSource } : {}), ...(recorded && id ? { billingReceiptId: id } : {}),
        ms: deps.now() - dispatchedAt,
      });
    }
    finish(returned ? 'ok' : cancelled ? 'cancelled' : 'error');
  }
}

/** Model ids the decisions route may report for a Jev family call (dated
 * releases contain several hyphen-separated parts, e.g. 1.14-20261014). */
const JEV_SERVED_SLUG = /^typesafe\/jev-(?:latest|[\w.-]*\d[\w.-]*)$/i;

function isModelRejection(status: number | undefined, message: string): boolean {
  if (status === 404) return true;
  if (status !== 400) return false;
  return /model|slug/i.test(message) && /unknown|not\s*found|invalid|unavailable|unsupported|not\s+supported|does\s+not\s+exist/i.test(message);
}

function openBreaker(reason: string): void {
  breakerOpen = true;
  breakerOpenedAt = deps.now();
  lastError = reason.slice(0, 240);
}

export type JevAskOpts = {
  pi?: unknown;
  signal?: AbortSignal;
  /** Top-level state fields the input fitter must never trim. */
  protect?: readonly string[];
  /** Restrict the call to one judge family (used for the second opinion). */
  family?: "jev" | "kev";
  /** Deadline for this advisory call. Coordinators on a human-turn path use a
   * short one (for example 3.5 s) so a slow judge never delays the request;
   * omitted means the full JEV_REQUEST_TIMEOUT_MS cascade deadline. */
  timeoutMs?: number;
  /** Ask an allowed typed model first, then let the Jev cascade take over
   * within the same deadline. Unsupported model slugs throw. */
  first?: string;
  /** Use only the selected first route; caller owns fallback. */
  firstOnly?: boolean;
};
type JevCallerOpts = JevAskOpts & { deadlineAt: number; signal: AbortSignal };

/** The whole cascade (both families and alias discovery) stays inside one
 * caller-selected deadline, capped so a caller cannot create an unbounded wait. */
function cascadeDeadline(opts: JevAskOpts): number {
  const wanted = opts.timeoutMs ?? deps.requestTimeoutMs;
  return Math.max(1, Math.min(Number.isFinite(wanted) ? wanted : deps.requestTimeoutMs, MAX_JEV_DEADLINE_MS));
}

function knownSlugs(): string[] {
  return [...new Set([
    ...(stickySlug ? [stickySlug] : []),
    JEV_LATEST_ALIAS,
    ...(resolvedSlug ? [resolvedSlug] : []),
    ...JEV_PREFERRED_SLUGS,
    ...discovered.slugs,
    KEV_SLUG,
  ])];
}

/** Catalog discovery is shared, but a cancelled caller need not wait for it. */
async function discoverForCaller(signal?: AbortSignal): Promise<string[]> {
  if (!signal) return jevCascadeSlugsLocal();
  if (signal.aborted) return [];
  let cancel!: () => void;
  const aborted = new Promise<string[]>(resolve => { cancel = () => resolve([]); });
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([jevCascadeSlugsLocal(), aborted]); }
  finally { signal.removeEventListener('abort', cancel); }
}

/**
 * One batched judgment call. Returns answers or a fallback directive —
 * callers treat every non-ok result as "use the heuristic path".
 */
/** Oversized evidence is trimmed instead of refused: the longest string
 * fields of an object state lose their middle (with an explicit marker) until
 * the request fits. Health logs showed every Jev refusal was input-budget,
 * which silently dropped the judgement. Question text is never altered.
 * Fields named in `protect` are never trimmed: decisive constraints cannot
 * disappear merely because they sit in the middle of a long string. When the
 * state still exceeds the budget after trimming the unprotected fields, it is
 * returned oversized and the transport abstains with input-budget instead of
 * judging semantically damaged evidence. */
export function fitJevState(state: unknown, questions: Record<string, unknown>, opts: { protect?: readonly string[] } = {}): unknown {
  let size: number;
  try { size = JSON.stringify([state, questions]).length; } catch { return state; }
  if (size <= JEV_MAX_INPUT_CHARS) return state;
  if (typeof state === "string") return trimMiddle(state, Math.max(1000, state.length - (size - JEV_MAX_INPUT_CHARS) - 200));
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  const guarded = new Set(opts.protect ?? []);
  const next: Record<string, unknown> = { ...(state as Record<string, unknown>) };
  for (let guard = 0; guard < 8; guard++) {
    const over = JSON.stringify([next, questions]).length - JEV_MAX_INPUT_CHARS;
    if (over <= 0) break;
    const [key, value] = Object.entries(next).filter(([k, v]) => typeof v === "string" && !guarded.has(k)).sort((a, b) => (b[1] as string).length - (a[1] as string).length)[0] ?? [];
    if (!key || (value as string).length < 2000) break;
    next[key] = trimMiddle(value as string, Math.max(1000, (value as string).length - over - 200));
  }
  return next;
}
function trimMiddle(text: string, keep: number): string {
  if (text.length <= keep) return text;
  const head = Math.ceil(keep * 0.6), tail = keep - head;
  return `${text.slice(0, head)}\n[... ${text.length - keep} characters omitted to fit the judge's input budget ...]\n${text.slice(-tail)}`;
}

type FirstOutcome = { result: Extract<JevAskResult, { ok: true }>; sure: boolean };

/** A first answer stands alone only when every noul probability is decisive;
 * one unsure probability sends the question on to the Jev cascade. */
function firstAnswerSure(answers: Record<string, JevAnswer>): boolean {
  return Object.values(answers).every((answer) => answer?.type !== "noul"
    || !(typeof answer.noul === "number" && answer.noul > FIRST_UNSURE_LOW && answer.noul < FIRST_UNSURE_HIGH));
}

/** The optional first judge uses the same waiter lifecycle and billing
 * rules as the regular cascade, with a separate identity and no impact on
 * route health. Only checks that explicitly opt in can see this cache. */
async function askFirstLocal(
  state: unknown,
  questions: Record<string, unknown>,
  deadline: SharedJevDeadline,
  accounting?: DecisionAccounting,
  onFailed?: (call: FailedDecision) => void,
  slug: string = FIRST_MODEL,
): Promise<JevAskResult> {
  if (slug === RAVEN_MODEL && !ravenCompatible(questions)) return { ok: false, skipped: "unavailable" };
  if (slug === DREX_MODEL && Object.keys(questions).length > 16) return { ok: false, skipped: "question-budget" };
  const key = openRouterKey();
  if (!key) return { ok: false, skipped: "no-key" };
  const chars = JSON.stringify([state, questions]).length;
  if (chars > JEV_MAX_INPUT_CHARS) return { ok: false, skipped: "input-budget" };
  deadline.check();
  if (deadline.signal.aborted) return { ok: false, skipped: "aborted" };
  const id = cacheKey(slug, state, questions);
  const hit = cacheGet(id);
  if (hit) return { ok: true, answers: hit.answers,
    usage: { model: slug, inputTokens: 0, costUsd: 0, ms: 0, cached: true } };
  if (slug === RAVEN_MODEL && deps.now() < ravenRetryAt) return { ok: false, skipped: "unavailable" };
  const started = deps.now();
  try {
    const response = await postDecisions(slug, state, questions, key, deadline.signal,
      deadline, accounting, estimateJevTokens(chars), { provider: FIRST_ROUTES[slug].provider, onFailed });
    const inputTokens = response.inputTokens ?? estimateJevTokens(chars);
    const costUsd = response.costUsd ?? (inputTokens / 1_000_000) * FIRST_ROUTES[slug].price + (slug === RAVEN_MODEL ? 0.00075 : 0);
    const result: JevAskResult = { ok: true, answers: response.answers, usage: {
      model: slug,
      inputTokens,
      costUsd,
      costSource: response.costSource ?? "estimate",
      ...(response.billingReceiptId ? { billingReceiptId: response.billingReceiptId } : {}),
      ms: deps.now() - started,
      cached: false,
    } };
    // Uncertain answers must still pass through the normal cascade.
    if (!deadline.signal.aborted && firstAnswerSure(response.answers)) {
      cacheSet(id, { answers: response.answers, inputTokens, model: slug });
    }
    return result;
  } catch {
    if (slug === RAVEN_MODEL && !deadline.signal.aborted) ravenRetryAt = deps.now() + 60_000;
    return { ok: false, skipped: "unavailable" };
  }
}

/** Reject unsupported questions before any Raven request. */
export function ravenCompatible(questions: Record<string, unknown>): boolean {
  return Object.keys(questions).length > 0 && Object.values(questions).every((value) => {
    if (!value || typeof value !== "object") return false;
    const q = value as { type?: string; criteria?: unknown };
    if (q.type === "noul") return true;
    if (q.type === "score") return Array.isArray(q.criteria) && q.criteria.length >= 2 && q.criteria.length <= 10;
    if (q.type !== "choice" || !q.criteria || typeof q.criteria !== "object" || Array.isArray(q.criteria)) return false;
    const count = Object.keys(q.criteria).length;
    return count >= 2 && count <= 16;
  });
}

async function askJevLocal(
  site: string,
  state: unknown,
  questions: Record<string, unknown>,
  opts: JevAskOpts = {},
): Promise<JevAskResult> {
  if (opts.first !== undefined && !Object.hasOwn(FIRST_ROUTES, opts.first)) {
    throw new TypeError("unsupported first decision model");
  }
  const started = deps.now();
  const budget = cascadeDeadline(opts);
  const deadlineAt = performance.now() + budget;
  const deadline = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  const caller = { ...opts, signal, deadlineAt };
  const timer = setTimeout(() => deadline.abort(new DOMException("Jev caller deadline exceeded", "TimeoutError")), budget);
  let result: JevAskResult;
  let consensus: "agree" | "split" | undefined;
  try {
    const fitted = fitJevState(state, questions, { protect: opts.protect });
    let first: FirstOutcome | undefined;
    if (opts.first !== undefined && jevEnabled() && !signal.aborted) {
      const firstMs = Math.max(1, Math.min(FIRST_MAX_MS, Math.floor(budget / 2)));
      const firstResult = await askJevShared(site, fitted, questions, {
        ...caller, deadlineAt: Math.min(deadlineAt, performance.now() + firstMs),
        signal: AbortSignal.any([signal, AbortSignal.timeout(firstMs)]),
      }, true);
      if (firstResult.ok) first = { result: firstResult, sure: firstAnswerSure(firstResult.answers) };
    }
    if (opts.firstOnly) {
      result = first?.sure ? first.result : { ok: false, skipped: first ? "uncertain" : "unavailable" };
    } else if (first?.sure) {
      // A decisive first answer stands alone: no Jev call, no second opinion.
      result = first.result;
    } else {
      result = await askJevShared(site, fitted, questions, caller);
      if (!result.ok && first && !opts.signal?.aborted) {
        // Jev had no answer inside the same budget: the unsure but valid
        // first answer stands instead of leaving the caller with nothing.
        result = first.result;
      } else if (result.ok && !opts.family && opts.first === undefined && performance.now() < deadlineAt && !signal.aborted) {
        const second = await secondOpinion(site, fitted, questions, caller, result);
        if (second) { result = second.result; consensus = second.split ? "split" : "agree"; }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  // Report every caller's result in its session scope, including admission
  // failures which never reached the transient transport/footer indicator.
  // Only the controlled reason is emitted: state and provider errors stay out.
  try {
    sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.(result.ok ? "ml.jev.used" : "ml.jev.skipped", result.ok
      ? { count: 1, cached: result.usage.cached, route: result.usage.model, site: site.slice(0, 40), durationMs: result.usage.ms, questions: Object.keys(questions).length, answers: verdicts(result.answers), ...(consensus ? { consensus } : {}) }
      : { count: 1, reason: result.skipped, site: site.slice(0, 40), durationMs: Math.max(0, deps.now() - started) });
  } catch { /* optional visibility */ }
  return result;
}

/** Second opinions are an accuracy tool for genuinely uncertain choices, not
 * a default doubling of paid traffic: a small token bucket (6, refilling one
 * per 20 s) bounds the extra calls, and PI_JEV_SECOND_OPINION=off disables it. */
const SECOND_OPINION_BURST = 6, SECOND_OPINION_REFILL_MS = 20_000;
let secondOpinionTokens = SECOND_OPINION_BURST, secondOpinionAt = 0;
const secondOpinionEnabled = (env: Record<string, string | undefined> = process.env): boolean => !/^(?:0|off|false|no)$/i.test(env.PI_JEV_SECOND_OPINION ?? "");
function takeSecondOpinionToken(): boolean {
  const now = deps.now();
  if (secondOpinionAt === 0) secondOpinionAt = now;
  const refill = Math.floor((now - secondOpinionAt) / SECOND_OPINION_REFILL_MS);
  if (refill > 0) { secondOpinionTokens = Math.min(SECOND_OPINION_BURST, secondOpinionTokens + refill); secondOpinionAt += refill * SECOND_OPINION_REFILL_MS; }
  if (secondOpinionTokens < 1) return false;
  secondOpinionTokens--;
  return true;
}

/** Ask the other judge family when a `choice` answer is too close to act on,
 * then pool both distributions (see jev-fusion.ts). Any failure, cancellation
 * or incompatibility keeps the first judge's answer untouched. */
async function secondOpinion(
  site: string, state: unknown, questions: Record<string, unknown>, opts: JevCallerOpts,
  first: Extract<JevAskResult, { ok: true }>,
): Promise<{ result: Extract<JevAskResult, { ok: true }>; split: boolean } | undefined> {
  if (!secondOpinionEnabled() || opts.signal?.aborted) return undefined;
  const uncertain = Object.entries(questions).some(([name, question]) => (question as { type?: unknown } | null)?.type === "choice" && uncertainChoice(first.answers[name]));
  if (!uncertain) return undefined;
  const other = first.usage.model.includes(KEV_SLUG) ? "jev" : "kev";
  if (!takeSecondOpinionToken()) return undefined;
  let second: JevAskResult;
  try { second = await askJevShared(site, state, questions, { ...opts, family: other }); }
  catch { return undefined; }
  if (!second.ok || opts.signal?.aborted) return undefined;
  const fused = fuseAnswers(first.answers, second.answers, [first.usage.model, second.usage.model]);
  if (!fused.fused) return undefined;
  const costUsd = first.usage.costUsd === undefined || second.usage.costUsd === undefined ? undefined : first.usage.costUsd + second.usage.costUsd;
  return {
    split: fused.split > 0,
    result: { ok: true, answers: fused.answers, usage: {
      model: `${first.usage.model}+${second.usage.model}`,
      inputTokens: first.usage.inputTokens + second.usage.inputTokens,
      costUsd, ms: first.usage.ms + second.usage.ms, cached: first.usage.cached && second.usage.cached,
    } },
  };
}

async function askJevShared(site: string, state: unknown, questions: Record<string, unknown>, opts: JevCallerOpts, firstOnly = false): Promise<JevAskResult> {
  // A caller can leave its own wait without cancelling an identical shared
  // transport. The last cancelled waiter aborts the underlying request so a
  // stale advisory cannot keep consuming network/provider time.
  // Disabled must never reach the network: fall through to boundedAsk would
  // still bill when PI_JEV=0 (askJevOnce used to accept only the literal "off").
  if (!jevEnabled()) return { ok: false, skipped: "disabled" };
  if (opts.signal?.aborted) return { ok: false, skipped: opts.signal.reason?.name === "TimeoutError" ? "timeout" : "aborted" };
  if (performance.now() >= opts.deadlineAt) return { ok: false, skipped: "timeout" };
  let identity: string;
  try {
    // The transport, validation and cache must refer to one immutable request.
    // Callers may update their task/candidate objects while inference awaits.
    // JSON object order carries no decision evidence. Different hook builders
    // often assemble equivalent state and questions in different orders.
    // Preserve array order, text and scalar values; normalize only map keys.
    const serialized = JSON.stringify([state, questions], (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
        : value);
    [state, questions] = JSON.parse(serialized);
    identity = createHash('sha256').update(serialized).update(`\0${firstOnly ? opts.first : opts.family ?? ''}`).digest('hex');
  } catch { return {ok:false,skipped:'invalid-input'}; }
  let entry = inflight.get(identity);
  // A cancelled transport may still be running and billed. Keep its identity
  // and concurrency slot until physical settlement so repeats cannot repay it.
  entry?.deadline.check();
  if (entry?.deadline.signal.aborted) return { ok: false, skipped: "busy" };
  const submittingWaiter = !entry;
  if (!entry) {
    if (inflight.size >= 64) return { ok: false, skipped: "busy" };
    const shared: InflightEntry = {
      deadline: new SharedJevDeadline(), waiters: new Set(), longestDeadline: -Infinity, longestCount: 0, settled: false,
    };
    inflight.set(identity, shared);
    entry = shared;
    // Register the identity before callbacks, and capture the submitting
    // branch before yielding to the deferred transport.
    const accounting = bindDecisionAccounting(opts.pi, site);
    void Promise.resolve().then(async () => {
      let result: JevAskResult;
      try {
        const failed = (call: FailedDecision) => ledger(opts.pi, { site, cached: false, ...call });
        result = firstOnly
          ? await askFirstLocal(state, questions, shared.deadline, accounting, failed, opts.first)
          : await askJevOnce(state, questions, opts.family, shared.deadline, accounting, failed);
        if (result.ok && !result.usage.cached) ledger(opts.pi, { site, ...result.usage });
      }
      catch { result = { ok: false, skipped: "unavailable" }; }
      finally {
        shared.settled = true;
        shared.deadline.dispose();
        if (breakerTrial === shared.deadline.signal) breakerTrial = undefined;
        if (inflight.get(identity) === shared) inflight.delete(identity);
      }
      for (const waiter of shared.waiters) waiter.settle(result);
    });
  }
  const result = await waitForInflight(entry, opts);
  if (!result.ok) return result;
  if (!result.usage.cached && submittingWaiter) return { ...result, answers: structuredClone(result.answers) };
  const { billingReceiptId: _receipt, costSource: _source, ...reused } = result.usage;
  const usage = { ...reused, inputTokens: 0, costUsd: 0, cached: true };
  ledger(opts.pi, { site, ...usage });
  return { ok: true, answers: structuredClone(result.answers), usage };
}

function refreshCutoff(entry: InflightEntry): void {
  entry.longestDeadline = -Infinity;
  entry.longestCount = 0;
  for (const waiter of entry.waiters) {
    if (waiter.deadlineAt > entry.longestDeadline) {
      entry.longestDeadline = waiter.deadlineAt;
      entry.longestCount = 0;
    }
    if (waiter.deadlineAt === entry.longestDeadline) entry.longestCount++;
  }
  entry.deadline.setCutoff(entry.longestDeadline);
}

function waitForInflight(entry: InflightEntry, opts: JevCallerOpts): Promise<JevAskResult> {
  const signal = AbortSignal.any([opts.signal, entry.deadline.signal]);
  return new Promise(resolve => {
    const waiter: JevWaiter = {
      deadlineAt: opts.deadlineAt,
      settle(result) {
        entry.waiters.delete(waiter);
        signal.removeEventListener("abort", abort);
        // The event loop can deliver I/O before an already-due caller timer.
        resolve(!signal.aborted && performance.now() >= waiter.deadlineAt ? { ok: false, skipped: "timeout" } : result);
      },
    };
    const abort = () => {
      waiter.settle({ ok: false, skipped: signal.reason?.name === "TimeoutError" ? "timeout" : "aborted" });
      if (entry.settled) return;
      if (entry.waiters.size === 0) entry.deadline.cancel(signal.reason);
      else if (waiter.deadlineAt === entry.longestDeadline && --entry.longestCount === 0) refreshCutoff(entry);
    };
    entry.waiters.add(waiter);
    const extendsCutoff = waiter.deadlineAt > entry.longestDeadline;
    if (extendsCutoff) {
      entry.longestDeadline = waiter.deadlineAt;
      entry.longestCount = 0;
    }
    if (waiter.deadlineAt === entry.longestDeadline) entry.longestCount++;
    if (signal.aborted) abort();
    else {
      signal.addEventListener("abort", abort, { once: true });
      if (extendsCutoff) entry.deadline.setCutoff(entry.longestDeadline);
    }
  });
}

async function askJevOnce(
  state: unknown,
  questions: Record<string, unknown>,
  requestedFamily: JudgeFamily | undefined,
  deadline: SharedJevDeadline,
  accounting?: DecisionAccounting,
  onFailed?: (call: FailedDecision) => void,
): Promise<JevAskResult> {
  if (!jevEnabled()) return { ok: false, skipped: "disabled" };
  if (state === undefined || state === null || (typeof state === "string" && !state.trim()))
    return { ok: false, skipped: "trivial" };
  if (!questions || typeof questions !== "object" || Object.keys(questions).length === 0)
    return { ok: false, skipped: "trivial" };
  const key = openRouterKey();
  if (!key) return { ok: false, skipped: "no-key" };
  deadline.check();
  if (deadline.signal.aborted) return { ok: false, skipped: "aborted" };
  let payloadChars: number;
  try { payloadChars = JSON.stringify([state, questions]).length; }
  catch { return { ok: false, skipped: 'invalid-input' }; }
  if (payloadChars > JEV_MAX_INPUT_CHARS) return { ok: false, skipped: 'input-budget' };
  const inputTokens = estimateJevTokens(payloadChars);
  const started = deps.now();
  // Known-good and preferred routes need no catalog request. Discover other
  // aliases only after all known ones explicitly reject the requested model.
  const ordered = knownSlugs().filter(slug => !requestedFamily || (requestedFamily === "kev") === (slug === KEV_SLUG));
  for (const slug of ordered) {
    const hit = cacheGet(cacheKey(slug, state, questions));
    if (hit) {
      beginHarnessActivity('jev')('cached');
      return {
        ok: true,
        answers: structuredClone(hit.answers),
        usage: { model: hit.model || slug, inputTokens: 0, costUsd: 0, ms: deps.now() - started, cached: true },
      };
    }
  }
  // A provider outage cannot invalidate a still-current, paid-for judgment.
  // Only a real caller may test the route after its cooldown. Cache hits
  // still resolve during the cooldown and never take the trial slot.
  if (breakerOpen && (breakerTrial || deps.now() < breakerOpenedAt + deps.openMs)) return { ok: false, skipped: "unhealthy" };
  const epoch = generation;
  // Cache hits above do not advance traffic. Equal-load healthy families
  // alternate; a recovering route admits only one probationary request.
  const eligible = families.filter(family => (!requestedFamily || family === requestedFamily) && routeHealth[family].retryAt <= deps.now()
    && !(routeHealth[family].retryAt && routeHealth[family].active));
  eligible.sort((a, b) => routeHealth[a].active - routeHealth[b].active || (a === nextFamily ? -1 : 1));
  if (!eligible.length) return { ok: false, skipped: "unhealthy" };
  if (breakerOpen) breakerTrial = deadline.signal;
  // A forced second opinion must not disturb the alternation of ordinary traffic.
  if (!requestedFamily) nextFamily = eligible[0] === "jev" ? "kev" : "jev";
  const active = new Set<AbortController>();
  const cancelOther = (keep?: AbortController) => {
    for (const controller of active) {
      if (controller !== keep) controller.abort(new DOMException("Judge cascade settled", "AbortError"));
    }
  };
  const stopped = (): JevAskResult => ({ ok: false, skipped: deadline.signal.reason?.name === "TimeoutError" ? "timeout" : "aborted" });

  const runFamily = async (family: JudgeFamily): Promise<JevAskResult | undefined> => {
    deadline.check();
    if (deadline.signal.aborted || epoch !== generation) return;
    const route = routeHealth[family];
    if (route.retryAt > deps.now() || route.retryAt && route.active) return;
    route.active++;
    const controller = new AbortController();
    active.add(controller);
    const familySignal = AbortSignal.any([deadline.signal, controller.signal]);
    const slugs = family === "kev" ? [KEV_SLUG] : knownSlugs().filter(slug => slug !== KEV_SLUG);
    let searched = family === "kev";
    let requestStarted: number | undefined;
    const failRoute = () => {
      route.failures++;
      route.retryAt = deps.now() + deps.openMs;
      if (families.every(family => routeHealth[family].retryAt > deps.now())) openBreaker("both judge routes unavailable");
      else if (breakerTrial === deadline.signal && breakerOpen) breakerOpenedAt = deps.now();
    };
    const onAbort = () => {
      // Use the request's age at abort, not its age when billing finally settles.
      if (epoch === generation && familySignal.reason?.name === "TimeoutError" && requestStarted !== undefined
        && performance.now() - requestStarted >= JEV_ROUTE_TIMEOUT_FLOOR_MS) {
        lastError = "judge route timeout";
        failRoute();
      }
    };
    familySignal.addEventListener("abort", onAbort, { once: true });
    try {
      for (let index = 0; ; index++) {
        deadline.check();
        if (familySignal.aborted || epoch !== generation) return;
        if (index >= slugs.length) {
          if (searched) break;
          searched = true;
          const found = await discoverForCaller(familySignal);
          if (familySignal.aborted || epoch !== generation) return;
          slugs.push(...found.filter(slug => !slugs.includes(slug)).slice(0, 4));
          if (index >= slugs.length) break;
        }
        const slug = slugs[index];
        try {
          const response = await postDecisions(slug, state, questions, key, familySignal, deadline, accounting, inputTokens,
            { onDispatch: () => { requestStarted = performance.now(); }, onFailed });
          if (familySignal.aborted || epoch !== generation) return;
          cancelOther(controller);
          if (breakerTrial === deadline.signal) breakerOpen = false;
          route.retryAt = 0; route.failures = 0;
          if (family === "jev") stickySlug = slug;
          // The decisions route names the dated model it served. Report that
          // model (not only the alias) so health, /used and cost evidence show
          // exactly which Jev release answered; keep it as the next fallback.
          const served = family === "jev" ? response.model : undefined;
          if (served) resolvedSlug = served;
          lastError = "";
          const tokens = response.inputTokens ?? inputTokens;
          cacheSet(cacheKey(slug, state, questions), { answers: response.answers, inputTokens: tokens, model: served ?? slug });
          return { ok: true, answers: response.answers, usage: { model: served ?? slug, inputTokens: tokens,
            costUsd: response.costUsd, costSource: response.costSource, billingReceiptId: response.billingReceiptId,
            ms: deps.now() - started, cached: false } };
        } catch (error) {
          deadline.check();
          if (familySignal.aborted || epoch !== generation) return;
          const status = (error as { status?: number } | undefined)?.status;
          // No provider echo, network exception text or input in health state.
          lastError = status ? `decisions ${status}` : "judge transport or response failure";
          if (isModelRejection(status, error instanceof Error ? error.message : "")) {
            if (slug === stickySlug) stickySlug = undefined;
            continue;
          }
          // Shared account/request failures cannot be repaired by another model.
          if (status === 400 || status === 401 || status === 402 || status === 403 || status === 413 || status === 422) {
            openBreaker(lastError);
            cancelOther(controller);
            return { ok: false, skipped: "unavailable" };
          }
          break; // transport, 429, 5xx or malformed answer: other family
        } finally { requestStarted = undefined; }
      }
      failRoute();
    } finally {
      familySignal.removeEventListener("abort", onAbort);
      active.delete(controller);
      if (epoch === generation) route.active = Math.max(0, route.active - 1);
    }
  };

  const [primary, fallback] = eligible;
  const hedge = Promise.withResolvers<undefined>();
  if (fallback) deadline.scheduleHedge(() => hedge.resolve(undefined));
  const first = runFamily(primary);
  try {
    if (fallback) {
      const initial = await Promise.race([first.then(result => ({ result })), hedge.promise]);
      if (initial?.result) return initial.result;
      if (deadline.signal.aborted || epoch !== generation) {
        // The waiters can leave now; keep the physical identity until settlement.
        await first;
        return stopped();
      }
      deadline.scheduleHedge();
      const second = runFamily(fallback);
      // A route failure is not final while the other family can still answer.
      const settled = await Promise.race([first.then(result => ({ result, other: second })), second.then(result => ({ result, other: first }))]);
      const result = settled.result ?? await settled.other;
      if (result) return result;
    } else {
      const result = await first;
      if (result) return result;
    }
    return deadline.signal.aborted || epoch !== generation ? stopped() : { ok: false, skipped: "unavailable" };
  } finally {
    cancelOther();
  }
}

/** Guard helper: skip judgments the input cannot support. Exported for tests. */
export function tooShort(text: unknown, minChars: number): boolean {
  return typeof text !== "string" || text.trim().length < minChars;
}

// One Jev client per process, not one per module copy. The extension loader
// evaluates this module once for each of the ~12 extensions that ask Jev
// (moduleCache: false), so each copy kept its own breaker, 30-minute answer
// cache, in-flight dedupe and second-opinion budget: an open breaker did not
// stop the other copies, identical questions were paid for twice and the
// second-opinion burst was multiplied by the number of copies. The first copy
// loaded owns the state; every copy's exports delegate to it.
const shared: {
  configure: typeof configureJevClientLocal; reset: typeof resetJevClientLocal; health: typeof jevHealthLocal;
  cascade: typeof jevCascadeSlugsLocal; ask: typeof askJevLocal;
} = ((globalThis as any)[Symbol.for("yunus-pi.jev-client.v1")] ??= {
  configure: configureJevClientLocal, reset: resetJevClientLocal, health: jevHealthLocal, cascade: jevCascadeSlugsLocal, ask: askJevLocal,
});

/** Test seam: inject fetch/clock/timers and shrink the breaker window. */
export function configureJevClient(partial: Partial<Deps>): void { shared.configure(partial); }
/** Test seam: reset every module singleton. */
export function resetJevClient(): void { shared.reset(); }
export function jevHealth(): ReturnType<typeof jevHealthLocal> { return shared.health(); }
export function askJev(...args: Parameters<typeof askJevLocal>): Promise<JevAskResult> { return shared.ask(...args); }
