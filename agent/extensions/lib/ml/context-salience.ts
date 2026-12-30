import { bm25Score, clamp, dot, estimateTokens, fnv1aHex, tokenize } from './math.ts';

export interface ContextSalienceInput { messages: unknown[]; activePrompt: string; cacheWarm: boolean; atCompactionBoundary: boolean; expectedRemainingTurns: number; protectedTailCount?: number; dryRun?: boolean }
export interface ContextSalienceResult { messages: unknown[]; compactedTargets: Map<string, number[]>; charsSaved: number; estimatedTokensSaved: number; projectedNetTokenSavings: number; cacheRebuildCost: number }
export interface RetentionAdvice { index: number; score: number; target: string | null }
type Row = Record<string, unknown>;
const initial = [0.25, 1.8, 1.15, 1.3, 1.8, -0.9];
const obj = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
function textContent(m: Row): string | null {
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content) || !m.content.length || !m.content.every(p => obj(p) && p.type === 'text' && typeof p.text === 'string')) return null;
  return m.content.map(p => (p as Row).text as string).join('\n');
}
function targetOf(m: Row, text: string): string | null {
  for (const v of [m.path, m.filePath, obj(m.input) ? m.input.path : undefined, obj(m.details) ? m.details.path : undefined]) if (typeof v === 'string' && v.trim()) return v.trim().replace(/\\/g, '/');
  const match = text.match(/(?:^|[\s("'`])((?:\.{0,2}\/|[A-Za-z]:[\\/])[^\s:"'`<>|]+|[\w.-]+(?:\/[\w.@+-]+)+)/m);
  return match ? match[1].replace(/\\/g, '/') : null;
}
type MsgDigest = { chars: number; hash: number };
const msgDigestCache = new WeakMap<object, MsgDigest>();
function fnv1aUpdate(h: number, s: string): number {
  let hash = h >>> 0;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
function getMsgDigest(msg: unknown): MsgDigest {
  if (msg && typeof msg === 'object') {
    const cached = msgDigestCache.get(msg);
    if (cached) return cached;
    let serialized = '';
    try { serialized = JSON.stringify(msg) ?? ''; } catch { serialized = ''; }
    const digest = { chars: serialized.length, hash: fnv1aUpdate(0x811c9dc5, serialized) };
    msgDigestCache.set(msg, digest);
    return digest;
  }
  let serialized = '';
  try { serialized = JSON.stringify(msg) ?? ''; } catch { serialized = ''; }
  return { chars: serialized.length, hash: fnv1aUpdate(0x811c9dc5, serialized) };
}
function userTurnAges(messages: unknown[]): number[] {
  const ages = Array<number>(messages.length).fill(0); let turns = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    ages[i] = turns;
    if (obj(messages[i]) && (messages[i] as Row).role === 'user') turns++;
  }
  return ages;
}
function makeTombstone(m: Row, text: string, target: string | null): string {
  const lines = text.split(/\r?\n/); const first = (lines.find(x => x.trim()) ?? '').slice(0, 240); const last = (lines.findLast(x => x.trim()) ?? '').slice(0, 240);
  const status = m.isError === true ? 'error' : typeof m.exitCode === 'number' ? `exit=${m.exitCode}` : 'status=unknown';
  const body = `toolCallId=${String(m.toolCallId ?? '')}; toolName=${String(m.toolName ?? '')}; ${status}\nfirst: ${first}\nlast: ${last}`;
  let marker = `[ML-Salience: compacted ${text.length} chars -> 0 chars; target=${target ?? 'unknown'}]`;
  for (let i = 0; i < 3; i++) marker = `[ML-Salience: compacted ${text.length} chars -> ${marker.length + 1 + body.length} chars; target=${target ?? 'unknown'}]`;
  return `${marker}\n${body}`;
}
type CallSpec = { target: string; full: boolean; argsKey: string };
function extractCallSpec(args: Row): CallSpec | null {
  const candidate = [args.path, args.file_path, args.filePath, args.target, args.pattern].find(v => typeof v === 'string' && v.trim());
  if (typeof candidate !== 'string') return null;
  const target = candidate.trim().replace(/\\/g, '/');
  const rangeKeys = ['offset', 'limit', 'startLine', 'endLine', 'start_line', 'end_line', 'byteOffset', 'ByteOffset', 'StartLine', 'EndLine'];
  const rangeEntries: Array<[string, unknown]> = [];
  for (const k of rangeKeys) {
    if (args[k] !== undefined && args[k] !== null) rangeEntries.push([k, args[k]]);
  }
  const full = rangeEntries.length === 0;
  const argsKey = full ? 'FULL' : JSON.stringify(rangeEntries);
  return { target, full, argsKey };
}
function replacementKey(m: Row, index: number, text: string): string {
  if (typeof m.toolCallId === 'string' && m.toolCallId.trim()) return `call:${m.toolCallId}`;
  return `idx:${index}:${fnv1aHex(text.slice(0, 512))}`;
}
export class ContextSalienceModel {
  private weights = initial.slice(); private totals = initial.slice(); private updates = 1;
  private committedPrefixCount = 0; private committedPrefixHash = ''; private committedPrefixChars = 0; private committedPrefixRollingHash = 0x811c9dc5; private committedPrefixRefs: unknown[] = []; private compactedTargets = new Map<string, number[]>();
  private appliedReplacements = new Map<string, string>();
  private feedback = new Map<string, number[][]>(); private totalDecisions = 0; private distillations = 0; private charsSaved = 0; private estimatedTokensSaved = 0; private falsePositives = 0;
  private analyze(messages: unknown[], activePrompt: string, skipBefore = 0): Array<{ index: number; m: Row; text: string; target: string | null; x: number[]; score: number }> {
    const query = tokenize(activePrompt || ''); const seenByTarget = new Map<string, Array<{ full: boolean; argsKey: string }>>(); const rows: Array<{ index: number; m: Row; text: string; target: string | null; x: number[]; score: number }> = [];
    const specsByCall = new Map<string, CallSpec>();
    const turnAges = userTurnAges(messages);
    for (let i = Math.max(0, skipBefore); i < messages.length; i++) {
      const message = messages[i];
      if (!obj(message) || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (!obj(part) || part.type !== 'toolCall' || typeof part.id !== 'string' || !obj(part.arguments)) continue;
        const spec = extractCallSpec(part.arguments);
        if (spec) specsByCall.set(part.id, spec);
      }
    }
    const avg = this.weights.map((w, i) => (w + this.totals[i]) / (this.updates + 1));
    const lowerBound = Math.max(0, skipBefore);
    for (let i = messages.length - 1; i >= lowerBound; i--) {
      const m = messages[i]; if (!obj(m) || (m.role !== 'toolResult' && m.role !== 'tool_result')) continue;
      const text = textContent(m); if (text === null || text.startsWith('[ML-Salience:')) continue;
      const spec = typeof m.toolCallId === 'string' ? specsByCall.get(m.toolCallId) : undefined;
      const target = spec?.target ?? targetOf(m, text);
      const argsKey = spec?.argsKey ?? 'FULL';
      const isFull = spec ? spec.full : true;
      let superseded = false;
      if (target) {
        const newerList = seenByTarget.get(target);
        if (newerList) {
          // Only supersede when a newer read covers the full file OR uses identical range/offset/limit args.
          superseded = newerList.some(newer => newer.full || newer.argsKey === argsKey);
          newerList.push({ full: isFull, argsKey });
        } else {
          seenByTarget.set(target, [{ full: isFull, argsKey }]);
        }
      }
      const error = m.isError === true || /\b(?:error|exception|failed|failure|traceback)\b/i.test(text);
      const x = [1, bm25Score(query, text), Math.exp(-0.18 * turnAges[i]), superseded ? -1 : 0, error ? 1 : 0, clamp(Math.log1p(text.length / 1000) / 4, 0, 1)];
      rows.push({ index: i, m, text, target, x, score: dot(avg, x) });
    }
    return rows.reverse();
  }
  planCompactionRetention(messages: unknown[], activePrompt: string): RetentionAdvice[] { return this.analyze(messages, activePrompt).map(({index, score, target}) => ({index, score, target})).sort((a,b) => b.score - a.score); }
  distillContext(input: ContextSalienceInput): ContextSalienceResult {
    this.totalDecisions++;
    const messages = input.messages.slice();
    const dryRun = input.dryRun === true;
    // Step 1: Deterministically replay previously applied replacements so repeated calls with original history yield byte-identical prefixes.
    if (!dryRun && this.appliedReplacements.size > 0 && !input.atCompactionBoundary) {
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!obj(m) || (m.role !== 'toolResult' && m.role !== 'tool_result')) continue;
        const text = textContent(m);
        if (text === null || text.startsWith('[ML-Salience:')) continue;
        const rKey = replacementKey(m, i, text);
        const prior = this.appliedReplacements.get(rKey);
        if (prior !== undefined) {
          const content = typeof m.content === 'string' ? prior : [{ type: 'text', text: prior }];
          messages[i] = { ...m, content };
        }
      }
    }
    if (!dryRun && input.atCompactionBoundary) {
      this.appliedReplacements.clear();
      this.committedPrefixCount = 0;
      this.committedPrefixHash = '';
      this.committedPrefixChars = 0;
      this.committedPrefixRollingHash = 0x811c9dc5;
      this.committedPrefixRefs = [];
    }
    const skipBefore = !input.atCompactionBoundary && this.committedPrefixCount > 0 ? this.committedPrefixCount : 0;
    const rows = this.analyze(messages, input.activePrompt, skipBefore); const tail = Math.max(0, Math.floor(input.protectedTailCount ?? 6));
    const candidates = rows.filter(r => r.index < messages.length - tail && r.text.length >= 600 && r.score < 0.65).map(r => ({...r, replacement: makeTombstone(r.m, r.text, r.target)})).filter(r => r.replacement.length < r.text.length);
    const prefixCount = Math.min(this.committedPrefixCount, messages.length);
    let prefixChars = 0;
    if (prefixCount === this.committedPrefixCount) {
      prefixChars = this.committedPrefixChars;
    } else {
      for (let i = 0; i < prefixCount; i++) prefixChars += getMsgDigest(messages[i]).chars;
    }
    const cacheRebuildCost = Math.ceil(prefixChars / 4) * 0.9;
    const potentialSaved = candidates.reduce((n,r) => n + estimateTokens(r.text) - estimateTokens(r.replacement), 0);
    const projectedNetTokenSavings = potentialSaved * Math.max(0, Number.isFinite(input.expectedRemainingTurns) ? input.expectedRemainingTurns : 0) - cacheRebuildCost;
    let saved = 0; const compacted = new Map<string, number[]>();
    for (const r of candidates) {
      // NEVER rewrite an already-committed message except at a confirmed compaction boundary.
      if (!input.atCompactionBoundary && r.index < this.committedPrefixCount) continue;
      saved += r.text.length - r.replacement.length;
      if (dryRun) {
        if (r.target) { const current = compacted.get(r.target) ?? []; current.push(r.index); compacted.set(r.target, current); }
        continue;
      }
      const content = typeof r.m.content === 'string' ? r.replacement : [{type:'text', text:r.replacement}];
      messages[r.index] = {...r.m, content}; this.distillations++;
      if (this.appliedReplacements.size >= 512) this.appliedReplacements.delete(this.appliedReplacements.keys().next().value!);
      this.appliedReplacements.set(replacementKey(r.m, r.index, r.text), r.replacement);
      if (r.target) { const indices = this.compactedTargets.get(r.target) ?? []; indices.push(r.index); this.compactedTargets.set(r.target, indices); const current = compacted.get(r.target) ?? []; current.push(r.index); compacted.set(r.target, current); const examples = this.feedback.get(r.target) ?? []; examples.push(r.x); this.feedback.set(r.target, examples); }
    }
    if (!dryRun) this.charsSaved += saved;
    const estimatedTokensSaved = Math.floor(saved / 4); this.estimatedTokensSaved = Math.floor(this.charsSaved / 4);
    return {messages, compactedTargets: compacted, charsSaved: saved, estimatedTokensSaved, projectedNetTokenSavings, cacheRebuildCost};
  }
  observeFileAccess(filePath: string): void { const key = filePath.replace(/\\/g, '/'); const examples = this.feedback.get(key); if (!examples?.length) return; for (const x of examples) { this.weights[1] += 0.2 * Math.max(x[1], 0.25); this.weights[2] += 0.2 * Math.max(x[2], 0.1); this.weights[0] += 0.05; this.totals = this.totals.map((v,i) => v + this.weights[i]); this.updates++; this.falsePositives++; } this.feedback.delete(key); }
  markPrefixCommitted(messages: unknown[], count = messages.length): void {
    const nextCount = clamp(Math.floor(count), 0, messages.length);
    const samePrefix =
      nextCount >= this.committedPrefixCount &&
      this.committedPrefixRefs.length === this.committedPrefixCount &&
      this.committedPrefixRefs.every((ref, i) => ref === messages[i]);
    let start = 0;
    if (samePrefix) {
      start = this.committedPrefixCount;
    } else {
      this.committedPrefixChars = 0;
      this.committedPrefixRollingHash = 0x811c9dc5;
      this.committedPrefixRefs = [];
    }
    for (let i = start; i < nextCount; i++) {
      const d = getMsgDigest(messages[i]);
      this.committedPrefixChars += d.chars;
      this.committedPrefixRollingHash = Math.imul(this.committedPrefixRollingHash ^ d.hash, 0x01000193) >>> 0;
      this.committedPrefixRefs.push(messages[i]);
    }
    this.committedPrefixCount = nextCount;
    this.committedPrefixHash = nextCount === 0 ? '' : this.committedPrefixRollingHash.toString(16).padStart(8, '0');
  }
  resetSession(): void { this.committedPrefixCount = 0; this.committedPrefixHash = ''; this.committedPrefixChars = 0; this.committedPrefixRollingHash = 0x811c9dc5; this.committedPrefixRefs = []; this.compactedTargets.clear(); this.appliedReplacements.clear(); this.feedback.clear(); }
  getStats() { return { committedPrefixCount: this.committedPrefixCount, committedPrefixHash: this.committedPrefixHash, compactedTargets: new Map(this.compactedTargets), totalDecisions: this.totalDecisions, distillations: this.distillations, charsSaved: this.charsSaved, estimatedTokensSaved: Math.floor(this.charsSaved / 4), falsePositives: this.falsePositives }; }
  serialize() { return { weights: [...this.weights], totals: [...this.totals], updates: this.updates, totalDecisions: this.totalDecisions, distillations: this.distillations, charsSaved: this.charsSaved, estimatedTokensSaved: Math.floor(this.charsSaved / 4), falsePositives: this.falsePositives }; }
  deserialize(data: unknown): boolean { if (!obj(data) || !Array.isArray(data.weights) || !Array.isArray(data.totals) || data.weights.length !== 6 || data.totals.length !== 6 || ![...data.weights, ...data.totals].every(n => typeof n === 'number' && Number.isFinite(n)) || typeof data.updates !== 'number' || !Number.isFinite(data.updates) || data.updates < 1) return false; this.weights = [...data.weights] as number[]; this.totals = [...data.totals] as number[]; this.updates = data.updates; for (const k of ['totalDecisions','distillations','charsSaved','estimatedTokensSaved','falsePositives'] as const) if (typeof data[k] === 'number' && Number.isFinite(data[k]) && data[k] >= 0) this[k] = data[k] as number; this.resetSession(); return true; }
  reset(): void { this.weights = initial.slice(); this.totals = initial.slice(); this.updates = 1; this.totalDecisions = this.distillations = this.charsSaved = this.estimatedTokensSaved = this.falsePositives = 0; this.resetSession(); }
}
export function planCompactionRetention(messages: unknown[], activePrompt: string): RetentionAdvice[] { return new ContextSalienceModel().planCompactionRetention(messages, activePrompt); }
