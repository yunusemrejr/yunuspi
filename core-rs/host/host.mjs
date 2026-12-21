// The extension host: serves docs/EXTENSION-HOST.md for the Rust core. Extensions, the Guardian, resources,
// the input pipeline, the system prompt and the model registry are the JavaScript core's own modules; this file
// only maps protocol messages onto them.
import { randomUUID } from "node:crypto";
import { Peer, PROTOCOL_VERSION } from "./peer.mjs";
import { ModelService } from "./models.mjs";
import { createRpcUiContext } from "./ui.mjs";

/** Lifecycle events the Guardian watches before extensions see them (agent-session.js `_handleAgentEvent`). */
const GUARDIAN_EVENTS = new Set([
  "agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end",
]);

/** Options of a command-context action without the functions, which cannot cross the pipe. */
const wireOptions = (options) => JSON.parse(JSON.stringify(options ?? {}, (_key, value) => (typeof value === "function" ? undefined : value)));

/** Wait for a promise but stop waiting when the request is aborted, as the JavaScript core does for input handlers. */
function untilAborted(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export class ExtensionHost {
  /** @param {{ write?: (text: string) => void }} [options] */
  constructor({ write } = {}) {
    this.peer = new Peer({ ...(write ? { write } : {}), requests: this.#requests(), notices: this.#notices() });
    this.helloSeen = false;
    this.core = undefined;
    this.link = undefined;
    this.session = undefined;
    this.manager = undefined;
    this.services = undefined;
    this.models = undefined;
    this.ui = undefined;
    this.options = undefined;
    /** Observe-only events (`event` notices) run in arrival order; every `emit` waits for the ones before it. */
    this.eventTail = Promise.resolve();
    /** Core state kept so a rebuilt session starts from it. */
    this.mirror = { model: undefined, thinkingLevel: "off", activeTools: undefined };
    /** signalId -> AbortController of the run the core announced in `state`; `abort {id}` ends it. */
    this.signals = new Map();
    this.currentSignalId = undefined;
    /** Provenance of the prompts `input` accepted, keyed by requestId: the Guardian finds a request by the tag on its user message, which JSON cannot carry. */
    this.acceptedRequests = new Map();
    /** Set by the entry point: leave the process once the `shutdown` answer is written. */
    this.onExit = undefined;
  }

  receive(line) {
    this.peer.receive(line);
  }

  close() {
    this.ui?.shutdown();
    this.peer.close();
  }

  // ---------------------------------------------------------------------------------------------------------
  // Start-up

  async #loadCore() {
    const [services, hostSession, promptTemplates, slashCommands, toolImages, runner, settings, trust, builtIns, paths, config, theme, themeJson, guardian] = await Promise.all([
      import("../../core/coding-agent/src/core/agent-session-services.js"),
      import("./host-session.mjs"),
      import("../../core/coding-agent/src/core/prompt-templates.js"),
      import("../../core/coding-agent/src/core/slash-commands.js"),
      import("../../core/coding-agent/src/utils/tool-result-images.js"),
      import("../../core/coding-agent/src/core/extensions/runner.js"),
      import("../../core/coding-agent/src/core/settings-manager.js"),
      import("../../core/coding-agent/src/core/trust-manager.js"),
      import("../../core/coding-agent/src/extensions/index.js"),
      import("../../core/coding-agent/src/utils/paths.js"),
      import("../../core/coding-agent/src/config.js"),
      import("../../core/coding-agent/src/modes/interactive/theme/theme.js"),
      import("../../core/coding-agent/src/modes/interactive/theme/theme-json.js"),
      import("../../core/coding-agent/src/core/guardian/guardian-supervisor.js"),
    ]);
    return {
      createAgentSessionServices: services.createAgentSessionServices,
      ...hostSession,
      expandPromptTemplate: promptTemplates.expandPromptTemplate,
      parseSlashCommand: slashCommands.parseSlashCommand,
      normalizeToolResultImages: toolImages.normalizeToolResultImages,
      emitSessionAbortEvent: runner.emitSessionAbortEvent,
      emitSessionShutdownEvent: runner.emitSessionShutdownEvent,
      SettingsManager: settings.SettingsManager,
      ProjectTrustStore: trust.ProjectTrustStore,
      hasTrustRequiringProjectResources: trust.hasTrustRequiringProjectResources,
      builtInExtensions: builtIns.builtInExtensions,
      isLocalPath: paths.isLocalPath,
      resolvePath: paths.resolvePath,
      getAgentDir: config.getAgentDir,
      tagGuardianRequestMessage: guardian.tagGuardianRequestMessage,
      initTheme: theme.initTheme,
      setThemeJsonValidator: theme.setThemeJsonValidator,
      validateThemeJson: themeJson.validateThemeJson,
    };
  }

  async #hello(p) {
    if (this.helloSeen) throw new Error("hello was already received");
    if (p.protocol !== PROTOCOL_VERSION) {
      throw new Error(`unsupported protocol ${JSON.stringify(p.protocol)}: this host speaks ${PROTOCOL_VERSION}`);
    }
    if (typeof p.cwd !== "string" || !p.cwd) throw new Error("hello needs a cwd");
    this.helloSeen = true;
    if (typeof p.agentDir === "string" && p.agentDir) process.env.PI_CODING_AGENT_DIR = p.agentDir;
    const options = p.options ?? {};
    this.options = { mode: p.mode ?? "print", hasUI: p.hasUI === true, cwd: p.cwd };
    if (options.offline) {
      process.env.PI_OFFLINE = "1";
      process.env.PI_SKIP_VERSION_CHECK = "1";
    }

    this.core = await this.#loadCore();
    const { core } = this;
    const agentDir = typeof p.agentDir === "string" && p.agentDir ? p.agentDir : core.getAgentDir();
    // Saved project trust, as the command line applies it before it loads project resources; the dialog that asks is the core's.
    const projectTrusted = !core.hasTrustRequiringProjectResources(p.cwd) || new core.ProjectTrustStore(agentDir).get(p.cwd) === true;
    const settingsManager = core.SettingsManager.create(p.cwd, agentDir, { projectTrusted });
    // As the JavaScript core does at start-up in every mode: extensions read ctx.ui.theme in their handlers, and the host never shows a screen, so there is no theme watcher.
    core.setThemeJsonValidator(core.validateThemeJson);
    core.initTheme(settingsManager.getTheme(), false);
    const flagValues = new Map(Object.entries(p.flags ?? {}).filter(([, value]) => value !== false));
    if (typeof options.mcpConfig === "string" && options.mcpConfig && !flagValues.has("mcp-config")) {
      flagValues.set("mcp-config", options.mcpConfig);
    }
    this.services = await core.createAgentSessionServices({
      cwd: p.cwd,
      agentDir,
      settingsManager,
      extensionFlagValues: flagValues,
      resourceLoaderOptions: {
        additionalExtensionPaths: (options.extensions ?? []).map((value) => (core.isLocalPath(value) ? core.resolvePath(value, p.cwd) : value)),
        noSkills: options.noSkills,
        noPromptTemplates: options.noPromptTemplates,
        noThemes: options.noThemes,
        noContextFiles: options.noContextFiles,
        systemPrompt: options.systemPrompt,
        // The loader takes a list. A core older than this host sent one text (and every child with an appended prompt died at start).
        appendSystemPrompt: typeof options.appendSystemPrompt === "string" ? [options.appendSystemPrompt] : options.appendSystemPrompt ?? undefined,
        extensionFactories: core.builtInExtensions,
      },
    });
    this.toolOptions = {
      allowed: options.tools ?? (options.noTools === "all" || options.noTools === true ? [] : undefined),
      excluded: options.excludeTools,
      initiallyActive: options.tools ?? (options.noTools ? [] : undefined),
    };

    this.link = new this.core.HostLink(this.peer);
    this.manager = this.core.MirrorSessionManager.create(this.services.cwd);
    this.manager.onLocalAppend = (entry) => this.link.send("append_entry", { entry });
    this.models = new ModelService({
      modelRuntime: this.services.modelRuntime,
      settingsManager: this.services.settingsManager,
      getRunner: () => this.session?.extensionRunner,
    });
    if (this.options.mode === "rpc" && this.options.hasUI) this.ui = createRpcUiContext(this.peer);
    this.#buildSession();
    this.link.ready = true;

    const extensionsResult = this.services.resourceLoader.getExtensions();
    const flags = extensionsResult.extensions.flatMap((extension) => [...extension.flags].map(([name, flag]) => ({
      name, type: flag.type, description: flag.description, default: flag.default, extensionPath: extension.path,
    })));
    return {
      tools: this.session.hostToolDescriptors(),
      commands: extensionsResult.runtime.getCommands(),
      providers: this.models.registry.getRegisteredProviderIds(),
      flags,
      errors: [
        ...extensionsResult.errors.map((entry) => ({ path: entry.path, error: String(entry.error) })),
        ...this.services.diagnostics.map((entry) => ({ error: entry.message })),
      ],
    };
  }

  /** One AgentSession per core session: its Guardian and runner belong to a session id. Extensions stay loaded. */
  #buildSession() {
    const { HostAgent, HostSession } = this.core;
    const previous = this.session;
    const agent = new HostAgent(this.link);
    const session = new HostSession({
      agent,
      sessionManager: this.manager,
      settingsManager: this.services.settingsManager,
      cwd: this.services.cwd,
      resourceLoader: this.services.resourceLoader,
      modelRuntime: this.services.modelRuntime,
      extensionRunnerRef: {},
      allowedToolNames: this.toolOptions.allowed,
      excludedToolNames: this.toolOptions.excluded,
      initialActiveToolNames: this.toolOptions.initiallyActive,
    });
    this.link.onActionError = (method, error) => session.extensionRunner.emitError({
      extensionPath: "<runtime>", event: method, error: error.message,
    });
    this.session = session;
    session.bindHost({
      uiContext: this.ui?.context,
      mode: this.options.mode,
      commandContextActions: this.#commandActions(),
      shutdownHandler: () => this.peer.notify("shutdown_requested", {}),
      onError: ({ extensionPath, event, error }) => this.peer.notify("extension_error", { extensionPath, event, error }),
    });
    this.#applyMirror(session);
    previous?.release();
  }

  #applyMirror(session) {
    const { model, thinkingLevel, activeTools } = this.mirror;
    session.agent.state.model = model;
    session.agent.state.thinkingLevel = thinkingLevel;
    if (activeTools) this.#setActiveTools(session, activeTools);
    session.agent.signal = this.signals.get(this.currentSignalId)?.signal;
  }

  #setActiveTools(session, names) {
    session.agent.state.tools = names.map((name) => session.registeredTool(name) ?? { name });
  }

  #commandActions() {
    const ask = (method, params) => this.peer.request(method, params);
    return {
      waitForIdle: () => this.link.waitForIdle(),
      newSession: (options) => ask("new_session", wireOptions(options)),
      fork: (entryId, options) => ask("fork", { entryId, ...wireOptions(options) }),
      navigateTree: (targetId, options) => ask("navigate_tree", { targetId, ...wireOptions(options) }),
      switchSession: (sessionPath, options) => ask("switch_session", { sessionPath, ...wireOptions(options) }),
      reload: async () => {
        throw new Error("reload is not available while the extensions run in the extension host");
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------
  // Notices from the core

  #notices() {
    return {
      session: (p) => this.#adoptSession(p),
      entry: (p) => this.#applyEntry(p),
      leaf: (p) => this.manager?.moveLeaf(p.leafId),
      state: (p) => this.#applyState(p),
      ui_response: (p) => this.ui?.respond(p),
      event: (p) => this.#observe(p.event),
      cancel_request: (p) => this.#cancelRequest(p),
      // An abort that names no running request is the abort of the run `state.signalId` announced.
      abort: (p) => this.signals.get(p.id)?.abort(new Error("the run was aborted")),
    };
  }

  #cancelRequest(p) {
    const id = p?.requestId;
    if (typeof id !== "string" || !id) return;
    this.acceptedRequests.delete(id);
    this.session?._guardian?.cancelRequest(id);
  }

  #adoptSession({ header, entries = [], leafId, file }) {
    if (!this.manager) throw new Error("session notice before hello");
    const sameSession = header.id === this.manager.getSessionId();
    this.manager.load({ header, entries, leafId, file });
    if (!sameSession) {
      this.acceptedRequests.clear();
      this.#buildSession();
    }
  }

  #applyEntry({ entry, deliveryId }) {
    this.manager.applyEntry(entry);
    const id = deliveryId ?? entry.deliveryId ?? entry.message?.deliveryId;
    const held = id === undefined ? undefined : this.link.deliveries.get(id);
    if (!held) return;
    this.link.deliveries.delete(id);
    const runner = this.session.extensionRunner;
    for (const callback of [held.commitDelivery, held.onAccepted]) {
      try {
        callback?.(() => {});
      } catch (error) {
        runner.emitError({ extensionPath: "<runtime>", event: "delivery", error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  #applyState(p) {
    const session = this.session;
    if (!session) return;
    if ("model" in p) {
      const known = p.model && this.services.modelRuntime.getModel(p.model.provider, p.model.id);
      this.mirror.model = known ?? p.model ?? undefined;
      session.agent.state.model = this.mirror.model;
    }
    if ("thinkingLevel" in p) {
      this.mirror.thinkingLevel = p.thinkingLevel;
      session.agent.state.thinkingLevel = p.thinkingLevel;
    }
    if ("activeTools" in p) {
      this.mirror.activeTools = p.activeTools;
      this.#setActiveTools(session, p.activeTools);
    }
    if ("idle" in p) this.link.setIdle(p.idle !== false);
    if ("pendingMessages" in p) {
      this.link.pendingMessages = Array.isArray(p.pendingMessages) ? p.pendingMessages.length : Number(p.pendingMessages) || 0;
    }
    if ("contextUsage" in p) this.link.contextUsage = p.contextUsage ?? undefined;
    if ("signalId" in p) {
      for (const id of [...this.signals.keys()]) if (id !== p.signalId) this.signals.delete(id);
      this.currentSignalId = p.signalId ?? undefined;
      if (this.currentSignalId !== undefined && !this.signals.has(this.currentSignalId)) this.signals.set(this.currentSignalId, new AbortController());
      session.agent.signal = this.signals.get(this.currentSignalId)?.signal;
    }
  }

  #observe(event) {
    this.eventTail = this.eventTail
      .then(() => this.#dispatch(event))
      .catch((error) => process.stderr.write(`extension host: ${event?.type} failed: ${error instanceof Error ? error.stack ?? error.message : error}\n`));
  }

  // ---------------------------------------------------------------------------------------------------------
  // Requests from the core

  /** The `get_commands` list of modes/rpc/rpc-mode.js: extension commands, prompt templates, skills. */
  #commandList() {
    const session = this.session;
    const commands = session.extensionRunner.getRegisteredCommands().map((command) => ({
      name: command.invocationName,
      description: command.description,
      source: "extension",
      sourceInfo: command.sourceInfo,
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      ...(command.chainable ? { chainable: true } : {}),
      ...(command.hidden ? { hidden: true } : {}),
      ...(command.interactiveOnly ? { interactiveOnly: true } : {}),
    }));
    for (const template of session.promptTemplates) {
      commands.push({ name: template.name, description: template.description, source: "prompt", sourceInfo: template.sourceInfo });
    }
    for (const skill of session.resourceLoader.getSkills().skills) {
      commands.push({ name: `skill:${skill.name}`, description: skill.description, source: "skill", sourceInfo: skill.sourceInfo });
    }
    return commands;
  }

  #requests() {
    const afterHello = (method, handler) => (p, ctx) => {
      if (!this.session) throw new Error(`${method} arrived before hello`);
      return handler(p, ctx);
    };
    return {
      hello: (p) => this.#hello(p),
      emit: afterHello("emit", async (p, ctx) => {
        // The branch as of this request: the notices that arrive while earlier events finish are later than it.
        const branch = p.event?.type === "session_before_compact" ? this.manager.getBranch() : undefined;
        await this.eventTail;
        return (await this.#dispatch(p.event, ctx.signal, branch)) ?? {};
      }),
      input: afterHello("input", (p, ctx) => this.#input(p, ctx.signal)),
      system_prompt: afterHello("system_prompt", (p) => this.#systemPrompt(p)),
      before_agent_start: afterHello("before_agent_start", (p, ctx) => this.#beforeAgentStart(p, ctx.signal)),
      tool_prepare: afterHello("tool_prepare", (p) => this.#toolPrepare(p)),
      tool_execute: afterHello("tool_execute", (p, ctx) => this.#toolExecute(p, ctx.signal)),
      models: afterHello("models", (p) => this.models.models(p)),
      auth: afterHello("auth", (p) => this.models.auth(p)),
      stream: afterHello("stream", (p, ctx) => this.models.stream(p, {
        signal: ctx.signal,
        emitEvent: (event) => this.peer.notify("stream_event", { id: ctx.id, event }),
      })),
      commands: afterHello("commands", () => ({ commands: this.#commandList() })),
      // Whether an event has a handler, for the core to skip a payload nobody would read.
      handlers: afterHello("handlers", (p) => {
        if (typeof p?.event !== "string") throw new Error("handlers needs an event name");
        return { has: this.session.extensionRunner.hasHandlers(p.event) };
      }),
      user_bash: afterHello("user_bash", (p) => this.#userBash(p)),
      shutdown: afterHello("shutdown", (p) => this.#shutdown(p)),
    };
  }

  async #dispatch(event, signal, branch) {
    const session = this.session;
    const runner = session.extensionRunner;
    if (!event || typeof event.type !== "string") throw new Error("emit needs an event with a type");
    if (event.type === "message_start" && event.message?.role === "user" && this.acceptedRequests.size) {
      const reqId = typeof event.requestId === "string"
        ? event.requestId
        : (typeof event.message?.requestId === "string" ? event.message.requestId : undefined);
      let meta;
      if (reqId !== undefined) {
        meta = this.acceptedRequests.get(reqId);
        if (meta) this.acceptedRequests.delete(reqId);
      } else {
        const firstKey = this.acceptedRequests.keys().next().value;
        if (firstKey !== undefined) {
          meta = this.acceptedRequests.get(firstKey);
          this.acceptedRequests.delete(firstKey);
        }
      }
      if (meta) this.core.tagGuardianRequestMessage(event.message, meta);
    }
    if (GUARDIAN_EVENTS.has(event.type)) {
      try {
        await session._guardian?.observeAgentEvent(event);
      } catch (error) {
        session._guardian?.quarantine(error);
      }
    }
    switch (event.type) {
      case "tool_call": {
        if (!runner.hasHandlers("tool_call")) return {};
        const result = await runner.emitToolCall(event);
        return { ...(result ?? {}), input: event.input };
      }
      case "tool_result": {
        const merged = runner.hasHandlers("tool_result") ? await runner.emitToolResult(event) : undefined;
        const content = merged?.content ?? event.content ?? [];
        const normalized = await this.core.normalizeToolResultImages(content, {
          autoResizeImages: this.services.settingsManager.getImageAutoResize(),
        });
        return { ...(merged ?? {}), ...(normalized !== content ? { content: normalized } : {}) };
      }
      case "context": {
        const { type: _type, messages, ...metadata } = event;
        return { messages: await runner.emitContext(messages, metadata) };
      }
      case "before_provider_request": {
        const { type: _type, payload, model } = event;
        return { payload: await runner.emitBeforeProviderRequest(payload, { model, signal }) };
      }
      case "before_provider_headers":
        return { headers: await runner.emitBeforeProviderHeaders(event.headers ?? {}) };
      case "message_end": {
        const message = await runner.emitMessageEnd(event);
        return message ? { message } : {};
      }
      case "session_abort":
        await this.core.emitSessionAbortEvent(runner, event);
        return {};
      case "session_start": {
        await runner.emit(event);
        const before = session._baseSystemPrompt;
        await session.extendResourcesFromExtensions(event.reason === "reload" ? "reload" : "startup");
        return session._baseSystemPrompt === before ? {} : { systemPromptChanged: true };
      }
      case "resources_discover":
        // `session_start` already applies them, as bindExtensions does.
        return {};
      case "session_before_compact": {
        // Handlers add to `preparation` in place (a plan to keep, notes to weigh); the core has its own copy, so what they changed goes back.
        const lists = (preparation) => JSON.stringify([preparation?.messagesToSummarize, preparation?.turnPrefixMessages]);
        const before = lists(event.preparation);
        // The host holds the branch the core compacts; it is not sent again with every compaction.
        event.branchEntries ??= branch ?? this.manager.getBranch();
        const result = await runner.emit(event);
        const { messagesToSummarize, turnPrefixMessages } = event.preparation ?? {};
        return {
          ...(result && typeof result === "object" ? result : {}),
          ...(lists(event.preparation) === before ? {} : { preparation: { messagesToSummarize, turnPrefixMessages } }),
        };
      }
      case "delivery_check":
        return this.#deliveryCheck(event.deliveryId);
      case "pi_provider_recovery": {
        const modelBefore = session.model;
        await runner.emit(event);
        return { decision: event.decision, modelChanged: session.model !== modelBefore };
      }
      default: {
        const result = await runner.emit(event);
        return result && typeof result === "object" ? result : {};
      }
    }
  }

  #deliveryCheck(deliveryId) {
    const held = this.link.deliveries.get(deliveryId);
    const deliver = held !== undefined && this.session._canDeliverCustomMessage(held.canDeliver);
    if (!deliver) this.link.deliveries.delete(deliveryId);
    return { deliver };
  }

  /** The prompt pipeline of AgentSession.prompt up to the point where the agent loop starts. */
  async #input({ text, images, source = "interactive", streamingBehavior, requestId, originalText = text, expandPromptTemplates = true }, signal) {
    const session = this.session;
    const runner = session.extensionRunner;
    if (typeof text !== "string") throw new Error("input needs text");
    const id = requestId ?? randomUUID();
    const meta = {
      requestId: id, turnId: id, sessionId: this.manager.getSessionId(), processId: String(process.pid),
      originalText, signal, guardianOwnerId: session._guardian?.ownerId,
    };
    // What agent-session.js tags its user message with.
    const requestMessageMeta = { requestId: id, turnId: id, sessionId: meta.sessionId, processId: meta.processId, guardianOwnerId: meta.guardianOwnerId };
    try {
      if (expandPromptTemplates && text.startsWith("/") && await session._tryExecuteExtensionCommand(text)) {
        return { action: "handled" };
      }
      session._guardian?.noteInput({ ...meta, source });
      let currentText = text;
      let currentImages = images;
      if (runner.hasHandlers("input")) {
        const result = await untilAborted(runner.emitInput(currentText, currentImages, source, streamingBehavior, meta), signal);
        if (result.action === "handled") {
          session._guardian?.cancelRequest(id);
          return { action: "handled" };
        }
        if (result.action === "transform") {
          currentText = result.text;
          currentImages = result.images ?? currentImages;
        }
      }
      let expanded = currentText;
      let skill;
      let template;
      if (expandPromptTemplates) {
        if (expanded.startsWith("/skill:")) {
          const afterSkill = await session._expandSkillCommand(expanded, signal);
          if (afterSkill !== expanded) skill = this.core.parseSlashCommand(expanded)?.name.slice("skill:".length);
          expanded = afterSkill;
        }
        const afterTemplate = this.core.expandPromptTemplate(expanded, [...session.promptTemplates]);
        if (afterTemplate !== expanded) template = this.core.parseSlashCommand(expanded)?.name;
        expanded = afterTemplate;
      }
      signal.throwIfAborted();
      session._guardian?.acceptRequest(id);
      this.acceptedRequests.set(id, requestMessageMeta);
      return { action: "continue", text: expanded, ...(currentImages ? { images: currentImages } : {}), ...(template ? { template } : {}), ...(skill ? { skill } : {}) };
    } catch (error) {
      session._guardian?.cancelRequest(id);
      throw error;
    }
  }

  #systemPrompt({ tools }) {
    if (!Array.isArray(tools)) throw new Error("system_prompt needs the active tool names");
    const session = this.session;
    session._baseSystemPrompt = session._rebuildSystemPrompt(tools);
    session.agent.state.systemPrompt = session._effectiveSystemPrompt();
    return { systemPrompt: session._baseSystemPrompt, options: session._baseSystemPromptOptions };
  }

  async #beforeAgentStart({ prompt, images, systemPrompt }, signal) {
    const session = this.session;
    session._baseSystemPrompt = systemPrompt;
    session.agent.state.systemPrompt = systemPrompt;
    const result = await session.extensionRunner.emitBeforeAgentStart(prompt, images, systemPrompt, session._baseSystemPromptOptions, signal);
    const messages = (result?.messages ?? [])
      .filter((message) => session._canDeliverCustomMessage(message.canDeliver))
      .map((message) => {
        const deliveryId = this.link.hold(message);
        return {
          customType: message.customType,
          content: message.content ?? [],
          display: message.display,
          details: message.details,
          ...(message.excludeFromContext ? { excludeFromContext: true } : {}),
          ...(deliveryId === undefined ? {} : { deliveryId }),
        };
      });
    return {
      ...(messages.length ? { messages } : {}),
      ...(result?.systemPrompt === undefined ? {} : { systemPrompt: result.systemPrompt }),
    };
  }

  async #toolPrepare({ name, args }) {
    const tool = this.session.registeredTool(name);
    return typeof tool?.prepareArguments === "function" ? tool.prepareArguments(args) : args;
  }

  /** A tool that throws becomes an error result, as the agent loop does. */
  async #toolExecute({ toolCallId, name, args }, signal) {
    const tool = this.session.registeredTool(name);
    if (!tool) return { content: [{ type: "text", text: `Tool ${name} not found` }], isError: true };
    try {
      return await tool.execute(toolCallId, args, signal, (partial) => this.peer.notify("tool_update", { toolCallId, partial }));
    } catch (error) {
      return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  }

  /** Only a handler's `result` crosses the pipe: `operations` are functions. */
  async #userBash(event) {
    const result = await this.session.extensionRunner.emitUserBash({ type: "user_bash", ...event });
    if (!result) return {};
    if (result.operations && !result.result) {
      this.session.extensionRunner.emitError({
        extensionPath: "<runtime>", event: "user_bash", error: "a user_bash handler returned operations, which cannot run in the extension host",
      });
      return {};
    }
    return { result: result.result };
  }

  async #shutdown({ reason = "quit" }) {
    const runner = this.session.extensionRunner;
    await this.core.emitSessionShutdownEvent(runner, { type: "session_shutdown", reason });
    this.ui?.shutdown();
    setTimeout(() => this.onExit?.(), 0);
    return {};
  }
}
