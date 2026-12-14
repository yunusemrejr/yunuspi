/**
 * Zero-dependency, numerically stable mathematical primitives for YunusPi's
 * online ML algorithms. Designed for < 2 ms p99 hot-path execution and
 * deterministic seeded replay testing.
 */

export type Rng = () => number;

/** Fast, deterministic Mulberry32 PRNG returning floats in [0, 1). */
export function createRng(seed = 0x9e3779b9): Rng {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Clamp a finite number into [min, max]; falls back to min on NaN/Infinity. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

/** Numerically stable logistic sigmoid. */
export function sigmoid(z: number): number {
  if (!Number.isFinite(z)) return 0.5;
  if (z >= 35) return 1 - 1e-15;
  if (z <= -35) return 1e-15;
  return 1 / (1 + Math.exp(-z));
}

/** Dot product of two equal-length numeric vectors. */
export function dot(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

/** Create a d x d scaled identity matrix stored flat in row-major order. */
export function identityFlat(d: number, scale = 1): number[] {
  const m = new Array<number>(d * d).fill(0);
  for (let i = 0; i < d; i++) m[i * d + i] = scale;
  return m;
}

/** Matrix-vector product for flat d x d matrix M and vector x. */
export function matVec(m: readonly number[], x: readonly number[], d: number): number[] {
  const out = new Array<number>(d).fill(0);
  for (let i = 0; i < d; i++) {
    const row = i * d;
    let sum = 0;
    for (let j = 0; j < d; j++) sum += m[row + j] * x[j];
    out[i] = sum;
  }
  return out;
}

/**
 * Discounted Sherman-Morrison rank-1 inverse update:
 * Given A_prev^{-1} and exponential forgetting gamma in (0, 1],
 * updates A_new = gamma * A_prev + x * x^T  =>  A_new^{-1} in O(d^2).
 * Caps diagonal growth after the update to avoid numerical blowup when an arm is idle.
 */
export function shermanMorrisonDiscounted(
  aInv: number[],
  x: readonly number[],
  d: number,
  gamma = 0.985,
  maxDiag = 50,
): void {
  const invGamma = 1 / clamp(gamma, 0.5, 1);
  for (let i = 0; i < d * d; i++) aInv[i] *= invGamma;

  // u = A^{-1} x
  const u = matVec(aInv, x, d);
  const denom = 1 + dot(x, u);
  if (Number.isFinite(denom) && denom > 1e-12) {
    const invDenom = 1 / denom;

    // A^{-1} <- A^{-1} - (u u^T) / (1 + x^T u) and enforce symmetry
    for (let i = 0; i < d; i++) {
      const ui = u[i] * invDenom;
      const row = i * d;
      for (let j = i; j < d; j++) {
        const updated = aInv[row + j] - ui * u[j];
        aInv[row + j] = updated;
        aInv[j * d + i] = updated;
      }
    }
  }

  // Cap oversized diagonals by damping their row and column symmetrically.
  // Scaling both by sqrt(maxDiag / diag) brings the diagonal to maxDiag.
  for (let i = 0; i < d; i++) {
    const row = i * d;
    const diag = aInv[row + i];
    if (diag > maxDiag) {
      const damp = Math.sqrt(maxDiag / diag);
      for (let j = 0; j < d; j++) {
        if (j === i) continue;
        aInv[row + j] *= damp;
        aInv[j * d + i] *= damp;
      }
      aInv[row + i] = maxDiag;
    }
  }
}

/** Standard normal sample via Box-Muller transform. */
export function sampleNormal(rng: Rng): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Cholesky decomposition L (lower triangular flat d x d) of symmetric matrix M
 * with adaptive diagonal jitter so it never returns NaN on near-singular updates.
 */
export function choleskySafe(m: readonly number[], d: number): number[] {
  const l = new Array<number>(d * d).fill(0);
  let jitter = 1e-6;
  for (let attempt = 0; attempt < 5; attempt++) {
    l.fill(0);
    let ok = true;
    for (let i = 0; i < d && ok; i++) {
      const rowI = i * d;
      for (let j = 0; j <= i; j++) {
        const rowJ = j * d;
        let sum = 0;
        for (let k = 0; k < j; k++) sum += l[rowI + k] * l[rowJ + k];
        if (i === j) {
          const diag = m[rowI + i] + (attempt === 0 ? 0 : jitter) - sum;
          if (!Number.isFinite(diag) || diag <= 1e-12) {
            ok = false;
            break;
          }
          l[rowI + j] = Math.sqrt(diag);
        } else {
          l[rowI + j] = (m[rowI + j] - sum) / l[rowJ + j];
        }
      }
    }
    if (ok) return l;
    jitter *= 10;
  }
  // Diagonal fallback
  l.fill(0);
  for (let i = 0; i < d; i++) {
    l[i * d + i] = Math.sqrt(Math.max(1e-6, m[i * d + i] || 1e-6));
  }
  return l;
}

/** Sample from multivariate normal N(mean, scale^2 * cov). */
export function sampleMultivariateNormal(
  mean: readonly number[],
  cov: readonly number[],
  d: number,
  scale: number,
  rng: Rng,
): number[] {
  const l = choleskySafe(cov, d);
  const z = new Array<number>(d);
  for (let i = 0; i < d; i++) z[i] = sampleNormal(rng);
  const out = new Array<number>(d);
  for (let i = 0; i < d; i++) {
    let s = 0;
    const row = i * d;
    for (let j = 0; j <= i; j++) s += l[row + j] * z[j];
    out[i] = mean[i] + scale * s;
  }
  return out;
}

/** Sample Gamma(shape, 1) using Marsaglia-Tsang method (supports shape < 1 via boost). */
export function sampleGamma(shape: number, rng: Rng): number {
  const a = Math.max(1e-3, shape);
  if (a < 1) {
    const u = Math.max(1e-12, rng());
    return sampleGamma(a + 1, rng) * Math.pow(u, 1 / a);
  }
  const d = a - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let iter = 0; iter < 64; iter++) {
    let x = 0;
    let v = 0;
    do {
      x = sampleNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.max(1e-12, rng());
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return a;
}

/** Sample Beta(alpha, beta) in [0, 1]. */
export function sampleBeta(alpha: number, beta: number, rng: Rng): number {
  const x = sampleGamma(Math.max(1e-3, alpha), rng);
  const y = sampleGamma(Math.max(1e-3, beta), rng);
  const total = x + y;
  return total > 0 ? clamp(x / total, 0, 1) : 0.5;
}

/** Shannon entropy in bits over a discrete list of symbols (characters or tokens). */
export function shannonEntropy(symbols: Iterable<string>): number {
  const counts = new Map<string, number>();
  let total = 0;
  for (const sym of symbols) {
    counts.set(sym, (counts.get(sym) ?? 0) + 1);
    total++;
  }
  if (total <= 1) return 0;
  let h = 0;
  for (const c of counts.values()) {
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Fast character-level Shannon entropy in bits (capped to first 4096 chars). */
export function charEntropy(text: string): number {
  if (!text || text.length <= 1) return 0;
  const sample = text.length > 4096 ? text.slice(0, 4096) : text;
  const counts = new Uint32Array(128);
  let other = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code < 128) counts[code]++;
    else other++;
  }
  const n = sample.length;
  let h = 0;
  for (let i = 0; i < 128; i++) {
    if (counts[i] > 0) {
      const p = counts[i] / n;
      h -= p * Math.log2(p);
    }
  }
  if (other > 0) {
    const p = other / n;
    h -= p * Math.log2(p);
  }
  return h;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'are', 'was',
  'were', 'but', 'you', 'your', 'can', 'will', 'all', 'one', 'use', 'into', 'out',
]);

/** Fast lexical tokenizer for BM25 / salience scoring (bounded input for <0.2ms speed). */
export function tokenize(text: string, maxChars = 6000): string[] {
  if (!text) return [];
  const slice = text.length > maxChars ? text.slice(0, maxChars) : text;
  const matches = slice.toLowerCase().match(/[a-z0-9_./-]{2,40}/g);
  if (!matches) return [];
  const out: string[] = [];
  for (const tok of matches) {
    if (!STOPWORDS.has(tok)) out.push(tok);
    if (out.length >= 400) break;
  }
  return out;
}

/** BM25-style normalized relevance score in [0, 1] between query tokens and document text. */
export function bm25Score(queryTokens: readonly string[], docText: string, avgDocLen = 120): number {
  if (!queryTokens.length || !docText) return 0;
  const docTokens = tokenize(docText);
  if (!docTokens.length) return 0;
  const tf = new Map<string, number>();
  for (const tok of docTokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
  const k1 = 1.5;
  const b = 0.75;
  const dl = docTokens.length;
  const uniqueQuery = new Set(queryTokens);
  let score = 0;
  for (const q of uniqueQuery) {
    const f = tf.get(q) ?? 0;
    if (f > 0) {
      score += (f * (k1 + 1)) / (f + k1 * (1 - b + (b * dl) / Math.max(1, avgDocLen)));
    }
  }
  // Normalize by query size with soft saturation
  return clamp(score / Math.max(1, uniqueQuery.size * 1.4), 0, 1);
}

/** Welford online running mean and variance tracker (serializable). */
export interface WelfordState {
  n: number;
  mean: number;
  m2: number;
}

export function createWelford(): WelfordState {
  return { n: 0, mean: 0, m2: 0 };
}

export function updateWelford(state: WelfordState, value: number, maxCount = 500): void {
  if (!Number.isFinite(value)) return;
  if (state.n >= maxCount) {
    // Exponential smoothing once saturated so old regimes decay cleanly
    const alpha = 1 / maxCount;
    const delta = value - state.mean;
    state.mean += alpha * delta;
    state.m2 = (1 - alpha) * (state.m2 + alpha * delta * delta * maxCount);
    return;
  }
  state.n += 1;
  const delta = value - state.mean;
  state.mean += delta / state.n;
  const delta2 = value - state.mean;
  state.m2 += delta * delta2;
}

export function welfordStd(state: WelfordState): number {
  if (state.n < 2) return 0;
  return Math.sqrt(Math.max(0, state.m2 / (state.n - 1)));
}

/** Fast non-cryptographic 32-bit FNV-1a hash as hex string (for prefix & signature fingerprinting). */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Estimate token count conservatively (~4 chars/token). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
