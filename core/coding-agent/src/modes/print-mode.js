/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */
import { flushRawStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../core/output-guard.js";
import { killTrackedDetachedChildren } from "../utils/shell.js";
import { toJsonEvent } from "./json-event.js";
/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost, options) {
    const { mode, messages = [], initialMessage, initialImages } = options;
    let exitCode = 0;
    let session = runtimeHost.session;
    let finalAssistantMessage;
    let beforeVerification;
    let unsubscribe;
    let unsubscribeBackpressure;
    let disposal;
    let shutdownSignaled = false;
    const signalCleanupHandlers = [];
    const disposeRuntime = () => disposal ??= (async () => {
        try {
            // Shutdown hooks can append billing receipts that JSON clients need.
            await runtimeHost.dispose();
        }
        finally {
            unsubscribe?.();
            unsubscribeBackpressure?.();
            await flushRawStdout();
        }
    })();
    const registerSignalHandlers = () => {
        const signals = ["SIGTERM"];
        if (process.platform !== "win32") {
            signals.push("SIGHUP");
        }
        for (const signal of signals) {
            const handler = () => {
                shutdownSignaled = true;
                killTrackedDetachedChildren();
                void disposeRuntime().finally(() => {
                    process.exit(signal === "SIGHUP" ? 129 : 143);
                });
            };
            process.on(signal, handler);
            signalCleanupHandlers.push(() => process.off(signal, handler));
        }
    };
    registerSignalHandlers();
    runtimeHost.setRebindSession(async () => {
        await rebindSession();
    });
    const rebindSession = async () => {
        session = runtimeHost.session;
        await session.bindExtensions({
            mode: mode === "json" ? "json" : "print",
            commandContextActions: {
                waitForIdle: () => session.waitForIdle(),
                newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
                fork: async (entryId, forkOptions) => {
                    const result = await runtimeHost.fork(entryId, forkOptions);
                    return { cancelled: result.cancelled };
                },
                navigateTree: async (targetId, navigateOptions) => {
                    const result = await session.navigateTree(targetId, {
                        summarize: navigateOptions?.summarize,
                        customInstructions: navigateOptions?.customInstructions,
                        replaceInstructions: navigateOptions?.replaceInstructions,
                        label: navigateOptions?.label,
                    });
                    return { cancelled: result.cancelled };
                },
                switchSession: async (sessionPath, switchOptions) => {
                    return runtimeHost.switchSession(sessionPath, switchOptions);
                },
                reload: async () => {
                    await session.reload();
                },
            },
            onError: (err) => {
                console.error(`Extension error (${err.extensionPath}): ${err.error}`);
            },
        });
        unsubscribe?.();
        unsubscribeBackpressure?.();
        unsubscribe = session.subscribe((event) => {
            // Post-turn custom messages (including advisory intelligence) may
            // follow the assistant in state. Track this prompt's actual model
            // response, not whichever persisted message happens to be last.
            if (event.type === "message_end" && event.message.role === "assistant") {
                finalAssistantMessage = event.message;
            }
            if (mode === "text" && event.type === "message_end" && event.message.role === "custom"
                && event.message.customType === "project-test-followup" && finalAssistantMessage?.stopReason === "stop") {
                beforeVerification ??= finalAssistantMessage;
            }
            if (mode === "json") {
                const frame = toJsonEvent(event);
                writeRawStdout(`${JSON.stringify(event.type === "agent_start" ? { ...frame, settlementEvent: "print_settled" } : frame)}\n`);
            }
        });
        unsubscribeBackpressure =
            mode === "json"
                ? session.agent.subscribe(async () => {
                    await waitForRawStdoutBackpressure();
                })
                : undefined;
    };
    const runPrompt = async (text, promptOptions) => {
        await session.prompt(text, promptOptions);
        // A command can start a run without awaiting it (/goal), in this session or in one it switched to.
        let settled;
        do {
            settled = session;
            await settled.waitForExtensionRuns();
        } while (settled !== session);
    };
    try {
        if (mode === "json") {
            const header = session.sessionManager.getHeader();
            if (header) {
                writeRawStdout(`${JSON.stringify(header)}\n`);
            }
        }
        await rebindSession();
        if (initialMessage) {
            beforeVerification = finalAssistantMessage = undefined;
            await runPrompt(initialMessage, { images: initialImages });
        }
        for (const message of messages) {
            // A slash command may complete without inference. Never print an
            // earlier turn's answer or error for that command.
            beforeVerification = finalAssistantMessage = undefined;
            await runPrompt(message);
        }
        if (mode === "text") {
            if (finalAssistantMessage) {
                const assistantMsg = finalAssistantMessage;
                if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
                    console.error(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
                    exitCode = 1;
                }
                else {
                    const text = message => message.content.filter(block => block.type === "text").map(block => block.text).join("\n");
                    const prior = beforeVerification && text(beforeVerification);
                    const answer = text(assistantMsg);
                    if (prior && answer !== prior) writeRawStdout(`${prior}\n`);
                    if (answer) writeRawStdout(`${answer}\n`);
                }
            }
        }
        return exitCode;
    }
    catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        exitCode = 1;
        return exitCode;
    }
    finally {
        try {
            await disposeRuntime();
            if (mode === "json" && !shutdownSignaled) {
                // An assistant response and agent_settled precede shutdown hooks.
                // The parent may start its process drain only after their output.
                writeRawStdout(`${JSON.stringify({ type: "print_settled", exitCode })}\n`);
                await flushRawStdout();
            }
        }
        finally {
            for (const cleanup of signalCleanupHandlers) {
                cleanup();
            }
        }
    }
}
