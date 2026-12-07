// ctx.ui for the extension host in rpc mode. The request shapes are those of modes/rpc/rpc-mode.js
// (createExtensionUIContext); only the transport differs: a request is a `ui` request to the core, which
// writes the object to its RPC output unchanged. Timeouts and abort signals stay here, as in JavaScript.
import { randomUUID } from "node:crypto";
import { theme } from "../../core/coding-agent/src/modes/interactive/theme/theme.js";

/**
 * @param {import("./peer.mjs").Peer} peer
 */
export function createRpcUiContext(peer) {
  const dialogs = new Map();
  let shuttingDown = false;

  const send = (request) => peer.request("ui", request);
  const fire = (request) => {
    send({ type: "extension_ui_request", id: randomUUID(), ...request }).catch(() => {});
  };

  /** A dialog ends when the client answers (the `ui` answer or a `ui_response` notice), the timeout fires, or the signal aborts. */
  function dialog(options, defaultValue, request, parseResponse) {
    if (shuttingDown || options?.signal?.aborted) return Promise.resolve(defaultValue);
    const id = randomUUID();
    return new Promise((resolve) => {
      let timer;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener("abort", close);
        dialogs.delete(id);
      };
      const close = () => {
        cleanup();
        peer.notify("ui_closed", { uiId: id });
        resolve(defaultValue);
      };
      options?.signal?.addEventListener("abort", close, { once: true });
      if (options?.timeout) timer = setTimeout(close, options.timeout);
      dialogs.set(id, {
        cancel: close,
        answer: (response) => {
          cleanup();
          resolve(parseResponse(response ?? {}));
        },
      });
      send({ type: "extension_ui_request", id, ...request }).then(
        (response) => dialogs.get(id)?.answer(response),
        () => dialogs.get(id)?.cancel(),
      );
    });
  }

  const cancelled = (r) => "cancelled" in r && r.cancelled;
  const context = {
    select: (title, options, opts) => dialog(opts, undefined, { method: "select", title, options, timeout: opts?.timeout },
      (r) => (cancelled(r) ? undefined : "value" in r ? r.value : undefined)),
    confirm: (title, message, opts) => dialog(opts, false, { method: "confirm", title, message, timeout: opts?.timeout },
      (r) => (cancelled(r) ? false : "confirmed" in r ? r.confirmed : false)),
    input: (title, placeholder, opts) => dialog(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout },
      (r) => (cancelled(r) ? undefined : "value" in r ? r.value : undefined)),
    notify(message, type) {
      fire({ method: "notify", message, notifyType: type });
    },
    onTerminalInput: () => () => {},
    setStatus(key, text) {
      fire({ method: "setStatus", statusKey: key, statusText: text });
    },
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget(key, content, options) {
      if (content === undefined || Array.isArray(content)) {
        fire({ method: "setWidget", widgetKey: key, widgetLines: content, widgetPlacement: options?.placement });
      }
    },
    setFooter() {},
    setHeader() {},
    setTitle(title) {
      fire({ method: "setTitle", title });
    },
    async custom() {
      return undefined;
    },
    pasteToEditor(text) {
      this.setEditorText(text);
    },
    setEditorText(text) {
      fire({ method: "set_editor_text", text });
    },
    getEditorText: () => "",
    // The editor has no timeout and no signal: it waits for an answer or for shutdown.
    editor(title, prefill) {
      return dialog(undefined, undefined, { method: "editor", title, prefill },
        (r) => (cancelled(r) ? undefined : "value" in r ? r.value : undefined));
    },
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent: () => undefined,
    get theme() {
      return theme;
    },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Theme switching not supported in RPC mode" }),
    getToolsExpanded: () => false,
    setToolsExpanded() {},
  };

  return {
    context,
    /** `ui_response` notice from the core. A late or unknown id is dropped, as in JavaScript. */
    respond({ uiId, ...response }) {
      dialogs.get(uiId)?.answer(response);
    },
    /** Shutdown: every open dialog ends with its default and no new one opens. */
    shutdown() {
      shuttingDown = true;
      for (const open of [...dialogs.values()]) open.cancel();
    },
  };
}
