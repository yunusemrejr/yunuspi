import { defaultCompletionTrigger, serviceNotificationOnly, taskTriggersCompletion } from "./core/service-policy.ts";
import * as path from "node:path";
import { showRpcReport } from "../../lib/rpc-report.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
  ThemeColor,
  ToolRenderResultOptions,
} from "@yunuspi/coding-agent";
import { formatSize } from "@yunuspi/coding-agent";
import { Text, type KeyId } from "@yunuspi/tui";
import { Type, type Static } from "typebox";
import {
  DEFAULT_LOG_BYTES,
  MAX_LOG_BYTES,
  deriveCompletionDeliveryGuidance,
  deriveTaskNameFromCommand,
  formatDuration,
  formatSnapshotList,
  normalizeMaxBytes,
  normalizeTaskName,
  parseBgCommandArgs,
  taskDisplayName,
  truncateChars,
  type BgKillDetails,
  type BgLogsDetails,
  type BgRunDetails,
  type BgStatusDetails,
  type BgTask,
  type BgTaskSnapshot,
  type StartTaskOptions,
} from "./core/common.js";
import {
  readPackageInfo,
} from "./core/update-check.js";
import { BackgroundTaskRegistry, MAX_TASK_TIMEOUT_SECONDS } from "./core/registry.js";
import { backgroundCostRoute, recoverBackgroundCost } from "./core/bg-cost.ts";
import { registerContinuationSource } from "../../lib/continuation-notice.ts";
import {
  BG_TERMINAL_CHANNEL,
  installBackgroundTaskExtensionApi,
  type BackgroundTaskExtensionService,
} from "./core/extension-api.js";
import {
  registerBackgroundWorkProvider,
  type BackgroundWorkProvider,
} from "../../pi-subagents/src/api/background-work.ts";
import { resolveCurrentSessionId } from "../../pi-subagents/src/shared/session-identity.ts";
import {
  BackgroundTasksManager,
  type BackgroundTaskForUi,
  type TaskManagerResult,
} from "./ui/background-tasks-manager.js";
/**
 * Project-local Pi background task manager.
 *
 * Scope:
 * - Explicit background shell jobs only: /bg and bg_run spawn commands directly.
 * - This registry is authoritative for explicit background jobs; managed-bash's
 *   `process` tool owns only bounded internal wait_for/render helper captures.
 * - No Ctrl+B support for backgrounding an already-running built-in bash tool.
 * - No detached/restart reattachment: live child processes belong to this Pi
 *   extension runtime and are killed on session shutdown/reload.
 */

const STATUS_INTERVAL_MS = 1000;
const COMMAND_PREVIEW_CHARS = 90;
const COMMAND_HEAD_CHARS = 60;

const packageInfo = readPackageInfo(
  new URL("../package.json", import.meta.url),
  (error) => {
    console.error(
      `[background-tasks] failed to read package version: ${error.message}`,
    );
  },
);
const PACKAGE_VERSION = packageInfo.version;
const LIGHT_BLUE_BG = "\x1b[48;2;183;223;255m";
const LIGHT_BLUE_FG = "\x1b[38;2;11;70;110m";
const ANSI_RESET = "\x1b[0m";

function lightBlue(value: string): string {
  return `${LIGHT_BLUE_BG}${LIGHT_BLUE_FG}${value}${ANSI_RESET}`;
}

function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

interface TextToolResult {
  content?: ReadonlyArray<{ type: string; text?: string }>;
}

interface BgToolArgumentRecord {
  readonly command?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly isAgent?: unknown;
  readonly timeoutSeconds?: unknown;
  readonly service?: unknown;
  readonly notifyOnCompletion?: unknown;
  readonly triggerOnCompletion?: unknown;
}

/** One line naming a task this session already has running, so a second heavy
 * command is a decision and not an accident. Information only: nothing blocks. */
export function runningTaskNote(running: ReadonlyArray<Pick<BgTask, "command" | "startTime">>, now: number): string {
  const [oldest] = [...running].sort((a, b) => a.startTime - b.startTime);
  if (!oldest) return "";
  const more = running.length > 1 ? ` (+${String(running.length - 1)} more)` : "";
  return `Still running from this session: ${JSON.stringify(truncateChars(oldest.command, COMMAND_HEAD_CHARS))}, ${formatDuration(now - oldest.startTime)} so far${more}.`;
}

function optionalTrimmed(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const BgRunParams = Type.Object({
  name: Type.String({
    description:
      "2 to 6 words, not the raw command.",
  }),
  command: Type.String({
    description: "Shell command to run.",
  }),
  isAgent: Type.Boolean({
    description:
      "true only for an LLM agent process (such as pi -p ...); false for everything else.",
  }),
  description: Type.Optional(Type.String()),
  timeoutSeconds: Type.Optional(
    Type.Number({
      exclusiveMinimum: 0,
      maximum: MAX_TASK_TIMEOUT_SECONDS,
      description: "Expiry kills the task and marks it failed.",
    }),
  ),
  service: Type.Optional(
    Type.Boolean({
      description:
        "Long-lived server or watcher: its exit never wakes the agent. Common dev servers are detected.",
    }),
  ),
  notifyOnCompletion: Type.Optional(
    Type.Boolean({
      description:
        "Default true.",
    }),
  ),
  triggerOnCompletion: Type.Optional(
    Type.Boolean({
      description:
        "Start an agent turn when it ends. Default true for finite work, false for services. Requires notifyOnCompletion.",
    }),
  ),
});

const BgStatusParams = Type.Object({
  taskId: Type.Optional(
    Type.String({
      description:
        "Task ID or unambiguous prefix; omit for all running and recent tasks.",
    }),
  ),
});

const BgLogsParams = Type.Object({
  taskId: Type.String({ description: "Task ID, prefix or name." }),
  maxBytes: Type.Optional(
    Type.Number({
      description: `Default ${formatSize(DEFAULT_LOG_BYTES)}.`,
    }),
  ),
  tail: Type.Optional(
    Type.Boolean({
      description:
        "true (default) reads the end, false the start.",
    }),
  ),
});

const BgKillParams = Type.Object({
  taskId: Type.String({ description: "Task ID, prefix or name." }),
});

type BgRunParamsValue = Static<typeof BgRunParams>;

/** A command that starts an LLM agent CLI. Only these make an omitted isAgent
 * ambiguous; scripts, tests, servers and builds are never agent processes. */
const AGENT_CLI = /(?:^|[\s;&|(])(?:claude|codex|gemini|opencode|aider|goose|amp|qwen|crush|droid|cursor-agent|copilot|pi|yunuspi)(?=\s|$)/;
/** Normalize model-authored bg_run arguments before schema validation. A
 * declared service is a server or watcher, never an LLM process, and neither
 * is a command that does not launch an agent CLI, so an omitted isAgent is
 * unambiguous for both (measured: four rejected calls in four days for
 * ordinary server starts). A command that launches an agent CLI still fails
 * with the declared contract. `service` must survive preparation: execute owns
 * the UI-only completion policy for services the model declared explicitly. */
export function prepareBgRunArguments(args: unknown): BgRunParamsValue {
  if (!args || typeof args !== "object")
    throw new Error("bg_run arguments must be an object");
  const input = args as BgToolArgumentRecord;
  if (typeof input.command !== "string")
    throw new Error("bg_run requires command string");
  const isAgent = typeof input.isAgent === "boolean" ? input.isAgent : input.service === true || !AGENT_CLI.test(input.command) ? false : undefined;
  if (isAgent === undefined) {
    throw new Error(
      "bg_run requires isAgent boolean for a command that launches an agent CLI. Set true for LLM/agent tasks; set false for scripts, tests, servers, sleeps, and ordinary shell commands.",
    );
  }
  const prepared: BgRunParamsValue = {
    command: input.command,
    name:
      normalizeTaskName(input.name) ??
      normalizeTaskName(input.description) ??
      deriveTaskNameFromCommand(input.command),
    isAgent,
  };
  if (typeof input.description === "string")
    prepared.description = input.description;
  if (typeof input.timeoutSeconds === "number")
    prepared.timeoutSeconds = input.timeoutSeconds;
  if (typeof input.service === "boolean")
    prepared.service = input.service;
  if (typeof input.notifyOnCompletion === "boolean")
    prepared.notifyOnCompletion = input.notifyOnCompletion;
  if (typeof input.triggerOnCompletion === "boolean")
    prepared.triggerOnCompletion = input.triggerOnCompletion;
  return prepared;
}

function renderPlainResult(
  result: TextToolResult,
  options: ToolRenderResultOptions,
  theme: Theme,
) {
  void options;
  void theme;
  const text =
    result.content
      ?.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
      .join("\n") ?? "";
  return new Text(text, 0, 0);
}

import { createCompletionNotifier } from './core/completion-wake.ts';

export default function backgroundTasksExtension(pi: ExtensionAPI): void {
  const seenTaskIds = new Set<string>();
  let currentCtx: ExtensionContext | undefined;
  let billingCtx: ExtensionContext | undefined;
  let dockOpen = false;
  let statusInterval: NodeJS.Timeout | undefined;
  let disposeContinuationNotice: (() => void) | undefined;

  const completionNotifier = createCompletionNotifier(pi, () => currentCtx);
  const registry = new BackgroundTaskRegistry({
    onChange: () => {
      updateUi();
    },
    sendCompletionNotification: completionNotifier,
    publishTerminal: (task) => {
      eventService.publishTerminal(task);
    },
    recordBilling: (task, terminal) => {
      if (!task.ownerSessionId || billingCtx?.sessionManager.getSessionId() !== task.ownerSessionId) return;
      pi.appendEntry("auxiliary-model-usage-v1", {
        ...backgroundCostRoute, id: task.id,
        status: terminal ? task.status === "completed" ? "completed" : task.status === "killed" ? "cancelled" : "failed" : "pending",
        ...(!terminal ? { metadataRef: path.relative(task.cwd, task.metadataAbsPath).split(path.sep).join("/") } : {}),
        ...(terminal && task.costEvidence ? { usage: { costDetails: task.costEvidence } } : {}),
      });
    },
  });
  // Host-operation safety names these when it blocks kill/pkill, so the
  // agent stops its own servers with bg_kill instead of hunting PIDs.
  (globalThis as any)[Symbol.for("yunus-pi.bg-owned-tasks.v1")] = () =>
    registry.allTasks().filter((task) => task.status === "running" && !task.isAgent)
      .map((task) => ({ id: task.id, name: task.name, pid: task.pid, port: task.port }));
  const eventService: BackgroundTaskExtensionService =
    installBackgroundTaskExtensionApi({
      events: pi.events,
      registry,
      getContext: () => currentCtx,
      isShuttingDown: () => registry.isShuttingDown(),
    });

  // Finite tasks are waitable by request. Headless tasks opt out of automatic
  // draining so a child's build does not silently prolong the parent turn.
  let unregisterBackgroundWork: (() => void) | undefined;
  // The session key is fixed at registration: a failed UI update clears currentCtx.
  const backgroundWorkProvider = (sessionKey: string, ownerSessionId: string, hasUI: boolean): BackgroundWorkProvider => ({
    name: "bg_run",
    wakeChannels: [BG_TERMINAL_CHANNEL],
    listActiveWork(context) {
      if (!context || context.sessionId !== sessionKey || (!hasUI && context.purpose !== "explicit")) return [];
      return registry
        .allTasks()
        .filter((task) => task.ownerSessionId === ownerSessionId && task.status === "running" && task.service !== true)
        .map((task) => ({ id: task.id, sessionId: sessionKey }));
    },
    lookupTerminalWork({ id, sessionId }) {
      if (sessionId !== sessionKey) return undefined;
      const task = registry.getTask(id);
      if (!task || task.ownerSessionId !== ownerSessionId || task.status === "running" || task.service === true) return undefined;
      return { id, sessionId, status: task.status, ...(typeof task.exitCode === "number" ? { exitCode: task.exitCode } : {}) };
    },
  });

  const registerContinuationNotice = (ctx: ExtensionContext): void => {
    disposeContinuationNotice?.();
    disposeContinuationNotice = registerContinuationSource({
      session: ctx.sessionManager,
      name: "background tasks",
      pending: () =>
        registry
          .allTasks()
          .filter((task) => task.status === "running" && taskTriggersCompletion(task))
          .map((task) => `${task.name || task.id} (${task.id}) will automatically resume this session when it finishes`),
    });
  };

  function unseenFinishedTasks(): BgTask[] {
    return registry
      .allTasks()
      .filter((task) => task.status !== "running" && !seenTaskIds.has(task.id));
  }

  function clearFinishedNotices(ctx = currentCtx): number {
    const unseen = unseenFinishedTasks();
    for (const task of unseen) seenTaskIds.add(task.id);
    updateUi(ctx);
    return unseen.length;
  }

  function notifyClearFinishedNotices(ctx: ExtensionContext): void {
    currentCtx = ctx;
    const cleared = clearFinishedNotices(ctx);
    if (!ctx.hasUI) return;
    ctx.ui.notify(
      cleared > 0
        ? `Cleared ${String(cleared)} finished background task notice${cleared === 1 ? "" : "s"}.`
        : "No finished background task notices to clear.",
      cleared > 0 ? "info" : "warning",
    );
  }

  // The once-a-second tick sends the status line only when it changed: over RPC
  // every send is a message the desktop has to process, and an idle session
  // was sending two a second.
  let shownStatus: string | undefined | null = null;
  function showStatus(ctx: NonNullable<typeof currentCtx>, label: string | undefined): void {
    if (label === shownStatus) return;
    shownStatus = label;
    ctx.ui.setWidget("background-tasks", undefined);
    ctx.ui.setStatus("background-tasks", label);
  }

  function updateUi(ctx = currentCtx): void {
    if (registry.isShuttingDown() || !ctx) return;
    try {
      if (!ctx.hasUI) return;
      const allTasks = registry.allTasks();
      const running = allTasks.filter((task) => task.status === "running");
      const unseenFailed = allTasks.filter(
        (task) => task.status === "failed" && !seenTaskIds.has(task.id),
      );
      const unseenStopped = allTasks.filter(
        (task) => task.status === "killed" && !seenTaskIds.has(task.id),
      );
      const unseenDone = allTasks.filter(
        (task) => task.status === "completed" && !seenTaskIds.has(task.id),
      );
      const unseenFinishedCount =
        unseenFailed.length + unseenStopped.length + unseenDone.length;
      const updateSegment = "";
      if (running.length === 0 && unseenFinishedCount === 0) {
        showStatus(ctx, updateSegment ? lightBlue(` bg ${updateSegment} `) : undefined);
        return;
      }

      const parts: string[] = [];
      if (running.length > 0) parts.push(`${String(running.length)} running`);
      if (unseenFailed.length > 0)
        parts.push(`${String(unseenFailed.length)} failed`);
      if (unseenStopped.length > 0)
        parts.push(`${String(unseenStopped.length)} stopped`);
      if (unseenDone.length > 0)
        parts.push(`${String(unseenDone.length)} done`);
      const entryHint = dockOpen
        ? "focused"
        : `${ctx.mode === "rpc" ? "/tasks" : "Shift↓"}${unseenFinishedCount > 0 ? " · /bg-clear" : ""}`;
      const segments = [...parts, entryHint];
      if (updateSegment) segments.push(updateSegment);
      const label = ` bg ${segments.join(" · ")} `;
      showStatus(ctx, lightBlue(label));
    } catch (error) {
      console.error(
        `[background-tasks] UI update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      currentCtx = undefined;
    }
  }

  async function startTask(
    ctx: ExtensionContext,
    command: string,
    options: StartTaskOptions = {},
  ): Promise<BgTask> {
    currentCtx = ctx;
    billingCtx = ctx;
    return registry.startTask({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), modelRegistry: ctx.modelRegistry, model: ctx.model }, command, options);
  }

  async function openTaskManager(
    ctx: ExtensionCommandContext | ExtensionContext,
    initialTaskId?: string,
  ): Promise<void> {
    currentCtx = ctx;
    if (ctx.mode === "rpc") {
      try {
        const sessionId = ctx.sessionManager.getSessionId();
        const runtime = await registry.ensureRuntimeDir(ctx);
        const owned = () => registry.allTasks().filter(task => path.dirname(task.outputAbsPath) === runtime.abs);
        const tasks = owned();
        if (tasks.length === 0) { showRpcReport(pi, "Background tasks", ["No background tasks in this session."]); return; }
        const choices = new Map(tasks.map(task => [`${taskDisplayName(task)} · ${task.status} (${task.id})`, task]));
        const selected = initialTaskId ? registry.resolveTask(initialTaskId)
          : choices.get(await ctx.ui.select("Background tasks", [...choices.keys()]) ?? "");
        if (!selected) return;
        if (ctx.sessionManager.getSessionId() !== sessionId) return;
        if (!owned().includes(selected)) throw new Error("This task belongs to another session.");
        const actions = ["Show output", "Show command and output path", ...(selected.status === "running" ? ["Stop task"] : ["Run again"])];
        const action = await ctx.ui.select(taskDisplayName(selected), actions);
        if (!action || !actions.includes(action)) return;
        if (ctx.sessionManager.getSessionId() !== sessionId) return;
        if (!owned().includes(selected) || registry.isShuttingDown()) return;
        if (action === "Stop task") {
          if (selected.status !== "running") throw new Error(`Task is already ${selected.status}.`);
          await registry.stopTask(selected, "user");
          showRpcReport(pi, "Background task stopped", [`${taskDisplayName(selected)} (${selected.id})`, `Output: ${selected.outputPath}`]);
        } else if (action === "Run again") {
          const rerun = await startTask(ctx, selected.command, { name: taskDisplayName(selected), isAgent: selected.isAgent,
            description: selected.description, timeoutSeconds: selected.timeoutSeconds, notifyOnCompletion: true, triggerOnCompletion: false });
          showRpcReport(pi, "Background task started", [`${taskDisplayName(rerun)} (${rerun.id})`, `Output: ${rerun.outputPath}`]);
        } else if (action === "Show command and output path") {
          showRpcReport(pi, taskDisplayName(selected), [`${selected.id} · ${selected.status}`, `Command: ${selected.command}`, `Output: ${selected.outputPath}`]);
        } else if (action === "Show output") {
          const logs = await registry.getTaskLogs(selected, DEFAULT_LOG_BYTES, true);
          showRpcReport(pi, taskDisplayName(selected), logs.text.split("\n"));
        } else return;
        seenTaskIds.add(selected.id);
      } catch (error) {
        ctx.ui.notify(`Background tasks: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally { updateUi(ctx); }
      return;
    }
    if (!ctx.hasUI) {
      ctx.ui.notify(
        "Background task manager requires an interactive Pi UI. Use /logs, or the bg_status/bg_logs tools in non-interactive mode.",
        "error",
      );
      return;
    }
    dockOpen = true;
    updateUi(ctx);
    try {
      await ctx.ui.custom<TaskManagerResult>(
        (tui, theme, _keybindings, done) => {
          const managerOptions = {
            getTasks: () => registry.allTasks(),
            stopTask: async (task: BackgroundTaskForUi) => {
              await registry.stopTask(registry.resolveTask(task.id), "user");
              updateUi(ctx);
            },
            stopAllRunning: async () => {
              const result = await registry.stopAllRunning("user");
              updateUi(ctx);
              return result;
            },
            rerunTask: async (task: BackgroundTaskForUi) => {
              const rerunOptions: StartTaskOptions = {
                name: taskDisplayName(task),
                isAgent: task.isAgent,
                notifyOnCompletion: true,
                triggerOnCompletion: false,
              };
              if (task.description !== undefined)
                rerunOptions.description = task.description;
              if (task.timeoutSeconds !== undefined)
                rerunOptions.timeoutSeconds = task.timeoutSeconds;
              const rerun = await startTask(ctx, task.command, rerunOptions);
              updateUi(ctx);
              return rerun;
            },
            showOutputPath: (task: BackgroundTaskForUi) => {
              ctx.ui.notify(
                `Output path for ${taskDisplayName(task)} (${task.id}):\n${task.outputPath}`,
                "info",
              );
            },
            markSeen: (taskId: string) => {
              seenTaskIds.add(taskId);
              updateUi(ctx);
            },
            markFinishedSeen: (taskIds: string[]) => {
              for (const taskId of taskIds) seenTaskIds.add(taskId);
              updateUi(ctx);
            },
            isSeen: (taskId: string) => seenTaskIds.has(taskId),
          };
          if (initialTaskId)
            return new BackgroundTasksManager(tui, theme, done, {
              ...managerOptions,
              initialTaskId,
            });
          return new BackgroundTasksManager(tui, theme, done, managerOptions);
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "bottom-center",
            width: "96%",
            minWidth: 64,
            maxHeight: "60%",
            margin: { bottom: 1, left: 1, right: 1 },
          },
        },
      );
    } finally {
      dockOpen = false;
      updateUi(ctx);
    }
  }

  pi.registerMessageRenderer<BgTaskSnapshot>(
    "background-task-notification",
    (message, _options, theme) => {
      const task = message.details;
      const status = task?.status ?? "completed";
      const color: ThemeColor =
        status === "completed"
          ? "success"
          : status === "failed"
            ? "error"
            : status === "killed"
              ? "warning"
              : "accent";
      const id = task?.id ?? "background task";
      const name = task ? taskDisplayName(task) : "Background task";
      const output = task?.outputPath
        ? `\n${theme.fg("dim", `Output: ${task.outputPath}`)}`
        : "";
      const error = task?.error ? `\n${theme.fg("error", task.error)}` : "";
      return new Text(
        `${theme.fg(color, `[bg ${status}]`)} ${theme.fg("accent", name)} ${theme.fg("dim", `(${id})`)}${output}${error}`,
        0,
        0,
      );
    },
  );

  pi.on("session_start", async (_event, ctx) => {
    registry.setShuttingDown(false);
    currentCtx = ctx;
    billingCtx = ctx;
    unregisterBackgroundWork?.();
    unregisterBackgroundWork = undefined;
    try {
      unregisterBackgroundWork = registerBackgroundWorkProvider(backgroundWorkProvider(
        resolveCurrentSessionId(ctx.sessionManager), ctx.sessionManager.getSessionId(), ctx.hasUI,
      ));
    } catch { /* without a session identity bg_wait cannot scope this work; bg_status still reports it */ }
    registerContinuationNotice(ctx);
    await registry.ensureRuntimeDir(ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    void recoverBackgroundCost(ctx.sessionManager.getEntries?.() ?? [], ctx.cwd, sessionId).then(receipts => {
      if (billingCtx?.sessionManager !== ctx.sessionManager || ctx.sessionManager.getSessionId() !== sessionId) return;
      for (const receipt of receipts) pi.appendEntry("auxiliary-model-usage-v1", receipt);
    }).catch(() => { /* Preserve pending evidence when recovery cannot read task metadata. */ });
    shownStatus = null;
    updateUi(ctx);
    if (statusInterval) clearInterval(statusInterval);
    statusInterval = setInterval(() => {
      updateUi();
    }, STATUS_INTERVAL_MS);
    statusInterval.unref?.();
  });

  pi.on("session_abort", async (_event, ctx) => {
    const result = await registry.stopAllRunning("user", undefined, ctx.sessionManager.getSessionId());
    if (result.failures.length) throw new Error(`Failed to stop background tasks: ${result.failures.join("; ")}`);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const previousBillingCtx = billingCtx;
    registry.setShuttingDown(true);
    unregisterBackgroundWork?.();
    unregisterBackgroundWork = undefined;
    currentCtx = undefined;
    disposeContinuationNotice?.();
    disposeContinuationNotice = undefined;
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = undefined;
    }
    try {
      const running = registry
        .allTasks()
        .filter((task) => task.status === "running");
      if (running.length === 0) return;

      const failures: string[] = [];
      await Promise.all(
        running.map(async (task) => {
          try {
            await registry.stopTask(
              task,
              "shutdown",
              "Killed during Pi session shutdown/reload",
            );
          } catch (error) {
            const message = `${task.id}: ${error instanceof Error ? error.message : String(error)}`;
            failures.push(message);
            console.error(
              `[background-tasks] shutdown cleanup failed for ${message}`,
            );
          }
        }),
      );
      if (failures.length > 0 && ctx.hasUI) {
        ctx.ui.notify(
          `Background task cleanup failed:\n${failures.join("\n")}`,
          "error",
        );
      }
    } finally {
      if (billingCtx === previousBillingCtx) billingCtx = undefined;
      eventService.close();
    }
  });

  pi.registerCommand("bg", {
    description:
      'Start a shell command as a tracked background task: /bg [--agent] [--name "Task name"] <command>',
    handler: async (args, ctx) => {
      try {
        const parsed = parseBgCommandArgs(args);
        const taskOptions: StartTaskOptions = {
          isAgent: parsed.isAgent,
          notifyOnCompletion: true,
          triggerOnCompletion: false,
        };
        if (parsed.name !== undefined) taskOptions.name = parsed.name;
        const task = await startTask(ctx, parsed.command, taskOptions);
        ctx.ui.notify(
          `Started ${taskDisplayName(task)} (${task.id})\nOutput: ${task.outputPath}\nCommand: ${task.command}`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(
          `Background task failed to start: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("tasks", {
    description: "Open the Claude-like background task manager UI",
    handler: async (args, ctx) => {
      const taskId = optionalTrimmed(args);
      await openTaskManager(ctx, taskId);
    },
  });

  pi.registerCommand("bg-clear", {
    description: "Clear finished background task footer notices",
    handler: (_args, ctx) => {
      notifyClearFinishedNotices(ctx);
      return Promise.resolve();
    },
  });

  pi.registerShortcut("shift+down" satisfies KeyId, {
    description: "Open focused background task footer dock",
    handler: async (ctx) => {
      await openTaskManager(ctx);
    },
  });

  pi.registerShortcut("ctrl+alt+c" satisfies KeyId, {
    description:
      "Clear finished background task footer notices (terminal-dependent fallback for /bg-clear)",
    handler: (ctx) => {
      notifyClearFinishedNotices(ctx);
    },
  });

  pi.registerCommand("logs", {
    description:
      "Show bounded output from a background task: /logs <id> [maxBytes]",
    getArgumentCompletions: (prefix) => {
      const matches = registry
        .allTasks()
        .filter((task) => task.id.startsWith(prefix.trim()))
        .slice(0, 20)
        .map((task) => ({
          value: task.id,
          label: `${task.id} ${taskDisplayName(task)}`,
          description: `${task.status} — ${truncateChars(task.command, 60)}`,
        }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      try {
        currentCtx = ctx;
        const [id, bytes] = args.trim().split(/\s+/, 2);
        const task = registry.resolveTask(id ?? "");
        const maxBytes = normalizeMaxBytes(Number(bytes), DEFAULT_LOG_BYTES);
        const logs = await registry.getTaskLogs(task, maxBytes, true);
        ctx.ui.notify(logs.text, "info");
      } catch (error) {
        ctx.ui.notify(
          `Background logs error: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("kill", {
    description: "Stop a running background task: /kill <id>",
    getArgumentCompletions: (prefix) => {
      const matches = registry
        .allTasks()
        .filter(
          (task) =>
            task.status === "running" && task.id.startsWith(prefix.trim()),
        )
        .slice(0, 20)
        .map((task) => ({
          value: task.id,
          label: `${task.id} ${taskDisplayName(task)}`,
          description: truncateChars(task.command, 70),
        }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      try {
        currentCtx = ctx;
        const task = registry.resolveTask(args.trim());
        await registry.stopTask(task, "user");
        ctx.ui.notify(
          `Killed ${taskDisplayName(task)} (${task.id}). Output: ${task.outputPath}`,
          "info",
        );
        updateUi(ctx);
      } catch (error) {
        ctx.ui.notify(
          `Background kill error: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerTool<typeof BgRunParams, BgRunDetails>({
    name: "bg_run",
    label: "Background Run",
    description: "Start a long-running shell command and return at once with a task ID and output path. Finite tasks can be waited on with bg_wait. Interactive sessions can receive a <background-task-notification>. Manage tasks with bg_status, bg_logs and bg_kill.",
    promptSnippet:
      "Start background work. Wait explicitly for a result needed in a headless turn.",
    promptGuidelines: [
      "Use bash for short commands and bg_run for long tests, builds and servers. Do other work while a task runs. Use bg_wait for a finite task when this turn needs its result.",
    ],
    parameters: BgRunParams,
    prepareArguments: prepareBgRunArguments,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (typeof params.isAgent !== "boolean") {
        throw new Error(
          "bg_run requires isAgent boolean. Set true only for LLM/agent tasks; set false for scripts, tests, servers, sleeps, and ordinary shell commands.",
        );
      }
      const taskOptions: StartTaskOptions = {
        toolCallId,
        signal,
        name: params.name,
        isAgent: params.isAgent,
        notifyOnCompletion: params.notifyOnCompletion ?? true,
        triggerOnCompletion: defaultCompletionTrigger(params.command, params.isAgent, params.triggerOnCompletion, params.service),
        triggerOnCompletionExplicit: params.triggerOnCompletion !== undefined,
        ...(params.service === true ? { service: true } : {}),
      };
      if (params.description !== undefined)
        taskOptions.description = params.description;
      if (params.timeoutSeconds !== undefined)
        taskOptions.timeoutSeconds = params.timeoutSeconds;
      const ownerSessionId = ctx.sessionManager.getSessionId();
      const alreadyRunning = registry.allTasks().filter((other) => other.ownerSessionId === ownerSessionId && other.status === "running" && other.service !== true);
      const task = await startTask(ctx, params.command, taskOptions);
      const runningNote = runningTaskNote(alreadyRunning, Date.now());
      const completionDelivery = serviceNotificationOnly(task)
        ? { text: `Persistent service${task.port ? ` on port ${String(task.port)}` : ""}: its exit is recorded in task status and the UI only; no agent turn will start. Continue without waiting for it; stop it with bg_kill ${JSON.stringify(taskDisplayName(task))} (never pkill/kill).` }
        : ctx.hasUI
          ? deriveCompletionDeliveryGuidance(task.notifyOnCompletion, taskTriggersCompletion(task))
          : { text: `If this turn needs the result and bg_wait is available, call bg_wait({ id: ${JSON.stringify(task.id)} }). Session shutdown stops unfinished tasks.` };
      return {
        content: textContent(
          `Started background task ${taskDisplayName(task)} (${task.id})\nStatus: ${task.status}\nPID: ${String(task.pid ?? "unknown")}\nOutput: ${task.outputPath}\n${runningNote ? `${runningNote}\n` : ""}${completionDelivery.text}`,
        ),
        details: { task: registry.snapshot(task) },
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("bg_run "))}${theme.fg("muted", truncateChars(taskDisplayName(args), COMMAND_PREVIEW_CHARS))}`,
        0,
        0,
      );
    },
    renderResult(result, _options, theme) {
      const { task } = result.details;
      return new Text(
        `${theme.fg("success", "✓ started")} ${theme.fg("accent", taskDisplayName(task))} ${theme.fg("dim", `(${task.id})`)}\n${theme.fg("dim", `Output: ${task.outputPath}`)}`,
        0,
        0,
      );
    },
  });

  pi.registerTool<typeof BgStatusParams, BgStatusDetails>({
    name: "bg_status",
    label: "Background Status",
    description:
      "Status of one bg_run task, or of every running and recent one. A look at this moment, not a way to wait.",
    promptSnippet:
      "Inspect point-in-time status for one or all background tasks; never poll it as a wait loop",
    parameters: BgStatusParams,
    execute(_toolCallId, params) {
      const selected = params.taskId
        ? [registry.resolveTask(params.taskId)]
        : registry.allTasks();
      const snapshots = selected.map((task) => registry.snapshot(task));
      return Promise.resolve({
        content: textContent(formatSnapshotList(snapshots)),
        details: { tasks: snapshots },
      });
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("bg_status"))}${args.taskId ? ` ${theme.fg("accent", args.taskId)}` : ""}`,
        0,
        0,
      );
    },
    renderResult: renderPlainResult,
  });

  pi.registerTool<typeof BgLogsParams, BgLogsDetails>({
    name: "bg_logs",
    label: "Background Logs",
    description: `Read the output of a bg_run task, capped at ${formatSize(MAX_LOG_BYTES)}; a cut read points to the full file. Not a way to wait.`,
    promptSnippet:
      "Read bounded task output when needed; never tail it repeatedly as a wait loop",
    parameters: BgLogsParams,
    async execute(_toolCallId, params) {
      const task = registry.resolveTask(params.taskId);
      const logs = await registry.getTaskLogs(
        task,
        normalizeMaxBytes(params.maxBytes),
        params.tail ?? true,
      );
      return {
        content: textContent(logs.text),
        details: logs.details,
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("bg_logs "))}${theme.fg("accent", args.taskId)}`,
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details;
      let text = `${theme.fg("accent", taskDisplayName(details.task))} ${theme.fg("dim", `(${details.task.id})`)} ${theme.fg("muted", details.tail ? "tail" : "head")} ${formatSize(details.bytesRead)}`;
      if (details.truncated) text += theme.fg("warning", " (truncated)");
      text += `\n${theme.fg("dim", `Full output: ${details.path}`)}`;
      if (expanded) {
        const output = result.content
          .map((content) =>
            content.type === "text" ? content.text : "[image content]",
          )
          .join("\n");
        text += `\n${theme.fg("toolOutput", output.split("\n").slice(0, 30).join("\n"))}`;
      }
      return new Text(text, 0, 0);
    },
  });

  pi.registerTool<typeof BgKillParams, BgKillDetails>({
    name: "bg_kill",
    label: "Background Kill",
    description:
      "Stop a running background task. An unknown task is an error; a finished one is reported as it ended.",
    promptSnippet: "Stop a running background task by ID",
    parameters: BgKillParams,
    async execute(_toolCallId, params) {
      const task = registry.resolveTask(params.taskId);
      if (task.status !== "running") {
        // The requested end state already holds; reporting it is not a failure.
        const message = `Background task ${taskDisplayName(task)} (${task.id}) already ${task.status}${typeof task.exitCode === "number" ? ` (exit ${task.exitCode})` : ""}; nothing to stop. Output: ${task.outputPath}`;
        return { content: textContent(message), details: { task: registry.snapshot(task), message } };
      }
      await registry.stopTask(task, "user");
      const message = `Killed background task ${taskDisplayName(task)} (${task.id}). Output: ${task.outputPath}`;
      return {
        content: textContent(message),
        details: { task: registry.snapshot(task), message },
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("bg_kill "))}${theme.fg("accent", args.taskId)}`,
        0,
        0,
      );
    },
    renderResult(result, _options, theme) {
      const { task } = result.details;
      const state = task.status === "killed" ? theme.fg("warning", "■ killed") : theme.fg("dim", `● already ${task.status}`);
      return new Text(
        `${state} ${theme.fg("accent", taskDisplayName(task))} ${theme.fg("dim", `(${task.id})`)}\n${theme.fg("dim", `Output: ${task.outputPath}`)}`,
        0,
        0,
      );
    },
  });
}
