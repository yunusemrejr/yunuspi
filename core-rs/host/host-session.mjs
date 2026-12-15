// The JavaScript AgentSession, kept alive without an agent loop. The Rust core owns the loop, the session
// file and the queues; this class keeps what AgentSession wires for extensions (tool registry, system prompt,
// extension runner, Guardian, resource loading) and answers the questions an extension asks of the session
// from a copy of the core's state. Everything an extension writes goes to the core as a request.
import { AgentSession } from "../../core/coding-agent/src/core/agent-session.js";
import { SessionManager } from "../../core/coding-agent/src/core/session-manager.js";
import { clampThinkingLevel } from "@yunuspi/ai/compat";

/** What the extension host knows about the core, shared by the agent stub, the session and the request handlers. */
export class HostLink {
  /** @param {import("./peer.mjs").Peer} peer */
  constructor(peer) {
    this.peer = peer;
    /** False until `hello` is answered: nothing built during start-up is reported to the core. */
    this.ready = false;
    this.idle = true;
    this.pendingMessages = 0;
    this.contextUsage = undefined;
    this.idleWaiters = new Set();
    /** deliveryId -> { canDeliver, onAccepted, commitDelivery } */
    this.deliveries = new Map();
    this.nextDelivery = 1;
    /** Set by the owner of the session so a failed request reaches extension_error like any runtime action. */
    this.onActionError = (method, error) => {
      process.stderr.write(`extension host: ${method} failed: ${error.message}\n`);
    };
  }

  /** Fire a request whose answer nobody awaits; failures are reported as extension errors. */
  send(method, params) {
    this.peer.request(method, params).catch((error) => this.onActionError(method, error));
  }

  setIdle(idle) {
    this.idle = idle;
    if (!idle) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  waitForIdle() {
    return this.idle ? Promise.resolve() : new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  hold(callbacks) {
    if (!callbacks.canDeliver && !callbacks.onAccepted && !callbacks.commitDelivery) return undefined;
    const id = this.nextDelivery++;
    this.deliveries.set(id, callbacks);
    return id;
  }
}

/** The Agent as AgentSession uses it, minus the loop. Calling a loop method is a host bug and throws. */
export class HostAgent {
  constructor(link) {
    this.link = link;
    this.state = { messages: [], tools: [], systemPrompt: "", model: undefined, thinkingLevel: "off" };
    /** AbortSignal of the run in progress (ctx.signal); undefined when idle. */
    this.signal = undefined;
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/**
 * In-memory SessionManager that is a copy of the core's session. It never writes a file. `load`, `applyEntry`
 * and `moveLeaf` apply what the core says; an entry appended by JavaScript code (an extension's appendEntry,
 * a label, a session name) is applied at once and reported through `onLocalAppend`.
 */
export class MirrorSessionManager extends SessionManager {
  static create(cwd) {
    return new MirrorSessionManager(cwd, "", undefined, false);
  }

  onLocalAppend = undefined;
  remote = false;

  _appendEntry(entry, durable, accountingOwner) {
    const commit = super._appendEntry(entry, durable, accountingOwner);
    if (!this.remote) this.onLocalAppend?.(entry);
    return commit;
  }

  load({ header, entries, leafId, file }) {
    this.sessionFile = file;
    this.sessionId = header.id;
    this._replaceEntries([header, ...entries]);
    this._buildIndex();
    if (leafId !== undefined) this.leafId = leafId;
  }

  /** The core's `entry` notice: replaces the provisional copy of an entry this host wrote, or appends a new one. */
  applyEntry(entry) {
    const at = this.fileEntries.findIndex((existing) => existing.id === entry.id);
    if (at >= 0) {
      this.fileEntries[at] = entry;
      this.byId.set(entry.id, entry);
      this.entriesRevision++;
    } else {
      this.remote = true;
      try {
        this._appendEntry(entry);
      } finally {
        this.remote = false;
      }
    }
    if (entry.type === "label") {
      if (entry.label) {
        this.labelsById.set(entry.targetId, entry.label);
        this.labelTimestampsById.set(entry.targetId, entry.timestamp);
      } else {
        this.labelsById.delete(entry.targetId);
        this.labelTimestampsById.delete(entry.targetId);
      }
    }
  }

  moveLeaf(leafId) {
    this.leafId = leafId;
    this.entriesRevision++;
  }
}

export class HostSession extends AgentSession {
  // The base constructor builds the runtime and calls the overrides below before this class's own fields exist,
  // so everything they need hangs off the agent stub (`this.agent.link`) and no field or private name is used.
  get _link() {
    return this.agent.link;
  }

  get isIdle() {
    return this._link.idle;
  }

  get isStreaming() {
    return !this._link.idle;
  }

  get pendingMessageCount() {
    return this._link.pendingMessages;
  }

  getContextUsage() {
    return this._link.contextUsage;
  }

  /** `bindExtensions` without the `session_start` emit: the core sends that event as an `emit` request. */
  bindHost(bindings) {
    this._extensionUIContext = bindings.uiContext;
    this._extensionMode = bindings.mode;
    this._extensionCommandContextActions = bindings.commandContextActions;
    this._extensionShutdownHandler = bindings.shutdownHandler;
    this._extensionErrorListener = bindings.onError;
    this._applyExtensionBindings(this._extensionRunner);
  }

  async sendCustomMessage(message, options = {}) {
    if (!this._canDeliverCustomMessage(options.canDeliver)) return;
    const link = this._link;
    const deliveryId = link.hold(options);
    await link.peer.request("send_message", {
      message: {
        customType: message.customType,
        content: message.content ?? [],
        display: message.display,
        details: message.details,
        ...(message.excludeFromContext ? { excludeFromContext: true } : {}),
      },
      deliverAs: options.deliverAs,
      triggerTurn: options.triggerTurn,
      ...(deliveryId === undefined ? {} : { deliveryId }),
    });
  }

  async sendUserMessage(content, options = {}) {
    await this._link.peer.request("send_user_message", {
      content,
      deliverAs: options.deliverAs,
      authored: options.authored,
      userText: options.userText,
      expandPromptTemplates: options.expandPromptTemplates,
    });
  }

  async setModel(model) {
    const answer = await this._link.peer.request("set_model", { provider: model.provider, modelId: model.id });
    if (!answer?.ok) throw new Error(`the core did not switch to ${model.provider}/${model.id}`);
    this.agent.state.model = model;
  }

  setThinkingLevel(level, options = {}) {
    const clamped = this.model ? clampThinkingLevel(this.model, level) : level;
    this.agent.state.thinkingLevel = clamped;
    if (this._link.ready) this._link.send("set_thinking_level", { level: clamped, ...(options.automatic ? { automatic: true } : {}) });
  }

  async abort() {
    await this._link.peer.request("abort", {});
  }

  async compact(customInstructions) {
    return this._link.peer.request("compact", { customInstructions });
  }

  setActiveToolsByName(toolNames) {
    super.setActiveToolsByName(toolNames);
    const link = this._link;
    if (link.ready && !this._refreshingTools) this._publishActiveTools();
  }

  // AgentSession already built the base for these exact tools. Publish them
  // together so input completion cannot race a second system_prompt round trip.
  _publishActiveTools() {
    this._link.send("set_active_tools", { names: this.getActiveToolNames(), basePrompt: this._baseSystemPrompt });
  }

  /** A tool registered after start-up reaches the core before it can be made active. */
  _refreshToolRegistry(options) {
    this._refreshingTools = true;
    try {
      super._refreshToolRegistry(options);
    } finally {
      this._refreshingTools = false;
    }
    const link = this._link;
    if (!link.ready) return;
    link.send("tools_changed", {
      tools: this.hostToolDescriptors(), names: this.getActiveToolNames(), basePrompt: this._baseSystemPrompt,
    });
  }

  /** The tools extensions registered, as the core needs to describe them to a model and to call them. */
  hostToolDescriptors() {
    return this._extensionRunner.getAllRegisteredTools().filter(({ definition }) => this._toolDefinitions.has(definition.name)).map(({ definition, sourceInfo }) => ({
      name: definition.name,
      label: definition.label,
      description: definition.description,
      parameters: definition.parameters,
      promptSnippet: definition.promptSnippet,
      promptGuidelines: definition.promptGuidelines,
      executionMode: definition.executionMode,
      hasPrepareArguments: typeof definition.prepareArguments === "function",
      sourceInfo,
    }));
  }

  /**
   * Let go of a session the core replaced. AgentSession.dispose would also invalidate the runtime that the
   * loaded extensions share with the next session, so only the session's own subscriptions end here.
   */
  release() {
    this._guardianAnalysisUnsubscribe?.();
    this._guardianPeerUnsubscribe?.();
    this._guardian?.dispose();
    this._disconnectFromAgent();
    this._unsubscribeExternalAccounting?.();
  }

  /** The tool as the agent loop would run it, for `tool_prepare` and `tool_execute`. */
  registeredTool(name) {
    return this._toolRegistry.get(name);
  }
}
