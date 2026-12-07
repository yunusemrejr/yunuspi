/** Context-window signals: pressure notices, stale-signal projection, cap and overflow warnings. */
import { SettingsManager, getAgentDir } from "@yunuspi/coding-agent";
import { createToolJsonCompactor } from "./compact-tool-json.ts";
import {
  PressureThresholds,
  pressureFacts,
  payloadPressureWarning,
  truncationDiagnostic,
  type OutputRequest,
  dateAnchor,
} from "./session-signals.ts";
import type { createSysPromptStore } from "./session-sys-prompt.ts";
import { stableToolOrder } from "./stable-tool-order.ts";

const SIGNAL_KIND = "context-pressure-v1";

/** An aborted or failed attempt with no text or tool call is telemetry, not conversation.
 * Successful turns keep everything (provider continuity, e.g. thinking blocks). */
function isAbortedEmpty(m: any): boolean {
  if (m?.role !== "assistant") return false;
  const content = m.content;
  if (Array.isArray(content) && content.some((p: any) => p?.type === "toolCall")) return false;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("")
    : "";
  return text.trim().length === 0 && (m.stopReason === "aborted" || m.stopReason === "error");
}

/** Drop legacy runtime signals, and pressure lines that no longer describe the current window.
 * Lines tagged by an earlier window are this extension's own and safe to omit. Context
 * transforms do not rewrite the durable entry, so this runs on every projection. */
function projectSignal(m: any, currentTag: string): any[] {
  if (m.role !== "custom") return [m];
  if (m.customType === "tool-payload-risk" || m.customType === "runtime-awareness") return [];
  if (m.customType !== "runtime-signals" || typeof m.content !== "string") return [m];
  const stale = m.details?.kind !== SIGNAL_KIND || m.details?.tag !== currentTag;
  const content = m.content
    .split("\n")
    .filter((line: string) =>
      !line.startsWith("[runtime date]") &&
      !(stale && (line.startsWith("[context pressure]") || line.startsWith("[tool payload risk]"))))
    .join("\n");
  return content ? [content === m.content ? m : { ...m, content }] : [];
}

const compactTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${Math.round(n)}`);

/** Retained tokens when they no longer fit `window`, else null. */
function overflowingTokens(ctx: any, window: number): number | null {
  if (!Number.isFinite(window) || window <= 0) return null;
  try {
    const tokens = ctx?.getContextUsage?.()?.tokens;
    return Number.isFinite(tokens) && tokens > window ? tokens : null;
  } catch {
    return null;
  }
}

export function registerContextSignals(pi: any, sysPrompt: ReturnType<typeof createSysPromptStore>) {
  const toolJson = createToolJsonCompactor();
  // Notices describe one model and session state. The tag keeps a notice from before
  // a resume, model selection or compaction out of the projected context.
  const instance = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  let generation = 0;
  let riskAnnounced = false;
  let anchorText: string | undefined;
  let requested: number | undefined;
  let outputRequest: OutputRequest | undefined;
  const terminatingTools = new Set<string>();
  const thresholds = new PressureThresholds(
    (process.env.PI_CONTEXT_THRESHOLDS ?? "70,85").split(",").map(Number),
  );
  const currentTag = () => `${instance}:${generation}`;
  const pressureSignal = (content: string) => ({
    customType: "runtime-signals",
    content,
    display: false,
    details: { kind: SIGNAL_KIND, tag: currentTag() },
  });
  const facts = (ctx: any) =>
    pressureFacts(
      ctx,
      ctx.getContextUsage()?.compactionSettings ??
        SettingsManager.create(ctx.cwd, getAgentDir(), {
          projectTrusted: ctx.isProjectTrusted?.() ?? false,
        }).getCompactionSettings(),
      requested,
    );
  const notice = (ctx: any) => {
    const f = facts(ctx);
    const contextPercent = f.contextWindowPercent;
    const risk = riskAnnounced ? undefined : payloadPressureWarning(contextPercent);
    if (risk) riskAnnounced = true;
    const lines = [];
    if (thresholds.observe(contextPercent ?? null) !== null)
      lines.push(
        `[context pressure] ${Math.round(contextPercent!)}% of the selected model context window (${f.tokens}/${f.contextWindow}; automatic compaction starts at ${f.compactionTrigger ?? "disabled"} tokens). Output/safety-adjusted usable budget is ${f.usableBudget} tokens (~${f.remaining ?? "unknown"} remaining; estimated). Preserve the goal, decisions, evidence locations and next step, then continue required work. This notice saves nothing and does not interrupt execution.`,
      );
    if (risk) lines.push(risk);
    return lines.join("\n") || undefined;
  };
  // Entering a session (start or switch), selecting a model or compacting starts a new
  // signal window: stale one-shot warnings, thresholds and output accounting must not
  // leak across it. The prefix is rebuilt anyway, so the date anchor may move.
  const newWindow = () => {
    generation++;
    anchorText = undefined;
    outputRequest = undefined;
    thresholds.reset();
    riskAnnounced = false;
  };

  pi.on("turn_start", () => {
    outputRequest = undefined;
    terminatingTools.clear();
  });
  pi.on("tool_execution_end", (event: any) => {
    if (event.result?.terminate === true) terminatingTools.add(event.toolCallId);
  });
  pi.on("session_start", () => {
    newWindow();
    toolJson.reset();
    requested = undefined;
    terminatingTools.clear();
  });
  pi.on("session_compact", () => {
    newWindow();
    toolJson.reset();
  });
  // Runtime identity is available on demand via session_self. Remove legacy
  // conversation signals rather than moving them to the most recent position.
  pi.on("context", (event: any) => {
    const tag = currentTag();
    let abortedDropped = 0;
    const messages = toolJson.transform(event.messages).flatMap((m: any) => {
      if (isAbortedEmpty(m)) { abortedDropped++; return []; }
      return projectSignal(m, tag);
    });
    if (abortedDropped > 0) {
      try {
        const sink = (globalThis as any)[Symbol.for("yunus-pi.metrics.v1")];
        if (typeof sink === "function") for (let i = 0; i < abortedDropped; i++) sink("aborted");
      } catch { /* telemetry loss must not break projection */ }
    }
    if (
      abortedDropped === 0 &&
      messages.length === event.messages.length &&
      messages.every((m: any, i: number) => m === event.messages[i])
    )
      return;
    return { messages };
  });
  pi.on("model_select", (event: any, ctx: any) => {
    newWindow();
    requested = undefined;
    // A switch to a smaller window can strand the session: once the retained context
    // exceeds it, even the compaction summary request cannot fit. Warn at once with the
    // numbers instead of letting the next request fail cryptically.
    try {
      const next = event?.model;
      const window = next?.contextWindow;
      const prev = event?.previousModel;
      if (prev && Number.isFinite(prev.contextWindow) && prev.contextWindow <= window) return;
      const tokens = overflowingTokens(ctx, window);
      if (tokens === null) return;
      ctx.ui?.notify?.(
        `Model switched to ${next.provider ?? "?"}/${next.id ?? "?"} (${compactTokens(window)} context) with ${compactTokens(tokens)} tokens retained — over the new window. Compact with the previous model first (/compact), or start a fresh session; the next request cannot fit otherwise.`,
        "warning",
      );
    } catch {
      // A diagnostics notice must never break model selection.
    }
  });
  pi.on("session_compact_failed", (event: any, ctx: any) => {
    // Failed automatic compaction on an over-full window: the summary itself could
    // not fit. Name the recovery that works instead of leaving the raw headroom error
    // unexplained.
    try {
      if (event?.aborted) return;
      if (event?.reason !== "overflow" && event?.reason !== "threshold") return;
      const window = ctx?.model?.contextWindow;
      const tokens = overflowingTokens(ctx, window);
      if (tokens === null) return;
      ctx.ui?.notify?.(
        `Compaction (${event.reason}) failed with ${compactTokens(tokens)} tokens retained on a ${compactTokens(window)} window: the summary request itself cannot fit. Switch back to a larger-context model and /compact there, or start a fresh session.`,
        "warning",
      );
    } catch {
      // Notification is best-effort.
    }
  });
  pi.on("before_provider_request", (e: any, ctx: any) => {
    sysPrompt.captureWire(e?.payload, ctx);
    const p = stableToolOrder(e.payload);
    const changed = p === e.payload ? undefined : p;
    // Auxiliary requests use the same runner while ctx still identifies the
    // primary model. A distinct wire model must not replace its cap evidence.
    if (typeof p?.model === "string" && p.model !== ctx.model?.id) return changed;
    const n =
      p?.max_tokens ??
      p?.max_completion_tokens ??
      p?.max_output_tokens ??
      p?.generationConfig?.maxOutputTokens;
    requested = Number.isSafeInteger(n) && n > 0 ? n : undefined;
    outputRequest = {
      provider: ctx.model?.provider,
      model: ctx.model?.id,
      cap: requested,
      configuredCap: ctx.model?.maxTokens,
    };
    return changed;
  });
  pi.on("message_end", (e: any) => {
    if (e.message.role !== "assistant") return;
    const request = outputRequest;
    outputRequest = undefined;
    if (e.message.stopReason !== "length") return;
    const diagnostic = truncationDiagnostic(e.message, request);
    const errorMessage = e.message.errorMessage ? `${e.message.errorMessage}\n${diagnostic}` : diagnostic;
    return { message: { ...e.message, errorMessage } };
  });
  pi.on("before_agent_start", (e: any, ctx: any) => {
    const n = notice(ctx);
    // Frozen for the session: re-anchoring (a midnight flip) would rewrite the system
    // prompt and with it the whole cached prefix. session_self has the current time.
    anchorText ??= dateAnchor().text;
    // Stable for the whole run, including tool continuations and compaction. Unlike a
    // custom message this is metadata, not a fresh conversational turn.
    const systemPrompt = `${e.systemPrompt}\n\n${anchorText}`;
    sysPrompt.captureText(systemPrompt, ctx);
    return { systemPrompt, ...(n ? { message: pressureSignal(n) } : {}) };
  });
  pi.on("turn_end", async (e: any, ctx: any) => {
    // Only while normal tool execution continues: a steer queued into a stopped or
    // failed run can revive work the user ended.
    if (
      e.message?.role !== "assistant" ||
      !e.toolResults?.length ||
      ctx.signal?.aborted ||
      e.toolResults.every((r: any) => terminatingTools.has(r.toolCallId)) ||
      (e.message.stopReason && e.message.stopReason !== "toolUse")
    )
      return;
    const n = notice(ctx);
    if (n) await pi.sendMessage(pressureSignal(n), { deliverAs: "steer" });
  });

  return { facts };
}
