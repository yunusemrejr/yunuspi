import { openRouterKey, jevEnabled, JEV_MODELS_URL, JEV_LATEST_VERSIONED, KEV_SLUG, FIRST_MODEL, DREX_MODEL, LIQUID_MODEL, RAVEN_MODEL } from "./jev-client.ts";
import { forbiddenPaidRoute } from "./vendor-policy.ts";
import type { PaidVendorSetting } from "./team.ts";

export interface DecisionModelOption {
  value: string;
  label: string;
  description: string;
  badge?: string;
  pricePerM?: number;
  contextWindow?: number;
  category: "builtin" | "recommended" | "openrouter" | "control";
}

export interface DecisionCatalogOptions {
  paidVendors?: PaidVendorSetting;
  registry?: { getAvailable(): readonly unknown[] };
  now?: number;
}

// Only models with a dedicated decisions-API implementation are candidates;
// the ordinary chat catalog and structured-output support do not establish that contract.
const TYPED_MODELS = [
  { value: "jev", id: JEV_LATEST_VERSIONED },
  { value: "kev", id: KEV_SLUG },
  { value: "pplx", id: FIRST_MODEL },
  { value: "drex", id: DREX_MODEL },
  { value: "liquid", id: LIQUID_MODEL },
  { value: "raven", id: RAVEN_MODEL },
] as const;

/** Confirm the known decisions-API routes against the public catalog, without credentials. */
export async function loadAvailableTypedDecisionModels(): Promise<{ value: string; id: string }[]> {
  if (!jevEnabled()) return [];
  try {
    const response = await fetch(JEV_MODELS_URL, { redirect: "error", signal: AbortSignal.timeout(4000) });
    if (!response.ok) return [];
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !Array.isArray((body as { data?: unknown }).data)) return [];
    const ids = new Set((body as { data: unknown[] }).data.flatMap(row => {
      if (!row || typeof row !== "object") return [];
      const model = row as RawModel;
      const ended = (date: unknown) => typeof date === "string" && Number.isFinite(Date.parse(date)) && Date.parse(date) <= Date.now();
      return typeof model.id === "string" && Array.isArray(model.architecture?.output_modalities) && model.architecture.output_modalities.includes("decisions") && model.deprecated !== true && !ended(model.expiration_date) && !ended(model.deprecation?.deprecation_date) ? [model.id] : [];
    }));
    return TYPED_MODELS.filter(model => ids.has(model.id)).map(model => ({ ...model }));
  } catch { return []; }
}

const BUILTINS: DecisionModelOption[] = [
  { value: "auto", label: "Auto", description: "Choose an available low-cost model", category: "builtin" },
  { value: "jev", label: "Jev (typesafe/jev-1.16)", description: "Typed judge · ~$0.042/M", category: "builtin" },
  { value: "kev", label: "Kev (jaredpalmer/kev-4b)", description: "Typed judge · fast", category: "builtin" },
  { value: "raven", label: "Raven 1", description: "Trajectory judge · $0.00075/request plus input", category: "builtin" },
  { value: "drex", label: "Drex Max v2", description: "Typed judge · $0.06/M · 262k context", category: "builtin" },
  { value: "liquid", label: "Liquid D1.3 Ultra", description: "Typed judge · $0.042/M · 65k context", category: "builtin" },
  { value: "pplx", label: "Perplexity Decider (perplexity/pplx-decider-v1.2)", description: "Typed judge · ~$0.02/M · ultra-fast", category: "builtin" },
];

type RawModel = {
  id?: unknown; name?: unknown; provider?: unknown; context_length?: unknown; contextWindow?: unknown;
  created?: unknown; expiration_date?: unknown; deprecated?: unknown;
  deprecation?: { deprecation_date?: unknown };
  architecture?: { output_modalities?: unknown; input_modalities?: unknown; modality?: unknown };
  reasoning?: { mandatory?: unknown }; supported_parameters?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown; request?: unknown };
  cost?: { input?: unknown; output?: unknown };
};
const number = (value: unknown): number => typeof value === "number" || typeof value === "string" ? Number(value) : NaN;

/** Rank catalog entries deterministically using the supplied clock, prices and metadata. */
export function rankOpenRouterDecisionModels(rawModels: readonly unknown[], opts: DecisionCatalogOptions = {}): DecisionModelOption[] {
  const now = opts.now ?? Date.now();
  const ranked: { option: DecisionModelOption; callCost: number; power: number }[] = [];
  const seen = new Set<string>();
  for (const raw of rawModels) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as RawModel;
    if (typeof m.id !== "string" || (m.provider !== undefined && m.provider !== "openrouter")) continue;
    const id = m.id.replace(/^openrouter\//, "");
    if (!/^[^\s/]+\/[^\s]+$/.test(id)) continue;
    const route = `openrouter/${id}`;
    if (seen.has(route) || (opts.paidVendors !== "allow" && forbiddenPaidRoute(route))) continue;
    const name = typeof m.name === "string" ? m.name : id;
    const text = `${id} ${name}`.toLowerCase();
    const ended = (date: unknown) => typeof date === "string" && Number.isFinite(Date.parse(date)) && Date.parse(date) <= now;
    if (m.deprecated === true || ended(m.expiration_date) || ended(m.deprecation?.deprecation_date)
      || m.reasoning?.mandatory === true || /:(?:extended|thinking)(?:\b|$)|(?:^|[\s/_.:-])(?:image|audio|music|lyria|video|speech|tts|whisper|transcribe|flux|imagen|veo|sora|sdxl|midjourney|ocr|embedding|moderation|guard|nano)(?:[\s/_.:-]|$)|(?:^|[^\d])(?:[1-6](?:\.\d+)?)[bB](?:\b|[-_:])/i.test(text)) continue;
    const outputs = m.architecture?.output_modalities;
    if (Array.isArray(outputs) && (!outputs.includes("text") || outputs.some(o => o === "audio" || o === "image" || o === "video"))) continue;
    if (typeof m.architecture?.modality === "string" && !/->\s*text(?:\b|$)/i.test(m.architecture.modality)) continue;
    const context = number(m.context_length ?? m.contextWindow);
    if (!Number.isFinite(context) || context < 16000) continue;
    const prompt = m.pricing ? number(m.pricing.prompt) : number(m.cost?.input) / 1_000_000;
    const completion = m.pricing ? number(m.pricing.completion) : number(m.cost?.output) / 1_000_000;
    const request = m.pricing?.request === undefined ? 0 : number(m.pricing.request);
    if (![prompt, completion, request].every(n => Number.isFinite(n) && n >= 0)) continue;
    const callCost = request + 1200 * prompt + 160 * completion;
    const pricePerM = callCost / 1360 * 1_000_000;
    const structured = Array.isArray(m.supported_parameters) && m.supported_parameters.some(x => x === "response_format" || x === "structured_outputs");
    const family = /(?:deepseek|qwen|llama|mistral|gemma|glm|zhipu|minimax|nova|phi|gpt-oss)/i.test(text);
    const created = number(m.created);
    const age = Number.isFinite(created) ? Math.max(0, now / 1000 - created) : Infinity;
    const power = (family ? 2 : 0) + (structured ? 1 : 0) + (context >= 64000 ? 1 : 0) + (context >= 128000 ? 1 : 0) + (age < 365 * 86400 ? 1 : 0);
    const qualified = power >= 2;
    seen.add(route);
    const priceLabel = pricePerM === 0 ? "Free" : `~$${pricePerM.toFixed(pricePerM < 0.01 ? 4 : 2)}/M`;
    const desc = `${priceLabel} · ${Math.round(context / 1000)}k context${structured ? " · JSON" : ""}`;
    ranked.push({ callCost, power, option: { value: route, label: name, description: desc, pricePerM, contextWindow: context, category: qualified ? "recommended" : "openrouter" } });
  }
  ranked.sort((a, b) => Number(b.option.category === "recommended") - Number(a.option.category === "recommended") || a.callCost - b.callCost || b.power - a.power || a.option.value.localeCompare(b.option.value));
  return ranked.map(({ option }) => option);
}

let cache: { at: number; models: unknown[] } | undefined;
let pending: Promise<unknown[]> | undefined;
async function liveCatalog(): Promise<unknown[]> {
  if (cache && Date.now() - cache.at < 600_000) return cache.models;
  if (pending) return pending;
  pending = (async () => {
    const key = openRouterKey();
    const response = await fetch("https://openrouter.ai/api/v1/models", { redirect: "error", signal: AbortSignal.timeout(4000), headers: key ? { Authorization: `Bearer ${key}` } : {} });
    if (!response.ok) throw new Error(`OpenRouter catalog HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !Array.isArray((body as { data?: unknown }).data)) throw new Error("Invalid OpenRouter catalog");
    const models = (body as { data: unknown[] }).data;
    cache = { at: Date.now(), models };
    return models;
  })();
  try { return await pending; } finally { pending = undefined; }
}

/** Live options, falling back to available registry models if the catalog cannot be read. */
export async function loadLiveDecisionModelOptions(opts: DecisionCatalogOptions = {}): Promise<DecisionModelOption[]> {
  let available: readonly unknown[] = [];
  try { available = opts.registry?.getAvailable() ?? []; } catch { /* no configured models */ }
  const hasOpenRouter = available.some(raw => (raw as RawModel)?.provider === "openrouter");
  let models: readonly unknown[] = [];
  if (hasOpenRouter) {
    try { models = process.env.PI_OFFLINE === "1" ? available : await liveCatalog(); }
    catch { models = available; }
  }
  const configured = available.flatMap(raw => {
    const m = raw as RawModel;
    if (!m || typeof m.provider !== "string" || typeof m.id !== "string" || m.provider === "openrouter") return [];
    const value = `${m.provider}/${m.id}`;
    if (opts.paidVendors !== "allow" && forbiddenPaidRoute(value, { subscription: m.provider === "github-copilot" })) return [];
    return [{ value, label: value, description: "Configured model", category: "recommended" as const }];
  });
  const registered = new Set(available.flatMap(raw => {
    const m = raw as RawModel;
    return m?.provider === "openrouter" && typeof m.id === "string" ? [`openrouter/${m.id}`] : [];
  }));
  return [...BUILTINS.map(option => ({ ...option })), ...configured, ...rankOpenRouterDecisionModels(models, opts).filter(option => registered.has(option.value)),
    { value: "off", label: "Off", description: "Disable effort decisions", category: "control" }];
}
