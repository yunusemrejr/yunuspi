import { sessionObservability } from './lib/session-observability.ts';
import { collectSessionDiagnostics } from "./lib/session-diagnostics.ts";
import { shadowReport } from "./lib/intervention-registry.ts";
import {
  collectContextTraffic,
  buildSessionReport,
  reportText,
} from "./lib/session-report.ts";
import { collectSessionMetrics } from "./lib/session-metrics.ts";
import { readCostEvidence, hasRecordedTokenUsage, collectAuxiliaryModelUsage } from "./lib/cost-evidence.ts";
import { collectSessionCost } from "./lib/session-cost.ts";
import { createMetricsPanel } from "./lib/metrics-panel.ts";
import { collectHarnessUsage, harnessUsageHtml, helperUsageView, collectSkillEvidence } from "./lib/helper-usage.ts";
import {
  deriveAttemptOutcome,
  reduceChildEvents,
  projectTranscriptChildren,
  normalizeHelperChildEntries,
  summarizeLedger,
  type LogicalChildTask,
} from "./pi-subagents/src/runs/shared/child-ledger.ts";

import { collectSessionErrors, toolOwners, type SessionErrorsReport } from "./lib/session-errors.ts";
import { StringEnum } from "@yunuspi/ai";
import { showRpcReport } from "./lib/rpc-report.ts";
import { Type } from "typebox";
import { cacheTone, tokenMixHtml } from "./lib/popup-theme.ts";
import path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@yunuspi/coding-agent";
import { sessionFacts } from "./lib/session-signals.ts";
import { popupHandler } from "./lib/session-popup-files.ts";
import { registerContextSignals } from "./lib/session-pressure.ts";
import { createSysPromptStore, type SysSnapshot } from "./lib/session-sys-prompt.ts";
import { formatRecentWorkState, inspectRecentWorkState } from "./lib/work-state.ts";

export { popupDir, pruneStaleFiles, renderPopupHtml, sanitizeFileSegment, sysPromptDir, writePopupFile } from "./lib/session-popup-files.ts";
export { extractSysSnapshot, type SysSnapshot } from "./lib/session-sys-prompt.ts";

const MESSAGE_CHARS = 400;
const MESSAGE_LIMIT = 50;
const CHILD_ROW_LIMIT = 100;
const REPORT_CHARS = 12000;

/** Every dynamic value in popup HTML passes through here; popups render
 * untrusted branch content (model text, file paths, errors). */
export function escapeHtml(text: unknown): string {
  return String(text ?? "").replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

// Only the age changes in a saved report. Never imply that the underlying
// measurements refresh when this file has no connection to the running session.
const USED_SNAPSHOT_SCRIPT = `<script>(function(){var stamp=document.getElementById('usage-captured-at'),age=document.getElementById('usage-snapshot-age');if(!stamp||!age)return;var captured=Date.parse(stamp.dateTime);function update(){if(!Number.isFinite(captured)){age.textContent='Capture time unavailable';return;}var seconds=Math.floor((Date.now()-captured)/1000);if(seconds<0){age.textContent='Capture clock is ahead of this browser';return;}var n=seconds<60?seconds:seconds<3600?Math.floor(seconds/60):seconds<86400?Math.floor(seconds/3600):Math.floor(seconds/86400);var unit=seconds<60?'second':seconds<3600?'minute':seconds<86400?'hour':'day';age.textContent=n+' '+unit+(n===1?'':'s')+' old';}update();setInterval(update,1000);document.addEventListener('visibilitychange',update);})();</script>`;

export type UsedSummary = {
  tools: { name: string; count: number; errors: number }[];
  toolDistinctTotal: number;
  toolsOmitted: number;
  skillsRead: { name: string; count: number }[];
  skillsPartial: { name: string; count: number }[];
  skillsSuggested: string[];
  skillsSuggestedOnly: string[];
  skillTotals: { read: number; partial: number; suggested: number; suggestedOnly: number; omitted: number };
  routes: { route: string; thinking?: string; nested?: string; endpoint?: string; source?: string }[];
  models: {
    route: string;
    current: boolean;
    turns: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    reasoning: number;
    errors: number;
    selections: number;
    thinking: string[];
    routing: string[];
    endpoints: string[];
    sources: string[];
  }[];
  modelsOmitted: number;
  /** Distinct identities with observed usage, before bounded detail rendering. */
  modelUsage: { total: number; rows: { route: string; scopes: string[] }[]; omitted: number };
  runs: {
    runId: string;
    childRunId?: string;
    attempt?: number;
    index?: number;
    mode?: string;
    agent?: string;
    status: string;
    provider?: string;
    model?: string;
    thinking?: string;
    tokens: number;
    turns?: number;
    costUsd?: number;
    usageRecorded: boolean;
    failureCategory?: string;
    failureStage?: string;
  }[];
  agents: {
    total: number;
    active: number;
    completed: number;
    failed: number;
    stopped: number;
    paused: number;
    unknown: number;
    shown: number;
    omitted: number;
  };
  session: {
    responses: number;
    toolCalls: number;
    toolResults: number;
    parentErrors: number;
    blockedTools: number;
    compactions: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    cacheRate: number | null;
    childTokens: number;
    hookCalls: number | null;
    hookChanged: number | null;
    hookErrors: number | null;
    cost: string;
    costUnknown: boolean;
    costPending: number;
  };
  hooks: { name: string; calls: number; errors: number; ms: number; changed: number; activeMs?: number; confirmWaitMs?: number; confirmDialogs?: number }[];
  fanouts: number;
  recoveries: number;
  councils: { status: string; evidence: number; incomplete: boolean }[];
  reviews: { rounds: number; disposition: string; aspects: { aspect: string; outcome: string }[] } | null;
  inspected: number;
  /** Wall-clock capture time; the popup is a snapshot, not a live view. */
  capturedAt: string;
  /** Canonical logical child tasks from the shared child ledger (aggregate-first). */
  logicalTasks: LogicalChildTask[];
  attemptsTotal: number;
  /** Linkage gaps: missing task ids / orphan accounting. Never called "omitted". */
  unresolvedLinkage: number;
  linkageNotes: string[];
  harnessUsage: ReturnType<typeof collectHarnessUsage>;
  skillEvidence: ReturnType<typeof collectSkillEvidence>;
};

export type UsedLiveModel = {
  provider?: unknown;
  id?: unknown;
  thinking?: unknown;
};

const SKILL_READ = /(?:^|[\\/])SKILL\.md$/i;
const skillName = (p: string) =>
  String(p).replace(/\\/g, "/").split("/").filter(Boolean).slice(-2, -1)[0] || String(p);

/** Session usage from retained session entries: tool counts, skill reads,
 * selection-boundary routes, child runs, council deliberations and review
 * state. Unknown provider/thinking/nested values stay absent — the renderer
 * shows a dash rather than a guess. */
export function buildUsedSummary(entries: unknown, liveModel?: UsedLiveModel, liveHelpers?: unknown, live?: unknown): UsedSummary {
  const list = Array.isArray(entries) ? entries : [];
  const metrics = collectSessionMetrics(list, live);
  const cost = collectSessionCost(list);
  const isNonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const finite = (value: unknown) => isNonnegative(value) ? value : 0;
  const bounded = (value: unknown, max = 160) => typeof value === "string" && value ? value.slice(0, max) : undefined;
  const calls = new Map<string, { name?: string; input?: any }>();
  for (const entry of list) {
    const message = (entry as any)?.type === "message" ? (entry as any).message : undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === "toolCall" && typeof part.id === "string" && !calls.has(part.id))
        calls.set(part.id, { name: part.name, input: part.arguments ?? {} });
    }
  }
  // Launch-level spawn args (model/thinking) keyed by every id a cost row
  // may carry. Management actions (status/stop/...) are not launches.
  const spawnArgs = new Map<string, any>();
  const launches: { data: any; args: any; fallback: string }[] = [];
  const readCounts = new Map<string, number>();
  const partialCounts = new Map<string, number>();
  const toolErrors = new Map<string, number>();
  for (const entry of list) {
    const message = (entry as any)?.type === "message" ? (entry as any).message : undefined;
    if (message?.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    const call = calls.get(message.toolCallId);
    if (message.toolName === "subagent" && call && !call.input?.action) {
      for (const key of [message.details?.asyncId, message.details?.runId, message.toolCallId]) {
        if (typeof key === "string" && key && !spawnArgs.has(key)) spawnArgs.set(key, call.input);
      }
      launches.push({ data: message.details ?? {}, args: call.input, fallback: message.toolCallId });
    }
    if (message.isError || message.toolName === "web_search" && message.details?.queryCount > 0 && message.details?.successfulQueries === 0)
      toolErrors.set(message.toolName, (toolErrors.get(message.toolName) ?? 0) + 1);
    const target = call?.input?.path ?? call?.input?.file_path;
    if (!message.isError && call?.name === "read" && typeof target === "string" && SKILL_READ.test(target)) {
      const full = (call.input?.offset === undefined || call.input?.offset === 1) &&
        call.input?.limit === undefined &&
        message.details?.truncation?.truncated !== true;
      const bucket = full ? readCounts : partialCounts;
      const name = skillName(target).slice(0, 120);
      bucket.set(name, (bucket.get(name) ?? 0) + 1);
    }
  }
  const byCount = (a: { count: number }, b: { count: number }) => b.count - a.count;
  const tools = Object.entries(metrics.tools ?? {})
    .map(([name, count]) => ({
      name: String(name).slice(0, 120),
      count: Number(count) || 0,
      errors: toolErrors.get(name) ?? 0,
    }))
    .sort(byCount)
    .slice(0, 80);
  const counted = (names: unknown, bucket: Map<string, number>) =>
    (Array.isArray(names) ? names : [])
      .map((name) => ({ name: String(name).slice(0, 120), count: bucket.get(String(name)) ?? 0 }))
      .sort((a, b) => byCount(a, b) || a.name.localeCompare(b.name))
      .slice(0, 40);
  const allReadNames = [...(metrics.skillsRead ?? [])].map((name) => String(name).slice(0, 120)).sort();
  const allPartialNames = [...(metrics.skillsPartial ?? [])].map((name) => String(name).slice(0, 120)).sort();
  const allSuggestedNames = [...(metrics.skillsRouted ?? [])].map((name) => String(name).slice(0, 120)).sort();
  const openedNames = new Set([...allReadNames, ...allPartialNames]);
  const allSuggestedOnly = allSuggestedNames.filter((name) => !openedNames.has(name));
  const routes: UsedSummary["routes"] = [];
  const routeConfig = new Map<string, { selections: number; thinking: Set<string>; routing: Set<string>; endpoints: Set<string>; sources: Set<string> }>();
  for (const entry of list) {
    if ((entry as any)?.type !== "custom" || (entry as any)?.customType !== "model-config-v1") continue;
    const data = (entry as any)?.data;
    if (!data || typeof data.route !== "string" || !data.route.trim()) continue;
    let nested: string | undefined;
    const routing = data.openRouterRouting;
    if (routing && typeof routing === "object") {
      try {
        nested = JSON.stringify(routing).slice(0, 200);
      } catch {
        nested = undefined;
      }
    }
    const route = data.route.trim().slice(0, 160);
    routes.push({
      route,
      ...(typeof data.thinking === "string" && data.thinking ? { thinking: data.thinking.slice(0, 16) } : {}),
      ...(nested ? { nested } : {}),
      ...(typeof data.recoveryEndpointName === "string" && data.recoveryEndpointName
        ? { endpoint: data.recoveryEndpointName.slice(0, 160) }
        : {}),
      ...(typeof data.source === "string" && data.source ? { source: data.source.slice(0, 64) } : {}),
    });
    if (routes.length > 48) routes.shift();
    const aggregate = routeConfig.get(route) ?? { selections: 0, thinking: new Set(), routing: new Set(), endpoints: new Set(), sources: new Set() };
    aggregate.selections++;
    if (typeof data.thinking === "string" && data.thinking) aggregate.thinking.add(data.thinking.slice(0, 16));
    if (nested) aggregate.routing.add(nested);
    if (typeof data.recoveryEndpointName === "string" && data.recoveryEndpointName) aggregate.endpoints.add(data.recoveryEndpointName.slice(0, 160));
    if (typeof data.source === "string" && data.source) aggregate.sources.add(data.source.slice(0, 64));
    routeConfig.set(route, aggregate);
  }

  const liveId = bounded(liveModel?.id, 160);
  const liveProvider = bounded(liveModel?.provider, 80);
  const currentRoute = liveId ? (liveProvider ? `${liveProvider}/${liveId}` : liveId) : undefined;
  const modelRows = new Map<string, UsedSummary["models"][number]>();
  for (const row of metrics.modelsUsed ?? []) {
    if (!row || typeof row.route !== "string" || !row.route) continue;
    modelRows.set(row.route, {
      route: row.route.slice(0, 160),
      current: row.route === currentRoute,
      turns: finite(row.turns), input: finite(row.input), cacheRead: finite(row.cacheRead), cacheWrite: finite(row.cacheWrite),
      output: finite(row.output), reasoning: finite(row.reasoning), errors: finite(row.errors), selections: 0,
      thinking: Array.isArray(row.thinking) ? row.thinking.map((value: unknown) => String(value).slice(0, 16)).slice(0, 12) : [],
      routing: Array.isArray(row.routing) ? row.routing.map((value: unknown) => String(value).slice(0, 200)).slice(0, 12) : [],
      endpoints: Array.isArray(row.endpoints) ? row.endpoints.map((value: unknown) => String(value).slice(0, 160)).slice(0, 12) : [],
      sources: [],
    });
  }
  for (const [route, config] of routeConfig) {
    const row = modelRows.get(route) ?? {
      route, current: route === currentRoute, turns: 0, input: 0, cacheRead: 0, cacheWrite: 0,
      output: 0, reasoning: 0, errors: 0, selections: 0, thinking: [], routing: [], endpoints: [], sources: [],
    };
    row.selections = config.selections;
    row.thinking = [...new Set([...row.thinking, ...config.thinking])];
    row.routing = [...new Set([...row.routing, ...config.routing])];
    row.endpoints = [...new Set([...row.endpoints, ...config.endpoints])];
    row.sources = [...config.sources];
    modelRows.set(route, row);
  }
  if (currentRoute) {
    const liveThinking = bounded(liveModel?.thinking, 16);
    const current = modelRows.get(currentRoute);
    if (current) {
      current.current = true;
      if (liveThinking && !current.thinking.includes(liveThinking)) current.thinking.push(liveThinking);
      if (!current.sources.includes("live session")) current.sources.push("live session");
    } else {
      modelRows.set(currentRoute, {
        route: currentRoute, current: true, turns: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0,
        reasoning: 0, errors: 0, selections: 0,
        thinking: liveThinking ? [liveThinking] : [],
        routing: [], endpoints: [], sources: ["live session"],
      });
    }
  }
  const allModels = [...modelRows.values()].sort((a, b) => Number(b.current) - Number(a.current) || b.turns - a.turns || b.input - a.input || a.route.localeCompare(b.route));
  const models = allModels.slice(0, 64);

  const runRows = new Map<string, UsedSummary["runs"][number]>();
  const terminal = new Set(["completed", "failed", "stopped"]);
  const statusOf = (data: any, result: any) => {
    let status = String(result?.status ?? result?.state ?? data?.state ?? "unknown").slice(0, 32);
    if (result?.stopped) status = "stopped";
    else if (result?.interrupted) status = "paused";
    else if (result?.error || result?.timedOut || Number.isInteger(result?.exitCode) && result.exitCode !== 0) status = "failed";
    else if (result?.exitCode === 0 || result?.success === true) status = "completed";
    return status === "complete" ? "completed" : status || "unknown";
  };
  // Launch args name the agent; result rows rarely do. tasks[i].agent maps
  // positionally for parallel launches, else the single-launch agent.
  const launchAgent = (args: any, childIndex: unknown): string | undefined => {
    if (!args || typeof args !== "object") return undefined;
    if (Array.isArray(args.tasks)) {
      const step = Number.isInteger(childIndex) ? args.tasks[childIndex as number] : undefined;
      return bounded(step?.agent, 80);
    }
    return bounded(args.agent, 80);
  };
  const launchModel = (args: any, childIndex: unknown): string | undefined => {
    if (!args || typeof args !== "object") return undefined;
    if (Array.isArray(args.tasks)) {
      const step = Number.isInteger(childIndex) ? args.tasks[childIndex as number] : undefined;
      return bounded(step?.model, 240) ?? bounded(args.model, 240);
    }
    return bounded(args.model, 240);
  };
  const recordRun = (data: any, result: any, index: number, args: any, fallback: string) => {
    if (!data || typeof data !== "object") data = {};
    if (!result || typeof result !== "object") result = {};
    const parent = String(data.runId ?? data.asyncId ?? data.id ?? fallback ?? "unknown").slice(0, 80);
    const childIndex = Number.isInteger(result.index) ? result.index : index;
    const childKey = String(result.workflowKey ?? result.childId ?? childIndex).slice(0, 80);
    const attempt = Number.isSafeInteger(result.attempt) && result.attempt > 0 ? result.attempt : 1;
    const key = `${parent}:${childKey}:attempt-${attempt}`;
    const previous = runRows.get(key);
    const modelText = bounded(result.model, 240) ?? launchModel(args, childIndex) ?? (previous?.provider && previous?.model ? `${previous.provider}/${previous.model}` : previous?.model);
    const slash = modelText?.indexOf("/") ?? -1;
    const usage = [result.usage, result.evidence?.usage].find(value => hasRecordedTokenUsage(value, result.childProcessStarted === false && result.stage === "launch"));
    const tokens = usage ? ["input", "output", "cacheRead", "cacheWrite"].reduce((sum, field) => sum + finite(usage[field]), 0) : 0;
    const totalCostEvidence = readCostEvidence({cost:result.totalCost?.costUsd,costDetails:result.totalCost?.costDetails});
    const ownCostEvidence = readCostEvidence(result.usage);
    const costEvidence = totalCostEvidence.seen ? totalCostEvidence : ownCostEvidence;
    const rawCost = costEvidence.seen ? costEvidence.reported + costEvidence.estimated : undefined;
    let status = statusOf(data, result);
    if (previous && terminal.has(previous.status) && !terminal.has(status)) status = previous.status;
    const agent = bounded(result.agent, 80) ?? launchAgent(args, childIndex) ?? previous?.agent;
    const failure = deriveAttemptOutcome(result).execution.cause;
    const keepKnownCause = failure?.category === "unknown" && previous?.failureCategory && previous.failureCategory !== "unknown";
    const failureCategory = keepKnownCause ? previous.failureCategory : failure?.category ?? previous?.failureCategory;
    const failureStage = keepKnownCause ? previous.failureStage : failure?.stage ?? previous?.failureStage;
    runRows.set(key, {
      runId: parent, attempt,
      ...(bounded(result.runId, 80) ? { childRunId: bounded(result.runId, 80) } : previous?.childRunId ? { childRunId: previous.childRunId } : {}),
      ...(Number.isInteger(childIndex) ? { index: childIndex } : {}),
      ...(bounded(data.mode, 32) ? { mode: bounded(data.mode, 32) } : previous?.mode ? { mode: previous.mode } : {}),
      ...(agent ? { agent } : {}),
      status,
      ...(slash > 0 ? { provider: modelText!.slice(0, slash).slice(0, 80), model: modelText!.slice(slash + 1).slice(0, 160) } : modelText ? { model: modelText.slice(0, 160) } : previous?.model ? { ...(previous.provider ? { provider: previous.provider } : {}), model: previous.model } : {}),
      ...(bounded(result.thinking ?? args?.thinking ?? args?.thinkingOverride, 16) ? { thinking: bounded(result.thinking ?? args?.thinking ?? args?.thinkingOverride, 16) } : previous?.thinking ? { thinking: previous.thinking } : {}),
      tokens: Math.max(previous?.tokens ?? 0, tokens),
      ...(finite(usage?.turns) || previous?.turns ? { turns: Math.max(previous?.turns ?? 0, finite(usage?.turns)) } : {}),
      ...(isNonnegative(rawCost) || previous?.costUsd !== undefined ? { costUsd: Math.max(previous?.costUsd ?? 0, finite(rawCost)) } : {}),
      usageRecorded: previous?.usageRecorded === true || usage !== undefined,
      ...(failureCategory ? { failureCategory } : {}),
      ...(failureStage ? { failureStage } : {}),
    });
  };
  for (const launch of launches) {
    const data = launch.data ?? {};
    const rows = Array.isArray(data.results) && data.results.length ? data.results : data.asyncId || data.runId ? [{ index: 0, status: data.state ?? "queued" }] : [];
    rows.forEach((result: any, index: number) => recordRun(data, result, index, launch.args, launch.fallback));
  }
  for (const entry of normalizeHelperChildEntries(list)) {
    if ((entry as any)?.type !== "custom" || (entry as any)?.customType !== "subagent-cost-v1") continue;
    const data = (entry as any)?.data ?? {};
    for (const [index, result] of (Array.isArray(data.results) ? data.results : []).entries()) {
      const args = spawnArgs.get(data.runId) ?? spawnArgs.get(result?.runId);
      recordRun(data, result, index, args, String((entry as any)?.id ?? "unknown"));
    }
  }
  const allRuns = [...runRows.values()];
  const runs = allRuns.slice(-CHILD_ROW_LIMIT);
  const councils: UsedSummary["councils"] = [];
  let reviews: UsedSummary["reviews"] = null;
  for (const entry of list) {
    if ((entry as any)?.type !== "custom") continue;
    const data = (entry as any)?.data;
    if (!data || typeof data !== "object") continue;
    if ((entry as any).customType === "scope-deliberation-v1") {
      councils.push({
        status: String(data.status ?? "?").slice(0, 32),
        evidence: Number.isSafeInteger(data.evidenceCount) ? data.evidenceCount : 0,
        incomplete: data.incomplete !== false,
      });
      if (councils.length > 24) councils.shift();
    } else if ((entry as any).customType === "quality-review-v1") {
      reviews = {
        rounds: Number.isSafeInteger(data.rounds) ? data.rounds : 0,
        disposition: typeof data.disposition === "string" && data.disposition ? data.disposition.slice(0, 32) : "pending",
        aspects: Array.isArray(data.reports)
          ? data.reports.slice(0, 8).map((report: any) => ({
              aspect: String(report?.aspect ?? "?").slice(0, 32),
              outcome: String(report?.outcome ?? "?").slice(0, 16),
            }))
          : [],
      };
    }
  }
  // Canonical child state: /used projects the shared ledger — the same reducer
  // /metrics, recovery, and diagnostics read — instead of inferring child rows
  // a second time. Forensic run rows below stay for launch-args detail.
  const ledger = reduceChildEvents(projectTranscriptChildren(list));
  const ledgerSummary = summarizeLedger(ledger);
  const logicalTasks = ledger.tasks.slice(-CHILD_ROW_LIMIT);
  const totalAgents = ledger.tasks.length > 0 ? ledger.tasks.length : metrics.agents > 0 ? metrics.agents : allRuns.length;
  // Selections and pending launches are configuration, not observed model use.
  // Reuse accounting collectors so repeated cumulative receipts do not add models.
  const usedIdentities = new Map<string, Set<string>>();
  const observedModel = (route: string, scope: string) => {
    const scopes = usedIdentities.get(route) ?? new Set<string>();
    scopes.add(scope); usedIdentities.set(route, scopes);
  };
  for (const model of allModels) if (model.turns > 0) observedModel(model.route, "Main conversation");
  for (const request of collectAuxiliaryModelUsage(list).rows) {
    if (request.usageRecorded || request.status === "completed") observedModel(request.route, `Auxiliary: ${request.owner}`);
  }
  for (const run of allRuns) {
    if (run.usageRecorded && run.model) observedModel(run.provider ? `${run.provider}/${run.model}` : run.model, "Child tasks");
  }
  for (const entry of list) {
    const receipt = (entry as any)?.type === "custom" && (entry as any).customType === "jev-usage-v1" ? (entry as any).data : undefined;
    if (receipt?.cached === false && (receipt.outcome ?? "ok") === "ok" && typeof receipt.model === "string" && receipt.model.length <= 256 && receipt.model.trim())
      observedModel(receipt.model, "JEV / KEV judge");
  }
  const modelUsageRows = [...usedIdentities].map(([route, scopes]) => ({ route, scopes: [...scopes].sort() })).sort((a, b) => a.route.localeCompare(b.route));
  return {
    tools,
    toolDistinctTotal: metrics.distinctTools ?? tools.length,
    toolsOmitted: Math.max(0, (metrics.distinctTools ?? tools.length) - tools.length),
    skillsRead: counted(allReadNames, readCounts),
    skillsPartial: counted(allPartialNames, partialCounts),
    skillsSuggested: allSuggestedNames.slice(0, 40),
    skillsSuggestedOnly: allSuggestedOnly.slice(0, 40),
    skillTotals: {
      read: allReadNames.length,
      partial: allPartialNames.length,
      suggested: allSuggestedNames.length,
      suggestedOnly: allSuggestedOnly.length,
      omitted: Math.max(0, allReadNames.length - 40) + Math.max(0, allPartialNames.length - 40) + Math.max(0, allSuggestedOnly.length - 40),
    },
    routes,
    models,
    modelsOmitted: Math.max(0, allModels.length - models.length),
    modelUsage: { total: modelUsageRows.length, rows: modelUsageRows.slice(0, 80), omitted: Math.max(0, modelUsageRows.length - 80) },
    runs,
    agents: {
      total: totalAgents,
      active: ledger.tasks.length > 0 ? ledgerSummary.running : metrics.agentsActive ?? 0,
      completed: ledger.tasks.length > 0 ? ledgerSummary.completed : metrics.agentsCompleted ?? 0,
      failed: ledger.tasks.length > 0 ? ledgerSummary.failed : metrics.agentFailures ?? 0,
      stopped: ledger.tasks.length > 0 ? ledgerSummary.stopped : metrics.agentsStopped ?? 0,
      paused: ledger.tasks.length > 0 ? ledgerSummary.paused : metrics.agentsPaused ?? 0,
      unknown: metrics.agentOutcomeUnknown ?? 0,
      shown: runs.length,
      // Display limit only: rows that exist but were cut by CHILD_ROW_LIMIT.
      // Missing linkage is reported separately as unresolved linkage.
      omitted: Math.max(0, allRuns.length - runs.length, ledger.tasks.length - logicalTasks.length),
    },
    session: {
      responses: metrics.responses ?? 0,
      toolCalls: metrics.toolCalls ?? 0,
      toolResults: metrics.toolResults ?? 0,
      parentErrors: (metrics.errors ?? 0) + (metrics.modelErrors ?? 0),
      blockedTools: metrics.blocked ?? 0,
      compactions: metrics.compactions ?? 0,
      input: metrics.input ?? 0,
      output: metrics.output ?? 0,
      cacheRead: metrics.cacheRead ?? 0,
      cacheWrite: metrics.cacheWrite ?? 0,
      reasoning: metrics.reasoning ?? 0,
      cacheRate: typeof metrics.cacheRate === "number" ? metrics.cacheRate : null,
      childTokens: metrics.childTokens ?? 0,
      hookCalls: metrics.telemetry ? metrics.hookCalls ?? 0 : null,
      hookChanged: metrics.telemetry ? metrics.hookChanged ?? 0 : null,
      hookErrors: metrics.telemetry ? metrics.hookErrors ?? 0 : null,
      cost: cost.formatted,
      costUnknown: cost.unknown === true,
      costPending: cost.pending ?? 0,
    },
    hooks: Object.entries(metrics.hooks ?? {}).sort((a: any, b: any) => b[1].calls - a[1].calls).slice(0, 24).map(([name, value]: [string, any]) => ({
      name: name.slice(0, 200), calls: finite(value.calls), errors: finite(value.errors), ms: finite(value.ms), changed: finite(value.changed),
      ...(finite(value.confirmWaitMs) > 0 ? { activeMs: finite(value.activeMs), confirmWaitMs: finite(value.confirmWaitMs), confirmDialogs: finite(value.confirmDialogs) } : {}),
    })),
    fanouts: metrics.fanouts ?? 0,
    recoveries: metrics.recoveries ?? 0,
    councils,
    reviews,
    inspected: list.length,
    capturedAt: new Date().toISOString(),
    logicalTasks,
    attemptsTotal: ledgerSummary.attempts,
    unresolvedLinkage: ledger.unresolved.length + ledger.tasks.filter((task) => task.unresolvedLinkage === true).length,
    linkageNotes: ledger.unresolved.slice(0, 8).map((item) => `${item.kind}: ${item.detail}`),
    skillEvidence: collectSkillEvidence(list),
    harnessUsage: collectHarnessUsage(list,liveHelpers),
  };
}

const formatCount = (value: number | undefined) => Number(value ?? 0).toLocaleString("en-US");
const plural = (value: number, singular: string, pluralForm = `${singular}s`) => `${formatCount(value)} ${value === 1 ? singular : pluralForm}`;
const usedRow = (label: string, badge?: string, detail?: string, tone = "info") =>
  `<li><code class="row">${escapeHtml(label)}${detail ? ` <span class="dim">${escapeHtml(detail)}</span>` : ""}</code>${badge ? `<span class="badge ${tone}">${escapeHtml(badge)}</span>` : ""}</li>`;
const factGrid = (rows: [string, unknown][]) => `<dl class="facts-grid">${rows.filter(([, value]) => value !== undefined && value !== null && value !== "").map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>`;
const statusTone = (status: string) => status === "completed" || status === "complete" || status === "accepted" || status === "pass" ? "complete" : status === "failed" || status === "rejected" || status === "error" ? "failed" : ["queued", "running", "detached", "paused", "pending"].includes(status) ? "active" : "info";
const group = (title: string, meta: string, body: string, open = false) => `<details class="group"${open ? " open" : ""}><summary><span class="group-title">${title}</span><span class="group-meta">${escapeHtml(meta)}</span></summary><div class="group-body">${body}</div></details>`;

const childStateLabel = (state: string, category?: string, acceptance?: string) => {
  if (state !== "failed") return state;
  if (acceptance === "failed" && (!category || category === "none")) return "Acceptance failed";
  const labels: Record<string, string> = {timeout:"Timed out", "budget-exhausted":"Budget exhausted", auth:"Authentication failed", quota:"Quota reached", "rate-limit":"Rate limited", overload:"Provider overloaded", transport:"Connection failed", "output-truncated":"Output truncated", internal:"Internal error", permission:"Permission denied", dependency:"Missing dependency", "invalid-request":"Invalid request", "schema-incompatible":"Schema incompatible", "unsupported-field":"Unsupported field", "context-overflow":"Context limit reached", "process-signal":"Process interrupted"};
  return labels[category ?? ""] ?? (category && category !== "unknown" && category !== "none" ? `Failed · ${category}` : "Failed · cause unknown");
};
/** Share of a route's prompt tokens served from cache, or null when unmeasured. */
const modelReuse = (model: { turns: number; input: number; cacheRead: number; cacheWrite: number }): number | null => {
  const prompt = model.input + model.cacheRead + model.cacheWrite;
  return model.turns > 0 && prompt > 0 ? (model.cacheRead / prompt) * 100 : null;
};
const agentDisplayName = (agent?: string) => agent === "automatic-free-assistant" ? "Automatic assistant" : agent;

export function usedSummaryHtml(summary: UsedSummary): string {
  const tools = Array.isArray(summary.tools) ? summary.tools : [];
  const reads = Array.isArray(summary.skillsRead) ? summary.skillsRead : [];
  const partial = Array.isArray(summary.skillsPartial) ? summary.skillsPartial : [];
  const suggested = Array.isArray(summary.skillsSuggested) ? summary.skillsSuggested : [];
  const readNames = new Set(reads.map((skill) => skill.name));
  const partialNames = new Set(partial.map((skill) => skill.name));
  const suggestedOnly = Array.isArray(summary.skillsSuggestedOnly) ? summary.skillsSuggestedOnly : suggested.filter((name) => !readNames.has(name) && !partialNames.has(name));
  const skillTotals = summary.skillTotals ?? { read: reads.length, partial: partial.length, suggested: suggested.length, suggestedOnly: suggestedOnly.length, omitted: 0 };
  const models = Array.isArray(summary.models) ? summary.models : (summary.routes ?? []).map((route) => ({
    route: route.route, current: false, turns: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0,
    reasoning: 0, errors: 0, selections: 1, thinking: route.thinking ? [route.thinking] : [],
    routing: route.nested ? [route.nested] : [], endpoints: route.endpoint ? [route.endpoint] : [], sources: route.source ? [route.source] : [],
  }));
  const runs = Array.isArray(summary.runs) ? summary.runs : [];
  const agents = summary.agents ?? { total: runs.length, active: 0, completed: 0, failed: 0, stopped: 0, paused: 0, unknown: 0, shown: runs.length, omitted: 0 };
  const logicalTasks = Array.isArray((summary as Record<string, unknown>).logicalTasks) ? (summary as unknown as { logicalTasks: LogicalChildTask[] }).logicalTasks : [];
  const attemptsTotal = typeof (summary as Record<string, unknown>).attemptsTotal === "number" ? (summary as unknown as { attemptsTotal: number }).attemptsTotal : 0;
  const unresolvedLinkage = typeof (summary as Record<string, unknown>).unresolvedLinkage === "number" ? (summary as unknown as { unresolvedLinkage: number }).unresolvedLinkage : 0;
  const linkageNotes = Array.isArray((summary as Record<string, unknown>).linkageNotes) ? (summary as unknown as { linkageNotes: string[] }).linkageNotes : [];
  const session = summary.session ?? { responses: 0, toolCalls: 0, toolResults: tools.reduce((sum, tool) => sum + tool.count, 0), parentErrors: 0, blockedTools: 0, compactions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cacheRate: null, childTokens: 0, hookCalls: null, hookChanged: null, hookErrors: null, cost: "$?", costUnknown: true, costPending: 0 };
  const hooks = Array.isArray(summary.hooks) ? summary.hooks : [];
  const capturedAt = typeof summary.capturedAt === "string" ? summary.capturedAt : "";
  const capturedTime = Date.parse(capturedAt);
  const capturedLabel = Number.isFinite(capturedTime) ? new Date(capturedTime).toISOString().replace('T', ' ').replace('Z', ' UTC') : "time not recorded";
  const modelUsage = summary.modelUsage ?? { total: models.filter(model => model.turns > 0).length, rows: models.filter(model => model.turns > 0).map(model => ({ route: model.route, scopes: ["Main conversation"] })), omitted: 0 };
  const sections: string[] = [
    `<div class="used-report"><div class="usage-heading"><div><h1>What this session used</h1><p class="sub">${formatCount(summary.inspected)} retained session entries · open a section for the evidence behind each count.</p></div><div class="usage-snapshot">Snapshot · <time id="usage-captured-at" datetime="${escapeHtml(capturedAt)}">${escapeHtml(capturedLabel)}</time><br><span id="usage-snapshot-age"></span></div></div>`,
    `<p class="note usage-freshness"><strong>Saved snapshot.</strong> Activity after the capture time is not included. Run <code>/used</code> again in the terminal for current measurements; reloading this saved page keeps the same snapshot.</p>`,
    `<div class="overview"><div class="stat"><strong>${formatCount(modelUsage.total)}</strong><span>Models used</span></div><div class="stat"><strong>${formatCount(session.toolCalls)}</strong><span>Tool calls</span></div><div class="stat"><strong>${formatCount(skillTotals.read)}</strong><span>skills fully opened</span></div><div class="stat"><strong>${formatCount(agents.total)}</strong><span>child tasks · ${formatCount(agents.active)} active</span></div><div class="stat ${cacheTone(session.cacheRate)}"><strong>${session.cacheRate === null ? "—" : `${session.cacheRate.toFixed(1)}%`}</strong><span>prompt cache reuse</span></div></div>`,
    `<p class="note">Tool calls cover the main conversation. Counts describe recorded session activity. “Suggested” is not the same as opened or applied; missing model or usage data stays explicitly unknown.</p>`,
  ];

  const modelTurns = models.reduce((sum, model) => sum + model.turns, 0);
  const modelBody = models.length ? models.map((model) => {
    const traffic = model.input + model.cacheRead + model.cacheWrite + model.output;
    const badges = [
      ...(model.current ? [`<span class="badge current">current</span>`] : []),
      `<span class="badge info">${model.turns ? plural(model.turns, "response") : "selected only"}</span>`,
      ...(modelReuse(model) !== null ? [`<span class="badge ${({ ok: "complete", warn: "active", bad: "failed", "": "info" } as const)[cacheTone(modelReuse(model))]}">cache ${modelReuse(model)!.toFixed(1)}%</span>`] : []),
      ...(model.errors ? [`<span class="badge failed">${plural(model.errors, "error")}</span>`] : []),
    ].join(" ");
    return `<details class="item"><summary><span class="item-name">${escapeHtml(model.route)}</span><span class="item-meta">${badges}</span></summary>${factGrid([
      ["Current route", model.current ? "yes" : "no"],
      ["Recorded use", model.turns ? plural(model.turns, "usage-bearing assistant turn") : "no assistant response usage recorded"],
      ["Token traffic", model.turns?`${formatCount(traffic)} total · ${formatCount(model.input)} input · ${formatCount(model.cacheRead)} cache read · ${formatCount(model.cacheWrite)} cache write · ${formatCount(model.output)} output`:"not recorded"],
      ["Reasoning", model.turns?`${formatCount(model.reasoning)} tokens (included in output)`:"not recorded"],
      ["Prompt cache reuse", modelReuse(model) === null ? "not recorded" : `${modelReuse(model)!.toFixed(2)}% of ${formatCount(model.input + model.cacheRead + model.cacheWrite)} prompt tokens`],
      ["Errors", formatCount(model.errors)],
      ["Selections", model.selections ? plural(model.selections, "recorded selection") : "none recorded"],
      ["Thinking levels", model.thinking.length ? model.thinking.join(", ") : "not recorded"],
      ["OpenRouter routing", model.routing.length ? model.routing.join(" · ") : "not recorded"],
      ["Recovery endpoints", model.endpoints.length ? model.endpoints.join(", ") : "none recorded"],
      ["Selection sources", model.sources.length ? model.sources.join(", ") : "not recorded"],
    ])}</details>`;
  }).join("") + ((summary.modelsOmitted ?? 0) ? `<p class="note">${plural(summary.modelsOmitted, "older model route")} omitted from this bounded view.</p>` : "") : `<div class="empty">No model route was recorded.</div>`;
  const modelEvidence = modelUsage.rows.length ? `<ul id="usage-model-identities">${modelUsage.rows.map(model => usedRow(model.route, undefined, model.scopes.join(" · "))).join("")}</ul>` : `<div class="empty">No model use with a recorded identity.</div>`;
  sections.push(group("Models", `${plural(modelUsage.total, "identity", "identities")} used · ${plural(modelTurns, "main response")}`, `${modelEvidence}${modelUsage.omitted ? `<p class="note">${modelUsage.omitted} more identities omitted from this bounded detail list.</p>` : ""}<p class="note">Distinct recorded identities across main responses, auxiliary requests, child usage and uncached judge receipts. A model used in several scopes is counted once. Selected routes, pending calls, cached-only judge reuse and local helpers without a model identity are excluded.</p><h3>Main conversation models</h3>${modelBody}`));

  const skillDetail = (name: string, label: string, tone: string) => {
    const evidence = summary.skillEvidence?.[name];
    const events = evidence?.history ?? [];
    const time = (at: unknown) => typeof at === 'number' && at >= 0 && at <= 8.64e15 ? new Date(at).toISOString().replace('T',' ').replace(/\.\d+Z$/,' UTC') : 'time not recorded';
    return `<details class="item"><summary><span class="item-name">${escapeHtml(name)}</span><span class="badge ${tone}">${escapeHtml(label)}</span></summary>${factGrid([
      ['Read receipts', evidence ? `${evidence.full} full · ${evidence.partial} partial · ${evidence.failed} failed` : 'individual read receipts not recorded'],
      ['Evidence history', evidence ? `${evidence.total} retained events; latest ${events.length} shown` : 'summary evidence only'],
    ])}${events.length ? `<ol class="skill-evidence">${events.slice().reverse().map((event: any) => `<li><div><b>${escapeHtml(event.status)}</b> · <time>${escapeHtml(time(event.at))}</time></div><small>${escapeHtml(event.source)}${event.range ? ` · ${escapeHtml(event.range)}` : ''}</small><code>${escapeHtml(event.path)}</code></li>`).join('')}</ol>` : ''}</details>`;
  };
  const skillsBody = reads.length || partial.length || suggestedOnly.length
    ? `${reads.length ? `<h3>Fully opened (${reads.length})</h3><div class="skill-rows">${reads.map((skill) => skillDetail(skill.name, (skill.count ? plural(skill.count, "full read") : "read recorded") + (suggested.includes(skill.name) ? " · also suggested" : ""), "read")).join("")}</div>` : ""}` +
      `${partial.length ? `<h3>Partially opened only (${partial.length})</h3><div class="skill-rows">${partial.map((skill) => skillDetail(skill.name, skill.count ? plural(skill.count, "partial read") : "partial read recorded", "partial")).join("")}</div>` : ""}` +
      `${suggestedOnly.length ? `<h3>Suggested, not opened (${suggestedOnly.length})</h3><div class="skill-rows">${suggestedOnly.map((name) => skillDetail(name, "suggested · no read recorded", "info")).join("")}</div>` : ""}`
    : `<div class="empty">No skill activity was recorded.</div>`;
  sections.push(group("Skills", `${skillTotals.read} fully opened · ${skillTotals.partial} partial only · ${skillTotals.suggestedOnly} suggested only`, `<p class="note">“Fully opened” means the complete SKILL.md was recorded as read. It does not prove every instruction was applied. Guidance snapshots show the first recorded appearance, not a count of repeated recommendations.</p>${skillsBody}${skillTotals.omitted ? `<p class="note">${plural(skillTotals.omitted, "older skill detail")} omitted from this bounded list; the totals above include them.</p>` : ""}`));

  const agentBadges = [
    `<span class="badge info">${agents.total} total</span>`,
    ...(agents.active ? [`<span class="badge active">${agents.active} active</span>`] : []),
    ...(agents.completed ? [`<span class="badge complete">${agents.completed} completed</span>`] : []),
    ...(agents.failed ? [`<span class="badge failed">${agents.failed} failed</span>`] : []),
    ...(agents.stopped ? [`<span class="badge info">${agents.stopped} stopped</span>`] : []),
    ...(agents.paused ? [`<span class="badge active">${agents.paused} paused</span>`] : []),
    ...(agents.unknown ? [`<span class="badge info">${agents.unknown} unknown</span>`] : []),
  ].join("");
  const runBody = runs.length ? runs.map((run, index) => {
    const route = run.provider && run.model ? `${run.provider}/${run.model}` : run.model ?? "model not recorded";
    const who = agentDisplayName(run.agent) ?? `Agent ${index + 1}`;
    return `<details class="item"><summary><span class="item-name">${escapeHtml(who)} · ${escapeHtml(route)}</span></summary>${factGrid([
      ["Parent run", run.runId],
      ["Child run", run.childRunId ?? "not recorded"],
      ["Attempt", run.attempt ?? "not recorded"],
      ["Child position", Number.isInteger(run.index) ? `#${Number(run.index) + 1}` : "not recorded"],
      ["Launch mode", run.mode ?? "not recorded"],
      ["Agent", run.agent ?? "not recorded"],
      ["Provider", run.provider ?? "not recorded"],
      ["Model", run.model ?? "not recorded"],
      ["Thinking", run.thinking ?? "not recorded"],
      ["Token traffic", run.usageRecorded ? formatCount(run.tokens) : "not recorded"],
      ["Turns", run.turns === undefined ? "not recorded" : formatCount(run.turns)],
      ["Cost", run.costUsd === undefined ? "not recorded" : `$${run.costUsd.toFixed(6)}`],
    ])}</details>`;
  }).join("") : `<div class="empty">No child-agent run was recorded.</div>`;
  const taskBody = logicalTasks.length ? logicalTasks.map((task) => {
    const attemptRows = task.attempts.map((attempt) => {
      const cause = attempt.execution.cause;
      return `<details class="item"><summary><span class="item-name">Attempt ${attempt.attempt}${attempt.route ? ` · ${escapeHtml(attempt.route)}` : ""}</span><span class="badge ${statusTone(attempt.state)}">${escapeHtml(childStateLabel(attempt.state, cause?.category, attempt.acceptance.status))}</span></summary>${factGrid([
        ["Run", attempt.runId ?? "not recorded"],
        ["Route", attempt.route ?? "not recorded"],
        ["Backend", attempt.backend ?? "not recorded"],
        ["Failure stage", cause?.stage ?? "none"],
        ["Provider code", cause?.providerCode],
        ["Retry unchanged", cause ? cause.retryable ? "allowed by recorded cause" : "change the cause before retrying" : undefined],
        ["Output before stop", cause ? cause.outputPresent ? "recorded" : "not recorded" : undefined],
        ["Turns", attempt.usage?.turns],
        ["Diagnostic", cause?.diagnosticRef ?? "not recorded"],
        ["Execution", cause ? `${attempt.execution.status} (${cause.category}${cause.truncation !== "none" ? `, ${cause.truncation}` : ""})` : attempt.execution.status],
        ["Acceptance", attempt.acceptance.status + (attempt.acceptance.reason ? ` · ${attempt.acceptance.reason}` : "")],
        ["Usage", attempt.usage ? `${attempt.usage.input === undefined ? "unknown" : formatCount(attempt.usage.input)} in · ${attempt.usage.output === undefined ? "unknown" : formatCount(attempt.usage.output)} out` : "not recorded"],
        ["Exit code", attempt.exitCode === undefined ? "not recorded" : String(attempt.exitCode)],
      ])}</details>`;
    }).join("");
    return `<details class="item"><summary><span class="item-name">${escapeHtml(task.label === "child task" ? agentDisplayName(task.agent) ?? task.label : task.label)}</span><span class="badge ${statusTone(task.state)}">${escapeHtml(childStateLabel(task.state, task.execution.cause?.category, task.acceptance.status))}</span></summary>${factGrid([
      ["Task", task.taskId],
      ["Todo", task.todoId ?? "not linked"],
      ["Scope", task.scopeId ?? "not recorded"],
      ["Agent", task.agent ?? "not recorded"],
      ["Execution", task.execution.cause ? `${task.execution.status} (${task.execution.cause.category})` : task.execution.status],
      ["Acceptance", task.acceptance.status],
      ["Attempts", plural(task.attempts.length, "attempt")],
    ])}${attemptRows}</details>`;
  }).join("") : `<div class="empty">No logical child task was recorded.</div>`;
  const linkageNote = unresolvedLinkage ? `<p class="note">${plural(unresolvedLinkage, "evidence item")} with unresolved linkage (missing lifecycle evidence) — not omitted rows. ${linkageNotes.length ? escapeHtml(linkageNotes.slice(0, 3).join(" · ")) : ""}</p>` : "";
  sections.push(group("Child tasks", `${agents.total} tasks · ${attemptsTotal} attempts`, `<div class="status-line">${agentBadges}</div><p class="note">One task per delegated scope; retries appear as attempts. Status follows the shared task ledger.</p>${taskBody}${linkageNote}${agents.omitted ? `<p class="note">${plural(agents.omitted, "child detail row")} omitted from this bounded view.</p>` : ""}${runs.length ? `<details class="usage-history"><summary>Launch and accounting receipts · ${runs.length} rows</summary><p class="note">Historical configuration and usage evidence. Current outcomes are shown on the tasks above.</p>${runBody}</details>` : ""}`));

  const toolErrorsTotal = tools.reduce((sum, tool) => sum + (tool.errors ?? 0), 0);
  sections.push(group("Tools", `${session.toolCalls} calls · ${session.toolResults} results · ${toolErrorsTotal} failed results`, tools.length ? `<p class="note">Main conversation tools only; child tool calls are not included. Results can lag calls while tools are running.</p><ul>${tools.map((tool) => usedRow(tool.name, plural(tool.count, "result"), tool.errors ? `${plural(tool.errors, "failed result")}` : "no recorded failures", tool.errors ? "failed" : "info")).join("")}</ul>${summary.toolsOmitted ? `<p class="note">${plural(summary.toolsOmitted, "lower-volume tool")} omitted from this bounded list; the distinct total includes them.</p>` : ""}` : `<div class="empty">No tool result was recorded.</div>`));
  sections.push(harnessUsageHtml(summary.harnessUsage??collectHarnessUsage([])));

  const review = summary.reviews;
  const coordinationBody = `<ul>${usedRow("Parallel agent groups (fan-outs)", plural(summary.fanouts, "group"), "verified parallel child groups")}${usedRow("Recovery plans", plural(summary.recoveries, "plan"), "recorded provider-recovery activity")}</ul>` +
    `<h3>Scope decisions (${summary.councils.length})</h3><ul>${summary.councils.length ? summary.councils.map((council, index) => usedRow(`Decision ${index + 1}`, council.status, `${plural(council.evidence, "evidence item")}${council.incomplete ? " · incomplete" : ""}`, statusTone(council.status))).join("") : `<li><span class="empty">None recorded</span></li>`}</ul>`;
  sections.push(group("Coordination", `${summary.fanouts} parallel groups · ${summary.recoveries} recoveries`, coordinationBody));
  const reviewBody = `<ul>${review ? usedRow(plural(review.rounds, "round"), review.disposition, review.aspects.length ? review.aspects.map((aspect) => `${aspect.aspect}: ${aspect.outcome}`).join(" · ") : "no aspect reports", statusTone(review.disposition)) : `<li><span class="empty">No review recorded</span></li>`}</ul>`;
  sections.push(group("Reviews", review ? `${plural(review.rounds, "round")} · ${review.disposition}` : "none recorded", `<p class="note">Reviews consume evidence; a review count is never a quality signal.</p>${reviewBody}`));

  const promptTokens = session.input + session.cacheRead + session.cacheWrite;
  sections.push(group("Cost", session.cost, factGrid([
    ["Recorded cost", `${session.cost}${session.costUnknown ? " · incomplete/unknown coverage" : ""}${session.costPending ? ` · ${plural(session.costPending, "child operation")} pending` : ""}`],
    ["Child token traffic", formatCount(session.childTokens)],
  ]) + `<p class="note">Unknown cost is never rendered as $0. Verified zero and missing evidence are distinct states.</p>`));
  sections.push(group("Context and cache", session.cacheRate === null ? "reuse unknown" : `${session.cacheRate.toFixed(2)}% reuse`, tokenMixHtml({ fresh: session.input, read: session.cacheRead, write: session.cacheWrite }) + factGrid([
    ["Prompt traffic", `${formatCount(promptTokens)} tokens · ${formatCount(session.input)} uncached input · ${formatCount(session.cacheRead)} cache read · ${formatCount(session.cacheWrite)} cache write`],
    ["Output", `${formatCount(session.output)} tokens · ${formatCount(session.reasoning)} reported reasoning (included in output)`],
    ["Prompt cache reuse", session.cacheRate === null ? "unknown" : `${session.cacheRate.toFixed(2)}% cumulative`],
    ["Compactions", formatCount(session.compactions)],
  ])));
  const hookHtml = hooks.length ? `<ul>${hooks.map((hook) => usedRow(hook.name, plural(hook.calls, "call"), `${plural(hook.changed, "returned result")} · ${plural(hook.errors, "error")} · ${(hook.confirmWaitMs ?? 0) > 0 ? `${Math.round(hook.activeMs ?? hook.ms)} ms active + ${Math.round(hook.confirmWaitMs ?? 0)} ms user-confirm wait` : `${Math.round(hook.ms)} ms`}`, hook.errors ? "failed" : "info")).join("")}</ul>` : `<div class="empty">No hook measurement was recorded.</div>`;
  sections.push(group("Hooks", session.hookCalls === null ? "unknown before telemetry" : plural(session.hookCalls, "call"), factGrid([
    ["Hook checks", session.hookCalls === null ? "unknown before telemetry" : `${formatCount(session.hookCalls)} calls · ${formatCount(session.hookChanged ?? 0)} returned results · ${formatCount(session.hookErrors ?? 0)} errors`],
  ]) + hookHtml));
  sections.push(group("Failures and recovery", `${agents.failed} child · ${session.parentErrors} main-session · ${summary.recoveries} recoveries`, factGrid([
    ["Parent failures", `${formatCount(session.parentErrors)} total · ${formatCount(session.blockedTools)} blocked tools`],
    ["Tool failures", formatCount(toolErrorsTotal)],
    ["Child failures", formatCount(agents.failed)],
    ["Recovery plans", formatCount(summary.recoveries)],
    ["Unresolved linkage", unresolvedLinkage ? `${formatCount(unresolvedLinkage)} (missing lifecycle evidence)` : "none"],
  ]) + `<p class="note">Recovery is cause-specific; see Child tasks for per-attempt causes.</p>`));
  const sessionFactsHtml = factGrid([
    ["Retained session entries", formatCount(summary.inspected)],
    ["Main responses", formatCount(session.responses)],
    ["Tool traffic", `${formatCount(session.toolCalls)} calls · ${formatCount(session.toolResults)} results`],
    ["Compactions", formatCount(session.compactions)],
  ]);
  sections.push(group("Session totals", `${session.responses} responses · ${session.compactions} compactions · ${session.cost}`, sessionFactsHtml));
  return sections.join("")+"</div>"+USED_SNAPSHOT_SCRIPT;
}

export function sysPromptHtml(snapshot: SysSnapshot): string {
  const system = typeof snapshot.system === "string" ? snapshot.system : "";
  const facts: [string, string][] = [
    ["captured", snapshot.at],
    ...(snapshot.model ? [["model", snapshot.model] as [string, string]] : []),
    ["tools", `${snapshot.toolCount} registered`],
    ["size", `${formatCount(system.length)} characters · about ${formatCount(Math.round(system.length / 4))} tokens (estimate)`],
  ];
  // Outline of markdown headings, skipping fenced code so a "# comment" inside
  // an example is not mistaken for a section.
  const headings: { id: string; text: string }[] = [];
  let fenced = false;
  const body = system.split("\n").map((line, index) => {
    if (/^\s*(?:\x60{3}|~~~)/.test(line)) fenced = !fenced;
    const heading = !fenced && headings.length < 80 ? /^#{1,3}\s+(\S.*?)\s*$/.exec(line) : null;
    if (!heading) return escapeHtml(line);
    headings.push({ id: `h${index}`, text: heading[1] });
    return `<span class="hd" id="h${index}">${escapeHtml(line)}</span>`;
  }).join("\n");
  return `<h1>Session system prompt</h1><p class="sub">First provider request of this session — exactly what the agent saw initially.</p>` +
    `<table class="facts">${facts.map(([key, value]) => `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(value)}</td></tr>`).join("")}</table>` +
    (snapshot.tools.length ? `<h2>Tools</h2><div class="chips">${snapshot.tools.map((tool) => `<span>${escapeHtml(tool)}</span>`).join("")}</div>` : "") +
    (headings.length > 1 ? `<h2>Sections</h2><nav class="outline">${headings.map((h) => `<a href="#${h.id}">${escapeHtml(h.text)}</a>`).join("")}</nav>` : "") +
    `<div class="copy-row"><button id="copy-prompt" type="button">Copy prompt</button><span id="copy-prompt-status" class="dim"></span></div>` +
    `<pre id="prompt-text">${body}</pre>` + copyScript("copy-prompt", "prompt-text", "copy-prompt-status", "the prompt");
}

const SOURCE_LABELS: Record<string, string> = { extension: "Extension commands", prompt: "Prompt templates", skill: "Skill commands" };
const SOURCE_ORDER = ["extension", "prompt", "skill"];

const COMMAND_FILTER_SCRIPT = `<script>(function(){var box=document.getElementById('cmd-filter'),count=document.getElementById('cmd-count'),none=document.getElementById('cmd-none');if(!box)return;var rows=[].slice.call(document.querySelectorAll('[data-cmd]')),groups=[].slice.call(document.querySelectorAll('[data-group]'));function apply(){var q=box.value.trim().toLowerCase(),shown=0;rows.forEach(function(r){var hit=!q||r.getAttribute('data-cmd').indexOf(q)>=0;r.hidden=!hit;if(hit)shown++;});groups.forEach(function(g){g.hidden=!g.querySelector('[data-cmd]:not([hidden])');});count.textContent=q?shown+' of '+rows.length+' shown':rows.length+' registered';none.hidden=shown>0;}box.addEventListener('input',apply);})();</script>`;

export function commandsHtml(commands: { name: string; description?: string; source?: string; hidden?: boolean }[]): string {
  const rows = [...commands]
    .filter((command) => command && typeof command.name === "string" && command.name && !command.hidden)
    .sort((a, b) => a.name.localeCompare(b.name));
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = typeof row.source === "string" && row.source ? row.source : "other";
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const rank = (key: string) => (SOURCE_ORDER.includes(key) ? SOURCE_ORDER.indexOf(key) : SOURCE_ORDER.length);
  const keys = [...groups.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const entry = (command: (typeof rows)[number]) =>
    `<div data-cmd="${escapeHtml(`${command.name} ${command.description ?? ""}`.toLowerCase())}"><dt>/${escapeHtml(command.name)}</dt><dd>${escapeHtml(command.description || "")}</dd></div>`;
  const list = keys.map((key) =>
    `<section class="cmdgroup" data-group><h2>${escapeHtml(SOURCE_LABELS[key] ?? key)} <span class="dim">${groups.get(key)!.length}</span></h2><dl class="cmdgrid">${groups.get(key)!.map(entry).join("")}</dl></section>`).join("");
  return `<h1>Slash commands</h1><p class="sub"><span id="cmd-count">${rows.length} registered</span></p>` +
    (rows.length
      ? `<div class="toolbar"><input id="cmd-filter" type="search" placeholder="Filter by name or description" aria-label="Filter commands" autocomplete="off"></div>${list}<p id="cmd-none" class="empty" hidden>No command matches the filter.</p>${COMMAND_FILTER_SCRIPT}`
      : `<p class="empty">No slash commands are registered in this session.</p>`);
}

function copyScript(buttonId: string, sourceId: string, statusId: string, what: string): string {
  return `<script>(function(){var btn=document.getElementById('${buttonId}'),status=document.getElementById('${statusId}');if(!btn)return;btn.addEventListener('click',function(){var el=document.getElementById('${sourceId}');var text=el?el.textContent:'';function done(msg){if(status)status.textContent=msg;}function fallback(){try{var ta=document.createElement('textarea');ta.value=text;document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);done('Copied.');}catch(e){done('Copy failed — select ${what} manually.');}}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(function(){done('Copied.');},fallback);}else{fallback();}});})();</script>`;
}

const COPY_SCRIPT = copyScript("copy-errors", "errors-json", "copy-status", "the JSON");

/** Deep session errors: per-error drill-down plus the full bounded JSON with a copy button. Newest first. */
export function errorsHtml(report: SessionErrorsReport): string {
  const errors = Array.isArray(report?.errors) ? report.errors : [];
  const groups = Array.isArray(report?.groups) ? report.groups : [];
  const signatures = Array.isArray(report?.signatures) ? report.signatures : [];
  const hookErrors = Array.isArray(report?.hookErrors) ? report.hookErrors : [];
  const byKind = report?.byKind && typeof report.byKind === "object" ? report.byKind : {};
  const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "no excerpt";
  const sections: string[] = [
    `<h1>Session errors</h1><p class="sub">${formatCount(report?.total ?? 0)} errors in ${formatCount(report?.inspected ?? 0)} of ${formatCount(report?.totalEntries ?? report?.inspected ?? 0)} session entries · captured ${escapeHtml(report?.capturedAt ?? "time not recorded")}. Newest first; the full report is below as JSON.</p>`,
    `<div class="copy-row"><button id="copy-errors" type="button">Copy JSON</button><span id="copy-status" class="dim"></span></div>`,
    `<div class="overview"><div class="stat"><strong>${formatCount(report?.total ?? 0)}</strong><span>errors recorded</span></div><div class="stat"><strong>${formatCount(byKind.tool ?? 0)}</strong><span>tool failures</span></div><div class="stat"><strong>${formatCount((byKind.model ?? 0) + (byKind.child ?? 0) + (byKind.workflow ?? 0))}</strong><span>model / child / workflow</span></div><div class="stat"><strong>${formatCount(hookErrors.reduce((sum, row) => sum + row.errors, 0))}</strong><span>hook errors</span></div></div>`,
  ];
  sections.push(group("Groups", `${groups.length} groups`, groups.length ? `<ul>${groups.map((item) => usedRow(`${item.kind} / ${item.tool} / ${item.category}`, plural(item.count, "error"), undefined, "failed")).join("")}</ul>${report?.omittedGroups ? `<p class="note">${plural(report.omittedGroups, "group")} omitted.</p>` : ""}` : `<div class="empty">No error groups.</div>`));
  sections.push(group("Recurring signatures", `${signatures.length} signatures`, signatures.length ? `<ul>${signatures.map((item) => usedRow(`${item.tool} / ${item.category}`, plural(item.count, "occurrence"), `${item.signature} · entries ${formatCount(item.firstEntry)}–${formatCount(item.lastEntry)}${item.precedingTools?.length ? ` · after: ${item.precedingTools.map((row) => `${row.tool} ×${row.count}`).join(", ")}` : " · no preceding tool context"}`, "failed")).join("")}</ul>${report?.omittedSignatures ? `<p class="note">${plural(report.omittedSignatures, "signature")} omitted.</p>` : ""}<p class="note">One signature is one recurring cause across calls, counted over the full window — not one row per failure. “After” lists the tools most often seen just before it.</p>` : `<div class="empty">No recurring signatures.</div>`));
  const body = errors.length ? errors.map((item) => {
    const usage = item.usage ? `${formatCount(item.usage.input ?? 0)} in · ${formatCount(item.usage.output ?? 0)} out${item.usage.turns !== undefined ? ` · ${formatCount(item.usage.turns)} turns` : ""}` : undefined;
    return `<details class="item"><summary><span class="item-name">#${item.seq} · ${escapeHtml(item.kind)} / ${escapeHtml(item.tool)} · ${escapeHtml(oneLine(item.error))}</span><span class="badge failed">${escapeHtml(item.category)}</span></summary>${factGrid([
      ["Incident", item.incident],
      ["Signature", item.signature ?? "—"],
      ["Module", item.module],
      ["Timestamp", item.timestamp ?? "not recorded"],
      ["Call", item.callId ?? "—"],
      ["Run", item.runId ?? "—"],
      ["Agent", item.agent ?? (item.kind === "child" ? "not recorded" : "—")],
      ["Provider", item.provider ?? (item.kind === "model" || item.kind === "child" ? "not recorded" : "—")],
      ["Model", item.model ?? (item.kind === "model" || item.kind === "child" ? "not recorded" : "—")],
      ["Backend", item.backend ?? "—"],
      ["Route", item.route ?? "—"],
      ["Stop reason", item.stopReason ?? "—"],
      ["Status code", item.statusCode ?? "—"],
      ["Exit code", item.exitCode === undefined ? "—" : String(item.exitCode)],
      ["Attempts", item.attempts === undefined ? "—" : formatCount(item.attempts)],
      ["Output", item.outputPresence ?? "—"],
      ["Execution", item.execution ?? "—"],
      ["Acceptance", item.acceptance ?? "—"],
      ["Usage", usage ?? "—"],
      ["Error chars", `${formatCount(item.errorChars)}${item.truncated ? " · truncated" : ""}`],
    ])}<p class="note">${escapeHtml(item.why)}</p><h3>Error</h3><pre>${escapeHtml(item.error) || "—"}</pre>${item.payload !== undefined ? `<h3>Failed payload (redacted)</h3><pre>${escapeHtml(JSON.stringify(item.payload, null, 2))}</pre>` : ""}${item.details !== undefined ? `<h3>Details (redacted)</h3><pre>${escapeHtml(JSON.stringify(item.details, null, 2))}</pre>` : ""}</details>`;
  }).join("") : `<div class="empty">No tool, model, child or workflow failures in this window. This does not certify task quality.</div>`;
  sections.push(group("Errors, newest first", `${errors.length} shown${report?.omitted ? ` · ${report.omitted} omitted` : ""}`, body, true));
  sections.push(group("Hook errors", `${hookErrors.length} hooks`, hookErrors.length ? `<ul>${hookErrors.map((row) => usedRow(`${row.owner}:${row.hook}`, plural(row.errors, "error"), `${plural(row.calls, "call")} · ${Math.round(row.ms)} ms`, "failed")).join("")}</ul><p class="note">Telemetry summaries without excerpts; inspect the named owner.</p>` : `<div class="empty">No hook errors recorded.</div>`));
  let json = "[]";
  try {
    json = JSON.stringify(report, null, 2);
  } catch {
    json = JSON.stringify({ total: report?.total ?? 0, errors: [], note: "report was not serializable" });
  }
  sections.push(`<h2>Full report as JSON</h2><pre id="errors-json">${escapeHtml(json)}</pre>${COPY_SCRIPT}`);
  return sections.join("");
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) =>
      part?.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** This session's own user turns — the request list an agent otherwise has to
 * reconstruct from a truncated branch. Bounded and sanitized for output. */
function sessionMessages(ctx: any) {
  const branch = ctx?.sessionManager?.getBranch?.() ?? [];
  const all = branch.filter(
    (entry: any) => entry?.type === "message" && entry.message?.role === "user",
  );
  const selected = all.slice(-MESSAGE_LIMIT);
  return {
    view: "messages",
    total: all.length,
    omitted: all.length - selected.length,
    items: selected.map((entry: any, index: number) => {
      const text = reportText(messageText(entry.message?.content));
      return {
        ordinal: all.length - selected.length + index + 1,
        timestamp: entry.timestamp ?? null,
        chars: text.length,
        text:
          text.length > MESSAGE_CHARS
            ? `${text.slice(0, MESSAGE_CHARS)}…`
            : text,
      };
    }),
  };
}

/** Per-child subagent usage from the transcript ledger. A row without usage is a
 * non-terminal placeholder, not zero traffic; live runner totals can be higher
 * until the run settles. */
function sessionChildren(ctx: any) {
  const branch = ctx?.sessionManager?.getBranch?.() ?? [];
  const rows = new Map<string, any>();
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== "subagent-cost-v1")
      continue;
    const data = entry.data ?? {};
    for (const result of data.results ?? []) {
      const key = `${data.runId ?? "unknown"}:${result?.index ?? rows.size}`;
      const previous = rows.get(key);
      const usage = result?.usage;
      const total = usage
        ? ["input", "output", "cacheRead", "cacheWrite"].reduce(
            (sum: number, field: string) =>
              sum + (Number.isFinite(usage[field]) ? usage[field] : 0),
            0,
          )
        : 0;
      rows.set(key, {
        runId: data.runId ?? null,
        index: result?.index ?? null,
        mode: data.mode ?? null,
        state: data.state ?? null,
        status:
          result?.status ??
          result?.state ??
          (result?.success === true
            ? "completed"
            : result?.success === false
              ? "failed"
              : null),
        model: result?.model ?? previous?.model ?? null,
        exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
        turns: usage?.turns ?? previous?.turns ?? null,
        tokens: Math.max(previous?.tokens ?? 0, total),
        usage: usage
          ? {
              input: usage.input ?? 0,
              output: usage.output ?? 0,
              cacheRead: usage.cacheRead ?? 0,
              cacheWrite: usage.cacheWrite ?? 0,
            }
          : (previous?.usage ?? null),
        costUsd: usage?.cost?.total ?? previous?.costUsd ?? null,
        sessionFile: result?.sessionFile
          ? path.basename(result.sessionFile)
          : (previous?.sessionFile ?? null),
      });
    }
  }
  const list = [...rows.values()];
  return {
    view: "children",
    runs: new Set(list.map((row) => row.runId)).size,
    total: list.length,
    omitted: Math.max(0, list.length - CHILD_ROW_LIMIT),
    rows: list.slice(-CHILD_ROW_LIMIT),
    note: "Transcript ledger rows only; absence of usage means the row was recorded before the child settled, not that it used no tokens.",
  };
}

/** Workflow usage: suggested vs actually read, plus capability call counts. */
function sessionSkills(ctx: any) {
  const entries = ctx?.sessionManager?.getEntries?.() ?? [];
  const metrics = collectSessionMetrics(entries);
  const capabilityTools = [
    "project_report",
    "module_report",
    "symbol_search",
    "context_slice",
    "handoff_capsule",
    "quality_review",
    "skill_review",
    "subagent",
    "bg_wait",
    "web_search",
    "browser_session",
    // Session introspection without shell archaeology: email, background,
    // project, planning and research bundles are capability usage too.
    "agentmail",
    "blender",
    "project_memory",
    "bg_run",
    "bg_status",
    "bg_logs",
    "bg_kill",
    "project_intel",
    "project_tests",
    "todo",
    "tool_search",
    "obs_read",
    "checkpoint_read",
    "web_research",
    "fetch_content",
    "source_check",
    "lsp_diagnostics",
  ];
  return {
    view: "skills",
    suggested: metrics.skillsRouted,
    read: metrics.skillsRead,
    partial: metrics.skillsPartial,
    suggestedWithoutRead: metrics.skillsRouted.filter(
      (name: string) =>
        !metrics.skillsRead.includes(name) &&
        !metrics.skillsPartial.includes(name),
    ),
    capabilityUses: Object.fromEntries(
      Object.entries(metrics.tools).filter(([name]) =>
        capabilityTools.includes(name),
      ),
    ),
    note: "Suggested means routed, not read; a read is not proof the workflow was applied.",
  };
}

/** The full bounded session report (failures, traffic, capability gaps, hook
 * health, review state) that the /metrics panel renders. */
function sessionReport(pi: ExtensionAPI, ctx: any) {
  const entries = ctx?.sessionManager?.getEntries?.() ?? [];
  const branch = ctx?.sessionManager?.getBranch?.() ?? [];
  const activeTools =
    typeof pi.getActiveTools === "function" ? pi.getActiveTools() : undefined;
  const { lines } = buildSessionReport(entries, branch, undefined, activeTools);
  const text = lines.join("\n");
  return {
    view: "report",
    chars: text.length,
    text:
      text.length > REPORT_CHARS
        ? `${text.slice(0, REPORT_CHARS)}\n[truncated; ${text.length} characters total]`
        : text,
  };
}

function runtimeFacts(pi: ExtensionAPI, ctx: ExtensionContext) {
  const activeTools = pi.getActiveTools().slice().sort();
  const backgroundHandles: Record<string, string> = {};
  if (activeTools.includes("process"))
    backgroundHandles.process =
      "Supervised internal helper handles only; ephemeral to this Pi process. Ordinary bash waits; bg_run and subagent IDs have their own owners.";
  if (activeTools.includes("bg_status"))
    backgroundHandles.bg_status =
      "bg_run task IDs; completion normally notifies. Inspect existing work before relaunching.";
  if (activeTools.includes("subagent"))
    backgroundHandles.subagent =
      "Native subagent run IDs; status/steer/stop belong here. Async runs normally notify; do not launch a duplicate to wait.";
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    cwd: ctx.cwd,
    mode: ctx.mode ?? null,
    agentDir: getAgentDir(),
    parentSession: ctx.sessionManager.getHeader()?.parentSession ?? null,
    model: ctx.model
      ? {
          provider: ctx.model.provider,
          id: ctx.model.id,
          input: ctx.model.input,
        }
      : null,
    thinkingLevel: ctx.thinkingLevel ?? null,
    activeTools,
    backgroundHandles,
    scope:
      "cwd is the tool default, not proof of repository ownership or write/deploy permission. parentSession records lineage, not a delegated task. Live schemas govern availability; historical summaries do not grant tools or authority.",
  };
}

/** Bounded, newest-first failure read: diagnose without re-running any work. */
const recentFailures = (ctx: any) =>
  collectSessionDiagnostics(ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? []);

function contextEfficiency(ctx: any) {
  const traffic = collectContextTraffic(ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries());
  return {
    ...traffic,
    tools: traffic.tools.slice(0, 8),
    omittedTools: Math.max(0, traffic.tools.length - 8),
    interpretation:
      "Last 2000 branch entries; raw returned characters before projection, not current occupancy or billed tokens. Exact repeated observations can be legitimate polling. Prefer focused source queries, retained evidence, and completion notifications when appropriate; do not skip necessary verification.",
  };
}

function required<T>(unavailable: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(`${unavailable}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function optional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const liveMetrics = (ctx: any): unknown =>
  optional(() => sessionObservability()[Symbol.for("yunus-pi.metrics-view.v1")]?.(ctx?.sessionManager?.getSessionId?.()));

export default function (pi: any) {
  const sysPrompt = createSysPromptStore(pi);
  pi.registerCommand("cost", {
    description:
      "Session cost by model, child runs and auxiliary usage, with pricing coverage",
    handler: async (_args: string, ctx: any) => {
      const manager = ctx.sessionManager;
      const cost = collectSessionCost(manager.getAccountingEntries?.() ?? manager.getEntries());
      const incomplete = manager.isAccountingIncomplete?.();
      const money = (n: number) =>
        n > 0 && n < 0.000001 ? `$${n.toExponential(3)}` : `$${n.toFixed(6)}`;
      const lines = [
        "Session cost · all retained entries",
        `${incomplete ? "$?" : cost.formatted} total (USD)`,
        `Reported    ${money(cost.reported)}`,
        `Estimated   ${money(cost.estimated)}`,
        ...(incomplete ? ["Incomplete transcript: amounts below reflect retained evidence."] : []),
        ...(cost.unknown ? ["Partial total: some recorded activity has missing prices or usage."] : []),
        ...(cost.pending ? [`${cost.pending} operation(s) awaiting final cost evidence.`] : []),
        "", "By scope and model",
        ...cost.rows.map(
          (r: any) =>
            `${r.scope} · ${r.route}: ${money(r.reported + r.estimated)}${r.estimatedUsage ? " estimated" : ""}${r.unknown ? " + unpriced usage" : ""}${r.subscription ? " · subscription" : ""}${Number.isFinite(r.billingUnits) ? ` · ${r.billingUnits.toLocaleString("en-US", { maximumFractionDigits: 12 })} billing units` : ""}`,
        ),
        "", "Coverage",
        "Main responses, child runs, retries, compactions and usage-bearing tools are included when recorded. Repeated child snapshots count once.",
        "Estimates use the rates attached to each response. Provider-reported amounts take precedence. Unreported external tools, storage, taxes, credit purchases and subscription fees are outside this total.",
      ];
      await showReport(ctx, "Session cost", lines);
    },
  });
  const signals = registerContextSignals(pi, sysPrompt);
  const self = (ctx: any) => sessionFacts(ctx.sessionManager.getEntries());
  async function showReport(ctx: any, title: string, lines: string[]) {
    lines = lines.map(reportText);
    if (ctx.mode === "rpc") { showRpcReport(pi, title, lines); return; }
    if (!ctx.hasUI || typeof ctx.ui?.custom !== "function") {
      ctx.ui?.notify?.(lines.join("\n"), "info");
      return;
    }
    await ctx.ui.custom((tui: any, theme: any, _keys: any, done: any) =>
      createMetricsPanel(lines, tui, theme, done, { title, sections: {} }),
      { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } });
  }
  pi.registerCommand("self", {
    description: "Current-session token and failure diagnostics",
    handler: async (_a: any, ctx: any) => {
      const facts = self(ctx);
      const count = (n: number) => n.toLocaleString("en-US");
      const rate = (n: number | null) => n === null ? "unknown" : `${(100 * n).toFixed(1)}%`;
      await showReport(ctx, "Session diagnostics", [
        "Session diagnostics · all retained entries",
        `Responses       ${count(facts.assistantAttempts)} attempts · ${count(facts.assistantFailures)} failed · ${count(facts.cancellations)} cancelled`,
        `Tools           ${count(facts.toolCalls)} calls · ${count(facts.toolResults)} results · ${count(facts.toolFailures)} failed`,
        `Failure rates   ${rate(facts.assistantErrorRate)} responses · ${rate(facts.toolErrorRate)} tools`,
        `Summary calls   ${count(facts.summaryCalls)}`,
        facts.totalsComplete ? "Token coverage  complete" : "Token coverage  partial totals · some token fields unavailable",
        "", "Recorded token traffic",
        `Input           ${count(facts.input)}`,
        `Output          ${count(facts.output)}`,
        `Cache read      ${count(facts.cacheRead)}`,
        `Cache write     ${count(facts.cacheWrite)}`,
        "", "Coverage",
        facts.totalsComplete ? "All token fields recorded." : `Partial totals · ${count(facts.missingUsage)} response or summary record(s) without usage; unavailable fields are listed below.`,
        ...Object.entries(facts.missingUsageFields).filter(([, n]) => n > 0).map(([field, n]) => `${field}: unavailable in ${count(n)} record(s)`),
        facts.scope, facts.notes,
      ]);
    },
  });
  pi.registerCommand("sys-prompt", {
    description:
      "Show this session's captured opening system prompt in a separate window.",
    handler: popupHandler("sys-prompt", "Session system prompt", "System prompt", (ctx) => {
      const snapshot = sysPrompt.read(ctx);
      if (snapshot) return sysPromptHtml(snapshot);
      ctx.ui?.notify?.(
        "No system prompt captured yet — it is recorded when this session's first agent run starts.",
        "info",
      );
      return undefined;
    }),
  });
  pi.registerCommand("used", {
    description:
      "Open expandable session details for models, tools, skills, child agents and Harness activity.",
    handler: popupHandler("used", "What this session used", "Detailed session usage", (ctx) => {
      // Full retained history plus the live telemetry segment, like the TUI footer and
      // /cost: branch-only reads undercount after forks and skew from the live numbers.
      const entries = required("Session usage is unavailable", () =>
        ctx.sessionManager.getAccountingEntries?.() ?? ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? []);
      const summary = buildUsedSummary(entries, {
        provider: ctx?.model?.provider,
        id: ctx?.model?.id,
        thinking: ctx?.thinkingLevel,
      }, helperUsageView(ctx.sessionManager.getSessionId()), liveMetrics(ctx));
      if (ctx.sessionManager.isAccountingIncomplete?.()) {
        summary.session.cost = "$?";
        summary.session.costUnknown = true;
      }
      return usedSummaryHtml(summary);
    }),
  });
  pi.registerCommand("errors", {
    description:
      "Open a detailed JSON list of this session's errors (payloads, modules, causes) with a copy button.",
    handler: popupHandler("errors", "Session errors", "Detailed session errors", (ctx) => {
      // Full retained history like the TUI footer: branch-only reads miss failures
      // outside the current branch.
      const entries = required("Session errors are unavailable", () =>
        ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? []);
      const list = Array.isArray(entries) ? entries : [];
      const ledgerTasks = optional(() => reduceChildEvents(projectTranscriptChildren(list)).tasks);
      const owners = optional(() => toolOwners(pi.getAllTools?.()));
      return errorsHtml(collectSessionErrors(list, { ledgerTasks, live: liveMetrics(ctx), toolOwners: owners }));
    }),
  });
  pi.registerCommand("commands", {
    description: "List all registered slash commands in a separate window.",
    handler: popupHandler("commands", "Slash commands", "Command list", () => {
      const registered = required("Command registry is unavailable", () =>
        typeof pi.getCommands === "function" ? pi.getCommands() : undefined);
      if (!Array.isArray(registered)) throw new Error("Command registry is unavailable.");
      return commandsHtml(
        registered.map((command: any) => ({
          name: String(command?.name ?? ""),
          description: typeof command?.description === "string" ? command.description : "",
          source: typeof command?.source === "string" ? command.source : "",
          hidden: command?.hidden === true,
        })),
      );
    }),
  });
  const views: Record<string, (ctx: any) => unknown> = {
    context: signals.facts,
    runtime: (ctx) => runtimeFacts(pi, ctx),
    failures: recentFailures,
    efficiency: contextEfficiency,
    messages: sessionMessages,
    children: sessionChildren,
    skills: sessionSkills,
    recent: (ctx) => {
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      const rows = inspectRecentWorkState(branch, ctx?.cwd ?? process.cwd());
      return { view: "recent", count: rows.length, rows, summary: formatRecentWorkState(rows) };
    },
    report: (ctx) => sessionReport(pi, ctx),
    shadow: () => shadowReport(),
  };
  pi.registerTool({
    name: "session_self",
    label: "Session self",
    description:
      "Current session diagnostics by view: context (window occupancy, compaction threshold, output and safety headroom), failures (grouped tool/model/child/workflow evidence with recovery clues), efficiency (largest returned text and exact repeated request/result pairs; use it after repeated inspection or large output to pick focused tools and reuse evidence), runtime (live cwd, model, active tools, background-handle owners), messages (this session's user messages, bounded), children (per-child and per-run status, model, tokens, cache, cost, turns), skills (suggested, read and partial skill use plus capability call counts), recent (zero-cost recent tool calls with live file-staleness flags and next read offset hints), report (full bounded report), shadow (control-plane shadow rollup, observation only). Runtime facts do not authorize new work.",
    parameters: Type.Object({
      view: Type.Optional(
        StringEnum([
          "session",
          "context",
          "runtime",
          "failures",
          "efficiency",
          "messages",
          "children",
          "skills",
          "recent",
          "report",
          "shadow",
        ]),
      ),
    }),
    async execute(_id: any, p: any, _s: any, _u: any, ctx: any) {
      const details = (Object.hasOwn(views, p.view) ? views[p.view] : self)(ctx);
      return {
        content: [{ type: "text", text: JSON.stringify(details) }],
        details,
      };
    },
  });
}
