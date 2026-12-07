// `models`, `auth` and `stream`: the model registry the JavaScript core shows, answered for the Rust core.
import { ModelRegistry } from "../../core/coding-agent/src/core/model-registry.js";
import { mergeProviderAttributionHeaders } from "../../core/coding-agent/src/core/provider-attribution.js";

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

  /** The composed catalog: built-in models, `models.json` and extension providers; `available` lists the ones with credentials. */
  async models({ refresh } = {}) {
    if (refresh) await this.registry.refresh({ allowNetwork: true });
    const error = this.registry.getError();
    return {
      models: this.registry.getAll(),
      available: this.registry.getAvailable().map((model) => ({ provider: model.provider, id: model.id })),
      errors: error ? [String(error)] : [],
    };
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
