/** Report popups: private runtime files, written atomically, opened in the browser. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@yunuspi/coding-agent";
import { popupDocument } from "./popup-theme.ts";
import { openExternal } from "./project-intelligence/viewer.mjs";
import { sessionObservability } from "./session-observability.ts";

export function renderPopupHtml(title: string, bodyHtml: string): string {
  return popupDocument(title, bodyHtml);
}

export function popupDir(): string {
  return path.join(path.dirname(getAgentDir()), "popups");
}

export function sysPromptDir(): string {
  return path.join(path.dirname(getAgentDir()), "sys-prompts");
}

export function sanitizeFileSegment(value: unknown): string {
  const clean = String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return clean || "session";
}

export function writePopupFile(dir: string, fileName: string, html: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, fileName);
  if (path.basename(fileName) !== fileName || fileName === "." || fileName === "..")
    throw new Error("Popup filename must be a single path segment");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, html, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return file;
}

/** Temporary popups must not accumulate; never removes the file just written. */
export function pruneStaleFiles(dir: string, ttlMs: number, keepBasename?: string): number {
  let removed = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - ttlMs;
  for (const name of names) {
    if (name === keepBasename) continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff && fs.lstatSync(full).isFile()) {
        fs.unlinkSync(full);
        removed++;
      }
    } catch {
      // Retention must never break the popup.
    }
  }
  return removed;
}

export function sessionIdOf(ctx: any): string {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? "";
  } catch {
    return "";
  }
}

async function openHtmlPopup(kind: string, title: string, bodyHtml: string, ctx: any): Promise<string> {
  const dir = popupDir();
  // Unique per invocation: reopening the command must open fresh numbers,
  // never a browser tab cached on the previous snapshot.
  const file = writePopupFile(dir, `${kind}-${sanitizeFileSegment(sessionIdOf(ctx) || "session")}-${Date.now().toString(36)}.html`, renderPopupHtml(title, bodyHtml));
  pruneStaleFiles(dir, 7 * 24 * 3600_000, path.basename(file));
  if (ctx.hasUI === false) return file;
  const error = await openExternal(pathToFileURL(file).href);
  if (error) throw new Error(`Could not open a browser window: ${error}. Open the popup manually: ${file}`);
  return file;
}

function reportCommandError(command: string, error: unknown, ctx: any) {
  const message = error instanceof Error ? error.message : String(error);
  try {
    sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.("hook.error", { hook: "command", owner: "session-signals.ts", isError: true });
  } catch { /* A diagnostic sink cannot hide the original failure. */ }
  try {
    ctx.ui?.notify?.(`/${command} failed: ${message.slice(0, 300)}`, "error");
  } catch {
    // Notification is best-effort.
  }
}

/** A command handler that shows `body` in a popup; undefined means there is nothing to show. */
export function popupHandler(command: string, title: string, noun: string, body: (ctx: any) => string | undefined) {
  // Awaits only the popup operation, never model idleness or a session abort.
  return async (_args: string, ctx: any) => {
    try {
      const html = body(ctx);
      if (html === undefined) return;
      const file = await openHtmlPopup(command, title, html, ctx);
      ctx.ui?.notify?.(`${noun} ${ctx.hasUI === false ? "saved" : "opened"}: ${file}`, "info");
    } catch (error) {
      reportCommandError(command, error, ctx);
    }
  };
}
