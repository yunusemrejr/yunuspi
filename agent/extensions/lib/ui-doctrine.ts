/** UI-work detection.
 *
 * WHY: models asked for an interface with no constraints converge on the same
 * two looks (indigo/purple SaaS, cream/terracotta editorial). The harness
 * embeds `ui-design` as a skill; this module decides WHEN an agent
 * is doing interface work and offers that reference when useful.
 *
 * Who decides: deterministic cues frame the question (a UI file being written,
 * UI vocabulary in the request). Jev then settles the ambiguous middle in both
 * directions — "page fault" is not a web page, "make checkout less confusing"
 * is UI work with no UI word — through the typed `ui-work` decision, at
 * roughly 300 input tokens instead of a model turn. Jev unavailable or unsure
 * keeps the heuristic (strong cues count, weak cues do not); Jev refines, it
 * never gates. Editing a UI file is deterministic and needs no judge.
 */
import type { TypedVerdict } from "./micro-intelligence/jev-decisions.ts";
import { goalRequestText, mediaFile, mediaWork } from "./media-work.ts";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const UI_DOCTRINE_SKILL = "ui-design";

const STRONG_PROMPT = /\b(?:ui|ux|gui|user interfaces?|front-?end|web ?sites?|landing ?pages?|home ?pages?|web\s+(?:[\w-]+\s+){0,2}apps?|webapps?|browser\s+(?:app|tool|extension|ui)|interactive\s+(?:tool|app|page|calculator|generator|editor|widget)|css[- ]?animations?(?:\s+generator)?|dashboards?|mock-?ups?|wireframes?|css|tailwind|style ?sheets?|design systems?|hero sections?|nav ?bars?|side ?bars?|modals?|re-?design|re-?style|figma|storefronts?|portfolio sites?|responsive (?:design|layout)|color palettes?|typography|onboarding flow|checkout flow|sign-?up (?:page|flow|form)|login (?:page|screen|form))\b/i;
const WEAK_PROMPT = /\b(?:pages?|layouts?|styles?|styling|screens?|looks?|feels?|buttons?|forms?|themes?|colou?rs?|fonts?|components?|visuals?|designs?|apps?|sites?|interfaces?|widgets?|menus?|animations?|confusing|clunky|ugly|clean(?:er)?|modern|polish(?:ed)?)\b/i;
/** Prose about a subject, not work on it; a question is not an interface task. */
export const NARRATIVE = /^\s*(?:what|who|when|where|why|how)\s+(?:is|are|was|were|does|do|did|would|should|can|could)\b|\b(?:explain|describe|summari[sz]e)\b/i;
const NO_UI = /\b(?:no|without|skip)\s+(?:ui|frontend|front-end|gui)\b|\b(?:backend|back-end|cli|api)[- ]only\b|\bheadless\b/i;
const WORK_VERB = /\b(?:add|build|create|design|implement|make|redesign|restyle|fix|improve|change|update|polish|refactor|develop|craft|revamp|rework|tweak|adjust|style|prototype|generate|write)\b/i;
const DEFECT = /\b(?:broken|confusing|clunky|ugly|a mess|unusable|does(?:n't| not) work)\b/i;
const WEB_SURFACE = /\b(?:ui|ux|gui|user interfaces?|front[- ]?end|web(?:site|page|app|\s+(?:[\w-]+\s+){0,2}(?:app|site|page))|browser\s+(?:app|tool|extension|ui)|landing\s+page|dashboard|interactive\s+(?:tool|app|page|calculator|generator|editor|widget)|css[- ]?animation)\b/i;
export const isNoUiPrompt = (prompt: string): boolean => NO_UI.test(goalRequestText(String(prompt ?? '')));
export const isDocOnlyPrompt = (prompt: string): boolean => { const text = goalRequestText(String(prompt ?? '')); return /\b(?:pdf|markdown|docs?|documentation|reports?|office|docx|pptx|xlsx)\b/i.test(text) && !WEB_SURFACE.test(text); };

/** Only an unambiguous print sheet, with no possible web reference, is exempt. */
export function isPrintOnlyCssContent(content: string): boolean {
  return /@page\b|\b(?:weasyprint|pagedjs)\b/i.test(content) && !/@media\s*\([^)]*(?:max-width|min-width|hover|pointer)|:(?:hover|focus|focus-visible|active)\b|position\s*:\s*(?:fixed|sticky)|\b100d?vh\b/i.test(content);
}
export function isInsideNestedGitRepo(rootDir: string, targetPath: string): boolean {
  const root = path.resolve(rootDir), target = path.resolve(root, targetPath);
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  let dir = path.dirname(target);
  while (dir !== root && dir.startsWith(root + path.sep)) {
    try { lstatSync(path.join(dir, '.git')); return true; } catch (error: any) { if (error?.code !== 'ENOENT') return true; }
    dir = path.dirname(dir);
  }
  return false;
}
export function isConfirmedPrintOnlyCss(file: string, content: string, cwd: string, options: { uiPromptActive?: boolean } = {}): boolean {
  if (options.uiPromptActive || !/\.(?:css|scss|sass|less)$/i.test(file) || !isPrintOnlyCssContent(content)) return false;
  const root = path.resolve(cwd), queue = [root], name = path.basename(file).toLowerCase();
  const skip = new Set(['.git','node_modules','vendor','dist','build','coverage','target','.cache','.venv','venv']);
  let count = 0; const deadline = Date.now() + 500;
  try {
    for (let i = 0; i < queue.length; i++) {
      for (const entry of readdirSync(queue[i], { withFileTypes: true })) {
        if (++count > 8000 || Date.now() > deadline) return false;
        if (skip.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(queue[i], entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          try { lstatSync(path.join(full, '.git')); continue; } catch (error: any) { if (error?.code !== 'ENOENT') return false; }
          queue.push(full);
        } else if (entry.isFile() && /\.(?:html?|jsx|tsx|vue|svelte|astro|php|phtml|erb|twig|hbs|ejs|pug|njk|js|ts|mjs)$/i.test(entry.name)) {
          if (statSync(full).size > 1024 * 1024 || readFileSync(full, 'utf8').toLowerCase().includes(name)) return false;
        }
      }
    }
    return true;
  } catch { return false; }
}

const UI_FILE = /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro|twig|erb|hbs|xaml|qml)$/i;
const EXCLUDED_PATH = /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|fixtures?|__fixtures__|__snapshots__|skills|references|backups)\/|\.(?:min|generated|test|spec|stories)\.|(?:^|\/)(?:SKILL|README|CHANGELOG)\.md$/i;
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|py|rs|kt|swift|dart|java|cs|lua)$/i;
/** GUI toolkits and DOM builders: a script that draws windows or markup is interface work. */
const GUI_CONTENT = /\b(?:tkinter|customtkinter|PyQt\d|PySide\d|kivy|wx\.Frame|Gtk\.\w+|QWidget|JFrame|javafx|SwiftUI|@Composable|package:flutter\/|egui::|document\.createElement|\.innerHTML\s*=|React\.createElement)\b/;

export type UiCue = { strength: "none" | "weak" | "strong"; terms: string[] };

/** Deterministic first reading of a request. `none` never reaches the judge. */
export function uiPromptCue(prompt: string): UiCue {
  // A goal kickoff wraps the user's words in criteria and a menu of standards ("operating a live website"):
  // only the user's own words say whether this is interface work.
  const text = typeof prompt === "string" ? goalRequestText(prompt.slice(0, 20000)).slice(0, 6000) : "";
  // Film work says "typography" and "palette" too; it is not interface work unless it names a surface.
  if (!text.trim() || NARRATIVE.test(text) || NO_UI.test(text) || (!WORK_VERB.test(text) && !DEFECT.test(text)) || mediaWork(text) || isDocOnlyPrompt(text)) return { strength: "none", terms: [] };
  const strong = [...text.matchAll(new RegExp(STRONG_PROMPT.source, "gi"))].map((m) => m[0].toLowerCase());
  if (strong.length) return { strength: "strong", terms: [...new Set(strong)].slice(0, 6) };
  const weak = [...text.matchAll(new RegExp(WEAK_PROMPT.source, "gi"))].map((m) => m[0].toLowerCase());
  return weak.length ? { strength: "weak", terms: [...new Set(weak)].slice(0, 6) } : { strength: "none", terms: [] };
}

/** A written file is interface work by extension, or by GUI markers in what is written. */
export function uiFileCue(file: string, content?: string): boolean {
  const normalized = String(file ?? "").replaceAll("\\", "/");
  // Remotion acts (.tsx) and video HTML scenes are film frames, not an interface.
  if (!normalized || EXCLUDED_PATH.test(normalized) || mediaFile(normalized, content)) return false;
  if (UI_FILE.test(normalized)) return true;
  if (/\.(?:php|phtml)$/i.test(normalized) && typeof content === 'string' && /<(?:html|body|main|form|button|nav|section|div)\b/i.test(content)) return true;
  return SCRIPT_FILE.test(normalized) && typeof content === "string" && GUI_CONTENT.test(content.slice(0, 24000));
}

/** Combine the heuristic reading with the judge's verdict. Pure. */
export function resolveUiWork(cue: UiCue, verdict: TypedVerdict | undefined): boolean {
  if (cue.strength === "none") return false;
  const supported = verdict?.ok ? (verdict.verdict as { supported?: boolean } | undefined)?.supported : undefined;
  if (supported !== undefined) return supported;
  // Jev unavailable or unsure: strong vocabulary still counts, weak does not.
  return cue.strength === "strong";
}
