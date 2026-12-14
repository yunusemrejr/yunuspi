/**
 * Canonical registry, types, and settings normalization for YunusPi's 5 custom
 * online ML algorithms. Zero external deps, zero network calls, cross-OS safe.
 */
import os from 'node:os';
import path from 'node:path';

export const ML_ALGORITHM_IDS = [
  'thoughtBudget',
  'sessionControl',
  'contextSalience',
  'loopPredictor',
  'tokenEconomy',
] as const;

export type MlAlgorithmId = (typeof ML_ALGORITHM_IDS)[number];
export type MlOperatingMode = 'active' | 'shadow';

export interface MlAlgorithmConfig {
  enabled: boolean;
  mode: MlOperatingMode;
}

export type MlSettings = Record<MlAlgorithmId, MlAlgorithmConfig>;

export interface MlAlgorithmMeta {
  id: MlAlgorithmId;
  name: string;
  shortName: string;
  algorithm: string;
  summary: string;
  defaultEnabled: boolean;
  defaultMode: MlOperatingMode;
}

export const ML_ALGORITHMS: readonly MlAlgorithmMeta[] = [
  {
    id: 'thoughtBudget',
    name: 'Adaptive Thinking Time',
    shortName: 'Thought Budget',
    algorithm: 'Discounted Linear Thompson Sampling (d-LinTS)',
    summary: 'Dynamically adjusts model reasoning effort per turn from task features and quality-vs-token reward while respecting explicit pins and error floors.',
    defaultEnabled: true,
    defaultMode: 'active',
  },
  {
    id: 'sessionControl',
    name: 'Session & Compaction Control',
    shortName: 'Session Control',
    algorithm: 'Online L2-Logistic Hazard + Page-Hinkley Drift',
    summary: 'Predicts context-degradation hazard and marginal-yield plateaus to time compaction around prompt-cache boundaries and steer runaway turns.',
    defaultEnabled: true,
    defaultMode: 'active',
  },
  {
    id: 'contextSalience',
    name: 'Prefix-Safe Context Salience',
    shortName: 'Context Salience',
    algorithm: 'Online Averaged Perceptron + BM25 + Prefix-Epoch Lock',
    summary: 'Scores historical tool outputs for relevance and supersession, compacting stale artifacts only at cache-safe boundaries and self-correcting on re-reads.',
    defaultEnabled: true,
    defaultMode: 'active',
  },
  {
    id: 'loopPredictor',
    name: 'Markov Loop & Thrash Predictor',
    shortName: 'Loop Predictor',
    algorithm: 'Variable-Order Markov + Beta-Binomial + Entropy Collapse',
    summary: 'Detects 1-to-3 step action cycles, oscillating edits, and futile retry chains early, injecting surgical pivot hints before tokens burn.',
    defaultEnabled: true,
    defaultMode: 'active',
  },
  {
    id: 'tokenEconomy',
    name: 'Route Bandit & Tool Distiller',
    shortName: 'Token Economy',
    algorithm: 'Decayed Beta-Bernoulli Utility + Information-Density Filter',
    summary: 'Ranks cloud and local (Ollama/LM Studio) models by cost-adjusted reliability per task archetype and strips low-entropy noise from tool output before caching.',
    defaultEnabled: true,
    defaultMode: 'active',
  },
] as const;

export const ML_ALGORITHM_BY_ID: Readonly<Record<MlAlgorithmId, MlAlgorithmMeta>> = Object.freeze(
  Object.fromEntries(ML_ALGORITHMS.map((meta) => [meta.id, meta])) as Record<MlAlgorithmId, MlAlgorithmMeta>,
);

export function isMlAlgorithmId(value: unknown): value is MlAlgorithmId {
  return typeof value === 'string' && (ML_ALGORITHM_IDS as readonly string[]).includes(value);
}

export function defaultMlSettings(): MlSettings {
  const out = {} as MlSettings;
  for (const meta of ML_ALGORITHMS) {
    out[meta.id] = { enabled: meta.defaultEnabled, mode: meta.defaultMode };
  }
  return out;
}

/**
 * Validate raw `settings.ml` strictly before applying defaults.
 * Returns null if valid (or undefined), or a human-readable error message if malformed.
 */
export function validateMlSettings(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return 'settings.ml must be an object';
  }
  const record = raw as Record<string, unknown>;
  for (const id of ML_ALGORITHM_IDS) {
    if (!(id in record) || record[id] === undefined) continue;
    const entry = record[id];
    if (typeof entry === 'boolean') continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `settings.ml.${id} must be a boolean or object`;
    }
    const obj = entry as Record<string, unknown>;
    if ('enabled' in obj && obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
      return `settings.ml.${id}.enabled must be a boolean`;
    }
    if ('mode' in obj && obj.mode !== undefined && obj.mode !== 'active' && obj.mode !== 'shadow') {
      return `settings.ml.${id}.mode must be "active" or "shadow"`;
    }
  }
  return null;
}

/**
 * Normalize raw `settings.ml` from settings.json into a complete, valid MlSettings object.
 * Accepts boolean shorthand (`ml: { thoughtBudget: false }`) or object form (`{ enabled, mode }`).
 */
export function normalizeMlSettings(raw: unknown): MlSettings {
  const defaults = defaultMlSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const record = raw as Record<string, unknown>;
  for (const id of ML_ALGORITHM_IDS) {
    const entry = record[id];
    if (typeof entry === 'boolean') {
      defaults[id] = { enabled: entry, mode: defaults[id].mode };
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : defaults[id].enabled;
      const mode: MlOperatingMode = obj.mode === 'shadow' || obj.mode === 'active' ? obj.mode : defaults[id].mode;
      defaults[id] = { enabled, mode };
    }
  }
  return defaults;
}

/** Check global kill-switch env var (`PI_ML=off` or `PI_ML=0`). */
export function isMlGloballyDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const flag = (env.PI_ML ?? '').trim().toLowerCase();
  return flag === 'off' || flag === '0' || flag === 'false';
}

/** Cross-platform path for the YunusPi agent directory (~/.pi/agent or PI_CODING_AGENT_DIR). */
export function resolveAgentDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) return path.resolve(explicitDir);
  const envDir = process.env.PI_CODING_AGENT_DIR || process.env.YUNUSPI_AGENT_DIR;
  if (envDir && envDir.trim()) return path.resolve(envDir);
  return path.join(os.homedir(), '.pi', 'agent');
}

/** Cross-platform path for persisted online ML state. */
export function resolveMlStatePath(agentDir?: string): string {
  return path.join(resolveAgentDir(agentDir), 'state', 'ml-state.json');
}

/** Compact summary string for CLI /settings list row (e.g. "5/5 on"). */
export function summarizeMlSettings(raw: unknown): string {
  const cfg = normalizeMlSettings(raw);
  let active = 0;
  let shadow = 0;
  for (const id of ML_ALGORITHM_IDS) {
    if (!cfg[id].enabled) continue;
    if (cfg[id].mode === 'shadow') shadow++;
    else active++;
  }
  const total = ML_ALGORITHM_IDS.length;
  if (shadow > 0) return `${active} on, ${shadow} shadow / ${total}`;
  return `${active}/${total} on`;
}
