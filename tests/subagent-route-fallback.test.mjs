import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-route-fallback-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_PROVIDER_STATE_FILE = path.join(root, "health.json");
process.env.HOME = root;
// Both fixture launchers need a slot to exercise fallback. Pressure has its own admission tests.
process.env.PI_SYSTEM_PRESSURE = "off";
after(() => fs.rmSync(root, { recursive: true, force: true }));

const sources = pathToFileURL(path.resolve(import.meta.dirname, "../agent/extensions/pi-subagents/src/")).href;
const fallback = await import(`${sources}/runs/shared/route-fallback.ts`);
const sessionModel = await import(`${sources}/runs/shared/session-model.ts`);
const piArgs = await import(`${sources}/runs/shared/pi-args.ts`);
const { runSync } = await import(`${sources}/runs/foreground/execution.ts`);
const { DEFAULT_TEAM_CONFIG } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../agent/extensions/lib/team.ts")).href);

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
const idle = { exitCode: 1, finalOutput: "", messageCount: 0, toolCount: 0, usage };
const info = (provider, id) => ({ provider, id, fullId: `${provider}/${id}`, api: "openai-completions", baseUrl: "https://invalid.example", contextWindow: 65536, maxTokens: 8192, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });

test("only a route-specific failure before any activity counts as a start failure", () => {
  const cause = error => fallback.routeStartFailureCause({ ...idle, error });
  assert.equal(cause("Model not found: openai-codex/openai-codex/gpt-6-luna:high"), "model not found");
  assert.equal(cause('Model "org/x" not found. Use --list-models to see available models.'), "model not found");
  assert.equal(cause("401 Incorrect API key provided"), "provider refused the credentials");
  assert.equal(cause("403 Forbidden"), "provider refused the credentials");
  assert.equal(cause("404 No endpoints found for org/x"), "model or endpoint not found (404)");
  assert.equal(cause("503 Service Unavailable"), "provider unavailable");
  assert.equal(cause("Overloaded"), "provider unavailable");
  for (const other of ["429 rate limit exceeded", "maximum context length exceeded", "Fixture failure."]) assert.equal(cause(other), undefined, other);
  const notFound = "Model not found: a/b";
  for (const changed of [{ finalOutput: "partial answer" }, { messageCount: 1 }, { toolCount: 1 }, { usage: { ...usage, output: 3 } },
    { exitCode: 0 }, { stopped: true }, { interrupted: true }, { timedOut: true }, { detached: true }, { observedMutationAttempt: true },
    { assistantResponsePending: true }, { protocolError: { reason: "x" } }, { turnBudgetExceeded: true }]) {
    assert.equal(fallback.routeStartFailureCause({ ...idle, error: notFound, ...changed }), undefined, JSON.stringify(changed));
  }
  assert.equal(fallback.routeStartFailureCause({ ...idle, error: undefined }), undefined);
});

test("fallback routes are the same model on another configured provider, then the session model, and never a blocked vendor", () => {
  const available = [info("openrouter", "org/model-a"), info("zai", "model-a"), info("openrouter", "anthropic/claude-sonnet-5"), info("other", "gpt-6-luna"),
    info("openai-codex", "gpt-6-luna"), info("deepseek", "session-model")];
  assert.deepEqual(fallback.fallbackRoutesAfter({ primary: "openrouter/org/model-a", sessionRoute: "deepseek/session-model", available, paidVendors: "block" }),
    ["zai/model-a", "deepseek/session-model"]);
  // GPT through a provider that is not a subscription is blocked; the subscription provider is not.
  assert.deepEqual(fallback.fallbackRoutesAfter({ primary: "openai-codex/gpt-6-luna:high", sessionRoute: "deepseek/session-model", available, paidVendors: "block" }),
    ["deepseek/session-model"]);
  assert.deepEqual(fallback.fallbackRoutesAfter({ primary: "openrouter/anthropic/claude-sonnet-5", sessionRoute: "anthropic/claude-sonnet-5", available, paidVendors: "block" }), []);
  assert.deepEqual(fallback.fallbackRoutesAfter({ primary: "zai/model-a", sessionRoute: "anthropic/claude-sonnet-5", available, paidVendors: "allow" }),
    ["openrouter/org/model-a", "anthropic/claude-sonnet-5"]);
  assert.deepEqual(fallback.fallbackRoutesAfter({ primary: "zai/model-a", sessionRoute: "zai/model-a", available: [], paidVendors: "block" }), []);
});

test("a route list that came from a stored descriptor still cannot reach a blocked vendor or exceed two extra attempts", () => {
  const routes = ["a/one", "openrouter/anthropic/claude-sonnet-5", "b/two", "c/three", "d/four"];
  assert.deepEqual(fallback.nextRouteFallback({ routes, failedIndex: 0, fallbacksUsed: 0, paidVendors: "block" }), { index: 2, route: "b/two" });
  assert.deepEqual(fallback.nextRouteFallback({ routes, failedIndex: 0, fallbacksUsed: 0, paidVendors: "allow" }), { index: 1, route: "openrouter/anthropic/claude-sonnet-5" });
  assert.deepEqual(fallback.nextRouteFallback({ routes, failedIndex: 2, fallbacksUsed: 1, paidVendors: "block" }), { index: 3, route: "c/three" });
  assert.equal(fallback.nextRouteFallback({ routes, failedIndex: 3, fallbacksUsed: 2, paidVendors: "block" }), undefined);
  assert.equal(fallback.nextRouteFallback({ routes: ["a/one", "openrouter/anthropic/claude-sonnet-5"], failedIndex: 0, fallbacksUsed: 0, paidVendors: "block" }), undefined);
  assert.equal(fallback.nextRouteFallback({ routes: ["a/one"], failedIndex: 0, fallbacksUsed: 0, paidVendors: "block" }), undefined);
});

test("a child on a Team route lists its start routes; the session's own route, a fork and a fast child stay on one route", () => {
  const available = [info("openrouter", "org/model-a"), info("zai", "model-a"), info("deepseek", "session-model")];
  const team = { ...DEFAULT_TEAM_CONFIG.team, helper: "openrouter/org/model-a" };
  const parentModel = { provider: "deepseek", id: "session-model" };
  const resolve = (extra = {}) => sessionModel.resolveChildRoute({ agent: { name: "worker" }, callRole: "helper", forked: false, parentModel, availableModels: available, cwd: root, team, ...extra });
  const plain = resolve();
  assert.deepEqual(piArgs.startCandidates(plain.routes, "high", true)?.map(candidate => candidate.route),
    ["openrouter/org/model-a", "zai/model-a", "deepseek/session-model"], "non-reasoning routes omit the suffix");
  const reasoning = available.map(model => ({ ...model, reasoning: true }));
  const routed = resolve({ availableModels: reasoning });
  assert.equal(routed.model, "openrouter/org/model-a");
  assert.deepEqual(routed.routes, ["openrouter/org/model-a", "zai/model-a", "deepseek/session-model"]);
  assert.deepEqual(piArgs.startCandidates(routed.routes, "high", true)?.map(candidate => candidate.route),
    ["openrouter/org/model-a:high", "zai/model-a:high", "deepseek/session-model:high"]);
  assert.equal(piArgs.startCandidates(routed.routes, "high", true, true), undefined);
  const mixed = resolve({ availableModels: [reasoning[0], { ...reasoning[1], thinkingLevelMap: { high: null } }, available[2]] });
  assert.deepEqual(piArgs.startCandidates(mixed.routes, "high", true)?.map(candidate => candidate.route),
    ["openrouter/org/model-a:high", "zai/model-a:medium", "deepseek/session-model"], "each fallback keeps its own supported level");
  assert.equal(resolve({ team: { ...team, helper: "inherit" } }).routes, undefined);
  assert.equal(resolve({ forked: true }).routes, undefined);
});

function fixtureBinary(name, script) {
  const binary = path.join(root, name);
  fs.writeFileSync(binary, `#!${process.execPath}\nconst fs = require('node:fs');\nconst argv = process.argv.join(' ');\nconst route = ['route-a', 'route-b', 'route-c', 'claude'].find(name => argv.includes(name));\nfs.appendFileSync(${JSON.stringify(path.join(root, `${name}.launches`))}, route + '\\n');\n${script}\n`, { mode: 0o700 });
  return { binary, launches: () => fs.existsSync(`${binary}.launches`) ? fs.readFileSync(`${binary}.launches`, "utf8").trim().split("\n") : [] };
}

async function runWith(fixture, routes, extra = {}) {
  const env = { PI_SUBAGENT_ADMISSION_DIR: path.join(root, `admission-${path.basename(fixture.binary)}`), PI_SUBAGENT_MAX_CONCURRENT: "1", PI_SUBAGENT_PI_BINARY: fixture.binary };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const agent = { name: "fixture", description: "Local fixture", source: "runtime", filePath: path.join(root, "fixture.md"),
      systemPrompt: "", systemPromptMode: "replace", completionGuard: false, inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false };
    return await runSync(root, [agent], agent.name, "Return the synthetic report.", {
      availableModels: routes.map(route => info(route.split("/")[0], route.slice(route.indexOf("/") + 1))), modelOverride: routes[0],
      modelRouteCandidates: routes.map(route => ({ route })), timeoutMs: 8_000, acceptance: { level: "none", reason: "Local fixture." }, ...extra,
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

const answer = `const id = argv.match(/org\\/route-[abc]|anthropic\\/claude-x/)[0];
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', provider: 'openrouter', model: id, stopReason: 'stop', content: [{ type: 'text', text: 'Answered on ' + id }], usage: { input: 2, output: 3 } } }));`;
const routeA = "openrouter/org/route-a", routeB = "openrouter/org/route-b", routeC = "openrouter/org/route-c", blocked = "openrouter/anthropic/claude-x";

test("a route that throws model-not-found at start hands the run to the next route and reports both", { timeout: 20_000 }, async () => {
  const fixture = fixtureBinary("fixture-not-found.cjs", `if (route === 'route-a') { process.stderr.write('Model not found: ${routeA}\\n'); process.exit(1); }\n${answer}`);
  const result = await runWith(fixture, [routeA, routeB]);
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(fixture.launches(), ["route-a", "route-b"]);
  assert.deepEqual(result.modelAttempts.map(attempt => attempt.success), [false, true]);
  assert.equal(result.modelAttempts[0].routeFailure, "model not found");
  assert.match(result.modelAttempts[0].error, /Model not found/);
  assert.deepEqual(result.attemptedModels, [routeA, routeB]);
  assert.match(result.finalOutput, /Answered on org\/route-b/);
  assert.deepEqual(result.notes, [`[route-fallback] route ${routeA} failed: model not found; ran on route ${routeB}.`]);
});

test("a failure after the child produced output or used tokens is not retried on another route", { timeout: 20_000 }, async () => {
  const fixture = fixtureBinary("fixture-mid-run.cjs", `console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', provider: 'openrouter', model: 'org/route-a', stopReason: 'error', errorMessage: '503 Service Unavailable', content: [{ type: 'text', text: 'Half an answer' }], usage: { input: 5, output: 2 } } }));\nprocess.exit(1);`);
  const result = await runWith(fixture, [routeA, routeB]);
  assert.notEqual(result.exitCode, 0);
  assert.deepEqual(fixture.launches(), ["route-a"]);
  assert.equal(result.modelAttempts.length, 1);
  assert.equal(result.modelAttempts[0].routeFailure, undefined);
  assert.equal(result.notes, undefined);
});

test("a blocked vendor is skipped, and at most two extra routes are tried", { timeout: 30_000 }, async () => {
  const skipped = fixtureBinary("fixture-skip.cjs", `if (route === 'route-a') { process.stderr.write('401 Incorrect API key provided\\n'); process.exit(1); }\n${answer}`);
  const result = await runWith(skipped, [routeA, blocked, routeB]);
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(skipped.launches(), ["route-a", "route-b"]);
  assert.equal(result.modelAttempts[0].routeFailure, "provider refused the credentials");

  const onlyBlocked = fixtureBinary("fixture-only-blocked.cjs", `process.stderr.write('503 Service Unavailable\\n'); process.exit(1);`);
  const stuck = await runWith(onlyBlocked, [routeA, blocked]);
  assert.notEqual(stuck.exitCode, 0);
  assert.deepEqual(onlyBlocked.launches(), ["route-a"]);

  const everyRoute = fixtureBinary("fixture-all-fail.cjs", `process.stderr.write('Model not found: x\\n'); process.exit(1);`);
  const exhausted = await runWith(everyRoute, [routeA, routeB, routeC, "openrouter/org/route-d"]);
  assert.notEqual(exhausted.exitCode, 0);
  assert.deepEqual(everyRoute.launches(), ["route-a", "route-b", "route-c"]);
  assert.equal(exhausted.notes.length, 2);
});

test("a background run hands a model-not-found route to the next route through the same helper", { timeout: 60_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const repo = path.resolve(import.meta.dirname, "..");
  const base = path.resolve(import.meta.dirname, "../agent/extensions/pi-subagents/src");
  const directory = fs.mkdtempSync(path.join(root, "bg-"));
  const fixture = fixtureBinary("fixture-background.cjs", `if (route === 'route-a') { process.stderr.write('Model not found: ${routeA}\\n'); process.exit(1); }\n${answer}`);
  const asyncDir = path.join(directory, "async");
  const resultPath = path.join(directory, "result.json");
  const agentDir = path.join(directory, "agent");
  fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "agents", "route-fixture.md"), "---\nname: route-fixture\ndescription: Fixture\n---\nFixture.\n");
  const { createRunFanoutBudget } = await import(`${sources}/runs/shared/run-fanout-budget.ts`);
  const { TEMP_ROOT_DIR } = await import(`${sources}/shared/types.ts`);
  const env = { ...process.env, PI_SUBAGENT_PI_BINARY: fixture.binary, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENTS_TEMP_ROOT: TEMP_ROOT_DIR, PI_SUBAGENT_ADMISSION_DIR: path.join(directory, "slots") };
  const runId = "bg-route-fallback";
  const config = {
    id: runId,
    steps: [{ agent: "route-fixture", task: "do the work", model: routeA, modelCandidates: [routeA, routeB], modelRouteCandidates: [{ route: routeA }, { route: routeB }],
      runFanoutPath: "tasks[0]", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false }],
    runFanoutBudget: createRunFanoutBudget(runId, 4), resultMode: "chain", resultPath, cwd: directory,
    placeholder: "{{previous}}", asyncDir, artifactConfig: { enabled: false }, sessionId: runId,
  };
  let stderr = "";
  const runner = spawn(process.execPath, [path.join(repo, "node_modules/jiti/lib/jiti-cli.mjs"), path.join(base, "runs/background/subagent-runner.ts")],
    { cwd: path.join(base, ".."), env, stdio: ["pipe", "ignore", "pipe"] });
  runner.stderr.on("data", chunk => { stderr += chunk.toString(); });
  runner.stdin.end(JSON.stringify(config));
  try {
    let receipt;
    for (const deadline = Date.now() + 40_000; Date.now() < deadline;) {
      try { receipt = JSON.parse(fs.readFileSync(resultPath, "utf8")); break; } catch { await new Promise(resolve => setTimeout(resolve, 25)); }
    }
    assert.ok(receipt, `background receipt was written: ${stderr.slice(0, 1400)}`);
    const row = receipt.results[0];
    assert.equal(row.success, true, JSON.stringify(row).slice(0, 800));
    assert.deepEqual(fixture.launches(), ["route-a", "route-b"]);
    assert.deepEqual(row.notes, [`[route-fallback] route ${routeA} failed: model not found; ran on route ${routeB}.`]);
    assert.deepEqual(row.modelAttempts.map(attempt => attempt.success), [false, true]);
    assert.equal(row.modelAttempts[0].routeFailure, "model not found");
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) { runner.kill("SIGTERM"); await new Promise(resolve => runner.once("close", resolve)); }
  }
});

test("a settings file that still carries subagents.modelScope loads and the key is ignored", async () => {
  const { discoverAgents } = await import(`${sources}/agents/agents.ts`);
  const settings = path.join(root, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ subagents: { modelScope: { enforce: true }, maxThinking: "high" } }));
  try {
    const found = discoverAgents(root, "user");
    assert.ok(found.agents.length > 0, "the builtin agents are discovered");
    assert.equal(found.maxThinking, "high", "the other subagent settings in the same file still apply");
    assert.equal("modelScope" in found, false);
  } finally {
    fs.rmSync(settings, { force: true });
  }
});
