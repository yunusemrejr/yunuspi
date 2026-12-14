import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { VERSION } from "../config.js";
import { getPiUserAgent } from "../utils/pi-user-agent.js";

const BASE_URL = "https://chatgpt.com/backend-api";
// The Codex server lists only the models a client version supports, so a stale version hides newer ones
// (client 0.159.2 does not list gpt-6.2; 0.174.0 does). The installed `codex` CLI's version is used when it can be
// read; this constant, which is raised when the CLI moves on, is the fallback.
const FALLBACK_CLIENT_VERSION = "0.174.0";
const catalogUrl = version => `${BASE_URL}/codex/models?client_version=${encodeURIComponent(version)}`;
const CATALOG_SOURCE = "openai-codex-account-v1";
const TTL_MS = 15 * 60_000;
const MAX_BODY_BYTES = 1_048_576;
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const positive = value => Number.isSafeInteger(value) && value > 0;
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(value);

let installedVersion;
/** The installed Codex CLI's version ("codex-cli 0.174.0" gives "0.174.0"), or undefined; read once per process. */
export function detectInstalledCodexVersion() {
    installedVersion ??= new Promise(resolve => {
        try {
            execFile("codex", ["--version"], { timeout: 2000, windowsHide: true }, (error, stdout) => resolve(error ? undefined : /\b(\d{1,3}\.\d{1,3}\.\d{1,3})\b/.exec(String(stdout))?.[1]));
        } catch { resolve(undefined); }
    });
    return installedVersion;
}
/** The newer of two "major.minor.patch" versions: an old CLI never lowers what this client already asks for. */
function newerVersion(a, b) {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? a : b;
    return a;
}

function identity(credential) {
    if (credential?.type !== "oauth" || typeof credential.access !== "string" || !credential.access)
        return undefined;
    let accountId = credential.accountId;
    if (!accountId) {
        try { accountId = JSON.parse(Buffer.from(credential.access.split(".")[1], "base64url").toString())["https://api.openai.com/auth"]?.chatgpt_account_id; }
        catch { return undefined; }
    }
    if (typeof accountId !== "string" || !accountId || accountId.length > 512 || /[\x00-\x20\x7f]/.test(accountId))
        return undefined;
    return { accountId, scope: createHash("sha256").update(`${CATALOG_SOURCE}\0${accountId}`).digest("hex") };
}

function cachedModels(entry, scope) {
    if (!scope || entry?.catalogSource !== CATALOG_SOURCE || entry.credentialScope !== scope ||
        !positive(entry.validatedAt) || !Array.isArray(entry.models)) return undefined;
    const rows = entry.models.filter(model => model?.provider === "openai-codex" && model.api === "openai-codex-responses" &&
        model.baseUrl === BASE_URL && identifier(model.id) && typeof model.name === "string" &&
        typeof model.reasoning === "boolean" && positive(model.contextWindow) && positive(model.maxTokens) && model.maxTokens <= model.contextWindow &&
        Array.isArray(model.input) && model.input.length > 0 && model.input.every(value => value === "text" || value === "image") &&
        model.cost && ["input", "output", "cacheRead", "cacheWrite"].every(key => Number.isFinite(model.cost[key]) && model.cost[key] >= 0) &&
        (!model.thinkingLevelMap || typeof model.thinkingLevelMap === "object" && Object.values(model.thinkingLevelMap).every(value => value === null || typeof value === "string")));
    return rows.length ? rows : undefined;
}

function parseModels(payload, baseline) {
    if (!Array.isArray(payload?.models)) throw new Error("Invalid OpenAI Codex model catalog");
    const byId = new Map(baseline.map(model => [model.id, model]));
    const rows = new Map();
    for (const row of payload.models.slice(0, 512)) {
        if (!identifier(row?.slug) || row.visibility !== "list" || row.supported_in_api === false || !positive(row.context_window)) continue;
        const input = [...new Set((Array.isArray(row.input_modalities) ? row.input_modalities : []).filter(value => value === "text" || value === "image"))];
        const rawEfforts = (Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : []).map(value => value?.effort);
        const offEffort = rawEfforts.includes("none") ? "none" : rawEfforts.includes("off") ? "off" : null;
        const efforts = [...new Set(rawEfforts.filter(value => levels.includes(value) && value !== "off"))];
        if (!input.length) continue;
        const previous = byId.get(row.slug);
        const outputKnown = positive(row.max_output_tokens) || previous && !previous.outputLimitEstimated;
        // The discovery API does not usually publish output limits or prices.
        // New IDs get a conservative client allowance, never invented facts.
        const maxTokens = Math.min(row.context_window, positive(row.max_output_tokens) ? row.max_output_tokens : previous?.maxTokens ?? 16_384);
        rows.set(row.slug, {
            ...(previous ?? {}), id: row.slug,
            name: typeof row.display_name === "string" && row.display_name.length <= 200 ? row.display_name : row.slug,
            provider: "openai-codex", api: "openai-codex-responses", baseUrl: BASE_URL,
            contextWindow: row.context_window, maxTokens, outputLimitEstimated: !outputKnown,
            input, reasoning: efforts.length > 0,
            thinkingLevelMap: Object.fromEntries(levels.map(level => [level, level === "off" ? offEffort : (efforts.includes(level) ? level : null)])),
            cost: previous?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, missing: ["input", "output", "cacheRead", "cacheWrite"] },
        });
    }
    if (!rows.size) throw new Error("Invalid or empty OpenAI Codex model catalog");
    return [...rows.values()];
}

async function readCatalog(response) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty OpenAI Codex model catalog");
    const chunks = []; let length = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > MAX_BODY_BYTES) throw new Error("OpenAI Codex model catalog exceeds size limit");
            chunks.push(Buffer.from(value));
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { await reader.cancel().catch(() => {}); }
}

/** Discover visible models from the configured Codex account, without inference. */
export function withOpenAICodexCatalog(provider, { installedCodexVersion = detectInstalledCodexVersion } = {}) {
    let dynamic, activeScope, protocol, lastChecked, attempt;
    const loginKey = credential => createHash("sha256").update(credential.access).digest("hex");
    const version = async () => newerVersion(await installedCodexVersion() ?? FALLBACK_CLIENT_VERSION, FALLBACK_CLIENT_VERSION);
    const fresh = (checked, now = Date.now()) => positive(checked) && now >= checked && now - checked < TTL_MS;
    return {
        ...provider,
        matchesAccount: async (credential, online) => {
            const scope = identity(credential)?.scope;
            if (scope !== activeScope) return false;
            if (!scope || !online) return true;
            // A failed discovery must not block every picker or selection for
            // another network timeout. A fresh token or explicit refresh bypasses this.
            if (attempt?.scope === scope && performance.now() < attempt.until && attempt.login === loginKey(credential)) return true;
            return !!dynamic && fresh(lastChecked) && protocol === await version();
        },
        getModels: () => dynamic ?? provider.getModels(),
        refreshModels: async context => {
            const owner = identity(context.credential);
            const restored = cachedModels(context.stored, owner?.scope);
            if (!await context.publish({ update: () => {
                dynamic = restored;
                activeScope = owner?.scope;
                protocol = context.stored?.catalogClientVersion;
                lastChecked = context.stored?.checkedAt;
            } })) return;
            if (!context.allowNetwork || context.signal.aborted || !owner) return;
            const stored = restored ? context.stored : undefined;
            const clientVersion = await version();
            const currentProtocol = stored?.catalogClientVersion === clientVersion;
            if (!context.force && currentProtocol && fresh(stored?.checkedAt)) return;
            const signal = AbortSignal.any([context.signal, AbortSignal.timeout(4_000)]);
            attempt = { scope: owner.scope, login: loginKey(context.credential), until: performance.now() + 30_000 };
            const response = await fetch(catalogUrl(clientVersion), {
                signal, redirect: "error",
                headers: {
                    accept: "application/json", authorization: `Bearer ${context.credential.access}`,
                    "chatgpt-account-id": owner.accountId, originator: "yunuspi", "User-Agent": getPiUserAgent(VERSION),
                    ...(currentProtocol && typeof stored?.etag === "string" && stored.etag.length <= 512 ? { "if-none-match": stored.etag } : {}),
                },
            });
            context.signal.throwIfAborted();
            const checkedAt = Date.now();
            if (response.status === 304 && stored && currentProtocol) {
                await context.publish({ persist: { ...stored, checkedAt }, update: () => { attempt = undefined; lastChecked = checkedAt; } });
                return;
            }
            if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                throw new Error(`OpenAI Codex model catalog request failed: ${response.status}`);
            }
            const models = parseModels(await readCatalog(response), provider.getModels());
            context.signal.throwIfAborted();
            await context.publish({
                persist: { models, catalogSource: CATALOG_SOURCE, catalogClientVersion: clientVersion, credentialScope: owner.scope, checkedAt, validatedAt: checkedAt, etag: response.headers.get("etag") ?? undefined },
                update: () => { attempt = undefined; dynamic = models; protocol = clientVersion; lastChecked = checkedAt; },
            });
        },
    };
}
