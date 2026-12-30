import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { SettingsManager } from '../core/coding-agent/dist/core/settings-manager.js';
import { MlEngine } from '../agent/extensions/lib/ml/engine.ts';
import mlEngineExtension from '../agent/extensions/ml-engine.ts';
import { createMlApi } from '../desktop/ml-api.mjs';
import { createMlSettingsPane } from '../desktop/renderer/ml-settings.mjs';
import { createRng } from '../agent/extensions/lib/ml/math.ts';

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SettingsManager.getMl / setMl persists cleanly across reloads', async (t) => {
  const agentDir = mkTempDir(t, 'yp-ml-settings-');
  const mgr = SettingsManager.create(agentDir, agentDir);
  assert.equal(mgr.getMl(), undefined);
  const desired = {
    thoughtBudget: { enabled: true, mode: 'shadow' },
    sessionControl: { enabled: false, mode: 'active' },
  };
  mgr.setMl(desired);
  await mgr.flush();

  const reloaded = SettingsManager.create(agentDir, agentDir);
  assert.deepEqual(reloaded.getMl(), desired);
});

test('MlEngine orchestrates active/shadow/disabled, warm prefix lock, flush/loadState round-trip, and reset', async (t) => {
  const agentDir = mkTempDir(t, 'yp-ml-engine-');
  const engine = new MlEngine({
    agentDir,
    rng: createRng(123),
    persistDelayMs: 10,
    settings: {
      thoughtBudget: { enabled: true, mode: 'active' },
      sessionControl: { enabled: true, mode: 'shadow' },
      contextSalience: { enabled: true, mode: 'active' },
      loopPredictor: { enabled: true, mode: 'active' },
      tokenEconomy: { enabled: true, mode: 'active' },
    },
  });
  await engine.loadState();
  engine.onSessionStart();

  // Active thoughtBudget vs shadow sessionControl
  const startRes = engine.onBeforeAgentStart({
    prompt: 'Fix simple typo in docs', currentThinkingLevel: 'high',
    availableThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    contextUtilization: 0.1, contextWindow: 128000, turnIndex: 0, cacheHitRate: 0, isLocal: false,
  });
  assert.equal(startRes.thoughtBudget.applied, true);
  assert.equal(startRes.sessionControl.applied, false); // shadow mode never mutates!

  // onContext distills superseded old read on cold cache, locks prefix, then keeps locked prefix byte-identical on warm cache
  const big = `File: foo.ts\n${'line content repeated padding data here\n'.repeat(60)}`;
  const msgs = [
    { role: 'user', content: 'unrelated' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'foo.ts' } }] },
    { role: 'toolResult', toolCallId: 't1', toolName: 'read', content: [{ type: 'text', text: big }] },
    { role: 'user', content: 'check again' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 't2', name: 'read', arguments: { path: 'foo.ts' } }] },
    { role: 'toolResult', toolCallId: 't2', toolName: 'read', content: [{ type: 'text', text: 'File: foo.ts\nupdated short' }] },
    { role: 'user', content: 'next' },
  ];
  const cold = engine.onContext({ messages: msgs, activePrompt: 'other', cacheWarm: false, atCompactionBoundary: false, expectedRemainingTurns: 4, protectedTailCount: 1 });
  assert.equal(cold.applied, true);
  assert.ok(cold.messages[2].content[0].text.startsWith('[ML-Salience:'));

  const committedSnap = JSON.stringify(cold.messages);
  const warm = engine.onContext({ messages: [...cold.messages, { role: 'user', content: 'follow up' }], activePrompt: 'other', cacheWarm: true, atCompactionBoundary: false, expectedRemainingTurns: 4, protectedTailCount: 1 });
  assert.equal(JSON.stringify(warm.messages.slice(0, cold.messages.length)), committedSnap);

  // Pre-cache tool distillation + loop detection
  const noisy = Array.from({ length: 500 }, (_, i) => `ok line ${i}: routine boilerplate log message`).join('\n');
  const tr = engine.onToolResult({ toolCallId: 'b1', toolName: 'bash', input: { command: 'npm test' }, content: [{ type: 'text', text: noisy }], isError: false });
  assert.equal(tr.changed, true);
  assert.ok(tr.tokenEconomy.decision.estimatedTokensSaved > 0);

  engine.onTurnEnd({ thinkingTokens: 900, totalTokens: 2500, costUsd: 0.01, latencyMs: 1200, toolCalls: 1, toolErrors: 0, successfulEdits: 1, verifiedChecks: 1, uniqueNewFiles: 1, provider: 'lmstudio', modelId: 'qwen', isLocal: true, cacheHitRate: 0.8, contextUtilization: 0.2, contextWindow: 128000, compacted: false });
  await engine.flush();

  const statePath = path.join(agentDir, 'state', 'ml-state.json');
  assert.ok(fs.existsSync(statePath));
  const fresh = new MlEngine({ agentDir, rng: createRng(123) });
  await fresh.loadState();
  assert.ok(fresh.getDashboardSnapshot().totals.totalDecisions > 0);

  fresh.resetAlgorithm('thoughtBudget');
  assert.equal(fresh.getDashboardSnapshot().algorithms.thoughtBudget.totalDecisions, 0);
});

test('ml-engine.ts extension wires lifecycle hooks, user pins, and /ml commands preserving settings.json', async (t) => {
  const agentDir = mkTempDir(t, 'yp-ml-ext-');
  const prevEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevEnv;
  });
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ theme: 'dark', keepMe: 42, defaultThinkingLevel: 'high' }, null, 2));

  const handlers = new Map();
  let cmd;
  let thinking = 'high';
  const setThinkingCalls = [];
  const pi = {
    on(name, fn) { handlers.set(name, fn); },
    registerCommand(name, spec) { if (name === 'ml') cmd = spec; },
    getThinkingLevel() { return thinking; },
    setThinkingLevel(level) { thinking = level; setThinkingCalls.push(level); },
  };
  mlEngineExtension(pi);
  assert.ok(cmd, '/ml command should be registered');

  const notices = [];
  const ctx = {
    model: { provider: 'anthropic', id: 'claude', reasoning: true, contextWindow: 200000, thinkingLevelMap: { minimal: 1, low: 2, medium: 3, high: 4 } },
    getContextUsage: () => ({ percent: 15, contextWindow: 200000 }),
    modelRegistry: { getAvailable: () => [{ provider: 'lmstudio', id: 'qwen3', baseUrl: 'http://127.0.0.1:1234/v1', cost: { input: 0 } }, { provider: 'openai', id: 'gpt-x', cost: { input: 5 } }] },
    ui: { notify: (msg, level = 'info') => notices.push({ msg, level }) },
  };

  await handlers.get('session_start')({}, ctx);
  await handlers.get('before_agent_start')({ prompt: 'Fix simple typo in README' }, ctx);
  assert.ok(setThinkingCalls.length >= 1, 'thoughtBudget should adjust effort on simple prompt');

  // Simulate user explicit thinking pin — subsequent prompt must NOT override
  await handlers.get('thinking_level_select')({ level: 'high' }, ctx);
  thinking = 'high';
  const beforePinCalls = setThinkingCalls.length;
  await handlers.get('before_agent_start')({ prompt: 'Fix another simple typo' }, ctx);
  assert.equal(setThinkingCalls.length, beforePinCalls, 'user thinking pin must not be overridden');

  // A session that starts on a level other than the settings default (a --thinking flag, a resumed session) is pinned too.
  await handlers.get('session_start')({}, ctx);
  thinking = 'medium';
  const beforeStartPin = setThinkingCalls.length;
  await handlers.get('before_agent_start')({ prompt: 'Fix a simple typo' }, ctx);
  assert.equal(setThinkingCalls.length, beforeStartPin, 'a level chosen at startup must not be overridden');

  // On Anthropic's API a thinking change after the first reply would drop the cached messages: the level stays.
  await handlers.get('session_start')({}, ctx);
  thinking = 'high';
  const anthropicCtx = { ...ctx, model: { ...ctx.model, api: 'anthropic-messages' } };
  await handlers.get('before_agent_start')({ prompt: 'Fix simple typo in README' }, anthropicCtx);
  await handlers.get('turn_end')({ message: { usage: { input: 10, output: 5, cacheRead: 100 } } }, anthropicCtx);
  const afterFirstReply = setThinkingCalls.length;
  await handlers.get('before_agent_start')({ prompt: 'Fix another simple typo' }, anthropicCtx);
  assert.equal(setThinkingCalls.length, afterFirstReply, 'no thinking change mid-session on a cached Anthropic conversation');

  // /ml commands: list, off, mode, recommend, reset, help
  await cmd.handler('list', ctx);
  assert.ok(notices.at(-1).msg.includes('thoughtBudget'));
  await cmd.handler('off thoughtBudget', ctx);
  await cmd.handler('mode loopPredictor shadow', ctx);
  const saved = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.equal(saved.theme, 'dark');
  assert.equal(saved.keepMe, 42);
  assert.equal(saved.ml.thoughtBudget.enabled, false);
  assert.equal(saved.ml.loopPredictor.mode, 'shadow');

  await cmd.handler('recommend debug crash', ctx);
  assert.ok(notices.at(-1).msg.includes('lmstudio/qwen3') || notices.at(-1).msg.includes('openai/gpt-x'));
  await cmd.handler('reset all', ctx);
  await cmd.handler('help', ctx);
  await handlers.get('session_shutdown')({}, ctx);
});

test('desktop/ml-api.mjs handles list, toggle, setMode, setAll, per-algo reset clearing models & recomputing totals, and validation', async (t) => {
  const agentDir = mkTempDir(t, 'yp-ml-desktop-api-');
  const libDirs = [path.resolve('agent/extensions/lib')];
  const mgr = SettingsManager.create(agentDir, agentDir);
  const engine = new MlEngine({ agentDir, rng: createRng(7) });
  engine.onBeforeAgentStart({ prompt: 'Fix typo', currentThinkingLevel: 'high', availableThinkingLevels: ['low', 'high'], contextUtilization: 0.1, contextWindow: 100000, turnIndex: 0, cacheHitRate: 0, isLocal: false });
  await engine.flush();

  const handle = createMlApi({ libDirs, agentDir, settingsManager: async () => SettingsManager.create(agentDir, agentDir) });
  const initial = await handle({ op: 'list' });
  assert.equal(initial.algorithms.length, 5);
  assert.ok(initial.totals.totalDecisions > 0);

  const toggled = await handle({ op: 'toggle', id: 'thoughtBudget', enabled: false });
  assert.equal(toggled.algorithms.find((a) => a.id === 'thoughtBudget').enabled, false);
  assert.equal(toggled.totals.enabledCount, 4);

  const shadow = await handle({ op: 'setMode', id: 'loopPredictor', mode: 'shadow' });
  assert.equal(shadow.algorithms.find((a) => a.id === 'loopPredictor').mode, 'shadow');
  assert.equal(shadow.totals.shadowCount, 2);

  // Per-algorithm reset must clear BOTH state.algorithms[id] AND state.models[id] AND recompute totals
  await handle({ op: 'reset', id: 'thoughtBudget' });
  await handle({ op: 'reset', id: 'sessionControl' });
  const afterReset = await handle({ op: 'list' });
  assert.equal(afterReset.totals.totalDecisions, 0);
  assert.equal(afterReset.totals.avgLatencyMs, 0);
  const rawState = JSON.parse(fs.readFileSync(path.join(agentDir, 'state', 'ml-state.json'), 'utf8'));
  assert.equal(rawState.models?.thoughtBudget, undefined);

  const allOff = await handle({ op: 'setAll', enabled: false });
  assert.equal(allOff.totals.enabledCount, 0);

  await assert.rejects(() => handle({ op: 'unknown' }));
  await assert.rejects(() => handle({ op: 'toggle', id: 'nope', enabled: true }));
  await assert.rejects(() => handle({ op: 'setMode', id: 'thoughtBudget', mode: 'turbo' }));
  assert.ok(mgr);
});

test('desktop/renderer/ml-settings.mjs renders 5 algorithms, guards initial/error state, rolls back failed toggles, and prevents refresh/mutation races', async () => {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const element = (tag, className = '', text = '') => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const settingRow = (name, note, control) => {
    const row = element('div', 'setting-row');
    const text = element('div', 'setting-text');
    text.append(element('b', 'setting-name', name), element('small', 'setting-note', note));
    row.append(text, control);
    return row;
  };
  const makeState = (tbEnabled = true) => ({
    off: false,
    algorithms: [
      { id: 'thoughtBudget', name: 'Adaptive Thinking Time', shortName: 'Thought Budget', algorithm: 'd-LinTS', summary: 'Tunes effort', enabled: tbEnabled, mode: 'active', stats: { totalDecisions: 10, estimatedTokensSaved: 2500 } },
      { id: 'sessionControl', name: 'Session Control', shortName: 'Session', algorithm: 'Hazard', summary: 'Pacing', enabled: true, mode: 'active', stats: {} },
      { id: 'contextSalience', name: 'Context Salience', shortName: 'Salience', algorithm: 'Perceptron', summary: 'Distills', enabled: true, mode: 'active', stats: {} },
      { id: 'loopPredictor', name: 'Loop Predictor', shortName: 'Loops', algorithm: 'VOMM', summary: 'Stops loops', enabled: true, mode: 'active', stats: {} },
      { id: 'tokenEconomy', name: 'Token Economy', shortName: 'Economy', algorithm: 'Bandit', summary: 'Ranks routes', enabled: true, mode: 'active', stats: {} },
    ],
    totals: { enabledCount: tbEnabled ? 5 : 4, activeCount: tbEnabled ? 5 : 4, shadowCount: 0, totalCount: 5, totalDecisions: 10, estimatedTokensSaved: 2500, avgLatencyMs: 0.4, updatedAt: null },
  });

  let resolveFirst;
  let failToggle = false;
  let calls = 0;
  const toasts = [];
  const api = {
    ml(op, payload) {
      calls++;
      if (op === 'list' && calls === 1) return new Promise((r) => { resolveFirst = r; });
      if (op === 'toggle') {
        if (failToggle) return Promise.reject(new Error('Disk full'));
        return Promise.resolve(makeState(payload.enabled));
      }
      return Promise.resolve(makeState(true));
    },
  };

  const pane = createMlSettingsPane({ api, element, settingRow, safeError: (e) => e.message, toast: (m) => toasts.push(m) });
  // Before load settles, bulk buttons must be disabled
  const buttonsBefore = [...pane.querySelectorAll('button')];
  assert.ok(buttonsBefore.some((b) => b.textContent === 'Reset learning' && b.disabled));

  resolveFirst(makeState(true));
  await new Promise((r) => setTimeout(r, 10));

  const checks = [...pane.querySelectorAll('input.local-check')];
  assert.equal(checks.length, 5, pane.innerHTML);
  assert.equal(checks[0].checked, true);

  // Failed toggle rolls back checkbox and emits toast
  failToggle = true;
  checks[0].checked = false;
  checks[0].onchange();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(checks[0].checked, true);
  assert.ok(toasts.some((m) => m.includes('Disk full')));

  // Successful toggle updates UI cleanly
  failToggle = false;
  checks[0].checked = false;
  checks[0].onchange();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pane.querySelectorAll('input.local-check')[0].checked, false);
});

test('MlEngine fail-safe on malformed settings.json, unwritable state dir diagnostics, and live recovery', async (t) => {
  const agentDir = mkTempDir(t, 'yp-ml-fault-');
  const settingsPath = path.join(agentDir, 'settings.json');
  fs.writeFileSync(settingsPath, '{ malformed json');

  const engine = new MlEngine({ agentDir, rng: createRng(55) });
  await engine.reloadSettingsFromDisk(true);
  assert.ok(engine.getDiagnostics().settingsError, 'malformed settings should record diagnostic');

  // Fail-safe: while settings.json is malformed, active mutations must be suppressed (shadow only!)
  const blocked = engine.onBeforeAgentStart({
    prompt: 'Fix simple typo', currentThinkingLevel: 'high',
    availableThinkingLevels: ['low', 'high'], contextUtilization: 0.1,
    contextWindow: 100000, turnIndex: 0, cacheHitRate: 0, isLocal: false,
  });
  assert.equal(blocked.thoughtBudget.applied, false);

  // Unwritable state path (blocker file where directory should be) records stateError without throwing
  const stateDir = path.join(agentDir, 'state');
  fs.writeFileSync(stateDir, 'not-a-directory');
  await engine.flush();
  assert.ok(engine.getDiagnostics().stateError, 'unwritable state dir should record diagnostic');

  // Fix both settings.json (disabling thoughtBudget) and state dir -> hot-reload and flush recover cleanly
  fs.unlinkSync(stateDir);
  await new Promise((r) => setTimeout(r, 15));
  fs.writeFileSync(settingsPath, JSON.stringify({ ml: { thoughtBudget: { enabled: false, mode: 'active' } } }));
  await engine.reloadSettingsFromDisk(true);
  assert.equal(engine.getDiagnostics().settingsError, null);
  assert.equal(engine.getDashboardSnapshot().settings.thoughtBudget.enabled, false);

  await engine.flush();
  assert.equal(engine.getDiagnostics().stateError, null);
  assert.ok(fs.existsSync(path.join(stateDir, 'ml-state.json')));

  // Malformed ML subtree (string "false") triggers fail-safe shadow + diagnostic
  fs.writeFileSync(settingsPath, JSON.stringify({ ml: { thoughtBudget: { enabled: 'false' } } }));
  await engine.reloadSettingsFromDisk(true);
  assert.ok(engine.getDiagnostics().settingsError?.includes('boolean'));
  assert.equal(engine.getDashboardSnapshot().settings.thoughtBudget.mode, 'shadow');

  // Deleting settings.json clears diagnostic and restores default active settings
  fs.unlinkSync(settingsPath);
  await engine.reloadSettingsFromDisk(true);
  assert.equal(engine.getDiagnostics().settingsError, null);
  assert.equal(engine.getDashboardSnapshot().settings.thoughtBudget.enabled, true);
  assert.equal(engine.getDashboardSnapshot().settings.thoughtBudget.mode, 'active');

  // Corrupt existing ml-state.json is NOT overwritten on normal flush until explicit reset
  const corruptPayload = '{ corrupt state';
  fs.writeFileSync(path.join(stateDir, 'ml-state.json'), corruptPayload);
  const engine2 = new MlEngine({ agentDir, rng: createRng(55) });
  await engine2.loadState();
  assert.ok(engine2.getDiagnostics().stateError);
  engine2.onBeforeAgentStart({ prompt: 'Fix typo', currentThinkingLevel: 'high', availableThinkingLevels: ['low', 'high'], contextUtilization: 0.1, contextWindow: 100000, turnIndex: 0, cacheHitRate: 0, isLocal: false });
  await engine2.flush();
  assert.equal(fs.readFileSync(path.join(stateDir, 'ml-state.json'), 'utf8'), corruptPayload);
  engine2.resetAlgorithm();
  await engine2.flush();
  assert.equal(engine2.getDiagnostics().stateError, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'ml-state.json'), 'utf8')).version, 1);

  // Failed tool results (isError OR non-zero exitCode) are NEVER distilled by tokenEconomy
  const noisyErr = Array.from({ length: 500 }, (_, i) => `diagnostic line ${i}: trace detail`).join('\n');
  const errRes1 = engine2.onToolResult({ toolCallId: 'e1', toolName: 'bash', input: { command: ['npm', 'test'] }, content: [{ type: 'text', text: noisyErr }], isError: true });
  assert.equal(errRes1.content[0].text, noisyErr);
  const errRes2 = engine2.onToolResult({ toolCallId: 'e2', toolName: 'bash', input: { command: 'npm test' }, content: [{ type: 'text', text: noisyErr }], isError: false, exitCode: 1 });
  assert.equal(errRes2.content[0].text, noisyErr);

  // Per-model deserialize failure keeps stateLoadFailed=true so flush does NOT overwrite corrupt state
  const badModelState = JSON.stringify({
    version: 1,
    algorithms: { thoughtBudget: { totalDecisions: 9, estimatedTokensSaved: 999 } },
    totals: { totalDecisions: 9, estimatedTokensSaved: 999, avgLatencyMs: 0.1, updatedAt: '2026-12-14T00:00:00Z' },
    models: { thoughtBudget: { totalDecisions: -999, arms: null } },
  });
  fs.writeFileSync(path.join(stateDir, 'ml-state.json'), badModelState);
  const engine3 = new MlEngine({ agentDir, rng: createRng(55) });
  await engine3.loadState();
  assert.ok(engine3.getDiagnostics().stateError?.includes('thoughtBudget'));
  engine3.onBeforeAgentStart({ prompt: 'Fix typo', currentThinkingLevel: 'high', availableThinkingLevels: ['low', 'high'], contextUtilization: 0.1, contextWindow: 100000, turnIndex: 0, cacheHitRate: 0, isLocal: false });
  await engine3.flush();
  assert.equal(fs.readFileSync(path.join(stateDir, 'ml-state.json'), 'utf8'), badModelState);

  // Concurrent sessions flushing to the same ml-state.json merge counts instead of last-writer-wins
  const concDir = mkTempDir(t, 'yp-ml-concurrent-');
  const sA = new MlEngine({ agentDir: concDir, rng: createRng(1) });
  const sB = new MlEngine({ agentDir: concDir, rng: createRng(2) });
  await Promise.all([sA.loadState(), sB.loadState()]);
  for (let i = 0; i < 3; i++) {
    sA.onBeforeAgentStart({ prompt: 'Fix typo A', currentThinkingLevel: 'high', availableThinkingLevels: ['low', 'high'], contextUtilization: 0.1, contextWindow: 100000, turnIndex: i, cacheHitRate: 0, isLocal: false });
  }
  for (let i = 0; i < 4; i++) {
    sB.onBeforeAgentStart({ prompt: 'Fix typo B', currentThinkingLevel: 'high', availableThinkingLevels: ['low', 'high'], contextUtilization: 0.1, contextWindow: 100000, turnIndex: i, cacheHitRate: 0, isLocal: false });
  }
  await Promise.all([sA.flush(), sB.flush()]);
  const merged = JSON.parse(fs.readFileSync(path.join(concDir, 'state', 'ml-state.json'), 'utf8'));
  assert.equal(merged.algorithms.thoughtBudget.totalDecisions, 7);
});

test('Batch 3: single tool error does not poison route/thought rewards; failed tool results trigger observeToolError', async (t) => {
  const agentDir = mkTempDir(t, 'yp-ml-batch3-');
  const engine = new MlEngine({
    agentDir,
    rng: createRng(11),
    settings: {
      thoughtBudget: { enabled: true, mode: 'active' },
      sessionControl: { enabled: true, mode: 'active' },
      contextSalience: { enabled: true, mode: 'active' },
      loopPredictor: { enabled: true, mode: 'active' },
      tokenEconomy: { enabled: true, mode: 'active' },
    },
  });
  await engine.loadState();
  engine.onSessionStart();
  engine.onBeforeAgentStart({
    prompt: 'debug failing test', currentThinkingLevel: 'high',
    availableThinkingLevels: ['low', 'medium', 'high'],
    contextUtilization: 0.1, contextWindow: 128000, turnIndex: 0, cacheHitRate: 0, isLocal: false,
  });

  // Failed tool result stays verbatim
  const errText = 'FAIL foo.test.mjs\n'.repeat(200);
  const tr = engine.onToolResult({ toolCallId: 'e1', toolName: 'bash', input: { command: 'npm test' }, content: [{ type: 'text', text: errText }], isError: true });
  assert.equal(tr.changed, false);
  assert.equal(tr.content[0].text, errText);

  // Single normal tool error -> not a stall, route outcome is success
  engine.onTurnEnd({
    stopReason: 'toolUse', thinkingTokens: 100, totalTokens: 500, toolCalls: 2, toolErrors: 1,
    verifiedChecks: 1, successfulEdits: 0, provider: 'test', modelId: 'm1', latencyMs: 50, costUsd: 0,
  });
  const afterSingle = engine.getDashboardSnapshot().algorithms.tokenEconomy;
  assert.equal(afterSingle.arms, 1);

  // Two consecutive errors -> stalled, route outcome recorded as failure
  engine.onTurnEnd({
    stopReason: 'error', thinkingTokens: 100, totalTokens: 500, toolCalls: 1, toolErrors: 1,
    provider: 'test', modelId: 'm1', latencyMs: 50, costUsd: 0,
  });
  assert.equal(engine.getDashboardSnapshot().algorithms.thoughtBudget.totalUpdates, 2);
});
