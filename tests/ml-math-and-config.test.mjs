import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  bm25Score,
  charEntropy,
  choleskySafe,
  createRng,
  createWelford,
  fnv1aHex,
  identityFlat,
  matVec,
  sampleBeta,
  shermanMorrisonDiscounted,
  sigmoid,
  updateWelford,
  welfordStd,
} from '../agent/extensions/lib/ml/math.ts';
import {
  ML_ALGORITHMS,
  ML_ALGORITHM_IDS,
  defaultMlSettings,
  isMlAlgorithmId,
  isMlGloballyDisabled,
  normalizeMlSettings,
  resolveMlStatePath,
  summarizeMlSettings,
} from '../agent/extensions/lib/ml/config.ts';

test('createRng is deterministic and sampleBeta matches theoretical mean', () => {
  const r1 = createRng(1337);
  const r2 = createRng(1337);
  for (let i = 0; i < 20; i++) assert.equal(r1(), r2());

  const rng = createRng(42);
  let sum = 0;
  const n = 2000;
  for (let i = 0; i < n; i++) {
    const s = sampleBeta(8, 2, rng);
    assert.ok(s >= 0 && s <= 1);
    sum += s;
  }
  const mean = sum / n;
  assert.ok(Math.abs(mean - 0.8) < 0.025, `expected ~0.8, got ${mean}`);
});

test('shermanMorrisonDiscounted stays accurate, symmetric, PSD, and does not freeze active coords over 500 non-local updates', () => {
  const d = 8;
  // Exact 1-step check with gamma=1: (I + x x^T)^{-1} * (I + x x^T) = I
  const aInv1 = identityFlat(d, 1);
  const x1 = [1, 0.5, 0.25, 0.75, 0.3, 0.1, 0.2, 0];
  shermanMorrisonDiscounted(aInv1, x1, d, 1.0);
  // Compute A = I + x x^T and check A * aInv1 ≈ I
  for (let i = 0; i < d; i++) {
    for (let j = 0; j < d; j++) {
      let prod = 0;
      for (let k = 0; k < d; k++) {
        const aIK = (i === k ? 1 : 0) + x1[i] * x1[k];
        prod += aIK * aInv1[k * d + j];
      }
      assert.ok(Math.abs(prod - (i === j ? 1 : 0)) < 1e-9, `A*A^{-1}[${i},${j}] = ${prod}`);
    }
  }

  // 500 updates with x[7]=0 (non-local) must stay PSD and keep active coords adaptive
  const aInv = identityFlat(d, 1);
  const rng = createRng(7);
  for (let t = 0; t < 500; t++) {
    const x = [1, rng(), rng(), rng(), rng(), rng(), rng(), 0];
    shermanMorrisonDiscounted(aInv, x, d, 0.985);
  }
  for (let i = 0; i < d; i++) {
    assert.ok(Number.isFinite(aInv[i * d + i]) && aInv[i * d + i] > 0, `diag[${i}] invalid`);
    for (let j = 0; j < d; j++) {
      assert.ok(Math.abs(aInv[i * d + j] - aInv[j * d + i]) < 1e-7, 'symmetry violated');
    }
  }
  // Exact Cholesky without jitter verifies strict positive-definiteness
  const l = choleskySafe(aInv, d);
  for (let i = 0; i < d; i++) {
    assert.ok(Number.isFinite(l[i * d + i]) && l[i * d + i] > 0);
  }
  // Verify active diagonal variance didn't collapse to zero due to inactive x[7]
  assert.ok(aInv[1 * d + 1] > 1e-3, `active coord froze: ${aInv[1 * d + 1]}`);
  // Verify matVec works cleanly
  const mv = matVec(aInv, [1, 0, 0, 0, 0, 0, 0, 0], d);
  assert.equal(mv.length, d);
  assert.ok(mv.every(Number.isFinite));
});

test('choleskySafe handles near-singular matrices without NaN', () => {
  const singular = [1, 1, 1, 1];
  const l = choleskySafe(singular, 2);
  assert.ok(l.every(Number.isFinite));
  assert.ok(l[0] > 0 && l[3] > 0);
});

test('entropy, bm25, sigmoid, Welford stats and fnv1aHex produce accurate values', () => {
  assert.equal(charEntropy('aaaaaaa'), 0);
  assert.ok(Math.abs(charEntropy('abababab') - 1) < 1e-6);
  assert.ok(charEntropy('abcdefgh') > charEntropy('abababab'));

  const hi = bm25Score(['auth', 'token', 'refresh'], 'refresh auth token middleware in src/auth.ts');
  const lo = bm25Score(['auth', 'token', 'refresh'], 'css grid layout margin padding footer');
  assert.ok(hi > 0.5 && lo === 0);

  assert.ok(Math.abs(sigmoid(0) - 0.5) < 1e-12);
  assert.ok(sigmoid(100) > 0.999999 && sigmoid(-100) < 1e-6);

  const w = createWelford();
  for (const v of [2, 4, 4, 4, 5, 5, 7, 9]) updateWelford(w, v);
  assert.equal(w.mean, 5);
  assert.ok(Math.abs(welfordStd(w) - Math.sqrt(32 / 7)) < 1e-9);

  assert.equal(fnv1aHex('hello'), fnv1aHex('hello'));
  assert.notEqual(fnv1aHex('hello'), fnv1aHex('world'));
});

test('ML config registry, normalization, kill switch, summary, and cross-OS path', () => {
  assert.equal(ML_ALGORITHM_IDS.length, 5);
  assert.equal(ML_ALGORITHMS.length, 5);
  assert.ok(isMlAlgorithmId('thoughtBudget'));
  assert.ok(!isMlAlgorithmId('unknownAlgo'));

  const def = defaultMlSettings();
  for (const id of ML_ALGORITHM_IDS) {
    assert.deepEqual(def[id], { enabled: true, mode: id === 'contextSalience' ? 'shadow' : 'active' });
  }

  const normalized = normalizeMlSettings({
    thoughtBudget: false,
    sessionControl: { enabled: true, mode: 'shadow' },
    contextSalience: { enabled: 'bad', mode: 'invalid' },
    loopPredictor: null,
  });
  assert.deepEqual(normalized.thoughtBudget, { enabled: false, mode: 'active' });
  assert.deepEqual(normalized.sessionControl, { enabled: true, mode: 'shadow' });
  assert.deepEqual(normalized.contextSalience, { enabled: true, mode: 'shadow' });
  assert.deepEqual(normalized.loopPredictor, { enabled: true, mode: 'active' });

  assert.equal(isMlGloballyDisabled({ PI_ML: 'off' }), true);
  assert.equal(isMlGloballyDisabled({ PI_ML: '0' }), true);
  assert.equal(isMlGloballyDisabled({ PI_ML: 'on' }), false);

  assert.equal(summarizeMlSettings(def), '4 on, 1 shadow / 5');
  assert.equal(summarizeMlSettings(normalized), '2 on, 2 shadow / 5');

  const p = resolveMlStatePath('/tmp/custom-agent');
  assert.equal(p, path.join(path.resolve('/tmp/custom-agent'), 'state', 'ml-state.json'));
});
