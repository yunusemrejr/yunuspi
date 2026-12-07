/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */
import { EventStream, validateToolArguments, } from "@yunuspi/ai";
import { AgentToolError } from "./harness/types.js";
import { getDefaultStreamFn } from "./stream-fn.js";
/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(prompts, context, config, signal, streamFn) {
    const stream = createAgentStream();
    void runAgentLoop(prompts, context, config, async (event) => {
        stream.push(event);
    }, signal, streamFn).then((messages) => {
        stream.end(messages);
    }, (error) => {
        // Hard failure before/without agent_end: end so result()/iteration
        // never hang and the rejection is not left unhandled. AgentEvent has
        // no error variant — terminate with empty messages.
        stream.end([]);
        console.warn(`agentLoop failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return stream;
}
/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(context, config, signal, streamFn) {
    if (context.messages.length === 0) {
        throw new Error("Cannot continue: no messages in context");
    }
    if (context.messages[context.messages.length - 1].role === "assistant") {
        throw new Error("Cannot continue from message role: assistant");
    }
    const stream = createAgentStream();
    void runAgentLoopContinue(context, config, async (event) => {
        stream.push(event);
    }, signal, streamFn).then((messages) => {
        stream.end(messages);
    }, (error) => {
        // Same terminal guarantee as agentLoop: never leave awaiters hung.
        stream.end([]);
        console.warn(`agentLoopContinue failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return stream;
}
export async function runAgentLoop(prompts, context, config, emit, signal, streamFn) {
    const newMessages = [];
    const currentContext = {
        ...context,
        messages: context.messages.slice(),
    };
    await emit({ type: "agent_start" });
    await emit({ type: "turn_start" });
    for (const prompt of prompts) {
        if (config.canDeliverMessage?.(prompt, signal) === false) continue;
        await emit({ type: "message_start", message: prompt });
        await emit({ type: "message_end", message: prompt });
        currentContext.messages.push(prompt);
        newMessages.push(prompt);
    }
    const hasInitialRequest = prompts.length === 0 || newMessages.length > 0;
    await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn(), hasInitialRequest);
    return newMessages;
}
export async function runAgentLoopContinue(context, config, emit, signal, streamFn) {
    if (context.messages.length === 0) {
        throw new Error("Cannot continue: no messages in context");
    }
    if (context.messages[context.messages.length - 1].role === "assistant") {
        throw new Error("Cannot continue from message role: assistant");
    }
    const newMessages = [];
    const currentContext = { ...context };
    await emit({ type: "agent_start" });
    await emit({ type: "turn_start" });
    await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
    return newMessages;
}
function createAgentStream() {
    return new EventStream((event) => event.type === "agent_end", (event) => (event.type === "agent_end" ? event.messages : []));
}
/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(initialContext, newMessages, initialConfig, signal, emit, streamFunction, hasInitialRequest = true) {
    let currentContext = initialContext;
    // Context added outside the loop goes to the end, where it cannot split a tool call from its result.
    const takeAppendedMessages = () => {
        for (const message of config.takeAppendedMessages?.() ?? []) {
            if (!currentContext.messages.includes(message)) currentContext.messages.push(message);
        }
    };
    let config = initialConfig;
    let lastCompletedTurn;
    // Check for steering messages at start (user may have typed while waiting)
    let pendingMessages = signal?.aborted ? [] : (await config.getSteeringMessages?.()) || [];
    if (!hasInitialRequest && pendingMessages.length === 0 && !signal?.aborted && config.consumePendingMessages) {
        // A continuation normally skips the first poll because it already
        // drained one steer. Poll again if that steer could not be delivered.
        pendingMessages = (await config.getSteeringMessages?.()) || [];
    }
    let pendingFollowUp = false;
    let hasMoreToolCalls = hasInitialRequest;
    // Outer loop: continues when queued follow-up messages arrive after agent would stop
    while (!signal?.aborted) {
        // Inner loop: process tool calls and steering messages
        while (!signal?.aborted && (hasMoreToolCalls || pendingMessages.length > 0)) {
            if (lastCompletedTurn) {
                const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
                if (signal?.aborted) break;
                if (nextTurnSnapshot) {
                    currentContext = nextTurnSnapshot.context ?? currentContext;
                    config = {
                        ...config,
                        model: nextTurnSnapshot.model ?? config.model,
                        reasoning: nextTurnSnapshot.thinkingLevel === undefined
                            ? config.reasoning
                            : nextTurnSnapshot.thinkingLevel === "off"
                                ? undefined
                                : nextTurnSnapshot.thinkingLevel,
                    };
                }
                // Listeners can await work. Keep the selection revocable until
                // those hooks finish, then look for any newer steering.
                await emit({ type: "turn_start" });
                if (signal?.aborted) break;
                // Preparation can outlast a new user correction. A staged follow-up stays
                // queued when steering takes its place. Legacy destructive getters cannot
                // safely replace a selection. An already selected steering batch stays FIFO.
                if (pendingMessages.length === 0 ||
                    (pendingFollowUp && config.consumePendingMessages && config.hasInterruptingSteering?.())) {
                    const steering = await config.getSteeringMessages?.();
                    if (steering?.length) pendingMessages = steering;
                }
            }
            if (signal?.aborted) break;
            // Process pending messages (inject before next assistant response)
            let delivered = 0;
            while (pendingMessages.length > 0 && !signal?.aborted) {
                const delivery = config.consumePendingMessages?.() ?? pendingMessages;
                pendingMessages = [];
                pendingFollowUp = false;
                for (const message of delivery) {
                    if (config.canDeliverMessage?.(message, signal) === false) continue;
                    await emit({ type: "message_start", message });
                    await emit({ type: "message_end", message });
                    currentContext.messages.push(message);
                    newMessages.push(message);
                    delivered++;
                }
                if (hasMoreToolCalls || delivered > 0 || signal?.aborted || !config.consumePendingMessages) break;
                // The owned queue removed the stale selection. Try the next
                // steering item at the same boundary before looking for follow-ups.
                pendingMessages = (await config.getSteeringMessages?.()) || [];
            }
            if (!hasMoreToolCalls && delivered === 0) break;
            // Stream assistant response
            if (signal?.aborted) break;
            // Again for anything that arrived while this request was being prepared.
            takeAppendedMessages();
            const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
            newMessages.push(message);
            if (message.stopReason === "error" || message.stopReason === "aborted") {
                await emit({ type: "turn_end", message, toolResults: [] });
                await emit({ type: "agent_end", messages: newMessages,
                    ...(signal?.aborted || message.stopReason === "aborted" ? { aborted: true } : {}) });
                return;
            }
            // Check for tool calls
            const toolCalls = message.content.filter((c) => c.type === "toolCall");
            const toolResults = [];
            hasMoreToolCalls = false;
            if (toolCalls.length > 0) {
                // A "length" stop means the output was cut off by the token limit, so
                // every tool call in the message may carry truncated arguments. Fail
                // them all instead of executing potentially borked calls.
                const executedToolBatch = message.stopReason === "length"
                    ? await rejectUnexecutedToolCalls(toolCalls, emit,
                        call => `Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`)
                    : await executeToolCalls(currentContext, message, toolCalls, config, signal, emit);
                toolResults.push(...executedToolBatch.messages);
                if (signal?.aborted && toolResults.length < toolCalls.length) {
                    const skipped = await rejectUnexecutedToolCalls(toolCalls.slice(toolResults.length), emit,
                        () => "Tool call was not executed because the operation was aborted.");
                    toolResults.push(...skipped.messages);
                }
                hasMoreToolCalls = !executedToolBatch.terminate;
                for (const result of toolResults) {
                    currentContext.messages.push(result);
                    newMessages.push(result);
                }
            }
            await emit({ type: "turn_end", message, toolResults });
            // Taken here so they precede later steering and are visible to next-turn compaction.
            takeAppendedMessages();
            if (signal?.aborted) break;
            lastCompletedTurn = {
                message,
                toolResults,
                context: currentContext,
                newMessages,
            };
            const shouldStop = await config.shouldStopAfterTurn?.(lastCompletedTurn);
            if (signal?.aborted) break;
            if (shouldStop) {
                await emit({ type: "agent_end", messages: newMessages });
                return;
            }
            pendingMessages = (await config.getSteeringMessages?.()) || [];
        }
        if (signal?.aborted) break;
        // Agent would stop here. Check for follow-up messages.
        const followUpMessages = (await config.getFollowUpMessages?.()) || [];
        if (followUpMessages.length > 0) {
            // Set as pending so inner loop processes them
            pendingMessages = followUpMessages;
            pendingFollowUp = true;
            continue;
        }
        // No more messages, exit
        break;
    }
    await emit({ type: "agent_end", messages: newMessages, ...(signal?.aborted ? { aborted: true } : {}) });
}
/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
import { piWithStreamIdle } from "@yunuspi/ai/utils/event-stream"; /* PI_STREAM_IDLE_IMPORT */
async function streamAssistantResponse(context, config, signal, emit, streamFunction) {
    // Apply context transform if configured (AgentMessage[] → AgentMessage[])
    let messages = context.messages;
    if (config.transformContext) {
        messages = await config.transformContext(messages, signal);
    }
    // Convert to LLM-compatible messages (AgentMessage[] → Message[])
    const llmMessages = await config.convertToLlm(messages);
    // Build LLM context
    const llmContext = {
        systemPrompt: context.systemPrompt,
        messages: llmMessages,
        tools: context.tools,
    };
    // Resolve API key (important for expiring tokens)
    const resolvedApiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;
    const providerRequest = Object.freeze({ model: config.model, reasoning: config.reasoning });
    let outcomes = [];
    const onPayload = config.onPayload && ((payload, model, requestSignal) => {
        const attempt = [];
        outcomes = attempt;
        return config.onPayload(payload, model ?? config.model, requestSignal, observer => attempt.push(observer));
    });
    const response = await piWithStreamIdle(config.model, { ...config, onPayload, apiKey: resolvedApiKey, signal }, idleOptions => streamFunction(config.model, llmContext, idleOptions)); /* PI_STREAM_IDLE_CALL */
    let partialMessage = null;
    let addedPartial = false;
    const finish = async finalMessage => {
        for (const observe of outcomes.slice()) {
            try { await observe(finalMessage); }
            catch { /* Failure to observe an outcome cannot invalidate the response. */ }
        }
        if (addedPartial) {
            context.messages[context.messages.length - 1] = finalMessage;
        }
        else {
            context.messages.push(finalMessage);
            await emit({ type: "message_start", message: { ...finalMessage } });
        }
        // The retry snapshot can contain model headers and belongs to the live session only.
        const event = { type: "message_end", message: finalMessage };
        Object.defineProperty(event, "providerRequest", { value: providerRequest });
        await emit(event);
        return finalMessage;
    };
    for await (const event of response) {
        switch (event.type) {
            case "start":
                partialMessage = event.partial;
                context.messages.push(partialMessage);
                addedPartial = true;
                await emit({ type: "message_start", message: { ...partialMessage } });
                break;
            case "text_start":
            case "text_delta":
            case "text_end":
            case "thinking_start":
            case "thinking_delta":
            case "thinking_end":
            case "toolcall_start":
            case "toolcall_delta":
            case "toolcall_end":
                if (partialMessage) {
                    partialMessage = event.partial;
                    context.messages[context.messages.length - 1] = partialMessage;
                    await emit({
                        type: "message_update",
                        assistantMessageEvent: event,
                        message: { ...partialMessage },
                    });
                }
                break;
            case "done":
            case "error":
                return finish(await response.result());
        }
    }
    return finish(await response.result());
}
/**
 * Pair requests that could not run with durable tool results, in call order.
 * A truncated response can contain apparently valid but incomplete arguments.
 */
async function rejectUnexecutedToolCalls(toolCalls, emit, reason) {
    const messages = [];
    for (const toolCall of toolCalls) {
        await emit({
            type: "tool_execution_start",
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.arguments,
        });
        const finalized = {
            toolCall,
            result: createErrorToolResult(reason(toolCall)),
            isError: true,
        };
        await emitToolExecutionEnd(finalized, emit);
        const toolResultMessage = createToolResultMessage(finalized);
        await emitToolResultMessage(toolResultMessage, emit);
        messages.push(toolResultMessage);
    }
    return { messages, terminate: false };
}
/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(currentContext, assistantMessage, toolCalls, config, signal, emit) {
    if (signal?.aborted) return { messages: [], terminate: false };
    const hasSequentialToolCall = toolCalls.some((tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential");
    if (config.toolExecution === "sequential") {
        return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
    }
    if (hasSequentialToolCall) {
        const groups = [];
        for (let index = 0; index < toolCalls.length;) {
            const sequential = currentContext.tools?.find((tool) => tool.name === toolCalls[index].name)?.executionMode === "sequential";
            const start = index++;
            if (!sequential) {
                while (index < toolCalls.length && currentContext.tools?.find((tool) => tool.name === toolCalls[index].name)?.executionMode !== "sequential") index++;
            }
            // A sequential tool is a full barrier: earlier execution and
            // finalization settle before its preflight; later preflight waits
            // for the barrier too. Independent calls retain parallel execution.
            const execute = sequential ? executeToolCallsSequential : executeToolCallsParallel;
            groups.push(await execute(currentContext, assistantMessage, toolCalls.slice(start, index), config, signal, emit));
            if (signal?.aborted) break;
        }
        return {
            messages: groups.flatMap((group) => group.messages),
            terminate: groups.length > 0 && groups.every((group) => group.terminate),
        };
    }
    return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}
async function executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit) {
    const finalizedCalls = [];
    const messages = [];
    for (const toolCall of toolCalls) {
        await emit({
            type: "tool_execution_start",
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.arguments,
        });
        const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
        let finalized;
        if (preparation.kind === "immediate") {
            finalized = {
                toolCall,
                result: preparation.result,
                isError: preparation.isError,
            };
        }
        else {
            finalized = await executeOrDeferToolCall(currentContext, assistantMessage, preparation, config, signal, emit);
        }
        await emitToolExecutionEnd(finalized, emit);
        const toolResultMessage = createToolResultMessage(finalized);
        await emitToolResultMessage(toolResultMessage, emit);
        finalizedCalls.push(finalized);
        messages.push(toolResultMessage);
        if (signal?.aborted) {
            break;
        }
    }
    return {
        messages,
        terminate: shouldTerminateToolBatch(finalizedCalls),
    };
}
async function executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit) {
    const finalizedCalls = [];
    for (const toolCall of toolCalls) {
        await emit({
            type: "tool_execution_start",
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.arguments,
        });
        const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
        if (preparation.kind === "immediate") {
            const finalized = {
                toolCall,
                result: preparation.result,
                isError: preparation.isError,
            };
            await emitToolExecutionEnd(finalized, emit);
            finalized.message = createToolResultMessage(finalized);
            await emit({ type: "tool_result_ready", message: finalized.message });
            finalizedCalls.push(finalized);
            if (signal?.aborted) {
                break;
            }
            continue;
        }
        finalizedCalls.push(async () => {
            if (signal?.aborted) {
                const finalized = {
                    toolCall,
                    result: createErrorToolResult("Operation aborted"),
                    isError: true,
                };
                await emitToolExecutionEnd(finalized, emit);
                finalized.message = createToolResultMessage(finalized);
                await emit({ type: "tool_result_ready", message: finalized.message });
                return finalized;
            }
            const finalized = await executeOrDeferToolCall(currentContext, assistantMessage, preparation, config, signal, emit);
            await emitToolExecutionEnd(finalized, emit);
            finalized.message = createToolResultMessage(finalized);
            await emit({ type: "tool_result_ready", message: finalized.message });
            return finalized;
        });
        if (signal?.aborted) {
            break;
        }
    }
    const orderedFinalizedCalls = await Promise.all(finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))));
    const messages = [];
    for (const finalized of orderedFinalizedCalls) {
        const toolResultMessage = finalized.message;
        await emitToolResultMessage(toolResultMessage, emit);
        messages.push(toolResultMessage);
    }
    return {
        messages,
        terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
    };
}
function shouldTerminateToolBatch(finalizedCalls) {
    return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}
function prepareToolCallArguments(tool, toolCall) {
    if (!tool.prepareArguments) {
        return toolCall;
    }
    const preparedArguments = tool.prepareArguments(toolCall.arguments);
    if (preparedArguments === toolCall.arguments) {
        return toolCall;
    }
    return {
        ...toolCall,
        arguments: preparedArguments,
    };
}
function deferredToolResult() {
    return createErrorToolResult("Tool call deferred because a user steering message is waiting. Reconsider it after reading the new instruction.");
}
async function prepareToolCall(currentContext, assistantMessage, toolCall, config, signal) {
    if (signal?.aborted) {
        return { kind: "immediate", result: createErrorToolResult("Operation aborted"), isError: true };
    }
    if (config.hasInterruptingSteering?.()) {
        return { kind: "immediate", result: deferredToolResult(), isError: true };
    }
    const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
    if (!tool) {
        return {
            kind: "immediate",
            result: createErrorToolResult(`Tool ${toolCall.name} not found`),
            isError: true,
        };
    }
    try {
        const preparedToolCall = prepareToolCallArguments(tool, toolCall);
        const validatedArgs = validateToolArguments(tool, preparedToolCall);
        if (config.beforeToolCall) {
            const beforeResult = await config.beforeToolCall({
                assistantMessage,
                toolCall,
                args: validatedArgs,
                context: currentContext,
            }, signal);
            if (signal?.aborted) {
                return {
                    kind: "immediate",
                    result: createErrorToolResult("Operation aborted"),
                    isError: true,
                };
            }
            if (beforeResult?.block) {
                const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
                if (beforeResult.terminate === true) {
                    result.terminate = true;
                }
                return {
                    kind: "immediate",
                    result,
                    isError: true,
                };
            }
        }
        if (signal?.aborted) {
            return {
                kind: "immediate",
                result: createErrorToolResult("Operation aborted"),
                isError: true,
            };
        }
        return {
            kind: "prepared",
            toolCall,
            tool,
            args: validatedArgs,
        };
    }
    catch (error) {
        return {
            kind: "immediate",
            result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
            isError: true,
        };
    }
}
async function executeOrDeferToolCall(currentContext, assistantMessage, preparation, config, signal, emit) {
    // Steering can arrive while a preflight hook or another set of tools is running.
    // Keep a paired result for each call and leave already-started tools alone.
    if (config.hasInterruptingSteering?.()) {
        return { toolCall: preparation.toolCall, result: deferredToolResult(), isError: true };
    }
    const executed = await executePreparedToolCall(preparation, signal, emit);
    return finalizeExecutedToolCall(currentContext, assistantMessage, preparation, executed, config, signal);
}
async function executePreparedToolCall(prepared, signal, emit) {
    const updateEvents = [];
    let acceptingUpdates = true;
    await emit({ type: "tool_run_begin", toolCallId: prepared.toolCall.id, toolName: prepared.toolCall.name });
    try {
        const result = await prepared.tool.execute(prepared.toolCall.id, prepared.args, signal, (partialResult) => {
            if (!acceptingUpdates)
                return;
            updateEvents.push(Promise.resolve(emit({
                type: "tool_execution_update",
                toolCallId: prepared.toolCall.id,
                toolName: prepared.toolCall.name,
                args: prepared.toolCall.arguments,
                partialResult,
            })));
        });
        acceptingUpdates = false;
        await Promise.all(updateEvents);
        return { result, isError: result.isError === true };
    }
    catch (error) {
        acceptingUpdates = false;
        await Promise.all(updateEvents);
        return {
            result: createErrorToolResult(error instanceof Error ? error.message : String(error), AgentToolError.detailsOf(error)),
            isError: true,
        };
    }
    finally {
        acceptingUpdates = false;
    }
}
async function finalizeExecutedToolCall(currentContext, assistantMessage, prepared, executed, config, signal) {
    let result = executed.result;
    let isError = executed.isError;
    if (config.afterToolCall) {
        try {
            const afterResult = await config.afterToolCall({
                assistantMessage,
                toolCall: prepared.toolCall,
                args: prepared.args,
                result,
                isError,
                context: currentContext,
            }, signal);
            if (afterResult) {
                result = {
                    ...result,
                    content: afterResult.content ?? result.content,
                    details: afterResult.details ?? result.details,
                    usage: afterResult.usage ?? result.usage,
                    terminate: afterResult.terminate ?? result.terminate,
                };
                isError = afterResult.isError ?? isError;
            }
        }
        catch (error) {
            result = createErrorToolResult(error instanceof Error ? error.message : String(error));
            isError = true;
        }
    }
    return {
        toolCall: prepared.toolCall,
        result,
        isError,
    };
}
function createErrorToolResult(message, details = {}) {
    return {
        content: [{ type: "text", text: message }],
        details,
    };
}
async function emitToolExecutionEnd(finalized, emit) {
    await emit({
        type: "tool_execution_end",
        toolCallId: finalized.toolCall.id,
        toolName: finalized.toolCall.name,
        result: finalized.result,
        isError: finalized.isError,
    });
}
function createToolResultMessage(finalized) {
    return {
        role: "toolResult",
        toolCallId: finalized.toolCall.id,
        toolName: finalized.toolCall.name,
        // Untyped tools (JS extensions) can return results without content; normalize
        // so the null never enters session history or provider payloads.
        content: finalized.result.content ?? [],
        details: finalized.result.details,
        usage: finalized.result.usage,
        ...(finalized.result.addedToolNames?.length ? { addedToolNames: finalized.result.addedToolNames } : {}),
        isError: finalized.isError,
        timestamp: Date.now(),
    };
}
async function emitToolResultMessage(toolResultMessage, emit) {
    await emit({ type: "message_start", message: toolResultMessage });
    await emit({ type: "message_end", message: toolResultMessage });
}
