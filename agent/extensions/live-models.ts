import { acquireCatalogCacheLock } from "./lib/catalog-cache-lock.ts";
import { MODEL_FACTS, antLingCost, antLingRetired, currentModelFacts, directDeepseekCost, knownModelFacts } from "./lib/model-facts.ts";
import {
	DIRECTORY_TTL_MS, DIRECTORY_URL, catalogRowFacts, directoryCovers, directoryFacts, directoryProvider, distillDirectory, parseDirectory,
	scopedDirectory, type DirectoryFacts, type ModelDirectory, type ProviderAddress,
} from "./lib/model-directory.ts";
import {boundedContextLimit,normalizeModelLimits} from "./lib/context-limits.ts";
import { localModelsHandler, registerLocalModels, type LocalModelsSetting } from "./lib/local-models.ts";
import { streamOllamaChat } from "./lib/ollama-chat.ts";
/**
 * Live Model Catalog — auto-lists provider models that the native pi.dev
 * catalog does not carry yet.
 *
 * WHY: the native catalog (models-store.json, refreshed from pi.dev) is a
 * curated snapshot. OpenRouter serves 396 models live vs 332 in the store,
 * orcarouter has NO native catalog at all (2 static models was the
 * regression), and together/friendli live lists grow on their own timeline.
 * runinfra is the same story (no pi.dev catalog; its /v1/models catalog is
 * the only source of truth for new models).
 * This extension fetches each provider's live API and merges it over the
 * native store, so new releases appear in /model without editing
 * models.json. It replaces the retired *-auto-models.ts extensions
 * (backups/provider-cleanup-20260831/) with one shared cache.
 *
 * Rules:
 * - Live metadata wins (cost/context/maxTokens/reasoning). Store overlay
 *   contributes only what live APIs cannot express: thinkingLevelMap and
 *   compat (wire formats differ per provider).
 * - Catalog cache TTL is CACHE_TTL_MS (6h). Router catalog TTL is
 *   ROUTER_CATALOG_TTL_MS (15m). `pi update --models` (force) bypasses. On failure the
 *   previous list is retained; offline startup serves the cache.
 * - Never persists to models-store.json (the native catalog owns that file).
 * - models.json provider-level `compat` is NOT folded into extension models
 *   by applyExtension, so it is merged here per model explicitly.
 * - OpenRouter live-only models (no pi.dev store entry yet) derive their
 *   thinkingLevelMap from the live `reasoning.supported_efforts` metadata,
 *   so freshly shipped models expose minimal/xhigh (and max where offered)
 *   immediately instead of waiting for the pi.dev store to catch up.
 * - Every other provider in models.json that names a base URL and a wire API
 *   is asked for its own `/models` list, so a provider added with one model
 *   offers all of them. Discovery only adds: a model the user defined keeps
 *   that definition. Limits and prices the list leaves out come from the model
 *   directory (lib/model-directory.ts), refreshed once a day.
 * - Opt-in together reasoning experiments probe unknown model ids and
 *   cached by id; probes run without blocking catalog publication. Refresh
 *   cancellation stops them; HTTP failures remain unknown, not negative.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ProviderConfig,
	ProviderModelConfig,
} from "@yunuspi/coding-agent";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { SettingsManager } from "@yunuspi/coding-agent";
import { renameReplacing } from "@yunuspi/coding-agent/platform-fs";
import { getBuiltinProviders } from "@yunuspi/ai/providers/all";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "./lib/basics.ts";

const AGENT_DIR: string =
	process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const MODELS_JSON = join(AGENT_DIR, "models.json");
const CACHE_FILE = join(AGENT_DIR, "live-model-catalog.json");
const DIRECTORY_FILE = join(AGENT_DIR, "model-directory.json");
const DIRECTORY_TIMEOUT_MS = 12_000;
const DISCOVERY_TIMEOUT_MS = 8_000;
/** Wire APIs whose hosts conventionally serve a model list. */
const DISCOVERABLE_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const ROUTER_CATALOG_TTL_MS = 15 * 60 * 1000; // cheaper than stale capability/price guesses
const FETCH_TIMEOUT_MS = 25_000;
const PROBE_CONCURRENCY = 6;
const MODEL_TIMEOUT_MS = 25_000;

/** Wire fallbacks when models.json is unreadable; models.json is canonical. */
const DEFAULT_BASE_URLS: Record<string, string> = {
	openrouter: "https://openrouter.ai/api/v1",
	orcarouter: "https://api.orcarouter.ai/v1",
	together: "https://api.together.xyz/v1",
	friendli: "https://api.friendli.ai/serverless/v1",
	cerebras: "https://api.cerebras.ai/v1",
	deepseek: "https://api.deepseek.com/v1",
	longcat: "https://api.longcat.chat/openai/v1",
	"ant-ling": "https://api.ant-ling.com/v1",
	runinfra: "https://api.runinfra.ai/v1",
	meta: "https://api.meta.ai/v1",
};

/** Non-default wire APIs when models.json does not name one. */
const DEFAULT_APIS: Record<string, string> = {
	meta: "openai-responses",
};

type ModelsJson = { providers?: Record<string, { api?: string; baseUrl?: string; compat?: Record<string, unknown> }> };
let modelsJsonMemo: { path: string; mtimeMs: number; ctimeMs: number; mode: number; size: number; value: ModelsJson } | undefined;
export function readModelsJson(path: string): ModelsJson {
	try {
		const { mtimeMs, ctimeMs, mode, size } = statSync(path);
		if (modelsJsonMemo?.path === path && modelsJsonMemo.mtimeMs === mtimeMs && modelsJsonMemo.ctimeMs === ctimeMs && modelsJsonMemo.mode === mode && modelsJsonMemo.size === size) return modelsJsonMemo.value;
		const value = JSON.parse(readFileSync(path, "utf-8")) as ModelsJson;
		modelsJsonMemo = { path, mtimeMs, ctimeMs, mode, size, value };
		return value;
	} catch {
		modelsJsonMemo = undefined;
		throw new Error("Unable to read models.json");
	}
}

/**
 * api/baseUrl for the composed provider.
 * WHY: applyExtension requires per-model api/baseUrl when the extension
 * registers custom models; without it, providers whose native store entry
 * is empty (orcarouter/friendli have no pi.dev catalog) throw on publish
 * and pi-ai treats the refresh as "no models".
 */
function wireFor(providerId: string): { api: string; baseUrl: string } {
	try {
		const json = readModelsJson(MODELS_JSON);
		const p = json.providers?.[providerId];
		return {
			api: p?.api ?? DEFAULT_APIS[providerId] ?? "openai-completions",
			baseUrl: p?.baseUrl ?? DEFAULT_BASE_URLS[providerId] ?? "",
		};
	} catch {
		return {
			api: DEFAULT_APIS[providerId] ?? "openai-completions",
			baseUrl: DEFAULT_BASE_URLS[providerId] ?? "",
		};
	}
}

type LiveCatalogModel = { liveImageInput?: boolean; liveFields?: string[] } & Omit<ProviderModelConfig, "cost"> & { cost: ProviderModelConfig["cost"] & { missing?: string[]; knownFree?: boolean }; outputLimitEstimated?: boolean };
type RefreshModelContext = Parameters<
	NonNullable<ProviderConfig["refreshModels"]>
>[0];

// ── Cache ──────────────────────────────────────────────────────────────

interface CacheEntry {
	ts: number;
	models: LiveCatalogModel[];
	/** Raw catalog definitions; current provider config is applied only at publication. */
	rawCompat?: true;
	/** together reasoning probes: id -> { r: reasoning, ts } */
	probes?: Record<string, { r: boolean; ts: number }>;
	/** Vendor-listed ids withheld from publication, with short reasons (paused, deprecated, wrong modality). */
	unavailable?: Record<string, string>;
}

/** Vendor-listed ids withheld from publication, with short reasons. */
type UnavailableMap = Record<string, string>;
function noteUnavailable(into: Map<string, string> | undefined, id: string, reason: string): void {
	if (!into || !id || into.size >= 512) return;
	if (!into.has(id)) into.set(id, reason);
}
function unavailableRecord(into: Map<string, string>): UnavailableMap | undefined {
	return into.size ? Object.fromEntries(into) : undefined;
}

interface CacheFile {
	version: 1;
	providers: Record<string, CacheEntry>;
}

let cacheWriteChain: Promise<void> = Promise.resolve();


function tokenLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function modelRows<T extends { id: string }>(value: unknown): T[] {
	if (!Array.isArray(value)) throw new Error("Catalog models must be an array");
	return value.filter(
		(row) =>
			isRecord(row) &&
			typeof row.id === "string" &&
			row.id.trim() &&
			["supported_parameters", "input_modalities", "output_modalities"].every(key =>
                row[key] == null || Array.isArray(row[key]) && row[key].every(v => typeof v === "string") ||
                key === "supported_parameters" && isRecord(row[key])) &&
            ["pricing", "architecture", "top_provider", "limits", "capabilities"].every(key => row[key] == null || isRecord(row[key])) &&
            [row.architecture?.input_modalities, row.architecture?.output_modalities, row.reasoning?.supported_efforts].every(value =>
                value == null || Array.isArray(value) && value.every(v => typeof v === "string")) &&
            (row.reasoning == null || typeof row.reasoning === "boolean" || isRecord(row.reasoning)) &&
            (row.reasoning_options == null || Array.isArray(row.reasoning_options) && row.reasoning_options.every(option =>
                isRecord(option) && typeof option.type === "string" && (option.values == null || Array.isArray(option.values) && option.values.every(v => typeof v === "string")))) &&
			!/[\u0000-\u001f\u007f-\u009f]/u.test(row.id) &&
			[
				"context_length",
				"context_window",
				"max_completion_tokens",
				"max_output_tokens",
			].every((key) => row[key] == null || tokenLimit(row[key])),
	) as T[];
}
function validModels(value: unknown): LiveCatalogModel[] {
	if (!Array.isArray(value)) return [];
	const models = value.filter(
		(m): m is LiveCatalogModel =>
			isRecord(m) &&
			typeof m.id === "string" &&
			m.id.trim().length > 0 &&
			!/[\u0000-\u001f\u007f-\u009f]/u.test(m.id) &&
			typeof m.name === "string" &&
			typeof m.reasoning === "boolean" &&
			Array.isArray(m.input) &&
			m.input.length > 0 &&
			m.input.every((x) => typeof x === "string") &&
			tokenLimit(m.contextWindow) &&
			tokenLimit(m.maxTokens) &&
			m.maxTokens <= m.contextWindow &&
			isRecord(m.cost) &&
			["input", "output", "cacheRead", "cacheWrite"].every((key) => {
				const cost = (m.cost as Record<string, unknown>)[key];
				return typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
			}),
	);
	const ids = new Set<string>();
	return models.filter(model => {
		if (ids.has(model.id)) return false;
		ids.add(model.id);
		return true;
	});
}
function readCacheFile(): CacheFile {
	const cache: CacheFile = { version: 1, providers: {} };
	try {
		const parsed = JSON.parse(readFileSync(CACHE_FILE, "utf-8"));
		if (parsed?.version !== 1 || !isRecord(parsed.providers)) return cache;
		for (const [id, entry] of Object.entries(parsed.providers)) {
			if (!isRecord(entry)) continue;
			const models = validModels(entry.models);
			if (!models.length) continue;
			const ts =
				entry.rawCompat === true &&
				typeof entry.ts === "number" &&
				Number.isFinite(entry.ts) &&
				entry.ts >= 0 &&
				entry.ts <= Date.now()
					? entry.ts
					: 0;
			const probes = isRecord(entry.probes)
				? (Object.fromEntries(
						Object.entries(entry.probes).filter(
							([, p]) =>
								isRecord(p) &&
								typeof p.r === "boolean" &&
								typeof p.ts === "number" &&
								Number.isFinite(p.ts) &&
								p.ts >= 0 &&
								p.ts <= Date.now(),
						),
					) as CacheEntry["probes"])
				: undefined;
			const unavailable = isRecord(entry.unavailable)
				? (Object.fromEntries(
						Object.entries(entry.unavailable)
							.filter(
								([key, reason]) =>
									typeof key === "string" &&
									key.length > 0 &&
									key.length <= 256 &&
									typeof reason === "string" &&
									reason.length > 0,
							)
							.slice(0, 512),
					) as Record<string, string>)
				: undefined;
			Object.defineProperty(cache.providers, id, {
				value: {
					ts,
					models,
					...(entry.rawCompat === true ? { rawCompat: true } : {}),
					...(probes ? { probes } : {}),
					...(unavailable && Object.keys(unavailable).length ? { unavailable } : {}),
				},
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	} catch {
		// missing/corrupt cache = empty
	}
	return cache;
}

// Each provider's refresh loads the catalog; with dozens of providers the
// parse-and-validate pass repeated for every one of them (over a second of
// startup CPU). The parsed result is reused until the file changes: writes
// always replace the file, so inode, size and mtime change with them.
let cacheMemo: { key: string; providers: CacheFile["providers"] } | undefined;
function loadCache(): CacheFile {
	let key = "";
	try {
		const info = statSync(CACHE_FILE);
		key = `${info.ino}:${info.size}:${info.mtimeMs}`;
	} catch {
		// missing = empty, never memoized
	}
	if (key && cacheMemo?.key === key) return { version: 1, providers: copyProviders(cacheMemo.providers) };
	const cache = readCacheFile();
	if (key) cacheMemo = { key, providers: copyProviders(cache.providers) };
	return cache;
}
function copyProviders(providers: CacheFile["providers"]): CacheFile["providers"] {
	const copy: CacheFile["providers"] = {};
	for (const id of Object.keys(providers)) {
		Object.defineProperty(copy, id, { value: providers[id], enumerable: true, writable: true, configurable: true });
	}
	return copy;
}

/** Serialized writes: refresh phases for different providers can overlap. */
function saveCache(
	entry: CacheEntry | ((current: CacheEntry | undefined) => CacheEntry | undefined),
	providerId: string,
	signal?: AbortSignal,
): Promise<void> {
	const write = cacheWriteChain.then(async () => {
		if (signal?.aborted) return;
		const release = await acquireCatalogCacheLock(CACHE_FILE, signal);
		const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
		try {
			if (signal?.aborted) return;
			const cache = loadCache();
			const current = cache.providers[providerId];
			let next = typeof entry === "function" ? entry(current) : entry;
			if (!next) return;
			// A late refresh cannot replace newer catalog/probe evidence. Timestamp
			// is request-start time, so slow older requests cannot become newest.
			const probes = mergeProbes(current?.probes, next.probes ?? {});
			if (current && current.ts > next.ts) next = current;
			cache.providers[providerId] = { ...next, ...(Object.keys(probes).length ? { probes } : {}) };
			writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
			renameReplacing(tmp, CACHE_FILE);
		} finally {
			try { rmSync(tmp, { force: true }); } finally { release(); }
		}
	});
	// Report this write's failure to its caller without poisoning later writes.
	cacheWriteChain = write.catch(() => {});
	return write;
}

function mergeProbes(
	existing: Record<string, { r: boolean; ts: number }> | undefined,
	results: Record<string, { r: boolean; ts: number }>,
): Record<string, { r: boolean; ts: number }> {
	const merged = { ...existing };
	for (const [id, result] of Object.entries(results)) {
		if (!merged[id] || result.ts >= merged[id].ts) merged[id] = result;
	}
	return merged;
}

/** Native catalog overlay (pi.dev, models-store.json) keyed by id. */
// The store is ~1.4 MB and publishing a catalog asks for it several times per start-up; parse it once per file revision.
let storeFileMemo: { signature: string; store: Record<string, { models?: LiveCatalogModel[] }> } | undefined;
function storeModels(providerId: string): Map<string, LiveCatalogModel> {
	try {
		const file = join(AGENT_DIR, "models-store.json");
		const info = statSync(file);
		const signature = `${info.ino}:${info.size}:${info.mtimeMs}`;
		if (storeFileMemo?.signature !== signature)
			storeFileMemo = { signature, store: JSON.parse(readFileSync(file, "utf-8")) };
		const rows = storeFileMemo.store[providerId]?.models;
		const models = validModels(Array.isArray(rows) ? structuredClone(rows) : rows);
		return new Map(models.map((m) => [m.id, m]));
	} catch {
		return new Map();
	}
}

/** models.json provider-level compat (applyExtension does not fold it in). */
function providerJsonCompat(providerId: string): Record<string, unknown> {
	try {
		const json = readModelsJson(MODELS_JSON);
		return json.providers?.[providerId]?.compat ?? {};
	} catch {
		return {};
	}
}

/** Deep-merge the few nested compat keys, mirroring provider-composer. */
function mergeCompat(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base, ...override };
	for (const key of [
		"openRouterRouting",
		"vercelGatewayRouting",
		"chatTemplateKwargs",
		"chatTemplateArgs",
	]) {
		const b = base[key];
		const o = override[key];
		if (
			(typeof b === "object" && b !== null) ||
			(typeof o === "object" && o !== null)
		) {
			merged[key] = { ...(b as object), ...(o as object) };
		}
	}
	return merged;
}

// ── Shared helpers ─────────────────────────────────────────────────────

function toPerMillion(v: string | undefined): number {
	const n = Number(v ?? "0") * 1_000_000;
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

function clampMaxTokens(ctx: number, maxTokens: number): number {
	// Catalog facts are not session budgets. Unknown/invalid facts cannot be cached.
	return tokenLimit(ctx) && tokenLimit(maxTokens)
		? Math.min(ctx, maxTokens)
		: Number.NaN;
}

function modalitiesToInput(mods: string[] | undefined): ("text" | "image")[] {
	return (mods ?? []).some((m) => m === "image" || m === "video")
		? ["text", "image"]
		: ["text"];
}

/** An advertised enum is authoritative; absent metadata keeps router defaults. */
function openrouterEffortMap(
    supportedEfforts: string[] | undefined,
    mandatory?: boolean,
): Record<string, string | null> {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
    const has = (level: string) => supportedEfforts?.includes(level) ?? false;
    return {
        off: mandatory !== true && (mandatory === false || has("none")) ? "none" : null,
        ...Object.fromEntries(levels.map(level => [level,
            (supportedEfforts ? has(level) : ["low", "medium", "high"].includes(level)) ? level : null])),
    };
}

async function fetchJson(
	url: string,
	signal: AbortSignal | undefined,
	init?: RequestInit,
): Promise<unknown> {
	const sig = signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const res = await fetch(url, {
		...init,
		redirect: "error",
		signal: AbortSignal.any([sig, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	if (!res.ok) throw new Error(`${res.status} ${url}`);
	return res.json();
}

function postJson(
	url: string,
	body: Record<string, unknown>,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<Response> {
	return fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal: AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
	});
}

// ── OpenRouter ─────────────────────────────────────────────────────────

interface OpenRouterLiveModel {
	id: string;
	/** Official API: Unix seconds when added to this catalog, not released. */
	created?: number;
	name?: string;
	context_length?: number;
	architecture?: { input_modalities?: string[]; output_modalities?: string[] };
	pricing?: Record<string, string>;
	top_provider?: { context_length?: number; max_completion_tokens?: number };
	supported_parameters?: string[];
	reasoning?: {
		mandatory?: boolean;
		default_enabled?: boolean;
		supported_efforts?: string[];
	};
	expiration_date?: string;
	deprecation?: { deprecation_date?: string };
}

function openRouterCost(
	pricing: OpenRouterLiveModel["pricing"],
	fallback: LiveCatalogModel["cost"] | undefined,
): LiveCatalogModel["cost"] {
	if ((!pricing || Object.keys(pricing).length === 0) && fallback) return { ...fallback };
	const cost: LiveCatalogModel["cost"] = {
		...(fallback ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
	};
	const missing = new Set(fallback?.missing ?? (fallback ? [] : ["input", "output"]));
	const has = (key: string) => pricing !== undefined && Object.prototype.hasOwnProperty.call(pricing, key);
	const apply = (key: string, target: "input" | "output" | "cacheRead" | "cacheWrite", missingKey?: "input" | "output") => {
		if (!has(key)) return false;
		const raw = pricing?.[key];
		const valid = raw !== undefined && raw !== null && raw !== "" && Number.isFinite(Number(raw)) && Number(raw) >= 0;
		cost[target] = valid ? toPerMillion(raw) : 0;
		if (missingKey) {
			if (valid) missing.delete(missingKey);
			else missing.add(missingKey);
		}
		return valid;
	};
	if (apply("prompt", "input", "input")) {
		cost.cacheRead = cost.input;
		cost.cacheWrite = cost.input;
	}
	apply("completion", "output", "output");
	apply("input_cache_read", "cacheRead");
	apply("input_cache_write", "cacheWrite");
	cost.missing = [...missing];
	cost.knownFree = !missing.has("input") && !missing.has("output") && cost.input === 0 && cost.output === 0;
	return cost;
}

function mapOpenRouterModel(m: OpenRouterLiveModel, fallback?: LiveCatalogModel): LiveCatalogModel {
	const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : Object.keys(m.supported_parameters ?? {}).filter(key => m.supported_parameters[key] === true);
	const liveReasoning =
		params.includes("reasoning") ||
		(m.reasoning?.mandatory ?? false) ||
		(m.reasoning?.default_enabled ?? false);
	const reasoning = m.supported_parameters !== undefined || m.reasoning !== undefined
		? liveReasoning
		: fallback?.reasoning ?? liveReasoning;
	const liveContext = boundedContextLimit(m.top_provider?.context_length, m.context_length);
	const ctx = liveContext ?? fallback?.contextWindow ?? 128_000;
	const maxTokens = clampMaxTokens(
		ctx,
		m.top_provider?.max_completion_tokens ?? fallback?.maxTokens ?? Math.min(131_072, ctx),
	);
	return {
		id: m.id,
		name: m.name ?? fallback?.name ?? m.id,
		api: "openai-completions",
		reasoning,
		thinkingLevelMap: m.reasoning?.supported_efforts !== undefined || m.reasoning?.mandatory !== undefined
			? openrouterEffortMap(m.reasoning?.supported_efforts, m.reasoning?.mandatory)
			: fallback?.thinkingLevelMap ?? openrouterEffortMap(undefined),
		input: m.architecture?.input_modalities !== undefined
			? modalitiesToInput(m.architecture.input_modalities)
			: fallback?.input ?? ["text"],
		contextWindow: ctx,
		maxTokens,
		cost: openRouterCost(m.pricing, fallback?.cost),
	};
}

async function fetchOpenRouterLive(context: RefreshModelContext): Promise<{
	models: OpenRouterLiveModel[];
	effortsById: Map<string, string[] | undefined>;
	unavailable?: UnavailableMap;
}> {
	const raw = (await fetchJson(
		"https://openrouter.ai/api/v1/models",
		context.signal,
		{
			headers: { Authorization: `Bearer ${resolvedCatalogApiKey("openrouter", context) ?? ""}` },
		},
	)) as { data?: OpenRouterLiveModel[] };
	const now = Date.now();
	const dropped = new Map<string, string>();
	const models = modelRows<OpenRouterLiveModel>(raw.data).filter((m) => {
		if (m.expiration_date && Date.parse(m.expiration_date) <= now) {
			noteUnavailable(dropped, m.id, "expired");
			return false;
		}
		if (
			m.deprecation?.deprecation_date &&
			Date.parse(m.deprecation.deprecation_date) <= now
		) {
			noteUnavailable(dropped, m.id, "deprecated");
			return false;
		}
		const out = m.architecture?.output_modalities;
		if (out && !out.includes("text")) {
			noteUnavailable(dropped, m.id, "non-text output modality");
			return false;
		}
		return true;
	});
	const effortsById = new Map<string, string[] | undefined>(
		models.map((m) => [m.id, m.reasoning?.supported_efforts]),
	);
	return { models, effortsById, unavailable: unavailableRecord(dropped) };
}

async function refreshOpenRouter(
	context: RefreshModelContext,
): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const { models: live, effortsById, unavailable } = await fetchOpenRouterLive(context);
	const store = storeModels("openrouter");
	const projected = live.map((raw) => {
		const fromStore = store.get(raw.id);
		const m = mapOpenRouterModel(raw, fromStore);
		if (!fromStore) {
			// Live-only model: derive the effort map from OpenRouter's live
			// reasoning metadata (see openrouterEffortMap) instead of a fixed
			// low/medium/high-only default.
			return {
				...m,
				thinkingLevelMap: m.thinkingLevelMap ?? openrouterEffortMap(effortsById.get(m.id)),
				compat: { thinkingFormat: "openrouter" },
			};
		}
		return {
			...m,
			thinkingLevelMap: effortsById.get(m.id) !== undefined ? m.thinkingLevelMap : fromStore.thinkingLevelMap ?? m.thinkingLevelMap,
			compat: mergeCompat(
				{ thinkingFormat: "openrouter" },
				fromStore.compat ?? {},
			),
		};
	});
	// Synthetic aliases are absent from the API; retired concrete IDs must not return.
	const keepStoreOnly = [...store.values()].filter(
		(m) => m.id.startsWith("~") && !live.some((x) => x.id === m.id),
	);
	return { models: [...projected, ...keepStoreOnly], ...(unavailable ? { unavailable } : {}) };
}

// ── OrcaRouter ─────────────────────────────────────────────────────────

interface OrcaLiveModel {
	id: string;
	name?: string;
	context_length?: number;
	max_completion_tokens?: number;
	architecture?: { input_modalities?: string[] };
	pricing?: {
		prompt?: string;
		completion?: string;
		input_cache_read?: string;
		input_cache_write?: string;
		prompt_per_million?: string;
		completion_per_million?: string;
	};
}

interface OrcaCatalogEntry {
	model_name: string;
	display_name?: string;
	quota_type?: number;
	model_ratio?: number;
	completion_ratio?: number;
	cache_ratio?: number;
	context_length?: number;
	max_completion_tokens?: number;
	input_modalities?: string[];
	supported_parameters?: string[];
	/** Authoritative zero-cost flags from OrcaRouter's own pricing catalog. */
	is_free_tier?: boolean;
	model_price?: number;
	free_base_model?: string;
}

const ORCA_FALLBACK_KEY = process.env.ORCAROUTER_API_KEY ?? "";

const ORCA_FALLBACK_MODELS: LiveCatalogModel[] = [
	{
		id: "orcarouter/auto",
		name: "OrcaRouter Auto",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: 200_000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: {
			thinkingFormat: "openrouter",
			supportsDeveloperRole: false,
			sendSessionAffinityHeaders: true,
		},
	},
	{
		id: "orcarouter/fusion",
		name: "OrcaRouter Fusion",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: {
			thinkingFormat: "openrouter",
			supportsDeveloperRole: false,
			sendSessionAffinityHeaders: true,
		},
	},
];

function orcaCompat(reasoning: boolean): Record<string, unknown> {
	return {
		sendSessionAffinityHeaders: true,
		thinkingFormat: "openrouter",
		supportsDeveloperRole: false,
		...(reasoning ? { supportsReasoningEffort: true } : {}),
	};
}

function orcaThinkingLevels(): Record<string, string | null> {
	return {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: null,
	};
}

function mapOrcaModel(
	live: OrcaLiveModel,
	catalog: OrcaCatalogEntry | undefined,
	groupRatio: number,
): LiveCatalogModel {
	const ctx = live.context_length ?? catalog?.context_length ?? 200_000;
	const maxTokens = clampMaxTokens(
		ctx,
		live.max_completion_tokens ??
			catalog?.max_completion_tokens ??
			Math.min(8192, ctx),
	);
	const params = catalog?.supported_parameters ?? [];
	const reasoning = params.includes("reasoning");
	const input = modalitiesToInput(
		live.architecture?.input_modalities ?? catalog?.input_modalities,
	);
	// Live pricing is exact $/1M; fall back to ratio math verified against
	// the console: input = model_ratio * 2 * group ratio.
	const perM = (perMillion: string | undefined, perToken: string | undefined) =>
		perMillion !== undefined && perMillion !== ""
			? parseFloat(perMillion)
			: perToken !== undefined && perToken !== ""
				? parseFloat(perToken) * 1_000_000
				: 0;
	let cost: LiveCatalogModel["cost"];
	if (live.pricing?.prompt_per_million !== undefined || live.pricing?.prompt !== undefined) {
		cost = {
			input: perM(live.pricing.prompt_per_million, live.pricing.prompt),
			output: perM(live.pricing.completion_per_million, live.pricing.completion),
			missing: live.pricing.completion_per_million === undefined && live.pricing.completion === undefined ? ['output'] : [],
			cacheRead: live.pricing.input_cache_read !== undefined ? toPerMillion(live.pricing.input_cache_read) : perM(live.pricing.prompt_per_million, live.pricing.prompt) * (catalog?.cache_ratio ?? 1),
			cacheWrite: live.pricing.input_cache_write !== undefined ? toPerMillion(live.pricing.input_cache_write) : perM(live.pricing.prompt_per_million, live.pricing.prompt),
		};
	} else {
		const inputCost = (catalog?.model_ratio ?? 0) * 2 * groupRatio;
		cost = {
			input: inputCost,
			missing: catalog?.model_ratio === undefined ? ['input','output','cacheRead'] : [],
			output: inputCost * (catalog?.completion_ratio ?? 1),
			cacheRead: inputCost * (catalog?.cache_ratio ?? 1),
			cacheWrite: 0,
		};
	}
	return {
		id: live.id,
		name: live.name ?? catalog?.display_name ?? live.id,
		api: "openai-completions",
		reasoning,
		input,
		contextWindow: ctx,
		maxTokens,
		cost,
		...(reasoning
			? {
					thinkingLevelMap: orcaThinkingLevels(),
					compat: orcaCompat(true),
				}
			: { compat: orcaCompat(false) }),
	};
}

async function refreshOrcaRouter(
	context: RefreshModelContext,
): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const key = resolvedCatalogApiKey("orcarouter", context) || ORCA_FALLBACK_KEY;
	const raw = (await fetchJson(
		"https://api.orcarouter.ai/v1/models",
		context.signal,
		{ headers: { Authorization: `Bearer ${key}` } },
	)) as { data?: OrcaLiveModel[] };
	const live = modelRows<OrcaLiveModel>(raw.data);
	if (live.length === 0) {
		throw new Error("orcarouter live catalog is empty or invalid");
	}
	// Public pricing catalog: reasoning flags, ratios, display names.
	let catalogById = new Map<string, OrcaCatalogEntry>();
	let groupRatio = 1;
	try {
		const pricing = (await fetchJson(
			"https://www.orcarouter.ai/api/pricing",
			context.signal,
		)) as {
			data?: OrcaCatalogEntry[];
			effective_group_ratio?: number;
		};
		if (!Array.isArray(pricing.data)) throw new Error("Orca pricing catalog has no data array");
		catalogById = new Map(pricing.data.map((e) => [e.model_name, e]));
		groupRatio = pricing.effective_group_ratio ?? 1;
	} catch {
		// catalog is enrichment; live list alone remains valid
	}
	return { models: live.map((m) => mapOrcaModel(m, catalogById.get(m.id), groupRatio)) };
}

// ── Together ───────────────────────────────────────────────────────────

interface TogetherLiveModel {
	id: string;
	type?: string;
	display_name?: string;
	context_length?: number;
	max_completion_tokens?: number;
	pricing?: { input?: number; output?: number; cached_input?: number };
}

function togetherEffortMap(
	supportsMax: boolean,
): Record<string, string | null> {
	return {
		off: null,
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "high",
		max: supportsMax ? "max" : "high",
	};
}

/** One tiny completion; reasoning_content presence is the capability signal. */
async function probeTogether(
	id: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<boolean> {
	const res = await postJson(
		"https://api.together.xyz/v1/chat/completions",
		{
			model: id,
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 16,
			reasoning: { enabled: true },
			reasoning_effort: "medium",
		},
		{ Authorization: `Bearer ${apiKey}` },
		signal,
	);
	if (!res.ok) throw new Error(`Together reasoning probe HTTP ${res.status}`);
	const data = (await res.json()) as {
		choices?: { message?: { content?: string; reasoning_content?: string } }[];
	};
	const message = data?.choices?.[0]?.message;
	if (!message || (typeof message.content !== "string" && typeof message.reasoning_content !== "string"))
		throw new Error("Together reasoning probe returned no usable message");
	return typeof message.reasoning_content === "string" && message.reasoning_content.length > 0;
}

/**
 * Fire-and-forget probes for never-probed ids. Concurrency-bounded; per-id
 * results merge into the cache (a partial probe pass must never clobber a
 * good earlier cache — a 429 storm once did).
 */
function scheduleTogetherProbes(
	ids: string[],
	apiKey: string,
	probes: Record<string, { r: boolean; ts: number }>,
	signal: AbortSignal,
): void {
	// Capability experiments can bill tokens; normal catalog refresh must never infer.
	if (process.env.PI_MODEL_CAPABILITY_PROBES !== "1" || signal.aborted) return;
	const pending = [...new Set(ids)]
		.filter((id) => !probes[id] || Date.now() - probes[id].ts >= CACHE_TTL_MS)
		.slice(0, PROBE_CONCURRENCY);
	if (pending.length === 0) return;
	void (async () => {
		const results: Record<string, { r: boolean; ts: number }> = {};
		let cursor = 0;
		const worker = async () => {
			while (!signal.aborted) {
				const i = cursor++;
				if (i >= pending.length) return;
				const id = pending[i];
				try {
					const r = await probeTogether(id, apiKey, signal);
					if (!signal.aborted) results[id] = { r, ts: Date.now() };
				} catch {
					// probe failure only means "unknown for now" — no entry
				}
			}
		};
		await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, () => worker()));
		if (!signal.aborted && Object.keys(results).length > 0) {
			// Merge at commit time: a late probe may enrich, never replace, a newer catalog.
			await saveCache(
				(entry) => entry ? { ...entry, probes: mergeProbes(entry.probes, results) } : undefined,
				"together",
				signal,
			);
		}
	})().catch(() => {
		console.error(
			"[live-models] Together probe cache write failed; results remain unknown",
		);
	});
}

async function refreshTogether(
	context: RefreshModelContext,
	_cached: CacheEntry | undefined,
): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const key = resolvedCatalogApiKey("together", context) ?? "";
	const raw = await fetchJson(
		"https://api.together.xyz/v1/models",
		context.signal,
		{ headers: { Authorization: `Bearer ${key}` } },
	);
	const live = modelRows<TogetherLiveModel>(raw).filter(
		(m) => (m.type ?? "chat") === "chat",
	);
	const store = storeModels("together");
	const models = live.map((m) => {
		const fromStore = store.get(m.id);
		const ctx = m.context_length ?? 131_072;
		const reasoning = fromStore?.reasoning ?? false;
		const base: LiveCatalogModel = {
			id: m.id,
			name: m.display_name ?? fromStore?.name ?? m.id,
			api: "openai-completions",
			reasoning,
			input: fromStore?.input ?? ["text"],
			contextWindow: ctx,
			maxTokens: clampMaxTokens(
				ctx,
				m.max_completion_tokens ?? fromStore?.maxTokens ?? 8192,
			),
			cost: {
				input: m.pricing?.input ?? fromStore?.cost?.input ?? 0,
				output: m.pricing?.output ?? fromStore?.cost?.output ?? 0,
				missing: ['input','output'].filter(key => !Number.isFinite(m.pricing?.[key] ?? fromStore?.cost?.[key])),
				cacheRead: m.pricing?.cached_input ?? (m.pricing?.input !== undefined ? m.pricing.input : fromStore?.cost?.cacheRead ?? fromStore?.cost?.input ?? 0),
				cacheWrite: 0,
			},
		};
		if (m.max_completion_tokens === undefined && !fromStore?.maxTokens)
			base.outputLimitEstimated = true;
		else base.outputLimitEstimated = false;
		if (fromStore) {
			return {
				...base,
				...(fromStore.thinkingLevelMap
					? { thinkingLevelMap: fromStore.thinkingLevelMap }
					: {}),
				compat: fromStore.compat ?? { thinkingFormat: "together" },
			};
		}
		return { ...base, compat: { thinkingFormat: "together" } };
	});
	return { models };
}

// ── Friendli ───────────────────────────────────────────────────────────

interface FriendliLiveModel {
	id: string;
	name?: string;
	reasoning?: boolean;
	context_length?: number;
	max_completion_tokens?: number;
	input_modalities?: string[];
	pricing?: {
		input?: string;
		output?: string;
		input_cache_read?: string;
	};
	deprecation_date?: string;
	reasoning_options?: Array<{ type?: string; values?: string[] }>;
}

/** GLM effort models: top-level reasoning_effort, enum low|high|max only. */
const GLM_EFFORT_LEVELS: Record<string, string | null> = {
	off: null,
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: "max",
	max: "max",
};

function friendliThinkingWiring(id: string, options?: FriendliLiveModel["reasoning_options"]): Partial<LiveCatalogModel> {
    if (options) {
        const efforts = options.find(option => option.type === "effort")?.values;
        const toggle = options.some(option => option.type === "toggle");
        const budget = options.some(option => option.type === "budget_tokens");
        return {
            thinkingLevelMap: efforts ? openrouterEffortMap(efforts, !toggle && !budget) : {
                off: toggle || budget ? "none" : null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null,
            },
            compat: {
                thinkingFormat: "openai", supportsReasoningEffort: !!efforts,
                ...(toggle ? {thinkingFormat: "chat-template", chatTemplateKwargs: {enable_thinking: {$var:"thinking.enabled"}}} : {}),
                ...(budget ? {thinkingTokenBudgetField:"reasoning_budget", thinkingTokenBudgetOff:0} : {}),
            },
        };
    }
	if (id === "zai-org/GLM-5.3-Flash" || id === "zai-org/GLM-5.3") {
		return {
			compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
			thinkingLevelMap: GLM_EFFORT_LEVELS,
		};
	}
	if (id === "zai-org/GLM-5.2") {
		// On/off via enable_thinking; effort enum high|max only (user-spec).
		return { compat: { thinkingFormat: "qwen-chat-template" } };
	}
	if (id === "deepseek-ai/DeepSeek-V3.2") {
		return {
			compat: {
				thinkingFormat: "chat-template",
				chatTemplateKwargs: {
					thinking: { $var: "thinking.enabled", omitWhenOff: true },
				},
			},
		};
	}
	// Missing a compat flag does not disable the SDK's default reasoning_effort.
	return { compat: { supportsReasoningEffort: false } };
}

function mapFriendliModel(m: FriendliLiveModel, dropped?: Map<string, string>): LiveCatalogModel | undefined {
	if (m.deprecation_date && Date.parse(m.deprecation_date) <= Date.now()) {
		noteUnavailable(dropped, m.id, "deprecated");
		return undefined;
	}
	const ctx = m.context_length ?? 128_000;
	return {
		id: m.id,
		name: m.name ?? m.id,
		api: "openai-completions",
		reasoning: m.reasoning === true,
		input: modalitiesToInput(m.input_modalities),
		contextWindow: ctx,
		maxTokens: clampMaxTokens(ctx, m.max_completion_tokens ?? 8192),
		cost: {
			input: toPerMillion(m.pricing?.input),
			output: toPerMillion(m.pricing?.output),
			missing: ['input','output'].filter(key => {const value=m.pricing?.[key];return value === undefined || value === null || value === '' || !Number.isFinite(Number(value)) || Number(value)<0;}),
			cacheRead: toPerMillion(m.pricing?.input_cache_read ?? m.pricing?.input),
			cacheWrite: 0,
		},
		...friendliThinkingWiring(m.id, m.reasoning_options),
	};
}

async function refreshFriendli(
	context: RefreshModelContext,
): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const raw = (await fetchJson(
		"https://api.friendli.ai/serverless/v1/models",
		context.signal,
		{
			headers: {
				Authorization: `Bearer ${resolvedCatalogApiKey("friendli", context) ?? ""}`,
			},
		},
	)) as { data?: FriendliLiveModel[] };
	const dropped = new Map<string, string>();
	const models = modelRows<FriendliLiveModel>(raw.data)
		.map((m) => mapFriendliModel(m, dropped))
		.filter((m): m is LiveCatalogModel => m !== undefined);
	return { models, unavailable: unavailableRecord(dropped) };
}

// ── RunInfra ──────────────────────────────────────────────────────────

interface RunInfraLiveModel {
	id: string;
	availability?: string;
	modality?: string;
	context_window?: number;
	context_length?: number;
	max_output_tokens?: number;
	pricing?: { input?: number; output?: number };
	cached_input_price_usd_per_mtok?: number;
	cached_input_price?: number;
}

/**
 * WHY: /v1/models does not expose input modalities (every entry is just
 * "llm"), but runinfra.ai/models advertises image input for these ids
 * (checked 2026-08-31). New/unknown ids degrade to text-only — never
 * blocked, just no image routing until they land here. Drop this set once
 * the catalog carries a real input-modality field.
 */


/**
 * WHY: reasoning is always-on fleet-wide — reasoning_effort accepts
 * minimal/low/medium/high/max (probed 2026-08-31) but rejects "off", and
 * even the smallest models return reasoning_content. "off" maps to null so
 * pi hides the level and omits the param entirely (also probed OK);
 * xhigh/max ride the accepted "max" enum. Efforts are wire-verified, no
 * probes needed per model id.
 */
function runinfraThinkingLevels(): Record<string, string | null> {
	return {
		off: null,
		minimal: "low",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "max",
		max: "max",
	};
}

function mapRunInfraModel(m: RunInfraLiveModel, dropped?: Map<string, string>): LiveCatalogModel | undefined {
	if (m.availability && m.availability !== "available") {
		noteUnavailable(dropped, m.id, `vendor availability "${m.availability}"`);
		return undefined;
	}
	const modality = m.modality ?? "llm";
	// Chat models only: keep llm/vlm/chat, skip embeddings/rerank/audio.
	if (!/llm|vlm|chat/.test(modality)) {
		noteUnavailable(dropped, m.id, `non-chat modality "${modality}"`);
		return undefined;
	}
	const ctx = m.context_window ?? m.context_length ?? 131_072;
	return {
		id: m.id,
		name: m.id,
		api: "openai-completions",
		reasoning: true,
		liveImageInput: /vlm/.test(modality),
		input: /vlm/.test(modality) || currentModelFacts("runinfra")?.imageIds?.includes(m.id) ? ["text", "image"] : ["text"],
		contextWindow: ctx,
		maxTokens: clampMaxTokens(ctx, m.max_output_tokens ?? Math.min(131_072, ctx)),
		cost: {
			input: m.pricing?.input ?? 0,
			output: m.pricing?.output ?? 0,
			missing: ['input','output'].filter(key => !Number.isFinite(m.pricing?.[key]) || m.pricing[key]<0),
			cacheRead: m.cached_input_price_usd_per_mtok ?? m.cached_input_price ?? m.pricing?.input ?? 0,
			cacheWrite: 0,
		},
		thinkingLevelMap: runinfraThinkingLevels(),
		// models.json provider-level compat (max_tokens field, no developer
		// role, reasoning_content echo, session-affinity headers).
		compat: {},
	};
}

async function refreshRunInfra(
	context: RefreshModelContext,
): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	// WHY: stored auth.json credential first — resolveConfigValueOrThrow makes
	// a models.json "$VAR" key THROW when the env var is missing (old shells,
	// IDE/systemd launches), which is what surfaced as "Could not refresh
	// runinfra" in the model picker. pi-ai already resolved the effective
	// credential for us; only fall back to models.json/env when absent.
	const key = resolvedCatalogApiKey("runinfra", context);
	const raw = (await fetchJson(
		"https://api.runinfra.ai/v1/models",
		context.signal,
		key ? { headers: { Authorization: `Bearer ${key}` } } : undefined,
	)) as { data?: RunInfraLiveModel[] };
	const dropped = new Map<string, string>();
	const models = modelRows<RunInfraLiveModel>(raw.data)
		.map((m) => mapRunInfraModel(m, dropped))
		.filter((m): m is LiveCatalogModel => m !== undefined);
	return { models, unavailable: unavailableRecord(dropped) };
}

// ── Id-only catalogs (cerebras, deepseek) ─────────────────────────────

/** models.json provider entry (wire + statics + overrides). */
function providerConfigJson(providerId: string):
	| {
			baseUrl?: string;
			api?: string;
			apiKey?: string;
			models?: LiveCatalogModel[];
			modelOverrides?: Record<string, Partial<LiveCatalogModel>>;
	  }
	| undefined {
	try {
		const json = JSON.parse(readFileSync(MODELS_JSON, "utf-8")) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKey?: string;
					models?: LiveCatalogModel[];
					modelOverrides?: Record<string, Partial<LiveCatalogModel>>;
				}
			>;
		};
		return json.providers?.[providerId];
	} catch {
		return undefined;
	}
}

/** Bearer key for authenticated catalog fetches: models.json "$VAR" first,
 * then the conventional env names ($ORCA_KEY-style). */
function catalogApiKey(providerId: string): string | undefined {
	const raw = providerConfigJson(providerId)?.apiKey;
	if (typeof raw === "string" && raw.startsWith("$")) {
		return process.env[raw.slice(1)] ?? undefined;
	}
	if (typeof raw === "string" && raw.length > 0) return raw;
	const upper = providerId.toUpperCase();
	return process.env[`${upper}_API_KEY`] ?? process.env[`${upper}_KEY`];
}

/** The native runtime owns credential resolution (including auth.json and login). */
function resolvedCatalogApiKey(
	providerId: string,
	context: RefreshModelContext,
): string | undefined {
	// Catalog adapters target the canonical endpoint. A key configured for a
	// proxy must not travel to a different origin during catalog discovery.
	try {
		if (new URL(wireFor(providerId).baseUrl).origin !== new URL(DEFAULT_BASE_URLS[providerId]).origin)
			return undefined;
	} catch {
		return undefined;
	}
	return (context.credential?.type === "api_key" ? context.credential.key : undefined)
		|| catalogApiKey(providerId)
		|| (providerId === "orcarouter" ? process.env.ORCA_KEY : undefined);
}

/** Meta's catalog authorizes with the subscription OAuth access token, not
 * an api key. Same canonical-origin guard as api keys: the token never
 * travels to a proxy base URL. */
function resolvedMetaToken(context: RefreshModelContext): string | undefined {
	try {
		if (new URL(wireFor("meta").baseUrl).origin !== new URL(DEFAULT_BASE_URLS.meta).origin)
			return undefined;
	} catch {
		return undefined;
	}
	return (context.credential?.type === "oauth" ? context.credential.access : undefined)
		|| resolvedCatalogApiKey("meta", context);
}

// Catalog-wide uncertainty is metadata, not a terminal warning per model.
// Keep the fallback honest without writing into the running TUI's stderr.
const outputFallbacks = new Map<string, number>();
type CatalogHealth = {source:"live" | "cache" | "fallback"; observedAt:number; failure?:"refresh failed" | "cache write failed" | "registry refresh failed"};
const catalogHealth = new Map<string,CatalogHealth>();
export function formatCatalogAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return 'age unknown';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''} ago`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''} ago`;
}
export function catalogDiagnostics(now = Date.now()) {
  return [...catalogHealth].map(([provider,health]) => ({provider,...health,
    ageMs:health.observedAt > 0 ? Math.max(0,now-health.observedAt) : null,
    stale:health.source === "fallback" || health.observedAt <= 0 || now-health.observedAt >= (Object.hasOwn(REFRESHERS,provider) ? ROUTER_CATALOG_TTL_MS : CACHE_TTL_MS),
    // Stale snapshot facts stay in force; the directory makes up for their age when it knows the provider.
    facts: !Object.hasOwn(MODEL_FACTS,provider) ? "not used" : currentModelFacts(provider,now) ? "current"
      : directoryProvider(loadDirectory(), provider, wireFor(provider).baseUrl) ? "directory" : "stale",
  }));
}
function catalogStatus(ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;
  const row = catalogDiagnostics().find(item => item.provider === ctx.model?.provider);
  ctx.ui.setStatus("model-catalog", row && (row.failure || row.stale || row.facts === "stale")
    ? ctx.ui.theme.fg('warning', `Model list: ${row.provider} · ${row.source === 'fallback' ? 'fallback; update time unknown' : `updated ${formatCatalogAge(row.ageMs)}`}${row.stale ? ' · stale' : ''}${row.failure ? ` · ${row.failure}` : ''}${row.facts === 'stale' ? ` · model facts last checked ${MODEL_FACTS[row.provider].verifiedAt}` : ''} · /catalog-status`)
    : undefined);
}

function outputLimitStatus(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	catalogStatus(ctx);
	const model = ctx.model;
	const fallback = model && ((model as typeof model & { piUnlistedModel?: boolean; outputLimitEstimated?: boolean }).piUnlistedModel || (model as typeof model & { outputLimitEstimated?: boolean }).outputLimitEstimated ? model.maxTokens : outputFallbacks.get(`${model.provider}/${model.id}`));
	const explicit = model && providerConfigJson(model.provider);
	const configured = explicit?.modelOverrides?.[model.id]?.maxTokens ?? (Array.isArray(explicit?.models) ? explicit.models.find((m) => m.id === model.id)?.maxTokens : undefined);
	ctx.ui.setStatus("model-output-limit", fallback && !tokenLimit(configured)
		? `Output limit unverified: ${model.maxTokens} tokens (client allowance); set models.json modelOverrides.maxTokens if known.`
		: undefined);
}
function minimalModel(
	id: string,
	provider: string,
	maxTokens?: number,
): LiveCatalogModel {
	const known = directoryFacts(directoryProvider(loadDirectory(), provider, wireFor(provider).baseUrl), id);
	return withFacts({
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		contextWindow: 131_072,
		maxTokens: maxTokens ?? 8_192,
		outputLimitEstimated: maxTokens === undefined,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: ["input", "output"] },
	}, maxTokens === undefined || !known ? known : { ...known, maxTokens: undefined });
}

/** Lay known facts over a model row. A supplied output limit is no longer an
 * estimate, and a supplied price is no longer missing. */
function withFacts(model: LiveCatalogModel, facts: DirectoryFacts | undefined): LiveCatalogModel {
	if (!facts) return model;
	const maxTokens = facts.maxTokens ?? model.maxTokens;
	return {
		...model,
		...(facts.name && model.name === model.id ? { name: facts.name } : {}),
		...(facts.reasoning !== undefined ? { reasoning: facts.reasoning } : {}),
		...(facts.input ? { input: facts.input } : {}),
		// A stated context bounds the output; an unstated one is at least as large as the output.
		contextWindow: facts.contextWindow ?? Math.max(model.contextWindow, maxTokens),
		maxTokens: facts.contextWindow ? Math.min(maxTokens, facts.contextWindow) : maxTokens,
		...(facts.maxTokens ? { outputLimitEstimated: false } : {}),
		...(facts.cost ? { cost: facts.cost } : {}),
	};
}

// ── Model directory ────────────────────────────────────────────────────

let directoryMemo: { key: string; directory: ModelDirectory | undefined } | undefined;
/** The saved directory, parsed once per file revision. */
function loadDirectory(): ModelDirectory | undefined {
	try {
		const info = statSync(DIRECTORY_FILE);
		const key = `${info.ino}:${info.size}:${info.mtimeMs}`;
		if (directoryMemo?.key !== key) directoryMemo = { key, directory: parseDirectory(JSON.parse(readFileSync(DIRECTORY_FILE, "utf-8"))) };
		return directoryMemo.directory;
	} catch {
		return undefined;
	}
}

let directoryRefresh: Promise<boolean> | undefined;
let directoryAttemptAt = 0;
/** Fetch the directory when the saved copy is over a day old; resolves true
 * when a new copy was saved. The session hooks own this request, so adapters
 * only ever talk to their own provider, and facts are applied when a catalog
 * is published, so a cached list gains them too. One request per process at a
 * time, one attempt per hour after a failure, and never a thrown error: the
 * saved copy, or none, is what the catalog then uses. An explicit refresh
 * ignores the freshness window and the hour. Discovery off means no request. */
function refreshDirectory(signal: AbortSignal, explicit = false): Promise<boolean> {
	if (process.env.PI_MODEL_DISCOVERY === "off") return Promise.resolve(false);
	const saved = loadDirectory();
	const wanted: ProviderAddress[] = [...new Set([...Object.keys(DEFAULT_BASE_URLS), ...discoverableProviders([])])].map((id) => [id, wireFor(id).baseUrl]);
	if (!explicit && (saved && directoryCovers(saved, wanted) && Date.now() - saved.fetchedAt < DIRECTORY_TTL_MS || Date.now() - directoryAttemptAt < 60 * 60 * 1000)) return Promise.resolve(false);
	const previousAttemptAt = directoryAttemptAt;
	directoryAttemptAt = Date.now();
	return directoryRefresh ??= (async () => {
		const tmp = `${DIRECTORY_FILE}.${process.pid}.tmp`;
		try {
			const raw = await fetchJson(DIRECTORY_URL, AbortSignal.any([signal, AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)]));
			writeFileSync(tmp, JSON.stringify(scopedDirectory(distillDirectory(raw, Date.now()), wanted)), { mode: 0o600 });
			renameReplacing(tmp, DIRECTORY_FILE);
			return true;
		} catch {
			rmSync(tmp, { force: true });
			// A request cut short by its session is not a failure, so it does not start the hour.
			if (signal.aborted) directoryAttemptAt = previousAttemptAt;
			return false;
		}
	})().finally(() => { directoryRefresh = undefined; });
}

// ── Providers with no adapter of their own ─────────────────────────────

/** A key from models.json that can be read without running anything: a
 * literal or one environment variable. A `!command` value is never executed
 * for discovery; the runtime's resolved credential covers that case. */
function readableKey(raw: unknown): string | undefined {
	if (typeof raw !== "string" || !raw || raw.startsWith("!")) return undefined;
	const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw);
	if (variable) return process.env[variable[1]] || undefined;
	return raw.includes("$") ? undefined : raw;
}

/** models.json providers that name a base URL and a wire API and have no adapter here. */
function discoverableProviders(skip: readonly string[]): string[] {
	try {
		const providers = JSON.parse(readFileSync(MODELS_JSON, "utf-8"))?.providers;
		if (!isRecord(providers)) return [];
		return Object.entries(providers).flatMap(([id, config]) => {
			if (Object.hasOwn(REFRESHERS, id) || skip.includes(id) || !isRecord(config) || config.oauth) return [];
			if (typeof config.api !== "string" || !DISCOVERABLE_APIS.has(config.api) || typeof config.baseUrl !== "string") return [];
			try { return ["https:", "http:"].includes(new URL(config.baseUrl).protocol) ? [id] : []; } catch { return []; }
		});
	} catch {
		return [];
	}
}

/**
 * Ask a configured provider for its own model list. The key travels only to
 * the base URL the user configured for inference. A host with no list, or one
 * that refuses, simply contributes nothing: the models the user defined are
 * untouched either way.
 */
async function refreshDiscovered(providerId: string, context: RefreshModelContext): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const config = providerConfigJson(providerId);
	const key = (context.credential?.type === "api_key" ? context.credential.key : undefined) || readableKey(config?.apiKey);
	if (!config?.baseUrl || !key) throw new Error(`${providerId}: no base URL or readable key`);
	const base = config.baseUrl.replace(/\/+$/, "");
	const anthropic = config.api === "anthropic-messages";
	const url = anthropic && !/\/v\d+$/.test(base) ? `${base}/v1/models` : `${base}/models`;
	const signal = AbortSignal.any([context.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
	const headers = { Authorization: `Bearer ${key}`, ...(anthropic ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : {}) };
	// Anthropic-style lists continue after `last_id` while `has_more` is set; ten pages at most.
	const allRows: { id: string }[] = [];
	const cursors = new Set<string>();
	let pageUrl = url;
	for (let page = 0; page < 10; page++) {
		const raw = await fetchJson(pageUrl, signal, { headers });
		const rows = modelRows<{ id: string }>(isRecord(raw) ? raw.data ?? raw.models : raw);
		allRows.push(...rows);
		const cursor = anthropic && isRecord(raw) && raw.has_more === true && typeof raw.last_id === "string" ? raw.last_id : undefined;
		if (!cursor || !rows.length || cursors.has(cursor)) break;
		cursors.add(cursor);
		pageUrl = `${url}?after_id=${encodeURIComponent(cursor)}`;
	}
	const dropped = new Map<string, string>();
	const models: LiveCatalogModel[] = [];
	const seen = new Set<string>();
	for (const row of allRows) {
		// A host that lists an id twice means it once; the first listing stands.
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		const { chat, ...listed } = catalogRowFacts(row);
		if (chat === false) { noteUnavailable(dropped, row.id, "not a chat model"); continue; }
		// What the host's row states is live; the directory fills the rest at publication.
		models.push({ ...withFacts({
			id: row.id, name: row.id, reasoning: false, input: ["text"],
			// The same allowances a hand-written models.json entry gets when it names no limits.
			contextWindow: 128_000, maxTokens: 16_384, outputLimitEstimated: true,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: ["input", "output"] },
		}, listed), liveFields: Object.keys(listed) });
	}
	return { models, unavailable: unavailableRecord(dropped) };
}


/**
 * Refresh a provider whose catalog endpoint returns id-only entries
 * (cerebras /v1/models, deepseek /models). Facts come from the pi.dev
 * store overlay, else conservative defaults — so newly shipped model ids
 * appear automatically without touching models.json.
 */
/** Verified facts for id-only providers whose catalog endpoints expose ids
 * only, so per-model metadata (maxTokens etc.) must come from the pi.dev
 * store or an explicit probe. Add entries with probe evidence in the comment.
 */
type IdOnlyFacts = Partial<
	Pick<LiveCatalogModel, "name" | "contextWindow" | "maxTokens" | "reasoning" | "input" | "thinkingLevelMap" | "compat">
>;

async function refreshIdOnlyCatalog(
	providerId: string,
	url: string,
	context: RefreshModelContext,
	facts: Record<string, IdOnlyFacts> = {},
): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const key = resolvedCatalogApiKey(providerId, context);
	const raw = (await fetchJson(url, context.signal, {
		headers: key ? { Authorization: `Bearer ${key}` } : undefined,
	})) as { data?: { id: string }[] };
	const liveIds = modelRows<{ id: string }>(raw.data).map((m) => m.id);
	const store = storeModels(providerId);
	// What the vendor lists is the catalog; the store and the facts only fill in details. They
	// carry a list of their own only while the vendor lists nothing.
	const ids = [...new Set(liveIds.length ? liveIds : [...store.keys(), ...Object.keys(facts)])];
	return {
		models: ids.map((id) => {
			const stored = store.get(id);
			if (stored) return stored;
			const config = providerConfigJson(providerId);
			const override =
				config?.modelOverrides?.[id]?.maxTokens ??
				config?.models?.find((m) => m.id === id)?.maxTokens;
			return minimalModel(id, providerId, override);
		}),
	};
}

/** LongCat's authenticated catalog supplies live context/output limits. Keep
 * unknown prices unknown; availability is not evidence of a free route. */
async function refreshLongCat(context: RefreshModelContext): Promise<{ models: LiveCatalogModel[] }> {
  const key = resolvedCatalogApiKey('longcat', context);
  if (!key) throw new Error('LongCat catalog credential unavailable');
  const raw = await fetchJson(`${DEFAULT_BASE_URLS.longcat}/models`, context.signal, {headers:{Authorization:`Bearer ${key}`}}) as any;
  return {models:modelRows<any>(raw?.data).map(row => {
    const base = minimalModel(row.id, 'longcat', tokenLimit(row.max_output_tokens) ? row.max_output_tokens : undefined);
    return {...base, name:typeof row.display_name === 'string' ? row.display_name : row.id,
      ...(tokenLimit(row.context_window) ? {contextWindow:row.context_window} : {}),
      // Both documented models expose an on/off switch, not six effort tiers.
      ...(/^LongCat-2\.(?:0|5-Preview)$/.test(row.id) ? {reasoning:true,
        thinkingLevelMap:{off:'none',minimal:null,low:null,medium:'enabled',high:null,xhigh:null,max:null},
        compat:{thinkingFormat:'enabled' as const,supportsReasoningEffort:false}} : {}),
    };
  })};
}

/** Ant Ling's authenticated /models lists ids only; limits, vision, thinking and
 * prices come from dated facts at publication. The Ming models hear, speak and
 * draw, so they are no chat route. */
async function refreshAntLing(context: RefreshModelContext): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
  const key = resolvedCatalogApiKey('ant-ling', context);
  if (!key) throw new Error('Ant Ling catalog credential unavailable');
  const raw = await fetchJson(`${DEFAULT_BASE_URLS['ant-ling']}/models`, context.signal, {headers:{Authorization:`Bearer ${key}`}}) as any;
  const dropped = new Map<string, string>();
  const models: LiveCatalogModel[] = [];
  for (const row of modelRows<{id:string}>(raw?.data)) {
    if (row.id.startsWith('Ming-')) noteUnavailable(dropped, row.id, 'not a chat model');
    else models.push(minimalModel(row.id, 'ant-ling'));
  }
  return {models, unavailable: unavailableRecord(dropped)};
}

/** Meta's subscription catalog is id-only and OAuth-gated, and the pi.dev
 * store lags new releases (the Wonder family shipped with no store entry).
 * New chat ids are templated from the newest curated store sibling in the
 * same contributor class so they are usable immediately; price stays
 * unknown until the store or models.json prices them. Vision, image and
 * voice ids are withheld with reasons instead of masquerading as chat. */
const META_NON_CHAT = /^(?:sam-)|-(?:image|voice|transcribe|embed|rerank|tts|asr)(?:-|$)/;
function metaVersionKey(id: string): number[] {
	return (id.match(/\d+/g) ?? []).map(Number);
}
function compareVersionKeys(a: number[], b: number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d) return d;
	}
	return 0;
}
function metaDisplayName(id: string): string {
	return id.split("-").map((part) => part.replace(/^[a-z]/, (c) => c.toUpperCase())).join(" ");
}
async function refreshMeta(context: RefreshModelContext): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
	const token = resolvedMetaToken(context);
	if (!token) throw new Error("Meta catalog credential unavailable");
	const raw = (await fetchJson(`${DEFAULT_BASE_URLS.meta}/models`, context.signal, {
		headers: { Authorization: `Bearer ${token}` },
	})) as { data?: { id: string }[] };
	const liveIds = modelRows<{ id: string }>(raw.data).map((m) => m.id);
	const store = storeModels("meta");
	const byRecency = [...store.values()].sort((a, b) => compareVersionKeys(metaVersionKey(b.id), metaVersionKey(a.id)));
	const templateFor = (id: string): LiveCatalogModel | undefined => {
		const contributor = id.endsWith("-contributor");
		return byRecency.find((m) => m.id.endsWith("-contributor") === contributor) ?? byRecency[0];
	};
	const dropped = new Map<string, string>();
	const models: LiveCatalogModel[] = [];
	for (const id of [...new Set([...liveIds, ...store.keys()])]) {
		const stored = store.get(id);
		if (stored) { models.push(stored); continue; }
		if (META_NON_CHAT.test(id)) { noteUnavailable(dropped, id, "non-chat modality"); continue; }
		const template = templateFor(id);
		models.push(template
			? { ...template, id, name: metaDisplayName(id),
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: ["input", "output"], knownFree: false } }
			: minimalModel(id, "meta"));
	}
	return { models, unavailable: unavailableRecord(dropped) };
}

async function refreshCerebras(context: RefreshModelContext): Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }> {
    // Default public format has actual prices; /v1/models can be ID-only.
    try {
        const raw = await fetchJson("https://api.cerebras.ai/public/v1/models", context.signal);
        const store = storeModels("cerebras");
        const rows = modelRows<any>((raw as any)?.data);
        const dropped = new Map<string, string>();
        const models = rows.filter(m => {
            if (m.deprecated !== true) return true;
            noteUnavailable(dropped, m.id, "deprecated");
            return false;
        }).map((m) => {
            const base = store.get(m.id) ?? minimalModel(m.id, "cerebras");
            const liveFields: string[] = [];
            const live: Partial<LiveCatalogModel> = {};
            const contextWindow = boundedContextLimit(m.limits?.max_context_length, m.context_length);
            const maxTokens = boundedContextLimit(m.limits?.max_completion_tokens, m.max_completion_tokens);
            if (contextWindow) { live.contextWindow = contextWindow; liveFields.push("contextWindow"); }
            if (maxTokens) { live.maxTokens = maxTokens; live.outputLimitEstimated = false; liveFields.push("maxTokens"); }
            if (typeof m.capabilities?.reasoning === "boolean") { live.reasoning = m.capabilities.reasoning; liveFields.push("reasoning"); }
            if (typeof m.capabilities?.vision === "boolean") { live.input = m.capabilities.vision ? ["text", "image"] : ["text"]; liveFields.push("input"); }
            const model = { ...base, ...live, liveFields,
                ...(m.supported_parameters?.max_completion_tokens === true ? {compat: {...base.compat, maxTokensField:"max_completion_tokens"}} : {}),
            };
            const p = m.pricing;
            if (!p) return normalizeModelLimits(model);
            const input = p.prompt !== undefined ? toPerMillion(p.prompt) : p.input;
            const output = p.completion !== undefined ? toPerMillion(p.completion) : p.output;
            if (![input, output].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) return normalizeModelLimits(model);
            return normalizeModelLimits({ ...model, liveFields: [...liveFields, "cost"], cost: { input, output,
                cacheRead: p.input_cache_read !== undefined ? toPerMillion(p.input_cache_read) : input,
                cacheWrite: p.input_cache_write !== undefined ? toPerMillion(p.input_cache_write) : input } });
        });
        if (models.length) return { models, unavailable: unavailableRecord(dropped) };
    } catch { if (context.signal.aborted) return { models: [] }; }
    return refreshIdOnlyCatalog("cerebras", "https://api.cerebras.ai/v1/models", context, idOnlyFacts("cerebras"));
}

// ── Refresh dispatcher ─────────────────────────────────────────────────

/** Provider ids this extension owns (session_start background refresh scope). */
const REFRESHER_IDS = [
	"openrouter",
	"orcarouter",
	"together",
	"friendli",
	"cerebras",
	"deepseek",
	"longcat",
	"ant-ling",
	"runinfra",
	"meta",
] as const;

type Fetcher = (
	context: RefreshModelContext,
	cached: CacheEntry | undefined,
) => Promise<{ models: LiveCatalogModel[]; unavailable?: UnavailableMap }>;

// Raw cache rows do not embed expiring snapshot overrides. Apply current
// registry facts at publication so an old cache cannot extend their lifetime.
const idOnlyFacts = (provider: string): Record<string, IdOnlyFacts> => knownModelFacts(provider)?.models ?? {};
const PROVIDER_AUTH: Record<string, {apiKey:string}> = {longcat:{apiKey:'${LONGCAT_API_KEY}'}};
const PROVIDER_COMPAT: Record<string, Record<string, unknown>> = {
	// Applies to fresh and cached catalogs; explicit model/provider overrides win.
	openrouter: { sendSessionAffinityHeaders: true },
	// Legacy fallback; live supported_parameters and explicit config take precedence.
	cerebras: { maxTokensField: "max_tokens" },
	longcat: { maxTokensField: 'max_tokens', supportsStore: false, supportsDeveloperRole: false },
};
function publishModels(
	provider: string,
	models: LiveCatalogModel[],
	probes?: CacheEntry["probes"],
): LiveCatalogModel[] {
	const idOnly = ["cerebras", "deepseek", "ant-ling"].includes(provider);
    const baseUrl = wireFor(provider).baseUrl;
    const officialDeepSeek = provider === "deepseek" && ["https://api.deepseek.com", "https://api.deepseek.com/v1"].includes(baseUrl.replace(/\/$/, ""));
    const antLing = provider === "ant-ling";
    const officialAntLing = antLing && baseUrl.replace(/\/$/, "") === DEFAULT_BASE_URLS["ant-ling"];
    const observedAt = Date.now();
    // Keep the canonical ID available in older cached lists.
    if (officialDeepSeek && idOnlyFacts("deepseek")["deepseek-flash"] && !models.some(m => m.id === "deepseek-flash"))
        models = [...models, {...minimalModel("deepseek-flash", provider, 384_000), ...idOnlyFacts("deepseek")["deepseek-flash"]}];
	const store = idOnly || provider === "together" ? storeModels(provider) : undefined;
	const config = providerConfigJson(provider);
	const configuredPrices = new Map<string, LiveCatalogModel["cost"]>();
	if (antLing && Array.isArray(config?.models)) {
		for (const model of config.models) {
			if (typeof model?.id === "string" && isRecord(model.cost)) configuredPrices.set(model.id, model.cost);
		}
	}
	const configuredCompat = providerJsonCompat(provider);
	const discovered = !Object.hasOwn(REFRESHERS, provider);
	const listing = idOnly || discovered ? directoryProvider(loadDirectory(), provider, baseUrl) : undefined;
	if (discovered) models = models.filter((model) => directoryFacts(listing, model.id)?.chat !== false);
	// The built-in catalog and /models can both outlive a model the vendor has withdrawn.
	if (antLing) models = models.filter((model) => !antLingRetired(model.id, observedAt));
	for (const key of outputFallbacks.keys()) if (key.startsWith(`${provider}/`)) outputFallbacks.delete(key);
	return validModels(models).map((cachedModel) => {
		const { outputLimitEstimated, ...cachedRaw } = cachedModel;
		const historical = idOnly && (provider !== "deepseek" || officialDeepSeek) && Object.hasOwn(MODEL_FACTS[provider as "cerebras" | "deepseek"].models, cachedRaw.id);
		const rawModel = historical && !Array.isArray(cachedRaw.liveFields) && !knownModelFacts(provider)
			? store?.get(cachedRaw.id) ?? minimalModel(cachedRaw.id, provider)
			: cachedRaw;
		// Probe results arrive after catalog persistence. Project them here so the
		// next cached/offline refresh can use them without another network request.
		const probe = probes?.[rawModel.id];
		const model = provider === "together" && !store?.has(rawModel.id) && !rawModel.reasoning && probe &&
			Date.now() - probe.ts < CACHE_TTL_MS
			? {
				...rawModel,
				reasoning: probe.r,
				thinkingLevelMap: probe.r ? togetherEffortMap(rawModel.id === "moonshotai/Kimi-K3") : undefined,
				compat: mergeCompat(rawModel.compat ?? {}, {
					thinkingFormat: "together",
					supportsReasoningEffort: probe.r,
				}),
			}
			: rawModel;
		const snapshotFacts =
			idOnly && (provider !== "deepseek" || officialDeepSeek) && Object.hasOwn(idOnlyFacts(provider), model.id)
				? idOnlyFacts(provider)[model.id]
				: undefined;
        const facts = snapshotFacts && Object.fromEntries(Object.entries(snapshotFacts).filter(([key]) =>
            !Array.isArray(model.liveFields) || !model.liveFields.includes(key)));
		// An id-only or discovered row has few facts of its own. The directory is
		// re-read daily, so its values outrank the dated snapshot; what the
		// provider's own row supplied (liveFields) outranks both.
		const known = directoryFacts(listing, model.id);
		const fresher: DirectoryFacts | undefined = known && Object.fromEntries((["contextWindow", "maxTokens", "reasoning", "input", "cost", "name"] as const)
			.filter((key) => known[key] !== undefined && !(Array.isArray(model.liveFields) && model.liveFields.includes(key)) && (key !== "name" || model.name === model.id && !snapshotFacts?.name))
			.map((key) => [key, known[key]]));
		const explicit =
			config?.modelOverrides?.[model.id]?.maxTokens ??
			(Array.isArray(config?.models)
				? config.models.find((m) => m.id === model.id)?.maxTokens
				: undefined);
		if (
			(outputLimitEstimated === true || outputLimitEstimated === undefined && (idOnly || provider === "together" && model.maxTokens === 8192)) &&
			!facts?.maxTokens &&
			!fresher?.maxTokens &&
			!store?.get(model.id)?.maxTokens &&
			!tokenLimit(explicit)
		)
			outputFallbacks.set(`${provider}/${model.id}`, model.maxTokens);
		const defaults =
			provider === "friendli"
				? (friendliThinkingWiring(model.id).compat ?? {})
				: (PROVIDER_COMPAT[provider] ?? {});
		// Catalog defaults < current provider config < explicit modelOverrides (native composer).
		const compat = mergeCompat(
			mergeCompat(mergeCompat(defaults, model.compat ?? {}), facts?.compat ?? {}),
			configuredCompat,
		);
		const directPeak = officialDeepSeek ? directDeepseekCost(model.id, observedAt) : undefined;
		// Ant Ling's /models is id-only. Retained catalog and directory rates
		// have no independent evidence of staying valid after the promotion.
		const antLingPrice: LiveCatalogModel["cost"] | undefined = antLing
			? configuredPrices.get(model.id) ?? (officialAntLing ? antLingCost(model.id, observedAt) : undefined)
				?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: ["input", "output"] }
			: undefined;
		return normalizeModelLimits({
			...model,
			...(provider === "runinfra" && !knownModelFacts(provider) && !model.liveImageInput ? {input:["text"]} : {}),
			...facts,
			...fresher,
			// The provider's own dated price list outranks the public directory while it is
			// current: the directory lists the off-peak rate, and the core bills peak and
			// off-peak hours only when it recognises exactly these rates.
			...(directPeak ? { cost: directPeak } : {}),
			...(antLingPrice ? { cost: antLingPrice } : {}),
			...(Object.keys(compat).length ? { compat } : {}),
		});
	});
}

const REFRESHERS: Record<string, Fetcher> = {
	openrouter: refreshOpenRouter,
	orcarouter: refreshOrcaRouter,
	together: refreshTogether,
	friendli: refreshFriendli,
	cerebras: refreshCerebras,
	deepseek: (ctx, _cached) =>
		refreshIdOnlyCatalog("deepseek", "https://api.deepseek.com/v1/models", ctx, idOnlyFacts("deepseek")),
	longcat: refreshLongCat,
	"ant-ling": refreshAntLing,
	runinfra: refreshRunInfra,
	meta: refreshMeta,
};

function refreshFor(
	providerId: string,
): NonNullable<ProviderConfig["refreshModels"]> {
	const discovered = !Object.hasOwn(REFRESHERS, providerId);
	const fetcher: Fetcher = discovered ? (context) => refreshDiscovered(providerId, context) : REFRESHERS[providerId];
	const ttl = discovered ? CACHE_TTL_MS : ROUTER_CATALOG_TTL_MS;
	let retryAt = 0;
	return async (context: RefreshModelContext): Promise<LiveCatalogModel[]> => {
		const cache = loadCache();
		const cached = cache.providers[providerId];
		// One fallback owner for offline restore AND failed refreshes. Serving
		// stale data must never renew its six-hour freshness timestamp.
		const previousModels = (failure?: CatalogHealth["failure"]) => {
			// A discovered provider's baseline is models.json, so a host with no
			// model list is not a degraded catalog and raises no warning.
			if (discovered) {
				if (!cached?.models) return [];
				failure = undefined;
			}
			catalogHealth.set(providerId,{source:cached?.models ? "cache" : "fallback",observedAt:cached?.ts ?? 0,...(failure ? {failure} : {})});
			if (cached?.models) return publishModels(providerId, cached.models, cached.probes);
			if (providerId === "orcarouter")
				return publishModels(providerId, ORCA_FALLBACK_MODELS);
			return publishModels(providerId, [...storeModels(providerId).values()]);
		};
		if (context.allowNetwork === false || context.signal.aborted)
			return previousModels();
		const fresh =
			cached && Date.now() - cached.ts < ttl && context.force !== true;
		if (fresh) {
            catalogHealth.set(providerId,{source:"cache",observedAt:cached.ts});
            return publishModels(providerId, cached.models, cached.probes);
        }
		const startedAt = Date.now();
		if (startedAt < retryAt && context.force !== true) return previousModels();
		try {
			const fetched = await fetcher(context, cached);
			const models = validModels(fetched.models);
			if (context.signal.aborted) return previousModels();
			if (models.length === 0)
				throw new Error(`${providerId} live catalog is empty`);
			const persisted = await saveCache(
				{
					ts: startedAt,
					models,
					rawCompat: true,
					...(cached?.probes ? { probes: cached.probes } : {}),
					...(fetched.unavailable && Object.keys(fetched.unavailable).length ? { unavailable: fetched.unavailable } : {}),
				},
				providerId,
				context.signal,
			).then(() => true, () => false);
			// Persistence is optional: valid responses still work this run. Probe
			// experiments require durable storage so their results cannot be wasted.
			if (context.signal.aborted) return previousModels();
			if (providerId === "together" && persisted) {
				const store = storeModels(providerId);
				scheduleTogetherProbes(
					models.filter((model) => !store.has(model.id)).map((model) => model.id),
					resolvedCatalogApiKey(providerId, context) ?? "",
					cached?.probes ?? {},
					context.signal,
				);
			}
			catalogHealth.set(providerId,{source:"live",observedAt:startedAt,...(!persisted ? {failure:"cache write failed" as const} : {})});
			return publishModels(providerId, models, cached?.probes);
		} catch {
			// Retain the previous list on failure (never throw: pi-ai treats
			// a throwing refreshModels as "no models").
			if (discovered && !context.signal.aborted) retryAt = Date.now() + CACHE_TTL_MS;
			return previousModels(context.signal.aborted ? undefined : "refresh failed");
		}
	};
}

// ── Registration ───────────────────────────────────────────────────────

/** Restore the selected dynamic provider for an extension-isolated child.
 * This is catalog data, not an ambient extension: no tools, commands, session
 * hooks, network refreshes or inference probes are installed. Unknown routes
 * remain unresolved; the ordinary CLI resolver still owns model selection. */
export function registerCachedChildModelProvider(pi: Pick<ExtensionAPI, "registerProvider">, route: string): boolean {
	const slash = route.indexOf("/");
	if (slash < 1) return false;
	const provider = route.slice(0, slash), id = route.slice(slash + 1);
	const adapter = Object.hasOwn(REFRESHERS, provider);
	if (!id || !adapter && !discoverableProviders([]).includes(provider)) return false;
	// The native composer already owns explicit models.json entries and their
	// endpoint/compatibility overrides. Installing a cache-only refresh here
	// would replace that valid list with [] when the cached route is absent.
	// Leave configured models to their existing owner; no cache is required.
	const configuredModels = providerConfigJson(provider)?.models;
	if (Array.isArray(configuredModels) && configuredModels.some(model => model?.id === id)) return false;
	const wire = wireFor(provider);
	const refresh = refreshFor(provider);
	pi.registerProvider(provider, {
		...PROVIDER_AUTH[provider],
		baseUrl: wire.baseUrl,
		api: wire.api,
		...(adapter ? {} : { additive: true }),
		refreshModels: async context => (await refresh({ ...context, allowNetwork: false }))
			.filter(model => model.id === id),
	} satisfies ProviderConfig);
	return true;
}

export default async function registerLiveModels(
	pi: ExtensionAPI,
): Promise<void> {
	// A local server may not take over a provider id the harness already has.
	const reservedProviderIds = new Set<string>([...getBuiltinProviders(), ...Object.keys(DEFAULT_BASE_URLS), ...Object.keys(REFRESHERS)]);
	const localModels = registerLocalModels(pi, AGENT_DIR, { reservedIds: reservedProviderIds, ollamaStream: streamOllamaChat });
	const localProviderIds = localModels.ids;
	pi.registerCommand?.("local-models", {
		description: "Show, add or remove local and self-hosted inference servers (LM Studio, Ollama, llama.cpp, any OpenAI-compatible server)",
		handler: localModelsHandler(localModels, {
			reservedIds: (ctx: ExtensionContext) => new Set([
				...reservedProviderIds,
				...ctx.modelRegistry.getAll().map(model => model.provider),
				...(ctx.modelRegistry.getRegisteredProviderIds?.() ?? []),
			]),
			save: async (config: LocalModelsSetting, ctx: ExtensionContext) => {
				const settings = SettingsManager.create(ctx.cwd, AGENT_DIR);
				if (typeof settings.setLocalModels !== "function") throw new Error("this YunusPi core cannot save local server settings; run yunuspi update");
				settings.drainErrors();
				settings.setLocalModels(config);
				await settings.flush();
				if (settings.drainErrors().length) throw new Error(`the settings file ${join(AGENT_DIR, "settings.json")} is not writable or not valid JSON`);
			},
		}),
	});
	pi.registerCommand?.("catalog-status", {
		description:"Show model-list age and failures; add refresh to update the selected provider's list",
		handler: async (args: string, ctx: ExtensionContext) => {
      if (args.trim() && args.trim() !== 'refresh') { ctx.ui.notify('Usage: /catalog-status [refresh]', 'info'); return; }
      if (args.trim() === 'refresh') {
        if (process.env.PI_OFFLINE === "1" || !ctx.model?.provider) { ctx.ui.notify('Model-list refresh needs an online session and a selected provider.', 'warning'); return; }
        try { await refreshDirectory(refreshController.signal, true); await ctx.modelRegistry.refresh({ allowNetwork: true, force: true, providers: [ctx.model.provider] }); }
        catch { ctx.ui.notify('Model-list refresh failed; the saved list remains available.', 'error'); }
        catalogStatus(ctx);
      }
			const rows = catalogDiagnostics();
			if (ctx.hasUI) ctx.ui.notify(rows.length ? rows.map(row => `${row.provider}: ${row.source}; ${formatCatalogAge(row.ageMs)}; ${row.stale ? "stale" : "fresh"}${row.failure ? `; ${row.failure}` : ""}; facts ${row.facts}`).join("\n") + '\nRefresh the selected provider: /catalog-status refresh' : "Catalog has not been observed in this process.", "info");
		},
	});
	for (const [providerId, meta] of [
		["openrouter", "OpenRouter"],
		["orcarouter", "OrcaRouter"],
		["together", "Together AI"],
		["friendli", "Friendli"],
		["cerebras", "Cerebras"],
		["deepseek", "DeepSeek"],
		["longcat", "LongCat"],
		["ant-ling", "Ant Ling"],
		["runinfra", "RunInfra"],
		["meta", "Meta"],
	] as const) {
		const wire = wireFor(providerId);
		pi.registerProvider(providerId, {
			name: meta,
			...PROVIDER_AUTH[providerId],
			baseUrl: wire.baseUrl,
			api: wire.api,
			refreshModels: refreshFor(providerId),
		} satisfies ProviderConfig);
	}
	// Every other configured provider is asked for its own list; what it
	// returns is added to the models the user defined, never put in their place.
	const discoveredProviderIds = process.env.PI_MODEL_DISCOVERY === "off" ? [] : discoverableProviders(localProviderIds);
	for (const providerId of discoveredProviderIds) {
		const wire = wireFor(providerId);
		pi.registerProvider(providerId, { baseUrl: wire.baseUrl, api: wire.api, additive: true, refreshModels: refreshFor(providerId) } satisfies ProviderConfig);
	}
	// Auto-fresh so new models appear without `pi update --models` or manual
	// work: every session start triggers a non-blocking network refresh scoped
	// to live adapters and available native providers. Per-provider TTLs guard
	// the fetches, so frequent boots cost one cached list read, not I/O.
	// Discovery belongs to the interactive parent; each child already receives
	// the model catalog. Do not fan out background requests per worker/session.
	const automaticRefreshAllowed = () => process.env.PI_OFFLINE !== "1" && process.env.PI_SUBAGENT_CHILD !== "1";
    const refreshScope = (ctx: ExtensionContext) => [...new Set([
        ...REFRESHER_IDS, ...localProviderIds, ...discoveredProviderIds,
        ...(ctx.modelRegistry.getAvailable?.() ?? []).map(model => model.provider),
        ...(ctx.model ? [ctx.model.provider] : []),
    ])];
	let sessionGeneration = 0;
 let refreshController = new AbortController();
	let lastRouterRefresh = 0;
	let routerRefreshPending = false;
	// When each provider last had a refresh requested, so a model switch asks
	// only for a provider that no refresh in this session has covered recently.
	const providerRefreshedAt = new Map<string, number>();
	const markRefreshed = (ctx: ExtensionContext) => {
		const requestedAt = Date.now();
		for (const provider of refreshScope(ctx)) providerRefreshedAt.set(provider, requestedAt);
	};
	const failedRegistryRefresh = (ctx: ExtensionContext) => {
		const cached = loadCache();
		for (const provider of REFRESHER_IDS) {
			const previous = catalogHealth.get(provider);
			catalogHealth.set(provider,{source:previous?.source ?? (cached.providers[provider] ? "cache" : "fallback"),observedAt:previous?.observedAt ?? cached.providers[provider]?.ts ?? 0,failure:"registry refresh failed"});
		}
		catalogStatus(ctx);
	};
	// A new directory copy changes limits and prices without any provider
	// request: republish the saved catalogs once so the session sees them.
	const refreshFacts = (ctx: ExtensionContext, generation: number) => {
		const signal = refreshController.signal;
		void refreshDirectory(signal).then((saved) => saved && generation === sessionGeneration
			? ctx.modelRegistry.refresh({ allowNetwork: false, providers: refreshScope(ctx), signal }) : undefined)
			.then(() => { if (generation === sessionGeneration) outputLimitStatus(ctx); }, () => {});
	};
	pi.on("session_start", (_event, ctx) => {
  refreshController.abort(); refreshController = new AbortController();
		const generation = ++sessionGeneration;
		routerRefreshPending = false;
		lastRouterRefresh = Date.now();
		providerRefreshedAt.clear();
		if (!automaticRefreshAllowed()) { outputLimitStatus(ctx); return; }
		routerRefreshPending = true;
		markRefreshed(ctx);
		refreshFacts(ctx, generation);
		void ctx.modelRegistry
			.refresh({ allowNetwork: true, providers: refreshScope(ctx), signal: refreshController.signal })
			.then(() => { if (generation === sessionGeneration) outputLimitStatus(ctx); })
			.catch(() => { if (generation === sessionGeneration) failedRegistryRefresh(ctx); })
			.finally(() => { if (generation === sessionGeneration) routerRefreshPending = false; });
		outputLimitStatus(ctx);
	});
	// Refresh discovery during long sessions without timers, inference probes,
	// or waiting on the next provider request. One bounded attempt per interval.
	const refreshDuringSession = (_event: unknown, ctx: ExtensionContext) => {
		if (!automaticRefreshAllowed()) return;
		const timestamp = Date.now();
		if (routerRefreshPending || timestamp - lastRouterRefresh < ROUTER_CATALOG_TTL_MS) return;
		lastRouterRefresh = timestamp;
		routerRefreshPending = true;
		markRefreshed(ctx);
		const generation = sessionGeneration;
		refreshFacts(ctx, generation);
		void ctx.modelRegistry.refresh({allowNetwork: true, providers: refreshScope(ctx), signal: refreshController.signal})
			.then(() => { if (generation === sessionGeneration) outputLimitStatus(ctx); })
			.catch(() => { if (generation === sessionGeneration) failedRegistryRefresh(ctx); })
			.finally(() => { if (generation === sessionGeneration) routerRefreshPending = false; });
	};
	pi.on("before_agent_start", refreshDuringSession);
	pi.on("turn_end", refreshDuringSession);
	// A model picked mid-session may belong to a provider no refresh has covered
	// yet: ask for that one provider, within the same per-provider interval,
	// without waiting for the switch or for the next turn-boundary refresh.
	pi.on("model_select", (event, ctx) => {
		outputLimitStatus(ctx);
		const provider = event.model?.provider;
		if (!provider || !automaticRefreshAllowed()) return;
		const requestedAt = Date.now();
		if (requestedAt - (providerRefreshedAt.get(provider) ?? 0) < ROUTER_CATALOG_TTL_MS) return;
		providerRefreshedAt.set(provider, requestedAt);
		const generation = sessionGeneration;
		void ctx.modelRegistry
			.refresh({ allowNetwork: true, providers: [provider], signal: refreshController.signal })
			.then(() => { if (generation === sessionGeneration) outputLimitStatus(ctx); })
			.catch(() => { if (generation === sessionGeneration) failedRegistryRefresh(ctx); });
	});
	pi.on("session_shutdown", (_event, ctx) => { sessionGeneration++; refreshController.abort(); if (ctx.hasUI) { ctx.ui.setStatus("model-output-limit", undefined); ctx.ui.setStatus("model-catalog", undefined); } });
}
