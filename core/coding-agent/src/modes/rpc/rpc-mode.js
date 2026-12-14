/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import * as crypto from "node:crypto";
import { desktopInputPayload, isDesktopInputId } from "../../core/desktop-queue-recovery.js";
import { flushRawStdout, takeOverStdout, waitForRawStdoutBackpressure, writeRawStdout, } from "../../core/output-guard.js";
import { raceWithAbortSignal } from "../../utils/abort.js";
import { killTrackedDetachedChildren } from "../../utils/shell.js";
import { theme } from "../interactive/theme/theme.js";
import { toJsonEvent } from "../json-event.js";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.js";
import { createDesktopEventProjector, createDesktopStreamingPreview, desktopMessage, desktopSessionHistory } from "./desktop-projection.js";
/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(runtimeHost) {
    takeOverStdout();
    let session = runtimeHost.session;
    let unsubscribe;
    let unsubscribeBackpressure;
    const desktopStreamingPreview = process.env.PI_DESKTOP_SESSION === '1' ? createDesktopStreamingPreview() : undefined;
    const projectEvent = desktopStreamingPreview ? createDesktopEventProjector() : undefined;
    const output = (obj) => {
        const value = projectEvent ? projectEvent(obj) : obj;
        if (value === undefined) return;
        writeRawStdout(serializeJsonLine(value));
        desktopStreamingPreview?.observe(value);
    };
    const success = (id, command, data) => {
        if (data === undefined) {
            return { id, type: "response", command, success: true };
        }
        return { id, type: "response", command, success: true, data };
    };
    const error = (id, command, message) => {
        return { id, type: "response", command, success: false, error: message };
    };
    // Pending extension UI requests waiting for response
    const pendingExtensionRequests = new Map();
    // Shutdown request flag
    let shutdownRequested = false;
    let shuttingDown = false;
    const signalCleanupHandlers = [];
    /** Helper for dialog methods with signal/timeout support */
    function createDialogPromise(opts, defaultValue, request, parseResponse) {
        if (shuttingDown || opts?.signal?.aborted)
            return Promise.resolve(defaultValue);
        const id = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            let timeoutId;
            const cleanup = () => {
                if (timeoutId)
                    clearTimeout(timeoutId);
                opts?.signal?.removeEventListener("abort", onAbort);
                pendingExtensionRequests.delete(id);
            };
            const onAbort = () => {
                cleanup();
                if (process.env.PI_DESKTOP_SESSION === '1') output({ type: 'extension_ui_closed', id });
                resolve(defaultValue);
            };
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
            if (opts?.timeout) {
                timeoutId = setTimeout(() => {
                    cleanup();
                    if (process.env.PI_DESKTOP_SESSION === '1') output({ type: 'extension_ui_closed', id });
                    resolve(defaultValue);
                }, opts.timeout);
            }
            pendingExtensionRequests.set(id, {
                cancel: onAbort,
                resolve: (response) => {
                    cleanup();
                    resolve(parseResponse(response));
                },
                reject,
            });
            output({ type: "extension_ui_request", id, ...request });
        });
    }
    /**
     * Create an extension UI context that uses the RPC protocol.
     */
    const createExtensionUIContext = () => ({
        select: (title, options, opts) => createDialogPromise(opts, undefined, { method: "select", title, options, timeout: opts?.timeout }, (r) => "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
        confirm: (title, message, opts) => createDialogPromise(opts, false, { method: "confirm", title, message, timeout: opts?.timeout }, (r) => "cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false),
        input: (title, placeholder, opts) => createDialogPromise(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout }, (r) => "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
        notify(message, type) {
            // Fire and forget - no response needed
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "notify",
                message,
                notifyType: type,
            });
        },
        onTerminalInput() {
            // Raw terminal input not supported in RPC mode
            return () => { };
        },
        setStatus(key, text) {
            // Fire and forget - no response needed
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "setStatus",
                statusKey: key,
                statusText: text,
            });
        },
        setWorkingMessage(_message) {
            // Working message not supported in RPC mode - requires TUI loader access
        },
        setWorkingVisible(_visible) {
            // Working visibility not supported in RPC mode - requires TUI loader access
        },
        setWorkingIndicator(_options) {
            // Working indicator customization not supported in RPC mode - requires TUI loader access
        },
        setHiddenThinkingLabel(_label) {
            // Hidden thinking label not supported in RPC mode - requires TUI message rendering access
        },
        setWidget(key, content, options) {
            // Only support string arrays in RPC mode - factory functions are ignored
            if (content === undefined || Array.isArray(content)) {
                output({
                    type: "extension_ui_request",
                    id: crypto.randomUUID(),
                    method: "setWidget",
                    widgetKey: key,
                    widgetLines: content,
                    widgetPlacement: options?.placement,
                });
            }
            // Component factories are not supported in RPC mode - would need TUI access
        },
        setFooter(_factory) {
            // Custom footer not supported in RPC mode - requires TUI access
        },
        setHeader(_factory) {
            // Custom header not supported in RPC mode - requires TUI access
        },
        setTitle(title) {
            // Fire and forget - host can implement terminal title control
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "setTitle",
                title,
            });
        },
        async custom() {
            // Custom UI not supported in RPC mode
            return undefined;
        },
        pasteToEditor(text) {
            // Paste handling not supported in RPC mode - falls back to setEditorText
            this.setEditorText(text);
        },
        setEditorText(text) {
            // Fire and forget - host can implement editor control
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "set_editor_text",
                text,
            });
        },
        getEditorText() {
            // Synchronous method can't wait for RPC response
            // Host should track editor state locally if needed
            return "";
        },
        async editor(title, prefill) {
            if (shuttingDown) return undefined;
            const id = crypto.randomUUID();
            return new Promise((resolve, reject) => {
                pendingExtensionRequests.set(id, {
                    cancel: () => {
                        pendingExtensionRequests.delete(id);
                        if (process.env.PI_DESKTOP_SESSION === '1') output({ type: 'extension_ui_closed', id });
                        resolve(undefined);
                    },
                    resolve: (response) => {
                        if ("cancelled" in response && response.cancelled) {
                            resolve(undefined);
                        }
                        else if ("value" in response) {
                            resolve(response.value);
                        }
                        else {
                            resolve(undefined);
                        }
                    },
                    reject,
                });
                output({ type: "extension_ui_request", id, method: "editor", title, prefill });
            });
        },
        addAutocompleteProvider() {
            // Autocomplete provider composition is not supported in RPC mode
        },
        setEditorComponent() {
            // Custom editor components not supported in RPC mode
        },
        getEditorComponent() {
            // Custom editor components not supported in RPC mode
            return undefined;
        },
        get theme() {
            return theme;
        },
        getAllThemes() {
            return [];
        },
        getTheme(_name) {
            return undefined;
        },
        setTheme(_theme) {
            // Theme switching not supported in RPC mode
            return { success: false, error: "Theme switching not supported in RPC mode" };
        },
        getToolsExpanded() {
            // Tool expansion not supported in RPC mode - no TUI
            return false;
        },
        setToolsExpanded(_expanded) {
            // Tool expansion not supported in RPC mode - no TUI
        },
    });
    runtimeHost.setRebindSession(async () => {
        await rebindSession();
    });
    const rebindSession = async () => {
        if (session !== runtimeHost.session) desktopStreamingPreview?.reset();
        session = runtimeHost.session;
        await session.bindExtensions({
            uiContext: createExtensionUIContext(),
            mode: "rpc",
            commandContextActions: {
                waitForIdle: () => session.waitForIdle(),
                newSession: async (options) => runtimeHost.newSession(options),
                fork: async (entryId, forkOptions) => {
                    const result = await runtimeHost.fork(entryId, forkOptions);
                    return { cancelled: result.cancelled };
                },
                navigateTree: async (targetId, options) => {
                    const result = await session.navigateTree(targetId, {
                        summarize: options?.summarize,
                        customInstructions: options?.customInstructions,
                        replaceInstructions: options?.replaceInstructions,
                        label: options?.label,
                    });
                    return { cancelled: result.cancelled };
                },
                switchSession: async (sessionPath, options) => {
                    return runtimeHost.switchSession(sessionPath, options);
                },
                reload: async () => {
                    await session.reload();
                },
            },
            shutdownHandler: () => {
                shutdownRequested = true;
            },
            onError: (err) => {
                output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
            },
        });
        unsubscribe?.();
        unsubscribeBackpressure?.();
        const boundSession = session;
        unsubscribe = session.subscribe((event) => {
            if (session !== boundSession) return;
            output(toJsonEvent(event));
            if (event.type === "agent_settled") {
                void checkShutdownRequested();
            }
        });
        unsubscribeBackpressure = session.agent.subscribe(async () => {
            await waitForRawStdoutBackpressure();
        });
    };
    const registerSignalHandlers = () => {
        const signals = ["SIGTERM"];
        if (process.platform !== "win32") {
            signals.push("SIGHUP");
        }
        for (const signal of signals) {
            const handler = () => {
                killTrackedDetachedChildren();
                void shutdown(signal === "SIGHUP" ? 129 : 143, signal);
            };
            process.on(signal, handler);
            signalCleanupHandlers.push(() => process.off(signal, handler));
        }
    };
    await rebindSession();
    registerSignalHandlers();
    // Handle a single command
    const handleCommand = async (command) => {
        const id = command.id;
        switch (command.type) {
            // =================================================================
            // Prompting
            // =================================================================
            case "prompt": {
                const desktop = process.env.PI_DESKTOP_SESSION === "1";
                const desktopInputId = command.desktopInputId;
                const recoveryMessageId = command.recoveryMessageId;
                if (desktopInputId !== undefined && (!desktop || !isDesktopInputId(desktopInputId)))
                    throw new Error("Invalid desktop input ID.");
                if (recoveryMessageId !== undefined && (!desktop || !isDesktopInputId(recoveryMessageId)))
                    throw new Error("Invalid desktop recovered message ID.");
                const promptSession = session;
                const desktopInput = desktop ? {
                    ...desktopInputPayload(command.message, command.images),
                    id: recoveryMessageId ?? desktopInputId ?? crypto.randomUUID(),
                    recovered: recoveryMessageId !== undefined,
                } : undefined;
                if (recoveryMessageId !== undefined) {
                    const status = promptSession.reserveDesktopInput(recoveryMessageId);
                    if (status !== "missing") return success(id, "prompt", { recoveryMessageId, status });
                }
                // Start prompt handling immediately, but emit the authoritative response only after
                // prompt preflight succeeds. Queued and immediately handled prompts also count as success.
                let preflightSucceeded = false;
                void promptSession
                    .prompt(command.message, {
                    images: command.images,
                    streamingBehavior: command.streamingBehavior,
                    source: "rpc",
                    desktopInput,
                    preflightResult: (didSucceed, disposition) => {
                        if (didSucceed) {
                            preflightSucceeded = true;
                            let data;
                            if (recoveryMessageId !== undefined) {
                                let status = "pending";
                                if (disposition === "handled") {
                                    try {
                                        promptSession.finishDesktopInputCommand(recoveryMessageId);
                                        status = "delivered";
                                    } catch { /* An accepted command remains uncertain if its receipt cannot be written. */ }
                                }
                                data = { recoveryMessageId, status };
                            }
                            else if (desktopInputId !== undefined && disposition !== undefined) {
                                data = { disposition };
                            }
                            output(success(id, "prompt", data));
                        }
                    },
                })
                    .catch((e) => {
                    if (!preflightSucceeded) {
                            if (recoveryMessageId !== undefined) promptSession.releaseDesktopInput(recoveryMessageId);
                        output(error(id, "prompt", e.message));
                    }
                });
                return undefined;
            }
            case "steer": {
                await session.steer(command.message, command.images, "rpc");
                return success(id, "steer");
            }
            case "follow_up": {
                await session.followUp(command.message, command.images, "rpc");
                return success(id, "follow_up");
            }
            case "abort": {
                await session.abort();
                return success(id, "abort");
            }
            case "clear_queue": {
                if (command.recoveryId !== undefined) {
                    if (process.env.PI_DESKTOP_SESSION !== "1" || command.abortPendingInput !== true)
                        throw new Error("Desktop queue recovery requires a desktop close request.");
                    return success(id, "clear_queue", { recovery: session.recoverDesktopQueue(command.recoveryId) });
                }
                return success(id, "clear_queue", session.clearQueue({ abortPendingInput: command.abortPendingInput === true }));
            }
            case "desktop_input_status": {
                if (process.env.PI_DESKTOP_SESSION !== "1") throw new Error("Desktop input status requires a desktop session.");
                return success(id, "desktop_input_status", { status: session.desktopInputStatus(command.recoveryMessageId) });
            }
            case "new_session": {
                const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
                const result = await runtimeHost.newSession(options);
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "new_session", result);
            }
            // =================================================================
            // State
            // =================================================================
            case "get_state": {
                const state = {
                    model: session.model,
                    thinkingLevel: session.thinkingLevel,
                    isStreaming: session.isStreaming,
                    isCompacting: session.isCompacting,
                    steeringMode: session.steeringMode,
                    followUpMode: session.followUpMode,
                    sessionFile: session.sessionFile,
                    sessionId: session.sessionId,
                    sessionName: session.sessionName,
                    autoCompactionEnabled: session.autoCompactionEnabled,
                    messageCount: session.messages.length,
                    pendingMessageCount: session.pendingMessageCount,
                };
                return success(id, "get_state", state);
            }
            // =================================================================
            // Model
            // =================================================================
            case "set_model": {
                if (command.provider === "openai-codex") await session.modelRuntime.ensureCodexCatalog?.(AbortSignal.timeout(8_000));
                const models = session.modelRuntime.getAvailableSnapshot();
                const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
                if (!model) {
                    return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
                }
                await session.setModel(model);
                return success(id, "set_model", model);
            }
            case "cycle_model": {
                const result = await session.cycleModel();
                if (!result) {
                    return success(id, "cycle_model", null);
                }
                return success(id, "cycle_model", result);
            }
            case "get_available_models": {
                // A just-started process must answer from the cached catalogs its providers restore at
                // registration, not from the static lists; a provider that never restores cannot hold this.
                await raceWithAbortSignal(session.modelRuntime.whenRegistrationsRestored(), AbortSignal.timeout(3_000)).catch(() => { });
                await session.modelRuntime.ensureCodexCatalog?.(AbortSignal.timeout(8_000));
                const models = session.modelRuntime.getAvailableSnapshot();
                return success(id, "get_available_models", { models });
            }
            case "refresh_models": {
                // "Refresh catalogs": every provider is asked again, past the freshness windows the automatic
                // refresh keeps. cachedOnly re-reads the lists another process just saved and goes nowhere.
                const runtime = session.modelRuntime;
                if (command.cachedOnly !== undefined && typeof command.cachedOnly !== "boolean") {
                    return error(id, "refresh_models", "cachedOnly must be a boolean");
                }
                if (command.cachedOnly !== true && runtime.modelNetworkEnabled === false) {
                    return error(id, "refresh_models", "Offline mode is on (PI_OFFLINE is set), so model catalogs are not fetched.");
                }
                // A provider restoring its saved list replaces any refresh already running for it, so a
                // refresh sent just after start would be dropped for exactly those providers.
                await raceWithAbortSignal(runtime.whenRegistrationsRestored(), AbortSignal.timeout(3_000)).catch(() => { });
                const signal = AbortSignal.timeout(90_000);
                const options = command.cachedOnly === true ? { allowNetwork: false, signal } : { allowNetwork: true, force: true, signal };
                let result = await runtime.refresh(options);
                // Something else in the session (the extensions republish saved lists as they start) can replace the
                // pass still running for a provider, and the replaced pass leaves nothing. Those providers are asked
                // again, a little later, so a click right after start does not come back with half the lists.
                for (let again = 0; again < 2 && result.superseded?.length && !result.aborted; again++) {
                    await new Promise((resolve) => setTimeout(resolve, 400));
                    const retry = await runtime.refresh({ ...options, providers: result.superseded });
                    result = { aborted: retry.aborted, errors: new Map([...result.errors, ...retry.errors]), superseded: retry.superseded };
                }
                // Still replaced after the retries: not refreshed by this request, so it is reported as not reached.
                const errors = [...result.errors].map(([provider, failure]) => ({ provider, message: String(failure?.message ?? failure).slice(0, 300) }));
                for (const provider of result.superseded ?? []) {
                    errors.push({ provider, message: "Another refresh kept replacing this one; try again in a moment." });
                }
                return success(id, "refresh_models", {
                    total: runtime.getAvailableSnapshot().length,
                    errors,
                    aborted: result.aborted,
                });
            }
            // =================================================================
            // Thinking
            // =================================================================
            case "set_thinking_level": {
                session.setThinkingLevel(command.level);
                return success(id, "set_thinking_level");
            }
            case "cycle_thinking_level": {
                const level = session.cycleThinkingLevel();
                if (!level) {
                    return success(id, "cycle_thinking_level", null);
                }
                return success(id, "cycle_thinking_level", { level });
            }
            case "get_available_thinking_levels": {
                const levels = session.getAvailableThinkingLevels();
                return success(id, "get_available_thinking_levels", { levels });
            }
            // =================================================================
            // Queue Modes
            // =================================================================
            case "set_steering_mode": {
                session.setSteeringMode(command.mode);
                return success(id, "set_steering_mode");
            }
            case "set_follow_up_mode": {
                session.setFollowUpMode(command.mode);
                return success(id, "set_follow_up_mode");
            }
            // =================================================================
            // Compaction
            // =================================================================
            case "compact": {
                const result = await session.compact(command.customInstructions);
                return success(id, "compact", result);
            }
            case "set_auto_compaction": {
                session.setAutoCompactionEnabled(command.enabled);
                return success(id, "set_auto_compaction");
            }
            // =================================================================
            // Retry
            // =================================================================
            case "set_auto_retry": {
                session.setAutoRetryEnabled(command.enabled);
                return success(id, "set_auto_retry");
            }
            case "abort_retry": {
                session.abortRetry();
                return success(id, "abort_retry");
            }
            // =================================================================
            // Bash
            // =================================================================
            case "bash": {
                const eventResult = await session.extensionRunner.emitUserBash({
                    type: "user_bash",
                    command: command.command,
                    excludeFromContext: command.excludeFromContext ?? false,
                    cwd: session.sessionManager.getCwd(),
                });
                if (eventResult?.result) {
                    session.recordBashResult(command.command, eventResult.result, {
                        excludeFromContext: command.excludeFromContext,
                    });
                    return success(id, "bash", eventResult.result);
                }
                const result = await session.executeBash(command.command, undefined, {
                    excludeFromContext: command.excludeFromContext,
                    id,
                    operations: eventResult?.operations,
                });
                return success(id, "bash", result);
            }
            case "abort_bash": {
                session.abortBash();
                return success(id, "abort_bash");
            }
            // =================================================================
            // Session
            // =================================================================
            case "get_session_stats": {
                const stats = session.getSessionStats();
                return success(id, "get_session_stats", stats);
            }
            case "export_html": {
                const path = await session.exportToHtml(command.outputPath);
                return success(id, "export_html", { path });
            }
            case "switch_session": {
                const result = await runtimeHost.switchSession(command.sessionPath);
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "switch_session", result);
            }
            case "fork": {
                const result = await runtimeHost.fork(command.entryId);
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
            }
            case "clone": {
                const leafId = session.sessionManager.getLeafId();
                if (!leafId) {
                    return error(id, "clone", "Cannot clone session: no current entry selected");
                }
                const result = await runtimeHost.fork(leafId, { position: "at" });
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "clone", { cancelled: result.cancelled });
            }
            case "get_fork_messages": {
                const messages = session.getUserMessagesForForking();
                return success(id, "get_fork_messages", { messages });
            }
            case "get_entries": {
                const sessionManager = session.sessionManager;
                let entries = sessionManager.getEntries();
                if (command.since !== undefined) {
                    const sinceIndex = entries.findIndex((e) => e.id === command.since);
                    if (sinceIndex === -1) {
                        return error(id, "get_entries", `Entry not found: ${command.since}`);
                    }
                    entries = entries.slice(sinceIndex + 1);
                }
                return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });
            }
            case "get_tree": {
                const sessionManager = session.sessionManager;
                return success(id, "get_tree", { tree: sessionManager.getTree(), leafId: sessionManager.getLeafId() });
            }
            case "get_last_assistant_text": {
                const text = session.getLastAssistantText();
                return success(id, "get_last_assistant_text", { text });
            }
            case "set_session_name": {
                const name = command.name.trim();
                if (!name) {
                    return error(id, "set_session_name", "Session name cannot be empty");
                }
                session.setSessionName(name);
                return success(id, "set_session_name");
            }
            // =================================================================
            // Messages
            // =================================================================
            case "get_messages": {
                if (command.projection === 'desktop') {
                    const page = desktopSessionHistory(session.sessionManager, { limit: command.limit, before: command.before, anchor: command.anchor });
                    const initial = command.before === undefined;
                    const userMessage = initial ? desktopStreamingPreview?.userMessage : null;
                    // A parallel result may already be persisted while its
                    // message_end hook is still pending publication.
                    const persistedTools = new Set(page.reset ? [] : page.messages.filter(message => message.role === 'toolResult').map(message => message.toolCallId));
                    const toolMessages = initial ? (desktopStreamingPreview?.toolMessages ?? []).filter(message => !persistedTools.has(message.toolCallId)) : [];
                    const live = session.agent.state.streamingMessage;
                    const streamingMessage = !initial ? null : desktopStreamingPreview
                        ? desktopStreamingPreview.snapshot()
                        : live?.role === 'assistant' ? desktopMessage(live) : null;
                    const data = page.reset ? { ...page, messages: [] } : {
                        ...page,
                        messages: userMessage || toolMessages.length ? [...page.messages, ...toolMessages, ...(userMessage ? [userMessage] : [])] : page.messages,
                        isStreaming: session.isStreaming,
                        streamingMessage,
                    };
                    // Capture and queue this record without yielding to an
                    // event that would advance the desktop replay boundary.
                    output(success(id, "get_messages", data));
                    return undefined;
                }
                return success(id, "get_messages", { messages: session.messages });
            }
            // =================================================================
            // Commands (available for invocation via prompt)
            // =================================================================
            case "get_commands": {
                const commands = [];
                for (const command of session.extensionRunner.getRegisteredCommands()) {
                    commands.push({
                        name: command.invocationName,
                        description: command.description,
                        source: "extension",
                        sourceInfo: command.sourceInfo,
                        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
                        ...(command.chainable ? { chainable: true } : {}),
                        ...(command.hidden ? { hidden: true } : {}),
                        ...(command.interactiveOnly ? { interactiveOnly: true } : {}),
                    });
                }
                for (const template of session.promptTemplates) {
                    commands.push({
                        name: template.name,
                        description: template.description,
                        source: "prompt",
                        sourceInfo: template.sourceInfo,
                    });
                }
                for (const skill of session.resourceLoader.getSkills().skills) {
                    commands.push({
                        name: `skill:${skill.name}`,
                        description: skill.description,
                        source: "skill",
                        sourceInfo: skill.sourceInfo,
                    });
                }
                return success(id, "get_commands", { commands });
            }
            default: {
                const unknownCommand = command;
                return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
            }
        }
    };
    /**
     * Check if shutdown was requested and perform shutdown if so.
     * Called after handling each command when waiting for the next command.
     */
    let detachInput = () => { };
    async function shutdown(exitCode = 0, signal) {
        if (shuttingDown) {
            process.exit(exitCode);
        }
        shuttingDown = true;
        // EOF is the desktop's normal close. Reap tracked detached jobs before
        // extension disposal can stall or the supervising process escalates.
        killTrackedDetachedChildren();
        for (const pending of [...pendingExtensionRequests.values()]) pending.cancel?.();
        for (const cleanup of signalCleanupHandlers) {
            cleanup();
        }
        unsubscribe?.();
        unsubscribeBackpressure?.();
        await runtimeHost.dispose();
        detachInput();
        process.stdin.pause();
        if (signal !== "SIGTERM") {
            await flushRawStdout();
        }
        process.exit(exitCode);
    }
    async function checkShutdownRequested() {
        if (!shutdownRequested)
            return;
        await shutdown();
    }
    const handleInputLine = async (line) => {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch (parseError) {
            output(error(undefined, "parse", `Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`));
            await waitForRawStdoutBackpressure();
            return;
        }
        // Handle extension UI responses
        if (typeof parsed === "object" &&
            parsed !== null &&
            "type" in parsed &&
            parsed.type === "extension_ui_response") {
            const response = parsed;
            const pending = pendingExtensionRequests.get(response.id);
            if (pending) {
                pendingExtensionRequests.delete(response.id);
                pending.resolve(response);
            }
            return;
        }
        const command = parsed;
        try {
            const response = await handleCommand(command);
            if (response) {
                output(response);
                await waitForRawStdoutBackpressure();
            }
            await checkShutdownRequested();
        }
        catch (commandError) {
            output(error(command.id, command.type, commandError instanceof Error ? commandError.message : String(commandError)));
            await waitForRawStdoutBackpressure();
        }
    };
    const onInputEnd = () => {
        void shutdown();
    };
    process.stdin.on("end", onInputEnd);
    detachInput = (() => {
        const detachJsonl = attachJsonlLineReader(process.stdin, (line) => {
            void handleInputLine(line);
        });
        return () => {
            detachJsonl();
            process.stdin.off("end", onInputEnd);
        };
    })();
    // Keep process alive forever
    return new Promise(() => { });
}
