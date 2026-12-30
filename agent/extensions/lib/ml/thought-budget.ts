import { clamp, charEntropy, dot, identityFlat, matVec, sampleMultivariateNormal, shermanMorrisonDiscounted } from './math.ts';
import type { Rng } from './math.ts';

export const THOUGHT_ARMS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThoughtArm = (typeof THOUGHT_ARMS)[number];
export type ThoughtLevel = ThoughtArm | 'off';
export interface ThoughtContext {
  prompt: string; promptChars?: number; consecutiveErrors: number; turnIndex: number;
  contextUtilization: number; isLocal: boolean; currentLevel: ThoughtLevel;
  userPinned?: boolean; availableLevels?: readonly string[]; criticalRisk?: boolean; baselineLevel?: ThoughtLevel; dryRun?: boolean;
}
export interface ThoughtDecision {
  level: ThoughtLevel; changed: boolean; skippedReason?: 'user_pin' | 'unsupported' | 'safety_floor';
  features: number[]; estimatedTokensSaved: number;
}
export interface ThoughtObservation {
  level: ThoughtArm; features: readonly number[]; thinkingTokens: number; latencyMs: number;
  toolSuccessRatio: number; loopOrRetryStall: boolean; cleanCompletion: boolean;
}
interface ArmState { aInv: number[]; b: number[]; pulls: number; rewardSum: number; avgThinkingTokens: number }
const BUDGET: Record<ThoughtLevel, number> = { off: 0, minimal: 512, low: 1500, medium: 4500, high: 12000, xhigh: 24000 };
const PRIOR: Record<ThoughtArm, number[]> = {
  minimal: [0.48, 0, 0, -0.10, -0.65, -0.8, -0.1, 0],
  low: [0.58, 0, 0, 0, -0.40, -0.6, 0, 0],
  medium: [0.35, 0, 0, 0.1, 0.40, 0.45, 0.1, 0],
  high: [0.05, 0, 0, 0.1, 0.65, 0.65, 0.1, 0],
  xhigh: [-0.35, 0, 0, 0.1, 0.70, 0.65, 0.1, 0],
};
const finiteNonnegative = (n: number): number => Number.isFinite(n) ? Math.max(0, n) : 0;
const THOUGHT_LEVELS: readonly unknown[] = ['off', ...THOUGHT_ARMS];
const THOUGHT_SKIPPED_REASONS = new Set<unknown>(['user_pin', 'unsupported', 'safety_floor']);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNonnegativeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export function extractThoughtFeatures(input: ThoughtContext): number[] {
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const sample = prompt.slice(0, 16000);
  const codeCount = (sample.match(/(?:\b[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|py|rs|go|json|md|sql|java|c|cpp|h)\b|\b[a-z]+(?:[A-Z][a-z0-9]*)+\b|\b[a-z]+_[a-z0-9_]+\b|[{}();])/g) ?? []).length;
  const hard = (sample.match(/\b(?:architect(?:ure|ural)?|debug(?:ging)?|security|refactor(?:ing)?|multi[- ]file|migration|concurrency|race condition)\b/gi) ?? []).length;
  const easy = (sample.match(/\b(?:typo|format(?:ting)?|simple)\b/gi) ?? []).length;
  return [1, clamp(Math.log1p(finiteNonnegative(input.promptChars ?? prompt.length)) / 9, 0, 1), clamp(charEntropy(prompt) / 5.5, 0, 1), clamp(codeCount / 20, 0, 1), clamp(0.2 + hard * 0.25 - easy * 0.2, 0, 1), clamp(input.consecutiveErrors / 4, 0, 1), clamp(clamp(input.turnIndex / 20, 0, 1) * 0.5 + clamp(input.contextUtilization, 0, 1) * 0.5, 0, 1), input.isLocal ? 1 : 0];
}
function freshArms(): Record<ThoughtArm, ArmState> {
  return Object.fromEntries(THOUGHT_ARMS.map(a => [a, { aInv: identityFlat(8), b: Array(8).fill(0), pulls: 0, rewardSum: 0, avgThinkingTokens: 0 }])) as Record<ThoughtArm, ArmState>;
}
export class ThoughtBudgetController {
  private arms = freshArms();
  private totalDecisions = 0; private totalUpdates = 0; private estimatedTokensSaved = 0; private lastDecision: ThoughtDecision | null = null;
  select(ctx: ThoughtContext, rng: Rng = Math.random): ThoughtDecision {
    const features = extractThoughtFeatures(ctx);
    const finish = (level: ThoughtLevel, skippedReason?: ThoughtDecision['skippedReason']): ThoughtDecision => {
      const changed = level !== ctx.currentLevel;
      const saved = skippedReason || ctx.dryRun || !changed ? 0 : finiteNonnegative(BUDGET[ctx.baselineLevel ?? ctx.currentLevel] - BUDGET[level]);
      const decision: ThoughtDecision = { level, changed, ...(skippedReason ? { skippedReason } : {}), features, estimatedTokensSaved: saved };
      this.totalDecisions++; this.estimatedTokensSaved += saved; this.lastDecision = { ...decision, features: [...features] }; return decision;
    };
    if (ctx.userPinned) return finish(ctx.currentLevel, 'user_pin');
    let eligible = THOUGHT_ARMS.filter(a => !ctx.availableLevels || ctx.availableLevels.includes(a));
    if (!eligible.length) return finish(ctx.currentLevel, 'unsupported');
    if (ctx.consecutiveErrors >= 2 || ctx.criticalRisk) {
      eligible = eligible.filter(a => a !== 'minimal' && a !== 'low');
      if (!eligible.length) return finish(ctx.currentLevel, 'safety_floor');
    }
    let best = eligible[0]; let bestScore = -Infinity;
    for (const arm of eligible) {
      const state = this.arms[arm]; const posterior = matVec(state.aInv, state.b, 8);
      const blend = 1 / (1 + state.pulls / 5);
      const mean = posterior.map((v, i) => v + PRIOR[arm][i] * blend);
      const sample = sampleMultivariateNormal(mean, state.aInv, 8, 0.25 / Math.sqrt(1 + state.pulls / 50), rng);
      const score = dot(sample, features);
      if (score > bestScore) { best = arm; bestScore = score; }
    }
    return finish(best);
  }
  observe(obs: ThoughtObservation): { reward: number } {
    if (!THOUGHT_ARMS.includes(obs.level) || obs.features.length !== 8 || Array.from({ length: 8 }, (_, i) => obs.features[i]).some(x => !Number.isFinite(x) || x < 0 || x > 1)) throw new TypeError('Invalid thought observation');
    if (![obs.thinkingTokens, obs.latencyMs, obs.toolSuccessRatio].every(Number.isFinite)) throw new TypeError('Invalid thought metrics');
    const quality = clamp(obs.toolSuccessRatio, 0, 1) * 0.5 + (obs.loopOrRetryStall ? 0 : 0.25) + (obs.cleanCompletion ? 0.25 : 0);
    const tokens = finiteNonnegative(obs.thinkingTokens); const latency = finiteNonnegative(obs.latencyMs);
    const reward = clamp(quality - 0.18 * Math.log1p(tokens / 500) - 0.10 * clamp(latency / 60000, 0, 1), -1, 1);
    const arm = this.arms[obs.level]; shermanMorrisonDiscounted(arm.aInv, obs.features, 8, 0.985);
    for (let i = 0; i < 8; i++) arm.b[i] = 0.985 * arm.b[i] + reward * obs.features[i];
    arm.pulls++; arm.rewardSum += reward; arm.avgThinkingTokens += (tokens - arm.avgThinkingTokens) / arm.pulls; this.totalUpdates++;
    return { reward };
  }
  getStats() { return { totalDecisions: this.totalDecisions, totalUpdates: this.totalUpdates, estimatedTokensSaved: this.estimatedTokensSaved, lastDecision: this.lastDecision && { ...this.lastDecision, features: [...this.lastDecision.features] }, arms: structuredClone(this.arms) }; }
  serialize() { return this.getStats(); }
  deserialize(data: unknown): boolean {
    if (!isRecord(data)) return false;
    const { totalDecisions, totalUpdates, estimatedTokensSaved, arms: rawArms, lastDecision: rawDecision } = data;
    if (!isNonnegativeInteger(totalDecisions) || !isNonnegativeInteger(totalUpdates) || !isFiniteNumber(estimatedTokensSaved) || estimatedTokensSaved < 0 || !isRecord(rawArms)) return false;

    const arms = {} as Record<ThoughtArm, ArmState>;
    for (const a of THOUGHT_ARMS) {
      const v = rawArms[a];
      if (!isRecord(v)) return false;
      const aInv = v.aInv, b = v.b, pulls = v.pulls, rewardSum = v.rewardSum, avgThinkingTokens = v.avgThinkingTokens;
      if (!Array.isArray(aInv) || aInv.length !== 64 || !Array.isArray(b) || b.length !== 8 || !aInv.every(isFiniteNumber) || !b.every(isFiniteNumber) || !isNonnegativeInteger(pulls) || !isFiniteNumber(rewardSum) || !isFiniteNumber(avgThinkingTokens) || avgThinkingTokens < 0) return false;
      const m = aInv as number[];
      const l = Array<number>(64).fill(0);
      for (let i = 0; i < 8; i++) for (let j = 0; j <= i; j++) {
        if (Math.abs(m[i * 8 + j] - m[j * 8 + i]) > 1e-8) return false;
        let value = m[i * 8 + j];
        for (let k = 0; k < j; k++) value -= l[i * 8 + k] * l[j * 8 + k];
        if (i === j) {
          if (!(value > 0)) return false;
          l[i * 8 + j] = Math.sqrt(value);
        } else {
          l[i * 8 + j] = value / l[j * 8 + j];
        }
      }
      arms[a] = { aInv: [...m], b: [...(b as number[])], pulls, rewardSum, avgThinkingTokens };
    }

    let lastDecision: ThoughtDecision | null = null;
    if (rawDecision !== null) {
      if (!isRecord(rawDecision)) return false;
      const { level, changed, skippedReason, features, estimatedTokensSaved: decisionSaved } = rawDecision;
      if (!THOUGHT_LEVELS.includes(level) || typeof changed !== 'boolean' || (skippedReason !== undefined && !THOUGHT_SKIPPED_REASONS.has(skippedReason)) || !Array.isArray(features) || features.length !== 8 || !features.every((x: unknown) => isFiniteNumber(x) && x >= 0 && x <= 1) || !isFiniteNumber(decisionSaved) || decisionSaved < 0) return false;
      lastDecision = {
        level: level as ThoughtLevel,
        changed,
        ...(skippedReason !== undefined ? { skippedReason: skippedReason as NonNullable<ThoughtDecision['skippedReason']> } : {}),
        features: [...(features as number[])],
        estimatedTokensSaved: decisionSaved,
      };
    }

    this.arms = arms;
    this.totalDecisions = totalDecisions;
    this.totalUpdates = totalUpdates;
    this.estimatedTokensSaved = estimatedTokensSaved;
    this.lastDecision = lastDecision;
    return true;
  }
  static deserialize(serialized: string | Record<string, unknown>): ThoughtBudgetController {
    const model = new ThoughtBudgetController();
    try { model.deserialize(typeof serialized === 'string' ? JSON.parse(serialized) : serialized); } catch { /* Ignore corrupt persisted JSON. */ }
    return model;
  }
  reset(): void { this.arms = freshArms(); this.totalDecisions = 0; this.totalUpdates = 0; this.estimatedTokensSaved = 0; this.lastDecision = null; }
}
