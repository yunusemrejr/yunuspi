#!/usr/bin/env node
/**
 * Reproducible, zero-network harness performance benchmark.
 * Usage: node scripts/benchmark-harness.mjs [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { completeSimple } from '@yunuspi/ai/compat';

const root = path.resolve(import.meta.dirname, '..');
const jsonMode = process.argv.includes('--json');

const percentile = (values, fraction) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
};
const round = (n, digits = 2) => Number(n.toFixed(digits));

const savedEnv = { ...process.env };
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-bench-'));

const MIXED_EFFORT_CORPUS = [
  // 5 Tier-0 bounded mechanical prompts
  { tier: 'tier-0', prompt: 'Fix typo in README.md' },
  { tier: 'tier-0', prompt: 'Format indentation in one-line comment' },
  { tier: 'tier-0', prompt: 'Simple whitespace cleanup' },
  { tier: 'tier-0', prompt: 'Fix spelling mistake in docs header' },
  { tier: 'tier-0', prompt: 'Run prettier formatting on one file' },
  // 5 Tier-1 bounded single-file/one-line prompts
  { tier: 'tier-1', prompt: 'Add a small helper comment in one file' },
  { tier: 'tier-1', prompt: 'Make a single-file update to export the constant' },
  { tier: 'tier-1', prompt: 'Simple rename of local constant in one file' },
  { tier: 'tier-1', prompt: 'Add a small JSDoc note in one-line header' },
  { tier: 'tier-1', prompt: 'Simple flag check in one file' },
  // 10 Tier-2/3 complex/critical prompts
  { tier: 'tier-2/3', prompt: 'Debug the intermittent race condition in worker queue' },
  { tier: 'tier-2/3', prompt: 'Migrate authentication credentials and billing schema' },
  { tier: 'tier-2/3', prompt: 'Architect a distributed cache with failover across services' },
  { tier: 'tier-2/3', prompt: 'Investigate deadlock and root cause in session shutdown' },
  { tier: 'tier-2/3', prompt: 'Overhaul the parser across multiple subsystems' },
  { tier: 'tier-2/3', prompt: 'Audit security authorization boundaries for production deploy' },
  { tier: 'tier-2/3', prompt: 'Compare architectural trade-offs for concurrent writes' },
  { tier: 'tier-2/3', prompt: 'Redesign the end-to-end telemetry pipeline' },
  { tier: 'tier-2/3', prompt: 'Investigate memory leak and performance regression' },
  { tier: 'tier-2/3', prompt: 'Refactor core.ts and worker.ts to fix protocol invariant' },
];

async function benchEffortFastPath() {
  const { default: registerCostGovernor } = await import(pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href);
  const decisionModel = {
    provider: 'openrouter',
    id: 'deepseek/deepseek-v4-flash',
    api: 'openai-completions',
    maxTokens: 1200,
    contextWindow: 128_000,
    reasoning: true,
    cost: { input: 0.1, cacheRead: 0.01 },
  };
  const sessionModel = {
    provider: 'deepseek',
    id: 'deepseek-chat',
    reasoning: true,
    contextWindow: 1_000_000,
    cost: { input: 0.3, cacheRead: 0.006 },
  };

  async function runMode(fastPathEnabled) {
    const dir = fs.mkdtempSync(path.join(tempRoot, `effort-${fastPathEnabled ? 'on' : 'off'}-`));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ team: { decision: 'openrouter/deepseek/deepseek-v4-flash' } }));
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_JEV = 'on';
    process.env.PI_COST_BUDGET_USD = 'off';
    delete process.env.PI_OFFLINE;
    delete process.env.PI_DECISIONS_SENSITIVE;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PIJEV_EFFORT;
    delete process.env.PI_EFFORT_POLICY;
    delete process.env.PI_ADAPTIVE_EFFORT;
    delete process.env.PI_CONTEXT_GOVERNOR;
    if (fastPathEnabled) delete process.env.PI_EFFORT_FAST_PATH;
    else process.env.PI_EFFORT_FAST_PATH = '0';

    let auxCalls = 0;
    let tier0AuxCalls = 0;
    let tier1AuxCalls = 0;
    const latencies = [];
    const tier01Latencies = [];

    for (let i = 0; i < MIXED_EFFORT_CORPUS.length; i++) {
      const item = MIXED_EFFORT_CORPUS[i];
      const hooks = new Map();
      let thinking = 'high';
      const pi = {
        on(ev, fn) {
          if (!hooks.has(ev)) hooks.set(ev, []);
          hooks.get(ev).push(fn);
        },
        registerTool() {},
        registerCommand() {},
        appendEntry() {},
        getThinkingLevel: () => thinking,
        setThinkingLevel: (level) => { thinking = level; },
      };
      registerCostGovernor(pi);
      const ctx = {
        hasUI: false,
        model: sessionModel,
        cwd: dir,
        sessionManager: { getSessionId: () => `bench-effort-${fastPathEnabled}-${i}`, getBranch: () => [], appendCustomEntry() {} },
        modelRegistry: {
          getAvailable: () => [decisionModel],
          completeSimple: async () => {
            auxCalls += 1;
            if (item.tier === 'tier-0') tier0AuxCalls += 1;
            if (item.tier === 'tier-1') tier1AuxCalls += 1;
            // Simulated 15ms aux-model round-trip
            await new Promise((r) => setTimeout(r, 15));
            return { stopReason: 'stop', content: [{ type: 'text', text: '{"simple":0.94,"deep":0.04}' }], usage: { input: 30 } };
          },
        },
      };
      for (const h of hooks.get('session_start') ?? []) h({ type: 'session_start' }, ctx);
      const t0 = performance.now();
      for (const h of hooks.get('input') ?? []) h({ type: 'input', source: 'interactive', text: item.prompt }, ctx);
      for (const h of hooks.get('before_agent_start') ?? []) await h({ type: 'before_agent_start', prompt: item.prompt, systemPrompt: 'system '.repeat(200) }, ctx);
      const dt = performance.now() - t0;
      latencies.push(dt);
      if (item.tier === 'tier-0' || item.tier === 'tier-1') tier01Latencies.push(dt);
    }

    const tier0Total = MIXED_EFFORT_CORPUS.filter((x) => x.tier === 'tier-0').length;
    const tier1Total = MIXED_EFFORT_CORPUS.filter((x) => x.tier === 'tier-1').length;
    const tier01AuxCalls = tier0AuxCalls + tier1AuxCalls;
    return {
      fastPathEnabled,
      prompts: MIXED_EFFORT_CORPUS.length,
      auxCalls,
      tier0AuxCalls,
      tier1AuxCalls,
      tier01AuxCalls,
      tier0AvoidanceRate: round(1 - tier0AuxCalls / tier0Total, 4),
      tier1AvoidanceRate: round(1 - tier1AuxCalls / tier1Total, 4),
      mechanicalAvoidanceRate: round(1 - tier01AuxCalls / (tier0Total + tier1Total), 4),
      overallAvoidanceRate: round(1 - auxCalls / MIXED_EFFORT_CORPUS.length, 4),
      p50Ms: round(percentile(latencies, 0.5)),
      p95Ms: round(percentile(latencies, 0.95)),
      tier01P50Ms: round(percentile(tier01Latencies, 0.5)),
      tier01P95Ms: round(percentile(tier01Latencies, 0.95)),
    };
  }

  const fastOn = await runMode(true);
  const fastOff = await runMode(false);
  return { name: 'effort-fast-path', status: 'ok', fastOn, fastOff };
}

async function benchContextWaitCap() {
  const { default: registerMicro, settleMicroAnalyses } = await import(pathToFileURL(path.join(root, 'agent/extensions/micro-intelligence.ts')).href);

  async function measure(waitCapMs, runs) {
    const dir = fs.mkdtempSync(path.join(tempRoot, `micro-${waitCapMs}-`));
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_MODEL_EXCLUSIONS_PATH = path.join(dir, 'exclusions.json');
    process.env.PI_PROVIDER_STATE_FILE = path.join(dir, 'health.json');
    process.env.PI_LEAN_GATES = 'on';
    process.env.PI_ADAPTIVE_EXECUTION = 'off';
    process.env.PI_PROMPT_ANALYSIS_CONTEXT_WAIT_MS = String(waitCapMs);
    delete process.env.PI_MICRO_INTELLIGENCE;
    delete process.env.PI_SUBAGENT_CHILD;

    const model = {
      provider: 'bench-fixture',
      id: 'advisor',
      name: 'Benchmark advisor',
      api: 'openai-completions',
      baseUrl: 'https://synthetic.invalid/v1',
      contextWindow: 65536,
      maxTokens: 16384,
      reasoning: true,
      input: ['text'],
      thinkingLevelMap: { off: null },
      compat: { supportsReasoningEffort: true, maxTokensField: 'max_completion_tokens' },
      cost: { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 },
    };
    const answer = JSON.stringify({ intent: 'Bench inspect', taskLabel: 'Bench', confidence: 0.9, explicitConstraints: [] });
    const base = { id: 'bench', object: 'chat.completion.chunk', created: 1, model: 'advisor' };
    const sse = [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
    ].map((r) => `data: ${JSON.stringify(r)}\n\n`).join('') + 'data: [DONE]\n\n';

    const sessionId = `bench-micro-${waitCapMs}`;
    const hooks = new Map();
    const ctx = {
      cwd: dir,
      model,
      sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getBranch: () => [] },
      modelRegistry: {
        getAvailable: () => [model],
        find: () => model,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'synthetic-key' }),
        completeSimple: async (selected, context, options) => completeSimple(selected, context, {
          ...options,
          apiKey: 'synthetic-key',
          fetch: async (_url, init) => {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, 600);
              init.signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            if (init.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
          },
        }),
      },
      ui: { setStatus() {} },
    };

    registerMicro(
      { on: (n, h) => hooks.set(n, h), registerTool() {}, registerMessageRenderer() {}, events: { emit() {} }, sendMessage: async () => {} },
      { classify: () => undefined, warmup() {} },
    );
    if (!hooks.has('input') || !hooks.has('context')) {
      throw new Error('micro-intelligence benchmark failed to register input/context hooks');
    }
    await hooks.get('session_start')?.({ reason: 'new' }, ctx);

    const lifecycle = new AbortController();
    const stalls = [];
    try {
      const prompt = 'Inspect synthetic parser. Preserve API.';
      for (let i = 0; i < runs; i++) {
        const requestId = `req-${waitCapMs}-${i}`;
        const event = {
          source: 'interactive',
          text: prompt,
          originalText: prompt,
          requestId,
          turnId: `turn-${i}`,
          processId: 'bench-proc',
          sessionId,
          guardianOwnerId: `owner-${sessionId}`,
          signal: lifecycle.signal,
        };
        hooks.get('input')?.(event, ctx);
        const t0 = performance.now();
        await hooks.get('context')?.({
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          requestMessages: [{ requestId, turnId: event.turnId, messageIndex: 0 }],
        }, { ...ctx, signal: lifecycle.signal });
        stalls.push(performance.now() - t0);
        // Abort inflight between iterations so runs do not queue behind preflightChain
        lifecycle.abort(new Error('iteration complete'));
        await settleMicroAnalyses();
      }
      return { waitCapMs, runs, p50Ms: round(percentile(stalls, 0.5)), p95Ms: round(percentile(stalls, 0.95)) };
    } finally {
      lifecycle.abort(new Error('bench cleanup'));
      await hooks.get('session_shutdown')?.({}, ctx);
      await settleMicroAnalyses();
    }
  }

  // Note: reuse fresh lifecycle per iteration inside a helper when running >1 bounded runs
  async function measureIsolated(waitCapMs, runs) {
    const stalls = [];
    for (let i = 0; i < runs; i++) {
      const res = await measure(waitCapMs, 1);
      stalls.push(res.p95Ms);
    }
    return { waitCapMs, runs, p50Ms: round(percentile(stalls, 0.5)), p95Ms: round(percentile(stalls, 0.95)) };
  }

  const bounded = await measureIsolated(50, 3);
  const unbounded = await measureIsolated(8000, 1);
  return { name: 'micro-context-wait-cap', status: 'ok', simulatedAnalysisMs: 600, bounded, unbounded };
}

async function benchOptionalModule(relPath, runner) {
  const fullPath = path.join(root, relPath);
  if (!fs.existsSync(fullPath)) {
    return { status: 'skipped', reason: `${relPath} not present` };
  }
  const mod = await import(pathToFileURL(fullPath).href);
  return await runner(mod);
}

try {
  const results = {};
  results.effortFastPath = await benchEffortFastPath();
  results.contextWaitCap = await benchContextWaitCap();

  results.resumeSnapshot = await benchOptionalModule('agent/extensions/lib/resume-snapshot.ts', async (mod) => {
    const snapDir = fs.mkdtempSync(path.join(tempRoot, 'snap-'));
    const roundTrips = [];
    let crashRecovered = false;
    let staleDetected = false;
    if (typeof mod.writeResumeSnapshot === 'function' && typeof mod.readResumeSnapshot === 'function') {
      for (let i = 0; i < 20; i++) {
        const sessionId = `bench-session-${i}`;
        const snapshot = {
          version: 1,
          sessionId,
          cwd: snapDir,
          pid: 999999999,
          host: os.hostname(),
          status: 'active',
          objective: 'Benchmark durable resume snapshot',
          openSteps: ['Verify round-trip'],
          modifiedFiles: ['agent/extensions/cost-governor.ts'],
          verification: [{ command: 'node --test', status: 'passed', at: Date.now() }],
          blockers: [],
          gitHead: 'head-1',
          journalCursor: { taskSeq: i, updatedAt: Date.now() },
          updatedAt: Date.now(),
        };
        const t0 = performance.now();
        mod.writeResumeSnapshot(snapDir, snapshot);
        const loaded = mod.readResumeSnapshot(snapDir, sessionId);
        const interrupted = typeof mod.findLatestInterruptedSnapshot === 'function'
          ? mod.findLatestInterruptedSnapshot(snapDir, snapDir)
          : loaded;
        const reconciled = loaded && typeof mod.reconcileResumeSnapshot === 'function'
          ? mod.reconcileResumeSnapshot(loaded, { liveTaskSeq: i + 1, liveGitHead: 'head-2' })
          : undefined;
        roundTrips.push(performance.now() - t0);
        if (i === 0 && loaded?.sessionId === sessionId && interrupted?.sessionId === sessionId) {
          crashRecovered = Boolean(reconciled?.resumable);
          staleDetected = (reconciled?.staleNotes?.length ?? 0) === 2;
        }
      }
      return {
        name: 'resume-snapshot',
        status: 'ok',
        iterations: roundTrips.length,
        p50Ms: round(percentile(roundTrips, 0.5)),
        p95Ms: round(percentile(roundTrips, 0.95)),
        crashRecovered,
        staleDetected,
      };
    }
    return { name: 'resume-snapshot', status: 'skipped', reason: 'expected snapshot helpers not exported' };
  });

  results.systemPressure = await benchOptionalModule('agent/extensions/lib/system-pressure.ts', async (mod) => {
    const createMon = mod.createPressureMonitor;
    const probe = typeof createMon === 'function' ? createMon({ ttlMs: 2000 }) : mod.sampleSystemPressure;
    if (typeof probe !== 'function') {
      return { name: 'system-pressure', status: 'skipped', reason: 'expected telemetry function not exported' };
    }
    const tCold = performance.now();
    const first = probe({ force: true });
    const coldMs = round(performance.now() - tCold, 3);
    const cached = [];
    let sameSampledAt = true;
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const snap = probe();
      cached.push(performance.now() - t0);
      if (snap.sampledAt !== first.sampledAt) sameSampledAt = false;
    }
    let hysteresisOk = true;
    if (typeof mod.evaluatePressureLevel === 'function') {
      const base = { memAvailableMb: 8000, memUsedPct: 40, cpuLoadRatio: 0.4, psiMemorySome10: 0, psiCpuSome10: 0, gpuBusyPct: 0, gpuVramUsedPct: 0 };
      const entered = mod.evaluatePressureLevel({ ...base, memAvailableMb: 900 }, 'normal');
      const held = mod.evaluatePressureLevel({ ...base, memAvailableMb: 1200 }, entered);
      const exited = mod.evaluatePressureLevel({ ...base, memAvailableMb: 4500 }, held);
      hysteresisOk = entered === 'critical' && held === 'critical' && exited === 'normal';
    }
    let concurrencyOk = true;
    if (typeof mod.effectiveConcurrency === 'function') {
      concurrencyOk = mod.effectiveConcurrency(4, 'normal') === 4
        && mod.effectiveConcurrency(4, 'elevated') === 2
        && mod.effectiveConcurrency(4, 'high') === 1
        && mod.effectiveConcurrency(4, 'critical') === 0;
    }
    return {
      name: 'system-pressure',
      status: 'ok',
      coldMs,
      cachedP95Ms: round(percentile(cached, 0.95), 3),
      ttlCacheHit: sameSampledAt,
      hysteresisOk,
      concurrencyOk,
    };
  });

  results.recklessGuard = await benchOptionalModule('agent/extensions/lib/reckless-guard.ts', async (mod) => {
    const checkShell = mod.detectRecklessShellCommand ?? mod.assessRecklessCommand ?? mod.checkRecklessAction;
    const checkWrite = mod.detectRecklessWrite;
    if (typeof checkShell !== 'function') {
      return { name: 'reckless-guard', status: 'skipped', reason: 'expected guard function not exported' };
    }
    const shellCorpus = [
      { input: 'git commit --no-verify -m fix', expected: true },
      { input: 'chmod -R 777 /tmp/demo', expected: true },
      { input: 'npm test || true', expected: true },
      { input: 'kill -9 -1', expected: true },
      { input: 'git status', expected: false },
      { input: 'node --test tests/fast-paths.test.mjs', expected: false },
      { input: 'echo "git commit --no-verify"', expected: false },
      { input: 'rg -- "--no-verify" src/', expected: false },
    ];
    let tp = 0, fp = 0, fn = 0;
    const latencies = [];
    for (const row of shellCorpus) {
      const t0 = performance.now();
      const res = checkShell(row.input);
      latencies.push(performance.now() - t0);
      const flagged = Array.isArray(res) ? res.length > 0 : Boolean(res?.blocked ?? res?.reckless ?? res);
      if (flagged && row.expected) tp += 1;
      else if (flagged && !row.expected) fp += 1;
      else if (!flagged && row.expected) fn += 1;
    }
    if (typeof checkWrite === 'function') {
      const writeCorpus = [
        { file: 'src/app.ts', content: '   \n', opts: { existingBytes: 2048 }, expected: true },
        { file: 'src/app.ts', content: 'export const ok = 1;\n', opts: { existingBytes: 2048 }, expected: false },
      ];
      for (const row of writeCorpus) {
        const t0 = performance.now();
        const res = checkWrite(row.file, row.content, row.opts);
        latencies.push(performance.now() - t0);
        const flagged = Array.isArray(res) && res.length > 0;
        if (flagged && row.expected) tp += 1;
        else if (flagged && !row.expected) fp += 1;
        else if (!flagged && row.expected) fn += 1;
      }
    }
    return {
      name: 'reckless-guard',
      status: 'ok',
      samples: latencies.length,
      p95Ms: round(percentile(latencies, 0.95), 3),
      precision: tp + fp > 0 ? round(tp / (tp + fp), 4) : 1,
      recall: tp + fn > 0 ? round(tp / (tp + fn), 4) : 1,
    };
  });

  if (jsonMode) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    const rows = [
      '| Workload | Fast / Bounded | Baseline / Unbounded | Key Metric |',
      '| --- | --- | --- | --- |',
      `| Effort fast-path (20-prompt corpus) | p50 ${results.effortFastPath.fastOn.p50Ms}ms / p95 ${results.effortFastPath.fastOn.p95Ms}ms (Tier-0/1 p95 ${results.effortFastPath.fastOn.tier01P95Ms}ms) | p50 ${results.effortFastPath.fastOff.p50Ms}ms / p95 ${results.effortFastPath.fastOff.p95Ms}ms | Tier-0/1 aux avoidance: ${(results.effortFastPath.fastOn.tier0AvoidanceRate * 100).toFixed(0)}%/${(results.effortFastPath.fastOn.tier1AvoidanceRate * 100).toFixed(0)}% vs ${(results.effortFastPath.fastOff.tier0AvoidanceRate * 100).toFixed(0)}%/${(results.effortFastPath.fastOff.tier1AvoidanceRate * 100).toFixed(0)}% |`,
      `| Micro-intel context wait (600ms slow) | p95 ${results.contextWaitCap.bounded.p95Ms}ms (cap ${results.contextWaitCap.bounded.waitCapMs}ms) | p95 ${results.contextWaitCap.unbounded.p95Ms}ms (cap ${results.contextWaitCap.unbounded.waitCapMs}ms) | Stall reduction: ${round(results.contextWaitCap.unbounded.p95Ms - results.contextWaitCap.bounded.p95Ms)}ms |`,
      `| Durable resume snapshot | ${results.resumeSnapshot.status === 'ok' ? `p50 ${results.resumeSnapshot.p50Ms}ms / p95 ${results.resumeSnapshot.p95Ms}ms` : 'skipped'} | - | ${results.resumeSnapshot.status === 'ok' ? `crashRecovered=${results.resumeSnapshot.crashRecovered}, staleDetected=${results.resumeSnapshot.staleDetected}` : results.resumeSnapshot.reason} |`,
      `| System-pressure telemetry | ${results.systemPressure.status === 'ok' ? `cached p95 ${results.systemPressure.cachedP95Ms}ms` : 'skipped'} | ${results.systemPressure.status === 'ok' ? `cold ${results.systemPressure.coldMs}ms` : '-'} | ${results.systemPressure.status === 'ok' ? `ttlCacheHit=${results.systemPressure.ttlCacheHit}, hysteresis=${results.systemPressure.hysteresisOk}, concurrency=${results.systemPressure.concurrencyOk}` : results.systemPressure.reason} |`,
      `| Reckless-guard & self-edit | ${results.recklessGuard.status === 'ok' ? `p95 ${results.recklessGuard.p95Ms}ms` : 'skipped'} | - | ${results.recklessGuard.status === 'ok' ? `P=${results.recklessGuard.precision} R=${results.recklessGuard.recall}` : results.recklessGuard.reason} |`,
    ];
    console.log(rows.join('\n'));
  }
} finally {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
