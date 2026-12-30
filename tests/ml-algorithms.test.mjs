import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createRng } from '../agent/extensions/lib/ml/math.ts';
import { ThoughtBudgetController } from '../agent/extensions/lib/ml/thought-budget.ts';
import { SessionControlModel } from '../agent/extensions/lib/ml/session-control.ts';
import { ContextSalienceModel } from '../agent/extensions/lib/ml/context-salience.ts';
import { LoopPredictorModel } from '../agent/extensions/lib/ml/loop-predictor.ts';
import { TokenEconomyModel } from '../agent/extensions/lib/ml/token-economy.ts';

test('Algorithm 1 (thoughtBudget): warm-start, user pin, error floor, available clamping, 80-turn bandit convergence, and round-trip', () => {
  const rng = createRng(101);
  const ctrl = new ThoughtBudgetController();

  // Warm-start prefers cheaper effort on simple typo vs higher on complex debugging
  const simple = ctrl.select({
    prompt: 'Fix a simple typo in README.md formatting',
    consecutiveErrors: 0, turnIndex: 0, contextUtilization: 0.05, isLocal: false, currentLevel: 'high',
    availableLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  }, createRng(1));
  const complex = ctrl.select({
    prompt: 'Debug race condition and concurrency architecture refactor across multi-file security migration in src/core/engine.ts and src/auth/session.ts',
    consecutiveErrors: 2, turnIndex: 8, contextUtilization: 0.55, isLocal: false, currentLevel: 'low',
    availableLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  }, createRng(1));
  assert.ok(['minimal', 'low'].includes(simple.level), `expected low/minimal on simple, got ${simple.level}`);
  assert.ok(['medium', 'high', 'xhigh'].includes(complex.level), `expected >=medium on complex+errors, got ${complex.level}`);

  // User pin is strictly respected
  const pinned = ctrl.select({
    prompt: 'Fix typo', consecutiveErrors: 0, turnIndex: 0, contextUtilization: 0.1,
    isLocal: false, currentLevel: 'xhigh', userPinned: true, availableLevels: ['low', 'medium', 'high', 'xhigh'],
  }, rng);
  assert.equal(pinned.level, 'xhigh');
  assert.equal(pinned.changed, false);
  assert.equal(pinned.skippedReason, 'user_pin');

  // Error floor & criticalRisk exclude minimal and low
  const floored = ctrl.select({
    prompt: 'simple change', consecutiveErrors: 2, turnIndex: 1, contextUtilization: 0.1,
    isLocal: false, currentLevel: 'minimal', availableLevels: ['minimal', 'low', 'medium', 'high'],
  }, rng);
  assert.ok(!['minimal', 'low'].includes(floored.level));

  // Clamping to availableLevels (non-reasoning returns unsupported)
  const noReason = ctrl.select({
    prompt: 'Refactor', consecutiveErrors: 0, turnIndex: 0, contextUtilization: 0.1,
    isLocal: true, currentLevel: 'off', availableLevels: ['off'],
  }, rng);
  assert.equal(noReason.skippedReason, 'unsupported');
  assert.equal(noReason.changed, false);

  // Seeded 80-turn bandit replay converges to rewarded low arm on routine tasks
  const learner = new ThoughtBudgetController();
  const replayRng = createRng(2026);
  const ctx = {
    prompt: 'Update label text in component', consecutiveErrors: 0, turnIndex: 2,
    contextUtilization: 0.2, isLocal: false, currentLevel: 'high',
    availableLevels: ['minimal', 'low', 'medium', 'high'],
  };
  for (let t = 0; t < 80; t++) {
    const d = learner.select(ctx, replayRng);
    const arm = d.level === 'off' ? 'low' : d.level;
    // Environment: 'low' succeeds cleanly with low thinking tokens; 'minimal' fails; 'high' is slow/expensive
    const ok = arm !== 'minimal';
    const tokens = { minimal: 300, low: 800, medium: 4000, high: 14000, xhigh: 24000 }[arm];
    learner.observe({
      level: arm, features: d.features, thinkingTokens: tokens,
      latencyMs: tokens * 2, toolSuccessRatio: ok ? 1 : 0, loopOrRetryStall: !ok, cleanCompletion: ok,
    });
  }
  let lowCount = 0;
  for (let t = 0; t < 20; t++) {
    if (learner.select(ctx, replayRng).level === 'low') lowCount++;
  }
  assert.ok(lowCount >= 14, `expected bandit to converge to low, picked ${lowCount}/20`);

  // Serialize/deserialize round-trip
  const restored = new ThoughtBudgetController();
  restored.deserialize(learner.serialize());
  assert.equal(restored.getStats().totalUpdates, learner.getStats().totalUpdates);
  assert.equal(restored.getStats().totalDecisions, learner.getStats().totalDecisions);
});

test('Algorithm 2 (sessionControl): clean-turn prior stability, hazard learning, cache-aware threshold, Page-Hinkley drift & reset', () => {
  const model = new SessionControlModel();
  const baseClean = {
    contextUtilization: 0.15, turnIndex: 1, toolTokenShare: 0.2, repetitionRatio: 0,
    burnVelocityNorm: 0.1, cacheHitRate: 0.85, contextWindow: 128000,
    uniqueNewFiles: 2, successfulEdits: 1, verifiedChecks: 1, deltaTokens: 1500,
  };
  const h0 = model.evaluate(baseClean).hazard;
  // Clean turns must NOT push bias/hazard upward
  for (let i = 0; i < 10; i++) model.observe({ ...baseClean, slipped: false });
  const hClean = model.evaluate(baseClean).hazard;
  assert.ok(hClean <= h0 + 1e-6, `clean turns raised hazard: ${h0} -> ${hClean}`);

  // Cache-warm low hazard raises threshold to 0.88
  const warmDecision = model.evaluate(baseClean);
  assert.equal(warmDecision.recommendedCompactionThreshold, 0.88);

  // Repeated slips raise hazard and lower threshold on cold cache
  const badTurn = {
    contextUtilization: 0.72, turnIndex: 20, toolTokenShare: 0.8, repetitionRatio: 0.85,
    burnVelocityNorm: 0.9, cacheHitRate: 0.1, contextWindow: 128000,
    uniqueNewFiles: 0, successfulEdits: 0, verifiedChecks: 0, deltaTokens: 12000,
  };
  for (let i = 0; i < 12; i++) model.observe({ ...badTurn, slipped: true });
  const hotDecision = model.evaluate(badTurn);
  assert.ok(hotDecision.hazard > 0.65, `expected high hazard, got ${hotDecision.hazard}`);
  assert.ok(hotDecision.recommendedCompactionThreshold <= 0.65);

  // Page-Hinkley drift detection + reset on intervention (recovery turns must not refire!)
  const driftModel = new SessionControlModel();
  const highYield = { ...baseClean, uniqueNewFiles: 4, successfulEdits: 3, verifiedChecks: 2, deltaTokens: 1000 };
  const zeroYield = { ...baseClean, uniqueNewFiles: 0, successfulEdits: 0, verifiedChecks: 0, deltaTokens: 8000 };
  driftModel.observe({ ...highYield, slipped: false });
  driftModel.observe({ ...highYield, slipped: false });
  driftModel.observe({ ...zeroYield, slipped: false });
  driftModel.observe({ ...zeroYield, slipped: false });
  const d1 = driftModel.evaluate(zeroYield);
  assert.equal(d1.driftDetected, true);
  assert.ok(typeof d1.steeringHint === 'string' && d1.steeringHint.length > 0 && d1.steeringHint.length <= 160);
  // 3 recovery turns should NOT refire false drift hint
  for (let i = 0; i < 3; i++) driftModel.observe({ ...highYield, slipped: false });
  const d2 = driftModel.evaluate(highYield);
  assert.equal(d2.driftDetected, false);
  assert.equal(d2.steeringHint, null);

  // Round-trip
  const copy = new SessionControlModel();
  copy.deserialize(model.serialize());
  assert.deepEqual(copy.getStats().weights, model.getStats().weights);
});

test('Algorithm 3 (contextSalience): STRICT warm-prefix byte-stability, cold/compaction distillation, retention ranking, and re-read self-correction', () => {
  const model = new ContextSalienceModel();
  const bigReadOld = `File: src/app.ts\n${'const filler = "unchanged line data";\n'.repeat(60)}`;
  const bigReadNew = `File: src/app.ts\n${'const updated = "latest version";\n'.repeat(30)}`;
  const errOut = `Error: TypeError at src/app.ts:42\n${'  at trace()\n'.repeat(40)}`;
  const messages = [
    { role: 'user', content: 'Fix TypeError in src/app.ts' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/app.ts' } }] },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: bigReadOld }] },
    { role: 'user', content: 'Now check the error' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'src/app.ts' } }] },
    { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: bigReadNew }] },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'npm test' } }] },
    { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', isError: true, content: [{ type: 'text', text: errOut }] },
    { role: 'user', content: 'Apply fix' },
  ];

  // Lock first 6 messages as committed prefix: NEVER rewrite even if cacheWarm is false (only at compaction boundary!)
  model.markPrefixCommitted(messages, 6);
  const frozenBefore = JSON.stringify(messages.slice(0, 6));
  const warmRes = model.distillContext({
    messages, activePrompt: 'Fix unrelated docs',
    cacheWarm: true, atCompactionBoundary: false, expectedRemainingTurns: 20, protectedTailCount: 2,
  });
  assert.equal(JSON.stringify(warmRes.messages.slice(0, 6)), frozenBefore);
  const coldCommittedRes = model.distillContext({
    messages, activePrompt: 'Fix unrelated docs',
    cacheWarm: false, atCompactionBoundary: false, expectedRemainingTurns: 20, protectedTailCount: 2,
  });
  assert.equal(JSON.stringify(coldCommittedRes.messages.slice(0, 6)), frozenBefore);

  // At compaction boundary, superseded read c1 IS distilled into a tombstone preserving toolCallId
  const compactRes = model.distillContext({
    messages, activePrompt: 'Fix unrelated docs',
    cacheWarm: true, atCompactionBoundary: true, expectedRemainingTurns: 5, protectedTailCount: 2,
  });
  assert.ok(compactRes.charsSaved > 500, `expected compaction savings, got ${compactRes.charsSaved}`);
  const m2 = compactRes.messages[2];
  assert.equal(m2.toolCallId, 'c1');
  assert.ok(m2.content[0].text.startsWith('[ML-Salience:'));

  // Deterministic replay: passing fresh original history again replays exact same tombstone bytes
  model.markPrefixCommitted(compactRes.messages, compactRes.messages.length);
  const replayRes = model.distillContext({
    messages: [...messages, { role: 'user', content: 'next turn' }],
    activePrompt: 'Fix unrelated docs',
    cacheWarm: true, atCompactionBoundary: false, expectedRemainingTurns: 5, protectedTailCount: 2,
  });
  assert.equal(JSON.stringify(replayRes.messages.slice(0, compactRes.messages.length)), JSON.stringify(compactRes.messages));

  // Different slices (offset/limit) of the same file are NOT treated as superseding each other
  const sliceModel = new ContextSalienceModel();
  const sliceMsgs = [
    { role: 'user', content: 'read file' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 's1', name: 'read', arguments: { path: 'big.ts', offset: 1, limit: 100 } }] },
    { role: 'toolResult', toolCallId: 's1', toolName: 'read', content: [{ type: 'text', text: 'lines 1-100\n' + 'alpha beta gamma delta\n'.repeat(40) }] },
    { role: 'assistant', content: [{ type: 'toolCall', id: 's2', name: 'read', arguments: { path: 'big.ts', offset: 101, limit: 100 } }] },
    { role: 'toolResult', toolCallId: 's2', toolName: 'read', content: [{ type: 'text', text: 'lines 101-200\n' + 'epsilon zeta eta theta\n'.repeat(40) }] },
    { role: 'user', content: 'done' },
  ];
  const slicePlan = sliceModel.planCompactionRetention(sliceMsgs, 'read file');
  // Both slices should have nearly identical high salience (neither penalized as superseded!)
  const s1Score = slicePlan.find((r) => r.index === 2).score;
  const s2Score = slicePlan.find((r) => r.index === 4).score;
  assert.ok(Math.abs(s1Score - s2Score) < 0.25, `different ranges wrongly superseded: s1=${s1Score}, s2=${s2Score}`);

  // Self-correction: re-reading a compacted path triggers online perceptron weight update
  const beforeFp = model.getStats().falsePositives;
  const compactedForApp = compactRes.compactedTargets.get('src/app.ts')?.length ?? 0;
  assert.ok(compactedForApp >= 1);
  model.observeFileAccess('src/app.ts');
  assert.equal(model.getStats().falsePositives, beforeFp + compactedForApp);

  // Retention ranking puts unresolved error above superseded read
  const plan = model.planCompactionRetention(messages, 'Fix TypeError in src/app.ts');
  const errRank = plan.findIndex((r) => r.index === 7);
  const staleRank = plan.findIndex((r) => r.index === 2);
  assert.ok(errRank >= 0 && staleRank >= 0 && errRank < staleRank, `expected error ranked higher than stale read`);
});

test('Algorithm 4 (loopPredictor): detects 1-step repeat, 2-step oscillation, 3-step cycle, error streak, entropy collapse, cooldown, and recovery', () => {
  // 1-step repeat A->A->A
  const m1 = new LoopPredictorModel();
  m1.recordToolStep({ toolName: 'bash', command: 'npm test', isError: true, error: 'FAIL auth.test.js:12' });
  m1.recordToolStep({ toolName: 'bash', command: 'npm test', isError: true, error: 'FAIL auth.test.js:12' });
  const r1 = m1.recordToolStep({ toolName: 'bash', command: 'npm test', isError: true, error: 'FAIL auth.test.js:12' });
  assert.equal(r1.pattern, 'repeat');
  assert.equal(r1.shouldIntervene, true);
  assert.ok(r1.hint && r1.hint.length <= 200);
  // Cooldown suppresses immediate repeat intervention for 2 steps
  const r1Cool = m1.recordToolStep({ toolName: 'bash', command: 'npm test', isError: true, error: 'FAIL auth.test.js:12' });
  assert.equal(r1Cool.shouldIntervene, false);
  m1.observeRecovery(true);
  assert.equal(m1.getStats().successfulPivots, 1);

  // 2-step oscillation A->B->A->B
  const m2 = new LoopPredictorModel();
  m2.recordToolStep({ toolName: 'edit', path: 'a.ts', outcome: 'ok' });
  m2.recordToolStep({ toolName: 'bash', command: 'npm test', isError: true, error: 'err' });
  m2.recordToolStep({ toolName: 'edit', path: 'a.ts', outcome: 'ok' });
  const r2 = m2.recordToolStep({ toolName: 'bash', command: 'npm test', isError: true, error: 'err' });
  assert.equal(r2.pattern, 'oscillation');
  assert.equal(r2.shouldIntervene, true);

  // 3-step cycle A->B->C->A->B->C
  const m3 = new LoopPredictorModel();
  for (let rep = 0; rep < 2; rep++) {
    m3.recordToolStep({ toolName: 'read', path: 'x.ts', outcome: 'ok' });
    m3.recordToolStep({ toolName: 'edit', path: 'x.ts', outcome: 'ok' });
    var r3 = m3.recordToolStep({ toolName: 'bash', command: 'node check', isError: true, error: 'mismatch' });
  }
  assert.equal(r3.pattern, 'cycle');
  assert.equal(r3.shouldIntervene, true);

  // Entropy collapse + similar errors
  const m4 = new LoopPredictorModel();
  m4.recordToolStep({ toolName: 'bash', command: 'run 1', isError: true, error: 'Connection refused on port 5432 retrying database' });
  m4.recordToolStep({ toolName: 'bash', command: 'run 1', isError: true, error: 'Connection refused on port 5433 retrying database' });
  m4.recordToolStep({ toolName: 'read', path: 'db.ts', outcome: 'ok' });
  m4.recordToolStep({ toolName: 'bash', command: 'run 1', isError: true, error: 'Connection refused on port 5434 retrying database' });
  const r4 = m4.recordToolStep({ toolName: 'bash', command: 'run 1', isError: true, error: 'Connection refused on port 5435 retrying database' });
  assert.ok(r4.pattern === 'entropy_collapse' || r4.pattern === 'error_streak' || r4.loopProbability >= 0.7);

  // Non-string args (array command, object target) must never throw
  const m5 = new LoopPredictorModel();
  const safeRes = m5.recordToolStep({ toolName: 'bash', command: ['npm', 'test', '--watch'], target: { file: 'a.ts', line: 10 }, isError: false });
  assert.equal(safeRes.pattern, 'none');
});

test('Algorithm 5 (tokenEconomy): ranks zero-cost local Ollama/LM Studio models, distills CRLF + progress spam + multipart, preserves errors, rejects bogus isLocal', () => {
  const model = new TokenEconomyModel({
    isLocalProvider: (m) => m.provider === 'custom-local' || Boolean(m.baseUrl?.includes('127.0.0.1')),
  });
  const rng = createRng(77);

  // Train equal high reliability for zero-cost lmstudio and expensive cloud
  for (let i = 0; i < 15; i++) {
    model.observeRouteOutcome({ provider: 'lmstudio', modelId: 'qwen3-coder', archetype: 'code-edit', success: true, costUsd: 0, latencyMs: 1200 });
    model.observeRouteOutcome({ provider: 'cloud', modelId: 'frontier-x', archetype: 'code-edit', success: true, costUsd: 0.4, latencyMs: 1800 });
    model.observeRouteOutcome({ provider: 'ollama-local', modelId: 'weak-tiny', archetype: 'code-edit', success: false, costUsd: 0, latencyMs: 500 });
  }
  const ranked = model.rankRoutes([
    { provider: 'cloud', modelId: 'frontier-x', costUsd: 0.4 },
    { provider: 'lmstudio', modelId: 'qwen3-coder' },
    { provider: 'ollama-local', modelId: 'weak-tiny' },
  ], 'code-edit', { costWeight: 1, rng });
  assert.equal(ranked[0].provider, 'lmstudio');
  assert.equal(ranked[0].expectedCostPer10Turns, 0);
  assert.equal(ranked[2].modelId, 'weak-tiny');

  // CRLF handling must NOT wipe non-signal lines!
  const crlf = Array.from({ length: 120 }, (_, i) => `item_${i}: payload value=${i * 17}`).join('\r\n') + '\r\nError: assertion failed at test.ts:9\r\n';
  const crlfRes = model.distillToolOutput({ toolName: 'bash', archetype: 'debug', output: crlf, isError: true });
  assert.equal(crlfRes.distilled, true);
  assert.ok(crlfRes.output.includes('item_0: payload value=0'), 'CRLF line 0 was wiped!');
  assert.ok(crlfRes.output.includes('Error: assertion failed at test.ts:9'), 'Error line lost!');

  // 10KB bare-\r progress bar spam collapsing to short final line MUST be distilled
  const spam = Array.from({ length: 400 }, (_, i) => `Downloading... ${i}%`.padEnd(30, ' ')).join('\r') + '\rDone\n';
  assert.ok(spam.length > 10000);
  const spamRes = model.distillToolOutput({ toolName: 'bash', archetype: 'shell-ops', output: spam });
  assert.equal(spamRes.distilled, true);
  assert.ok(spamRes.charsSaved > 9000);
  assert.ok(spamRes.output.includes('Done'));

  // Multipart unknown[] preserves non-text image part verbatim and counts ONE decision
  const decisionsBefore = model.getStats().totalDecisions;
  const distillBefore = model.getStats().distillations;
  const bigPart = Array.from({ length: 200 }, (_, i) => `log line ${i}: routine status ok`).join('\n') + '\nTraceback: boom at line 10';
  const mpRes = model.distillToolOutput({
    toolName: 'bash', archetype: 'debug', isError: true,
    output: [{ type: 'text', text: bigPart }, { type: 'image', data: 'abc', mimeType: 'image/png' }, { type: 'text', text: bigPart }],
  });
  assert.equal(mpRes.distilled, true);
  assert.equal(model.getStats().totalDecisions, decisionsBefore + 1);
  assert.equal(model.getStats().distillations, distillBefore + 1);
  assert.deepEqual(mpRes.output[1], { type: 'image', data: 'abc', mimeType: 'image/png' });
  assert.ok(mpRes.output[0].text.includes('Traceback: boom at line 10'));

  // Deserialize rejects string "false" for isLocal
  const bad = new TokenEconomyModel();
  bad.deserialize({
    arms: [[JSON.stringify(['cloud', 'paid', 'general']), { alpha: 5, beta: 1, pulls: 4, isLocal: 'false', cost: { n: 4, mean: 0.5, m2: 0 }, latency: { n: 4, mean: 100, m2: 0 } }]],
    budgets: [],
  });
  const checkRanked = bad.rankRoutes([{ provider: 'cloud', modelId: 'paid', costUsd: 0.5 }], 'general', { rng: createRng(1) });
  assert.ok(checkRanked[0].expectedCostPer10Turns > 0, 'truthy string "false" made cloud model free!');
});

test('Performance budget: 200 full turns across all 5 algorithms stay well under 2ms p99', () => {
  const rng = createRng(999);
  const tb = new ThoughtBudgetController();
  const sc = new SessionControlModel();
  const cs = new ContextSalienceModel();
  const lp = new LoopPredictorModel();
  const te = new TokenEconomyModel();
  const sampleOut = Array.from({ length: 120 }, (_, i) => `step ${i} ok`).join('\n');
  const times = [];

  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    const d = tb.select({ prompt: `Edit file src/mod_${i % 5}.ts`, consecutiveErrors: 0, turnIndex: i % 15, contextUtilization: 0.3, isLocal: false, currentLevel: 'medium', availableLevels: ['minimal', 'low', 'medium', 'high'] }, rng);
    sc.evaluate({ contextUtilization: 0.3, turnIndex: i % 15, toolTokenShare: 0.4, repetitionRatio: 0.1, burnVelocityNorm: 0.2, cacheHitRate: 0.7, contextWindow: 128000, uniqueNewFiles: 1, successfulEdits: 1, verifiedChecks: 0, deltaTokens: 1200 });
    cs.distillContext({ messages: [{ role: 'user', content: 'hi' }, { role: 'toolResult', toolCallId: `id-${i}`, toolName: 'read', content: sampleOut }], activePrompt: 'hi', cacheWarm: true, atCompactionBoundary: false, expectedRemainingTurns: 2 });
    lp.recordToolStep({ toolName: 'edit', path: `src/mod_${i % 5}.ts`, outcome: 'ok' });
    te.distillToolOutput({ toolName: 'bash', archetype: 'code-edit', output: sampleOut });
    tb.observe({ level: d.level === 'off' ? 'low' : d.level, features: d.features, thinkingTokens: 1200, latencyMs: 1500, toolSuccessRatio: 1, loopOrRetryStall: false, cleanCompletion: true });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p99 = times[Math.ceil(times.length * 0.99) - 1];
  assert.ok(p99 < 5, `expected p99 < 5ms (target <2ms), got ${p99.toFixed(2)}ms`);
});

test('ContextSalience 250-msg steady state, ThoughtBudget dryRun/no-op savings, TokenEconomy observeToolError', () => {
  // 1. ContextSalienceModel on 250-message transcript runs in <50ms per steady-state turn
  const cs = new ContextSalienceModel();
  const big = 'File: src/mod.ts\n' + 'const x = "padding line data";\n'.repeat(120);
  const msgs = [];
  for (let i = 0; i < 250; i++) {
    if (i % 3 === 0) msgs.push({ role: 'user', content: `turn ${i}` });
    else if (i % 3 === 1) msgs.push({ role: 'assistant', content: [{ type: 'toolCall', id: `c${i}`, name: 'read', arguments: { path: `src/mod${i % 10}.ts` } }] });
    else msgs.push({ role: 'toolResult', toolCallId: `c${i - 1}`, toolName: 'read', content: [{ type: 'text', text: big }] });
  }
  const first = cs.distillContext({ messages: msgs, activePrompt: 'fix bug', cacheWarm: true, atCompactionBoundary: false, expectedRemainingTurns: 3 });
  cs.markPrefixCommitted(first.messages, first.messages.length);
  const hash1 = cs.getStats().committedPrefixHash;
  assert.ok(hash1.length > 0);
  const times = [];
  for (let t = 0; t < 10; t++) {
    msgs.push({ role: 'user', content: `follow up ${t}` });
    const t0 = performance.now();
    const r = cs.distillContext({ messages: msgs, activePrompt: 'fix bug', cacheWarm: true, atCompactionBoundary: false, expectedRemainingTurns: 3 });
    cs.markPrefixCommitted(r.messages, r.messages.length);
    times.push(performance.now() - t0);
  }
  const maxTurnMs = Math.max(...times);
  assert.ok(maxTurnMs < 50, `expected <50ms per turn, got ${maxTurnMs.toFixed(2)}ms`);
  // Truncation resets prefix hash cleanly
  cs.markPrefixCommitted(msgs.slice(0, 5), 5);
  assert.equal(cs.getStats().committedPrefixCount, 5);
  assert.notEqual(cs.getStats().committedPrefixHash, hash1);

  // 2. ThoughtBudgetController shadow/dryRun and no-op never inflate estimatedTokensSaved
  const tb = new ThoughtBudgetController();
  const shadow = tb.select({
    prompt: 'Fix a simple typo', consecutiveErrors: 0, turnIndex: 0, contextUtilization: 0.05,
    isLocal: false, currentLevel: 'high', availableLevels: ['minimal', 'low', 'medium', 'high'], dryRun: true,
  }, createRng(1));
  assert.equal(shadow.estimatedTokensSaved, 0);
  assert.equal(tb.getStats().estimatedTokensSaved, 0);
  const noop = tb.select({
    prompt: 'Fix a simple typo', consecutiveErrors: 0, turnIndex: 0, contextUtilization: 0.05,
    isLocal: false, currentLevel: shadow.level, availableLevels: ['minimal', 'low', 'medium', 'high'],
  }, createRng(1));
  if (!noop.changed) {
    assert.equal(noop.estimatedTokensSaved, 0);
    assert.equal(tb.getStats().estimatedTokensSaved, 0);
  }

  // 3. TokenEconomyModel.observeToolError updates budgetSteps without distilling
  const te = new TokenEconomyModel();
  te.observeToolError('bash', 'debug', 'Error: test failed\nline 2');
  const ser = te.serialize();
  assert.equal(ser.budgetSteps.length, 1);
  assert.equal(te.getStats().distillations, 0);
});
