#!/usr/bin/env node
// Offline token-cost/cache diagnostics CLI. Read-only over local session JSONL.
// Usage: node scripts/token-cost-diagnostics.mjs [--sessions DIR] [--since YYYY-MM-DD] [--json]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatReport, scanTokenCost } from "./lib/token-cost-diagnostics.mjs";

function defaultDesktopTranscriptsDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "YunusPi", "transcripts");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "YunusPi", "transcripts");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "YunusPi", "transcripts");
}

function hasJsonlFiles(dir) {
  let items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const item of items) {
    if (item.isFile() && item.name.endsWith(".jsonl")) return true;
    if (item.isDirectory() && hasJsonlFiles(path.join(dir, item.name))) return true;
  }
  return false;
}

function defaultSessionsDir() {
  const cliDir =
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "sessions");
  if (hasJsonlFiles(cliDir)) return cliDir;
  const desktopDir = defaultDesktopTranscriptsDir();
  if (hasJsonlFiles(desktopDir)) return desktopDir;
  return cliDir;
}

const args = process.argv.slice(2);
let directory = defaultSessionsDir();
let since;
let json = false;

for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (key === "--json") {
    json = true;
    continue;
  }
  const value = args[++i];
  if (key === "--sessions" && value) directory = path.resolve(value);
  else if (key === "--since" && /^\d{4}-\d{2}-\d{2}$/.test(value))
    since = value;
  else {
    console.error("Use [--sessions DIR] [--since YYYY-MM-DD] [--json]");
    process.exit(2);
  }
}

try {
  const report = await scanTokenCost({ sessionsDir: directory, since });
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatReport(report));
} catch (error) {
  // Paths and raw exception text stay out of the report surface.
  console.error("Token/cache diagnostics unavailable");
  process.exitCode = 1;
}
