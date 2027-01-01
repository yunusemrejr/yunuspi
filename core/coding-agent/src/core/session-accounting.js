/** Pure session accounting shared by the owned footer and harness reports. */
import { addUsageToTotals, createUsageTotals } from './usage-totals.js';
import { isFlatPlanProvider } from '@yunuspi/ai/utils/flat-plan';
import { applyRetainedChildCost } from './subagent-cost-recovery.js';
export { recoverRetainedChildCosts } from './subagent-cost-recovery.js';
// Older provider adapters stored a structured rate-limit refusal in the
// error string. A status prefix alone cannot distinguish a failed retry or
// a partial stream from a refused request.
function rateLimitRefusal(message) {
  const usage = message.usage;
  if (message.stopReason !== 'error' || !usage || message.responseId || message.content?.length ||
      usage.dispatchOutcome || usage.costDetails || usage.cost?.source || typeof usage.cost === 'number' ||
      usage.cost?.total || usage.input || usage.output || usage.totalTokens || usage.cacheRead || usage.cacheWrite || usage.reasoning ||
      (message.providerRetry?.status != null && message.providerRetry.status !== 429)) return false;
  const text = message.errorMessage;
  if (typeof text !== 'string' || text.length > 8192 || !/^429[: ]+\{/.test(text)) return false;
  try {
    const body = JSON.parse(text.slice(text.indexOf('{')));
    return body.code === 429 && typeof body.message === 'string' && /rate limit/i.test(body.message) &&
      !body.usage && !body.id && !body.output && !body.choices;
  } catch { return false; }
}

/** Compact accounting facts; no prompt, endpoint, credential or response text. */
export function readCostEvidence(usage, provider) {
  const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const details = usage?.costDetails;
  if (details && valid(details.reported) && valid(details.estimated) &&
      ['unknown', 'subscription', 'seen'].every(k => typeof details[k] === 'boolean')) {
    return {reported:details.reported, estimated:details.estimated, unknown:details.unknown, subscription:details.subscription, seen:details.seen, estimatedUsage:details.estimatedUsage === true || details.estimated > 0};
  }
  const cost = usage?.cost;
  if (usage?.dispatchOutcome === 'not-dispatched' || (usage?.dispatchOutcome === 'rejected' &&
      !details && cost == null && !['input','output','cacheRead','cacheWrite','reasoning','totalTokens'].some(key => usage[key])))
    return {reported:0, estimated:0, unknown:false, subscription:false, seen:true, estimatedUsage:false};
  if (provider === 'openai-codex' || isFlatPlanProvider(provider ?? cost?.provider) || cost?.billing === 'subscription')
    return {reported:0, estimated:0, unknown:false, subscription:true, seen:false, estimatedUsage:false};
  const n = typeof cost === 'number' ? cost : cost?.total;
  const reported = cost?.source === 'provider-reported';
  const provided = reported || cost?.source === 'provider-estimate';
  // OpenRouter credits are USD-denominated. BYOK separately bills upstream;
  // on ordinary routed calls upstream cost is already included in the total.
  const byok = reported && cost.byok === true && (provider ?? cost.provider) === 'openrouter';
  const upstream = byok && valid(cost.upstreamInferenceCost) ? cost.upstreamInferenceCost : undefined;
  // Initial child counters are zero before a response arrives. Only a price
  // receipt or explicitly complete pricing can establish a zero charge.
  const seen = valid(n) && (n > 0 || provided || cost?.complete === true);
  return {
    reported:(seen && reported ? n : 0) + (upstream ?? 0),
    estimated:seen && !reported ? n : 0,
    unknown:!seen || !reported && cost?.complete === false || Boolean(details) || byok && upstream === undefined,
    subscription:false,
    seen:seen || upstream !== undefined,
    estimatedUsage:seen && !reported,
  };
}

export function mergeCostEvidence(left, right) {
  return {reported:left.reported + right.reported, estimated:left.estimated + right.estimated,
    unknown:left.unknown || right.unknown, subscription:left.subscription || right.subscription, seen:left.seen || right.seen, estimatedUsage:Boolean(left.estimatedUsage || right.estimatedUsage || left.estimated > 0 || right.estimated > 0)};
}

// A provider receipt can correct a model-price estimate down to zero. An
// incomplete or stale snapshot must never replace measured billing evidence.
function costEvidenceQuality(evidence) {
  if (evidence.subscription) return 5;
  if (!evidence.seen) return 0;
  if (evidence.estimatedUsage) return evidence.unknown ? 1 : 2;
  return evidence.unknown ? 3 : 4;
}

/** Zero-initialized counters alone are not a measurement of a launched child. */
export function hasRecordedTokenUsage(usage, noExecution = false) {
  const counts = ['input','output','cacheRead','cacheWrite','reasoning','turns']
    .map(k => usage?.[k]).filter(n => typeof n === 'number' && Number.isFinite(n) && n >= 0);
  return counts.length > 0 && (counts.some(n => n > 0) || noExecution || readCostEvidence(usage).seen);
}

const elevenLabsMediaOwner = owner => owner === 'audio_generate' || owner === 'narration_tts';
const elevenLabsRequestId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined;
const linkedAuxiliaryMetric = data => typeof data?.billingReceiptId === 'string' && /^[0-9a-f-]{36}$/.test(data.billingReceiptId);
function elevenLabsBillingUnits(value) {
  const amount = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

/** Older media tools kept provider billing units in successful tool details.
 * Exact request or tool-call identities supersede that copy when available. */
function recoverElevenLabsUsage(messages, rows, validIdentity) {
  const requests = new Set(), calls = new Set(), unlinkedRoutes = new Set(), recovered = new Set();
  for (const row of rows.values()) {
    if (!row.elevenLabsMedia) continue;
    if (row.requestId) requests.add(row.requestId);
    if (row.toolCallId) calls.add(JSON.stringify([row.owner, row.toolCallId]));
    if (!row.requestId && !row.toolCallId) unlinkedRoutes.add(JSON.stringify([row.owner, row.route]));
  }
  for (const message of messages) {
    const { details, toolName: owner, toolCallId } = message;
    if (message.isError || message.usage || details?.provider !== 'elevenlabs' || !validIdentity(toolCallId, 160) ||
        !validIdentity(details.model, 128)) continue;
    const route = `elevenlabs/${details.model}`;
    // Receipts from versions without either identifier may cover an older
    // result on the same route. Avoid projecting a second uncertain bill.
    if (unlinkedRoutes.has(JSON.stringify([owner, route]))) continue;
    const candidates = owner === 'narration_tts'
      ? Array.isArray(details.receipts) ? details.receipts.filter(row => row?.reused === false && elevenLabsRequestId(row.requestId)) : []
      : details.decodeVerified === true && ['sfx','music'].includes(details.kind) ? [details] : [];
    for (const candidate of candidates) {
      const requestId = elevenLabsRequestId(candidate.requestId);
      const call = JSON.stringify([owner, toolCallId]);
      if (requestId ? requests.has(requestId) : calls.has(call)) continue;
      const billingUnits = elevenLabsBillingUnits(candidate.characterCost);
      if (billingUnits === undefined) continue;
      const id = requestId ? `legacy-elevenlabs:request:${requestId}` : `legacy-elevenlabs:tool:${toolCallId}`;
      if (recovered.has(id)) continue;
      recovered.add(id);
      const evidence = readCostEvidence(billingUnits === 0 ? {cost:{total:0,source:'provider-reported'}} : undefined);
      rows.set(JSON.stringify([owner,id]), {id, owner, route, status:'completed', usage:{costDetails:evidence},
        usageRecorded:false, tokens:0, billingUnits, evidence});
    }
  }
}

/** Direct SDK calls are auxiliary requests, not assistant turns or child agents.
 * Receipts contain only identity and provider accounting. A pending receipt is
 * not a zero charge; a late final receipt replaces the same request once. */
export function collectAuxiliaryModelUsage(entries) {
  const rows = new Map();
  const fields = ['input','output','cacheRead','cacheWrite','reasoning'];
  const statuses = new Set(['pending','completed','failed','cancelled','timeout']);
  const identity = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && /^[a-zA-Z0-9_.:-]+$/.test(value);
  const routePart = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\s\x00-\x1f\x7f]/.test(value);
  const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const summaries = [], olderMedia = [];
  let truncated = false;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type === 'message' && entry.message?.role === 'toolResult' && elevenLabsMediaOwner(entry.message.toolName)) olderMedia.push(entry.message);
    if ((entry?.type === 'compaction' || entry?.type === 'branch_summary') && !entry.fromHook && Array.isArray(entry.usage?.summaryReceiptIds)) summaries.push(entry);
    if (entry?.type !== 'custom' || entry.customType !== 'auxiliary-model-usage-v1') continue;
    const data = entry.data;
    if (!data || !identity(data.id,160) || !identity(data.owner,64) || !routePart(data.provider,128) || !routePart(data.model,256) || !statuses.has(data.status)) { truncated = true; continue; }
    const key = JSON.stringify([data.owner,data.id]), route = `${data.provider}/${data.model}`;
    const old = rows.get(key);
    // Never guess a changed route or evict an earlier bill to fit a bound.
    // The map is bounded by the retained transcript's distinct request IDs.
    if (old && old.route !== route) { truncated = true; continue; }
    const usage = Object.fromEntries(fields.filter(k => valid(data.usage?.[k])).map(k => [k,data.usage[k]]));
    const evidence = readCostEvidence(data.usage, data.usage ? data.provider : undefined);
    if (data.status === 'pending') evidence.unknown = true;
    usage.costDetails = evidence;
    const usageRecorded = hasRecordedTokenUsage(usage);
    const tokens = fields.filter(k => k !== 'reasoning').reduce((sum,k) => sum + (usage[k] ?? 0),0);
    const next = {id:data.id, owner:data.owner, route, status:data.status, usage, usageRecorded, tokens, evidence,
      accountingOnly:entry.accountingOnly === true || old?.accountingOnly === true, hasUsage:!!data.usage || old?.hasUsage === true};
    if (data.owner === 'jev' && data.provider === 'openrouter' && typeof data.site === 'string' && /^[\w.-]{1,48}$/.test(data.site)) next.jevSite = data.site;
    if (data.provider === 'elevenlabs' && elevenLabsMediaOwner(data.owner)) {
      next.elevenLabsMedia = true;
      next.requestId = elevenLabsRequestId(data.requestId) ?? old?.requestId;
      next.toolCallId = identity(data.toolCallId,160) ? data.toolCallId : old?.toolCallId;
      next.billingUnits = elevenLabsBillingUnits(data.characterCost) ?? old?.billingUnits;
    }
    if (old) {
      // Provider billing may correct an earlier estimate down to zero. Missing
      // or replayed estimate receipts cannot erase already measured usage.
      if (costEvidenceQuality(evidence) < costEvidenceQuality(old.evidence) ||
          data.usage?.dispatchOutcome === 'rejected' && (old.usageRecorded || old.evidence.seen)) next.evidence = old.evidence;
      if (!usageRecorded || old.usageRecorded && tokens < old.tokens) {
        next.usage = old.usage; next.usageRecorded = old.usageRecorded; next.tokens = old.tokens;
      }
      next.usage = {...next.usage, costDetails:next.evidence};
      if (data.status === 'pending' || old.status === 'completed') next.status = old.status;
    }
    rows.set(key,next);
  }
  if (olderMedia.length) recoverElevenLabsUsage(olderMedia, rows, identity);
  const coveredSummaries = new Set(), coveredReceipts = new Set(), legacyReceipts = new Set();
  for (const entry of summaries) {
    const ids = entry.usage.summaryReceiptIds;
    if (ids.length === 0 || ids.length > 2 || new Set(ids).size !== ids.length || ids.some(id => !identity(id, 160))) continue;
    const owner = entry.type === 'compaction' ? 'compaction' : 'branch-summary';
    const keys = ids.map(id => JSON.stringify([owner,id]));
    if (keys.every(key => {
      const row = rows.get(key);
      return row?.accountingOnly && row.hasUsage && row.status !== 'pending';
    })) {
      coveredSummaries.add(entry);
      for (const key of keys) coveredReceipts.add(key);
    } else {
      // A legacy aggregate still covers the whole summary if its linked
      // receipts are missing from an imported or interrupted transcript.
      for (const key of keys) if (rows.get(key)?.accountingOnly) legacyReceipts.add(key);
    }
  }
  for (const key of legacyReceipts) if (!coveredReceipts.has(key)) rows.delete(key);
  return {rows:[...rows.values()], truncated, coveredSummaries};
}

// A stable logical owner is independent of the union tree's representative.
function createAliasIndex() {
  const aliases = new Map(), groups = new Map();
  const group = key => {
    let item = groups.get(key);
    if (!item) groups.set(key, item = { key, rank: 0 });
    return item;
  };
  const resolve = alias => {
    let item = aliases.get(alias);
    if (!item) return undefined;
    while (item.parent) {
      if (item.parent.parent) item.parent = item.parent.parent;
      item = item.parent;
    }
    return item.key;
  };
  return {
    get: resolve,
    *[Symbol.iterator]() {
      for (const alias of aliases.keys()) yield [alias, resolve(alias)];
    },
    set(alias, key) {
      aliases.set(alias, group(key));
    },
    merge(duplicate, key) {
      const from = groups.get(duplicate);
      if (!from) return;
      const to = group(key);
      if (from.rank > to.rank) {
        to.parent = from;
        from.key = key;
        groups.set(key, from);
      } else {
        from.parent = to;
        if (from.rank === to.rank) to.rank++;
      }
      groups.delete(duplicate);
    },
  };
}
// Keep the legacy second argument for positional compatibility. The session's
// billing status comes from recorded requests, independent of the active model.
export function collectSessionCost(entries, _legacySubscription = false, auxiliaryRequests = collectAuxiliaryModelUsage(entries), onRecoveryChange) {
  entries = Array.isArray(entries) ? entries.filter(entry => entry && typeof entry === "object") : [];
  const sessionId = entries[0]?.type === 'session' ? entries[0].id : undefined;
  const empty = () => ({reported:0, estimated:0, unknown:false, subscription:false, seen:false});
  const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const rows = new Map(), nodes = new Map(), aliases = createAliasIndex();
  const retainedChildren = [];
  const retainedChildAnchors = new Map();
  const pending = new Set(), settled = new Set(), seenEntries = new Set(), responses = new Map();
  let main = empty(), children = empty(), auxiliary = empty(), truncated = false;
  const addRow = (scope, route, evidence, billingUnits) => {
    const key = `${scope}:${route}`;
    const previous = rows.get(key) ?? {scope, route, ...empty()};
    rows.set(key, {...previous, ...mergeCostEvidence(previous,evidence),
      ...(Number.isFinite(billingUnits) ? {billingUnits:(previous.billingUnits ?? 0) + billingUnits} : {})});
  };
  const addDirect = (scope, route, evidence) => {
    if (scope === 'main') main = mergeCostEvidence(main,evidence);
    else auxiliary = mergeCostEvidence(auxiliary,evidence);
    addRow(scope,route,evidence);
  };
  const mergeNode = (old, next, key = next.key) => {
    if (!old) return {...next, key};
    const own = next.own, value = next.value;
    const correction = own && old.own && next.turns > 0 && next.turns === old.turns &&
      own.seen && own.estimated === 0 && !own.estimatedUsage && old.own.estimatedUsage && !own.unknown;
    const staleEstimate = own?.estimatedUsage && old.own?.seen && !old.own.estimatedUsage && !old.own.unknown && next.turns > 0 && next.turns === old.turns;
    const quality = e => (e?.unknown ? 0 : 1) + (e?.seen && !e.estimatedUsage ? 2 : 0);
    const chosen = !staleEstimate && (correction || valid(value) && (!valid(old.value) || value > old.value || value === old.value && quality(own) >= quality(old.own))) ? next : old;
    return {...chosen, key, native:chosen.native ?? next.native ?? old.native, routes:chosen.routes ?? old.routes,
      nested:new Set([...old.nested, ...next.nested])};
  };
  const nativeId = node => typeof node?.runId === 'string' ? `${node.runId}:0` : typeof node?.id === 'string' ? `${node.id}:0` : undefined;
  const idOf = (node, fallback) => {
    if (Number.isSafeInteger(node?.attempt) && node.attempt > 0) fallback += `:attempt-${node.attempt}`;
    const native = nativeId(node), id = native ?? fallback;
    const file = typeof node?.sessionFile === 'string' ? `file:${node.sessionFile}` : undefined;
    const previous = nodes.get(aliases.get(fallback) ?? fallback);
    // An exact wrapper row can gain a native identity later. A different
    // explicit native ID also separates invocations that reuse a session file.
    const sameRow = !native || !previous?.native || previous.native === native;
    const fileOwner = file ? nodes.get(aliases.get(file) ?? file) : undefined;
    const sameFileOwner = !native || !fileOwner?.native || fileOwner.native === native;
    const ids = [...new Set([id, ...(sameRow ? [fallback] : []), ...(file && sameFileOwner ? [file] : [])])];
    const keys = [...new Set(ids.map(value => aliases.get(value) ?? value))];
    const key = keys.find(value => nodes.has(value)) ?? id;
    for (const duplicate of keys) if (duplicate !== key && nodes.has(duplicate)) {
      nodes.set(key, mergeNode(nodes.get(key), nodes.get(duplicate), key));
      nodes.delete(duplicate);
      aliases.merge(duplicate, key);
    }
    for (const value of ids) aliases.set(value, key);
    return key;
  };
  const recordNode = (node, fallback, depth = 0) => {
    if (!node || typeof node !== 'object') { truncated = true; return undefined; }
    if (depth >= 16) { truncated = true; return undefined; }
    const key = idOf(node,fallback);
    const nested = new Set();
    const visit = (list, prefix) => {
      if (!Array.isArray(list)) return;
      list.forEach((child,i) => { const id = recordNode(child,`${key}/${prefix}:${i}`,depth+1); if (id) nested.add(id); });
    };
    visit(node.children,'child');
    for (const [i,step] of (Array.isArray(node.steps) ? node.steps : []).entries()) visit(step?.children,`step:${i}`);
    const inclusive = valid(node.totalCost?.costUsd) ? node.totalCost.costUsd : undefined;
    const own = node.usage ? readCostEvidence(node.usage, node.provider ?? node.usage.cost?.provider) : undefined;
    const totalEvidence = node.totalCost?.costDetails ? readCostEvidence({costDetails:node.totalCost.costDetails}) : undefined;
    const value = inclusive ?? (own?.seen ? own.reported + own.estimated : undefined);
    const next = {key, native:nativeId(node), own, inclusive, totalEvidence, nested, value, usage:node.usage,
      turns:node.usage?.turns, routes:node.usage?.costByModel, route:node.model ?? node.usage?.cost?.model ?? 'unattributed child',
      incomplete:node.accountingIncomplete === true, explicitUnknown:own?.unknown && !!(own.seen || node.usage?.costDetails || node.usage?.cost?.complete === false) || totalEvidence?.unknown === true};
    nodes.set(key,mergeNode(nodes.get(key),next));
    return key;
  };
  // A bare running placeholder carries lifecycle, not accounting: no usage,
  // no inclusive total, no nested graph, no completion markers. It must
  // neither mint an unattributed cost node nor settle the run.
  const isPlaceholderResult = (node) => node && typeof node === 'object' &&
    !node.usage && node.totalCost === undefined && !Array.isArray(node.children) && !Array.isArray(node.steps) &&
    !node.error && typeof node.exitCode !== 'number' && !node.stopped && !node.interrupted && !node.detached;
  const record = (data, terminal) => {
    if (!data || typeof data !== 'object') return;
    const root = data.runId ?? data.asyncId ?? data.id;
    if (typeof root !== 'string') return;
    const results = Array.isArray(data.results) ? data.results : [];
    const informative = results.length > 0 && results.every((node) => !isPlaceholderResult(node));
    if (terminal && informative) { pending.delete(root); settled.add(root); }
    else if (!settled.has(root)) pending.add(root);
    if (!Array.isArray(data.results)) return;
    data.results.forEach((node,i) => { if (!isPlaceholderResult(node)) recordNode(node,`${root}:${node?.index ?? i}`); });
  };
  for (const entry of entries) {
    const m = entry.type === 'message' ? entry.message : undefined;
    if (m?.role === 'toolResult' && m.toolName === 'subagent') record(m.details, !m.details?.asyncId && Array.isArray(m.details?.results) && m.details.results.length > 0);
    if (entry.type === 'custom' && entry.customType === 'subagent-cost-v1') {
      if (entry.data?.recoveredForSessionId !== undefined) {
        if (typeof entry.data.recoveredForSessionId === 'string' && (sessionId === undefined || entry.data.recoveredForSessionId === sessionId)) {
          if (entry.data.privateWorkflow) record(entry.data,true);
          else retainedChildren.push(entry);
        }
        continue;
      }
      record(entry.data,true);
      // Helper wrappers (auto-assist, quality-review, ...) carry the native
      // run's usage inside their own cost record; the native id never gets a
      // record of its own. Settle the linked native id so pending/unknown
      // reflect genuinely missing accounting, not the wrapper/native split.
      // Same linkage discipline as the metrics helper-run repair: exact
      // run-0 session paths only, never model, timing or neighbors.
      for (const node of Array.isArray(entry.data?.results) ? entry.data.results : []) {
        if (!node || typeof node !== 'object') continue;
        if (isPlaceholderResult(node)) {
          if (entry.data.results.length === 1 && typeof node.sessionFile === 'string') {
            retainedChildAnchors.set(JSON.stringify([entry.data.runId, node.sessionFile]), node);
          }
          continue;
        }
        if (typeof node.runId === 'string') { pending.delete(node.runId); settled.add(node.runId); }
        if (!node.usage) continue;
        const file = node.sessionFile;
        if (typeof file !== 'string' || file.length > 4096 || file.split('/').some((p) => p === '.' || p === '..')) continue;
        const native = file.match(/^\/.*\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/run-0\/session\.jsonl$/)?.[1];
        if (native) { pending.delete(native); settled.add(native); }
      }
    }
    if (entry.type === 'custom' && entry.customType === 'subagent-lifecycle-v1') {
      const data = entry.data;
      // Terminal lifecycle without cost remains pending until accounting arrives.
      // A harness helper's native run is accounted by its wrapper record
      // (scope council, review, skill discovery); pending it separately left
      // the total partial ("+?") whenever a helper was aborted.
      const helperNative = data?.results?.length === 1 && ['automatic-free-assistant','automatic-skill-discovery'].includes(data.results[0]?.agent) && !/^(?:auto-assist|quality-review|skill-discovery|scope-council)-/.test(data.runId);
      if (typeof data?.runId === 'string' && !helperNative && !settled.has(data.runId) && data.results?.some(r=>r.status !== 'queued')) pending.add(data.runId);
    }
    // Semantic judges use OpenRouter. Jev's legacy amount may be estimated;
    // Span amounts come from provider usage. Old Span writers coerced absent
    // prices to zero, so only positive or explicitly sourced zero is evidence.
    if (entry.type === 'custom' && ['jev-usage-v1','span-usage-v1'].includes(entry.customType)) {
      const data = entry.data;
      const span = entry.customType === 'span-usage-v1';
      // A logical decision can be saved after navigation. Its source branch
      // owns the submitted request, so following the metric must not move cost.
      if (linkedAuxiliaryMetric(data)) continue;
      // A timeout without a receipt is still unpriced activity.
      const known = valid(data?.costUsd) && (!span || data.costUsd > 0 || data.costSource === 'provider-reported');
      const cost = known ? data.costUsd : 0;
      const reported = span ? data?.costSource !== 'estimate' : data?.costSource === 'provider-reported';
      const evidence = {reported:reported ? cost : 0, estimated:reported ? 0 : cost, unknown:!known && data?.cached !== true, subscription:false, seen:known || data?.cached === true, estimatedUsage:!reported && data?.cached !== true};
      auxiliary = mergeCostEvidence(auxiliary, evidence);
      addRow('auxiliary', typeof data?.model === 'string' && data.model ? `openrouter/${data.model.slice(0,128)}` : `openrouter/${span?'span':'jev'}`, evidence);
    }
    const isMain = m?.role === 'assistant';
    const isAuxiliary = m?.role === 'toolResult' && !['subagent','bg_wait'].includes(m.toolName) && m.usage || ['compaction','branch_summary'].includes(entry.type);
    if ((!isMain && !isAuxiliary) || auxiliaryRequests.coveredSummaries.has(entry)) continue;
    const usage = m ? m.usage : entry.usage;
    const provider = m?.provider ?? usage?.cost?.provider;
    const model = m?.model ?? usage?.cost?.model;
    const evidence = readCostEvidence(isMain && rateLimitRefusal(m) ? { dispatchOutcome: 'rejected' } : usage, provider);
    const scope = isMain ? 'main' : 'auxiliary';
    const route = provider && model ? `${provider}/${model}` : 'unattributed usage';
    if (typeof m?.responseId === 'string' && m.responseId) {
      const id = JSON.stringify([provider, m.responseId]);
      const existing = responses.get(id);
      if (!existing || costEvidenceQuality(evidence) > costEvidenceQuality(existing.evidence)) {
        responses.set(id, {scope, route, evidence});
      }
      continue;
    }
    if (entry.id && seenEntries.has(entry.id)) continue;
    if (entry.id) seenEntries.add(entry.id);
    addDirect(scope,route,evidence);
  }
  for (const {scope,route,evidence} of responses.values()) addDirect(scope,route,evidence);
  truncated ||= auxiliaryRequests.truncated;
  for (const row of auxiliaryRequests.rows) {
    auxiliary = mergeCostEvidence(auxiliary, row.evidence);
    addRow('auxiliary', row.route, row.evidence, row.billingUnits);
  }
  // Recovery describes an already recorded physical child. Resolve the exact
  // file alias after all native/wrapper snapshots, regardless of append order.
  for (const entry of retainedChildren) {
    const { runId, results, childLedgerCoverage } = entry.data;
    if (!Array.isArray(results) || results.length !== 1 || typeof results[0]?.sessionFile !== 'string') continue;
    const row = results[0];
    let key = aliases.get(`file:${row.sessionFile}`);
    if (key === undefined) {
      const anchor = retainedChildAnchors.get(JSON.stringify([runId, row.sessionFile]));
      if (!anchor) continue;
      key = recordNode(anchor, `${runId}:${anchor.index ?? 0}`);
    }
    const node = nodes.get(key);
    if (!node || node.nested.size) continue;
    const updated = applyRetainedChildCost(node, row, childLedgerCoverage);
    if (updated !== node) {
      nodes.set(key, updated);
      onRecoveryChange?.(entry);
    }
    pending.delete(runId);
  }
  // Resolve inclusive tree snapshots into own charges. A shared descendant can
  // appear in both a workflow and a step; it is charged once for the session.
  for (const node of nodes.values()) node.nested = new Set([...node.nested].map(key => aliases.get(key) ?? key));
  const totals = new Map();
  const totalFor = key => {
    if (totals.has(key)) return totals.get(key);
    const root = nodes.get(key);
    if (!root) return 0;
    const frameFor = (id, node) => ({ id, node, edges: node.nested.values(), nested: 0 });
    const stack = [frameFor(key, root)];
    const visiting = new Set([key]);
    // Shallow receipts can form deep chains once their child identities join.
    while (stack.length) {
      const frame = stack.at(-1);
      const edge = frame.edges.next();
      if (!edge.done) {
        const id = edge.value;
        if (totals.has(id)) frame.nested += totals.get(id);
        else if (visiting.has(id)) truncated = true;
        else {
          const child = nodes.get(id);
          if (child) {
            visiting.add(id);
            stack.push(frameFor(id, child));
          }
        }
        continue;
      }
      const own = frame.node.own?.seen ? frame.node.own.reported + frame.node.own.estimated : 0;
      const total = Math.max(frame.node.inclusive ?? 0, own + frame.nested);
      totals.set(frame.id, total);
      visiting.delete(frame.id);
      stack.pop();
      if (stack.length) stack.at(-1).nested += total;
    }
    return totals.get(key);
  };
  let childPending = 0;
  for (const node of nodes.values()) {
    const nested = [...node.nested].reduce((sum,id)=>sum+totalFor(id),0);
    const total = totalFor(node.key);
    const ownTotal = Math.max(0,total - nested);
    let evidence = node.own ?? (node.totalEvidence ? {...node.totalEvidence} :
      readCostEvidence({cost:ownTotal > 0 ? ownTotal : node.inclusive}));
    if (!node.own && nested > 0) {
      // Inclusive provenance cannot establish each descendant's share.
      evidence = {reported:0,estimated:ownTotal,unknown:node.incomplete,subscription:evidence.subscription,seen:ownTotal > 0};
    } else if (ownTotal > evidence.reported + evidence.estimated) {
      evidence = {...evidence, estimated:evidence.estimated + ownTotal - evidence.reported - evidence.estimated, seen:true};
    }
    if (!node.own && node.inclusive === undefined && node.nested.size > 0) evidence = empty();
    evidence.unknown ||= node.incomplete;
    children = mergeCostEvidence(children,evidence);
    for (const gap of node.retainedCoverage?.gaps?.values() ?? []) if (gap.state === 'pending') childPending++;
    const routes = Array.isArray(node.routes) ? node.routes.filter(r=>typeof r?.route === 'string' && r.route.length <= 512).map(r=>({route:r.route,evidence:readCostEvidence({costDetails:r.evidence})})) : [];
    const routeTotal = routes.reduce((sum,r)=>sum+r.evidence.reported+r.evidence.estimated,0);
    if (routes.length && Math.abs(routeTotal - evidence.reported - evidence.estimated) < 1e-10)
      for (const r of routes) addRow('children',r.route,r.evidence);
    else addRow('children',node.route,evidence);
  }
  const evidence = mergeCostEvidence(mergeCostEvidence(main,auxiliary),children);
  evidence.unknown ||= pending.size > 0 || truncated;
  // Empty history has no spend. A missing price on a recorded request stays unknown.
  if (!evidence.seen && !evidence.unknown && !evidence.subscription && !rows.size && !nodes.size) evidence.seen = true;
  const total = evidence.reported + evidence.estimated;
  const amount = total > 0 && total < 0.000001 ? total.toExponential(3) : total > 0 && total < 1 ? total.toFixed(6) : total.toFixed(3);
  const formatted = evidence.seen ? `$${evidence.estimatedUsage ? '~' : ''}${amount}${evidence.unknown ? '+?' : ''}${evidence.subscription ? ' (sub)' : ''}` : evidence.subscription ? `sub${evidence.unknown ? '+?' : ''}` : '$?';
  return {total, ...evidence, main, children, auxiliary, pending:pending.size + childPending + auxiliaryRequests.rows.filter(row=>row.status === 'pending').length, rows:[...rows.values()], formatted};
}

/** Shared by live RPC and the offline desktop history reader. The whole
 * transcript counts toward spend, including branches absent from the page. */
export function collectSessionStats(entries) {
  const counts = {userMessages:0, assistantMessages:0, toolCalls:0, toolResults:0, totalMessages:0};
  const usageTotals = createUsageTotals();
  const auxiliaryRequests = collectAuxiliaryModelUsage(entries);
  const toolIds = new Set(), toolCounts = new Map(), decisionEntries = new Set();
  const decisionReceiptIds = new Set(auxiliaryRequests.rows.filter(row => row.owner === 'jev').map(row => row.id));
  let unnamedTools = 0, decisionResponses = 0, cachedDecisionResponses = 0, unlinkedDecisionRequests = 0;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.type === 'custom' && entry.customType === 'jev-usage-v1') {
      if (typeof entry.id !== 'string' || !decisionEntries.has(entry.id)) {
        if (typeof entry.id === 'string') decisionEntries.add(entry.id);
        const data = entry.data ?? {};
        if (data.outcome === undefined || data.outcome === 'ok') {
          decisionResponses++;
          if (data.cached === true) cachedDecisionResponses++;
        }
        if (data.cached !== true && !decisionReceiptIds.has(data.billingReceiptId)) unlinkedDecisionRequests++;
      }
    }
    let usage;
    if ((entry.type === 'compaction' || entry.type === 'branch_summary') && !auxiliaryRequests.coveredSummaries.has(entry)) usage = entry.usage;
    if (entry.type === 'message' && entry.message) {
      counts.totalMessages++;
      const message = entry.message;
      if (message.role === 'user') counts.userMessages++;
      if (message.role === 'assistant') {
        counts.assistantMessages++;
        if (Array.isArray(message.content)) {
          for (const part of message.content) if (part?.type === 'toolCall') {
            if (typeof part.id === 'string' && part.id) {
              const identity = typeof entry.id === 'string' ? JSON.stringify([entry.id, part.id]) : undefined;
              if (identity && toolIds.has(identity)) continue;
              if (identity) toolIds.add(identity);
            }
            counts.toolCalls++;
            const name = typeof part.name === 'string' && /^[\w.-]{1,160}$/.test(part.name) ? part.name : undefined;
            if (name && (toolCounts.has(name) || toolCounts.size < 256)) toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
            else unnamedTools++;
          }
        }
        usage = message.usage;
      }
      if (message.role === 'toolResult') {
        counts.toolResults++;
        usage = message.usage;
      }
    }
    if (usage) addUsageToTotals(usageTotals, usage);
  }
  for (const row of auxiliaryRequests.rows) if (row.accountingOnly) addUsageToTotals(usageTotals, row.usage);
  const accounting = collectSessionCost(entries, undefined, auxiliaryRequests);
  const spent = row => row.reported + row.estimated;
  const byRoute = new Map();
  for (const row of accounting.rows) byRoute.set(row.route, (byRoute.get(row.route) ?? 0) + spent(row));
  const {input, output, cacheRead, cacheWrite} = usageTotals;
  return {
    ...counts,
    activity: {
      tools: [...toolCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, calls]) => ({name, calls})),
      ...(unnamedTools ? { otherToolCalls: unnamedTools } : {}),
      ...(decisionResponses ? { decisionResponses, cachedDecisionResponses } : {}),
      ...(auxiliaryRequests.rows.length ? { auxiliaryRequests: auxiliaryRequests.rows.length } : {}),
      ...(decisionReceiptIds.size || unlinkedDecisionRequests ? { decisionRequests: decisionReceiptIds.size + unlinkedDecisionRequests } : {}),
    },
    tokens: {input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite},
    cost: accounting.total,
    costLabel: accounting.formatted,
    costParts: {
      main:spent(accounting.main), delegated:spent(accounting.children), helpers:spent(accounting.auxiliary),
      ...(accounting.unknown ? { gaps: {
        pending: accounting.pending,
        main: accounting.main.unknown, delegated: accounting.children.unknown, helpers: accounting.auxiliary.unknown,
      } } : {}),
    },
    costRoutes: [...byRoute].filter(([, cost]) => cost > 0).sort((a, b) => b[1] - a[1]).map(([route, cost]) => ({route, cost})),
  };
}

/** Pure, transcript-backed accounting shared by the terminal and report views.
 * Cumulative snapshots are replaced by segment ID, never added twice. */
export function collectSessionMetrics(entries, live) {
 const auxiliaryRequests=collectAuxiliaryModelUsage(entries);
 entries=Array.isArray(entries)?entries.filter(e=>e&&typeof e==='object'):[];
 const m={responses:0,toolCalls:0,toolResults:0,errors:0,modelErrors:0,blocked:0,compactions:0,agents:0,agentFailures:0,agentsActive:0,agentModels:{},agentsCompleted:0,agentsStopped:0,agentsPaused:0,agentOutcomeUnknown:0,workflows:0,workflowFailures:0,workflowsActive:0,workflowOutcomeUnknown:0,swarms:0,fusions:0,legacySwarms:0,legacyFusions:0,recoveries:0,tools:Object.create(null),skillsRead:[],skillsPartial:[],skillsRouted:[],input:0,output:0,cacheRead:0,cacheWrite:0,reasoning:0,childTokens:0,childRows:0,childRowsWithUsage:0,hooks:Object.create(null),hookCalls:0,hookExcluded:0,hookChanged:0,hookErrors:0,confirmDialogs:0,confirmWaitMs:0,trimmedChars:0,addedChars:0,telemetry:false,rawReturnedChars:0,uncachedInput:0,cachedReuse:0,noCacheTurns:0,noCacheInput:0,invalidationTurns:0,invalidationExcessTokens:0,abortedTelemetry:0,assistantTurns:0,perModel:Object.create(null),jev:{hits:0,cached:0,tokens:0,costUsd:0,bySite:Object.create(null)},span:{hits:0,cached:0,tokens:0,costUsd:0,shadow:0,present:0}};
 const calls=new Set(), results=new Set(), agents=new Map(), workflows=new Map(), segments=new Map(), activities=new Map(), read=new Set(), partial=new Set(), routed=new Set(), callInputs=new Map(), aliases=createAliasIndex(), groups=[],nativeGroups=new Set(),legacyFusions=[];
 const number=v=>Number.isFinite(v)&&v>=0?v:0;
 const addJevUsage=(site,hits,tokens,costUsd)=>{
  m.jev.tokens+=tokens;
  m.jev.costUsd+=costUsd;
  if(!m.jev.bySite[site]&&Object.keys(m.jev.bySite).length<64)m.jev.bySite[site]={hits:0,tokens:0,costUsd:0};
  const row=m.jev.bySite[site];
  if(row){row.hits+=hits;row.tokens+=tokens;row.costUsd+=costUsd;}
 };
 const name=p=>String(p).replace(/\\/g,'/').split('/').filter(Boolean).slice(-2,-1)[0]||String(p);
 const text=c=>typeof c==='string'?c:Array.isArray(c)?c.filter(p=>p?.type==='text').map(p=>p.text).join('\n'):'';
 const usage=u=>{if(u)for(const k of ['input','output','cacheRead','cacheWrite','reasoning'])m[k]+=number(u[k]);};
 // Per-route usage keys off the assistant message's own provider/model (usage
 // objects do not carry a route). Compaction/summary usage names no route and
 // stays explicitly unattributed — never guessed from neighbors.
 const rowFor=route=>{
  if(typeof route!=='string'||!route)return undefined;
  if(!m.perModel[route]){
   if(Object.keys(m.perModel).length>=256)return undefined;
   m.perModel[route]={turns:0,input:0,cacheRead:0,cacheWrite:0,output:0,reasoning:0,errors:0,thinking:[],routing:[],endpoints:[]};
  }
  return m.perModel[route];
 };
 const routeOf=(msg,u)=>{
  if(u&&typeof u.route==='string'&&u.route.trim())return u.route.trim().slice(0,160);
  const p=msg?.provider,id=msg?.model;
  if(typeof p==='string'&&p.trim()&&typeof id==='string'&&id.trim())return `${p.trim()}/${id.trim()}`.slice(0,160);
  return null;
 };
 const noteModel=(route,u,isError)=>{
  const r=rowFor(route);
  if(!r||!u||typeof u!=='object')return;
  r.turns++;if(isError)r.errors++;
  for(const k of ['input','cacheRead','cacheWrite','output','reasoning'])r[k]+=number(u[k]);
 };
 const pinText=value=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return '';
  try{const text=JSON.stringify(value);return text.length>256?'':text;}catch{return '';}
 };
 // Turn-level cache accounting needs new-content context: characters appended
 // since the previous assistant message plus that message's output. This
 // mirrors scripts/lib/token-cost-diagnostics.mjs at transcript scale: it is
 // a magnitude check, not a tokenizer, and separates uncached input,
 // cached reuse, requests without cache hits and possible prefix churn.
 let pendingChars=0, prevOutput;
 const visibleChars=c=>typeof c==='string'?c.length:Array.isArray(c)?c.filter(p=>p?.type==='text'&&typeof p.text==='string').reduce((s,p)=>s+p.text.length,0)+c.filter(p=>p?.type==='toolCall').reduce((s,p)=>s+String(p.name??'').length,0):0;
 const noteAssistant=(u,msg,isError=false,unattributed=false)=>{
  if(!u||typeof u!=='object')return;
  const input=number(u.input),cacheRead=number(u.cacheRead),cacheWrite=number(u.cacheWrite),output=number(u.output);
  const prompt=input+cacheRead+cacheWrite;
  m.assistantTurns++;
  m.uncachedInput+=input;m.cachedReuse+=cacheRead;
  noteModel(unattributed?'(unattributed compaction/summary)':routeOf(msg,u),u,isError);
  if(cacheRead===0&&cacheWrite===0&&prompt>=3000){m.noCacheTurns++;m.noCacheInput+=input;}
  const newContent=Math.round(pendingChars/4)+(prevOutput??0);
  const excess=input-newContent;
  if(prevOutput!==undefined&&cacheRead>0&&excess>=3000){m.invalidationTurns++;m.invalidationExcessTokens+=excess;}
  pendingChars=0;prevOutput=output; // Reasoning is already included in output.
 };
 const terminal=new Set(['completed','failed','stopped']);
 const hookNames=new Set(['input','before_agent_start','context','before_provider_request','tool_call','tool_result','session_before_switch','session_before_fork','session_before_compact','session_before_tree']);
 const normalizedState=v=>v==='complete'?'completed':v==='rejected'?'failed':['queued','running','completed','failed','stopped','paused','detached'].includes(v)?v:'unknown';
 // Older automatic-helper ledgers used a wrapper ID and omitted the native
 // ID. Repair only exact run-0 session paths naming an observed single run;
 // never infer identity from model, timing, status, or a neighboring entry.
 const nativeSingles=new Set(entries.filter(e=>e.type==='custom'&&e.customType==='subagent-lifecycle-v1'&&e.data?.mode==='single').map(e=>e.data.runId));
 const helperRuns=new Map();
 for(const e of entries){
  const d=e.type==='custom'&&e.customType==='subagent-cost-v1'?e.data:undefined;
  if(!d||!/^(?:auto-assist|quality-review|skill-discovery|scope-council)-/.test(d.runId)||d.results?.length!==1)continue;
  const r=d.results[0];
  if(!r||r.runId||(r.index??0)!==0||typeof r.sessionFile!=='string'||r.sessionFile.length>4096||r.sessionFile.split('/').some(p=>p==='.'||p==='..'))continue;
  const id=r.sessionFile.match(/^\/.*\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/run-0\/session\.jsonl$/)?.[1];
  if(id&&nativeSingles.has(id))helperRuns.set(d.runId,helperRuns.has(d.runId)&&helperRuns.get(d.runId)!==id?null:id);
 }
 const record=(d,fallback,accounted=false)=>{
  if(!d||typeof d!=='object')return;
  const root=d.runId||d.asyncId||d.id||fallback;
  if(!root)return;
  if(d.mode==='workflow'||workflows.has(root)){
   const old=workflows.get(root);let status=normalizedState(d.state??d.workflowChildren?.workflowState??(d.success===true?'completed':d.success===false?'failed':undefined));
   if(status==='unknown')status=accounted?'finished-unknown':d.asyncId?'queued':old??'unknown';
   if(terminal.has(old)&&!terminal.has(status))status=old;
   workflows.set(root,status);
  }
  if(d.events){const previous=activities.get(root)??{};activities.set(root,Object.fromEntries(['swarms','fusions','recoveries'].map(k=>[k,Math.max(number(previous[k]),number(d.events[k]))])));}
  const workflow=Array.isArray(d.workflowChildren?.children)?d.workflowChildren.children:undefined;
  let rows=workflow??(Array.isArray(d.results)?d.results:[]);
  // A detached single launch has no completed results yet. Count its accepted
  // child immediately; never count a workflow controller as a child.
  if(!rows.length&&d.mode==='single'&&d.asyncId)rows=[{index:0,status:d.state??'queued'}];
  if(d.mode==='parallel'&&rows.filter(r=>!['pending'].includes(r?.status??r?.state)&&((r?.status??r?.state)&&normalizedState(r.status??r.state)!=='unknown'||r?.runId||r?.exitCode!==undefined||r?.usage)).length>1)nativeGroups.add(root);
  for(const group of d.mode==='parallel'||!Array.isArray(d.parallelGroups)?[]:d.parallelGroups)if(group?.count>1&&rows.filter((r,i)=>(r?.index??i)>=group.start&&(r?.index??i)<group.start+group.count&&!['pending','unknown'].includes(r?.status??r?.state??'unknown')).length>1)nativeGroups.add(`${root}:group:${group.start}`);
  for(const [i,r] of rows.entries()) {
   if(!r||typeof r!=='object'||r.status==='pending'||r.state==='pending')continue;
   const attempt = Number.isSafeInteger(r.attempt) && r.attempt > 0 ? `:attempt-${r.attempt}` : "";
   const ids=[`${root}:${r.workflowKey??r.childId??r.index??i}${attempt}`];
   const nativeId=r.runId??(rows.length===1&&(r.index??i)===0?helperRuns.get(root):undefined);
   if(nativeId)ids.push(`${nativeId}:0`);
   const keys=[...new Set(ids.map(id=>aliases.get(id)??id))];
   const key=keys.find(k=>agents.has(k))??keys[0];
   let old=agents.get(key)||{};
   for(const duplicate of keys)if(duplicate!==key&&agents.has(duplicate)){
    const other=agents.get(duplicate);old={...other,...old,status:terminal.has(old.status)?old.status:terminal.has(other.status)?other.status:old.status??other.status,tokens:Math.max(old.tokens||0,other.tokens||0)};agents.delete(duplicate);
    aliases.merge(duplicate,key);
   }
   for(const id of ids)aliases.set(id,key);
   const tokens=['input','output','cacheRead','cacheWrite'].reduce((s,k)=>s+number(r.usage?.[k]),0);
   // Coverage of child accounting: many ledger rows are non-terminal
   // placeholders without usage (measured 81 of 166 rows on 2026-09-14), so a
   // bare total would read as "zero child traffic" when it is really "no usage
   // recorded yet for these rows".
   m.childRows++;if(hasRecordedTokenUsage(r.usage, r.childProcessStarted === false && r.stage === 'launch'))m.childRowsWithUsage++;
   let status=normalizedState(r.status??r.state);
   if(r.stopped||status==='stopped')status='stopped';
   else if(r.interrupted||status==='paused')status='paused';
   else if(r.detached||status==='detached')status='detached';
   else if(r.error||r.timedOut||r.exitCode!==undefined&&r.exitCode!==0)status='failed';
   else if(r.exitCode===0)status='completed';
   // Late start receipts/accounting without an outcome cannot resurrect a
   // completed child. Unknown old metadata remains visibly unknown.
   if(status==='unknown'&&(r.usage||r.sessionFile)&&['queued','running','detached'].includes(old.status))status='finished-unknown';
   else if(status==='unknown'||terminal.has(old.status)&&!terminal.has(status))status=old.status??status;
   const ran=[r.model,r.usage?.cost?.model,old.model].find(v=>typeof v==='string'&&v.length>0&&v.length<=256);
   agents.set(key,{tokens:Math.max(old.tokens||0,tokens),status,...(ran?{model:ran}:{})});
  }
 };

 for(const [i,e] of entries.entries()) {
  const msg=e.type==='message'?e.message:undefined;
  if(e.type==='custom'&&e.customType==='fs-confirm-wait-v1'){
   const d=e.data??{};
   const waiters=Number.isSafeInteger(d.waiters)&&d.waiters>0?Math.min(d.waiters,256):1;
   m.confirmDialogs++;m.confirmWaitMs+=number(d.waitMs)*waiters;
  }
  if(e.type==='custom'&&e.customType==='jev-usage-v1'){
   const d=e.data??{};
   m.jev.hits++;if(d.cached===true)m.jev.cached++;
   const site=typeof d.site==='string'&&d.site?d.site.slice(0,48):'unknown';
   const linked=linkedAuxiliaryMetric(d);
   addJevUsage(site,1,linked?0:number(d.inputTokens),linked?0:number(d.costUsd));
  }
  if(e.type==='custom'&&e.customType==='span-usage-v1'){
   const d=e.data??{};
   m.span.hits++;if(d.cached===true)m.span.cached++;if(d.shadow===true)m.span.shadow++;
   m.span.tokens+=number(d.inputTokens);m.span.present+=number(d.present);
   m.span.costUsd+=number(d.costUsd);
  }
  if(msg?.role==='assistant') {
   m.responses++;usage(msg.usage);noteAssistant(msg.usage,msg,msg.stopReason==='error');if(msg.stopReason==='error')m.modelErrors++;
   // Aborted/zero-content attempts are telemetry, never model-visible
   // evidence: counted here so the footer can report them without
   // projecting their empty body back into context.
   if((msg.stopReason==='aborted'||msg.stopReason==='error')&&visibleChars(msg.content)===0&&!String(msg.errorMessage??''))m.abortedTelemetry++;
   else if(visibleChars(msg.content)===0&&(msg.content??[]).length===0&&number(msg.usage?.input)===0&&number(msg.usage?.output)===0)m.abortedTelemetry++;
   for(const c of Array.isArray(msg.content)?msg.content:[])if(c?.type==='toolCall'&&!calls.has(c.id??`call:${i}`)){calls.add(c.id??`call:${i}`);m.toolCalls++;callInputs.set(c.id,{name:c.name,input:c.arguments??{}});}
  }
  if(msg?.role==='toolResult'&&!results.has(msg.toolCallId??`result:${i}`)) {
   results.add(msg.toolCallId??`result:${i}`);m.toolResults++;m.tools[msg.toolName]=(m.tools[msg.toolName]||0)+1;m.rawReturnedChars+=visibleChars(msg.content);pendingChars+=visibleChars(msg.content);
   if(msg.isError&&/^\[harness gate\]/.test(text(msg.content))){/* deliberate re-check gate, not a failure */}
   else if(msg.isError || msg.toolName==='web_search' && msg.details?.queryCount>0 && msg.details?.successfulQueries===0){m.errors++;if(/^Blocked:/.test(text(msg.content)))m.blocked++;}
   // Status/list/inspection can legally view another session's runs. Only
   // execution receipts and owner-scoped lifecycle ledgers contribute agents.
   if(msg.toolName==='subagent'&&!callInputs.get(msg.toolCallId)?.input?.action)record(msg.details,msg.toolCallId);
   const call=callInputs.get(msg.toolCallId),input=call?.input??{};
   const path=input.path??input.file_path;
   if(!msg.isError&&call?.name==='read'&&typeof path==='string'&&/(?:^|[\\/])SKILL\.md$/i.test(path)){
    const full=(input.offset===undefined||input.offset===1)&&input.limit===undefined&&msg.details?.truncation?.truncated!==true;
    (full?read:partial).add(name(path));
   }
  }
  if(msg?.role==='user')pendingChars+=visibleChars(msg.content);
  if(e.type==='compaction'){m.compactions++;pendingChars=0;}
  if((e.type==='compaction'||e.type==='branch_summary')&&!auxiliaryRequests.coveredSummaries.has(e)){usage(e.usage);noteAssistant(e.usage,undefined,false,true);}
  // A harness helper's native lifecycle duplicates its wrapper's own record
  // (scope council, review, skill discovery) until they link at completion;
  // counting both showed "Agents 14 (7 active)" for one review round.
  const helperNative=e.type==='custom'&&e.customType==='subagent-lifecycle-v1'&&e.data?.results?.length===1&&['automatic-free-assistant','automatic-skill-discovery'].includes(e.data.results[0]?.agent)&&!/^(?:auto-assist|quality-review|skill-discovery|scope-council)-/.test(e.data.runId);
  if(e.type==='custom'&&['subagent-cost-v1','subagent-lifecycle-v1'].includes(e.customType)&&!helperNative)record(e.data,e.id,e.customType==='subagent-cost-v1');
  if(e.type==='custom'&&e.customType==='relevant-guidance'){
   for(const p of Array.isArray(e.data?.read)?e.data.read:[])if(typeof p==='string')read.add(name(p));
   for(const p of Array.isArray(e.data?.shown)?e.data.shown:[])if(typeof p==='string'&&(p.startsWith('skill:')||p.startsWith('skillctx:')))routed.add(name(p));
  }
  if(e.type==='custom'&&e.customType==='provider-recovery'&&/^Automatic free read-only group:/.test(e.data?.text??''))groups.push({id:e.id??`legacy:${i}`,time:Date.parse(e.timestamp)||0});

  if(e.type==='custom_message'&&e.customType==='autonomous-free-fusion')legacyFusions.push({id:e.id??`fusion:${i}`,time:Date.parse(e.timestamp)||0});
  if(e.type==='custom'&&e.customType==='session-metrics-v1'&&typeof e.data?.segment==='string')segments.set(e.data.segment,e.data);
  // Selection-boundary records pair each used route with the thinking level
  // and OpenRouter backend routing it ran with. Thinking/routing for routes
  // without a record stays empty — never reconstructed by guessing.
  if(e.type==='custom'&&e.customType==='model-config-v1'&&e.data&&typeof e.data==='object'){
   const route=typeof e.data.route==='string'&&e.data.route.trim()?e.data.route.trim().slice(0,160):null;
   const r=rowFor(route);
   if(r){
    if(typeof e.data.thinking==='string'&&e.data.thinking.trim()){
     const level=e.data.thinking.trim().slice(0,16);
     if(!r.thinking.includes(level))r.thinking.push(level);
    }
    const pin=pinText(e.data.openRouterRouting);
    if(pin&&!r.routing.includes(pin))r.routing.push(pin);
    if(typeof e.data.recoveryEndpointName==='string'&&e.data.recoveryEndpointName.trim()){
     const name=e.data.recoveryEndpointName.trim().slice(0,160);
     if(!r.endpoints.includes(name))r.endpoints.push(name);
    }
   }
  }
 }
 // Direct SDK helpers have separate accounting: no fabricated child runs,
 // parent responses, cache-invalidation turns, JEV judgments, or tool calls.
 m.auxiliary={calls:auxiliaryRequests.rows.length,pending:0,usageRecorded:0,unknownUsage:0,truncated:auxiliaryRequests.truncated,input:0,output:0,cacheRead:0,cacheWrite:0,reasoning:0,tokens:0};
 const auxiliaryModels=new Map();
 for(const row of auxiliaryRequests.rows){
  if(row.owner==='jev'&&row.route.startsWith('openrouter/'))
   addJevUsage(row.jevSite??'unknown',0,number(row.usage.input),row.evidence.reported+row.evidence.estimated);
  if(row.status==='pending')m.auxiliary.pending++;
  if(row.usageRecorded)m.auxiliary.usageRecorded++;else m.auxiliary.unknownUsage++;
  const model=auxiliaryModels.get(row.route)??{route:row.route,calls:0,input:0,output:0,cacheRead:0,cacheWrite:0,reasoning:0};
  model.calls++;
  for(const k of ['input','output','cacheRead','cacheWrite','reasoning']){m.auxiliary[k]+=number(row.usage[k]);model[k]+=number(row.usage[k]);}
  m.auxiliary.tokens+=row.tokens;
  if(auxiliaryModels.has(row.route)||auxiliaryModels.size<256)auxiliaryModels.set(row.route,model);
 }
 m.auxiliaryModels=[...auxiliaryModels.values()];
 if(live?.segment)segments.set(live.segment,live);
 for(const s of segments.values()){
  m.telemetry=true;
  for(const [k,v] of Object.entries(s.hooks??{})){
   if(!v||typeof v!=='object')continue;
   const cut=k.lastIndexOf(':'),owner=k.slice(0,cut).split('/').pop(),hook=k.slice(cut+1);
   if(!hookNames.has(hook)||['health-log.ts','session-telemetry.ts'].includes(owner)){m.hookExcluded+=number(v.calls);continue;}
   const h=m.hooks[k]??={calls:0,errors:0,ms:0,changed:0,removedChars:0,addedChars:0,charsChanged:0,tokensChanged:0};
   for(const key of ['calls','errors','ms','changed','removedChars','addedChars','charsChanged','tokensChanged'])h[key]+=number(v[key]);
   for(const key of ['beforeHash','afterHash','semanticHash'])if(h[key]===undefined&&typeof v[key]==='string'&&/^[0-9a-f]{8}$/.test(v[key]))h[key]=v[key];
   if(Number.isSafeInteger(v.changedAt)&&v.changedAt>=0&&v.changedAt<=20000&&(h.changedAt===undefined||v.changedAt<h.changedAt))h.changedAt=v.changedAt;
   if(Number.isSafeInteger(v.revision)&&v.revision>=0)h.revision=v.revision;
   if(Number.isFinite(v.cacheAgeMs)&&v.cacheAgeMs>=0)h.cacheAgeMs=Math.max(h.cacheAgeMs??0,v.cacheAgeMs);
  }
  for(const k of ['swarms','fusions','recoveries'])m[s.version===2||k==='recoveries'?k:k==='swarms'?'legacySwarms':'legacyFusions']+=number(s.events?.[k]);
  m.abortedTelemetry+=number(s.events?.aborted);
 }
 // Legacy auto-groups are only inferred when no corresponding new event exists.
 const measuredSince=[...segments.values()].reduce((min,s)=>Number.isFinite(s.startedAt)?Math.min(min,s.startedAt):min,Infinity);
 m.legacySwarms+=new Set(groups.filter(g=>g.time<measuredSince).map(g=>g.id)).size;m.swarms+=nativeGroups.size;
 for(const a of activities.values())for(const k of ['swarms','fusions','recoveries'])m[k]+=number(a[k]);
 m.legacyFusions+=new Set(legacyFusions.filter(g=>g.time<measuredSince).map(g=>g.id)).size;
 for(const h of Object.values(m.hooks)){m.hookCalls+=h.calls;m.hookChanged+=h.changed;m.hookErrors+=h.errors;m.trimmedChars+=h.removedChars;m.addedChars+=h.addedChars;}
 // Core hook telemetry measures inclusive handler wall time, so every
 // filesystem-safety confirmation dialog inflates its tool_call row once per
 // waiter. Reconcile here, at the canonical telemetry owner: the row keeps
 // its inclusive ms and gains the user-wait split, floored at zero so stale
 // segments can never drive active time negative.
 if(m.confirmWaitMs>0)for(const [k,h] of Object.entries(m.hooks)){
  const cut=k.lastIndexOf(':');
  if(String(k.slice(0,cut).split('/').pop())!=='filesystem-safety.ts'||k.slice(cut+1)!=='tool_call')continue;
  h.confirmWaitMs=Math.min(m.confirmWaitMs,h.ms);h.activeMs=Math.max(0,h.ms-h.confirmWaitMs);h.confirmDialogs=m.confirmDialogs;
 }
 for(const a of agents.values()){m.agents++;if(a.model)m.agentModels[a.model]=(m.agentModels[a.model]??0)+1;m.childTokens+=a.tokens;if(a.status==='failed')m.agentFailures++;else if(a.status==='completed')m.agentsCompleted++;else if(a.status==='stopped')m.agentsStopped++;else if(a.status==='paused')m.agentsPaused++;else if(['queued','running','detached'].includes(a.status))m.agentsActive++;else m.agentOutcomeUnknown++;}
 // Diagnostics consume the same identity resolution and final outcomes.
 m.agentAliases=Object.fromEntries(aliases);
 m.agentStates=Object.fromEntries([...agents].map(([key,a])=>[key,a.status]));
 for(const status of workflows.values()){m.workflows++;if(status==='failed')m.workflowFailures++;else if(['queued','running','detached'].includes(status))m.workflowsActive++;else if(['unknown','finished-unknown'].includes(status))m.workflowOutcomeUnknown++;}
 m.skillsRead=[...read].sort();m.skillsPartial=[...partial].filter(s=>!read.has(s)).sort();m.skillsRouted=[...routed].sort();
 m.distinctTools=Object.keys(m.tools).length;
 const prompt=m.input+m.cacheRead+m.cacheWrite;m.cacheRate=prompt>0?100*m.cacheRead/prompt:null;
 // Unique vs repeated: segment snapshots are cumulative and replaced by
 // segment ID, so trimmedChars is unique context removed per segment, while
 // addedChars is repeated projection churn (bytes re-added on later
 // projections). Repeatedly processed characters are churn, never unique
 // token savings and never billed savings.
 m.uniqueContextRemovedChars=m.trimmedChars;m.projectionChurnChars=m.addedChars;
 m.estimatedBilledSavingsNote='cached-token reuse avoids full-price rebill of the matched prefix; it is not a billed-amount saving and repeated churn must not be counted as savings';
 const parentFailures=m.errors+m.modelErrors, totalFailures=parentFailures+m.agentFailures+m.workflowFailures;
 // Expanded footer detail: only named tools this session actually used.
 // The full breakdown stays in /metrics (m.detail); ties sort by name.
 const powerLabels = {yunreadyuse:'ReadyUse',subagent:'Agents',quality_review:'Review',project_tests:'Tests',skill_review:'Skills',session_self:'Self',project_report:'Project',module_report:'Module',symbol_search:'Symbols',context_slice:'Context',context_score:'Rank',handoff_capsule:'Handoff',evidence_cache:'Evidence',bg_run:'Jobs',media_info:'Media',media_edit:'Edit',video_frames:'Frames',audio_analyze:'Audio',music_compose:'Music',browser_session:'Browser',agentmail_status:'Mail',agentmail_send:'Send',agentmail_messages:'Inbox',agentmail_search:'Mail',agentmail_message:'Read',render_see:'Render',sandbox_run:'Sandbox',obs_read:'Observe',context_profile:'Profile',tool_search:'Tools'};
 const powers=Object.entries(m.tools).filter(([name])=>powerLabels[name]).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,8).map(([name,count])=>`${powerLabels[name]} ${count}`);
 const sessionEntry=entries.find(e=>e?.type==='session');
 const shortSessionId=typeof sessionEntry?.id==='string'?sessionEntry.id.slice(0,8):'';
 m.footer=[`Agents ${m.agents} (${m.agentsActive} active)`,totalFailures?`Failures ${totalFailures} (P${parentFailures} C${m.agentFailures} W${m.workflowFailures})`:'Failures 0'];
 if(powers.length)m.footer.push(`Powers ${powers.join(' · ')}`);
 if(shortSessionId)m.footer.push(`session ${shortSessionId}`);
 m.detail=[
  'Session activity (all retained entries; includes pre-compaction history)',
  `Verified swarm / parallel-group operations: ${m.swarms}; fusions: ${m.fusions}; legacy records with older definitions: ${m.legacySwarms} swarms, ${m.legacyFusions} fusions (may include reused groups or single-output forwarding); recovery plans: ${m.telemetry?m.recoveries:'unknown before telemetry'}`,
  `Accepted/observed child runs: ${m.agents}; last observed active (queued/running/detached): ${m.agentsActive}; completed: ${m.agentsCompleted}; failed: ${m.agentFailures}; stopped: ${m.agentsStopped}; paused: ${m.agentsPaused}; unknown outcome: ${m.agentOutcomeUnknown}`,
  `Workflow controllers: ${m.workflows}; last observed active: ${m.workflowsActive}; failed: ${m.workflowFailures}; unknown outcome: ${m.workflowOutcomeUnknown}. Controllers are not child agents; a reported controller failure may also be a parent tool error.`,
  `Parent model responses: ${m.responses}; tool calls: ${m.toolCalls}; tool results: ${m.toolResults}; distinct tools observed: ${m.distinctTools}. Breadth is descriptive, not a target or proof of effective use.`,
  `Parent errors: ${m.errors} tool + ${m.modelErrors} model; blocked tools: ${m.blocked}; hook errors: ${m.telemetry?m.hookErrors:'unknown'}`,
  `Compactions: ${m.compactions}; recorded child token traffic: ${m.childTokens.toLocaleString('en-US')} (from ${m.childRowsWithUsage.toLocaleString('en-US')} of ${m.childRows.toLocaleString('en-US')} recorded child row(s) carrying usage)`,
  `Parent + compaction token traffic: input ${m.input.toLocaleString('en-US')}, output ${m.output.toLocaleString('en-US')}, cached reads ${m.cacheRead.toLocaleString('en-US')}, cache writes ${m.cacheWrite.toLocaleString('en-US')}`,
  `Reported reasoning tokens: ${m.reasoning.toLocaleString('en-US')} (a subset of output, not additional traffic)`,
  ...(m.auxiliary.calls||m.auxiliary.truncated?[`Auxiliary model requests: ${m.auxiliary.calls}; pending ${m.auxiliary.pending}; recorded token traffic ${m.auxiliary.tokens.toLocaleString('en-US')} from ${m.auxiliary.usageRecorded} request(s); usage unknown for ${m.auxiliary.unknownUsage}${m.auxiliary.truncated?'; receipt coverage incomplete':''}. Reported auxiliary reasoning ${m.auxiliary.reasoning.toLocaleString('en-US')} is a subset of output. These requests are not child agents or parent responses.`]:[]),
  `Cumulative prompt cache reuse: ${m.cacheRate===null?'unknown':m.cacheRate.toFixed(2)+'%'}; cached tokens were reused, not removed from traffic.`,
  `Cache detail: uncached input ${m.uncachedInput.toLocaleString('en-US')} tokens across ${m.assistantTurns} recorded usage-bearing requests; cached reuse ${m.cachedReuse.toLocaleString('en-US')} tokens; no-cache turns ${m.noCacheTurns} (${m.noCacheInput.toLocaleString('en-US')} tokens with no recorded cache hits); possible prefix-churn requests ${m.invalidationTurns} with ~${m.invalidationExcessTokens.toLocaleString('en-US')} excess uncached tokens. This chars/4 estimate excludes the first request and does not establish cache invalidation or extra billing.`,
  `Estimated billed effect: reuse avoids full-price rebill of the matched prefix; it is NOT a billed-amount saving. Repeated projection churn must never be reported as unique savings. Actual billed amounts live in /cost and session-cost evidence, not here.`,
  `Context occupancy vs raw traffic: raw returned characters ${m.rawReturnedChars.toLocaleString('en-US')} in ${m.toolResults} results are pre-projection bytes, not active-context occupancy, tokens, or billed savings. Active occupancy is the live window (see session_self context); unique context removed is below.`,
  m.telemetry?`Unique context removed: ${m.uniqueContextRemovedChars.toLocaleString('en-US')} characters (~${Math.round(m.uniqueContextRemovedChars/4).toLocaleString('en-US')} tokens at 4 chars/token), deduplicated by telemetry segment; repeated projection churn re-added: ${m.projectionChurnChars.toLocaleString('en-US')} chars. Churn is reprocessing cost, not savings.`:'Historical harness token savings: unknown; context payload reductions were not recorded.',
  m.abortedTelemetry?`Aborted/zero-content assistant attempts kept as telemetry (not model-visible): ${m.abortedTelemetry}.`:'Aborted/zero-content assistant attempts: none counted; empty aborted attempts stay telemetry, never projected context.',
  `Parent skills suggested: ${m.skillsRouted.join(', ')||'none recorded'}`,
  `Parent skills fully read: ${m.skillsRead.join(', ')||'none recorded'}; partial reads only: ${m.skillsPartial.join(', ')||'none'}. A routed suggestion is not a read or proof of application.`,
  ...(m.span.hits?[`Span behavior sensor: ${m.span.hits} scored traces (${m.span.shadow} shadow record-only, ${m.span.cached} cached); ${m.span.present} above-bar signal readings; ${m.span.tokens.toLocaleString('en-US')} input tokens${m.span.costUsd?`, $${m.span.costUsd.toFixed(4)} recorded cost`:''}. Scores are advisory and reach consumers only with deterministic corroboration.`]:[]),
  'Tools: '+Object.entries(m.tools).sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${k} ${v}`).join(', '),
  m.telemetry?`Hook checks: ${m.hookCalls} intervention-handler calls; ${m.hookChanged} returned results (not proof of useful changes). Excluded ${m.hookExcluded} streaming/lifecycle-observer notifications from legacy telemetry.${m.confirmDialogs?` User-confirm waits: ${m.confirmDialogs} dialogs holding ${Math.round(m.confirmWaitMs).toLocaleString('en-US')} ms of hook wall time, split out of the filesystem-safety row below.`:''}`:'Extension hook invocations before instrumentation: unknown. Health logs contain lifecycle events only.',
  ...Object.entries(m.hooks).sort((a,b)=>b[1].calls-a[1].calls).map(([k,v])=>v.confirmWaitMs>0?`${k}: ${v.calls} calls, ${v.errors} errors, ${Math.round(v.activeMs)} ms active (+${Math.round(v.confirmWaitMs)} ms user-confirm wait across ${v.confirmDialogs} dialogs), ${v.changed} returned results`:`${k}: ${v.calls} calls, ${v.errors} errors, ${Math.round(v.ms)} ms, ${v.changed} returned results`),
 ];
 // Ordered route table for /metrics and export. perModel stays the keyed form.
 m.modelsUsed=Object.entries(m.perModel).map(([route,r])=>({route,...r})).sort((a,b)=>b.input-a.input||b.turns-a.turns);
 return m;
}
