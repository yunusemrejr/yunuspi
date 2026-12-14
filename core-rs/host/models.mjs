// `models`, `auth` and `stream`: the model registry the JavaScript core shows, answered for the Rust core.
import { retiredModelIds } from "../../core/coding-agent/src/core/model-aliases.js";
import { routeRefusal } from "../../core/coding-agent/src/core/model-preferences.js";
import { ModelRegistry } from "../../core/coding-agent/src/core/model-registry.js";
import { mergeProviderAttributionHeaders } from "../../core/coding-agent/src/core/provider-attribution.js";
import { raceWithAbortSignal } from "../../core/coding-agent/src/utils/abort.js";

const REFRESH_TIMEOUT_MS = 90_000;

/** Marks what the core's own matching cannot know: refused routes and the retired ids a model answers for. */
function withResolutionRules(models) {
  const listed = new Set(models.map((model) => `${model.provider}/${model.id}`.toLowerCase()));
  return models.map((model) => {
    const refused = routeRefusal(model.provider, model.id);
    const aliases = retiredModelIds(model.provider, model.id).filter((id) => !listed.has(`${model.provider}/${id}`.toLowerCase()));
    return refused || aliases.length ? { ...model, ...(refused && { refused }), ...(aliases.length && { aliases }) } : model;
  });
}

export class ModelService {
  /**
   * @param {{ modelRuntime: any, settingsManager: any, getRunner: () => any }} services
   *   getRunner returns the live extension runner: provider hooks and auxiliary-request accounting go through it.
   */
  constructor({ modelRuntime, settingsManager, getRunner }) {
    this.modelRuntime = modelRuntime;
    this.settingsManager = settingsManager;
    this.getRunner = getRunner;
    this.registry = new ModelRegistry(modelRuntime, getRunner);
  }

  /**
   * The composed catalog: built-in models, `models.json` and extension providers; `available` lists the ones with credentials.
   * `refresh` fetches from the network first, and each provider keeps its own freshness rules (a stored list inside its
   * time-to-live and made for the current client is not fetched again); `force` is the user's "Refresh catalogs" and asks every
   * provider again. `reread` restores the lists another process saved, without the network. A provider that fails (a login that expired) is listed in `failures` and does not stop the others.
   */
  async models({ refresh, force, reread } = {}) {
    if (reread && !refresh) await this.registry.refresh({ allowNetwork: false });
    if (!reread && !refresh) await this.modelRuntime.ensureCodexCatalog?.(AbortSignal.timeout(8_000));
    const pass = refresh ? await this.#refreshFromNetwork(force === true) : { failures: [], aborted: false };
    const error = this.registry.getError();
    const { failures, aborted } = pass;
    const errors = failures.map(({ provider, message }) => `${provider}: ${message}`);
    if (aborted) errors.push("Refreshing the model catalogs timed out.");
    if (error) errors.push(String(error));
    return {
      models: withResolutionRules(this.registry.getAll()),
      available: this.registry.getAvailable().map((model) => ({ provider: model.provider, id: model.id })),
      errors,
      failures,
      aborted,
    };
  }

  /** As the JavaScript core's `refresh_models` runs it: `failures` is `[{ provider, message }]`, one per provider. */
  async #refreshFromNetwork(force) {
    const { modelRuntime } = this;
    // Providers restoring their saved lists would otherwise replace a refresh sent just after start.
    await raceWithAbortSignal(modelRuntime.whenRegistrationsRestored(), AbortSignal.timeout(3_000)).catch(() => {});
    const options = { allowNetwork: true, ...(force && { force: true }), signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) };
    let result = await this.registry.refresh(options);
    // A pass something else replaced leaves nothing for its provider: ask those again, a little later.
    for (let again = 0; again < 2 && result.superseded?.length && !result.aborted; again++) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const retry = await this.registry.refresh({ ...options, providers: result.superseded });
      result = { aborted: retry.aborted, errors: new Map([...result.errors, ...retry.errors]), superseded: retry.superseded };
    }
    const failures = [...result.errors].map(([provider, failure]) => ({ provider, message: String(failure?.message ?? failure).slice(0, 300) }));
    for (const provider of result.superseded ?? []) failures.push({ provider, message: "Another refresh kept replacing this one; try again in a moment." });
    return { failures, aborted: result.aborted === true };
  }

  /**
   * Key, headers and base URL for a model; an OAuth token near its expiry is refreshed by the runtime before it answers.
   * `subscription` says the provider is signed in with an account that is a flat-rate plan (the core marks the cost of
   * its native requests with it).
   */
  async auth({ provider, modelId }) {
    const model = this.registry.find(provider, modelId);
    if (!model) return { ok: false, error: `Unknown model: ${provider}/${modelId}` };
    const answer = await this.registry.getApiKeyAndHeaders(model);
    return answer.ok ? { ...answer, subscription: this.modelRuntime.isUsingSubscription(model.provider) } : answer;
  }

  /**
   * Stream one request through the JavaScript provider layer. Provider events go out as they arrive, the final
   * assistant message is the answer. The three provider hooks run here because only this process sees the payload,
   * the headers and the response of a request it sends; the core must not emit them again for these requests.
   */
  async stream({ model, context, options = {} }, { signal, emitEvent }) {
    const runner = this.getRunner();
    const requestOptions = {
      ...options,
      signal,
      onPayload: async (payload, actualModel, requestSignal) => (runner?.hasHandlers("before_provider_request")
        ? runner.emitBeforeProviderRequest(payload, { model: actualModel, signal: requestSignal ?? signal })
        : payload),
      transformHeaders: async (headers) => {
        const merged = mergeProviderAttributionHeaders(model, this.settingsManager, options.sessionId, headers) ?? {};
        return runner?.hasHandlers("before_provider_headers") ? runner.emitBeforeProviderHeaders(merged) : merged;
      },
      onResponse: async (response) => {
        if (runner?.hasHandlers("after_provider_response")) {
          await runner.emit({ type: "after_provider_response", status: response.status, headers: response.headers });
        }
      },
    };
    const events = this.modelRuntime.streamSimple(model, context, requestOptions);
    for await (const event of events) emitEvent(event);
    return events.result();
  }
}
