import { clamp, dot, sigmoid } from './math.ts';

export interface SessionControlInput {
  contextUtilization: number; turnIndex: number; toolTokenShare: number; repetitionRatio: number;
  burnVelocityNorm: number; cacheHitRate: number; contextWindow: number;
  uniqueNewFiles: number; successfulEdits: number; verifiedChecks: number; deltaTokens: number;
}
export interface SessionControlObservation extends SessionControlInput {
  slipped: boolean; compacted?: boolean; estimatedTokensSaved?: number;
}
export interface SessionControlDecision {
  hazard: number; yieldScore: number; driftDetected: boolean; recommendedCompactionThreshold: number;
  recommendedKeepRecentTokens: number; shouldSuggestCompact: boolean; steeringHint: string | null;
}
const INITIAL_WEIGHTS = [-3.8, 1.6, 0.5, 0.4, 1.8, 1.2, 0.3];
const positive = (n: number): number => Number.isFinite(n) ? Math.max(0, n) : 0;
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function features(ctx: SessionControlInput): number[] {
  return [1, clamp(ctx.contextUtilization, 0, 1), clamp(ctx.turnIndex / 30, 0, 1), clamp(ctx.toolTokenShare, 0, 1), clamp(ctx.repetitionRatio, 0, 1), clamp(ctx.burnVelocityNorm, 0, 1), 1 - clamp(ctx.cacheHitRate, 0, 1)];
}
function yieldOf(ctx: SessionControlInput): number {
  return (positive(ctx.uniqueNewFiles) + 2 * positive(ctx.successfulEdits) + 2 * positive(ctx.verifiedChecks)) / Math.max(1, positive(ctx.deltaTokens) / 1000);
}
export class SessionControlModel {
  private w = [...INITIAL_WEIGHTS]; private g2 = Array<number>(7).fill(1);
  private turns = 0; private meanY = 0; private cumulative = 0; private lastHintTurn = -3;
  private totalDecisions = 0; private compactionsOptimized = 0; private driftInterventions = 0; private estimatedTokensSaved = 0;
  evaluate(ctx: SessionControlInput): SessionControlDecision {
    const hazard = sigmoid(dot(this.w, features(ctx))); const yieldScore = yieldOf(ctx);
    const driftDetected = this.turns >= 4 && this.cumulative > 2;
    const cache = clamp(ctx.cacheHitRate, 0, 1);
    let recommendedCompactionThreshold = clamp(0.78 - 0.2 * (hazard - 0.35), 0.62, 0.88);
    if (cache >= 0.6 && hazard < 0.35) recommendedCompactionThreshold = 0.88;
    if (hazard >= 0.65 && cache < 0.6) recommendedCompactionThreshold = clamp(0.65 - (hazard - 0.65) * 0.08, 0.62, 0.65);
    const window = positive(ctx.contextWindow);
    const recommendedKeepRecentTokens = Math.round(window * clamp(0.12 + hazard * 0.13, 0.12, 0.25));
    const shouldSuggestCompact = clamp(ctx.contextUtilization, 0, 1) >= recommendedCompactionThreshold;
    let steeringHint: string | null = null;
    if (driftDetected && this.turns - this.lastHintTurn >= 3) {
      steeringHint = 'Progress has slowed. Reassess the current approach and choose one concrete next step.';
      this.lastHintTurn = this.turns; this.cumulative = 0; this.driftInterventions++;
    }
    this.totalDecisions++;
    return { hazard, yieldScore, driftDetected, recommendedCompactionThreshold, recommendedKeepRecentTokens, shouldSuggestCompact, steeringHint };
  }
  observe(obs: SessionControlObservation): void {
    const x = features(obs); const error = sigmoid(dot(this.w, x)) - (obs.slipped ? 1 : 0);
    for (let i = 0; i < 7; i++) {
      const grad = error * x[i] + (i === 0 ? 0 : 0.005 * (this.w[i] - INITIAL_WEIGHTS[i]));
      this.g2[i] = Math.min(100, 0.995 * this.g2[i] + grad * grad);
      this.w[i] = clamp(this.w[i] - 0.1 * grad / Math.sqrt(this.g2[i] + 1e-8), -10, 10);
    }
    const y = yieldOf(obs); this.turns++; this.meanY += (y - this.meanY) / this.turns;
    this.cumulative = Math.max(0, this.cumulative + this.meanY - y - 0.05);
    if (obs.compacted) this.compactionsOptimized++;
    this.estimatedTokensSaved += positive(obs.estimatedTokensSaved ?? 0);
  }
  resetSession(): void { this.turns = 0; this.meanY = 0; this.cumulative = 0; this.lastHintTurn = -3; }
  getStats() { return { weights: [...this.w], g2: [...this.g2], turns: this.turns, meanY: this.meanY, cumulative: this.cumulative, lastHintTurn: this.lastHintTurn, totalDecisions: this.totalDecisions, totalEvaluations: this.totalDecisions, compactionsOptimized: this.compactionsOptimized, driftInterventions: this.driftInterventions, estimatedTokensSaved: this.estimatedTokensSaved }; }
  serialize() { return this.getStats(); }
  deserialize(data: unknown): void {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const s = data as Record<string, unknown>;
    const { weights, g2, turns, compactionsOptimized, driftInterventions, lastHintTurn, meanY, cumulative, estimatedTokensSaved } = s;
    const totalDecisions = s.totalDecisions ?? s.totalEvaluations;
    if (!Array.isArray(weights) || weights.length !== 7 || ![...weights].every(v => finite(v) && Math.abs(v) <= 10) || !Array.isArray(g2) || g2.length !== 7 || ![...g2].every(v => finite(v) && v >= 0 && v <= 100)) return;
    if (!count(turns) || !count(totalDecisions) || !count(compactionsOptimized) || !count(driftInterventions) || !integer(lastHintTurn) || lastHintTurn < -3 || lastHintTurn > turns || !finite(meanY) || meanY < 0 || !finite(cumulative) || cumulative < 0 || !finite(estimatedTokensSaved) || estimatedTokensSaved < 0) return;
    this.w = [...weights]; this.g2 = [...g2]; this.turns = turns; this.meanY = meanY; this.cumulative = cumulative; this.lastHintTurn = lastHintTurn; this.totalDecisions = totalDecisions; this.compactionsOptimized = compactionsOptimized; this.driftInterventions = driftInterventions; this.estimatedTokensSaved = estimatedTokensSaved;
  }
  static deserialize(data: string | Record<string, unknown>): SessionControlModel { const model = new SessionControlModel(); try { model.deserialize(typeof data === 'string' ? JSON.parse(data) : data); } catch { /* Ignore corrupt persisted JSON. */ } return model; }
  reset(): void { this.w = [...INITIAL_WEIGHTS]; this.g2 = Array(7).fill(1); this.resetSession(); this.totalDecisions = 0; this.compactionsOptimized = 0; this.driftInterventions = 0; this.estimatedTokensSaved = 0; }
}
