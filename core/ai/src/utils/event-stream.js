import { getSharedProviderCooldown, setSharedProviderCooldown } from "./provider-retry.js";

// Generic event stream class for async iteration
export class EventStream {
    queue = [];
    queueHead = 0;
    waiting = [];
    done = false;
    finalResultPromise;
    resolveFinalResult;
    isComplete;
    extractResult;
    constructor(isComplete, extractResult) {
        this.isComplete = isComplete;
        this.extractResult = extractResult;
        this.finalResultPromise = new Promise((resolve) => {
            this.resolveFinalResult = resolve;
        });
    }
    push(event) {
        if (this.done)
            return;
        if (this.isComplete(event)) {
            this.done = true;
            this.resolveFinalResult(this.extractResult(event));
        }
        // Deliver to waiting consumer or queue it
        const waiter = this.waiting.shift();
        if (waiter) {
            waiter({ value: event, done: false });
        }
        else {
            this.queue.push(event);
        }
        // A terminal push is sufficient to close the stream. Producers are
        // not required to call end() again, and every parked reader must wake.
        if (this.done) this.finishWaiting();
    }
    end(result) {
        this.done = true;
        if (result !== undefined) {
            this.resolveFinalResult(result);
        }
        this.finishWaiting();
    }
    finishWaiting() {
        for (const waiter of this.waiting) {
            waiter({ value: undefined, done: true });
        }
        this.waiting = [];
    }
    async *[Symbol.asyncIterator]() {
        while (true) {
            if (this.queueHead < this.queue.length) {
                const value = this.queue[this.queueHead];
                this.queue[this.queueHead++] = undefined;
                // Amortized constant-time dequeue, releasing consumed values
                // immediately and keeping the backing array bounded.
                if (this.queueHead === this.queue.length) {
                    this.queue = [];
                    this.queueHead = 0;
                }
                else if (this.queueHead >= 1024 && this.queueHead * 2 >= this.queue.length) {
                    this.queue = this.queue.slice(this.queueHead);
                    this.queueHead = 0;
                }
                yield value;
            }
            else if (this.done) {
                return;
            }
            else {
                const result = await new Promise((resolve) => this.waiting.push(resolve));
                if (result.done)
                    return;
                yield result.value;
            }
        }
    }
    result() {
        return this.finalResultPromise;
    }
}
export class AssistantMessageEventStream extends EventStream {
    constructor() {
        super((event) => event.type === "done" || event.type === "error", (event) => {
            if (event.type === "done") {
                return event.message;
            }
            else if (event.type === "error") {
                return event.error;
            }
            throw new Error("Unexpected event type for final result");
        });
    }
}
/** Factory function for AssistantMessageEventStream (for use in extensions) */

/* PI_STREAM_IDLE_V1: event progress, including thinking/tool fragments. */
// Symbol.for also deduplicates a runtime bundle calling an SDK custom stream.
// This marker is written ONLY to our own child signal, never the caller's.
const piStreamIdleSignalOwner = Symbol.for("pi-harness.stream-idle.v1");
// APIs whose reasoning arrives as stream events; others (hidden reasoning)
// may be legitimately silent for minutes and keep the full inactivity budget.
const piStreamsReasoning = new Set(["openai-completions", "anthropic-messages", "mistral-conversations"]);
const PI_FIRST_EVENT_DEFAULT_MS = 120000;
function piFirstEventBudget(model, options, idleMs) {
    if (idleMs <= 0) return 0;
    const configured = options?.firstEventTimeoutMs ?? options?.env?.PI_STREAM_FIRST_EVENT_MS ??
        (typeof process !== "undefined" ? process.env?.PI_STREAM_FIRST_EVENT_MS : undefined);
    if (configured !== undefined && String(configured).trim() !== "") {
        const ms = Number(configured);
        if (!Number.isFinite(ms) || ms < 0 || ms > 2147483647)
            throw new Error("Invalid PI_STREAM_FIRST_EVENT_MS/firstEventTimeoutMs budget: " + String(configured));
        return ms === 0 ? idleMs : Math.min(idleMs, Math.floor(ms));
    }
    if (model?.reasoning && !piStreamsReasoning.has(model.api)) return idleMs;
    return Math.min(idleMs, PI_FIRST_EVENT_DEFAULT_MS);
}
export function piWithStreamIdle(model, options, start) {
    if (options?.signal?.[piStreamIdleSignalOwner] === true) return start(options);
    const outer = new AssistantMessageEventStream();
    const controller = new AbortController();
    const callerSignal = options?.signal;
    let timer, pendingStop, iterator, finished = false, lastMessage;
    let started = false, payloadEntered = false, payloadReleased = false;
    let deniedUntil;
    const recordLocalFailure = (message) => {
        // Once any payload passed preflight, a later denial or cancellation
        // cannot tell us whether that earlier attempt incurred a charge.
        const { usage } = message;
        if ((started && (!payloadEntered || payloadReleased || lastMessage)) || !usage || message.responseId ||
            usage.totalTokens || usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost?.total || usage.cost?.source)
            return message;
        const local = { ...message, usage: { ...usage, dispatchOutcome: "not-dispatched" } };
        if (message.stopReason === "error") setSharedProviderCooldown(local, deniedUntil);
        return local;
    };
    const onPayload = async (...args) => {
        payloadEntered = true;
        controller.signal.throwIfAborted();
        deniedUntil = undefined;
        try {
            const result = await options.onPayload(...args);
            controller.signal.throwIfAborted();
            if (finished) throw new DOMException("Request already settled", "AbortError");
            payloadReleased = true;
            return result;
        } catch (error) {
            if (error?.code === "PI_AUTONOMOUS_REQUEST_DENIED") deniedUntil = getSharedProviderCooldown(error);
            throw error;
        }
    };
    const errorMessage = (error, reason) => {
        let message;
        try { if (lastMessage) message = structuredClone(lastMessage); } catch {}
        message ??= {
            role: "assistant", content: [], api: model.api, provider: model.provider,
            model: model.id, timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
        };
        for (const block of message.content) {
            delete block.partialJson;
            delete block.customInput;
        }
        message.stopReason = reason;
        message.errorMessage = error instanceof Error ? error.message : String(error);
        return message;
    };
    const cleanup = () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onAbort);
        delete controller.signal[piStreamIdleSignalOwner];
        pendingStop?.();
    };
    const fail = (error) => {
        if (finished) return;
        finished = true;
        cleanup();
        const reason = callerSignal?.aborted ? "aborted" : "error";
        const message = recordLocalFailure(errorMessage(error, reason));
        outer.push({ type: "error", reason, error: message });
        outer.end(message);
        // Settlement precedes transport cancellation; never wait for driver cleanup.
        controller.abort(error);
    };
    const onAbort = () => fail(new Error("Request was aborted"));
    const dispose = (it) => {
        try { Promise.resolve(it?.return?.()).catch(() => {}); } catch {}
    };
    // At most one cancellation waiter, rather than one permanently retained
    // Promise.race handler per token on a long-running stream.
    const wait = async (work) => {
        try {
            return await new Promise((resolve, reject) => {
                pendingStop = () => resolve(undefined);
                Promise.resolve(work).then(resolve, reject);
                if (finished) pendingStop();
            });
        } finally { pendingStop = undefined; }
    };
    let idleMs;
    try {
        const configured = options?.timeoutMs ?? options?.env?.PI_STREAM_IDLE_MS ??
            (typeof process !== "undefined" ? process.env?.PI_STREAM_IDLE_MS : undefined) ?? 300000;
        idleMs = Number(configured);
        if (String(configured).trim() === "" || !Number.isFinite(idleMs) || idleMs < 0 || idleMs > 2147483647)
            throw new Error("Invalid PI_STREAM_IDLE_MS/timeoutMs inactivity budget: " + String(configured));
        idleMs = Math.floor(idleMs);
    } catch (error) { fail(error); return outer; }
    // A provider that accepts a request but never emits content (queued or
    // wedged upstream) must not hold a turn for the full inactivity budget:
    // observed as two 300s stalls in one session while the retry answered in
    // seconds. Until the first content event the budget is the shorter
    // first-event one; `start` (headers) does not count as content.
    let firstEventMs;
    try { firstEventMs = piFirstEventBudget(model, options, idleMs); } catch (error) { fail(error); return outer; }
    let sawContent = false;
    const reset = () => {
        clearTimeout(timer);
        const budget = sawContent ? idleMs : firstEventMs;
        if (budget > 0) timer = setTimeout(() => fail(new Error(
            sawContent ? "Provider stream idle timeout after " + budget + "ms without assistant events"
                : "Provider stream idle timeout after " + budget + "ms without first assistant content"
        )), budget);
    };
    callerSignal?.addEventListener("abort", onAbort, { once: true });
    if (callerSignal?.aborted) { onAbort(); return outer; }
    Object.defineProperty(controller.signal, piStreamIdleSignalOwner, { value: true, configurable: true });
    reset();
    void (async () => {
        try {
            const source = await wait(Promise.resolve().then(() => {
                if (!finished) {
                    started = true;
                    return start({ ...options, signal: controller.signal, _streamIdleManaged: true, ...(options?.onPayload ? { onPayload } : {}) });
                }
            }).then((source) => {
                if (finished && source) dispose(source[Symbol.asyncIterator]());
                return source;
            }));
            if (finished) return;
            iterator = source[Symbol.asyncIterator]();
            while (!finished) {
                const next = await wait(iterator.next());
                if (finished) return;
                if (next.done) {
                    // A result() that never settles is covered by the same budget.
                    let result = await wait(typeof source.result === "function" ? source.result() : undefined);
                    if (finished) return;
                    if (!result || result.stopReason === "pending") throw new Error("Provider stream ended without a final result");
                    const type = result.stopReason === "error" || result.stopReason === "aborted" ? "error" : "done";
                    if (type === "error") result = recordLocalFailure(result);
                    finished = true;
                    cleanup();
                    outer.push(type === "error" ? { type, reason: result.stopReason, error: result } : { type, reason: result.stopReason, message: result });
                    outer.end(result);
                    return;
                }
                let event = next.value;
                if (event.type === "done" || event.type === "error") {
                    if (event.type === "error") event = { ...event, error: recordLocalFailure(event.error) };
                    finished = true;
                    cleanup();
                    outer.push(event);
                    outer.end(event.type === "done" ? event.message : event.error);
                    return;
                }
                lastMessage = event.partial ?? event.message ?? event.error ?? lastMessage;
                if (event.type !== "start") { sawContent = true; reset(); }
                outer.push(event);
            }
        } catch (error) { fail(error); }
        finally { dispose(iterator); }
    })();
    return outer;
}

export function createAssistantMessageEventStream() {
    return new AssistantMessageEventStream();
}
