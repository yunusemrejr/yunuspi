import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ML_ALGORITHM_IDS, isMlGloballyDisabled, normalizeMlSettings, resolveAgentDir, resolveMlStatePath, validateMlSettings } from './config.ts';
import type { MlAlgorithmId } from './config.ts';
import { createWelford, updateWelford } from './math.ts';
import type { Rng } from './math.ts';
import { ThoughtBudgetController, THOUGHT_ARMS } from './thought-budget.ts';
import { SessionControlModel } from './session-control.ts';
import { ContextSalienceModel } from './context-salience.ts';
import { LoopPredictorModel } from './loop-predictor.ts';
import { TokenEconomyModel, classifyTaskArchetype } from './token-economy.ts';
import type { RouteCandidate } from './token-economy.ts';

const number = (v: unknown, fallback = 0) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : fallback;
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

export class MlEngine {
  private agentDir: string; private statePath: string; private rng: Rng; private delay: number;
  private settings; private loadPromise?: Promise<void>; private timer?: ReturnType<typeof setTimeout>; private writes: Promise<void> = Promise.resolve();
  private dirty = new Set<MlAlgorithmId>(); private latency = createWelford(); private samples: number[] = []; private sampleIndex = 0;
  private settingsMtimeMs = -1; private settingsParseError: string | null = null; private stateError: string | null = null; private stateLoadFailed = false;
  private loggedErrors = new Set<MlAlgorithmId>();
  private flushedCounts: Record<MlAlgorithmId, { decisions: number; saved: number }> = {
    thoughtBudget: { decisions: 0, saved: 0 },
    sessionControl: { decisions: 0, saved: 0 },
    contextSalience: { decisions: 0, saved: 0 },
    loopPredictor: { decisions: 0, saved: 0 },
    tokenEconomy: { decisions: 0, saved: 0 },
  };
  private resetIds = new Set<MlAlgorithmId>();
  private thoughtBudget = new ThoughtBudgetController(); private sessionControl = new SessionControlModel();
  private contextSalience = new ContextSalienceModel(); private loopPredictor = new LoopPredictorModel(); private tokenEconomy = new TokenEconomyModel();
  private pinned = false; private pending = new Map<string, { toolName: string; input: any }>();
  private archetype = classifyTaskArchetype(''); private lastThought: any; private lastSession: any; private sessionInput: any; private consecutiveErrors = 0;
  private lastToolTokenShare = 0; private lastRepetitionRatio = 0; private lastBurnVelocityNorm = 0;
  constructor(options: { agentDir?: string; settings?: unknown; rng?: Rng; persistDelayMs?: number } = {}) {
    this.agentDir = resolveAgentDir(options.agentDir); this.statePath = resolveMlStatePath(this.agentDir);
    this.settings = normalizeMlSettings(options.settings); this.rng = options.rng ?? Math.random;
    this.delay = number(options.persistDelayMs, 1000);
  }
  updateSettings(raw: unknown) { this.settings = normalizeMlSettings(raw); this.settingsParseError = null; }
  setLocalProviderMatcher(matcher?: (model: { provider: string; baseUrl?: string }) => boolean) { this.tokenEconomy.isLocalProvider = matcher; }
  getDiagnostics() { return { settingsError: this.settingsParseError, stateError: this.stateError }; }
  async reloadSettingsFromDisk(force = false) {
    const file = path.join(this.agentDir, 'settings.json');
    try {
      const stat = await fs.stat(file);
      if (!force && stat.mtimeMs === this.settingsMtimeMs) return this.settings;
      const v = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!object(v)) throw new Error('settings.json root is not an object');
      const mlErr = validateMlSettings(v.ml);
      if (mlErr) throw new Error(mlErr);
      this.settingsMtimeMs = stat.mtimeMs;
      this.updateSettings(v.ml);
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        this.settingsMtimeMs = -1;
        this.updateSettings(undefined);
        return this.settings;
      }
      this.settingsParseError = error?.message ?? 'Failed to read settings.json';
      // Fail-safe to shadow mode when settings.json or settings.ml is malformed so user disable intent is never bypassed.
      for (const id of ML_ALGORITHM_IDS) this.settings[id] = { ...this.settings[id], mode: 'shadow' };
    }
    return this.settings;
  }
  private enabled(id: MlAlgorithmId) { return !isMlGloballyDisabled() && this.settings[id].enabled; }
  private active(id: MlAlgorithmId) { return this.enabled(id) && !this.settingsParseError && this.settings[id].mode === 'active'; }
  private run<T>(id: MlAlgorithmId, fn: () => T): { decision?: T; applied: boolean } {
    if (!this.enabled(id)) return { applied: false };
    const start = performance.now();
    try {
      const decision = fn();
      this.dirty.add(id);
      const applied = this.active(id);
      if (!applied && process.env.PI_ML_DEBUG === '1') console.debug(`[ml] ${id} shadow decision`);
      return { decision, applied };
    } catch (error: any) {
      if (!this.loggedErrors.has(id)) {
        this.loggedErrors.add(id);
        this.stateError = this.stateError ?? `ML ${id} error: ${error?.message ?? 'unknown error'}`;
        if (process.env.PI_ML_DEBUG === '1') console.error(`[ml] ${id} failed:`, error);
      }
      return { applied: false };
    } finally {
      const ms = performance.now() - start;
      updateWelford(this.latency, ms);
      if (this.samples.length < 200) this.samples.push(ms);
      else { this.samples[this.sampleIndex] = ms; this.sampleIndex = (this.sampleIndex + 1) % 200; }
    }
  }
  async loadState(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => { try {
      const state = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
      if (state?.version !== 1 || !object(state.models)) { this.stateError = 'Invalid ml-state.json schema'; this.stateLoadFailed = true; return; }
      const calibrationVersion = typeof state.calibrationVersion === 'number' ? state.calibrationVersion : 0;
      const needsRecalibration = calibrationVersion < 2;
      let anyError = false;
      for (const id of ML_ALGORITHM_IDS) {
        if (this.dirty.has(id) || !(id in state.models)) continue;
        if (!object(state.models[id])) {
          anyError = true;
          this.stateError = `Failed to load ${id}: model state is not an object`;
          continue;
        }
        try {
          const ok = (this[id].deserialize as (d: unknown) => boolean | void)(state.models[id]);
          if (ok === false) throw new Error('corrupt model payload');
          if (needsRecalibration && (id === 'thoughtBudget' || id === 'tokenEconomy')) {
            this[id].reset();
            this.flushedCounts[id] = { decisions: 0, saved: 0 };
            this.dirty.add(id);
            this.resetIds.add(id);
            continue;
          }
          const st = this.getDashboardSnapshot().algorithms[id];
          this.flushedCounts[id] = { decisions: number(st.totalDecisions), saved: number(st.estimatedTokensSaved) };
        } catch (err: any) {
          anyError = true;
          this.stateError = `Failed to load ${id}: ${err?.message ?? 'corrupt state'}`;
        }
      }
      this.stateLoadFailed = anyError;
    } catch (error: any) {
      if (error?.code === 'ENOENT') { this.stateError = null; this.stateLoadFailed = false; return; }
      this.stateError = error?.message ?? 'Failed to read ml-state.json';
      // Only lock out flushes when an existing state file is corrupt/unreadable, not when its parent dir is missing/ENOTDIR.
      this.stateLoadFailed = error?.code !== 'ENOTDIR';
    } })(); return this.loadPromise;
  }
  private schedule() { if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch(() => {}); }, this.delay); this.timer.unref?.(); }
  private models() { return { thoughtBudget: this.thoughtBudget.serialize(), sessionControl: this.sessionControl.serialize(), contextSalience: this.contextSalience.serialize(), loopPredictor: this.loopPredictor.serialize(), tokenEconomy: this.tokenEconomy.serialize() }; }
  getDashboardSnapshot() {
    const stats: any = { thoughtBudget: this.thoughtBudget.getStats(), sessionControl: this.sessionControl.getStats(), contextSalience: this.contextSalience.getStats(), loopPredictor: this.loopPredictor.getStats(), tokenEconomy: this.tokenEconomy.getStats() };
    const algorithms: any = {}; let totalDecisions = 0, estimatedTokensSaved = 0;
    for (const id of ML_ALGORITHM_IDS) { const s = stats[id]; const decisions = number(s.totalDecisions ?? s.totalEvaluations ?? s.distillations ?? s.loopsDetected); const saved = number(s.estimatedTokensSaved ?? (s.charsSaved ? Math.floor(s.charsSaved / 4) : 0)); algorithms[id] = { ...s, totalDecisions: decisions, estimatedTokensSaved: saved }; if (algorithms[id].compactedTargets instanceof Map) algorithms[id].compactedTargets = Object.fromEntries(algorithms[id].compactedTargets); totalDecisions += decisions; estimatedTokensSaved += saved; }
    const sorted = [...this.samples].sort((a,b) => a-b); return { version: 1, algorithms, totals: { totalDecisions, estimatedTokensSaved, avgLatencyMs: this.latency.mean, p99LatencyMs: sorted.length ? sorted[Math.ceil(sorted.length * .99)-1] : 0, updatedAt: new Date().toISOString() }, settings: structuredClone(this.settings), globallyDisabled: isMlGloballyDisabled(), diagnostics: this.getDiagnostics() };
  }
  private async withStateLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.statePath}.lock`;
    const staleMs = 5000;
    await fs.mkdir(path.dirname(this.statePath), { recursive: true });
    let acquired = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const handle = await fs.open(lockPath, 'wx', 0o600);
        await handle.writeFile(`${process.pid}:${Date.now()}\n`);
        await handle.close();
        acquired = true;
        break;
      } catch (error: any) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > staleMs) {
            await fs.unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 15 + attempt * 10));
      }
    }
    if (!acquired) throw new Error('Timed out waiting for ml-state.json lock');
    try { return await fn(); }
    finally { await fs.unlink(lockPath).catch(() => {}); }
  }
  async flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    await this.loadState();
    // Never overwrite an unreadable/corrupt existing state file until the user explicitly resets state.
    if (this.stateLoadFailed) return;
    const write = async () => {
      try {
        await this.withStateLock(async () => {
          let disk: Record<string, any> | null = null;
          try {
            const parsed = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
            if (object(parsed) && parsed.version === 1) disk = parsed;
          } catch (err: any) {
            if (err?.code !== 'ENOENT') {
              // Corrupt on disk: allow overwrite only on explicit reset
              if (this.resetIds.size === 0) throw err;
            }
          }
          const localSnap = this.getDashboardSnapshot();
          const localModels = this.models();
          const mergedAlgorithms: Record<string, any> = {};
          const mergedModels: Record<string, any> = {};
          let totalDecisions = 0;
          let estimatedTokensSaved = 0;
          for (const id of ML_ALGORITHM_IDS) {
            const wasReset = this.resetIds.has(id);
            const isDirty = this.dirty.has(id);
            const localAlg = localSnap.algorithms[id];
            const diskAlg = !wasReset && object(disk?.algorithms?.[id]) ? disk.algorithms[id] : null;
            const diskModel = !wasReset && object(disk?.models?.[id]) ? disk.models[id] : null;
            if (!isDirty && !wasReset && diskAlg && diskModel) {
              mergedAlgorithms[id] = diskAlg;
              mergedModels[id] = diskModel;
            } else {
              const prev = this.flushedCounts[id];
              const deltaDecisions = wasReset ? number(localAlg.totalDecisions) : Math.max(0, number(localAlg.totalDecisions) - prev.decisions);
              const deltaSaved = wasReset ? number(localAlg.estimatedTokensSaved) : Math.max(0, number(localAlg.estimatedTokensSaved) - prev.saved);
              const baseDecisions = diskAlg ? number(diskAlg.totalDecisions) : (wasReset ? 0 : prev.decisions);
              const baseSaved = diskAlg ? number(diskAlg.estimatedTokensSaved) : (wasReset ? 0 : prev.saved);
              const mergedDecisions = Math.max(number(localAlg.totalDecisions), baseDecisions + deltaDecisions);
              const mergedSaved = Math.max(number(localAlg.estimatedTokensSaved), baseSaved + deltaSaved);
              mergedAlgorithms[id] = { ...localAlg, totalDecisions: mergedDecisions, estimatedTokensSaved: mergedSaved };
              mergedModels[id] = { ...localModels[id], ...(typeof (localModels[id] as any).totalDecisions === 'number' ? { totalDecisions: mergedDecisions } : {}), ...(typeof (localModels[id] as any).estimatedTokensSaved === 'number' ? { estimatedTokensSaved: mergedSaved } : {}) };
              this.flushedCounts[id] = { decisions: number(localAlg.totalDecisions), saved: number(localAlg.estimatedTokensSaved) };
            }
            totalDecisions += number(mergedAlgorithms[id].totalDecisions);
            estimatedTokensSaved += number(mergedAlgorithms[id].estimatedTokensSaved);
          }
          const snapshot = {
            version: 1,
            calibrationVersion: 2,
            algorithms: mergedAlgorithms,
            totals: {
              totalDecisions,
              estimatedTokensSaved,
              avgLatencyMs: localSnap.totals.avgLatencyMs,
              p99LatencyMs: localSnap.totals.p99LatencyMs,
              updatedAt: new Date().toISOString(),
            },
            models: mergedModels,
          };
          const tmp = `${this.statePath}.${randomUUID()}.tmp`;
          try {
            await fs.writeFile(tmp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600, flag: 'wx' });
            await fs.rename(tmp, this.statePath);
            this.resetIds.clear();
            this.stateError = null;
            this.stateLoadFailed = false;
          } finally { await fs.unlink(tmp).catch(() => {}); }
        });
      } catch (error: any) {
        this.stateError = error?.message ?? 'Failed to persist ml-state.json';
      }
    };
    const next = this.writes.catch(() => {}).then(write); this.writes = next; await next;
  }
  onSessionStart() { this.onSessionReset(); }
  onSessionReset() { this.pinned = false; this.pending.clear(); this.lastThought = undefined; this.lastSession = undefined; this.sessionInput = undefined; this.consecutiveErrors = 0; this.lastToolTokenShare = 0; this.lastRepetitionRatio = 0; this.lastBurnVelocityNorm = 0; this.contextSalience.resetSession(); this.loopPredictor.resetSession(); this.sessionControl.resetSession(); }
  onUserThinkingPin(_level: string) { this.pinned = true; }
  onBeforeAgentStart(input: any) {
    this.archetype = classifyTaskArchetype(typeof input.prompt === 'string' ? input.prompt : '');
    const current = ['off', ...THOUGHT_ARMS].includes(input.currentThinkingLevel) ? input.currentThinkingLevel : 'off';
    const thought = this.run('thoughtBudget', () => this.thoughtBudget.select({ prompt: input.prompt ?? '', currentLevel: current, availableLevels: input.availableThinkingLevels, userPinned: this.pinned || !['off', ...THOUGHT_ARMS].includes(input.currentThinkingLevel), consecutiveErrors: this.consecutiveErrors, turnIndex: number(input.turnIndex), contextUtilization: number(input.contextUtilization), isLocal: !!input.isLocal, dryRun: !this.active('thoughtBudget') }, this.rng));
    this.lastThought = thought.decision;
    this.sessionInput = {
      contextUtilization: number(input.contextUtilization),
      contextWindow: number(input.contextWindow),
      turnIndex: number(input.turnIndex),
      cacheHitRate: number(input.cacheHitRate),
      toolTokenShare: number(input.toolTokenShare ?? this.lastToolTokenShare),
      repetitionRatio: number(input.repetitionRatio ?? this.lastRepetitionRatio),
      burnVelocityNorm: number(input.burnVelocityNorm ?? this.lastBurnVelocityNorm),
      uniqueNewFiles: 0, successfulEdits: 0, verifiedChecks: 0, deltaTokens: 0,
    };
    const session = this.run('sessionControl', () => this.sessionControl.evaluate(this.sessionInput)); this.lastSession = session.decision;
    return { thoughtBudget: thought, sessionControl: session, archetype: this.archetype };
  }
  onContext(input: any) {
    const dryRun = !this.active('contextSalience');
    const result = this.run('contextSalience', () => this.contextSalience.distillContext({ ...input, dryRun }));
    const messages = result.applied && result.decision ? result.decision.messages : input.messages;
    if (this.enabled('contextSalience') && Array.isArray(messages)) {
      this.contextSalience.markPrefixCommitted(messages, messages.length);
    }
    return { ...result, messages };
  }
  onToolCall(input: any) { if (!this.enabled('loopPredictor') && !this.enabled('contextSalience')) return; if (typeof input.toolCallId === 'string') { if (this.pending.size >= 256) this.pending.delete(this.pending.keys().next().value!); this.pending.set(input.toolCallId, { toolName: input.toolName, input: input.input }); } const p = input.input?.path ?? input.input?.file_path; if (this.enabled('contextSalience') && input.toolName === 'read' && typeof p === 'string') this.run('contextSalience', () => this.contextSalience.observeFileAccess(p)); }
  onToolResult(input: any) {
    const pending = this.pending.get(input.toolCallId); this.pending.delete(input.toolCallId); const args = input.input ?? pending?.input ?? {}; const name = input.toolName ?? pending?.toolName ?? '';
    let content = input.content; let changed = false;
    const failed = Boolean(input.isError) || (typeof input.exitCode === 'number' && input.exitCode !== 0);
    // Never distill a failed tool result; preserve full diagnostics verbatim while updating error budget nudge.
    let distill: { decision?: any; applied: boolean } = { applied: false };
    if (failed) {
      this.run('tokenEconomy', () => this.tokenEconomy.observeToolError(name, this.archetype, content));
    } else {
      distill = this.run('tokenEconomy', () => this.tokenEconomy.distillToolOutput({ toolName: name, archetype: this.archetype, output: content, isError: false }));
    }
    if (distill.applied && (distill as any).decision?.distilled) { content = (distill as any).decision.output; changed = true; }
    const errorText = failed ? (typeof input.content === 'string' ? input.content.slice(0, 1000) : Array.isArray(input.content) ? input.content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n').slice(0, 1000) : undefined) : undefined;
    const loop = this.run('loopPredictor', () => this.loopPredictor.recordToolStep({ toolName: name, path: args.path ?? args.file_path, target: args.target, command: args.command, isError: failed, error: errorText }));
    if (loop.applied && loop.decision?.hint) {
      if (Array.isArray(content)) { content = [...content, { type: 'text', text: loop.decision.hint }]; changed = true; }
      else if (typeof content === 'string') { content = `${content}\n${loop.decision.hint}`; changed = true; }
    }
    return { content, changed, tokenEconomy: distill, loopPredictor: loop };
  }
  onTurnEnd(input: any) {
    const calls = number(input.toolCalls), errors = number(input.toolErrors); this.consecutiveErrors = errors ? this.consecutiveErrors + 1 : 0;
    const stalled = input.loopOrRetryStall === true || number(input.repetitionRatio) >= 0.5 || this.consecutiveErrors >= 2 || input.stopReason === 'error';
    const verifiedChecks = number(input.verifiedChecks), successfulEdits = number(input.successfulEdits);
    const totalTokens = number(input.totalTokens);
    this.lastToolTokenShare = Math.min(1, number(input.toolResultTokens) / Math.max(1, totalTokens));
    this.lastRepetitionRatio = Math.min(1, number(input.repetitionRatio));
    this.lastBurnVelocityNorm = Math.min(1, totalTokens / 25000);
    if (this.enabled('thoughtBudget') && this.lastThought && THOUGHT_ARMS.includes(this.lastThought.level) && !this.lastThought.skippedReason) this.run('thoughtBudget', () => this.thoughtBudget.observe({ level: this.lastThought.level, features: this.lastThought.features, thinkingTokens: number(input.thinkingTokens), latencyMs: number(input.latencyMs), toolSuccessRatio: calls ? Math.max(0, (calls-errors)/calls) : 1, loopOrRetryStall: stalled, cleanCompletion: !stalled && (calls === 0 || errors === 0 || verifiedChecks > 0 || successfulEdits > 0) }));
    if (this.enabled('sessionControl') && this.sessionInput) this.run('sessionControl', () => this.sessionControl.observe({ ...this.sessionInput, contextUtilization: number(input.contextUtilization), contextWindow: number(input.contextWindow), cacheHitRate: number(input.cacheHitRate), toolTokenShare: this.lastToolTokenShare, repetitionRatio: this.lastRepetitionRatio, burnVelocityNorm: this.lastBurnVelocityNorm, uniqueNewFiles: number(input.uniqueNewFiles), successfulEdits, verifiedChecks, deltaTokens: totalTokens, slipped: errors > 0, compacted: !!input.compacted }));
    if (this.enabled('loopPredictor')) this.run('loopPredictor', () => this.loopPredictor.observeRecovery(errors === 0 && calls > 0));
    if (this.enabled('tokenEconomy') && input.provider && input.modelId) this.run('tokenEconomy', () => this.tokenEconomy.observeRouteOutcome({ provider: input.provider, modelId: input.modelId, isLocal: !!input.isLocal, archetype: this.archetype, success: !stalled && input.stopReason !== 'error' && input.stopReason !== 'aborted', costUsd: number(input.costUsd), latencyMs: number(input.latencyMs) }));
    this.schedule();
  }
  onBeforeCompact(input: any) { const retention = this.run('contextSalience', () => this.contextSalience.planCompactionRetention(input.messages ?? [], input.activePrompt ?? '')); return { retention, keepRecentTokens: this.active('sessionControl') ? this.lastSession?.recommendedKeepRecentTokens : undefined }; }
  onCompact() { if (this.enabled('contextSalience')) this.contextSalience.resetSession(); if (this.enabled('sessionControl') && this.sessionInput) this.run('sessionControl', () => this.sessionControl.observe({ ...this.sessionInput, slipped: false, compacted: true })); }
  recommendRoutes(candidates: RouteCandidate[], taskText: string) { const r = this.run('tokenEconomy', () => this.tokenEconomy.rankRoutes(candidates, classifyTaskArchetype(taskText), { rng: this.rng })); return r.applied ? r.decision ?? [] : []; }
  resetAlgorithm(id?: MlAlgorithmId) { for (const key of id ? [id] : ML_ALGORITHM_IDS) { this[key].reset(); this.dirty.add(key); this.resetIds.add(key); this.flushedCounts[key] = { decisions: 0, saved: 0 }; } this.stateLoadFailed = false; this.schedule(); }
}
