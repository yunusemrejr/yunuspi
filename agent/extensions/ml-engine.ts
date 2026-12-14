import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { MlEngine } from './lib/ml/engine.ts';
import { ML_ALGORITHMS, ML_ALGORITHM_IDS, isMlAlgorithmId, normalizeMlSettings, resolveAgentDir, summarizeMlSettings } from './lib/ml/config.ts';

const levels = ['off','minimal','low','medium','high','xhigh','max','ultra'];
function available(model: any) { if (!model?.reasoning) return ['off']; return levels.filter(l => model.thinkingLevelMap?.[l] !== null && (!['xhigh','max','ultra'].includes(l) || model.thinkingLevelMap?.[l] !== undefined)); }
function utilization(ctx: any) { const u = ctx.getContextUsage?.(); return { contextUtilization: typeof u?.percent === 'number' ? u.percent / 100 : 0, contextWindow: u?.contextWindow ?? ctx.model?.contextWindow ?? 0 }; }

export default function mlEngineExtension(pi: any) {
  const agentDir = resolveAgentDir(); const settingsPath = path.join(agentDir, 'settings.json'); const engine = new MlEngine({ agentDir });
  let ready = Promise.all([engine.reloadSettingsFromDisk(), engine.loadState()]).then(() => {});
  let localProvider = (model: { provider?: string; baseUrl?: string } | string) => {
    const provider = typeof model === 'string' ? model : (model?.provider ?? '');
    const baseUrl = typeof model === 'string' ? '' : (model?.baseUrl ?? '');
    return /^(ollama|ollama-local|lmstudio|llamacpp|local-.+)$/i.test(provider) || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
  };
  void import('./lib/local-models.ts').then((m: any) => {
    if (typeof m.isLocalProvider === 'function') {
      localProvider = (model: any) => m.isLocalProvider(typeof model === 'string' ? { provider: model } : (model ?? { provider: '' }));
      engine.setLocalProviderMatcher(m.isLocalProvider);
    }
  }).catch(() => {});
  let prompt = '', turnIndex = 0, turnStarted = 0, calls = 0, errors = 0, edits = 0, verifiedChecks = 0, toolResultChars = 0, maxLoopProb = 0;
  let compacted = false, justCompacted = false, cacheWarm = false, lastCacheHitRate = 0, programmatic = false;
  let touchedFiles = new Set<string>();
  const checkCmd = /\b(?:node\s+--test|npm\s+test|pytest|cargo\s+test|go\s+test|vitest|jest|tsc\b|eslint|ruff)\b/i;
  let automaticLevel: string | undefined; let settingsQueue: Promise<void> = Promise.resolve();
  // A level the session started with counts as the user's choice (a --thinking flag, a resumed session, a goal) unless it is
  // the plain settings default; and on Anthropic's API a thinking change after the first reply drops the cached messages.
  let startLevelChecked = false, repliedThisSession = false;
  const settingsDefaultLevel = async (): Promise<string | undefined> => { try { const level = JSON.parse(await fs.readFile(settingsPath, 'utf8'))?.defaultThinkingLevel; return typeof level === 'string' ? level : undefined; } catch { return undefined; } };
  const on = (name: string, handler: (event: any, ctx: any) => any) => pi.on(name, async (event: any, ctx: any) => { try { return await handler(event, ctx); } catch { return undefined; } });
  const resetLocalCounters = () => { startLevelChecked = false; repliedThisSession = false; cacheWarm = false; justCompacted = false; lastCacheHitRate = 0; turnIndex = 0; toolResultChars = 0; maxLoopProb = 0; touchedFiles.clear(); };
  on('session_start', async () => { await ready; await engine.reloadSettingsFromDisk(); resetLocalCounters(); engine.onSessionStart(); });
  on('session_tree', () => { resetLocalCounters(); engine.onSessionReset(); });
  on('session_shutdown', async () => { await ready; await settingsQueue; await engine.flush(); });
  on('before_agent_start', async (event, ctx) => {
    await ready; await engine.reloadSettingsFromDisk(); prompt = event.prompt ?? ''; const model = ctx.model;
    if (!startLevelChecked) { startLevelChecked = true; const start = pi.getThinkingLevel(); if (start !== await settingsDefaultLevel()) engine.onUserThinkingPin(start); }
    if (repliedThisSession && model?.api === 'anthropic-messages') engine.onUserThinkingPin(pi.getThinkingLevel());
    const result = engine.onBeforeAgentStart({ prompt, model, currentThinkingLevel: pi.getThinkingLevel(), availableThinkingLevels: available(model), ...utilization(ctx), turnIndex, cacheHitRate: lastCacheHitRate, isLocal: localProvider(model ?? '') });
    const thought = result.thoughtBudget; if (thought.applied && thought.decision?.changed && available(model).includes(thought.decision.level)) { programmatic = true; automaticLevel = thought.decision.level; try { pi.setThinkingLevel(thought.decision.level, { automatic: true }); } finally { programmatic = false; } }
    const sc = result.sessionControl.applied ? result.sessionControl.decision : null;
    const hint = sc?.steeringHint ?? (sc?.shouldSuggestCompact ? `Context degradation hazard elevated (${Math.round(sc.hazard * 100)}%); keep outputs concise or compact soon.` : null);
    if (hint) return { message: { customType: 'ml-session-control', content: hint, display: false } };
  });
  on('context', (event) => {
    const atBoundary = justCompacted; justCompacted = false;
    const result = engine.onContext({ messages: event.messages, activePrompt: prompt, cacheWarm, atCompactionBoundary: atBoundary, expectedRemainingTurns: 3 });
    if (result.applied && result.messages !== event.messages) return { messages: result.messages };
  });
  on('turn_start', event => { turnIndex = event.turnIndex ?? turnIndex; turnStarted = performance.now(); calls = errors = edits = verifiedChecks = toolResultChars = maxLoopProb = 0; touchedFiles.clear(); });
  on('tool_call', event => { calls++; const fp = event.input?.path ?? event.input?.file_path; if (typeof fp === 'string' && fp.trim()) touchedFiles.add(fp.trim()); engine.onToolCall(event); });
  on('tool_result', event => {
    if (event.isError) errors++;
    else {
      if (event.toolName === 'edit' || event.toolName === 'write') edits++;
      if (event.toolName === 'bash' && checkCmd.test(String(event.input?.command ?? ''))) verifiedChecks++;
    }
    const result = engine.onToolResult({ ...event, exitCode: event.details?.exitCode });
    const out = result.content;
    if (typeof out === 'string') toolResultChars += out.length;
    else if (Array.isArray(out)) for (const p of out) if (p?.type === 'text' && typeof p.text === 'string') toolResultChars += p.text.length;
    const lp = result.loopPredictor?.decision?.loopProbability;
    if (typeof lp === 'number' && lp > maxLoopProb) maxLoopProb = lp;
    if (result.changed) return { content: result.content };
  });
  on('turn_end', (event, ctx) => {
    const usage = event.message?.usage ?? {}; const model = ctx.model;
    repliedThisSession = true;
    const hitRate = (usage.cacheRead ?? 0) / Math.max(1, (usage.input ?? 0) + (usage.cacheRead ?? 0));
    const isLocal = localProvider(model ?? '');
    lastCacheHitRate = hitRate;
    cacheWarm = (usage.cacheRead ?? 0) > 0 || (usage.cacheWrite ?? 0) > 0 || !isLocal;
    engine.onTurnEnd({ thinkingTokens: usage.thinkingTokens ?? 0, totalTokens: usage.totalTokens ?? ((usage.input ?? 0) + (usage.output ?? 0)), toolResultTokens: Math.ceil(toolResultChars / 4), repetitionRatio: maxLoopProb, costUsd: usage.cost?.total ?? 0, latencyMs: turnStarted ? performance.now() - turnStarted : 0, toolCalls: calls, toolErrors: errors, successfulEdits: edits, verifiedChecks, uniqueNewFiles: touchedFiles.size, provider: model?.provider, modelId: model?.id, isLocal, cacheHitRate: hitRate, ...utilization(ctx), compacted });
    compacted = false;
  });
  on('session_before_compact', event => { engine.onBeforeCompact({ messages: event.preparation?.messagesToSummarize ?? [], activePrompt: prompt }); });
  on('session_compact', () => { compacted = true; justCompacted = true; cacheWarm = false; engine.onCompact(); });
  on('model_select', () => { cacheWarm = false; });
  on('thinking_level_select', event => { if (programmatic || automaticLevel === event.level) { automaticLevel = undefined; return; } engine.onUserThinkingPin(event.level); });
  on('agent_end', () => {});
  async function saveSettings(mutator: (settings: ReturnType<typeof normalizeMlSettings>) => void) {
    const task = settingsQueue.catch(() => {}).then(async () => {
      let root: Record<string, any>; try { const raw = JSON.parse(await fs.readFile(settingsPath, 'utf8')); if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid settings file'); root = raw; } catch (e: any) { if (e?.code !== 'ENOENT') throw e; root = {}; }
      const ml = normalizeMlSettings(root.ml); mutator(ml); root.ml = ml; await fs.mkdir(agentDir, { recursive: true }); const tmp = `${settingsPath}.${randomUUID()}.tmp`;
      try { await fs.writeFile(tmp, `${JSON.stringify(root, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); await fs.rename(tmp, settingsPath); } finally { await fs.unlink(tmp).catch(() => {}); }
      engine.updateSettings(ml);
    }); settingsQueue = task; return task;
  }
  pi.registerCommand('ml', { description: 'View and configure the local ML engine', argumentHint: '[status|on|off|mode|recommend|reset|help]', handler: async (args: string, ctx: any) => {
    try {
      await ready; const [command = 'status', target, mode, ...extra] = args.trim().split(/\s+/).filter(Boolean); const notify = (s: string, level = 'info') => ctx.ui.notify(s, level);
      const help = 'Usage: /ml [list|status|help] | /ml on|off <id|all> | /ml mode <id|all> active|shadow | /ml recommend [task] | /ml reset [id|all]';
      if (command === 'help') return notify(help);
      if (command === 'status' || command === 'list') { await engine.reloadSettingsFromDisk(); const s = engine.getDashboardSnapshot(); const rows = ML_ALGORITHMS.map(m => { const c = s.settings[m.id], st = s.algorithms[m.id]; return `${m.id.padEnd(16)} ${(s.globallyDisabled || !c.enabled ? 'off' : c.mode).padEnd(7)} ${String(st.totalDecisions).padStart(7)} ${String(st.estimatedTokensSaved).padStart(10)}`; }); const diag = [s.diagnostics?.settingsError && `Settings warning (fail-safe shadow): ${s.diagnostics.settingsError}`, s.diagnostics?.stateError && `State warning: ${s.diagnostics.stateError}`].filter(Boolean); return notify([`ML Intelligence (${summarizeMlSettings(s.settings)})`, 'Algorithm        Mode    Decisions  Est. saved', ...rows, `Total saved: ${s.totals.estimatedTokensSaved} tokens | latency avg ${s.totals.avgLatencyMs.toFixed(2)} ms, p99 ${s.totals.p99LatencyMs.toFixed(2)} ms`, ...diag].join('\n')); }
      if (command === 'recommend') { const task = [target, mode, ...extra].filter(Boolean).join(' ') || prompt; const models = ctx.modelRegistry?.getAvailable?.() ?? []; const candidates = models.map((m: any) => ({ provider: m.provider, modelId: m.id, baseUrl: m.baseUrl, isLocal: localProvider(m), costUsd: m.cost?.input ? m.cost.input / 1000000 : undefined })); const ranked = engine.recommendRoutes(candidates, task); return notify(ranked.length ? ranked.slice(0,10).map((m: any, i: number) => `${i+1}. ${m.provider}/${m.modelId} (${m.utility.toFixed(3)})`).join('\n') : 'No route recommendations available. Enable Token Economy and configure available models.'); }
      if (command === 'reset') { if (target && target !== 'all' && !isMlAlgorithmId(target)) return notify(help, 'error'); engine.resetAlgorithm(target && target !== 'all' && isMlAlgorithmId(target) ? target : undefined); await engine.flush(); return notify('ML learning state reset.'); }
      if (command === 'on' || command === 'off' || command === 'mode') { if (!target || (target !== 'all' && !isMlAlgorithmId(target)) || (command === 'mode' && mode !== 'active' && mode !== 'shadow')) return notify(help, 'error'); const ids = target === 'all' ? ML_ALGORITHM_IDS : [target]; await saveSettings(settings => { for (const id of ids) { if (command === 'mode') settings[id].mode = mode as 'active' | 'shadow'; else settings[id].enabled = command === 'on'; } }); return notify('ML settings saved.'); }
      notify(help, 'error');
    } catch (error: any) { ctx.ui.notify(`ML command failed: ${error?.message ?? 'unknown error'}`, 'error'); }
  } });
}
