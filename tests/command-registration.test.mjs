import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { declaredExtensionEntries } from "./helpers/extension-registry-dump.mjs";

const root = path.resolve(import.meta.dirname, "..");
const expected = [
  "3d", "anatomy", "antisabotage", "bg", "bg-clear", "budget", "catalog-status", "commands", "cost", "curator",
  "effort", "errors", "export-json", "flag", "goal", "google-account", "graph", "harness-backup", "hook-audit", "kill",
  "lens-allow-edit", "lens-context-toggle", "lens-drift", "lens-health", "lens-map", "lens-perf", "lens-tdi", "lens-toggle", "lens-tools", "lens-widget-toggle",
  "local-models", "logs", "memory-prime", "metrics", "nobug", "noslop", "obs", "observer-book", "project-memory", "prompt-workflow", "provider", "provider-health", "question", "reminder", "run", "search", "self",
  "ml", "models", "subagent-cost", "subagents", "subagents-detach", "subagents-doctor", "subagents-fleet", "subagents-inspect-rpc",
  "subagents-refine", "subagents-steer", "subagents-stop", "subagents-watchdog",
  "sys-prompt", "tasks", "task-state", "team", "todos", "turns", "used", "vanilla", "video", "websearch",
].sort();

test("the installed extension graph registers every shipped command without load errors", { timeout: 90000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yunuspi-command-graph-"));
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir);
  try {
    for (const name of ["extensions", "scripts"]) fs.symlinkSync(path.join(root, "agent", name), path.join(agentDir, name), "dir");
    fs.symlinkSync(path.join(root, "node_modules"), path.join(agentDir, "node_modules"), "dir");
    const resourceLoader = pathToFileURL(path.join(root, "core/coding-agent/src/core/resource-loader.js")).href;
    const settingsManager = pathToFileURL(path.join(root, "core/coding-agent/src/core/settings-manager.js")).href;
    // A subprocess isolates provider factories and module globals. Runtime files,
    // settings and provider state stay in the temporary installation.
    const script = `
      import {DefaultResourceLoader} from ${JSON.stringify(resourceLoader)};
      import {SettingsManager} from ${JSON.stringify(settingsManager)};
process.env.PI_LEAN_GATES ??= 'on'; // these tests exercise the lean-gated layer explicitly
      const loader = new DefaultResourceLoader({cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR,
        settingsManager: SettingsManager.inMemory({packages: []}), noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true});
      await loader.reload();
      const result = loader.getExtensions();
      const commands = result.extensions.flatMap(extension => [...extension.commands.values()]);
      // An enum whose values contradict its declared type can never validate.
      const kinds = {string: v => typeof v === 'string', integer: Number.isInteger, number: v => typeof v === 'number', boolean: v => typeof v === 'boolean'};
      const badEnums = [];
      const walk = (node, where) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node.enum) && kinds[node.type] && !node.enum.every(kinds[node.type])) badEnums.push(where);
        for (const [key, child] of Object.entries(node)) walk(child, where + '.' + key);
      };
      for (const extension of result.extensions) for (const [name, tool] of extension.tools ?? []) walk(tool.definition?.parameters, name);
      console.log(JSON.stringify({extensions: result.extensions.map(ext => ext.resolvedPath), errors: result.errors, badEnums,
        commands: commands.map(command => command.name).sort(), invalid: commands.filter(command => typeof command.handler !== 'function').map(command => command.name)}));
      process.exit(0);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SUBAGENT_CHILD: "0" },
      encoding: "utf8", timeout: 80000, maxBuffer: 1024 * 1024,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.invalid, []);
    assert.deepEqual(result.badEnums, []);
    assert.deepEqual(result.extensions.map(file => fs.realpathSync(file)).sort(), declaredExtensionEntries());
    assert.deepEqual(result.commands, expected);
    assert.equal(new Set(result.commands).size, expected.length, "no duplicate command registrations hide a plain command name");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
