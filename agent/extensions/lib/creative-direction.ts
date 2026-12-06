/**
 * Creative Direction State — one structured brief owned by the task/project.
 *
 * WHY: UI, SVG, motion, image and audio guidance lives as prose scattered
 * across skills, so parallel subsystems drift apart (an understated editorial
 * page plus purple light leaks plus springy entrances). A single validated
 * direction gives every creative tool the same intent, hierarchy, visual
 * bounds, avoid-list, motion character and audio character to read; QA tools
 * (visual_review, ui_explore) check conformance against it
 * and the completion gate refuses to close creative work with open findings.
 *
 * Pure policy plus small file helpers. The extension owns session state and
 * the continuation-source wiring; this module validates, normalizes, renders
 * the compact brief, and matches deterministic QA signals against avoid-lists.
 * Storage schema: `yunuspi-creative-direction-v1`.
 */

import fs from "node:fs/promises";
import path from "node:path";

export const DIRECTION_FORMAT = "yunuspi-creative-direction-v1";
/** How much expression the work calls for; the design-direction protocol reads it from the brief. */
export const AMBITION_LEVELS = ["restrained", "balanced", "immersive"] as const;
export type DirectionAmbition = (typeof AMBITION_LEVELS)[number];
const MAX_ITEMS = 12;
const MAX_TEXT = 120;
const MAX_REFS = 8;

export interface CreativeHierarchy {
  primary: string;
  secondary?: string;
  tertiary?: string;
}

export interface CreativeVisual {
  density?: string;
  geometry?: string;
  depth?: string;
  texture?: string;
  illustration?: string;
}

export interface CreativeMotion {
  character?: string;
  intensity?: string;
  duration?: string;
  /** Whether continuous/decorative motion is acceptable. Default false. */
  continuous?: boolean;
}

export interface CreativeAudio {
  character?: string;
  music?: string;
  uiSfx?: string;
}

/** What the taste agent decided, kept word for word beside the structured fields. */
export interface TasteDecisions {
  decisions: Array<{ area: string; choice: string; why: string }>;
  references: Array<{ url: string; took: string }>;
}

export interface CreativeDirection {
  format: typeof DIRECTION_FORMAT;
  name: string;
  intent: string[];
  /** The expression level chosen for this work (restrained, balanced, immersive). */
  ambition?: DirectionAmbition;
  /** The one element the design is built around (a generated 3D world, a live model of the product, a character with behavior), named so QA can check the render shows it. */
  signature?: string;
  hierarchy: CreativeHierarchy;
  visual: CreativeVisual;
  avoid: string[];
  motion: CreativeMotion;
  audio: CreativeAudio;
  references: string[];
  /** The taste agent's decisions and the references it took from, verbatim. */
  taste?: TasteDecisions;
  /** Where the direction came from when the taste agent did not decide it. */
  note?: string;
  updatedAt: number;
}

const cleanText = (value: unknown): string | undefined => {
  // A list where one string is expected (measured: hierarchy.secondary sent as
  // an array) keeps every entry instead of dropping the field.
  if (Array.isArray(value)) value = value.filter((entry) => typeof entry === "string").join("; ");
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  return text || undefined;
};

/** A list also accepts one string (measured: intent sent as a sentence
 * failed the whole direction); commas, semicolons and lines separate terms. */
const cleanList = (value: unknown, max = MAX_ITEMS): string[] => {
  // {terms:[…]} and similar wrappers (measured) carry the list under a common key.
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const wrapped = value as Record<string, unknown>;
    value = wrapped.terms ?? wrapped.words ?? wrapped.keywords ?? wrapped.values ?? wrapped.list ?? Object.values(wrapped);
  }
  if (typeof value === "string") value = value.split(/[,;\n]+/);
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const text = cleanText(entry);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
};

const cleanRecord = <T extends object>(value: unknown, keys: (keyof T)[], bools: (keyof T)[] = []): T => {
  const out = {} as T;
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  for (const key of keys) {
    const text = cleanText(raw[key as string]);
    if (text !== undefined) (out as Record<string, unknown>)[key as string] = text;
  }
  for (const key of bools) {
    if (typeof raw[key as string] === "boolean") (out as Record<string, unknown>)[key as string] = raw[key as string];
  }
  return out;
};

const MAX_TASTE_TEXT = 300;
const MAX_NOTE = 240;
const verbatim = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, MAX_TASTE_TEXT) : "");

/** The taste agent's rows as stored: strings kept as written (only trimmed and bounded), incomplete rows dropped. */
function cleanTaste(value: unknown): TasteDecisions | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const rows = (list: unknown, max: number) => (Array.isArray(list) ? list.slice(0, max) : []).map((row) => (row && typeof row === "object" ? (row as Record<string, unknown>) : {}));
  const decisions = rows(raw.decisions, MAX_ITEMS).map((row) => ({ area: verbatim(row.area), choice: verbatim(row.choice), why: verbatim(row.why) })).filter((row) => row.area && row.choice);
  const references = rows(raw.references, MAX_REFS).map((row) => ({ url: verbatim(row.url), took: verbatim(row.took) })).filter((row) => row.url);
  return decisions.length || references.length ? { decisions, references } : undefined;
}

/** Validate and normalize caller-supplied direction JSON. Unknown fields are
 * dropped so a stale brief never carries forward misspelled intent. Throws
 * on missing primary hierarchy: a direction without a focal decision is not
 * a direction. Pure. */
export function normalizeDirection(raw: unknown): CreativeDirection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("direction must be an object with intent, hierarchy and avoid lists");
  const input = raw as Record<string, unknown>;
  // A bare hierarchy string names the focal element, as the error text asks.
  // A ranked list (measured as focalHierarchy) reads as primary, secondary, tertiary.
  const ranked = (value: unknown) => Array.isArray(value) ? { primary: value[0], secondary: value[1], tertiary: value[2] } : typeof value === "string" ? { primary: value } : value;
  const hierarchy = cleanRecord<CreativeHierarchy>(ranked(input.hierarchy ?? input.focalHierarchy ?? input.focal), ["primary", "secondary", "tertiary"]);
  if (!hierarchy.primary) throw new Error("direction.hierarchy.primary is required (the one focal element, e.g. content, product, diagram)");
  const intent = cleanList(input.intent);
  if (!intent.length) throw new Error("direction.intent needs at least one term (e.g. serious, editorial, restrained)");
  const ambition = typeof input.ambition === "string" ? AMBITION_LEVELS.find((level) => level === (input.ambition as string).trim().toLowerCase()) : undefined;
  const signature = cleanText(input.signature);
  const taste = cleanTaste(input.taste);
  const note = typeof input.note === "string" ? input.note.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE) : "";
  return {
    format: DIRECTION_FORMAT,
    name: cleanText(input.name) ?? "untitled",
    intent,
    ...(ambition ? { ambition } : {}),
    ...(signature ? { signature } : {}),
    hierarchy,
    visual: cleanRecord<CreativeVisual>(input.visual, ["density", "geometry", "depth", "texture", "illustration"]),
    avoid: cleanList(input.avoid),
    motion: cleanRecord<CreativeMotion>(input.motion, ["character", "intensity", "duration"], ["continuous"]),
    audio: cleanRecord<CreativeAudio>(input.audio, ["character", "music", "uiSfx"]),
    references: cleanList(input.references, MAX_REFS),
    ...(taste ? { taste } : {}),
    ...(note ? { note } : {}),
    updatedAt: Date.now(),
  };
}

export interface TasteDirectionInput extends TasteDecisions {
  summary: string;
}

/** The taste agent's direction in the shape every creative tool reads. Its decisions and references stay verbatim in
 * `taste`; the structured fields take the choice of the decision whose area names them, and nothing is invented for a
 * field it did not decide. Pure. */
export function directionFromTaste(taste: TasteDirectionInput): CreativeDirection {
  const choices = (area: RegExp) => taste.decisions.filter((row) => area.test(row.area)).map((row) => row.choice);
  const first = (area: RegExp) => choices(area)[0];
  const signature = first(/signature/i);
  return normalizeDirection({
    name: taste.summary,
    intent: taste.summary,
    ambition: first(/ambition/i),
    signature,
    hierarchy: { primary: first(/hierarch|focal/i) ?? signature ?? taste.decisions[0]?.choice ?? taste.summary },
    avoid: choices(/avoid/i).join("; "),
    visual: { density: first(/density/i), geometry: first(/geometr|shape|layout/i), depth: first(/depth|shadow/i), texture: first(/textur|grain/i), illustration: first(/illustrat|imagery|icon/i) },
    motion: { character: first(/motion|animat/i) },
    audio: { character: first(/audio|sound|music/i) },
    references: taste.references.map((row) => row.url),
    taste: { decisions: taste.decisions, references: taste.references },
  });
}

/** Compact context projection for prompts and QA tool calls. Bounded. */
export function renderDirectionBrief(direction: CreativeDirection, maxChars = direction.taste ? 4000 : 1600): string {
  const lines = [`Creative direction "${direction.name}" (advisory; user words win):`];
  lines.push(`- intent: ${direction.intent.join(", ")}`);
  if (direction.ambition || direction.signature) lines.push(`- ${[direction.ambition ? `ambition ${direction.ambition}` : "", direction.signature ? `signature ${direction.signature}` : ""].filter(Boolean).join("; ")}`);
  const h = direction.hierarchy;
  lines.push(`- hierarchy: primary ${h.primary}${h.secondary ? `, secondary ${h.secondary}` : ""}${h.tertiary ? `, tertiary ${h.tertiary}` : ""}`);
  const visual = Object.entries(direction.visual).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join("; ");
  if (visual) lines.push(`- visual: ${visual}`);
  if (direction.avoid.length) lines.push(`- avoid: ${direction.avoid.join("; ")}`);
  const motion = Object.entries(direction.motion).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k} ${v}`).join("; ");
  if (motion) lines.push(`- motion: ${motion}`);
  const audio = Object.entries(direction.audio).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join("; ");
  if (audio) lines.push(`- audio: ${audio}`);
  if (direction.taste?.decisions.length) lines.push(`- taste decisions: ${direction.taste.decisions.map((row) => `${row.area}: ${row.choice}${row.why ? ` (${row.why})` : ""}`).join("; ")}`);
  if (direction.taste?.references.length) lines.push(`- references: ${direction.taste.references.map((row) => `${row.url}${row.took ? ` (${row.took})` : ""}`).join("; ")}`);
  else if (direction.references.length) lines.push(`- references: ${direction.references.join(", ")}`);
  if (direction.note) lines.push(`- note: ${direction.note}`);
  return lines.join("\n").slice(0, maxChars);
}

/** One-line TUI/ledger summary. */
export function directionSummary(direction: CreativeDirection): string {
  return `${direction.name}: ${direction.intent.slice(0, 4).join("/")}${direction.ambition ? ` · ${direction.ambition}` : ""} · focal ${direction.hierarchy.primary}${direction.avoid.length ? ` · avoid ${direction.avoid.length}` : ""}`;
}

export interface AvoidHit {
  avoid: string;
  signal: string;
}

const tokens = (text: string): string[] =>
  text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/[\s-]+/).filter((t) => t.length >= 3);

/** Match deterministic QA signals (noise findings, slop cues, audit notes)
 * against the direction avoid-list. A hit needs a shared vocabulary token,
 * so "neon glow" matches "decorative glow behind hero" but "glow" alone
 * never matches "glowing review copy". Pure. Signals are advisory pattern
 * names, not verdicts; the reviewer decides whether a hit is justified. */
export function matchAvoidSignals(direction: Pick<CreativeDirection, "avoid">, signals: readonly string[]): AvoidHit[] {
  const hits: AvoidHit[] = [];
  const seen = new Set<string>();
  for (const avoid of direction.avoid) {
    const avoidTokens = new Set(tokens(avoid));
    if (!avoidTokens.size) continue;
    for (const signal of signals) {
      if (typeof signal !== "string" || !signal) continue;
      const overlap = tokens(signal).some((t) => avoidTokens.has(t));
      if (!overlap) continue;
      const key = `${avoid}\0${signal.slice(0, 160)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ avoid, signal: signal.slice(0, 200) });
      if (hits.length >= 24) return hits;
    }
  }
  return hits;
}

/** Parse a stored direction file. Returns undefined for missing/corrupt
 * files so a damaged brief degrades to "no direction", never to invented
 * intent. Unknown fields are re-normalized, not trusted. */
export function parseDirectionFile(text: string): CreativeDirection | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || (raw as { format?: unknown }).format !== DIRECTION_FORMAT) return undefined;
    const direction = normalizeDirection(raw);
    const updatedAt = (raw as { updatedAt?: unknown }).updatedAt;
    if (typeof updatedAt === "number" && Number.isFinite(updatedAt)) direction.updatedAt = updatedAt;
    return direction;
  } catch {
    return undefined;
  }
}

/** Path of the project-scope direction file under a workspace root. */
export const projectDirectionPath = (root: string): string => path.join(root, ".pi", "creative-direction.json");

/** The project-scope direction of the workspace at `cwd`, for tools (video_project) that follow it without owning it.
 * Undefined when none is stored; a damaged file degrades to no direction. */
export async function readProjectDirection(cwd: string): Promise<CreativeDirection | undefined> {
  try {
    return parseDirectionFile(await fs.readFile(projectDirectionPath(await fs.realpath(cwd)), "utf8"));
  } catch {
    return undefined;
  }
}
