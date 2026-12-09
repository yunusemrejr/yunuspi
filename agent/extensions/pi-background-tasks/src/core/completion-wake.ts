import { randomUUID } from "node:crypto";
import { serviceNotificationOnly } from "./service-policy.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@yunuspi/coding-agent";
const RECEIPT_RETRY_DELAYS_MS = [100, 200];
/** Completion observations are durable independently of permission to start inference. */
export function pausesCompletionWake(message: any): boolean {
  // agent_settled occurs after ordinary retries. Any terminal failure/abort must
  // retain the core's pause decision, including cooldown exhaustion and Escape.
  return (
    message?.role === "assistant" &&
    ["error", "aborted"].includes(message.stopReason)
  );
}
/** The hidden instruction of a wake: completions keep their long-standing wording; a stall adds its own sentence. */
function wakeText(completions: number, stalls: number): string {
  const parts: string[] = [];
  if (completions > 0) parts.push(`${completions} background task completion(s) were recorded above. Use their durable terminal results; do not rerun completed work.`);
  if (stalls > 0) parts.push(`${stalls} running background task(s) were reported silent above. Check their output, stop them, or keep waiting; do not restart them.`);
  return parts.join(" ");
}
export function createCompletionNotifier(
  pi: ExtensionAPI,
  context: () => ExtensionContext | undefined,
  options: { graceMs?: number } = {},
) {
  const graceMs = Number.isFinite(options.graceMs)
    ? Math.max(0, Math.min(1000, options.graceMs!)) : 200;
  let blocked = false, compactionBlocked = false, active = true,
    generation = 0, drainRequested = false;
  /** Saved receipts nothing has answered yet: id to whether it reports a stall. */
  const pending = new Map<string, boolean>();
  // The receipts found in the messages of the request now being answered.
  let carried: string[] = [];
  const settle = (ids: string[]) => { for (const id of ids) pending.delete(id); };
  let inFlight: object | undefined;
  let graceDeadline: number | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let compactTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeSignal: AbortSignal | undefined, wakeAbort: (() => void) | undefined;
  let runSignal: AbortSignal | undefined;
  let receiptEpoch = 0;
  const receiptRetries = new Set<ReturnType<typeof setTimeout>>();
  const clearReceiptRetries = () => {
    receiptEpoch++;
    for (const timer of receiptRetries) clearTimeout(timer);
    receiptRetries.clear();
  };
  const clearWake = () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    if (wakeAbort) wakeSignal?.removeEventListener("abort", wakeAbort);
    wakeSignal = undefined; wakeAbort = undefined;
  };
  const clearCompact = () => { if (compactTimer) clearTimeout(compactTimer); compactTimer = undefined; };
  const pause = () => { blocked = true; clearWake(); clearCompact(); };
  const onRunAbort = () => pause();
  const settleCarried = () => {
    settle(carried);
    carried = [];
    if (!pending.size) { graceDeadline = undefined; clearWake(); }
  };
  const clearRunSignal = () => {
    runSignal?.removeEventListener("abort", onRunAbort);
    runSignal = undefined;
  };
  const flush = async () => {
    if (inFlight) { drainRequested = true; return; }
    if (!active || !pending.size || blocked || compactionBlocked || context()?.signal?.aborted || !context()?.isIdle()) return;
    const ids = [...pending.keys()], stalls = [...pending.values()].filter(Boolean).length, ticket = generation;
    const deadline = graceDeadline;
    clearWake(); graceDeadline = undefined;
    const delivery = {};
    inFlight = delivery;
    drainRequested = false;
    let delivered = false, finished = false, rejected = false;
    const finish = () => {
      if (inFlight !== delivery) return;
      inFlight = undefined;
      const requested = drainRequested;
      drainRequested = false;
      if (requested && (delivered || ticket !== generation) && active && pending.size) requestFlush();
    };
    const accepted = () => {
      if (delivered || rejected || inFlight !== delivery) return;
      delivered = true;
      if (ticket === generation) settle(ids);
      if (finished) finish();
    };
    try {
      await pi.sendMessage(
      {
        customType: "background-completion-wake",
        content: wakeText(ids.length - stalls, stalls),
        display: false,
      },
      { deliverAs: "followUp", triggerTurn: true, onAccepted: accepted },
      );
    } catch {
      // A model error after acceptance must not replay this already-recorded wake.
      rejected = !delivered;
      if (rejected && ticket === generation && graceDeadline === undefined) graceDeadline = deadline;
      if (rejected && inFlight === delivery) console.warn("[background-tasks] Completion wake deferred: message delivery failed.");
      finished = true;
      finish();
      return;
    } finally {
      // A resolved send may mean only volatile queue admission. Keep this
      // delivery single-flight until its actual history acceptance callback.
      if (!finished) { finished = true; if (delivered) finish(); }
    }
  };
  const requestFlush = () => {
    const ctx = context();
    if (!active || !pending.size || blocked || compactionBlocked || ctx?.signal?.aborted) return;
    // A missing deadline means this batch is already in flight. Only a newly
    // accepted receipt can open another grace window while it is being sent.
    if (graceDeadline === undefined) return;
    const remaining = graceDeadline - performance.now();
    if (remaining <= 0) { void flush(); return; }
    if (wakeTimer) return;
    const ticket = generation;
    const timer = setTimeout(() => {
      if (wakeTimer !== timer || ticket !== generation) return;
      clearWake();
      requestFlush();
    }, Math.ceil(remaining));
    wakeTimer = timer;
    timer.unref?.();
    wakeSignal = ctx?.signal;
    wakeAbort = pause;
    wakeSignal?.addEventListener("abort", wakeAbort, { once: true });
    if (wakeSignal?.aborted) wakeAbort();
  };
  pi.on("session_start", (_event, ctx) => {
    clearReceiptRetries();
    clearRunSignal();
    generation++; clearWake(); clearCompact(); graceDeadline = undefined; inFlight = undefined; drainRequested = false; active = true; compactionBlocked = false; pending.clear(); carried = [];
    const last = [...ctx.sessionManager.getBranch()]
      .reverse()
      .find(
        (e: any) => e.type === "message" && e.message.role === "assistant",
      ) as any;
    blocked = pausesCompletionWake(last?.message);
  });
  pi.on("agent_start", (_event, ctx) => {
    clearRunSignal();
    // Stop can arrive after this extension's agent_end handler but before
    // another terminal hook releases the run. Hold its signal to settlement.
    runSignal = ctx.signal;
    if (runSignal?.aborted) onRunAbort();
    else runSignal?.addEventListener("abort", onRunAbort, { once: true });
  });
  // Once a request that holds a receipt is answered, a wake would repeat it. A receipt saved
  // while that request was being prepared is not in it and still needs its wake.
  pi.on("context", (event) => {
    carried = (event?.messages ?? []).flatMap((message: any) => pending.has(message?.details?.wakeReceipt) ? [message.details.wakeReceipt] : []);
  });
  pi.on("message_end", (event) => {
    if (pausesCompletionWake(event.message)) {
      carried = [];
      pause();
    } else if (event.message.role === "assistant" && !runSignal?.aborted) {
      blocked = false;
      settleCarried();
    }
  });
  pi.on("agent_end", (event) => { if (event.aborted) pause(); });
  pi.on("input", (event) => {
    if (event.source !== "extension") {
      generation++; clearWake(); clearCompact(); graceDeadline = undefined; inFlight = undefined; drainRequested = false; blocked = false; compactionBlocked = false;
      pending.clear(); carried = [];
    }
  });
  pi.on("session_compact_failed", () => {
    compactionBlocked = true;
    clearWake(); clearCompact();
  });
  pi.on("session_compact", () => {
    compactionBlocked = false;
    // Core emits this before releasing its compaction busy flag. One deferred
    // check bridges that lifecycle boundary without polling or a second queue.
    clearCompact();
    const ticket = generation;
    const timer = setTimeout(() => {
      if (compactTimer !== timer || ticket !== generation) return;
      compactTimer = undefined; requestFlush();
    }, 0);
    compactTimer = timer;
    timer.unref?.();
  });
  pi.on("agent_settled", () => { clearRunSignal(); requestFlush(); });
  pi.on("session_shutdown", () => {
    clearReceiptRetries();
    clearRunSignal();
    generation++; clearWake(); clearCompact(); graceDeadline = undefined; inFlight = undefined; drainRequested = false; active = false; pending.clear(); carried = [];
  });
  return (message: any, options: { triggerTurn: boolean }) => {
    if (!active) return;
    if (serviceNotificationOnly(message?.details ?? {})) {
      // The registry already persisted the terminal snapshot. Services never
      // add hidden model context or a pending continuation merely by exiting.
      const task = message.details;
      try { context()?.ui?.notify?.(`Background service ${task.name || task.id || ""} ${task.status || "finished"}.`, "info"); } catch { /* Durable task metadata remains authoritative if the UI is unavailable. */ }
      return;
    }
    // triggerTurn:false also bypasses the follow-up queue during an active run.
    // Thus completions queued before a later invalid request cannot re-wake it.
    const ticket = generation;
    const receiptOwner = receiptEpoch;
    const ownsReceipt = () => active && receiptOwner === receiptEpoch;
    let acknowledged = false;
    const receiptId = randomUUID();
    const recorded = { ...message, details: { ...message?.details, wakeReceipt: receiptId } };
    const accepted = () => {
      if (acknowledged || !ownsReceipt()) return;
      acknowledged = true;
      // Never wake a newer request for an old receipt or before its results arrive.
      if (active && ticket === generation && options.triggerTurn) {
        pending.set(receiptId, message?.customType === "background-task-stall");
        // Fixed first-arrival deadline: steady arrivals cannot postpone work.
        graceDeadline ??= performance.now() + graceMs;
        requestFlush();
      }
    };
    const deliverReceipt = (attempt = 0) => {
      if (acknowledged || !ownsReceipt()) return;
      const rejected = () => {
        if (acknowledged || !ownsReceipt()) return;
        const delay = RECEIPT_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          console.warn("[background-tasks] Completion receipt could not be saved; the terminal task record is retained.");
          return;
        }
        const timer = setTimeout(() => {
          receiptRetries.delete(timer);
          deliverReceipt(attempt + 1);
        }, delay);
        receiptRetries.add(timer);
        timer.unref?.();
      };
      try {
        // Steer, not followUp: a follow-up waits for the whole run to end (a long
        // run held a finished task's result for 24 minutes), a steer joins the
        // next request. An idle session records the receipt at once either way.
        const receipt = pi.sendMessage(recorded, { deliverAs: "steer", triggerTurn: false, onAccepted: accepted });
        // A resolved send can already be in the host's pending-message queue.
        // Retry rejection only, before acceptance, to avoid a duplicate append.
        void Promise.resolve(receipt).catch(rejected);
      } catch { rejected(); }
    };
    deliverReceipt();
  };
}
