/**
 * Local and self-hosted inference servers: LM Studio, Ollama, llama.cpp and
 * any OpenAI-compatible server (vLLM, SGLang, LocalAI, Jan, TabbyAPI,
 * KoboldCpp, MLX ...), on this computer, on the LAN or remote.
 *
 * Owner rule: no automatic local inference. Listing is automatic: LM Studio and
 * Ollama are found on this computer (local-installs.ts) and their models are
 * read from metadata endpoints that never trigger a load (LM Studio
 * /api/v1|v0/models, Ollama /api/tags and /api/show, llama.cpp /props and
 * /v1/models, generic /v1/models) or from disk when the server is not running.
 * Starting a server happens only when the user asks (/local-models start, the
 * desktop Start button), and a model is loaded only as a consequence of the
 * user sending a prompt to a model they picked (loadOnUse). Nothing here
 * downloads a model or routes work to a local model by itself.
 *
 * The pure functions here (readLocalServers, validateLocalServer,
 * probeLocalServer, suggestLocalServerId) have no dependency on the harness
 * core, so the desktop's main process imports them directly.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { boundedContextLimit, positiveTokenLimit } from './context-limits.ts';
import { detectLocalInstalls, isLoopbackHostname, localEndpoints, NOT_A_CHAT_MODEL, startLocalServer, type InstallDeps, type InstallKind, type LocalInstall } from './local-installs.ts';
/** The api id of Ollama's native chat. Its stream lives in ollama-chat.ts and is handed in by the extension entry, so
 * this file stays importable without the harness's ai package (the desktop main process loads it for Settings). */
export const OLLAMA_CHAT_API = 'ollama-chat';
import { sessionObservability } from './session-observability.ts';

export { detectLocalInstalls, localEndpoints, startLocalServer } from './local-installs.ts';
export type { InstalledModel, LocalInstall } from './local-installs.ts';

export const LOCAL_KINDS = ['lmstudio', 'ollama', 'llamacpp', 'openai', 'anthropic'] as const;
export type LocalKind = (typeof LOCAL_KINDS)[number];
const KIND_LABEL: Record<LocalKind, string> = { lmstudio: 'LM Studio', ollama: 'Ollama', llamacpp: 'llama.cpp', openai: 'OpenAI-compatible', anthropic: 'Anthropic-compatible' };

/**
 * Below this many tokens of context a YunusPi turn does not fit. Measured
 * 2026-12-10 with agent/scripts/cache-probe.mjs: the request head (system
 * prompt 28,947 chars + 21 tool schemas 19,136 chars) is 48,083 characters,
 * about 12k to 16k tokens; compaction reserves 16,384 tokens for the summary
 * and the reply (DEFAULT_COMPACTION_SETTINGS). Together they fill 32,768.
 * Smaller windows stay listed, marked in the model name.
 */
export const MIN_USEFUL_CONTEXT = 32_768;

/**
 * The context a model that is not loaded yet is registered with, and later loaded with, unless the server or the model
 * says otherwise. The model's own maximum still caps it.
 */
export const DEFAULT_LOCAL_CONTEXT = 65_536;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ROWS = 256;
/** Models a server setting may list by hand. */
export const MAX_MANUAL_MODELS = 64;
/** More configured servers than this are ignored. */
export const MAX_SERVERS = 32;
const MAX_METADATA_BYTES = 2_000_000;

/** The two servers checked on this computer when autoDetect is on. Their ids are kept: saved sessions refer to them. */
const IMPLICIT_SERVERS: ReadonlyArray<{ id: string; name: string; kind: LocalKind; baseUrl: string }> = [
  { id: 'lmstudio', name: 'LM Studio', kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234' },
  { id: 'ollama-local', name: 'Ollama Local', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
];
const IMPLICIT_IDS: ReadonlySet<string> = new Set(IMPLICIT_SERVERS.map((server) => server.id));

const isRecord = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function loopbackBase(value: string): URL | undefined {
  try {
    const u = new URL(value);
    const h = u.hostname;
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return;
    if (isLoopbackHostname(h)) return u;
  } catch {}
}

/** A model listed by hand in a server setting: for a server with no model list, or to add an id it lacks. */
export interface ManualModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  vision?: boolean;
  reasoning?: boolean;
}

/** One entry of settings.json localModels.servers, as written. */
export interface LocalServerSetting {
  id: string;
  name?: string;
  kind: LocalKind;
  baseUrl: string;
  contextWindow?: number;
  maxTokens?: number;
  vision?: boolean;
  reasoning?: boolean;
  models?: ManualModel[];
  enabled?: boolean;
}

/** A server as used at run time: the setting plus the models.json provider entry of the same id. */
export interface LocalServer {
  id: string;
  name: string;
  kind: LocalKind;
  /** As configured, without a trailing slash. */
  baseUrl: string;
  /** The base that chat requests use: the OpenAI-compatible one, or the Anthropic one without /v1. */
  apiBase: string;
  /** The server root, where /api/ps, /props and similar live. */
  root: string;
  /** Found by autoDetect rather than configured; loopback only. */
  implicit: boolean;
  enabled: boolean;
  contextWindow?: number;
  maxTokens?: number;
  vision: boolean;
  reasoning: boolean;
  models?: ManualModel[];
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  modelOverrides?: Record<string, any>;
}

export interface LocalServerIssue {
  id?: string;
  message: string;
}

export interface LocalModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  tooSmall: boolean;
  [field: string]: unknown;
}

export interface LocalProbe {
  ok: boolean;
  /** The server did not answer at all: not running, wrong address, or too slow. */
  absent?: boolean;
  /** The server answered 401 or 403: it wants a key, or a different one. */
  refused?: boolean;
  error?: string;
  models: LocalModel[];
  /** Things worth telling the user although the probe worked. */
  notes: string[];
}

type Validation = { ok: true; server: LocalServerSetting } | { ok: false; error: string };

/** Split a URL into what the OpenAI wire and the server's own endpoints need. */
function parseEndpoint(kind: LocalKind, value: unknown, loopbackOnly: boolean): { baseUrl: string; apiBase: string; root: string } | { error: string } {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return { error: 'baseUrl is required, for example http://gpu-box.example:8000/v1' };
  let url: URL;
  try { url = new URL(value.trim()); } catch { return { error: 'baseUrl is not a valid URL' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'baseUrl must start with http:// or https://' };
  if (url.username || url.password) return { error: 'baseUrl must not contain a user name or password; store a key with /login <id>' };
  if (url.search || url.hash) return { error: 'baseUrl must not contain a query or a fragment' };
  if (loopbackOnly && !loopbackBase(url.href)) return { error: 'automatic detection only checks this computer (localhost, 127.x.x.x, ::1)' };
  // Cloud metadata services live here; no inference server does.
  if (/^169\.254\./.test(url.hostname)) return { error: 'baseUrl points at a link-local address (169.254.x.x)' };
  const pathname = url.pathname.replace(/\/+$/, '');
  const v1 = /\/v1$/.test(pathname);
  const root = url.origin + (v1 ? pathname.slice(0, -3) : pathname);
  return {
    baseUrl: url.origin + pathname,
    // A generic server may serve under any prefix, so only an empty path gets /v1 added. Anthropic's client adds /v1 itself.
    apiBase: kind === 'anthropic' ? root : url.origin + (kind === 'openai' ? pathname || '/v1' : v1 ? pathname : `${pathname}/v1`),
    root,
  };
}

function wholeNumber(value: unknown, label: string): { value?: number } | { error: string } {
  if (value === undefined || value === null) return {};
  const parsed = positiveTokenLimit(value);
  if (parsed === undefined || parsed > 10_000_000) return { error: `${label} must be a whole number of tokens, 1 to 10000000` };
  return { value: parsed };
}

/** The hand-written model list of a server, canonical, or what is wrong with it. */
function validateManualModels(value: unknown): { models?: ManualModel[] } | { error: string } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) return { error: 'models must be a list of model ids, or objects with an id' };
  if (value.length > MAX_MANUAL_MODELS) return { error: `models can hold up to ${MAX_MANUAL_MODELS} entries` };
  const seen = new Set<string>();
  const models: ManualModel[] = [];
  for (const entry of value) {
    const item = typeof entry === 'string' ? { id: entry } : entry;
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 256 || /[\u0000-\u001f]/.test(item.id)) return { error: 'each model needs an id of 1 to 256 characters of text' };
    const id = item.id.trim();
    if (seen.has(id)) return { error: `model "${id.slice(0, 60)}" is listed twice` };
    seen.add(id);
    if (item.name !== undefined && (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 80 || /[\u0000-\u001f]/.test(item.name))) return { error: `the name of model "${id.slice(0, 60)}" must be 1 to 80 characters of text` };
    const context = wholeNumber(item.contextWindow, `contextWindow of model "${id.slice(0, 60)}"`);
    if ('error' in context) return { error: context.error };
    const output = wholeNumber(item.maxTokens, `maxTokens of model "${id.slice(0, 60)}"`);
    if ('error' in output) return { error: output.error };
    for (const flag of ['vision', 'reasoning'] as const) {
      if (item[flag] !== undefined && typeof item[flag] !== 'boolean') return { error: `${flag} of model "${id.slice(0, 60)}" must be true or false` };
    }
    models.push({
      id,
      ...(item.name === undefined ? {} : { name: item.name.trim() }),
      ...(context.value ? { contextWindow: context.value } : {}),
      ...(output.value ? { maxTokens: output.value } : {}),
      ...(typeof item.vision === 'boolean' ? { vision: item.vision } : {}),
      ...(typeof item.reasoning === 'boolean' ? { reasoning: item.reasoning } : {}),
    });
  }
  return { models };
}

/**
 * Check one server before it is written or used. `reservedIds` are provider
 * ids the harness already has that are not local servers; `takenIds` are ids
 * of servers already in the list being built. Returns the canonical setting.
 */
export function validateLocalServer(input: unknown, options: { reservedIds?: ReadonlySet<string>; takenIds?: ReadonlySet<string>; loopbackOnly?: boolean } = {}): Validation {
  if (!isRecord(input)) return { ok: false, error: 'A server must be an object with id, kind and baseUrl' };
  const { id, name, kind } = input;
  if (!LOCAL_KINDS.includes(kind as LocalKind)) return { ok: false, error: `kind must be one of ${LOCAL_KINDS.join(', ')}` };
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { ok: false, error: 'id must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit' };
  if (!IMPLICIT_IDS.has(id) && options.reservedIds?.has(id)) return { ok: false, error: `id "${id}" is already a provider; choose another id` };
  if (options.takenIds?.has(id)) return { ok: false, error: `a server with id "${id}" already exists` };
  const endpoint = parseEndpoint(kind as LocalKind, input.baseUrl, options.loopbackOnly === true);
  if ('error' in endpoint) return { ok: false, error: endpoint.error };
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\u0000-\u001f]/.test(name))) return { ok: false, error: 'name must be 1 to 80 characters of text' };
  const context = wholeNumber(input.contextWindow, 'contextWindow');
  if ('error' in context) return { ok: false, error: context.error };
  const output = wholeNumber(input.maxTokens, 'maxTokens');
  if ('error' in output) return { ok: false, error: output.error };
  for (const flag of ['vision', 'reasoning', 'enabled'] as const) {
    if (input[flag] !== undefined && typeof input[flag] !== 'boolean') return { ok: false, error: `${flag} must be true or false` };
  }
  const manual = validateManualModels(input.models);
  if ('error' in manual) return { ok: false, error: manual.error };
  return {
    ok: true,
    server: {
      id,
      ...(name === undefined ? {} : { name: name.trim() }),
      kind: kind as LocalKind,
      baseUrl: endpoint.baseUrl,
      ...(context.value ? { contextWindow: context.value } : {}),
      ...(output.value ? { maxTokens: output.value } : {}),
      ...(input.vision === true ? { vision: true } : {}),
      ...(input.reasoning === true ? { reasoning: true } : {}),
      ...(manual.models?.length ? { models: manual.models } : {}),
      ...(input.enabled === false ? { enabled: false } : {}),
    },
  };
}

/** An id for a server the user did not name: kind and address, made unique. */
export function suggestLocalServerId(kind: LocalKind, baseUrl: string, takenIds: ReadonlySet<string> = new Set()): string {
  let address = '';
  try {
    const url = new URL(baseUrl);
    address = `${url.hostname}${url.port ? `-${url.port}` : ''}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  } catch {}
  const stem = `${kind}${address ? `-${address}` : ''}`.slice(0, 36).replace(/-+$/, '');
  let candidate = stem;
  for (let n = 2; takenIds.has(candidate); n++) candidate = `${stem}-${n}`;
  return candidate;
}

/**
 * The settings.json block `localModels` and the models.json providers of the
 * same ids, merged into the list of servers to use, plus what was wrong with
 * entries that were left out. Never throws on bad input.
 */
export function readLocalServers(settings: unknown, modelsJson: unknown, options: { reservedIds?: ReadonlySet<string>; endpoints?: Partial<Record<InstallKind, string>> } = {}): { servers: LocalServer[]; issues: LocalServerIssue[]; autoDetect: boolean } {
  const issues: LocalServerIssue[] = [];
  const block = isRecord(settings) ? settings.localModels : undefined;
  if (block !== undefined && !isRecord(block)) issues.push({ message: 'localModels in settings.json must be an object' });
  const config = isRecord(block) ? block : {};
  if (config.autoDetect !== undefined && typeof config.autoDetect !== 'boolean') issues.push({ message: 'localModels.autoDetect must be true or false; automatic detection stays on' });
  const autoDetect = config.autoDetect !== false;
  const providers = isRecord(modelsJson) && isRecord(modelsJson.providers) ? modelsJson.providers : {};
  const fromModelsJson = (id: string) => {
    const entry = providers[id];
    if (!isRecord(entry)) return {};
    return {
      ...(typeof entry.api === 'string' ? { api: entry.api } : {}),
      ...(typeof entry.apiKey === 'string' ? { apiKey: entry.apiKey } : {}),
      ...(isRecord(entry.headers) ? { headers: entry.headers } : {}),
      ...(isRecord(entry.compat) ? { compat: entry.compat } : {}),
      ...(isRecord(entry.modelOverrides) ? { modelOverrides: entry.modelOverrides } : {}),
    };
  };
  const servers: LocalServer[] = [];
  const build = (setting: LocalServerSetting, implicit: boolean): void => {
    const endpoint = parseEndpoint(setting.kind, setting.baseUrl, implicit);
    if ('error' in endpoint) { issues.push({ id: setting.id, message: endpoint.error }); return; }
    servers.push({
      id: setting.id,
      name: setting.name ?? `${KIND_LABEL[setting.kind]} (${new URL(endpoint.baseUrl).host})`,
      kind: setting.kind,
      ...endpoint,
      implicit,
      enabled: setting.enabled !== false,
      ...(setting.contextWindow ? { contextWindow: setting.contextWindow } : {}),
      ...(setting.maxTokens ? { maxTokens: setting.maxTokens } : {}),
      vision: setting.vision === true,
      reasoning: setting.reasoning === true,
      ...(setting.models ? { models: setting.models } : {}),
      ...fromModelsJson(setting.id),
    });
  };
  const configured = Array.isArray(config.servers) ? config.servers : config.servers === undefined ? [] : (issues.push({ message: 'localModels.servers must be a list' }), []);
  const taken = new Set<string>();
  for (const entry of configured.slice(0, MAX_SERVERS)) {
    const checked = validateLocalServer(entry, { reservedIds: options.reservedIds, takenIds: taken });
    if (!checked.ok) { issues.push({ ...(isRecord(entry) && typeof entry.id === 'string' ? { id: entry.id } : {}), message: checked.error }); continue; }
    taken.add(checked.server.id);
    build(checked.server, false);
  }
  if (configured.length > MAX_SERVERS) issues.push({ message: `only the first ${MAX_SERVERS} servers are used` });
  if (autoDetect) {
    for (const implicit of IMPLICIT_SERVERS) {
      if (taken.has(implicit.id)) continue;
      // models.json has always been able to move the probe, but only along the loopback interface; otherwise the port the
      // installed program is set to use (local-installs.ts) replaces the default.
      const moved = isRecord(providers[implicit.id]) ? providers[implicit.id].baseUrl : undefined;
      build({ ...implicit, baseUrl: typeof moved === 'string' ? moved : options.endpoints?.[implicit.kind as InstallKind] ?? implicit.baseUrl }, true);
    }
  }
  return { servers, issues, autoDetect };
}

/** settings.json and models.json from the agent folder; a missing file is empty, an unreadable one is reported. */
export function loadLocalConfig(agentDir: string): { settings: any; modelsJson: any; issues: LocalServerIssue[] } {
  const issues: LocalServerIssue[] = [];
  const read = (file: string) => {
    try { return JSON.parse(readFileSync(path.join(agentDir, file), 'utf8').replace(/^﻿/, '')); }
    catch (error: any) {
      if (error?.code !== 'ENOENT') issues.push({ message: `${file} could not be read: ${error?.message ?? error}` });
      return {};
    }
  };
  return { settings: read('settings.json'), modelsJson: read('models.json'), issues };
}

const compat = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStrictMode: false, supportsLongCacheRetention: false, maxTokensField: 'max_tokens' };

/** A GET, or a POST of JSON when a body is given; the answer is parsed JSON. */
type Ask = (url: string, body?: unknown) => Promise<any>;
interface Candidate {
  id: string;
  display: string;
  /** The context the server really allocated. */
  reported?: number;
  /** Not loaded, or not sized by the server: the window is the one asked for, up to `ceiling`. */
  onDemand?: boolean;
  /** The most the model supports, from the server's own metadata. */
  ceiling?: number;
  /** A context length written for this model in the server's models list. */
  configured?: number;
  maxTokens?: number;
  vision?: boolean;
  reasoning?: boolean;
  /** Written by hand for this model; true or false, it wins over the server's setting and what the server reports. */
  declaredVision?: boolean;
  declaredReasoning?: boolean;
  untrained?: boolean;
}

/** What /api/show says about one Ollama model. */
interface OllamaFacts { chat: boolean; ceiling?: number; vision: boolean; reasoning: boolean; untrained: boolean }
/** Facts per `name@digest`, so a refresh asks only about models that are new or changed. */
export type OllamaFactsMemory = Map<string, OllamaFacts>;
const OLLAMA_SHOW_CONCURRENCY = 4;
const OVERALL_PROBE_MS = 30_000;

const usableId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;

function ollamaFacts(body: any): OllamaFacts {
  const info = isRecord(body?.model_info) ? body.model_info : {};
  const architecture = typeof info['general.architecture'] === 'string' ? info['general.architecture'] : undefined;
  const key = architecture && `${architecture}.context_length` in info ? `${architecture}.context_length` : Object.keys(info).find((name) => name.endsWith('.context_length'));
  const capabilities: unknown[] | undefined = Array.isArray(body?.capabilities) ? body.capabilities : undefined;
  return {
    // Servers before capabilities existed say nothing; the name check has already kept embedding models out.
    chat: capabilities ? capabilities.includes('completion') && !capabilities.includes('embedding') : true,
    ...(key ? { ceiling: positiveTokenLimit(info[key]) } : {}),
    vision: capabilities?.includes('vision') === true,
    reasoning: capabilities?.includes('thinking') === true,
    untrained: capabilities ? !capabilities.includes('tools') : false,
  };
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]); }
  }));
  return results;
}

/** What each kind's metadata endpoints say. `reported` is the context the server really allocated, never the architecture maximum. */
async function discover(server: LocalServer, ask: Ask, memory?: OllamaFactsMemory): Promise<{ candidates: Candidate[]; notes: string[] }> {
  const notes: string[] = [];
  const candidates: Candidate[] = [];
  const rowsOf = (body: any, ...keys: string[]): any[] => {
    for (const key of keys) if (Array.isArray(body?.[key])) return body[key].slice(0, MAX_ROWS);
    throw Error('Malformed local model list');
  };
  const list = async (): Promise<void> => {
    if (server.kind === 'lmstudio') {
      let body;
      try { body = await ask(`${server.root}/api/v1/models`); }
      catch (error: any) { if (error.status !== 404) throw error; body = await ask(`${server.root}/api/v0/models`); }
      for (const row of rowsOf(body, 'models', 'data')) {
        if (!isRecord(row) || (row.type !== 'llm' && row.type !== 'vlm')) continue;
        const key = row.key ?? row.id;
        const display = typeof row.display_name === 'string' && row.display_name ? row.display_name : key;
        const ceiling = positiveTokenLimit(row.max_context_length);
        const traits = { vision: row.capabilities?.vision === true || row.type === 'vlm', untrained: row.capabilities?.trained_for_tool_use === false };
        const instances = Array.isArray(row.loaded_instances) ? row.loaded_instances : row.state === 'loaded' ? [{ id: row.id, config: { context_length: row.loaded_context_length } }] : [];
        // A loaded model is asked for by its instance id and has the context it was loaded with; one that is not loaded
        // is listed by its key and loaded, with the window below, when the user sends it a prompt.
        for (const instance of instances.slice(0, 64)) {
          if (!isRecord(instance) || !usableId(instance.id)) continue;
          const reported = positiveTokenLimit(instance.config?.context_length);
          candidates.push(reported ? { id: instance.id, display: display ?? instance.id, reported, ...traits } : { id: instance.id, display: display ?? instance.id, onDemand: true, ceiling, ...traits });
        }
        if (!instances.length && usableId(key)) candidates.push({ id: key, display: display ?? key, onDemand: true, ceiling, ...traits });
      }
    } else if (server.kind === 'ollama') {
      // Ollama's OpenAI endpoint ignores num_ctx, so every Ollama model is asked through the native chat API, which
      // carries the context of each request. Installed models are listed with a window up to their own maximum.
      const listed: Array<{ id: string; key?: string }> = [];
      for (const row of rowsOf(await ask(`${server.root}/api/tags`), 'models')) {
        const id = isRecord(row) ? row.name ?? row.model : undefined;
        if (usableId(id) && !NOT_A_CHAT_MODEL.test(id)) listed.push({ id, ...(typeof row.digest === 'string' && row.digest ? { key: `${id}@${row.digest}` } : {}) });
      }
      let unreadable = 0;
      const facts = await mapLimit(listed, OLLAMA_SHOW_CONCURRENCY, async ({ id, key }) => {
        const known = key ? memory?.get(key) : undefined;
        if (known) return known;
        try {
          const found = ollamaFacts(await ask(`${server.root}/api/show`, { model: id }));
          if (key) memory?.set(key, found);
          return found;
        } catch { unreadable++; return undefined; }
      });
      if (memory) {
        const live = new Set(listed.flatMap((entry) => (entry.key ? [entry.key] : [])));
        for (const key of [...memory.keys()]) if (!live.has(key)) memory.delete(key);
      }
      if (unreadable) notes.push(`The details of ${unreadable} model${unreadable === 1 ? '' : 's'} could not be read; they are listed with the default context length.`);
      listed.forEach(({ id }, index) => {
        const found = facts[index];
        if (found && !found.chat) return;
        candidates.push({ id, display: id, onDemand: true, ceiling: found?.ceiling, vision: found?.vision, reasoning: found?.reasoning, untrained: found?.untrained });
      });
    } else if (server.kind === 'anthropic') {
      for (const row of rowsOf(await ask(`${server.root}/v1/models?limit=1000`), 'data')) {
        const id = isRecord(row) ? row.id : undefined;
        if (!usableId(id)) continue;
        candidates.push({ id, display: typeof row.display_name === 'string' && row.display_name ? row.display_name : id, reported: positiveTokenLimit(row.max_input_tokens) });
      }
    } else {
      const body = await ask(`${server.apiBase}/models`);
      let reported: number | undefined;
      if (server.kind === 'llamacpp') {
        try {
          const props = await ask(`${server.root}/props`);
          reported = positiveTokenLimit(props?.default_generation_settings?.n_ctx ?? props?.n_ctx);
        } catch {
          // Older builds have no /props; a configured contextWindow covers it, and assemble() says so otherwise.
        }
      }
      for (const row of rowsOf(body, 'data', 'models')) {
        const id = isRecord(row) ? row.id ?? row.name ?? row.model : undefined;
        if (!usableId(id) || NOT_A_CHAT_MODEL.test(id)) continue;
        // vLLM reports the length it serves as max_model_len. context_length and context_window on a generic /models row
        // can be the architecture maximum, which the server may not have allocated, so they are never trusted.
        candidates.push({ id, display: id, reported: server.kind === 'llamacpp' ? reported : positiveTokenLimit(row.max_model_len) });
      }
    }
  };
  try { await list(); }
  catch (error: any) {
    // A server with no list endpoint is fine when its models were written down.
    if (!server.models?.length || (error?.status !== 404 && error?.status !== 405)) throw error;
  }
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  for (const entry of server.models ?? []) {
    let candidate = byId.get(entry.id);
    if (!candidate) { candidate = { id: entry.id, display: entry.id }; candidates.push(candidate); byId.set(entry.id, candidate); }
    Object.assign(candidate, {
      ...(entry.name ? { display: entry.name } : {}),
      ...(entry.contextWindow ? { configured: entry.contextWindow } : {}),
      ...(entry.maxTokens ? { maxTokens: entry.maxTokens } : {}),
      ...(entry.vision === undefined ? {} : { declaredVision: entry.vision }),
      ...(entry.reasoning === undefined ? {} : { declaredReasoning: entry.reasoning }),
    });
  }
  return { candidates, notes };
}

/** The wire a server's models are asked through. Ollama has its own, so the context travels with each request. */
function wireOf(server: LocalServer): { api: string; baseUrl: string } {
  if (server.kind === 'ollama' && (server.api === undefined || server.api === OLLAMA_CHAT_API)) return { api: OLLAMA_CHAT_API, baseUrl: server.root };
  return { api: server.api ?? (server.kind === 'anthropic' ? 'anthropic-messages' : 'openai-completions'), baseUrl: server.apiBase };
}

/** `offline` names the state of a server that is not running; its models come from disk. */
function assemble(server: LocalServer, candidates: Candidate[], notes: string[], offline?: string): LocalModel[] {
  const local = loopbackBase(server.apiBase) !== undefined;
  const scope = offline ?? (local ? 'local' : 'self-hosted');
  const wire = wireOf(server);
  const models = new Map<string, LocalModel>();
  let skipped = 0;
  for (const candidate of candidates) {
    const explicit = server.modelOverrides?.[candidate.id] ?? {};
    // A configured value can only lower what the server reports; it fills in when the server reports nothing.
    const configured = boundedContextLimit(explicit.contextWindow, candidate.configured, server.contextWindow);
    const contextWindow = candidate.onDemand ? boundedContextLimit(configured ?? DEFAULT_LOCAL_CONTEXT, candidate.ceiling) : boundedContextLimit(configured, candidate.reported);
    if (!contextWindow) { skipped++; continue; }
    const output = positiveTokenLimit(explicit.maxTokens) ?? candidate.maxTokens ?? server.maxTokens ?? Math.min(8192, Math.max(512, Math.floor(contextWindow / 4)));
    const tooSmall = contextWindow < MIN_USEFUL_CONTEXT;
    models.set(candidate.id, {
      id: candidate.id,
      name: `${candidate.display} (${scope}, ${contextWindow} context${candidate.untrained ? '; tool use untrained' : ''}${tooSmall ? '; too small for YunusPi' : ''})`,
      api: wire.api,
      reasoning: candidate.declaredReasoning ?? (server.reasoning || candidate.reasoning === true),
      input: candidate.declaredVision ?? (server.vision || candidate.vision) ? ['text', 'image'] : ['text'],
      // A model on this computer costs nothing; one on another host may bill, so its price is not claimed.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...(local ? { knownFree: true } : {}) },
      ...explicit,
      _piAllocatedContext: candidate.reported,
      contextWindow,
      maxTokens: Math.min(output, contextWindow),
      ...(wire.api === 'openai-completions' ? { compat: { ...compat, ...server.compat, ...explicit.compat } } : {}),
      tooSmall,
    });
  }
  if (skipped) notes.push(`${skipped} model${skipped === 1 ? '' : 's'} skipped: the server does not report the context length it serves. Set a context length for this server.`);
  return [...models.values()];
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A models.json value: a literal, $NAME or ${NAME} from the environment, $$ for a dollar sign. */
function expandEnvironment(text: string): { value: string } | { missing: string } {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') { out += text[i]; continue; }
    const next = text[i + 1];
    if (next === '$' || next === '!') { out += next; i++; continue; }
    let name: string | undefined;
    let end = i;
    if (next === '{') {
      const close = text.indexOf('}', i + 2);
      const candidate = close < 0 ? undefined : text.slice(i + 2, close);
      if (candidate !== undefined && ENV_NAME.test(candidate)) { name = candidate; end = close; }
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
      if (match) { name = match[0]; end = i + match[0].length; }
    }
    if (!name) { out += '$'; continue; }
    const value = process.env[name];
    if (!value) return { missing: name };
    out += value;
    i = end;
  }
  return { value: out };
}

/**
 * The headers the registered provider sends for this server: its models.json headers, resolved the way the harness
 * resolves them, and the stored key as a bearer token (a header of the same name wins). A `!command` value is never
 * run by a probe; the user is told to use an environment variable instead.
 */
function requestHeaders(server: LocalServer, apiKey: string | undefined): { headers?: Record<string, string> } | { error: string } {
  const headers: Record<string, string> = {};
  for (const [name, raw] of Object.entries(server.headers ?? {})) {
    if (!HEADER_NAME.test(name) || typeof raw !== 'string') return { error: `Header "${name.slice(0, 60)}" of ${server.id} is not valid. Check models.json.` };
    if (raw.startsWith('!')) return { error: `Header "${name}" of ${server.id} is a command. The model list is read without running commands; use $NAME to read an environment variable.` };
    const expanded = expandEnvironment(raw);
    if ('missing' in expanded) return { error: `Header "${name}" of ${server.id} needs the environment variable ${expanded.missing}, which is not set.` };
    if (/[\r\n\0]/.test(expanded.value)) return { error: `Header "${name}" of ${server.id} is not valid. Check models.json.` };
    headers[name] = expanded.value;
  }
  const has = (wanted: string) => Object.keys(headers).some((name) => name.toLowerCase() === wanted);
  if (apiKey && !has('authorization')) headers.Authorization = `Bearer ${apiKey}`;
  if (server.kind === 'anthropic') {
    if (apiKey && !has('x-api-key')) headers['x-api-key'] = apiKey;
    if (!has('anthropic-version')) headers['anthropic-version'] = '2023-06-01';
  }
  return Object.keys(headers).length ? { headers } : {};
}

/** A GET, or a POST of JSON when a body is given. Redirects are refused so a key stays on the host the user configured. */
async function fetchJson(url: string, init: { headers?: Record<string, string>; signal: AbortSignal; body?: unknown }): Promise<any> {
  const response = await fetch(url, {
    signal: init.signal,
    headers: init.body === undefined ? init.headers : { ...init.headers, 'content-type': 'application/json' },
    redirect: 'error',
    ...(init.body === undefined ? {} : { method: 'POST', body: JSON.stringify(init.body) }),
  });
  const reader = response.body?.getReader();
  if (!reader) throw Object.assign(Error('Empty local metadata'), response.ok ? {} : { status: response.status });
  // An error body is kept only as far as it explains the failure; a good one that is too large is refused.
  const limit = response.ok ? MAX_METADATA_BYTES : 4096;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > limit) { await reader.cancel(); if (response.ok) throw Error('Local metadata too large'); break; }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!response.ok) {
    let detail: unknown;
    try { const error = JSON.parse(text)?.error; detail = isRecord(error) ? error.message : error; } catch {}
    throw Object.assign(Error('Local metadata unavailable'), { status: response.status, ...(typeof detail === 'string' && detail.trim() ? { detail: detail.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 300) } : {}) });
  }
  return JSON.parse(text);
}

/** Read the metadata endpoints of one server. Metadata only: this never loads a model or sends a prompt. */
export async function probeLocalServer(server: LocalServer, options: { apiKey?: string; signal?: AbortSignal; memory?: OllamaFactsMemory } = {}): Promise<LocalProbe> {
  // Every request has its own time limit; the whole probe has one too, for a server with many models.
  const timeoutMs = loopbackBase(server.apiBase) ? 2000 : 5000;
  const overall = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(OVERALL_PROBE_MS)]);
  const prepared = requestHeaders(server, options.apiKey);
  if ('error' in prepared) return { ok: false, error: prepared.error, models: [], notes: [] };
  const { headers } = prepared;
  const ask: Ask = (url, body) => fetchJson(url, { headers, signal: AbortSignal.any([overall, AbortSignal.timeout(timeoutMs)]), body });
  try {
    const { candidates, notes } = await discover(server, ask, options.memory);
    return { ok: true, models: assemble(server, candidates, notes), notes };
  } catch (error: any) {
    // A refused connection or the probe timeout means the optional server is simply not running;
    // a server that answers with bad metadata is a fault worth reporting.
    const redirected = /redirect/i.test(String(error?.cause?.message ?? error?.message ?? ''));
    const absent = !redirected && error?.status === undefined && ['TypeError', 'TimeoutError', 'AbortError'].includes(error?.name);
    const status = error?.status;
    const message = redirected ? 'The server redirected the request; redirects are refused. Use the final address as baseUrl.'
      : absent ? `No answer from ${new URL(server.root).host} within ${timeoutMs / 1000} s.`
      : status === 401 || status === 403 ? `The server refused the request (HTTP ${status}). Store its key with /login ${server.id}.`
      : status === 404 ? `HTTP 404: no model list at this address. Check the kind and the baseUrl of this server.`
      : status ? `HTTP ${status} from the server's model list.`
      : error?.name === 'SyntaxError' || error?.message === 'Malformed local model list' ? 'The server answered, but not with a model list. Check the kind and the baseUrl.'
      : String(error?.message ?? error);
    return { ok: false, absent, ...(status === 401 || status === 403 ? { refused: true } : {}), error: message, models: [], notes: [] };
  }
}

export interface ServerStatus { at: number; probe: LocalProbe }

export interface LocalModelsRuntime {
  agentDir: string;
  /** Provider ids registered now. Updated in place by sync(). */
  ids: string[];
  servers: LocalServer[];
  issues: LocalServerIssue[];
  autoDetect: boolean;
  status: Map<string, ServerStatus>;
  /** LM Studio and Ollama as installed here, as of the last detection. */
  installs: LocalInstall[];
  /** The machine as detection and starting see it; real unless a test supplies one. */
  installDeps?: InstallDeps;
  /** Ollama's native chat stream, supplied where requests are made (the extension host). */
  ollamaStream?: (...args: any[]) => any;
  /** Settles when the first detection has finished, whatever it found. */
  ready: Promise<void>;
  /** Detect again (answered from the detection cache within a minute) and refill the lists of servers that are not running. */
  refreshInstalls(): Promise<LocalInstall[]>;
  /** Re-read settings.json and models.json and register, replace or remove providers to match. */
  sync(): LocalModelsRuntime;
  /** Stop watching the two files. */
  close(): void;
}

const health = (data: Record<string, unknown>) => {
  try { sessionObservability()[Symbol.for('yunus-pi.health.v1')]?.('local.refresh', data); } catch {}
};

const CACHE_FILE = 'local-models-cache.json';
const MAX_CACHE_BYTES = 2_000_000;
const MAX_CACHED_SERVERS = 64;

/** A listing belongs to one kind at one address; any other server with the same id starts empty. */
const listingSignature = (server: LocalServer) => `${server.kind}|${server.apiBase}|${server.root}`;
const isModelRow = (value: unknown): boolean =>
  isRecord(value) && usableId(value.id) && typeof value.name === 'string' && positiveTokenLimit(value.contextWindow) !== undefined && positiveTokenLimit(value.maxTokens) !== undefined;

function readCacheFile(agentDir: string): Record<string, any> {
  try {
    const text = readFileSync(path.join(agentDir, CACHE_FILE), 'utf8');
    const parsed = text.length <= MAX_CACHE_BYTES ? JSON.parse(text) : undefined;
    return isRecord(parsed) && isRecord(parsed.servers) ? parsed.servers : {};
  } catch { return {}; }
}

/** The last good listing of a server, from the file written by writeCachedModels; empty when there is none for this address. */
function readCachedModels(agentDir: string, server: LocalServer): any[] {
  const entry = readCacheFile(agentDir)[server.id];
  return isRecord(entry) && entry.signature === listingSignature(server) && Array.isArray(entry.models) ? entry.models.filter(isModelRow).slice(0, MAX_ROWS) : [];
}

/**
 * Keep the last good listing so a saved default model resolves at start-up, before any server has answered. The file
 * is replaced in one step; another session writing at the same time can only lose one entry, which the next refresh
 * writes again.
 */
function writeCachedModels(agentDir: string, server: LocalServer, models: any[]): void {
  const file = path.join(agentDir, CACHE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const servers = readCacheFile(agentDir);
    const signature = listingSignature(server);
    if (servers[server.id]?.signature === signature && JSON.stringify(servers[server.id].models) === JSON.stringify(models)) return;
    servers[server.id] = { signature, at: Date.now(), models };
    const newest = Object.entries(servers).sort(([, a], [, b]) => (Number(b?.at) || 0) - (Number(a?.at) || 0)).slice(0, MAX_CACHED_SERVERS);
    const text = JSON.stringify({ version: 1, servers: Object.fromEntries(newest) });
    if (text.length > MAX_CACHE_BYTES) return;
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // The listing is a convenience; a read-only folder only costs the head start, and the picker still works from the server.
    try { unlinkSync(temporary); } catch {}
  }
}

/** The models on disk of an installed program that is not running, named so the picker says it. */
function offlineModels(server: LocalServer, installs: LocalInstall[]): any[] {
  const install = server.implicit ? installs.find((entry) => entry.kind === server.kind) : undefined;
  if (!install?.installed) return [];
  const candidates: Candidate[] = install.models.map((model) => ({ id: model.id, display: model.display, onDemand: true, ceiling: model.maxContext, vision: model.vision, reasoning: model.reasoning, untrained: model.tools === false }));
  return assemble(server, candidates, [], `${KIND_LABEL[server.kind]} not running`).map(({ tooSmall: _tooSmall, ...model }) => model);
}

interface Registration {
  /** Cancel the refresh in flight; nothing it finishes later is published. */
  retire(): void;
  /** Fill the model list of a server that is not running from what is installed on disk. */
  seedOffline(installs: LocalInstall[]): void;
}

/**
 * One provider per server. The refresh is shared and cancellable by the last waiter only. The returned `retire`
 * retires the registration: its refresh in flight is cancelled and nothing it finishes later is published.
 */
function registerServer(pi: any, server: LocalServer, runtime: LocalModelsRuntime): Registration {
  // Until the server has answered, what the last good listing said stands in for it.
  let cache: any[] = readCachedModels(runtime.agentDir, server);
  const fromFile = cache.length > 0;
  const memory: OllamaFactsMemory = new Map();
  let last = 0;
  let consecutiveAbsent = 0;
  let lastOutcome: 'ok-models' | 'ok-empty' | 'absent' | 'unavailable' | undefined;
  let lastHealthSig: string | undefined;
  let retired = false;
  // Refreshes may be requested concurrently by startup and a manual model
  // reload. Keep the network request shared, but never let one caller's
  // cancellation abort the request for the other callers.
  let pending: { promise: Promise<any[]>; controller: AbortController; waiters: number; force: boolean } | undefined;
  const awaitRefresh = (entry: NonNullable<typeof pending>, signal?: AbortSignal): Promise<any[]> => {
    entry.waiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.waiters--;
      if (entry.waiters === 0 && !entry.controller.signal.aborted) entry.controller.abort();
    };
    if (!signal) return entry.promise.finally(release);
    if (signal.aborted) { release(); return Promise.resolve(cache); }
    const result = new Promise<any[]>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => { cleanup(); release(); resolve(cache); };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
    });
    return result.finally(release);
  };
  const detectionDone = (signal?: AbortSignal): Promise<void> =>
    signal ? Promise.race([runtime.ready, new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]) : runtime.ready;
  const fetchModels = async (ctx: any) => {
    if (retired || ctx.signal?.aborted) return cache;
    if (ctx.allowNetwork === false || process.env.PI_OFFLINE === '1') {
      // The catalog read at start-up asks no server. It still lists what the last listing or the disk says, and the
      // first detection of installed programs may not have finished yet.
      if (!cache.length && lastOutcome === undefined) await detectionDone(ctx.signal);
      return cache;
    }
    if (ctx.force) consecutiveAbsent = 0;
    const ttl = lastOutcome === 'ok-models' ? 15_000 : lastOutcome === 'ok-empty' ? 60_000
      : lastOutcome === 'absent' ? Math.min(300_000, 30_000 * Math.pow(2, Math.max(0, consecutiveAbsent - 1)))
      : 30_000;
    if (!ctx.force && lastOutcome !== undefined && Date.now() - last < ttl) return cache;
    if (pending && !pending.controller.signal.aborted) {
      if (ctx.force) pending.force = true;
      return awaitRefresh(pending, ctx.signal);
    }
    if (pending?.controller.signal.aborted) pending = undefined;
    const controller = new AbortController();
    const work = async () => {
      const apiKey = ctx.credential?.type === 'api_key' ? ctx.credential.key : undefined;
      const probe = await probeLocalServer(server, { apiKey, signal: controller.signal, memory });
      // A cancelled shared request may finish after a newer refresh has started, and a retired registration
      // (replaced or removed) may finish after its successor exists. Never let either publish.
      if (controller.signal.aborted || retired) return cache;
      runtime.status.set(server.id, { at: Date.now(), probe });
      last = Date.now();
      if (probe.ok) {
        cache = probe.models.map(({ tooSmall: _tooSmall, ...model }) => model);
        writeCachedModels(runtime.agentDir, server, cache);
        consecutiveAbsent = 0;
        lastOutcome = cache.length ? 'ok-models' : 'ok-empty';
      } else {
        cache = [];
        lastOutcome = probe.absent ? 'absent' : 'unavailable';
        if (probe.absent) {
          consecutiveAbsent++;
          // Not running: the picker still shows what is installed, and says it is not running.
          await runtime.refreshInstalls().catch(() => runtime.installs);
          if (controller.signal.aborted || retired) return cache;
        }
      }
      const outcome = probe.ok ? (probe.notes.length ? 'needs-context' : 'ok') : probe.absent ? 'not-running' : 'unavailable';
      const isError = !probe.ok && !probe.absent;
      const sig = `${outcome}:${cache.length}:${isError ? 1 : 0}`;
      if (ctx.force || (pending?.controller === controller && pending.force) || sig !== lastHealthSig) {
        health({ route: server.id, outcome, ...(probe.ok ? { count: cache.length } : {}), ...(isError ? { isError: true } : {}) });
        lastHealthSig = sig;
      }
      return cache;
    };
    const promise = work();
    pending = { promise, controller, waiters: 0, force: !!ctx.force };
    // The controller is intentionally separate from every caller signal;
    // cancellation happens only after the last waiter leaves.
    const entry = pending;
    const result = await awaitRefresh(entry, ctx.signal);
    if (pending === entry && entry.waiters === 0) pending = undefined;
    return result;
  };
  const wire = wireOf(server);
  pi.registerProvider(server.id, {
    name: server.name,
    baseUrl: wire.baseUrl,
    api: wire.api,
    ...(wire.api === OLLAMA_CHAT_API && runtime.ollamaStream ? { streamSimple: runtime.ollamaStream } : {}),
    apiKey: server.apiKey ?? 'local-no-key',
    ...(server.headers ? { headers: server.headers } : {}),
    refreshModels: fetchModels,
  });
  return {
    retire: () => {
      retired = true;
      pending?.controller.abort();
    },
    seedOffline: (installs) => {
      // A server that has answered is the better source; a saved listing stands until the first answer.
      if (retired || (lastOutcome !== undefined && lastOutcome !== 'absent') || (lastOutcome === undefined && fromFile)) return;
      cache = offlineModels(server, installs);
    },
  };
}

/** Ids of servers the user configured, registered in this process, for isLocalProvider. */
const configuredIds = new Set<string>();

/** Whether a model runs on this computer or on a server the user configured: no vendor bills for it. */
export function isLocalProvider(model: { provider: string; baseUrl?: string }): boolean {
  if (IMPLICIT_IDS.has(model.provider) || configuredIds.has(model.provider)) return true;
  return model.baseUrl !== undefined && loopbackBase(model.baseUrl) !== undefined;
}

const LOAD_TIMEOUT_MS = 600_000;
const loadsInFlight = new Map<string, Promise<void>>();

/**
 * Loads an LM Studio model with the context YunusPi registered it with, because the user is sending it a prompt. Left
 * to itself LM Studio would load it on the first request with its own default length, often 4096. A model the user
 * loaded stays as it is; if its context is too small for YunusPi the user is told how to reload it.
 */
async function loadOnUse(runtime: LocalModelsRuntime, event: any, ctx: any): Promise<void> {
  const model = ctx?.model;
  const server = model && runtime.servers.find((entry) => entry.id === model.provider && entry.kind === 'lmstudio' && entry.enabled);
  if (!server) return;
  const key = `${server.id}/${model.id}`;
  const running = loadsInFlight.get(key);
  if (running) return running;
  const work = (async () => {
    const say = (text: string, level: 'info' | 'warning' = 'info') => ctx.ui?.notify?.(text, level);
    let apiKey: string | undefined;
    try {
      const auth = await ctx.modelRegistry?.getApiKeyAndHeaders?.(model);
      if (auth?.ok && typeof auth.apiKey === 'string' && auth.apiKey !== 'local-no-key') apiKey = auth.apiKey;
    } catch {}
    const prepared = requestHeaders(server, apiKey);
    if ('error' in prepared) return;
    const within = (ms: number) => AbortSignal.any([...(event?.signal ? [event.signal as AbortSignal] : []), AbortSignal.timeout(ms)]);
    const listed = async () => {
      const body = await fetchJson(`${server.root}/api/v1/models`, { headers: prepared.headers, signal: within(5000) });
      return (Array.isArray(body?.models) ? body.models : []).filter(isRecord);
    };
    const instanceOf = (rows: Record<string, any>[]) => rows.flatMap((row) => (Array.isArray(row.loaded_instances) ? row.loaded_instances : [])).find((instance) => isRecord(instance) && instance.id === model.id);
    let rows: Record<string, any>[];
    try { rows = await listed(); }
    catch (error: any) {
      // A refusal or an LM Studio older than /api/v1 is left to the request itself, which reports it.
      if (event?.signal?.aborted || error?.status !== undefined) return;
      say(server.implicit
        ? `LM Studio is not running. Start it with /local-models start ${server.id}, or press Start under Settings > Local models.`
        : `LM Studio at ${new URL(server.root).host} does not answer.`, 'warning');
      return;
    }
    const row = rows.find((entry) => entry.key === model.id || (Array.isArray(entry.loaded_instances) && entry.loaded_instances.some((instance: any) => isRecord(instance) && instance.id === model.id)));
    if (!row) return;
    const loaded = instanceOf([row]);
    if (loaded || (Array.isArray(row.loaded_instances) && row.loaded_instances.length)) {
      const context = positiveTokenLimit(loaded?.config?.context_length);
      if (context !== undefined && context < MIN_USEFUL_CONTEXT) {
        say(`${model.id} is loaded in LM Studio with ${context} tokens of context, too small for YunusPi. YunusPi does not unload models you loaded. To reload it: lms unload ${model.id}, then lms load ${row.key} --context-length ${Math.max(MIN_USEFUL_CONTEXT, model.contextWindow)}.`, 'warning');
      }
      return;
    }
    const name = typeof row.display_name === 'string' && row.display_name ? row.display_name : model.id;
    say(`Loading ${name} in LM Studio with ${model.contextWindow} tokens of context…`);
    try {
      await fetchJson(`${server.root}/api/v1/models/load`, { headers: prepared.headers, signal: within(LOAD_TIMEOUT_MS), body: { model: model.id, context_length: model.contextWindow } });
    } catch (error: any) {
      if (event?.signal?.aborted) return;
      // fetch gives up on a server that sends no headers for five minutes; a large model can take longer, so keep watching it load.
      if (error?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT') {
        const deadline = Date.now() + LOAD_TIMEOUT_MS;
        while (Date.now() < deadline && !event?.signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          try { if (instanceOf(await listed())) return; } catch {}
        }
      }
      say(`LM Studio could not load ${name}${error?.detail ? `: ${error.detail}` : ''}. The prompt goes on, and LM Studio may load it with its own context length.`, 'warning');
    }
  })();
  loadsInFlight.set(key, work);
  try { await work; } finally { loadsInFlight.delete(key); }
}

/**
 * Register one provider per configured or detected server. `reservedIds` are
 * the harness's other provider ids, which a server may not take over.
 */
export function registerLocalModels(pi: any, agentDir: string, options: { reservedIds?: ReadonlySet<string>; installDeps?: InstallDeps; ollamaStream?: (...args: any[]) => any } = {}): LocalModelsRuntime {
  const registered = new Map<string, { signature: string; registration: Registration }>();
  const runtime: LocalModelsRuntime = { agentDir, ids: [], servers: [], issues: [], autoDetect: true, status: new Map(), installs: [], installDeps: options.installDeps, ollamaStream: options.ollamaStream, ready: Promise.resolve(), refreshInstalls, sync, close };
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function close(): void {
    clearTimeout(timer);
    watcher?.close();
    watcher = undefined;
  }
  async function refreshInstalls(): Promise<LocalInstall[]> {
    runtime.installs = await detectLocalInstalls(options.installDeps);
    for (const entry of registered.values()) entry.registration.seedOffline(runtime.installs);
    return runtime.installs;
  }
  function sync(): LocalModelsRuntime {
    const off = process.env.PI_LOCAL_MODELS === 'off';
    const config = off ? { settings: {}, modelsJson: {}, issues: [] as LocalServerIssue[] } : loadLocalConfig(agentDir);
    const read = off ? { servers: [], issues: [], autoDetect: false } : readLocalServers(config.settings, config.modelsJson, { reservedIds: options.reservedIds, endpoints: localEndpoints(options.installDeps) });
    const wanted = new Map(read.servers.filter((server) => server.enabled).map((server) => [server.id, server]));
    for (const id of [...registered.keys()]) {
      if (wanted.has(id)) continue;
      registered.get(id)?.registration.retire();
      pi.unregisterProvider?.(id);
      registered.delete(id);
      configuredIds.delete(id);
      runtime.status.delete(id);
    }
    for (const [id, server] of wanted) {
      const signature = JSON.stringify(server);
      const previous = registered.get(id);
      if (previous?.signature === signature) continue;
      // What was learned about the old settings says nothing about the new ones.
      previous?.registration.retire();
      runtime.status.delete(id);
      const registration = registerServer(pi, server, runtime);
      registered.set(id, { signature, registration });
      if (!server.implicit) configuredIds.add(id);
      registration.seedOffline(runtime.installs);
    }
    runtime.servers = read.servers;
    runtime.issues = [...config.issues, ...read.issues];
    runtime.autoDetect = read.autoDetect;
    runtime.ids.splice(0, runtime.ids.length, ...registered.keys());
    return runtime;
  }
  sync();
  if (process.env.PI_LOCAL_MODELS !== 'off') {
    // Installed programs are read after registration; a failure leaves the lists to the servers themselves.
    runtime.ready = refreshInstalls().then(() => undefined, () => undefined);
    pi.on?.('before_agent_start', (event: any, ctx: any) => loadOnUse(runtime, event, ctx).catch(() => undefined));
  }
  // The desktop's Settings dialog and other sessions edit the same two files. Watching them lets a session that is
  // already running register an added server (or drop a removed one) before the next catalog refresh. This only
  // changes which providers exist; nothing is asked of a server until a refresh.
  if (process.env.PI_LOCAL_MODELS !== 'off') {
    try {
      watcher = watch(agentDir, { persistent: false }, (_event, name) => {
        if (name && name !== 'settings.json' && name !== 'models.json') return;
        clearTimeout(timer);
        timer = setTimeout(() => { try { sync(); } catch { close(); } }, 100);
        timer.unref?.();
      });
      watcher.on('error', close);
    } catch {
      // No directory to watch (or no watch support): the files are read again at the next /local-models command.
    }
  }
  for (const issue of runtime.issues) health({ route: issue.id ?? 'local', outcome: 'invalid-config', isError: true });
  return runtime;
}

/** The `localModels` block as it is written to settings.json. */
export interface LocalModelsSetting { autoDetect?: boolean; servers?: unknown[] }

/** The words of `/local-models`; the caller supplies saving, since only the harness owns settings.json. */
export interface LocalModelsHost {
  /** Provider ids the registry has beyond the local servers, for the id collision check. */
  reservedIds(ctx: any): ReadonlySet<string>;
  save(config: LocalModelsSetting, ctx: any): Promise<void>;
}

const USAGE = [
  'Usage:',
  '/local-models                         servers and the models they offer',
  '/local-models add <kind> <url> [id] [--name "text"] [--context N]',
  '                                      kind: lmstudio, ollama, llamacpp, openai (any OpenAI-compatible server) or anthropic',
  '/local-models remove <id>',
  '/local-models auto on|off            check LM Studio and Ollama on this computer',
  '/local-models start <id>             start LM Studio (lmstudio) or Ollama (ollama-local) on this computer',
  '/local-models refresh                re-read settings and ask the servers again',
].join('\n');

const tokenize = (text: string): string[] => [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);

function parseAdd(words: string[]): { kind: string; url: string; id?: string; name?: string; context?: string } | { error: string } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const flag = /^--(name|context)(?:=(.*))?$/.exec(word);
    if (!flag) { positional.push(word); continue; }
    const value = flag[2] ?? words[++i];
    if (value === undefined) return { error: `--${flag[1]} needs a value` };
    flags[flag[1]] = value;
  }
  if (positional.length < 2 || positional.length > 3) return { error: USAGE };
  return { kind: positional[0], url: positional[1], id: positional[2], name: flags.name, context: flags.context };
}

function describe(runtime: LocalModelsRuntime, server: LocalServer): string[] {
  const where = server.implicit ? 'looked for on this computer' : server.baseUrl;
  const header = `${server.name} [${server.id}, ${server.kind}, ${where}]`;
  if (!server.enabled) return [`${header}: turned off`];
  const status = runtime.status.get(server.id);
  if (!status) return [`${header}: not asked yet`];
  const { probe } = status;
  if (!probe.ok && probe.absent && server.implicit) {
    const install = runtime.installs.find((entry) => entry.kind === server.kind);
    if (!install?.installed) return [`${header}: not running, and not installed here`];
    const lines = [`${header}: installed, not running; ${install.models.length} model${install.models.length === 1 ? '' : 's'} on disk`];
    for (const model of install.models) lines.push(`  ${model.id}${model.maxContext ? `  up to ${model.maxContext} context` : ''}`);
    lines.push(install.canStart ? `  Start it with /local-models start ${server.id}.` : `  Start it yourself: ${install.startHint}`);
    return lines;
  }
  if (!probe.ok) return [`${header}: ${probe.error}`];
  const lines = [`${header}: ${probe.models.length} model${probe.models.length === 1 ? '' : 's'}`];
  for (const model of probe.models) lines.push(`  ${model.id}  ${model.contextWindow} context${model.tooSmall ? '; too small for YunusPi' : ''}`);
  for (const note of probe.notes) lines.push(`  ${note}`);
  return lines;
}

/** Build the handler of `/local-models`. */
export function localModelsHandler(runtime: LocalModelsRuntime, host: LocalModelsHost) {
  return async (args: string, ctx: any): Promise<void> => {
    const say = (text: string, level: 'info' | 'warning' | 'error' = 'info') => ctx.ui?.notify?.(text, level);
    const refresh = async (ids: string[]) => {
      if (!ids.length || process.env.PI_OFFLINE === '1') return;
      try { await ctx.modelRegistry.refresh({ allowNetwork: true, force: true, providers: ids }); }
      catch { say('The model list could not be refreshed; the previous list stays.', 'warning'); }
    };
    const report = (ids?: string[], extra: string[] = []) => {
      const lines: string[] = [];
      for (const server of runtime.servers) if (!ids || ids.includes(server.id)) lines.push(...describe(runtime, server));
      if (!ids) for (const issue of runtime.issues) lines.push(`Ignored${issue.id ? ` ${issue.id}` : ''}: ${issue.message}`);
      if (!lines.length) lines.push(process.env.PI_LOCAL_MODELS === 'off' ? 'Local models are turned off (PI_LOCAL_MODELS=off).' : 'No local servers. Add one with /local-models add <kind> <url>.');
      say([...lines, ...extra].join('\n'));
    };
    const [command = 'status', ...rest] = tokenize(args.trim());
    const current = (): LocalModelsSetting => {
      const block = loadLocalConfig(runtime.agentDir).settings?.localModels;
      return isRecord(block) ? { ...block } : {};
    };
    const persist = async (next: LocalModelsSetting) => {
      try { await host.save(next, ctx); }
      catch (error: any) { say(`Could not save settings.json: ${error?.message ?? error}`, 'error'); return false; }
      runtime.sync();
      return true;
    };
    if (command === 'status' || command === 'list' || command === 'refresh') {
      runtime.sync();
      await refresh(runtime.ids);
      report();
      return;
    }
    if (command === 'start') {
      const server = runtime.servers.find((entry) => entry.id === rest[0] && entry.implicit && entry.enabled);
      if (rest.length !== 1 || !server) { say(`/local-models start works for the servers found on this computer: ${[...IMPLICIT_IDS].join(', ')}.`, 'error'); return; }
      say(`Starting ${server.name}…`);
      const started = await startLocalServer(server.kind as InstallKind, runtime.installDeps);
      say(started.message, started.ok ? 'info' : 'warning');
      if (!started.ok) return;
      runtime.sync();
      await refresh([server.id]);
      report([server.id]);
      return;
    }
    if (command === 'auto') {
      if (rest.length !== 1 || !['on', 'off'].includes(rest[0])) { say(USAGE); return; }
      if (!(await persist({ ...current(), autoDetect: rest[0] === 'on' }))) return;
      await refresh(runtime.ids);
      say(rest[0] === 'on' ? 'LM Studio and Ollama on this computer are checked again.' : 'LM Studio and Ollama on this computer are no longer checked. Servers you added stay.');
      return;
    }
    if (command === 'remove') {
      if (rest.length !== 1) { say(USAGE); return; }
      const id = rest[0];
      const block = current();
      const listed = Array.isArray(block.servers) ? block.servers : [];
      const kept = listed.filter((entry) => !(isRecord(entry) && entry.id === id));
      if (kept.length === listed.length) {
        say(IMPLICIT_IDS.has(id) ? `${id} is detected automatically, not configured. /local-models auto off stops checking it.` : `No configured server has the id ${id}.`, 'warning');
        return;
      }
      if (!(await persist({ ...block, servers: kept }))) return;
      say(`Removed ${id}. A key stored with /login ${id} stays until /logout.`);
      return;
    }
    if (command === 'add') {
      const parsed = parseAdd(rest);
      if ('error' in parsed) { say(parsed.error, 'error'); return; }
      const block = current();
      const existing = Array.isArray(block.servers) ? block.servers : [];
      if (existing.length >= MAX_SERVERS) { say(`Up to ${MAX_SERVERS} servers can be configured. Remove one first with /local-models remove <id>.`, 'error'); return; }
      const taken = new Set(existing.flatMap((entry) => (isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [])));
      const reserved = new Set(host.reservedIds(ctx));
      for (const id of runtime.ids) reserved.delete(id);
      const kind = parsed.kind as LocalKind;
      const checked = validateLocalServer(
        { id: parsed.id ?? suggestLocalServerId(kind, parsed.url, new Set([...taken, ...reserved])), kind, baseUrl: parsed.url, name: parsed.name, contextWindow: parsed.context === undefined ? undefined : Number(parsed.context) },
        { reservedIds: reserved, takenIds: taken },
      );
      if (!checked.ok) { say(checked.error, 'error'); return; }
      if (!(await persist({ ...block, servers: [...existing, checked.server] }))) return;
      await refresh([checked.server.id]);
      report([checked.server.id], [
        `If the server needs a key: /login ${checked.server.id}`,
      ]);
      return;
    }
    say(USAGE);
  };
}
