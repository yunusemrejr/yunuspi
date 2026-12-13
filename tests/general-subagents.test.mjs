import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "general-subagents-"));
process.env.PI_CODING_AGENT_DIR = root;
// The fixture children wait for a full wave at a barrier. Give these fake
// launchers their own slots and a normal host. system-pressure.test.mjs
// exercises admission and throttling under elevated and critical load.
process.env.PI_SUBAGENT_ADMISSION_DIR = path.join(root, "slots");
process.env.PI_SYSTEM_PRESSURE = "off";
process.env.PI_SUBAGENTS_TEMP_ROOT = path.join(root, "runs");
process.env.PI_PROVIDER_STATE_FILE = path.join(root, "health.json");
process.env.PI_MODEL_EXCLUSIONS_PATH = path.join(root, "exclusions.json");
process.env.PI_SUBAGENTS_ECONOMY_CONFIG = path.join(root, "economy.json");
fs.writeFileSync(process.env.PI_SUBAGENTS_ECONOMY_CONFIG, "{}");
after(() => fs.rmSync(root, { recursive: true, force: true }));
const repo = path.resolve(import.meta.dirname, "..");
const base = path.join(repo, "agent/extensions/pi-subagents/src");
const { createSubagentExecutor } = await import(pathToFileURL(path.join(base, "runs/foreground/subagent-executor.ts")).href);
const { SessionManager } = await import("../core/coding-agent/src/core/session-manager.js");
const { createEventBus } = await import("../core/coding-agent/src/core/event-bus.js");
const { failureOf, projectRunEvidence } = await import(pathToFileURL(path.join(base, "runs/shared/run-history.ts")).href);
const { resultFilePath } = await import(pathToFileURL(path.join(base, "runs/background/result-files.ts")).href);
const { DIRS, SUBAGENT_ASYNC_STARTED_EVENT } = await import(pathToFileURL(path.join(base, "shared/types.ts")).href);
const { collectSessionCost } = await import("../core/coding-agent/src/core/session-accounting.js");

const route = "openrouter/org/executor-fixture";
const model = { provider: "openrouter", id: "org/executor-fixture", name: "Executor fixture", fullId: route,
  api: "openai-completions", baseUrl: "https://invalid.example", input: ["text"], reasoning: false,
  contextWindow: 65536, maxTokens: 8192, cost: { input: 0.01, output: 0.01, cacheRead: 0.01, cacheWrite: 0.01 } };
const pins = ["together", "friendli"].map(provider => ({ route, providerRouting: {
  only: [provider], order: [provider], allow_fallbacks: false,
} }));

// Exercise the real executor and both actual child process launchers. Substitute
// only the terminal model process, recording its applied provider request hook.
function fixture(t, { stopReason = "stop", lingerAfterStop = false, captureNative = false, childDelayMs = 0, startBarrier = 0, config = {}, reasoning = false, sessionThinking, asyncByDefault = false, agentFields = {}, siblings = [], models = [], hostedReceipt = false } = {}) {
  const cwd = fs.mkdtempSync(path.join(root, "case-"));
  const recordPath = path.join(cwd, "requests.jsonl");
  const fakePi = path.join(cwd, "fixture-pi.mjs");
  const hookPath = path.join(base, "runs/shared/subagent-prompt-runtime.ts");
  fs.writeFileSync(fakePi, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { registerSubagentModelRouteOverride } = await import(pathToFileURL(${JSON.stringify(hookPath)}).href);
const handlers = new Map();
registerSubagentModelRouteOverride({ on: (name, handler) => handlers.set(name, handler) });
const candidate = JSON.parse(process.env.PI_SUBAGENT_MODEL_ROUTE_CANDIDATE || "null");
const launched = (process.argv[process.argv.indexOf("--model") + 1] ?? "openrouter/org/executor-fixture").replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
const model = { provider: launched.split("/")[0], id: launched.split("/").slice(1).join("/") };
const payload = { model: model.id, messages: [] };
const request = handlers.get("before_provider_request")?.({ type: "before_provider_request", payload }, { model }) ?? payload;
appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ candidate, provider: request.provider${captureNative ? ', argv:process.argv.slice(2), role:process.env.PI_SUBAGENT_ROLE, phase:"start", pid:process.pid, timestamp:Date.now()' : ''} }) + "\\n");
if (candidate?.providerRouting?.only?.[0] === "together") { process.stderr.write("429 rate limit"); process.exit(1); }
${startBarrier ? `// Keep the first admitted wave alive until every native slot has started.
// This proves capacity despite uneven local import/bootstrap times under CI.
const barrierDeadline = Date.now() + 30_000;
while (readFileSync(${JSON.stringify(recordPath)}, "utf8").trim().split("\\n").map(line => JSON.parse(line)).filter(row => row.phase === "start").length < ${startBarrier}) {
  if (Date.now() >= barrierDeadline) throw new Error("Native scheduler start barrier timed out");
  await new Promise(resolve => setTimeout(resolve, 10));
}` : ''}
${childDelayMs ? `await new Promise(resolve => setTimeout(resolve, ${childDelayMs}));` : ''}
${captureNative ? `appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({phase:"end",pid:process.pid,timestamp:Date.now()}) + "\\n");` : ''}
${hostedReceipt ? `
for (const status of ["pending", "completed", "completed"]) {
  process.stdout.write(JSON.stringify({ type:"entry_appended", entry:{type:"custom",customType:"auxiliary-model-usage-v1",
    data:{ id:"fixture-search",owner:"web_search",provider:"perplexity",model:"sonar",status,
      ...(status === "completed" ? {usage:{input:21,output:5,cost:{total:.032,source:"provider-reported"}}} : {}) }
  } })+"\\n");
}
` : ''}
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: model.provider, model: model.id,
  api: "openai-completions", timestamp: Date.now(), content: [{ type: "text", text: "Child completed" }], stopReason: ${JSON.stringify(stopReason)},
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0${hostedReceipt ? ', source:"provider-reported"' : ''} } } } }) + "\\n");
process.exitCode = ${stopReason === "length" ? 1 : 0};
${lingerAfterStop ? 'setInterval(() => {}, 1000);' : ''}
`, { mode: 0o700 });
  process.env.PI_SUBAGENT_PI_BINARY = fakePi;
  const agent = { name: "route-fixture", description: "Read-only route fixture", source: "runtime",
    filePath: path.join(cwd, "agent.md"), systemPrompt: "Return the observation.", systemPromptMode: "replace",
    inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, extensions: [], tools: [], model: route, ...agentFields };
  const state = { baseCwd: cwd, currentSessionId: null, subagentInProgress: false,
    subagentSpawns: { sessionId: null, count: 0 }, asyncJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
    cleanupTimers: new Map(), completionSeen: new Map(), resultFileCoalescer: { schedule: () => false, clear() {} } };
  const runtimeModel = { ...model, reasoning }, entries = [];
  const pi = { events: createEventBus(), appendEntry(type, data) { entries.push({type,data}); }, getActiveTools: () => [], getModel: () => runtimeModel, getThinkingLevel: () => sessionThinking, getSessionName: () => "Executor fixture" };
  const executor = createSubagentExecutor({ state, pi, config, asyncByDefault,
    tempArtifactsDir: path.join(cwd, "artifacts"), getSubagentSessionRoot: () => path.join(cwd, "sessions"),
    expandTilde: value => value, discoverAgents: () => ({ agents: [agent, ...siblings.map(fields => ({ ...agent, ...fields }))] }) });
  const sessionManager = SessionManager.inMemory(cwd);
  const ctx = { cwd, hasUI: false, model: runtimeModel, sessionManager, modelRegistry: { getAvailable: () => [runtimeModel, ...models] }, getSystemPrompt: () => "", isIdle: () => true };
  t.after(() => { for (const timer of state.cleanupTimers.values()) clearTimeout(timer); });
  return { cwd, agent, executor, ctx, entries, state, pi, hasLaunched: () => fs.existsSync(recordPath), records: () => fs.readFileSync(recordPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

async function awaitNativeBackground(f, result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const statusPath=path.join(result.details.asyncDir,'status.json');
  let status;
  for(const deadline=Date.now()+60_000;Date.now()<deadline;){
    status=JSON.parse(fs.readFileSync(statusPath,'utf8'));
    if(['complete','completed','failed','stopped'].includes(status.state)&&status.processTerminal?.state==='observed'){
      assert.ok(['complete','completed'].includes(status.state),JSON.stringify(status));
      return status;
    }
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.fail(`native background child processes did not finish: ${JSON.stringify(status)}`);
}

const session = await import(pathToFileURL(path.join(base, "runs/shared/session-model.ts")).href);
const modelInfo = await import(pathToFileURL(path.join(base, "shared/model-info.ts")).href);
const piArgs = await import(pathToFileURL(path.join(base, "runs/shared/pi-args.ts")).href);
const siblings = await import(pathToFileURL(path.join(base, "runs/shared/session-siblings.ts")).href);
const text = result => result.content.map(part => part.text ?? "").join("\n");
const none = { roles: {} };
const delegate = { name: "delegate" };
const ctrl = () => new AbortController().signal;
const other = { provider: "openrouter", id: "org/other-fixture", name: "Other", api: "openai-completions", baseUrl: "https://invalid.example", input: ["text"], reasoning: false, contextWindow: 65536, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const gpt = { ...other, provider: "openai", id: "gpt-5-fixture" };
const general = (f, extra = {}) => ({ task: "Read the source and return a concise observation", context: "fresh", artifacts: false, acceptance: { level: "none", reason: "Read-only fixture" }, ...extra });
const quiet = { agentFields: { name: "delegate" }, captureNative: true };

test("a child with no agent and no role is a general sub-agent, and only a generic agent on the main role is one", () => {
  const team = { roles: {} };
  assert.equal(session.isGeneralChild({ agent: "delegate", role: "main" }, team, [delegate]), true);
  assert.equal(session.isGeneralChild({ agent: "worker", role: "main" }, team, [{ name: "worker" }]), true);
  assert.equal(session.isGeneralChild({ agent: "delegate" }, team, [delegate]), false, "delegate alone is legwork");
  assert.equal(session.isGeneralChild({ agent: "delegate", role: "legwork" }, team, [delegate]), false);
  assert.equal(session.isGeneralChild({ agent: "worker", role: "helper" }, team, [{ name: "worker" }]), false);
  assert.equal(session.isGeneralChild({ agent: "oracle", role: "main" }, team, [{ name: "oracle" }]), false, "a named specialist is not general");
  assert.equal(session.isGeneralChild({ agent: "delegate" }, { roles: { delegate: "main" } }, [delegate]), true, "team.roles can make delegate a main-model agent");
  const pick = item => session.isGeneralChild(item, team, [delegate]);
  const g = { agent: "delegate", role: "main" };
  assert.equal(siblings.generalPeak({ tasks: [g, g, { agent: "scout" }] }, pick), 2);
  assert.equal(siblings.generalPeak({ chain: [g, g, g] }, pick), 1, "chain steps run one after another");
  assert.equal(siblings.generalPeak({ chain: [{ parallel: [g, g, g] }] }, pick), 3);
  assert.equal(siblings.generalPeak({ chain: [{ parallel: g }] }, pick), Infinity, "a dynamic parallel step has no count");
  assert.equal(siblings.generalPeak({ agent: "delegate", role: "main", task: "x" }, pick), 1);
});

test("a named model is used only when it has credentials and the paid-vendor rule allows it", () => {
  const available = [{ provider: "openrouter", id: "org/executor-fixture", fullId: route }, { provider: "deepseek", id: "deepseek-flash", fullId: "deepseek/deepseek-flash" }, { provider: "openai", id: "gpt-5-fixture", fullId: "openai/gpt-5-fixture" }];
  const sessionModel = { provider: "openrouter", id: "org/executor-fixture" };
  const named = value => session.resolveNamedModel(value, available, sessionModel, "block");
  assert.deepEqual(named("deepseek/deepseek-flash"), { model: { provider: "deepseek", id: "deepseek-flash" } });
  assert.deepEqual(named("deepseek/deepseek-flash:high"), { model: { provider: "deepseek", id: "deepseek-flash" } }, "the thinking suffix is dropped; the launch sets the level");
  assert.deepEqual(named("deepseek-flash"), { model: { provider: "deepseek", id: "deepseek-flash" } }, "a bare id that names one model");
  assert.match(named("deepseek/not-listed").reason, /not among the models with credentials/);
  assert.match(named("nothing").reason, /names no single available model/);
  assert.match(named("openai/gpt-5-fixture").reason, /subscription/, "a paid GPT route is refused");
  assert.deepEqual(session.resolveNamedModel("openai/gpt-5-fixture", available, sessionModel, "allow"), { model: { provider: "openai", id: "gpt-5-fixture" } });
  assert.match(session.resolveNamedModel("deepseek/deepseek-flash", [], sessionModel, "block").reason, /no model list/);
  assert.match(named(7).reason, /provider\/id text/);
});

test("two general sub-agents run at once, a third is refused naming the two, and a finished one frees a slot", { timeout: 90_000 }, async t => {
  const f = fixture(t, { ...quiet, childDelayMs: 2500, startBarrier: 2 });
  // The job tracker lists a run as soon as the launcher announces it; the fixture has no tracker.
  f.pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, info => f.state.asyncJobs.set(info.id, { asyncId: info.id, status: "running" }));
  const launch = () => f.executor.executePublic("g-" + Math.random().toString(36).slice(2), general(f, { async: true }), ctrl(), undefined, f.ctx);
  const first = await launch();
  const second = await launch();
  for (const result of [first, second]) {
    assert.notEqual(result.isError, true, text(result));
    assert.match(text(result), /General sub-agent model: openrouter\/org\/executor-fixture\./);
  }
  const third = await launch();
  assert.equal(third.isError, true, "the third call is refused");
  assert.match(text(third), /At most 2 general sub-agents run at once in a session\. 2 running now: /);
  assert.equal(text(third).match(/running now: (.*?)\./s)[1].split(", ").length, 2, "both running children are named");
  await awaitNativeBackground(f, first);
  await awaitNativeBackground(f, second);
  for (const result of [first, second]) f.state.asyncJobs.get(result.details.asyncId).status = "complete";
  const starts = f.records().filter(row => row.phase === "start"), ends = f.records().filter(row => row.phase === "end");
  assert.ok(starts.length === 2 && Math.max(...starts.map(row => row.timestamp)) < Math.min(...ends.map(row => row.timestamp)), "both children were running together");
  const fourth = await launch();
  assert.notEqual(fourth.isError, true, "a slot is free once both finished: " + text(fourth));
  await awaitNativeBackground(f, fourth);
});

test("one call cannot ask for more than two general sub-agents together, and legwork is not counted", { timeout: 60_000 }, async t => {
  const f = fixture(t, { ...quiet });
  const asks = (tasks, extra = {}) => f.executor.executePublic("g-" + Math.random().toString(36).slice(2), { tasks, async: true, context: "fresh", artifacts: false, ...extra }, ctrl(), undefined, f.ctx);
  const refused = await asks([{ task: "a" }, { task: "b" }, { task: "c" }]);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /This call would run 3 together; send at most 2/);
  assert.equal(f.hasLaunched(), false);
  const legwork = await asks([{ task: "a" }, { task: "b" }, { task: "c" }], { role: "legwork" });
  assert.notEqual(legwork.isError, true, "role:legwork children are not general: " + text(legwork));
  await awaitNativeBackground(f, legwork);
});

test("a sub-agent cannot start a general sub-agent", { timeout: 30_000 }, async t => {
  const f = fixture(t, { ...quiet });
  process.env.PI_SUBAGENT_DEPTH = "1";
  t.after(() => { delete process.env.PI_SUBAGENT_DEPTH; });
  const refused = await f.executor.executePublic("g-depth", general(f, { async: false }), ctrl(), undefined, f.ctx);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /cannot start another general sub-agent/);
  assert.equal(f.hasLaunched(), false);
});

test("the child runs on the model the call names when it has credentials, else on the session's model, and the result says which", { timeout: 60_000 }, async t => {
  const f = fixture(t, { ...quiet, models: [other, gpt] });
  const launched = argv => argv[argv.indexOf("--model") + 1].replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
  const run = async model => {
    const result = await f.executor.executePublic("g-model", general(f, { async: false, ...(model ? { model } : {}) }), ctrl(), undefined, f.ctx);
    assert.notEqual(result.isError, true, text(result));
    return { result, model: launched(f.records().filter(row => row.phase === "start").at(-1).argv) };
  };
  const named = await run("openrouter/org/other-fixture");
  assert.equal(named.model, "openrouter/org/other-fixture");
  assert.match(text(named.result), /General sub-agent model: openrouter\/org\/other-fixture\./);
  const unlisted = await run("openrouter/org/no-credentials");
  assert.equal(unlisted.model, route, "a model without credentials is never launched");
  assert.match(text(unlisted.result), /Requested model 'openrouter\/org\/no-credentials' was not used: .*not among the models with credentials/);
  assert.match(text(unlisted.result), /General sub-agent model: openrouter\/org\/executor-fixture\./);
  const paid = await run("openai/gpt-5-fixture");
  assert.equal(paid.model, route, "a paid GPT route stays refused");
  assert.match(text(paid.result), /was not used: .*subscription/);
  assert.equal((await run()).model, route, "no model named: the session's model");
});

test("a running foreground general child holds a slot too: with one in the foreground, one background is launched and the next is refused", { timeout: 90_000 }, async t => {
  const f = fixture(t, { ...quiet, childDelayMs: 2500 });
  f.pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, info => f.state.asyncJobs.set(info.id, { asyncId: info.id, status: "running" }));
  const call = extra => f.executor.executePublic("g-" + Math.random().toString(36).slice(2), general(f, extra), ctrl(), undefined, f.ctx);
  const foreground = call({ async: false });
  await new Promise(resolve => setTimeout(resolve, 400));
  const background = await call({ async: true });
  assert.notEqual(background.isError, true, text(background));
  const third = await call({ async: true });
  assert.equal(third.isError, true);
  assert.match(text(third), /2 running now: .*foreground/);
  const done = await foreground;
  assert.notEqual(done.isError, true, text(done));
  await awaitNativeBackground(f, background);
});

test("a general child launched by a workflow script (a delegated call) obeys the same depth rule and holds its slot", { timeout: 30_000 }, async t => {
  const f = fixture(t, { ...quiet });
  process.env.PI_SUBAGENT_DEPTH = "1";
  t.after(() => { delete process.env.PI_SUBAGENT_DEPTH; });
  const refused = await f.executor.executeDelegated("g-wf", general(f, { async: false }), ctrl(), undefined, f.ctx);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /cannot start another general sub-agent/);
});

test("the thinking level a child launches at, and the result reports, is one its model supports", { timeout: 60_000 }, async t => {
  const modelArg = f => f.records().filter(row => row.phase === "start").at(-1).argv[f.records().filter(row => row.phase === "start").at(-1).argv.indexOf("--model") + 1];
  const plain = fixture(t, { ...quiet, reasoning: false, sessionThinking: "high" });
  const a = await plain.executor.executePublic("g-think", general(plain, { async: false }), ctrl(), undefined, plain.ctx);
  assert.notEqual(a.isError, true, text(a));
  assert.equal(modelArg(plain), route, "a model that does not reason is launched with no level");
  assert.ok(!a.details.results.some(child => child.thinking && child.thinking !== "off"), JSON.stringify(a.details.results.map(child => child.thinking)));
  const reasoning = fixture(t, { ...quiet, reasoning: true, sessionThinking: "high" });
  await reasoning.executor.executePublic("g-think2", general(reasoning, { async: false }), ctrl(), undefined, reasoning.ctx);
  assert.equal(modelArg(reasoning), route + ":high", "a model that reasons keeps the session's level");
});

test("a model named in a mixed call runs the general sub-agent only: a helper sibling keeps its own route", { timeout: 90_000 }, async t => {
  const f = fixture(t, { ...quiet, models: [other], siblings: [{ name: "worker" }] });
  const result = await f.executor.executePublic("g-mixed", {
    tasks: [{ task: "Read the source and return a concise observation" }, { agent: "worker", role: "helper", task: "Read the source and return a concise observation" }],
    model: "openrouter/org/other-fixture", context: "fresh", async: true, artifacts: false, acceptance: { level: "none", reason: "Read-only fixture" } }, ctrl(), undefined, f.ctx);
  await awaitNativeBackground(f, result);
  const starts = f.records().filter(row => row.phase === "start");
  const models = starts.map(row => row.argv[row.argv.indexOf("--model") + 1].replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "")).sort();
  assert.deepEqual(models, [route, "openrouter/org/other-fixture"].sort(), "one child on the named model, the helper on the session's");
  assert.deepEqual(starts.map(row => row.role).sort(), ["helper", "main"], "the general child is told it is main, the helper that it is helper");
});

test("a registry that cannot be read is said so in the note for a named model", { timeout: 60_000 }, async t => {
  const f = fixture(t, { ...quiet, models: [other] });
  let reads = 0;
  const getAvailable = f.ctx.modelRegistry.getAvailable;
  f.ctx.modelRegistry.getAvailable = () => { if (reads++ === 0) throw new TypeError("registry offline"); return getAvailable(); };
  const result = await f.executor.executePublic("g-lookup", general(f, { model: "openrouter/org/other-fixture", async: false }), ctrl(), undefined, f.ctx);
  assert.match(text(result), /Requested model 'openrouter\/org\/other-fixture' was not used: the models with credentials could not be read \(TypeError\)/);
  assert.doesNotMatch(text(result), /registry offline/, "the failure's own text stays out of the note");
});

test("a chain's sequential general steps hold one slot while it runs, so a concurrent singleton is still admitted", () => {
  const isGeneral = item => session.isGeneralChild(item, none, [delegate]);
  const chain = { chain: [{ agent: "delegate", role: "main", task: "one" }, { agent: "delegate", role: "main", task: "two" }] };
  assert.equal(siblings.generalPeak(chain, isGeneral), 1);
  const slots = siblings.generalSlots(chain, isGeneral);
  assert.equal(slots.length, 2);
  const state = { asyncJobs: new Map() };
  const release = siblings.holdGeneral(state, slots, 1);
  assert.equal(siblings.refuseOverGeneralLimit(state, 1), undefined, "one slot is still free for a singleton");
  assert.match(siblings.refuseOverGeneralLimit(state, 2), /1 running now: foreground/, "a pair would not fit beside the chain");
  release();
  assert.equal(siblings.refuseOverGeneralLimit(state, 2), undefined, "released when the call returns");
});

test("a thinking level is lowered to the highest the model supports, never above the one asked, and a model that does not reason gets none", () => {
  const levels = { provider: "t", id: "partial", fullId: "t/partial", reasoning: true, thinkingLevelMap: { minimal: null, medium: null, high: null, xhigh: null } };
  const info = base => ({ ...levels, ...base });
  modelInfo.rememberModelThinkingLevels("t/partial", modelInfo.getSupportedThinkingLevels(info({})));
  assert.deepEqual(modelInfo.getSupportedThinkingLevels(info({})), ["off", "low"]);
  assert.equal(modelInfo.clampThinkingForModel("t/partial", "high"), "low", "an unsupported high drops to the highest supported below it");
  assert.equal(modelInfo.clampThinkingForModel("t/partial", "medium"), "low");
  assert.equal(modelInfo.clampThinkingForModel("t/partial", "low"), "low");
  assert.equal(modelInfo.clampThinkingForModel("t/partial:high", "high"), "low", "the suffix does not change which model is looked up");
  modelInfo.rememberModelThinkingLevels("t/partial", undefined);
  assert.equal(modelInfo.clampThinkingForModel("t/partial", "high"), "low", "a lookup with no metadata leaves what is known");
  modelInfo.rememberModelThinkingLevels("t/plain", ["off"]);
  assert.equal(modelInfo.clampThinkingForModel("t/plain", "xhigh"), "off");
  assert.equal(modelInfo.clampThinkingForModel("t/unknown", "xhigh"), "xhigh", "a model with no recorded levels keeps the level asked for");
  assert.equal(piArgs.applyThinkingSuffix("t/plain", "high"), "t/plain", "no suffix for a model that does not reason");
  assert.equal(piArgs.applyThinkingSuffix("t/plain:high", undefined), "t/plain", "an existing suffix is checked too");
  assert.equal(piArgs.applyThinkingSuffix("t/partial:high", undefined), "t/partial:low");
  assert.equal(piArgs.applyThinkingSuffix("t/partial", "high"), "t/partial:low");
  assert.equal(piArgs.applyThinkingSuffix("t/partial:low", "high"), "t/partial:low", "an existing suffix wins unless replaced");
  assert.equal(piArgs.applyThinkingSuffix("t/partial:low", "high", true), "t/partial:low");
  assert.equal(piArgs.applyThinkingSuffix("t/unknown:medium", undefined), "t/unknown:medium");
  assert.equal(piArgs.applyThinkingSuffix("t/unknown", "off"), "t/unknown");
  assert.equal(piArgs.applyThinkingSuffix("t/unknown:high", "off", true), "t/unknown");
});
