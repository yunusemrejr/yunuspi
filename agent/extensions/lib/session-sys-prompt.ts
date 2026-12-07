/** The session's opening system prompt: read from wire payloads, kept for /sys-prompt. */
import fs from "node:fs";
import path from "node:path";
import { pruneStaleFiles, sanitizeFileSegment, sessionIdOf, sysPromptDir } from "./session-popup-files.ts";

export type SysSnapshot = {
  at: string;
  model?: string;
  system: string;
  truncated: boolean;
  tools: string[];
  toolCount: number;
};

const SYS_SYSTEM_CAP = 262144;

/** Text from a provider content value: a bare string or an array of text
 * parts (Anthropic, OpenAI and Responses shapes). Anything else yields "". */
function providerContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) parts.push(part);
    } else if (part && typeof part === "object" && typeof (part as any).text === "string") {
      if ((part as any).text) parts.push((part as any).text);
    }
  }
  return parts.join("\n");
}

/** System/developer-role text from a provider message list (OpenAI
 * completions `messages`, Responses `input`). Every other role is skipped —
 * user content stays out of the snapshot. */
function systemRoleText(list: unknown): string {
  if (!Array.isArray(list)) return "";
  const texts: string[] = [];
  for (const message of list) {
    if (!message || typeof message !== "object") continue;
    const role = (message as any).role;
    if (role !== "system" && role !== "developer") continue;
    const text = providerContentText((message as any).content);
    if (text) texts.push(text);
  }
  return texts.join("\n\n");
}

/** Tool names from a wire tool list, expanding Google's nested
 * functionDeclarations wrapper. Returns display names plus the true count. */
function wireToolNames(rawTools: unknown[]): { tools: string[]; toolCount: number } {
  const tools: string[] = [];
  let toolCount = 0;
  const push = (tool: any): void => {
    if (!tool || typeof tool !== "object") return;
    const nested = tool.functionDeclarations ?? tool.function_declarations;
    if (Array.isArray(nested)) {
      for (const entry of nested) push(entry);
      return;
    }
    toolCount++;
    if (tools.length < 300)
      tools.push(
        String(
          tool?.name ?? tool?.function?.name ?? tool?.functionDeclaration?.name ?? "?",
        ).slice(0, 160),
      );
  };
  for (const tool of rawTools) push(tool);
  return { tools, toolCount };
}

/** First-request envelope only: system text, model id and tool names. User,
 * assistant and tool content is never read — only top-level system fields
 * and system/developer-role messages. */
export function extractSysSnapshot(payload: unknown): SysSnapshot | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  let system: string | undefined;
  if (typeof record.system === "string") system = record.system;
  else if (typeof record.systemPrompt === "string") system = record.systemPrompt;
  else if (typeof record.instructions === "string") system = record.instructions;
  else if (typeof record.systemInstruction === "string") system = record.systemInstruction;
  else if (Array.isArray(record.system)) {
    // Anthropic-style [{ type: "text", text }]: prefer readable text over JSON.
    system = providerContentText(record.system) || undefined;
    if (!system) {
      try {
        system = JSON.stringify(record.system).slice(0, SYS_SYSTEM_CAP) || undefined;
      } catch {
        system = undefined;
      }
    }
  }
  // OpenAI-compatible chat payloads (OpenAI, DeepSeek, OpenRouter, ...) carry
  // the system prompt as a system/developer message, not a top-level field.
  if (!system) system = systemRoleText(record.messages) || undefined;
  // Responses APIs carry the same list as `input`.
  if (!system) system = systemRoleText(record.input) || undefined;
  // Google nests the instruction inside config.
  if (!system) {
    const config = record.config as Record<string, unknown> | undefined;
    if (config && typeof config === "object") {
      if (typeof config.systemInstruction === "string") system = config.systemInstruction;
      else if (config.systemInstruction && typeof config.systemInstruction === "object")
        system = providerContentText((config.systemInstruction as any).parts) || undefined;
    }
  }
  if (!system) return undefined;
  const truncated = system.length > SYS_SYSTEM_CAP;
  if (truncated) system = `${system.slice(0, SYS_SYSTEM_CAP)}\n[…truncated; ${system.length} characters total]`;
  const configTools = (record.config as any)?.tools;
  const rawTools = Array.isArray(record.tools)
    ? record.tools
    : Array.isArray(record.functions)
      ? record.functions
      : Array.isArray(configTools)
        ? configTools
        : [];
  const { tools, toolCount } = wireToolNames(rawTools);
  const model = typeof record.model === "string" ? record.model.slice(0, 200) : undefined;
  return { at: new Date().toISOString(), model, system, truncated, tools, toolCount };
}

/** First-request snapshots, in memory plus one runtime file per session so
 * /sys-prompt survives a reload. Runtime state, never exported. */
export function createSysPromptStore(pi: any) {
  const snapshots = new Map<string, SysSnapshot>();
  const checkedDisk = new Set<string>();
  // Snapshots taken from the assembled prompt at before_agent_start are provisional:
  // the first parseable provider envelope upgrades them to wire truth.
  const provisional = new Set<string>();
  const snapshotFile = (sid: string) => path.join(sysPromptDir(), `${sanitizeFileSegment(sid)}.json`);
  const activeTools = (): unknown[] => {
    try {
      const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
      return Array.isArray(active) ? active : [];
    } catch {
      return []; // The snapshot stands without a tool list.
    }
  };
  const toolNames = (tools: unknown[]) => tools.map((tool) => String(tool).slice(0, 160)).slice(0, 300);

  const read = (ctx: any): SysSnapshot | undefined => {
    const sid = sessionIdOf(ctx);
    if (!sid) return undefined;
    const live = snapshots.get(sid);
    if (live) return live;
    if (checkedDisk.has(sid)) return undefined;
    checkedDisk.add(sid);
    try {
      const raw = JSON.parse(fs.readFileSync(snapshotFile(sid), "utf8"));
      if (raw && typeof raw.system === "string" && raw.system) {
        const snapshot: SysSnapshot = {
          at: typeof raw.at === "string" ? raw.at : "",
          model: typeof raw.model === "string" ? raw.model : undefined,
          system: raw.system.slice(0, SYS_SYSTEM_CAP + 256),
          truncated: raw.truncated === true,
          tools: Array.isArray(raw.tools) ? raw.tools.filter((tool: unknown) => typeof tool === "string").slice(0, 300) : [],
          toolCount: Number.isSafeInteger(raw.toolCount) ? raw.toolCount : 0,
        };
        snapshots.set(sid, snapshot);
        return snapshot;
      }
    } catch {
      // No usable snapshot on disk.
    }
    return undefined;
  };

  const store = (sid: string, snapshot: SysSnapshot): void => {
    snapshots.set(sid, snapshot);
    checkedDisk.add(sid);
    try {
      fs.mkdirSync(sysPromptDir(), { recursive: true, mode: 0o700 });
      fs.writeFileSync(snapshotFile(sid), JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600 });
      pruneStaleFiles(sysPromptDir(), 30 * 24 * 3600_000, `${sanitizeFileSegment(sid)}.json`);
    } catch {
      // The memory snapshot still serves this session.
    }
  };

  const captureWire = (payload: unknown, ctx: any): void => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;
    const sid = sessionIdOf(ctx);
    if (!sid) return;
    if (snapshots.has(sid) && !provisional.has(sid)) return;
    if (!snapshots.has(sid) && read(ctx)) return;
    const snapshot = extractSysSnapshot(payload);
    if (!snapshot) return;
    // Some wire payloads (e.g. Google) carry no model id; the request context identifies it.
    if (!snapshot.model && typeof ctx?.model?.id === "string" && ctx.model.id)
      snapshot.model = ctx.model.id.slice(0, 200);
    // Some envelopes omit the wire tool list; the live registry still names what was callable.
    if (!snapshot.toolCount) {
      const active = activeTools();
      if (active.length) {
        snapshot.tools = toolNames(active);
        snapshot.toolCount = active.length;
      }
    }
    store(sid, snapshot);
    provisional.delete(sid);
  };

  /** Failsafe from the assembled opening prompt: provider payload shapes drift,
   * and /sys-prompt must work for an envelope not understood yet. */
  const captureText = (systemText: unknown, ctx: any): void => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;
    if (typeof systemText !== "string" || !systemText) return;
    const sid = sessionIdOf(ctx);
    if (!sid || snapshots.has(sid) || read(ctx)) return;
    const truncated = systemText.length > SYS_SYSTEM_CAP;
    const tools = toolNames(activeTools());
    store(sid, {
      at: new Date().toISOString(),
      model: typeof ctx?.model?.id === "string" ? ctx.model.id.slice(0, 200) : undefined,
      system: truncated ? `${systemText.slice(0, SYS_SYSTEM_CAP)}\n[…truncated; ${systemText.length} characters total]` : systemText,
      truncated,
      tools,
      toolCount: tools.length,
    });
    provisional.add(sid);
  };

  return { read, captureWire, captureText };
}
