import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// The real executor and the quality-review runner both resolve their temp and
// provider state under these roots. Set them before any module is imported.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "taste-review-session-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(root, "runs");
process.env.PI_PROVIDER_STATE_FILE = path.join(root, "health.json");
process.env.PI_MODEL_EXCLUSIONS_PATH = path.join(root, "exclusions.json");
process.env.PI_SUBAGENTS_ECONOMY_CONFIG = path.join(root, "economy.json");
fs.writeFileSync(process.env.PI_SUBAGENTS_ECONOMY_CONFIG, "{}");
delete process.env.PI_SUBAGENT_CHILD;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const repo = path.resolve(import.meta.dirname, "..");
const base = path.join(repo, "agent/extensions/pi-subagents/src");
const load = (relative) => import(pathToFileURL(path.join(base, relative)).href);
const { createSubagentExecutor } = await load("runs/foreground/subagent-executor.ts");
const { registerQualityReviewRunner } = await load("extension/quality-review-runner.ts");
const { SessionManager } = await import(pathToFileURL(path.join(repo, "core/coding-agent/src/core/session-manager.js")).href);
const { createEventBus } = await import(pathToFileURL(path.join(repo, "core/coding-agent/src/core/event-bus.js")).href);
const { sharedTasteLedger, resetSharedTasteLedger } = await import(pathToFileURL(path.join(repo, "agent/extensions/lib/taste-ledger.ts")).href);

const route = "openrouter/org/executor-fixture";
const model = { provider: "openrouter", id: "org/executor-fixture", name: "Executor fixture", fullId: route,
  api: "openai-completions", baseUrl: "https://invalid.example", input: ["text"], reasoning: false,
  contextWindow: 65536, maxTokens: 8192, cost: { input: 0.01, output: 0.01, cacheRead: 0.01, cacheWrite: 0.01 } };
const agentFields = { source: "runtime", description: "Taste review fixture", systemPromptMode: "replace",
  inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, extensions: [], model: route };
const tasteAgent = { name: "taste", filePath: path.join(root, "taste.md"), systemPrompt: "Record the verdict.",
  tools: ["read", "render_see", "taste_verdict"], ...agentFields };
const reviewerAgent = { name: "reviewer", filePath: path.join(root, "reviewer.md"), systemPrompt: "Review the source.",
  tools: ["read"], ...agentFields };

test("the taste review leg returns its child session and the ledger captures the verdict", { timeout: 60_000 }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(root, "case-"));
  const argvPath = path.join(cwd, "child-argv.json");
  const fakePi = path.join(cwd, "fixture-pi.mjs");
  // The model process is the only substitute: this stub records its argv, and
  // for the taste task appends the verdict entry to the session file the
  // executor handed it, then emits one clean terminal message like a real child.
  fs.writeFileSync(fakePi, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(argv));
const task = argv.find((value) => value.startsWith("Task: "))?.slice(6) ?? "";
const at = argv.indexOf("--session");
if (at >= 0 && task.startsWith("Interface review as the taste agent")) {
  const file = argv[at + 1];
  appendFileSync(file, JSON.stringify({ type: "session", version: 3, id: "fixture-session", timestamp: new Date().toISOString() }) + "\\n");
  appendFileSync(file, JSON.stringify({ type: "custom", customType: "taste-verdict-v1", data: { mode: "verdict", verdict: "PASS", summary: "PASS on the current files", evidence: { looked: [{ target: "src/value.js", note: "narrow and desktop" }] }, scope: ["src/value.js"], at: Date.now() } }) + "\\n");
}
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openrouter", model: "org/executor-fixture",
  api: "openai-completions", timestamp: Date.now(), content: [{ type: "text", text: "PASS: looks right." }], stopReason: "stop",
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } }) + "\\n");
process.exitCode = 0;
`, { mode: 0o700 });
  process.env.PI_SUBAGENT_PI_BINARY = fakePi;

  const state = { baseCwd: cwd, currentSessionId: null, subagentInProgress: false,
    subagentSpawns: { sessionId: null, count: 0 }, asyncJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
    cleanupTimers: new Map(), completionSeen: new Map(), resultFileCoalescer: { schedule: () => false, clear() {} } };
  const entries = [], hooks = new Map();
  const pi = {
    events: createEventBus(),
    appendEntry(customType, data) { entries.push({ customType, data }); },
    on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    getActiveTools: () => ["read", "quality_review", "subagent"],
    getModel: () => model,
    getThinkingLevel: () => undefined,
    getSessionName: () => "Taste review fixture",
  };
  const executor = createSubagentExecutor({ state, pi, config: {},
    tempArtifactsDir: path.join(cwd, "artifacts"), getSubagentSessionRoot: () => path.join(cwd, "sessions"),
    expandTilde: (value) => value, discoverAgents: () => ({ agents: [tasteAgent, reviewerAgent] }) });
  const ctx = { cwd, hasUI: false, model, sessionManager: SessionManager.inMemory(cwd),
    modelRegistry: { getAvailable: () => [model] }, getSystemPrompt: () => "", isIdle: () => true };
  t.after(() => { for (const timer of state.cleanupTimers.values()) clearTimeout(timer); });

  const launches = [];
  registerQualityReviewRunner(pi, async (id, params, signal, onUpdate, launchCtx) => {
    launches.push({ id, params });
    const result = await executor.execute(id, params, signal, onUpdate, launchCtx);
    launches.at(-1).result = result;
    return result;
  });
  const runner = globalThis[Symbol.for('yunus-pi.quality-review-runner.v1')];

  resetSharedTasteLedger();
  const reports = await runner({
    task: 'Implement this scoped change with quality review',
    revision: 1,
    files: ['src/value.js'],
    aspects: [{ id: 'interface', rubric: 'x' }],
    graph: 'Current project source graph',
    history: [],
    tests: { need: null },
  }, ctx, new AbortController().signal);

  // (a) one interface report, passing, sourced from the recorded taste verdict.
  assert.equal(launches.length, 1, JSON.stringify(reports));
  assert.equal(reports.length, 1, JSON.stringify(reports));
  assert.equal(reports[0].aspect, 'interface');
  assert.equal(reports[0].ok, true, JSON.stringify(reports));
  const parsed = JSON.parse(reports[0].text);
  assert.equal(parsed.outcome, 'pass');
  assert.match(parsed.evidence[0], /^Taste verdict PASS/);

  // (d) the launch the runner issued asked for the taste agent and no artifacts/output.
  const { params } = launches[0];
  assert.equal(params.agent, 'taste');
  assert.equal(params.artifacts, false);
  assert.equal(params.output, false);

  // (b) the shared ledger captured the verdict from that child session.
  assert.equal(sharedTasteLedger().latest()?.verdict, 'PASS');
  assert.equal(sharedTasteLedger().unavailable(), undefined);

  // (c) the child really received a session file, wrote the verdict into it, and
  // the executor's result row names that same file.
  const row = launches[0].result?.details?.results?.[0];
  assert.notEqual(launches[0].result?.isError, true, JSON.stringify(launches[0].result));
  assert.equal(row?.exitCode, 0, JSON.stringify(row));
  assert.equal(typeof row?.sessionFile, 'string');
  assert.match(row.sessionFile, /run-0[\\/]session\.jsonl$/);
  assert.ok(fs.existsSync(row.sessionFile), row.sessionFile);
  assert.match(fs.readFileSync(row.sessionFile, 'utf8'), /"taste-verdict-v1"/);
  const argv = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
  const sessionFlag = argv.indexOf('--session');
  assert.ok(sessionFlag >= 0, 'the taste child was launched with --session');
  assert.equal(argv[sessionFlag + 1], row.sessionFile);
  assert.ok(argv.some((value) => value.startsWith('Task: Interface review as the taste agent')), 'the child received the taste task');
});
