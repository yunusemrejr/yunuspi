// How a provider looks in the pickers: one hue per provider, a short monogram, the kind of
// account behind it, and the facts line under a model's name. Pure, so node --test reads it.
// The colours themselves (lightness and chroma per theme) live in styles/overlays.css; this file
// only says which hue a provider has.
import { formatContext, formatPrice } from './team-settings.mjs';

// Fixed hues (OKLCH degrees). Neighbours in a typical list (openai, openrouter, deepseek, qwen)
// sit at least 25 degrees apart, and none is the state colour red (28) or the brand accent (340).
const HUES = {
  auto: 340, openrouter: 55, 'openai-codex': 258, openai: 258, deepseek: 215, qwen: 285, alibaba: 285,
  google: 145, gemini: 145, xai: 100, moonshot: 315, moonshotai: 315, kimi: 315, 'kimi-coding': 315, minimax: 20,
  zai: 170, glm: 170, cerebras: 190, groq: 5, ollama: 120, local: 120, anthropic: 40, mistral: 75,
  // OpenRouter upstreams that are well known.
  deepinfra: 230, together: 160, fireworks: 25, novita: 135, baseten: 90, parasail: 300, chutes: 200,
};
const MONOGRAMS = {
  auto: 'A', openrouter: 'OR', 'openai-codex': 'Cx', openai: 'AI', deepseek: 'DS', qwen: 'Qw', alibaba: 'Al',
  google: 'G', gemini: 'Ge', xai: 'xAI', moonshot: 'Ms', moonshotai: 'Ms', kimi: 'Ki', 'kimi-coding': 'Ki', minimax: 'MM',
  zai: 'Z', glm: 'Z', cerebras: 'Ce', groq: 'Gq', ollama: 'Ol', local: 'Lo', anthropic: 'An', mistral: 'Mi',
  deepinfra: 'DI', together: 'To', fireworks: 'Fw', novita: 'Nv', baseten: 'Bt', parasail: 'Ps', chutes: 'Ch',
};

// 32-bit FNV-1a: the same slug always lands on the same number, on every machine.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash;
}

/** The hue (0-359) of a provider or upstream slug: fixed for the known ones, otherwise from a hash of the slug. */
export function providerHue(slug) {
  const key = String(slug ?? '').toLowerCase();
  if (key in HUES) return HUES[key];
  // Spread over 80..380 degrees: the band around OpenRouter's orange (20-80) stays its own.
  return Math.round(80 + (fnv1a(key) % 3600) / 12) % 360;
}

/** One or two letters for the mark: the fixed monogram, else the initials of the first two words, else the first two letters. */
export function providerMonogram(slug) {
  const key = String(slug ?? '').toLowerCase();
  if (key in MONOGRAMS) return MONOGRAMS[key];
  const words = key.split(/[^a-z0-9]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2);
  return letters[0].toUpperCase() + letters.slice(1).toLowerCase();
}

export const KIND_LABELS = { subscription: 'Subscription login', api: 'Pay-per-token API key', router: 'Router: many providers behind one key', local: 'Local or free model', auto: 'Chosen for you' };

/** `$0.20 in / $1.20 out` per 1M from a catalog cost, `free` when both are 0; '' when the catalog has no price. */
export function costFact(cost) {
  if (!cost || typeof cost !== 'object' || (Array.isArray(cost.missing) && cost.missing.includes('input'))) return '';
  const input = formatPrice(cost.input), output = Array.isArray(cost.missing) && cost.missing.includes('output') ? '' : formatPrice(cost.output);
  if (!input && !output) return '';
  if (input === 'free' && output === 'free') return 'free';
  return `${input || 'n/a'} in / ${output || 'n/a'} out per 1M`;
}

/** `cache $0.02` when the catalog prices cached input reads, else ''. */
export function cacheFact(cost) {
  if (!cost || (Array.isArray(cost.missing) && cost.missing.includes('cacheRead'))) return '';
  return Number.isFinite(cost.cacheRead) && cost.cacheRead > 0 ? `cache ${formatPrice(cost.cacheRead)}` : '';
}

/** `96 tok/s` for a rate; '' when unknown. */
export function speedText(tokensPerSecond) {
  return Number.isFinite(tokensPerSecond) && tokensPerSecond > 0 ? `${Math.round(tokensPerSecond)} tok/s` : '';
}

/**
 * The facts of one row, each { key, icon, text, title } where `text` is what is read and `title` says where the number
 * came from. `route` is the catalog's { cost, contextWindow } for the shown provider, `measured` the speed and cache hit
 * measured on this machine for that route, `upstream` the OpenRouter upstream's own speed ({ tokensPerSecond, firstTokenMs, via, basis }).
 */
export function rowFacts({ route = {}, measured, upstream } = {}) {
  const facts = [];
  const price = route.kind === 'subscription' ? 'Subscription' : costFact(route.cost);
  if (price) facts.push({ key: 'price', icon: 'price', text: price, title: route.kind === 'subscription' ? 'Covered by your subscription' : 'Catalog price per million tokens' });
  const cache = route.kind === 'subscription' ? '' : cacheFact(route.cost);
  if (cache) facts.push({ key: 'cache', icon: 'cache', text: cache, title: 'Price per million cached input tokens read' });
  const context = formatContext(route.contextWindow);
  if (context) facts.push({ key: 'context', icon: 'context', text: `${context} context`, title: 'Context window in tokens' });
  if (upstream && speedText(upstream.tokensPerSecond)) {
    const first = Number.isFinite(upstream.firstTokenMs) ? `, ${(upstream.firstTokenMs / 1000).toFixed(1)} s to first token` : '';
    const how = upstream.basis === 'pinned' ? 'your pinned upstream' : 'the fastest upstream';
    facts.push({ key: 'speed-upstream', icon: 'speed', text: `${speedText(upstream.tokensPerSecond)} ${upstream.via}`, title: `Median over the last 30 minutes, reported by OpenRouter for ${how} (${upstream.via})${first}` });
  }
  if (measured && speedText(measured.tokensPerSecond)) {
    facts.push({ key: 'speed-measured', icon: 'speed', text: `${speedText(measured.tokensPerSecond)} here`, title: `Median of ${measured.turns} of your own turns on this machine; includes the wait for the first token` });
  }
  if (measured && Number.isFinite(measured.cacheHit)) {
    facts.push({ key: 'cache-hit', icon: 'cache', text: `${Math.round(measured.cacheHit * 100)}% cached`, title: `Share of input served from the provider's cache over ${measured.cacheTurns} of your own turns` });
  }
  return facts;
}

/** The summary of an OpenRouter listing a row shows: the pinned upstream's speed, else the fastest one's. */
export function upstreamSpeed(details = {}, pinned = '') {
  const reported = Object.entries(details).filter(([, d]) => Number.isFinite(d?.tokensPerSecond));
  if (!reported.length) return null;
  const chosen = (pinned && reported.find(([slug]) => slug === pinned)) || reported.reduce((best, entry) => (entry[1].tokensPerSecond > best[1].tokensPerSecond ? entry : best));
  const [via, detail] = chosen;
  return { via, basis: via === pinned ? 'pinned' : 'fastest', tokensPerSecond: detail.tokensPerSecond, ...(Number.isFinite(detail.firstTokenMs) ? { firstTokenMs: detail.firstTokenMs } : {}) };
}

/** The upstream slugs of a panel in the order asked: by price (the listing's own order) or by speed, fastest first. */
export function sortUpstreams(slugs, details = {}, by = 'price') {
  const list = [...slugs];
  if (by !== 'speed') return list;
  const rate = slug => (Number.isFinite(details[slug]?.tokensPerSecond) ? details[slug].tokensPerSecond : -1);
  return list.map((slug, index) => ({ slug, index })).sort((a, b) => rate(b.slug) - rate(a.slug) || a.index - b.index).map(entry => entry.slug);
}
