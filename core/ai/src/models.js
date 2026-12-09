import { piWithStreamIdle } from "./utils/event-stream.js"; /* PI_STREAM_IDLE_IMPORT */
import { lazyStream } from "./api/lazy.js";
import { defaultProviderAuthContext as defaultAuthContext } from "./auth/context.js";
import { InMemoryCredentialStore } from "./auth/credential-store.js";
import { ModelsError, resolveProviderAuth } from "./auth/resolve.js";
import { InMemoryModelsStore } from "./models-store.js";
import { operationSignal, raceWithAbortSignal } from "./utils/abort.js";
export { ModelsError } from "./auth/resolve.js";
export { isFlatPlanProvider } from "./utils/flat-plan.js";
function mergeHeaders(base, override) {
    if (!base && !override)
        return undefined;
    const merged = { ...base };
    for (const [name, value] of Object.entries(override ?? {})) {
        const lowerName = name.toLowerCase();
        for (const existingName of Object.keys(merged)) {
            if (existingName.toLowerCase() === lowerName)
                delete merged[existingName];
        }
        merged[name] = value;
    }
    return merged;
}
class ModelsImpl {
    providers = new Map();
    credentials;
    modelsStore;
    authContext;
    refreshGenerations = new Map();
    refreshControllers = new Map();
    publicationChains = new Map();
    modelsRevision = 0;
    constructor(options) {
        this.credentials = options?.credentials ?? new InMemoryCredentialStore();
        this.modelsStore = options?.modelsStore ?? new InMemoryModelsStore();
        this.authContext = options?.authContext ?? defaultAuthContext();
    }
    setProvider(provider) {
        this.supersedeProviderRefresh(provider.id);
        this.providers.set(provider.id, provider);
        this.modelsRevision++;
    }
    deleteProvider(id) {
        this.supersedeProviderRefresh(id);
        this.providers.delete(id);
        this.modelsRevision++;
    }
    clearProviders() {
        for (const id of new Set([...this.providers.keys(), ...this.refreshControllers.keys()])) {
            this.supersedeProviderRefresh(id);
        }
        this.providers.clear();
        this.modelsRevision++;
    }
    /** Increases whenever any provider's model list may have changed. */
    getModelsRevision() {
        return this.modelsRevision;
    }
    getProviders() {
        return Array.from(this.providers.values());
    }
    getProvider(id) {
        return this.providers.get(id);
    }
    getModels(provider) {
        if (provider !== undefined) {
            const entry = this.providers.get(provider);
            if (!entry)
                return [];
            try {
                return entry.getModels();
            }
            catch {
                return [];
            }
        }
        const models = [];
        for (const entry of this.providers.values()) {
            try {
                models.push(...entry.getModels());
            }
            catch {
                // Best-effort: ill-behaved providers yield no models.
            }
        }
        return models;
    }
    getModel(provider, id) {
        return this.getModels(provider).find((model) => model.id === id);
    }
    supersedeProviderRefresh(providerId) {
        const generation = (this.refreshGenerations.get(providerId) ?? 0) + 1;
        this.refreshGenerations.set(providerId, generation);
        const previous = this.refreshControllers.get(providerId);
        if (previous) {
            this.refreshControllers.delete(providerId);
            previous.abort();
        }
        return generation;
    }
    beginProviderRefresh(providerId) {
        const generation = this.supersedeProviderRefresh(providerId);
        const controller = new AbortController();
        this.refreshControllers.set(providerId, controller);
        return { generation, controller };
    }
    publishProviderModels(providerId, generation, signal, publication) {
        const previous = this.publicationChains.get(providerId) ?? Promise.resolve();
        const queued = (async () => {
            await previous.catch(() => { });
            if (signal.aborted || this.refreshGenerations.get(providerId) !== generation)
                return false;
            if (publication.persist === null) {
                await this.modelsStore.delete(providerId, { signal });
            }
            else if (publication.persist !== undefined) {
                await this.modelsStore.write(providerId, structuredClone(publication.persist), { signal });
            }
            if (signal.aborted || this.refreshGenerations.get(providerId) !== generation)
                return false;
            publication.update?.();
            this.modelsRevision++;
            return true;
        })();
        const tail = queued.catch(() => { });
        this.publicationChains.set(providerId, tail);
        void tail.then(() => {
            if (this.publicationChains.get(providerId) === tail)
                this.publicationChains.delete(providerId);
        });
        return raceWithAbortSignal(queued, signal);
    }
    async runProviderRefreshPhase(provider, credential, allowNetwork, force, generation, signal) {
        const stored = await this.modelsStore.read(provider.id, { signal });
        await provider.refreshModels({
            credential,
            // Every store's `read` returns a private copy; cloning it again doubled this start-up cost.
            stored,
            publish: (publication) => this.publishProviderModels(provider.id, generation, signal, publication),
            allowNetwork,
            force: allowNetwork ? force : undefined,
            signal,
        });
    }
    async refresh(options = {}) {
        const allowNetwork = options.allowNetwork ?? true;
        const callerSignal = operationSignal(options.signal);
        const errors = new Map();
        // Providers whose pass another refresh replaced while it ran: they have no result from this one.
        const superseded = [];
        if (callerSignal.aborted)
            return { aborted: true, errors, superseded };
        const selected = options.providers ? new Set(options.providers) : undefined;
        const refreshable = Array.from(this.providers.values()).filter((provider) => provider.refreshModels !== undefined && (!selected || selected.has(provider.id)));
        const refresh = Promise.all(refreshable.map(async (provider) => {
            const { generation, controller } = this.beginProviderRefresh(provider.id);
            const signal = AbortSignal.any([callerSignal, controller.signal]);
            const operation = (async () => {
                let storedCredential;
                let credentialError;
                try {
                    storedCredential = await this.readCredential(provider.id, signal);
                }
                catch (error) {
                    credentialError = error;
                }
                // Restore cached provider state before auth resolution or network access.
                await this.runProviderRefreshPhase(provider, storedCredential, false, undefined, generation, signal);
                if (credentialError !== undefined)
                    throw credentialError;
                if (!allowNetwork || signal.aborted)
                    return;
                const credential = await this.resolveRefreshCredential(provider, storedCredential, signal);
                // PI_CATALOG_REFRESH_CREDENTIAL_GATE: removed if(!credential)return; gate — remote catalog
                // providers (withRemoteCatalog) fetch from pi.dev and do not need
                // provider credentials. provider.refreshModels() decides whether it
                // can operate without a credential.
                await this.runProviderRefreshPhase(provider, credential, true, options.force, generation, signal);
            })();
            try {
                await raceWithAbortSignal(operation, signal);
            }
            catch (error) {
                if (!signal.aborted) {
                    errors.set(provider.id, error instanceof Error
                        ? error
                        : new ModelsError("model_source", `Model refresh failed for ${provider.id}`, { cause: error }));
                }
                else if (!callerSignal.aborted) {
                    superseded.push(provider.id);
                }
            }
            finally {
                if (this.refreshControllers.get(provider.id) === controller) {
                    this.refreshControllers.delete(provider.id);
                }
            }
        }));
        try {
            await raceWithAbortSignal(refresh, callerSignal);
        }
        catch (error) {
            if (!callerSignal.aborted)
                throw error;
        }
        return { aborted: callerSignal.aborted, errors: new Map(errors), superseded };
    }
    async resolveRefreshCredential(provider, stored, signal) {
        if (stored?.type === "oauth") {
            const oauth = provider.auth.oauth;
            if (!oauth)
                return undefined;
            if (Date.now() < stored.expires)
                return stored;
            if (signal.aborted)
                return undefined;
            const post = await this.credentials.modify(provider.id, async (current) => {
                if (current?.type !== "oauth" || Date.now() < current.expires)
                    return undefined;
                return oauth.refresh(current, signal);
            }, { signal });
            return post?.type === "oauth" ? post : undefined;
        }
        const apiKey = provider.auth.apiKey;
        if (!apiKey)
            return undefined;
        const credential = stored?.type === "api_key" ? stored : undefined;
        const result = await apiKey.resolve({ ctx: this.authContext, credential, signal });
        if (!result)
            return undefined;
        return { type: "api_key", key: result.auth.apiKey, env: result.env };
    }
    async readCredential(providerId, signal) {
        try {
            return await this.credentials.read(providerId, { signal });
        }
        catch (error) {
            throw new ModelsError("auth", `Credential store read failed for ${providerId}`, { cause: error });
        }
    }
    async checkProviderAuth(provider, credential, signal) {
        if (credential?.type === "oauth") {
            return provider.auth.oauth ? { source: "OAuth", type: "oauth" } : undefined;
        }
        const apiKey = provider.auth.apiKey;
        if (!apiKey)
            return undefined;
        if (apiKey.check) {
            try {
                return await apiKey.check({
                    ctx: this.authContext,
                    credential: credential?.type === "api_key" ? credential : undefined,
                    signal,
                });
            }
            catch (error) {
                throw new ModelsError("auth", `API key auth check failed for provider ${provider.id}`, { cause: error });
            }
        }
        const resolution = await resolveProviderAuth(provider, this.credentials, this.authContext, { signal });
        return resolution ? { source: resolution.source, type: "api_key" } : undefined;
    }
    checkAuth(providerId, options) {
        const signal = operationSignal(options?.signal);
        const check = (async () => {
            signal.throwIfAborted();
            const provider = this.providers.get(providerId);
            if (!provider)
                return undefined;
            return this.checkProviderAuth(provider, await this.readCredential(providerId, signal), signal);
        })();
        return raceWithAbortSignal(check, signal);
    }
    getAvailable(providerId, options) {
        const signal = operationSignal(options?.signal);
        const available = (async () => {
            signal.throwIfAborted();
            const providers = providerId
                ? [this.providers.get(providerId)].filter((entry) => entry !== undefined)
                : this.getProviders();
            const checks = await Promise.all(providers.map(async (provider) => {
                const credential = await this.readCredential(provider.id, signal);
                return { provider, credential, auth: await this.checkProviderAuth(provider, credential, signal) };
            }));
            return checks.flatMap(({ provider, credential, auth }) => {
                if (!auth)
                    return [];
                const models = provider.getModels();
                return provider.filterModels?.(models, credential) ?? models;
            });
        })();
        return raceWithAbortSignal(available, signal);
    }
    async getAuth(providerOrModel, overrides) {
        const signal = operationSignal(overrides?.signal);
        const providerId = typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
        const provider = this.providers.get(providerId);
        if (!provider)
            return undefined;
        const result = await resolveProviderAuth(provider, this.credentials, this.authContext, { ...overrides, signal });
        if (!result || typeof providerOrModel === "string" || !providerOrModel.headers)
            return result;
        return {
            ...result,
            auth: {
                ...result.auth,
                headers: mergeHeaders(result.auth.headers, providerOrModel.headers),
            },
        };
    }
    async login(providerId, type, interaction) {
        const signal = operationSignal(interaction.signal);
        signal.throwIfAborted();
        const provider = this.providers.get(providerId);
        if (!provider)
            throw new ModelsError("provider", `Unknown provider: ${providerId}`);
        const method = type === "oauth" ? provider.auth.oauth : provider.auth.apiKey;
        if (!method?.login) {
            throw new ModelsError("auth", `${provider.name} does not support ${type} login`);
        }
        const loginOperation = method.login({ ...interaction, signal });
        const credential = await raceWithAbortSignal(loginOperation, signal);
        let mutationStarted = false;
        let markMutationStarted;
        const started = new Promise((resolve) => {
            markMutationStarted = resolve;
        });
        const mutation = this.credentials.modify(providerId, async () => {
            mutationStarted = true;
            markMutationStarted?.();
            return credential;
        }, { signal });
        void mutation.catch(() => { });
        try {
            await new Promise((resolve, reject) => {
                const onAbort = () => {
                    if (!mutationStarted)
                        reject(signal.reason);
                };
                signal.addEventListener("abort", onAbort, { once: true });
                void Promise.race([started, mutation]).then(() => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                }, (error) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(error);
                });
                if (signal.aborted)
                    onAbort();
            });
            await mutation;
        }
        catch (error) {
            signal.throwIfAborted();
            throw new ModelsError("auth", `Credential store modify failed for ${providerId}`, { cause: error });
        }
        return credential;
    }
    async logout(providerId, options) {
        const signal = operationSignal(options?.signal);
        signal.throwIfAborted();
        try {
            await this.credentials.delete(providerId, { signal });
        }
        catch (error) {
            signal.throwIfAborted();
            throw new ModelsError("auth", `Credential store delete failed for ${providerId}`, { cause: error });
        }
    }
    requireProvider(model) {
        const provider = this.providers.get(model.provider);
        if (!provider) {
            throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
        }
        return provider;
    }
    async applyAuth(model, options) {
        this.requireProvider(model);
        const resolution = await this.getAuth(model, {
            apiKey: options?.apiKey,
            env: options?.env,
            signal: options?.signal,
        });
        if (!resolution) {
            throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);
        }
        const auth = resolution.auth;
        // Explicit request options win per-field; the Models-only transform runs last.
        const apiKey = options?.apiKey ?? auth.apiKey;
        let headers = mergeHeaders(auth.headers, options?.headers);
        if (options?.transformHeaders)
            headers = await options.transformHeaders(headers ?? {});
        const env = resolution.env || options?.env ? { ...(resolution.env ?? {}), ...(options?.env ?? {}) } : undefined;
        const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
        const { transformHeaders: _transformHeaders, ...providerOptions } = options ?? {};
        const requestOptions = { ...providerOptions, apiKey, headers, env };
        return { requestModel, requestOptions };
    }
    stream(model, context, options) { /* PI_STREAM_IDLE_CALL */ return piWithStreamIdle(model, options, idleOptions => this.piStreamIdleOriginalStream(model, context, idleOptions)); }
piStreamIdleOriginalStream(model, context, options) {
        return lazyStream(model, async () => {
            const provider = this.requireProvider(model);
            const { requestModel, requestOptions } = await this.applyAuth(model, options);
            return provider.stream(requestModel, context, requestOptions);
        });
    }
    async complete(model, context, options) {
        return this.stream(model, context, options).result();
    }
    streamSimple(model, context, options) { /* PI_STREAM_IDLE_CALL */ return piWithStreamIdle(model, options, idleOptions => this.piStreamIdleOriginalSimple(model, context, idleOptions)); }
piStreamIdleOriginalSimple(model, context, options) {
        return lazyStream(model, async () => {
            const provider = this.requireProvider(model);
            const { requestModel, requestOptions } = await this.applyAuth(model, options);
            return provider.streamSimple(requestModel, context, requestOptions);
        });
    }
    async completeSimple(model, context, options) {
        return this.streamSimple(model, context, options).result();
    }
    streamDeferred(model, handle, options) {
        return lazyStream(model, async () => {
            const provider = this.requireProvider(model);
            if (!provider.fetchDeferred) {
                throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
            }
            const { requestModel, requestOptions } = await this.applyAuth(model, options);
            return provider.fetchDeferred(requestModel, handle, requestOptions);
        });
    }
    async fetchDeferred(model, handle, options) {
        return this.streamDeferred(model, handle, options).result();
    }
    async cancelDeferred(model, handle, options) {
        const provider = this.requireProvider(model);
        if (!provider.cancelDeferred) {
            throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
        }
        const { requestModel, requestOptions } = await this.applyAuth(model, options);
        await provider.cancelDeferred(requestModel, handle, requestOptions);
    }
}
export function createModels(options) {
    return new ModelsImpl(options);
}
/**
 * Builds a provider from parts. Built-in provider factories and models.json
 * custom providers both go through this. A single `api` streams all models;
 * an `api` map dispatches on `model.api`, and a model whose api has no entry
 * produces a stream error.
 */
export function createProvider(input) {
    const baselineModels = input.models;
    let dynamicModels = [];
    const fetchModels = input.fetchModels;
    const currentModels = () => {
        const merged = [...baselineModels];
        for (const model of dynamicModels) {
            const index = merged.findIndex((entry) => entry.id === model.id);
            if (index >= 0)
                merged[index] = model;
            else
                merged.push(model);
        }
        return merged;
    };
    const single = typeof input.api.stream === "function" ? input.api : undefined;
    const byApi = single ? undefined : input.api;
    const apiFor = (model) => single ?? byApi?.[model.api];
    const dispatch = (model, run) => {
        const streams = apiFor(model);
        if (!streams) {
            return lazyStream(model, async () => {
                throw new ModelsError("stream", `Provider ${input.id} has no API implementation for "${model.api}"`);
            });
        }
        return run(streams);
    };
    const provider = {
        id: input.id,
        name: input.name ?? input.id,
        baseUrl: input.baseUrl,
        headers: input.headers,
        auth: input.auth,
        getModels: currentModels,
        refreshModels: fetchModels
            ? async (context) => {
                if (context.stored) {
                    const restored = context.stored.models
                        .filter((model) => model.provider === input.id)
                        .map((model) => model);
                    if (!(await context.publish({
                        update: () => {
                            dynamicModels = restored;
                        },
                    }))) {
                        return;
                    }
                }
                if (!context.allowNetwork || context.signal.aborted)
                    return;
                const refreshed = await fetchModels(context);
                if (context.signal.aborted)
                    return;
                await context.publish({
                    persist: { models: refreshed, checkedAt: Date.now() },
                    update: () => {
                        dynamicModels = refreshed;
                    },
                });
            }
            : undefined,
        filterModels: input.filterModels,
        stream: (model, context, options) => dispatch(model, (streams) => streams.stream(model, context, options)),
        streamSimple: (model, context, options) => dispatch(model, (streams) => streams.streamSimple(model, context, options)),
    };
    const streams = single ? [single] : Object.values(byApi ?? {}).filter((entry) => entry !== undefined);
    if (streams.some((entry) => entry.fetchDeferred !== undefined)) {
        provider.fetchDeferred = (model, handle, options) => lazyStream(model, async () => {
            const implementation = apiFor(model);
            if (!implementation?.fetchDeferred) {
                throw new ModelsError("provider", `Provider ${input.id} does not support deferred responses for "${model.api}"`);
            }
            return implementation.fetchDeferred(model, handle, options);
        });
    }
    if (streams.some((entry) => entry.cancelDeferred !== undefined)) {
        provider.cancelDeferred = async (model, handle, options) => {
            const implementation = apiFor(model);
            if (!implementation?.cancelDeferred) {
                throw new ModelsError("provider", `Provider ${input.id} cannot cancel deferred responses for "${model.api}"`);
            }
            await implementation.cancelDeferred(model, handle, options);
        };
    }
    return provider;
}
/**
 * Runtime-checked narrowing for dynamically looked-up models:
 *
 * ```ts
 * const model = models.getModel("anthropic", "claude-opus-4-7");
 * if (model && hasApi(model, "anthropic-messages")) {
 *   // model: Model<"anthropic-messages">, stream options fully typed
 * }
 * ```
 */
/** Providers sold as flat token or coding plans (API-key auth, prepaid quota).
 * Their calls are subscription usage, never marginal API spend; OAuth
 * subscriptions are recognised separately from auth state. */
export function hasApi(model, api) {
    return model.api === api;
}
export function calculateCost(model, usage, requestAt = Date.now()) {
    // USD per million, captured on the response so model switches and catalog
    // refreshes never retroactively reprice a session. Reasoning is in output.
    const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    const buckets = ['input', 'output', 'cacheRead', 'cacheWrite'];
    const catalog = model.cost ?? {};
    const expired = catalog.validUntil !== undefined &&
        (!valid(catalog.validUntil) || !valid(requestAt) || requestAt >= catalog.validUntil);
    const base = expired ? catalog.afterExpiry ?? {} : catalog;
    let complete = buckets.every(k => valid(usage[k]));
    const inputTokens = buckets.filter(k => k !== 'output').reduce((sum, k) => sum + (valid(usage[k]) ? usage[k] : 0), 0);
    let rates = { ...base }, threshold = -1;
    for (const tier of base.tiers ?? []) {
        if (!valid(tier?.inputTokensAbove)) { complete = false; continue; }
        if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
            rates = { ...base, ...tier };
            threshold = tier.inputTokensAbove;
        }
    }
    const writes = valid(usage.cacheWrite) ? usage.cacheWrite : 0;
    const longWrite = valid(usage.cacheWrite1h) ? Math.min(writes, usage.cacheWrite1h) : 0;
    if (usage.cacheWrite1h !== undefined && (!valid(usage.cacheWrite1h) || usage.cacheWrite1h > writes)) complete = false;
    const cost = usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const key of buckets) {
        const tokens = key === 'cacheWrite' ? writes - longWrite : valid(usage[key]) ? usage[key] : 0;
        if (tokens > 0 && base.missing?.includes(key)) complete = false;
        if (!valid(rates[key])) { if (tokens > 0) complete = false; continue; }
        cost[key] = tokens * rates[key] / 1e6;
    }
    let longRate;
    if (longWrite > 0) {
        // Existing native contract: 1h writes cost 2x input. An explicit 1h
        // rate supports gateways whose write schedule differs from Anthropic.
        longRate = rates.cacheWrite1h ?? (valid(rates.input) ? rates.input * 2 : undefined);
        if (valid(longRate)) cost.cacheWrite += longWrite * longRate / 1e6;
        else complete = false;
        if (rates.cacheWrite1h == null && base.missing?.includes('input')) complete = false;
    }
    cost.total = buckets.reduce((sum, k) => sum + cost[k], 0);
    // Zero-filled catalog placeholders cannot establish a free route.
    if (buckets.every(k => !rates[k]) && !longRate && base.knownFree !== true) complete = false;
    if (!Number.isFinite(cost.total)) { cost.total = 0; complete = false; }
    cost.source = 'estimate';
    cost.complete = complete;
    if (expired) cost.priceBasis = 'catalog-price-expired';
    cost.provider = model.provider;
    cost.model = model.id;
    cost.rates = Object.fromEntries(buckets.filter(k => valid(rates[k])).map(k => [k, rates[k]]));
    // Never publish a NaN rate when the input schedule is missing/invalid.
    if (longWrite > 0 && valid(longRate)) cost.rates.cacheWrite1h = longRate;
    if (threshold >= 0) cost.inputTokensAbove = threshold;
    return cost;
}
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
export function getSupportedThinkingLevels(model) {
    if (!model.reasoning)
        return ["off"];
    return EXTENDED_THINKING_LEVELS.filter((level) => {
        const mapped = model.thinkingLevelMap?.[level];
        if (mapped === null)
            return false;
        if (level === "xhigh" || level === "max" || level === "ultra")
            return mapped !== undefined;
        return true;
    });
}
export function clampThinkingLevel(model, level) {
    const availableLevels = getSupportedThinkingLevels(model);
    if (availableLevels.includes(level))
        return level;
    const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
    if (requestedIndex === -1)
        return availableLevels[0] ?? "off";
    for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
        const candidate = EXTENDED_THINKING_LEVELS[i];
        if (availableLevels.includes(candidate))
            return candidate;
    }
    for (let i = requestedIndex - 1; i >= 0; i--) {
        const candidate = EXTENDED_THINKING_LEVELS[i];
        if (availableLevels.includes(candidate))
            return candidate;
    }
    return availableLevels[0] ?? "off";
}
/**
 * Check if two models are equal by comparing both their id and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual(a, b) {
    if (!a || !b)
        return false;
    return a.id === b.id && a.provider === b.provider;
}
