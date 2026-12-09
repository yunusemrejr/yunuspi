#!/usr/bin/env node
// design-dna: measure the design system of a live page or local .html file and print a compact
// report (palette in OKLCH, contrast, type scale, spacing, radius, shadows, layout, motion, tokens)
// plus viewport screenshots to look at. Usage:
//   node design-dna.mjs <url | file.html> [--widths 390,1440] [--out DIR] [--json] [--channel chrome]
// Everything below the "browser" divider is pure and exported for tests; the CLI only runs when
// the file is executed directly.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_WIDTHS = [390, 1440];
const NAVIGATION_TIMEOUT_MS = 30_000;
const LOAD_EVENT_GRACE_MS = 15_000;
const NODE_CAP = 4000;
const CLUSTER_THRESHOLD = 2.5; // OKLab distance x100; ~ a just-noticeable difference
const MAX_CLUSTERS = 10;

// ------------------------------------------------------------------ colour

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const mulVec = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const XYZ_D65_TO_LINEAR_SRGB = [3.2404542, -1.5371385, -0.4985314, -0.969266, 1.8760108, 0.041556, 0.0556434, -0.2040259, 1.0572252];
const XYZ_D50_TO_D65 = [0.9555766, -0.0230393, 0.0631636, -0.0282895, 1.0099416, 0.0210077, 0.0122982, -0.020483, 1.3299098];
const LINEAR_P3_TO_LINEAR_SRGB = [1.2249401, -0.2249404, 0, -0.0420569, 1.0420571, 0, -0.0196376, -0.0786361, 1.0982735];

/** Linear-light sRGB triple (0..1, may be out of gamut) to an {r,g,b} in 0..255, clamped. */
function fromLinear([r, g, b], a = 1) {
  return { r: clamp01(linearToSrgb(r)) * 255, g: clamp01(linearToSrgb(g)) * 255, b: clamp01(linearToSrgb(b)) * 255, a };
}

function oklabToLinear(L, A, B) {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}

function labToLinear(L, A, B) {
  const fy = (L + 16) / 116, fx = A / 500 + fy, fz = fy - B / 200;
  const cube = (f) => (f ** 3 > 0.008856 ? f ** 3 : (116 * f - 16) / 903.3);
  const xyzD50 = [0.96422 * cube(fx), L > 8 ? fy ** 3 : L / 903.3, 0.82521 * cube(fz)];
  return mulVec(XYZ_D65_TO_LINEAR_SRGB, mulVec(XYZ_D50_TO_D65, xyzD50));
}

/** CSS number or percentage; percentage maps to `scale` (CSS: 100% of the channel's reference range). */
function cssNumber(token, scale = 1) {
  if (token === undefined || token === "none") return 0;
  if (token.endsWith("%")) return (parseFloat(token) / 100) * scale;
  if (token.endsWith("deg")) return parseFloat(token);
  if (token.endsWith("turn")) return parseFloat(token) * 360;
  if (token.endsWith("rad")) return (parseFloat(token) * 180) / Math.PI;
  return parseFloat(token);
}

function hslToRgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255 };
}

/**
 * Parse what getComputedStyle (or an author) can produce: #hex, rgb()/rgba() in comma or space
 * syntax, hsl(), oklab(), oklch(), lab(), lch(), color(srgb | srgb-linear | display-p3), transparent.
 * Returns {r,g,b,a} (r,g,b 0..255 clamped to sRGB, a 0..1) or null when not a literal colour.
 */
export function parseColor(input) {
  if (typeof input !== "string") return null;
  const text = input.trim().toLowerCase();
  if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  let m = /^#([0-9a-f]{3,8})$/.exec(text);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^([a-z-]+)\((.*)\)$/.exec(text);
  if (!m) return null;
  const fn = m[1];
  const tokens = m[2].split(/[\s,/]+/).filter(Boolean);
  // Legacy comma syntax carries alpha as a 4th token; modern syntax puts it after "/".
  let space = null;
  if (fn === "color") space = tokens.shift();
  const alphaToken = tokens.length > 3 ? tokens[3] : undefined;
  const a = alphaToken === undefined ? 1 : clamp01(cssNumber(alphaToken, 1));
  const [t0, t1, t2] = tokens;
  if (tokens.length < 3 || ![t0, t1, t2].every((t) => t === "none" || Number.isFinite(parseFloat(t)))) return null;
  const channel8 = (t) => (t === "none" ? 0 : t.endsWith("%") ? (parseFloat(t) / 100) * 255 : parseFloat(t));
  switch (fn) {
    case "rgb":
    case "rgba":
      return { r: Math.min(255, Math.max(0, channel8(t0))), g: Math.min(255, Math.max(0, channel8(t1))), b: Math.min(255, Math.max(0, channel8(t2))), a };
    case "hsl":
    case "hsla":
      return { ...hslToRgb(((cssNumber(t0) % 360) + 360) % 360, clamp01(cssNumber(t1, 1) / (t1.endsWith("%") ? 1 : 100)), clamp01(cssNumber(t2, 1) / (t2.endsWith("%") ? 1 : 100))), a };
    case "oklab":
      return fromLinear(oklabToLinear(cssNumber(t0, 1), cssNumber(t1, 0.4), cssNumber(t2, 0.4)), a);
    case "oklch": {
      const C = cssNumber(t1, 0.4), H = (cssNumber(t2) * Math.PI) / 180;
      return fromLinear(oklabToLinear(cssNumber(t0, 1), C * Math.cos(H), C * Math.sin(H)), a);
    }
    case "lab":
      return fromLinear(labToLinear(cssNumber(t0, 100), cssNumber(t1, 125), cssNumber(t2, 125)), a);
    case "lch": {
      const C = cssNumber(t1, 150), H = (cssNumber(t2) * Math.PI) / 180;
      return fromLinear(labToLinear(cssNumber(t0, 100), C * Math.cos(H), C * Math.sin(H)), a);
    }
    case "color": {
      const v = [t0, t1, t2].map((t) => cssNumber(t, 1));
      if (space === "srgb") return { r: clamp01(v[0]) * 255, g: clamp01(v[1]) * 255, b: clamp01(v[2]) * 255, a };
      if (space === "srgb-linear") return fromLinear(v, a);
      if (space === "display-p3") return fromLinear(mulVec(LINEAR_P3_TO_LINEAR_SRGB, v.map(srgbToLinear)), a);
      return null;
    }
    default:
      return null;
  }
}

/** sRGB {r,g,b} (0..255) to OKLab {L,a,b}. */
export function rgbToOklab({ r, g, b }) {
  const [lr, lg, lb] = [r, g, b].map((c) => srgbToLinear(c / 255));
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return { L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s };
}

export function oklabToOklch({ L, a, b }) {
  const C = Math.hypot(a, b);
  return { L, C, H: C < 1e-4 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 };
}

export const rgbToOklch = (rgb) => oklabToOklch(rgbToOklab(rgb));

export function rgbToHex({ r, g, b }) {
  return "#" + [r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("");
}

/** Colour with alpha over an opaque backdrop; returns an opaque {r,g,b}. */
export function compositeOver(fg, backdrop) {
  const a = fg.a ?? 1;
  return { r: fg.r * a + backdrop.r * (1 - a), g: fg.g * a + backdrop.g * (1 - a), b: fg.b * a + backdrop.b * (1 - a) };
}

/** OKLab distance scaled by 100 (about 1-2 is a just-noticeable difference). Accepts hex strings or {r,g,b}. */
export function deltaEOk(x, y) {
  const p = rgbToOklab(typeof x === "string" ? parseColor(x) : x);
  const q = rgbToOklab(typeof y === "string" ? parseColor(y) : y);
  return 100 * Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b);
}

export function relativeLuminance({ r, g, b }) {
  return 0.2126 * srgbToLinear(r / 255) + 0.7152 * srgbToLinear(g / 255) + 0.0722 * srgbToLinear(b / 255);
}

/** WCAG 2.x contrast ratio between two opaque colours (hex strings or {r,g,b}), 1..21. */
export function contrastRatio(x, y) {
  const a = relativeLuminance(typeof x === "string" ? parseColor(x) : x);
  const b = relativeLuminance(typeof y === "string" ? parseColor(y) : y);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const CHANNELS = ["bg", "text", "border"];
const CHANNEL_BIAS = { bg: 1, text: 1, border: 0.5 }; // a border line is evidence of a colour, not a surface

function emptyShares() {
  return { bg: 0, text: 0, border: 0 };
}

/**
 * Merge colour observations into perceptual clusters.
 * observations: [{hex, weights: {bg?, text?, border?}}] (weights in each channel's own unit).
 * Clusters are seeded by the heaviest colour so the representative hex is a real colour from the page.
 * Keeps `max` clusters (always one chromatic cluster when any exists) and folds the rest into the nearest kept one.
 */
export function clusterColors(observations, { threshold = CLUSTER_THRESHOLD, max = MAX_CLUSTERS } = {}) {
  const totals = emptyShares();
  for (const o of observations) for (const ch of CHANNELS) totals[ch] += o.weights[ch] || 0;
  const shareOf = (weights) => Object.fromEntries(CHANNELS.map((ch) => [ch, totals[ch] ? (weights[ch] || 0) / totals[ch] : 0]));
  const scoreOf = (shares) => Math.max(...CHANNELS.map((ch) => shares[ch] * CHANNEL_BIAS[ch]));
  const items = observations
    .map((o) => ({ hex: o.hex, rgb: parseColor(o.hex), weights: { ...emptyShares(), ...o.weights } }))
    .filter((o) => o.rgb)
    .map((o) => ({ ...o, lab: rgbToOklab(o.rgb) }))
    .sort((a, b) => scoreOf(shareOf(b.weights)) - scoreOf(shareOf(a.weights)));
  const distance = (p, q) => 100 * Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b);
  const addInto = (cluster, weights) => {
    for (const ch of CHANNELS) cluster.weights[ch] += weights[ch] || 0;
    cluster.members += 1;
  };
  const nearest = (list, lab) => list.reduce((best, c) => (distance(c.lab, lab) < distance(best.lab, lab) ? c : best), list[0]);

  let clusters = [];
  for (const item of items) {
    const host = clusters.length ? nearest(clusters, item.lab) : null;
    if (host && distance(host.lab, item.lab) <= threshold) addInto(host, item.weights);
    else clusters.push({ hex: item.hex, rgb: item.rgb, lab: item.lab, weights: { ...item.weights }, members: 1 });
  }
  const withScore = (c) => ({ ...c, shares: shareOf(c.weights), score: scoreOf(shareOf(c.weights)), oklch: oklabToOklch(c.lab) });
  clusters = clusters.map(withScore).sort((a, b) => b.score - a.score);
  if (clusters.length > max) {
    let kept = clusters.slice(0, max);
    if (!kept.some((c) => c.oklch.C >= 0.08)) {
      const chromatic = clusters.slice(max).find((c) => c.oklch.C >= 0.08);
      if (chromatic) kept = [...kept.slice(0, max - 1), chromatic];
    }
    const rest = clusters.filter((c) => !kept.includes(c));
    for (const c of rest) addInto(nearest(kept, c.lab), c.weights);
    clusters = kept.map(withScore).sort((a, b) => b.score - a.score);
  }
  return assignRoles(clusters).map((c) => {
    const channel = CHANNELS.reduce((best, ch) => (c.shares[ch] * CHANNEL_BIAS[ch] > c.shares[best] * CHANNEL_BIAS[best] ? ch : best), "bg");
    return {
      hex: c.hex,
      oklch: { l: round(c.oklch.L, 3), c: round(c.oklch.C, 3), h: round(c.oklch.H, 0) },
      channel,
      share: round(c.shares[channel], 3),
      shares: Object.fromEntries(CHANNELS.map((ch) => [ch, round(c.shares[ch], 3)])),
      role: c.role,
    };
  });
}

/** Role guess from where each cluster is used: the heaviest background is the page, the heaviest other text colour is the text, chroma means accent. */
export function assignRoles(clusters) {
  const heaviest = (channel, pool) => pool.reduce((best, c) => (c.shares[channel] > (best?.shares[channel] ?? 0) ? c : best), null);
  const page = heaviest("bg", clusters);
  const text = heaviest("text", clusters.filter((c) => c !== page));
  return clusters.map((c) => {
    let role;
    if (c === page) role = "page background";
    else if (c === text) role = "text";
    else if (c.oklch.C >= 0.08) role = "accent";
    else if (c.shares.text >= c.shares.bg && c.shares.text >= c.shares.border) role = "muted text";
    else if (c.shares.border * CHANNEL_BIAS.border > c.shares.bg) role = "border";
    else role = "surface";
    return { ...c, role };
  });
}

// ------------------------------------------------------------------ scales

export function round(x, digits = 0) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

const asWeighted = (entries) => entries.map((e) => (Array.isArray(e) ? { v: e[0], w: e[1] } : { v: e, w: 1 }));

/**
 * Base unit of a spacing system: the largest of 8/4/2 that divides at least `coverage` of the
 * values by weight, else the divisor (down to 1) that covers the most.
 * values: numbers or [value, weight] pairs.
 */
export function detectBaseUnit(values, { coverage = 0.75 } = {}) {
  const list = asWeighted(values).filter((e) => e.v > 0);
  const total = list.reduce((sum, e) => sum + e.w, 0);
  if (!total) return null;
  const covered = (unit) => list.reduce((sum, e) => sum + (Number.isInteger(e.v / unit) ? e.w : 0), 0) / total;
  for (const unit of [8, 4, 2]) if (covered(unit) >= coverage) return unit;
  return covered(2) >= covered(1) ? 2 : 1;
}

/** The distinct spacing values in use (>= minShare of the weight, ascending, at most `limit`) and the base unit. */
export function spacingScale(histogram, { minShare = 0.015, limit = 12 } = {}) {
  const entries = [...histogram.entries()];
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  const scale = entries
    .filter(([, w]) => total && w / total >= minShare)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([v]) => v)
    .sort((a, b) => a - b);
  return { base: detectBaseUnit(entries), scale };
}

const NAMED_RATIOS = [[1.067, "minor second"], [1.125, "major second"], [1.2, "minor third"], [1.25, "major third"], [1.333, "perfect fourth"], [1.414, "augmented fourth"], [1.5, "perfect fifth"], [1.618, "golden ratio"]];

/**
 * Type scale from a font-size histogram (px -> text area). Sizes under `minShare` of the text are
 * dropped unless that leaves fewer than 3. Ratios are between neighbouring steps; `ratio` is their
 * median (steps closer than 1.04 are noise), `named` the classic scale within 0.03 of it.
 */
export function typeScale(histogram, { minShare = 0.015, limit = 8 } = {}) {
  const entries = [...histogram.entries()].filter(([px, w]) => px > 0 && w > 0);
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  if (!total) return { steps: [], ratios: [], ratio: null, named: null };
  let kept = entries.filter(([, w]) => w / total >= minShare);
  if (kept.length < 3) kept = [...entries].sort((a, b) => b[1] - a[1]).slice(0, 3);
  kept = kept.sort((a, b) => b[1] - a[1]).slice(0, limit).sort((a, b) => a[0] - b[0]);
  const steps = kept.map(([px, w]) => ({ px: round(px, 1), share: round(w / total, 3) }));
  const ratios = steps.slice(1).map((s, i) => round(s.px / steps[i].px, 2));
  const usable = ratios.filter((r) => r >= 1.04).sort((a, b) => a - b);
  const ratio = usable.length ? usable[Math.floor(usable.length / 2)] : null;
  const named = ratio === null ? null : NAMED_RATIOS.find(([r]) => Math.abs(r - ratio) <= 0.03)?.[1] ?? null;
  return { steps, ratios, ratio, named };
}

/** First family of a font-family stack, unquoted (handles quoted names that contain commas). */
export function firstFamily(stack) {
  const m = /^\s*(?:"([^"]*)"|'([^']*)'|([^,]+))/.exec(stack || "");
  return m ? (m[1] ?? m[2] ?? m[3]).trim() : "";
}

// ------------------------------------------------------------------ analysis of raw page samples

const WHITE = { r: 255, g: 255, b: 255 };
const bump = (map, key, by = 1) => map.set(key, (map.get(key) || 0) + by);
const sumValues = (map) => [...map.values()].reduce((a, b) => a + b, 0);
const topEntries = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

/**
 * Turn the raw page measurement into the design-system numbers.
 * raw = { vw, vh, docH, sections, totalNodes, canvasPainted, nodes: [{p, bg, bi}], samples: [...], tokens,
 *         tokenTotal, loadedFonts, famRendered, reducedMotionRules, blockedSheets, reducedMotionNet, notes }.
 * A sample is { n, x, w, a (painted area), ta (text area), col, bg, bd: [[colour, weight, width]], ff, fs, fw,
 *               lh, ls, sp: [px], r, sh, g (1 grid, 2 flex), t (transition), an (animation) }.
 */
export function analyzeRaw(raw) {
  const notes = [...(raw.notes || [])];
  const { nodes, samples } = raw;
  const parsedBg = nodes.map((n) => parseColor(n.bg) || { r: 0, g: 0, b: 0, a: 0 });
  const memo = new Array(nodes.length);
  /** Opaque colour a node ends up showing, and whether an image or gradient sits somewhere in that stack. */
  const resolve = (id) => {
    if (id < 0) return { rgb: WHITE, image: false };
    const chain = [];
    let cur = id;
    while (cur >= 0 && !memo[cur]) { chain.push(cur); cur = nodes[cur].p; }
    let below = cur >= 0 ? memo[cur] : { rgb: WHITE, image: false };
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i], bg = parsedBg[n], image = nodes[n].bi === 1;
      below = memo[n] = bg.a >= 0.999
        ? { rgb: { r: bg.r, g: bg.g, b: bg.b }, image }
        : { rgb: bg.a > 0 ? compositeOver(bg, below.rgb) : below.rgb, image: below.image || image };
    }
    return below;
  };
  const paintedAncestor = (id) => {
    let cur = nodes[id].p;
    while (cur >= 0 && parsedBg[cur].a === 0) cur = nodes[cur].p;
    return cur;
  };

  // Exposed background area: a surface's area minus the opaque surfaces painted on top of it.
  const covered = new Map();
  let canvasCovered = 0;
  for (const s of samples) {
    if (parsedBg[s.n].a < 0.95) continue;
    const anc = paintedAncestor(s.n);
    if (anc < 0) canvasCovered += s.a;
    else bump(covered, anc, s.a);
  }

  const colours = new Map(); // hex -> {bg,text,border}
  const addColour = (hex, channel, weight) => {
    if (!(weight > 0)) return;
    if (!colours.has(hex)) colours.set(hex, emptyShares());
    colours.get(hex)[channel] += weight;
  };
  const pairs = []; // text colour on its backdrop
  const sizeHist = new Map(), weightHist = new Map(), spacing = new Map(), radius = new Map(), shadows = new Map(), borderWidths = new Map();
  const families = new Map(); // first family -> {w, stacks: Map}
  const sizeStyle = new Map(); // px -> Map("lh|ls" -> weight)
  let grid = 0, flex = 0, transitions = 0, animations = 0, textTotal = 0, textElements = 0;
  const centered = new Map(); // width -> painted area, for the content column

  for (const s of samples) {
    const eff = resolve(s.n);
    const own = parsedBg[s.n];
    if (own.a > 0) addColour(rgbToHex(eff.rgb), "bg", Math.max(0, s.a - (covered.get(s.n) || 0)));
    for (const [colour, weight, width] of s.bd || []) {
      const c = parseColor(colour);
      if (c && c.a > 0) addColour(rgbToHex(compositeOver(c, eff.rgb)), "border", weight);
      bump(borderWidths, round(width, 1));
    }
    if (s.ta > 0) {
      textElements += 1;
      textTotal += s.ta;
      const c = parseColor(s.col);
      if (c && c.a > 0) {
        const fg = rgbToHex(compositeOver(c, eff.rgb)), back = rgbToHex(eff.rgb);
        addColour(fg, "text", s.ta);
        pairs.push({ fg, bg: back, w: s.ta, image: eff.image });
      }
      const px = round(s.fs, 1);
      bump(sizeHist, px, s.ta);
      bump(weightHist, s.fw, s.ta);
      const family = firstFamily(s.ff);
      if (!families.has(family)) families.set(family, { w: 0, stacks: new Map() });
      const f = families.get(family);
      f.w += s.ta;
      bump(f.stacks, s.ff, s.ta);
      if (!sizeStyle.has(px)) sizeStyle.set(px, new Map());
      bump(sizeStyle.get(px), `${s.lh}|${s.ls}`, s.ta);
    }
    for (const v of s.sp || []) bump(spacing, v);
    if (s.r !== undefined) bump(radius, s.r >= 999 ? "pill" : round(s.r * 2) / 2);
    if (s.sh) bump(shadows, s.sh.replace(/\s+/g, " "));
    if (s.g === 1) grid += 1;
    if (s.g === 2) flex += 1;
    if (s.t) transitions += 1;
    if (s.an) animations += 1;
    const margin = raw.vw - (s.x + s.w);
    if (s.w >= raw.vw * 0.4 && s.w <= raw.vw * 0.985 && Math.abs(s.x - margin) <= 2) bump(centered, Math.round(s.w), s.a);
  }
  if (!raw.canvasPainted) {
    addColour("#ffffff", "bg", Math.max(0, raw.vw * raw.docH - canvasCovered));
  }
  if (samples.length < 5 || textElements === 0) notes.push(`page looks blank or blocked (${samples.length} measured elements, ${textElements} with text): check the screenshot`);

  // contrast
  const groups = [];
  for (const p of [...pairs].sort((a, b) => b.w - a.w)) {
    const host = groups.find((g) => g.bg === p.bg && deltaEOk(g.fg, p.fg) <= CLUSTER_THRESHOLD);
    if (host) { host.w += p.w; host.image ||= p.image; } else groups.push({ ...p });
  }
  groups.sort((a, b) => b.w - a.w);
  const describeGroup = (g) => ({ fg: g.fg, bg: g.bg, ratio: round(contrastRatio(g.fg, g.bg), 2), share: round(g.w / textTotal, 3) });
  // Text that is nearly invisible against its CSS backdrop sits on an image, video or canvas: its ratio is unknowable here.
  const unscored = (g) => contrastRatio(g.fg, g.bg) < 1.5;
  const scored = groups.filter((g) => !unscored(g));
  const body = scored.length ? describeGroup(scored[0]) : null;
  const lowGroups = scored.filter((g) => g.w / textTotal > 0.02).sort((a, b) => contrastRatio(a.fg, a.bg) - contrastRatio(b.fg, b.bg));
  const share = (list) => round(list.reduce((sum, g) => sum + g.w, 0) / (textTotal || 1), 3);
  const imageShare = share(scored.filter((g) => g.image));
  const unscoredShare = share(groups.filter(unscored));
  const contrast = { body, lowest: lowGroups.length ? describeGroup(lowGroups[0]) : null, onImageShare: imageShare, unscoredShare };
  if (imageShare > 0.05) notes.push(`${Math.round(imageShare * 100)}% of text sits on an image or gradient: measured against the colour underneath`);
  if (unscoredShare > 0.02) notes.push(`${Math.round(unscoredShare * 100)}% of text has under 1.5:1 against its CSS background (image, video or canvas behind it): not scored`);

  // type
  const scale = typeScale(sizeHist);
  const sizes = [...sizeHist.keys()];
  // Body text is the most used size among reading sizes; a page of only display type falls back to its most used size.
  const reading = new Map([...sizeHist].filter(([px]) => px >= 11 && px <= 20));
  const bodyPx = topEntries(reading.size ? reading : sizeHist, 1)[0]?.[0] ?? null;
  const largestPx = sizes.length ? Math.max(...sizes) : null;
  const styleAt = (px) => {
    if (px === null) return null;
    const [lh, ls] = topEntries(sizeStyle.get(px), 1)[0][0].split("|");
    return { px, lineHeight: lh === "normal" ? "normal" : round(parseFloat(lh) / px, 2), letterSpacing: ls === "normal" ? 0 : round(parseFloat(ls) / px, 3) };
  };
  const rendered = raw.famRendered || [];
  const familyRows = topEntries(new Map([...families].map(([k, v]) => [k, v.w])), 4).map(([family, w]) => {
    const stack = topEntries(families.get(family).stacks, 1)[0][0];
    const rep = rendered.filter((r) => firstFamily(r.stack) === family).sort((a, b) => b.ta - a.ta)[0];
    const names = rep ? rep.fonts.map((f) => f.name).filter((n) => n.length > 1) : null;
    // A web font reports its internal (foundry) name, so only a system fallback is worth naming.
    const fallback = rep && !rep.fonts.some((f) => f.custom) && names.length && !names.some((n) => n.toLowerCase() === family.toLowerCase()) ? names.slice(0, 2) : null;
    return { family, share: round(w / textTotal, 3), stack: stack.length > 70 ? stack.slice(0, 67) + "..." : stack, rendered: names, fallback };
  });
  const weights = [...weightHist.entries()].filter(([, w]) => w / textTotal >= 0.03).sort((a, b) => a[0] - b[0]).map(([weight, w]) => ({ weight, share: round(w / textTotal, 3) }));

  // spacing, radius, shadows, borders
  const spacingInfo = spacingScale(spacing);
  const radiusRows = topEntries(radius, 6).map(([value, count]) => ({ value, count })).sort((a, b) => (typeof a.value === "string") - (typeof b.value === "string") || a.value - b.value);
  const shadowTop = topEntries(shadows, 2).map(([value, count]) => ({ value: value.length > 90 ? value.slice(0, 87) + "..." : value, count }));
  const reducedDom = raw.reducedMotionRules > 0, reducedNet = raw.reducedMotionNet === true;
  const contentWidth = topEntries(centered, 1)[0]?.[0] ?? null;

  return {
    palette: clusterColors([...colours].map(([hex, weights]) => ({ hex, weights }))).map((c) => ({ ...c, oklchText: formatOklch(c.oklch) })),
    contrast,
    type: { families: familyRows, weights, scale, body: styleAt(bodyPx), largest: styleAt(largestPx) },
    spacing: { ...spacingInfo, samples: sumValues(spacing) },
    radius: radiusRows,
    shadows: { distinct: shadows.size, top: shadowTop },
    borderWidths: topEntries(borderWidths, 4).map(([px, count]) => ({ px, count })).sort((a, b) => a.px - b.px),
    layout: {
      viewport: raw.vw,
      pageHeightInViewports: round(raw.docH / raw.vh, 1),
      contentWidth,
      sections: raw.sections,
      grid,
      flex,
      measuredNodes: samples.length,
      totalNodes: raw.totalNodes,
    },
    motion: { transitions, animations, reducedMotion: reducedDom || reducedNet ? true : raw.blockedSheets > 0 ? null : false },
    tokens: { total: raw.tokenTotal ?? raw.tokens.length, items: raw.tokens },
    fontsLoaded: raw.loadedFonts || [],
    notes,
  };
}

// ------------------------------------------------------------------ report

export function formatOklch({ l, c, h }) {
  return `oklch(${round(l, 2)} ${round(c, 2)} ${c < 0.004 ? 0 : round(h, 0)})`;
}

const pct = (x) => (x > 0 && x < 0.005 ? "<1%" : `${Math.round(x * 100)}%`);

/** First layer of a box-shadow list (commas inside colour functions do not split layers). */
function firstShadowLayer(value) {
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")") depth--;
    else if (value[i] === "," && depth === 0) return value.slice(0, i);
  }
  return value;
}

function formatWidth(w, dna) {
  const { layout: L, palette, contrast: C, type: T, spacing: S, motion: M } = dna;
  const lines = [];
  lines.push(`## ${w} px: ${L.pageHeightInViewports} screens tall, content ${L.contentWidth ? `${L.contentWidth} px centred` : "full width"}, ${L.sections} sections, grid ${L.grid} / flex ${L.flex} (${L.measuredNodes} of ${L.totalNodes} nodes)`);
  lines.push("Palette (share of its main use):");
  for (const c of palette.slice(0, 8)) lines.push(`- ${c.hex} ${c.oklchText} ${c.channel} ${pct(c.share)} ${c.role}`);
  const pairText = (p) => `${p.fg} on ${p.bg} ${p.ratio}:1 (${pct(p.share)} of text)`;
  lines.push(`Contrast: body ${C.body ? pairText(C.body) : "no text"}${C.lowest && C.lowest.fg !== C.body?.fg ? `; lowest ${pairText(C.lowest)}` : ""}`);
  lines.push(`Fonts: ${T.families.map((f) => `${f.family || "(none)"} ${pct(f.share)}${f.fallback ? ` (falls back to ${f.fallback.join("/")})` : ""}`).join(", ") || "none"}; weights ${T.weights.map((x) => x.weight).join(" ") || "none"}`);
  lines.push(`Scale: ${T.scale.steps.map((s) => s.px).join(" / ")} px${T.scale.ratio ? `, step ~${T.scale.ratio}${T.scale.named ? ` (${T.scale.named})` : ""}` : ""}`);
  const style = (s) => (s ? `${s.px}px lh ${s.lineHeight} ls ${s.letterSpacing ? `${s.letterSpacing}em` : 0}` : "none");
  lines.push(`Body ${style(T.body)}; largest ${style(T.largest)}`);
  lines.push(`Spacing: base ${S.base ?? "?"} px; used ${S.scale.join(" ") || "none"}`);
  lines.push(`Radius: ${dna.radius.map((r) => (typeof r.value === "number" ? `${r.value}` : r.value)).join(" ") || "none"}; borders ${dna.borderWidths.map((b) => `${b.px}px`).join(" ") || "none"}; shadows ${dna.shadows.distinct}${dna.shadows.top.length ? ` (top: ${dna.shadows.top.map((s) => firstShadowLayer(s.value).slice(0, 56)).join(" | ")})` : ""}`);
  lines.push(`Motion: ${M.transitions} transitions, ${M.animations} animations, prefers-reduced-motion ${M.reducedMotion === null ? "unknown (cross-origin CSS)" : M.reducedMotion ? "handled" : "not handled"}`);
  if (dna.notes.length) lines.push(`Notes: ${dna.notes.join("; ")}`);
  return lines.join("\n");
}

/** Compact markdown for the agent: numbers per width, tokens once, then where the pictures are. */
export function formatReport(result) {
  const out = [`# design-dna: ${result.label}${result.title ? ` ("${result.title.slice(0, 60)}")` : ""}`];
  for (const w of result.widths) out.push(formatWidth(w, result.perWidth[w]));
  const tokens = result.tokens;
  if (tokens.items.length) out.push(`## :root tokens (${tokens.items.length} of ${tokens.total})\n${tokens.items.slice(0, 12).map(([n, v]) => `${n.length > 40 ? n.slice(0, 37) + "..." : n}: ${v.length > 24 ? v.slice(0, 21) + "..." : v}`).join("; ")}`);
  out.push(`## Files\n${result.widths.map((w) => `- ${result.files.screenshots[w]}`).join("\n")}\n- ${result.files.json}`);
  return out.join("\n\n") + "\n";
}

// ------------------------------------------------------------------ arguments and target

export class UsageError extends Error {}

const USAGE = "node design-dna.mjs <url | file.html> [--widths 390,1440] [--out DIR] [--json] [--channel chrome]";

export function parseArgs(argv, env = process.env) {
  const args = { target: null, widths: DEFAULT_WIDTHS, out: null, json: false, channel: env.PI_RENDER_BROWSER_CHANNEL || null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new UsageError(`expected a value after ${a}; arrived at the end of the arguments`);
      return argv[++i];
    };
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--json") args.json = true;
    else if (a === "--out") args.out = path.resolve(value());
    else if (a === "--channel") args.channel = value();
    else if (a === "--widths") {
      const parts = value().split(",").map((s) => s.trim());
      const widths = parts.map(Number);
      if (!widths.length || widths.length > 4 || widths.some((w) => !Number.isInteger(w) || w < 200 || w > 3840)) {
        throw new UsageError(`expected 1-4 integer widths between 200 and 3840 separated by commas; arrived "${parts.join(",")}"`);
      }
      args.widths = [...new Set(widths)];
    } else if (a.startsWith("--")) throw new UsageError(`expected one of --widths, --out, --json, --channel; arrived ${a}`);
    else if (args.target === null) args.target = a;
    else throw new UsageError(`expected one target; arrived a second one: ${a}`);
  }
  if (!args.help && args.target === null) throw new UsageError(`expected a URL or .html file; arrived nothing\nusage: ${USAGE}`);
  return args;
}

/** Only http(s) URLs or an existing local .html file; anything else is refused before a browser starts. */
export function resolveTarget(target, { statSync = fs.statSync } = {}) {
  if (/^https?:\/\//i.test(target)) {
    let url;
    try { url = new URL(target); } catch { throw new UsageError(`expected a valid http(s) URL; arrived ${target}`); }
    return { url: url.href, label: url.hostname };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) throw new UsageError(`expected an http(s) URL or a local .html file; arrived the scheme ${target.split(":")[0]}:`);
  let stat = null;
  try { stat = statSync(target); } catch { /* reported below */ }
  if (!stat || !stat.isFile() || !/\.x?html?$/i.test(target)) throw new UsageError(`expected an http(s) URL or an existing .html file; arrived ${target}`);
  const abs = path.resolve(target);
  return { url: pathToFileURL(abs).href, label: path.basename(abs).replace(/\.[^.]+$/, "") };
}

// ------------------------------------------------------------------ browser

/** Find playwright next to the script, in the install's npm folder (<agentDir>/npm/node_modules) or in the repo's node_modules. */
export function loadPlaywright(scriptDir = path.dirname(fileURLToPath(import.meta.url))) {
  const require = createRequire(import.meta.url);
  const agentDir = path.resolve(scriptDir, "..", "..", "..");
  const paths = [scriptDir, path.join(agentDir, "npm", "node_modules"), path.join(agentDir, "..", "node_modules")];
  for (const name of ["playwright", "playwright-core"]) {
    try {
      const { chromium } = require(require.resolve(name, { paths }));
      if (chromium) return chromium;
    } catch { /* try the next name */ }
  }
  throw new Error(`expected the playwright package resolvable from ${paths.join(", ")}; arrived none of them. Install it with: npm install playwright && npx playwright install chromium`);
}

/** Bundled Chromium first, then the installed Chrome channel; `channel` (flag or PI_RENDER_BROWSER_CHANNEL) goes first when given. */
export async function launchBrowser(chromium, channel = null) {
  const attempts = channel ? [channel] : [undefined, "chrome"];
  const failures = [];
  for (const ch of attempts) {
    try {
      return await chromium.launch({ headless: true, ...(ch ? { channel: ch } : {}), args: ["--disable-dev-shm-usage"] });
    } catch (error) {
      failures.push(`${ch ?? "bundled chromium"}: ${String(error.message).split("\n")[0]}`);
    }
  }
  throw new Error(`expected a browser Playwright can launch; arrived ${failures.join(" | ")}. Install one with: npx playwright install chromium (or install Google Chrome and pass --channel chrome)`);
}

/** Runs inside the page. Returns raw samples; every interpretation happens in analyzeRaw. */
function collectPage({ cap, extraTokens }) {
  const root = document.documentElement;
  const vw = root.clientWidth, vh = window.innerHeight;
  const docH = Math.max(root.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const px = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const transparent = (c) => c === "rgba(0, 0, 0, 0)" || c === "transparent";
  const nodes = [], nodeIds = new Map(), opacities = new Map();
  const nodeOf = (el) => {
    let id = nodeIds.get(el);
    if (id !== undefined) return id;
    const parent = el.parentElement ? nodeOf(el.parentElement) : -1;
    const cs = getComputedStyle(el);
    id = nodes.push({ p: parent, bg: cs.backgroundColor, bi: cs.backgroundImage !== "none" ? 1 : 0 }) - 1;
    nodeIds.set(el, id);
    return id;
  };
  const opacityOf = (el, cs) => {
    if (opacities.has(el)) return opacities.get(el);
    const own = parseFloat(cs.opacity);
    const v = (Number.isFinite(own) ? own : 1) * (el.parentElement ? opacityOf(el.parentElement, getComputedStyle(el.parentElement)) : 1);
    opacities.set(el, v);
    return v;
  };
  const range = document.createRange();
  const textArea = (el) => {
    let area = 0;
    for (const t of el.childNodes) {
      if (t.nodeType !== 3 || !t.nodeValue.trim()) continue;
      range.selectNodeContents(t);
      for (const r of range.getClientRects()) {
        const w = Math.min(r.right, vw) - Math.max(r.left, 0);
        if (w > 0 && r.height > 0) area += w * r.height;
      }
    }
    return area;
  };

  const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "BR", "WBR"]);
  const all = document.querySelectorAll("*");
  const stride = Math.max(1, Math.ceil(all.length / cap));
  const samples = [], famBest = new Map();
  let plain = 0, truncated = false;
  const bodyStyle = document.body ? getComputedStyle(document.body) : null;
  const canvasPainted = !transparent(getComputedStyle(root).backgroundColor) || (bodyStyle !== null && !transparent(bodyStyle.backgroundColor));

  for (const el of all) {
    if (skip.has(el.tagName) || el instanceof SVGElement) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || opacityOf(el, cs) < 0.05) continue;
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left, 0), width = Math.min(r.right, vw) - left;
    const area = width * r.height;
    if (!(area > 0)) continue;
    const ta = textArea(el);
    const hasBg = !transparent(cs.backgroundColor);
    if (!ta && !hasBg && plain++ % stride) continue;
    if (samples.length >= cap * 1.5) { truncated = true; break; }

    const s = { n: nodeOf(el), x: Math.round(left), w: Math.round(width), a: area, ta };
    s.bg = cs.backgroundColor;
    const bd = [];
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      const style = cs["border" + side + "Style"], bw = px(cs["border" + side + "Width"]);
      if (bw > 0 && style !== "none" && style !== "hidden") bd.push([cs["border" + side + "Color"], bw * (side === "Top" || side === "Bottom" ? width : r.height), bw]);
    }
    if (bd.length) s.bd = bd;
    if (ta) {
      s.col = cs.color; s.ff = cs.fontFamily; s.fs = px(cs.fontSize); s.fw = Math.round(px(cs.fontWeight)) || 400; s.lh = cs.lineHeight; s.ls = cs.letterSpacing;
      const best = famBest.get(s.ff);
      if (!best || best.ta < ta) { famBest.set(s.ff, { el, ta }); }
    }
    const sp = new Set();
    for (const k of ["marginTop", "marginRight", "marginBottom", "marginLeft", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "rowGap", "columnGap"]) {
      const n = px(cs[k]);
      if (cs[k].endsWith("px") && n > 0 && n <= 200) sp.add(Math.round(n * 2) / 2);
    }
    if (sp.size) s.sp = [...sp];
    let rmax = 0, pctRadius = false, radiusSet = false;
    for (const k of ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"]) {
      const v = cs[k];
      if (v === "0px") continue;
      radiusSet = true;
      if (v.includes("%")) pctRadius = true; else rmax = Math.max(rmax, px(v));
    }
    if (radiusSet) s.r = pctRadius && !rmax ? 9999 : rmax;
    if (cs.boxShadow !== "none") s.sh = cs.boxShadow;
    if (cs.display.includes("grid")) s.g = 1; else if (cs.display.includes("flex")) s.g = 2;
    if (cs.transitionProperty !== "none" && cs.transitionDuration.split(",").some((d) => parseFloat(d) > 0)) s.t = 1;
    if (cs.animationName !== "none" && cs.animationDuration.split(",").some((d) => parseFloat(d) > 0)) s.an = 1;
    samples.push(s);
  }

  // Tag the element that best represents each of the largest font stacks so the Node side can ask CDP what really rendered.
  const famRep = [...famBest.entries()].sort((a, b) => b[1].ta - a[1].ta).slice(0, 4).map(([stack, { el, ta }], k) => {
    el.setAttribute("data-dna-fam", String(k));
    return { k, stack, ta };
  });

  // Sections: unwrap single wrappers, expand <main>, count real blocks.
  const blocks = (el) => [...el.children].filter((c) => {
    if (skip.has(c.tagName)) return false;
    const cs = getComputedStyle(c);
    if (cs.display === "none" || cs.position === "fixed") return false;
    const r = c.getBoundingClientRect();
    return r.height >= 48 && r.width >= vw * 0.5;
  });
  const unwrap = (el) => {
    for (let i = 0; i < 4; i++) {
      const kids = blocks(el);
      if (kids.length === 1 && kids[0].children.length) el = kids[0]; else break;
    }
    return blocks(el);
  };
  const sections = document.body ? unwrap(document.body).flatMap((c) => (c.tagName === "MAIN" ? unwrap(c) : [c])).length : 0;

  // Rules: custom properties on :root and prefers-reduced-motion, tolerating cross-origin sheets.
  const names = new Set(extraTokens);
  let reducedMotionRules = 0, blockedSheets = 0;
  const walk = (rules) => {
    for (const rule of rules) {
      if (rule.styleSheet) walkSheet(rule.styleSheet);
      const media = rule.media ? rule.media.mediaText : rule.conditionText || "";
      if (/prefers-reduced-motion/.test(media)) reducedMotionRules += 1;
      if (rule.selectorText && rule.style && /(^|,)\s*(:root|html)\b/.test(rule.selectorText)) for (const n of rule.style) if (n.startsWith("--")) names.add(n);
      if (rule.cssRules) walk(rule.cssRules);
    }
  };
  const walkSheet = (sheet) => {
    try { walk(sheet.cssRules); } catch { blockedSheets += 1; }
  };
  for (const sheet of document.styleSheets) walkSheet(sheet);
  const rootStyle = getComputedStyle(root);
  const tokens = [...names].map((n) => [n, rootStyle.getPropertyValue(n).trim()]).filter(([, v]) => v);

  return {
    vw, vh, docH, sections, truncated,
    totalNodes: all.length, canvasPainted, nodes, samples, famRep,
    tokens: tokens.slice(0, 40).map(([n, v]) => [n, v.length > 80 ? v.slice(0, 77) + "..." : v]), tokenTotal: tokens.length,
    loadedFonts: [...new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/^["']|["']$/g, "")))].slice(0, 8),
    reducedMotionRules, blockedSheets, title: document.title,
  };
}

/** Scroll through the page so lazy content and reveal-on-scroll sections exist, then return to the top. */
async function scrollThrough({ steps }) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  let y = 0;
  for (let i = 0; i < steps; i++) {
    y += window.innerHeight;
    window.scrollTo({ top: y, behavior: "instant" });
    await pause(120);
    if (y >= document.documentElement.scrollHeight) break;
  }
  window.scrollTo({ top: 0, behavior: "instant" });
  await pause(300);
}

/** Ask Chromium which fonts it really used for the tagged elements (CDP CSS.getPlatformFontsForNode). */
async function renderedFonts(context, page, famRep) {
  const reps = [];
  let session;
  try {
    session = await context.newCDPSession(page);
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument", { depth: 0 });
    for (const rep of famRep) {
      const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: `[data-dna-fam="${rep.k}"]` });
      if (!nodeId) continue;
      const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
      reps.push({ stack: rep.stack, ta: rep.ta, fonts: fonts.sort((a, b) => b.glyphCount - a.glyphCount).map((f) => ({ name: f.familyName, custom: f.isCustomFont })) });
    }
  } catch { /* CDP is Chromium-only and best effort: the report then lists the stack's first family */ }
  finally { if (session) await session.detach().catch(() => {}); }
  return reps;
}

function userAgentFor(browser) {
  const platform = process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : process.platform === "win32" ? "Windows NT 10.0; Win64; x64" : "X11; Linux x86_64";
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
}

async function measureWidth(browser, target, width, shotPath) {
  const height = width <= 600 ? 844 : 900;
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, userAgent: userAgentFor(browser), locale: "en-US", serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    const notes = [];
    const sheetTexts = [];
    // Cross-origin stylesheets are unreadable through the CSSOM; read their text from the network instead.
    await context.route("**/*", (route) => (route.request().resourceType() === "media" ? route.abort() : route.continue()));
    page.on("response", (response) => {
      if (response.request().resourceType() === "stylesheet" && sheetTexts.length < 30) {
        sheetTexts.push(response.text().then((t) => t.slice(0, 2_000_000)).catch(() => ""));
      }
    });
    const response = await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    if (response && response.status() >= 400) throw new Error(`expected HTTP status below 400 from ${target.url}; arrived ${response.status()}`);
    await page.waitForLoadState("load", { timeout: LOAD_EVENT_GRACE_MS }).catch(() => notes.push(`load event not reached within ${LOAD_EVENT_GRACE_MS / 1000} s; measured as rendered`));
    await page.evaluate(() => document.fonts.ready);
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
    await page.evaluate(scrollThrough, { steps: 12 });
    const texts = await Promise.all(sheetTexts);
    const extraTokens = new Set();
    for (const css of texts) for (const block of css.matchAll(/(?::root|html)[^{}]*\{([^}]*)\}/g)) for (const n of block[1].matchAll(/(--[\w-]+)\s*:/g)) extraTokens.add(n[1]);
    const raw = await page.evaluate(collectPage, { cap: NODE_CAP, extraTokens: [...extraTokens].slice(0, 400) });
    raw.reducedMotionNet = texts.some((css) => css.includes("prefers-reduced-motion"));
    raw.famRendered = await renderedFonts(context, page, raw.famRep);
    raw.notes = notes;
    if (raw.truncated) notes.push(`page has ${raw.totalNodes} elements: measured the first ${raw.samples.length}`);
    await page.screenshot({ path: shotPath, type: "jpeg", quality: 70 });
    return raw;
  } finally {
    await context.close();
  }
}

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");

export async function run(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  let browser;
  try {
    const args = parseArgs(argv, env);
    if (args.help) { stdout.write(`usage: ${USAGE}\n`); return 0; }
    const target = resolveTarget(args.target);
    const outDir = args.out ?? path.join(os.tmpdir(), "design-dna", `${target.label.replace(/[^a-z0-9.-]/gi, "_")}-${stamp()}`);
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    browser = await launchBrowser(loadPlaywright(), args.channel);
    const files = { screenshots: {}, json: path.join(outDir, "dna.json") };
    const perWidth = {};
    let tokens = { total: 0, items: [] }, title = "";
    for (const width of args.widths) {
      files.screenshots[width] = path.join(outDir, `shot-${width}.jpg`);
      const raw = await measureWidth(browser, target, width, files.screenshots[width]);
      perWidth[width] = analyzeRaw(raw);
      if (width === args.widths[0] || tokens.items.length === 0) tokens = perWidth[width].tokens;
      title ||= raw.title;
    }
    const result = { tool: "design-dna", generated: new Date().toISOString(), target: target.url, label: target.label, title, widths: args.widths, files, tokens, perWidth };
    fs.writeFileSync(files.json, JSON.stringify(result, null, 1));
    stdout.write(args.json ? JSON.stringify(result, null, 1) + "\n" : formatReport(result));
    return 0;
  } catch (error) {
    stderr.write(`design-dna: ${error.message || String(error)}\n`);
    return 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

const invokedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invokedDirectly) process.exitCode = await run(process.argv.slice(2));
