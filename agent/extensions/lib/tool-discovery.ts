/** Keep specialized schemas out of the initial prompt without removing their
 * capabilities. Discovery changes schema exposure only; it never runs a tool
 * or grants access outside the host's original active/allowed tool set. */
import { Type } from 'typebox';
import { formatSkillCatalogBlock } from '@yunuspi/coding-agent';
import { CAPABILITY_GROUPS, capabilityGroup, groupOverview, searchCapabilityMetadata } from './capability-groups.ts';
import { browseCapabilities, searchCapabilities, getCapabilityDetail } from './harness-capabilities.ts';
import { askJev, jevMark, tooShort } from './jev-client.ts';
import { needleRank } from './needle-runtime.ts';
import { multiStageRetrieve } from './micro-intelligence/retrieval.ts';
import { intentText } from './goal-state.ts';
import { skillActionSegments, skillIntentSegments, skillTaskText, skillRoutes } from './skill-routing.ts';
import { selectTaskPipelines, automaticPipelineTools, pipelineGitExcluded, pipelineToolExcluded, resolveRoutingTask } from './task-pipelines.ts';
import { priorArtIntent, PRIOR_ART_TOOLS } from './prior-art.ts';
import { seoTaskIntent } from './seo-policy.ts';
import { currentExecutionProfile, adaptiveExecutionEnabled, classifyExecution } from './adaptive-execution.ts';
import { wireWarmth } from './wire-warmth.ts';
import { uiPromptCue, isNoUiPrompt } from './ui-doctrine.ts';
import { mediaWork } from './media-work.ts';

import { choices } from "./tool-schema.ts";
/** Multi-stage re-rank: large shortlists go straight to batched Jev;
 * small shortlists try Needle before uncertain Jev validation.
 * Single candidates, trivial queries and
 * low-confidence judgments stay on the lexical order. Needle reordering is
 * local (no API spend); a Jev reorder carries its ledger mark. */
async function rerankWithJev<T>(
  kind: string,
  query: string,
  matches: readonly T[],
  idOf: (item: T) => string,
  textOf: (item: T) => string,
  pi: unknown,
  signal?: AbortSignal,
  ctx?: any,
): Promise<{ matches: T[]; info?: { mark: string; top: string; confidence: number } } | undefined> {
  try {
    if (tooShort(query, 3) || matches.length < 2) return undefined;
    const profile = currentExecutionProfile(ctx);
    if (adaptiveExecutionEnabled() && profile && !profile.features.analysis && !profile.features.jev) return undefined;
    // A named capability is already an unambiguous selection. Semantic
    // ranking cannot improve it and must not demote it or spend inference.
    const identity = (text: string) => text.trim().toLowerCase().replace(/[\s_:/.]+/g, '-').replace(/-+/g, '-');
    if (matches.some(item => identity(idOf(item)) === identity(query))) return undefined;
    const lexical = matches.map((item) => ({ id: idOf(item), text: textOf(item), item }));
    const outcome = await multiStageRetrieve({
      kind, site: 'rank', query, lexical,
      signal,
      needle: (needleQuery, candidates, topK) => needleRank({ query: needleQuery, candidates, topK }),
      jev: (site, state, questions, options) => askJev(site, state, questions, { pi, signal: options?.signal ?? signal }),
      jevMark: (site, detail, usage) => jevMark(site, detail, usage),
    });
    if (outcome.applied === 'lexical') return undefined;
    const ordered = outcome.ordered.map((entry) => entry.item);
    if (outcome.applied === 'jev' && outcome.mark && outcome.jevTop !== undefined && outcome.jevConfidence !== undefined) {
      return { matches: ordered, info: { mark: outcome.mark, top: outcome.jevTop, confidence: outcome.jevConfidence } };
    }
    return { matches: ordered };
  } catch {
    return undefined;
  }
}
const RECEIPT = 'harness-tool-activation-v1';
const LEFT_OUT = 'Not activated: your request asks to leave this tool out.';
const HOST_REFUSED = 'Not activated: the host did not take this tool when the tools were applied.';
const RESUME_TOOLS = 6;
const DISCOVERY_PAGE = 8;
// Explicit activation belongs to this branch until the host revokes access.
// Retain that selection across reloads; only inferred recent use has a soft cap.
function recordedToolNames(entries: any[], allowed: Set<string>): Set<string> {
  const recorded = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === RECEIPT && entry.data?.reason !== 'intent' && Array.isArray(entry.data?.names))
      for (const name of entry.data.names)
        if (typeof name === 'string' && allowed.has(name)) recorded.add(name);
  }
  return recorded;
}
function restoreToolSelection(entries: any[], allowed: Set<string>) {
  const recorded = recordedToolNames(entries, allowed);
  const recent = new Set<string>(), pending = new Map<string,string>();
  const branch = entries.slice(-2000);
  for (const entry of branch) {
    const message = entry.type === 'message' ? entry.message : undefined;
    if (entry.type === 'compaction' || message?.role === 'compactionSummary' || message?.role === 'user' || message?.role === 'assistant') pending.clear();
    if (message?.role === 'assistant' && Array.isArray(message.content))
      for (const call of message.content) if (call.type === 'toolCall' && typeof call.id === 'string' && allowed.has(call.name)) pending.set(call.id,call.name);
    if (message?.role === 'toolResult') pending.delete(message.toolCallId);
  }
  let messages = 0;
  const remember = (name: unknown) => {
    if (typeof name === 'string' && allowed.has(name) && !CORE_TOOLS.has(name) && recent.size < RESUME_TOOLS) recent.add(name);
  };
  for (const entry of branch.toReversed()) {
    if (entry.type === 'message' && ++messages > 12) break;
    if (entry.type === 'message' && entry.message?.role === 'toolResult') remember(entry.message.toolName);
  }
  return {recorded, resumed: new Set([...recorded, ...recent, ...pending.values()])};
}
export function restoredToolNames(entries: any[], allowed: Set<string>): Set<string> {
  return restoreToolSelection(entries, allowed).resumed;
}
/** A goal's kickoff message begins with this marker (lib/goal-state.ts). */
const GOAL_KICKOFF = '[goal-tracked ';
export const CORE_TOOLS = new Set([
  'read','read_many','bash','edit','write','grep','find','ls','tool_search',
  // Project memory is read at the start of work and written after a verified fix, in every
  // session; a tool the model must first discover is a tool it does not call.
  'yuncontext','yuncontext_record','session_coordinate',
  'session_self','subagent','bg_wait','quality_review','skill_review',
  // Registered only where yunskills is installed; the prompt's skill reminders name it, so it is never discovered late.
  'skills', 'yunpowers', 'yunwiki', 'yunusnotes', 'yuncomponents', 'yunreadyuse',
  // Registered only when the user set team.advisor; then it is meant to be asked, not discovered.
  'ask_advisor',
  // The one way to put a question with options to the person; the working notes name it, so it is never discovered late.
  'ask_user',
  // These readers are dependencies of existing context/safety hook owners.
  'project_intel','project_tests','obs_read','checkpoint_read','todo',
  'project_report','module_report','symbol_search','context_slice',
  // Context packaging.
  'handoff_capsule',
  // The bash tool description unconditionally points at explicit background
  // work through bg_run/bg_status/bg_logs/bg_kill; keep the quartet with bg_wait.
  'bg_run','bg_status','bg_logs','bg_kill',
]);
/** Direct work keeps verification, discovery and bash's background dependencies.
 * All other capabilities remain discoverable under the same host ceiling. */
export const DIRECT_CORE_TOOLS = new Set([
  'read','read_many','bash','edit','write','grep','find','ls','tool_search',
  'yuncontext','yuncontext_record','session_coordinate','yunpowers','yunwiki','yunusnotes','yuncomponents','yunreadyuse',
  // Planning is an established prompt dependency even for short tasks. Hiding
  // it caused a guaranteed failed first call before discovery could recover.
  'todo','quality_review','project_tests','checkpoint_read','skill_review','skills',
  'bg_run','bg_status','bg_logs','bg_kill','bg_wait',
]);
/** Prompts that unmistakably need a specialized studio stage its tools for
 * the first model turn: one schema bundle instead of a discovery round trip
 * the agent may not think to make. Intents come from the skill routing table
 * (one source of truth); attached images count as the reference for an
 * image-to-code request. Everything else stays lazily discoverable. */
export const INTENT_BUNDLES: ReadonlyArray<{ skill: string; tools: readonly string[] }> = [
  { skill: 'frontend', tools: ['image_understand', 'image_crop', 'render_see'] },
  { skill: 'cinetic', tools: ['video_project', 'video_render', 'video_qa', 'narration_tts', 'audio_generate', 'video_frames', 'media_info', 'audio_mix', 'image_understand'] },
  { skill: '3d-cad', tools: ['blender', 'video_frames'] },
  // Office files are read, built and verified through one tool pair instead of hand-written OOXML or a script per file.
  { skill: 'office-documents', tools: ['office_doc', 'deliverable_check'] },
];
/** What checks interface work by looking at it. */
const UI_CHECK_TOOLS = ['browser_session', 'render_see', 'ui_explore', 'visual_review', 'image_understand', 'creative_direct'];
// Intents without a skill route: quality work stages the measurement tools,
// commits stage the pre-commit review, copy and docs stage the prose check.
// `acting` marks a pattern that already contains its own action verb (log in, fill out), so it is tested
// against every clause instead of only clauses led by a verb from the shared skill-routing task list.
const DIRECT_BUNDLES: ReadonlyArray<{ pattern: RegExp; tools: readonly string[]; acting?: boolean }> = [
  // Producing a finished file (document, PDF, video, audio) stages the check that opens it: a script printing "Saved x" proves nothing about x.
  { pattern: /\b(?:my (?:signed[- ]in |existing |open )?(?:google )?chrome|(?:current|existing|signed[- ]in|open) chrome (?:tab|window|profile)|use (?:google )?chrome (?:to|for)|yunuschrome)\b/i, tools: ['chrome'], acting: true },
  { pattern: /\b(?:use (?:the )?computer[ -]use|(?:click|type|drag|scroll|press)\b[^.\n]{0,48}\b(?:on my screen|in the active window|with the mouse)|(?:control|operate) my computer)\b/i, tools: ['computer_use'], acting: true },
  { pattern: /\b(?:open|launch|use) (?:the |a )?(?:web )?browser\b(?! (?:source|code|module|file|extension|test suite))/i, tools: ['browser_session'], acting: true },
  { pattern: /\b(?:create|make|generate|produce|export|render|build|prepare|save|convert)\b[^.\n]{0,70}\b(?:pdf|docx|xlsx|pptx|mp4|webm|mov|wav|mp3|video|audio (?:file|track)|podcast|spreadsheet|slide deck|invoice|resume|r[eé]sum[eé])\b/i, tools: ['deliverable_check'] },
  // Documents have one owner that builds, converts and renders them (docx to PDF included).
  { pattern: /\b(?:create|make|generate|produce|export|build|prepare|save|convert)\b[^.\n]{0,70}\b(?:as|to|into|an?|the)\s+(?:pdf|docx|xlsx|pptx|word document|slide deck)s?\b(?!\s*(?:parser|component|exporter|counter|library|reader|viewer|generator|renderer))/i, tools: ['office_doc'] },
  // SEO is technical (crawl, canonical, structured data) and research (queries, competitors, SERPs): stage both.
  { pattern: /\b(?:seo|search engine optimization|indexability|canonical|hreflang|robots\.txt|structured data)\b/i, tools: ['seo_toolkit', 'web_probe', 'web_search', 'fetch_content'] },
  // Work whose answer lives on the web stages search and page reading with the first turn instead of
  // relying on a discovery round trip the agent may not make (an SEO session ran 190 calls without one search).
  { pattern: /\b(?:find|look|search|dig|gather|collect|research)\b[^.\n]{0,60}\b(?:(?:on|from|across) the (?:internet|web)|online (?:sources?|research|reviews?|prices?|articles?))\b|\b(?:search (?:the )?(?:web|internet)|(?:web|online|market|competitor|competitive|keyword|literature|user) research|research (?:the )?(?:competitors?|market|competition|alternatives|options|vendors|prices|pricing|trends|topic|history|news)|competitors?|competitive (?:analysis|landscape)|serp|look ?up (?:online|on the web)|google (?:it|this|for)|latest\b[^.\n]{0,30}\b(?:version|release|news|changes|lts)\b|find out (?:what|which|who|when|how many|whether)|what(?:'s| is) new in|state of the art|literature review)\b/i, tools: ['web_search', 'fetch_content', 'get_search_content'] },
  // Mailbox actions (not HTML email templates) stage the inbox tools.
  { pattern: /\b(?:send|draft|write|compose|check|read|triage|answer|search|summari[sz]e|follow up (?:on|with)|reply to)\b(?![^.\n]{0,40}\b(?:templates?|html|mjml|css)\b)[^.\n]{0,60}\b(?:e-?mails?|inbox|mailbox|newsletter subscribers?)\b|\b(?:inbox|mailbox|agentmail|cold (?:e-?mail|outreach)|e-?mail (?:campaign|outreach|list))\b/i, tools: ['agentmail'] },
  { pattern: /\b(?:promote|promotion|launch (?:post|announcement|campaign)|social media|reddit|hacker news|product hunt|linkedin post|tweet|marketing (?:campaign|plan|copy))\b/i, tools: ['web_search', 'fetch_content', 'browser_session'] },
  { pattern: /\b(?:call|hit|query|poll|test|curl|fetch)\b[^.\n]{0,50}\b(?:(?:rest|graphql|http|json|public) api|api endpoints?|endpoints?|webhooks?)\b|\bhttp requests?\b|\bapi (?:call|request)s?\b/i, tools: ['http_request'] },
  { pattern: /\b(?:scrape|crawl|browse (?:to|the web)|log in(?:to)?\b|sign ?(?:in|up) (?:to|for|on)\b|fill (?:in|out) (?:the |a )?(?:form|application)|submit (?:the |a )?form|go to (?:https?:\/\/|www\.))/i, tools: ['browser_session', 'fetch_content'], acting: true },
  // Work on a page that is actually running (a dev server, a URL) or in a real browser needs
  // actions a static capture cannot do. 42 recent sessions never opened a browser session, and
  // the same number of them named localhost or playwright while reading the page with render_see.
  // A bare URL with no verb is not an action, so the verb must come first.
  { pattern: /\b(?:open|visit|load|check|test|verify|inspect|click|navigate|browse|look at|screenshot|walk through|run through)\b[^.\n]{0,60}\b(?:localhost|127\.0\.0\.1|dev server|https?:\/\/)|\b(?:playwright|puppeteer|cypress|selenium|e2e test|end-to-end test|browser test|in the browser|in a browser|headless browser)\b/i, tools: ['browser_session'], acting: true },
  // Looking for a control on a live page is a browser_session find, not a file search: the
  // page must be named, and a page that is a source file (component, template) does not count.
  { pattern: /\b(?:find|locate|look for|search for|where(?:'s| is))\b[^.\n]{0,60}\b(?:button|link|field|input|control|form|menu|checkbox|radio|dropdown|tab|element)\b[^.\n]{0,40}\b(?:on|in|within) (?:the|this|that|a) (?:web ?page|page|site|website)\b(?![ -](?:component|file|code|source|template|module|class|layout|tsx?|jsx?|html|css)\b)/i, tools: ['browser_session'], acting: true },
  { pattern: /\b(?:screen ?shot (?:of (?:my|the) )?(?:the )?desktop|(?:control|operate|inspect) (?:my |the )?(?:linux )?desktop|(?:click|type) (?:in|on) (?:my |the )?desktop (?:app|window))\b/i, tools: ['computer_use'], acting: true },
  // A command that starts a server and a step that needs it up: one readiness wait instead of a sleep loop in bash.
  { pattern: /\b(?:wait (?:for|until)|until)\b[^.\n]{0,70}\b(?:server|service|port|localhost|endpoint|ready|listening|healthy|accepting connections)\b|\bwait_for\b|\b(?:start|run|launch|boot|serve)\w*\b[^.\n]{0,40}\b(?:dev server|local server|test server|port \d{2,5})\b/i, tools: ['wait_for'] },
  { pattern: /\b(?:gltf|glb|3d (?:assets?|models?))\b/i, tools: ['asset_register', 'blender'] },
  { pattern: /\b(?:motion|animation|video)\b[^.\n]{0,60}\b(?:inspect|quality|qa|jitter|freeze|loop seam|reduced motion)\b|\b(?:inspect|qa)\b[^.\n]{0,60}\b(?:motion|animation|video)\b/i, tools: ['media_info'] },
  { pattern: /\b(?:image editing|image generation|image converting|image understanding|edit (?:an? |the |this )?(?:image|photo)|generate (?:an? |the |this )?image|convert (?:an? |the |this )?image)\b/i, tools: ['image_generate', 'image_understand'] },
  // The /goal command marks its own kickoff and continuation messages.
  { pattern: /^\[goal(?:-tracked)?\b/, tools: ['goal'] },
  // Security, backend, efficiency and UI-source audits: staged for work that ships to users or handles untrusted input.
  { pattern: /\bsvgs?\b|\.svg\b|\b(?:icon (?:set|pack|library|system)|vector (?:icons?|logos?|illustrations?)|logo (?:mark|design)|illustrations?)\b/i, tools: ['svg_inspect'] },
  { pattern: /\b(?:git(?:hub)?|commit(?:ting)?|pull request|open (?:a )?pr|push (?:it|the|this|to)|ready to (?:merge|ship)|pre-?commit|repository history|release (?:process|pipeline|version|tag))\b/i, tools: ['git_info'] },
  // Visual UI work is verified by rendering it: stage the browser tools with
  // the first turn instead of waiting for a late discovery heuristic.
  { pattern: /\b(?:(?:re-?design|restyle|re-?skin|revamp|remake|moderni[sz]e|beautify|polish|improve|fix|build|create|make|update|rework)\w*\s+(?:[\w'-]+\s+){0,3}(?:user interfaces?|ui|ux|front-?end|web ?(?:app|page|site)s?|landing pages?|websites?|dashboards?|layouts?|css|themes?|mascots?|animations?|visuals?)|(?:user interface|ui|ux|front-?end|visual) (?:re-?design|overhaul|polish|revamp|refresh))\b/i, tools: UI_CHECK_TOOLS },
];
const WEB_TARGET = /\b(?:websites?|web ?pages?|landing pages?|home ?pages?|sites?|pages?|html|css|tailwind|react|vue|svelte|components?|ui|front-?end|layout|app screens?)\b/i;
const IMAGE_ASK = /\b(?:this|these|attached|like|match\w*|same|similar|based on|from|recreate|replicate|clone|turn|convert|build|make|implement|copy)\b/i;
const NO_TOOLS = /\b(?:no|without)\s+(?:any\s+)?tools?\b|\b(?:do not|don't|never)\s+(?:use|run|activate)\s+(?:any\s+)?tools?\b/i;

/** Exact tool requests do not need a skill route or semantic helper. Only
 * positive task clauses count; quoted examples, paths and exclusions do not. */
export function requestedToolNames(prompt: unknown, names: Iterable<string>): string[] {
  const text = String(prompt ?? '').slice(0,32768);
  if (NO_TOOLS.test(skillTaskText(text))) return [];
  const clauses = skillActionSegments(text).map(part => part.replace(/\b(?:without|no|skip|avoid|except)\b[^]*$/i,''));
  return [...names].filter(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const pattern = new RegExp(`(?<![\\w./-])${escaped}(?![\\w/-]|\\.[\\w])`);
    return clauses.some(part => pattern.test(part));
  });
}

export function intentBundleTools(prompt: unknown, images = 0): string[] {
  const said = String(prompt ?? ''), text = intentText(said).slice(0, 32768);
  if (!text.trim() || NO_TOOLS.test(skillTaskText(text))) return [];
  const segments = skillActionSegments(text), clauses = skillIntentSegments(text);
  const out = new Set<string>(said.startsWith(GOAL_KICKOFF) ? ['goal'] : []);
  for (const bundle of INTENT_BUNDLES) {
    // Several routes can share one skill (cinetic covers films, Remotion and motion approaches): any of them stages its tools.
    const routed = skillRoutes.filter(candidate => candidate.name === bundle.skill)
      .some(route => segments.some(part => route.intent.test(route.pathIntent ? part : part.replace(/(?:\S*\/)+\S*/g, ' '))));
    const pictured = bundle.skill === 'frontend' && images > 0 && WEB_TARGET.test(text) && IMAGE_ASK.test(text);
    if (routed || pictured) for (const name of bundle.tools) out.add(name);
  }
  for (const bundle of DIRECT_BUNDLES) if ((!bundle.tools.includes('seo_toolkit') || seoTaskIntent(text).relevant) && (!bundle.tools.includes('render_see') || !mediaWork(text) && !isNoUiPrompt(text)) && (bundle.acting ? clauses : segments).some(part => bundle.pattern.test(part))) for (const name of bundle.tools) if (name !== 'git_info' || !pipelineGitExcluded(text)) out.add(name);
  // Clearly-UI work gets the visual tools with its first request: added after the first web-file write
  // they change the tool list mid-task and re-bill the cached prefix.
  // Read from the whole request: "Polish the dashboard" has no action clause for the bundles above to match.
  if (uiPromptCue(text).strength === 'strong') for (const name of UI_CHECK_TOOLS) out.add(name);
  // Open-ended work stages the scouting tools up front: the agent will not search for tools it does not know it needs.
  if (priorArtIntent(text)) for (const name of PRIOR_ART_TOOLS) out.add(name);
  for (const part of clauses) {
    if (/\b(?:compose|create|make)\b[^\n]{0,60}\b(?:music|soundtrack)\b/i.test(part)) out.add('music_compose');
    if (/\b(?:mix|denoise|time[- ]stretch)\b[^\n]{0,60}\b(?:audio|sound|music|tracks?)\b/i.test(part)) out.add('audio_mix');
    if (/\b(?:create|make|generate|synthesize)\b[^\n]{0,60}\b(?:sound effects?|sfx)\b/i.test(part)) out.add('audio_generate');
  }
  const pipeline = selectTaskPipelines({ prompt: !adaptiveExecutionEnabled() ? '' : text });
  for (const name of automaticPipelineTools(pipeline, { prompt: text })) out.add(name);
  return [...out].filter(name => !pipelineToolExcluded(text, name));
}
const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(name => b.has(name));
const safeOffset = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
const pageLimit = (value: unknown, fallback = 3) => Number.isSafeInteger(value)
  ? Math.min(DISCOVERY_PAGE, Math.max(1, value as number)) : fallback;

/** Compact, source-backed usage notes. Never infer permissions or side effects
 * from a name, execute a tool, or return an unbounded nested JSON schema. */
function toolUsageMetadata(tool: any) {
  const schema = tool.parameters ?? {}, required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const properties = schema.properties && typeof schema.properties === 'object' ? Object.entries(schema.properties) : [];
  properties.sort(([left],[right]) => Number(required.has(right))-Number(required.has(left)));
  return {
    inputs: properties.slice(0,12).map(([name, raw]: [string, any]) => {
      const field = raw && typeof raw === 'object' ? raw : {};
      const alternatives = Array.isArray(field.anyOf) ? field.anyOf : Array.isArray(field.oneOf) ? field.oneOf : [];
      const types = [...new Set([field, ...alternatives].flatMap(item => Array.isArray(item.type) ? item.type : typeof item.type === 'string' ? [item.type] : []))];
      const values = (Array.isArray(field.enum) ? field.enum : alternatives.filter(item => Object.hasOwn(item,'const')).map(item => item.const))
        .filter(value => value === null || ['string','number','boolean'].includes(typeof value));
      return {name:name.slice(0,128), required:required.has(name), ...(types.length ? {type:types.slice(0,4).join('|')} : {}),
        ...(typeof field.description === 'string' ? {description:field.description.slice(0,160)} : {}),
        ...(values.length ? {choices:values.slice(0,8).map(value => typeof value === 'string' ? value.slice(0,80) : value), ...(values.length > 8 ? {moreChoices:values.length-8} : {})} : {}),
      };
    }),
    ...(properties.length > 12 ? {moreInputs:properties.length-12} : {}),
    ...(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length ? {guidance:tool.promptGuidelines.slice(0,3).map((text: unknown) => String(text).slice(0,400))} : {}),
  };
}

function boundedSourceInfo(info: any): any {
  if (!info || typeof info !== 'object') return undefined;
  const result: any = {};
  for (const key of ['path', 'source', 'scope', 'origin', 'baseDir']) {
    if (typeof info[key] === 'string') result[key] = info[key].slice(0, 512);
  }
  return Object.keys(result).length ? result : undefined;
}

function commandSourceGroups(commands: readonly any[]) {
  const counts = new Map<string, number>([['extension', 0], ['prompt', 0], ['skill', 0]]);
  for (const command of commands) {
    if (typeof command?.source !== 'string') continue;
    counts.set(command.source, (counts.get(command.source) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .map(([id, count]) => ({id, label: id[0].toUpperCase() + id.slice(1), count}));
}

function commandMetadata(command: any, detail = false) {
  const result: any = {
    name: String(command.name).slice(0, 256),
    description: String(command.description ?? '').slice(0, detail ? 512 : 160),
    source: typeof command.source === 'string' ? command.source.slice(0, 64) : 'unknown',
  };
  if (detail) {
    const sourceInfo = boundedSourceInfo(command.sourceInfo);
    if (sourceInfo) result.sourceInfo = sourceInfo;
  }
  return result;
}

function normalizedCommandCatalog(pi: any): any[] | undefined {
  if (typeof pi.getCommands !== 'function') return undefined;
  let commands: unknown;
  try { commands = pi.getCommands(); } catch { return undefined; }
  if (!Array.isArray(commands)) return [];
  return commands.filter((command: any) => command && typeof command.name === 'string' && command.name.length > 0);
}

/** Live tool availability for one discovery call, enumerated once and shared
 * by every record on the page instead of once per record. */
function availabilitySnapshot(pi: any): { registered: Set<string>; active: Set<string> } {
  const registered = new Set<string>();
  try {
    for (const tool of pi.getAllTools?.() ?? []) if (typeof tool?.name === 'string') registered.add(tool.name);
  } catch { /* A descriptive index remains useful if a host cannot expose schemas. */ }
  const active = new Set<string>();
  try {
    for (const name of pi.getActiveTools?.() ?? []) if (typeof name === 'string') active.add(name);
  } catch { /* Treat current activity as unknown rather than granting it. */ }
  return { registered, active };
}
/** Add live availability to the static ability index without presenting its
 * pointers as a claim that a configured tool is currently registered. */
function capabilityMetadata(record: any, pi: any, detail = false, availability?: { registered: Set<string>; active: Set<string> }): any {
  const tools = Array.isArray(record?.tools) ? record.tools.filter((name: any) => typeof name === 'string') : [];
  const { registered, active } = availability ?? availabilitySnapshot(pi);
  const result: any = {
    id: String(record?.id ?? '').slice(0, 128),
    group: String(record?.group ?? '').slice(0, 64),
    summary: String(record?.summary ?? '').slice(0, 512),
    entrypoints: Array.isArray(record?.entrypoints) ? record.entrypoints.map((value: any) => String(value).slice(0, 128)) : [],
    tools: tools.map((value: string) => value.slice(0, 128)),
    commands: Array.isArray(record?.commands) ? record.commands.map((value: any) => String(value).slice(0, 128)) : [],
    options: Array.isArray(record?.options) ? record.options : [],
    related: Array.isArray(record?.related) ? record.related.map((value: any) => String(value).slice(0, 128)) : [],
    toolAvailability: tools.map((name: string) => ({name: name.slice(0, 128),available:registered.has(name),active:active.has(name)})),
  };
  if (detail) {
    if (Array.isArray(record?.sourceFiles)) result.sourceFiles = record.sourceFiles.map((value: any) => String(value).slice(0, 512));
    if (typeof record?.doc === 'string') result.doc = record.doc.slice(0, 512);
  } else {
    // Summary pages should not spend context on empty detail-only fields.
    for (const key of ['entrypoints','commands','options','related']) delete result[key];
    result.inspect = {kind:'capabilities',id:result.id};
  }
  return result;
}
export function registerToolDiscovery(pi: any) {
  if (process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_TOOL_DISCOVERY === 'off'
    || typeof pi.getAllTools !== 'function' || typeof pi.setActiveTools !== 'function'
    || typeof pi.getActiveTools !== 'function') return;
  let allowed = new Set<string>(), expected = new Set<string>(), wireDirty = false, owner: string | undefined, flushed = new Set<string>();
  let generation = 0, manager: any;
  let automatic = new Set<string>(), explicitSelections = new Set<string>(), usedCore = new Set<string>(), namedCore = new Set<string>();
  let recordedSelections = new Set<string>();
  const sessionSelections = new Set<string>();
  let known = new Set<string>();
  // Names the host did not take when the wire was applied, with the reason; a later tool_search reports it instead of "staged".
  const refused = new Map<string, string>();
  let inferred: { task: string; images: number; tools: string[] } | undefined;
  let inputSequence = 0, acceptedInput = '', started = false;
  // The system prompt lists the active tools and the tools array precedes the conversation, so every wire
  // change re-bills the cached transcript. While that is expensive the wire only grows, and discretionary
  // growth (a core-tier upgrade) waits until the model asks for the tool; the Tool-not-found path stages it.
  // Warmth is read when it is used, from the last context seen, so a prompt that arrives after a long idle gap or
  // from an extension never inherits a stale answer. The first task of a session is always cold.
  let lastCtx: any;
  const wireIsWarm = () => { if (!started) return false; try { return wireWarmth(lastCtx).warm; } catch { return false; } };
  // The kickoff of a goal is authored input: routing sees only the user's words, so the delivered text decides.
  let pendingInput: { id: string; text: string; goal: boolean; signal?: AbortSignal } | undefined, routingTask = '', authoredTask = '', goalRun = false;
  const excluded = (name: string, prompt = routingTask) => pipelineToolExcluded(prompt, name) || pipelineToolExcluded(authoredTask, name);
  let sessionController = new AbortController();
  const invalidate = () => { generation++; sessionController.abort(); sessionController = new AbortController(); };
  const identity = (ctx: any) => JSON.stringify([ctx.cwd,ctx.sessionManager?.getSessionId?.()]);
  // Batch schema changes until the tool batch ends. The next model turn must
  // be able to use tools it just discovered within this same user request.
  const applyActive = (names: Iterable<string>) => {
    const next = [...names];
    let live: Set<string> | undefined;
    try { live = new Set(pi.getActiveTools()); } catch { /* No live list: apply the staged change anyway. */ }
    if (live && live.size === next.length && next.every(name => live.has(name))) { flushed = new Set(next); return; }
    try { pi.setActiveTools(next); } catch { return; /* Host keeps its wire if refused; staging stays logical. */ }
    // The host ignores names it no longer registers. Record the wire it
    // actually applied; a staged ghost name would otherwise read as an
    // external selection change and lock activation for the session.
    try { flushed = new Set(pi.getActiveTools()); } catch { flushed = new Set(next); }
    for (const name of next) {
      if (flushed.has(name)) refused.delete(name);
      else { expected.delete(name); allowed.delete(name); refused.set(name, HOST_REFUSED); }
    }
  };
  // Other owners widen the wire too: Pi Lens's activation tool (and /goal
  // before 0.32) enabled registered tools, and the host auto-activates tools
  // registered after startup. Treating either as an external selection locked
  // activation for the rest of the session. Keep a registered tool another
  // owner enabled, adopt a newly registered one as discoverable, and drop names
  // the host no longer registers. Narrowing a registered tool off the wire
  // remains an external restriction, and discovery fails closed for it.
  const reconcile = () => {
    let live: Set<string>, registered: Set<string>;
    try { live = new Set(pi.getActiveTools()); } catch { return false; }
    if (same(live, flushed)) return true;
    try { registered = new Set(pi.getAllTools().map((tool: any) => tool.name)); } catch { return false; }
    const removed = [...flushed].filter(name => !live.has(name));
    if (removed.some(name => registered.has(name))) return false;
    for (const name of live) if (!flushed.has(name)) {
      refused.delete(name);
      allowed.add(name);
      if (known.has(name)) { explicitSelections.add(name); expected.add(name); }
    }
    known = registered;
    for (const name of removed) { allowed.delete(name); expected.delete(name); explicitSelections.delete(name); automatic.delete(name); }
    flushed = live;
    wireDirty = !same(expected, flushed);
    return true;
  };
  const wireDrift = () => {
    try {
      const live = new Set<string>(pi.getActiveTools());
      return {added: [...live].filter(name => !flushed.has(name)).slice(0, 8), removed: [...flushed].filter(name => !live.has(name)).slice(0, 8)};
    } catch { return undefined; }
  };
  const flushPending = () => {
    if (owner) reconcile();
    if (!wireDirty) return;
    // A host narrowing access between discovery and the boundary wins.
    const live = new Set<string>(pi.getActiveTools());
    if (!same(live, flushed)) { allowed = new Set([...allowed].filter(name => live.has(name))); expected = new Set([...expected].filter(name => allowed.has(name))); }
    applyActive(expected);
    wireDirty = !same(expected, flushed);
  };
  const stageSelected = (names: Iterable<string>) => {
    const added: string[] = [], unrecorded: string[] = [];
    for (const name of names) {
      explicitSelections.add(name);
      automatic.delete(name);
      if (!recordedSelections.has(name)) unrecorded.push(name);
      if (!expected.has(name)) { expected.add(name); added.push(name); }
    }
    // Apply schema additions once after the tool batch. Receipt-only selections leave the wire alone.
    if (added.length) wireDirty = true;
    if (unrecorded.length && typeof pi.appendEntry === 'function') {
      try {
        pi.appendEntry(RECEIPT, {names: unrecorded});
        for (const name of unrecorded) recordedSelections.add(name);
      } catch { /* Keep the live selection and retry receipt persistence on explicit reselection. */ }
    }
    return added;
  };
  const stageCore = (tier: string, prompt = '') => {
    if (!adaptiveExecutionEnabled()) return;
    // A goal is the long work where delegation pays, and the kickoff is the
    // session's first request, so the tool list does not change later.
    const base = tier === 'direct' && !goalRun ? DIRECT_CORE_TOOLS : CORE_TOOLS;
    const warm = wireIsWarm();
    for (const name of CORE_TOOLS) {
      if (!allowed.has(name)) continue;
      if (excluded(name, prompt)) { expected.delete(name); continue; }
      // Explicit calls and named requests survive simplification in a todo.
      if (new RegExp(`\\b${name}\\b`).test(prompt)) namedCore.add(name);
      const asked = explicitSelections.has(name) || usedCore.has(name) || automatic.has(name) || namedCore.has(name);
      if (asked || base.has(name) && (!warm || expected.has(name))) expected.add(name);
      else if (!warm) expected.delete(name);
    }
    wireDirty = !same(expected, flushed);
  };
  pi.on('tool_call', (event: any, ctx: any) => {
    if (owner && identity(ctx) === owner && CORE_TOOLS.has(event.toolName) && expected.has(event.toolName)) usedCore.add(event.toolName);
  });
  const initialize = (_event: any, ctx: any) => {
    invalidate();
    // Explicit CLI tool selections belong to the caller, including --no-tools.
    if (process.argv.some(arg => arg === '--tools' || arg.startsWith('--tools=') || arg === '--no-tools')) return;
    const current = pi.getActiveTools();
    if (!current.includes('tool_search')) return;
    const available = new Set(pi.getAllTools().map((tool: any) => tool.name));
    known = available;
    // Compare against the last flushed wire state, not the staging set:
    // internally staged (wireDirty) additions must not read as an external
    // selection change, or re-init drops them along with their receipts.
    allowed = owner && same(flushed,new Set(current))
      ? new Set([...allowed].filter(name => available.has(name))) : new Set(current);
    owner = identity(ctx);
    manager = ctx.sessionManager;
    sessionSelections.clear(); refused.clear(); lastCtx = ctx;
    inferred = undefined; pendingInput = undefined; acceptedInput = ''; started = false; routingTask = ''; authoredTask = ''; goalRun = false;
    const {recorded, resumed} = restoreToolSelection(ctx.sessionManager?.getBranch?.() ?? [], allowed);
    recordedSelections = recorded;
    explicitSelections = resumed; automatic.clear(); usedCore.clear(); namedCore.clear();
    expected = new Set([...allowed].filter(name => CORE_TOOLS.has(name) || resumed.has(name)));
    wireDirty = false;
    applyActive(expected);
  };
  pi.on('session_start', initialize);
  pi.on('session_tree', (_event: any, ctx: any) => {
    if (owner && identity(ctx) === owner) recordedSelections = recordedToolNames(ctx.sessionManager?.getBranch?.() ?? [], allowed);
  });
  for (const event of ['session_before_switch', 'session_before_fork', 'session_before_tree', 'session_shutdown']) pi.on(event, invalidate);
  // turn_end precedes the owned core's next-turn context snapshot. turn_start
  // would be too late; mutating in execute would split a parallel tool batch.
  pi.on('turn_end', (event: any, ctx: any) => {
    if (ctx) lastCtx = ctx;
    // A call to a registered tool that lazy discovery kept off the wire fails
    // as "not found" (measured: todo on a direct-tier start). Stage it within
    // the original ceiling so the retry on the next turn finds it.
    if (owner && ctx && identity(ctx) === owner) for (const result of event?.toolResults ?? []) {
      const name = result?.toolName;
      if (result?.isError && typeof name === 'string' && allowed.has(name) && !expected.has(name) && !excluded(name)
        && result.content?.[0]?.text === `Tool ${name} not found`) { automatic.add(name); expected.add(name); wireDirty = true; }
    }
    flushPending();
  });
  // Stage the wire for one accepted prompt. It runs at `input` and again at `before_agent_start`: the host
  // snapshots the system prompt before the second hook, and a handler that rewrites that snapshot (pi-memory
  // does on every prompt) pins it for the whole run, so a wire staged only inside the hook leaves the first
  // request listing tools that are not on the wire. The next prompt then rebuilds the head and re-bills the
  // transcript. Staging is idempotent: an accepted input is staged once, intent bundles only add.
  const stagePrompt = (fallbackPrompt: string, images: number, ctx: any) => {
    // Stage strong-intent studio bundles only while discovery owns the wire.
    try {
      if (owner && identity(ctx) === owner && reconcile()) {
        if (pendingInput?.signal?.aborted) { flushPending(); return; }
        const nextTask = !started || Boolean(pendingInput && pendingInput.id !== acceptedInput);
        // Release inferred schemas on the next task, preserving deliberate
        // discoveries and the original safety/tool ceiling. A continuation
        // still owns its current pipelines and studio stages.
        if (nextTask) {
          if (ctx) lastCtx = ctx;
          const warm = wireIsWarm();
          if (!warm) for (const name of automatic) if (!CORE_TOOLS.has(name) && !explicitSelections.has(name) && !sessionSelections.has(name)) expected.delete(name);
          authoredTask = resolveRoutingTask(authoredTask, pendingInput?.text ?? fallbackPrompt).task;
          routingTask = authoredTask;
          for (const name of explicitSelections) if (allowed.has(name) && !pipelineToolExcluded(routingTask, name)) expected.add(name);
          for (const name of expected) if (pipelineToolExcluded(routingTask, name)) expected.delete(name);
          // While the wire is held, inferred schemas stay tracked so a later cold task can still release them.
          if (!warm) automatic.clear();
          goalRun = pendingInput?.goal ?? fallbackPrompt.startsWith(GOAL_KICKOFF);
          usedCore.clear(); namedCore.clear(); stageCore(classifyExecution({task:routingTask}).tier, routingTask); wireDirty = !same(expected, flushed);
          acceptedInput = pendingInput?.id ?? ''; started = true;
        }
        // Input and before_agent_start normally carry the same task. Keep
        // only the last inference, rechecking the host ceiling on every pass.
        if (!inferred || inferred.task !== routingTask || inferred.images !== images || nextTask)
          inferred = { task: routingTask, images, tools: intentBundleTools(routingTask, images) };
        const names = [...new Set([...requestedToolNames(routingTask, allowed), ...inferred.tools])]
          .filter(name => allowed.has(name) && !expected.has(name));
        if (names.length) {
          for (const name of names) automatic.add(name);
          expected = new Set([...expected, ...names]);
          wireDirty = true;
          try { pi.appendEntry?.(RECEIPT, {names, reason: 'intent'}); } catch { /* restoration only */ }
        }
      }
    } catch { /* Staging is an optimization; discovery stays available. */ }
    flushPending();
  };
  pi.on('input', (event: any, ctx: any) => {
    if (!['interactive', 'rpc'].includes(event.source)) return;
    const text = typeof event.originalText === 'string' ? event.originalText : event.text;
    if (typeof text === 'string' && text.trim()) pendingInput = { id: event.requestId ?? `input-${++inputSequence}`, text, goal: String(event.text).startsWith(GOAL_KICKOFF), signal: event.signal };
    // A queued steer or follow-up belongs to a run that is already streaming, and a prompt sent while the agent is busy
    // is rejected by the host; only an idle prompt starts a new head.
    let idle = true;
    try { idle = typeof ctx?.isIdle === 'function' ? ctx.isIdle() : true; } catch { /* treat as idle */ }
    if (pendingInput && !event.streamingBehavior && idle && ctx) stagePrompt(pendingInput.text, Array.isArray(event.images) ? event.images.length : 0, ctx);
  });
  pi.on('before_agent_start', (event: any, ctx: any) => {
    stagePrompt(String(event?.prompt ?? ''), Array.isArray(event?.images) ? event.images.length : 0, ctx);
  });
  pi.on('agent_end', flushPending);
  pi.events?.on?.('adaptive-pipeline-selection', (event: any) => {
    if (!adaptiveExecutionEnabled() || !owner || event.sessionManager !== manager || !Array.isArray(event.names)) return;
    // Discovery remains the sole wire owner. Automatic selection can expose
    // schemas only from the caller's original tool ceiling.
    try {
      if (!reconcile()) return;
      // Session owners such as /goal retain their control schema across the
      // next authored-task reset without mutating the wire behind discovery.
      for (const name of event.names) if (allowed.has(name) && !excluded(name)) {
        if (event.persistent === true) sessionSelections.add(name);
        else if (event.persistent === false && sessionSelections.delete(name) && !explicitSelections.has(name) && !CORE_TOOLS.has(name)) {
          // A released control schema leaves a held wire only once the cache is cold again.
          if (wireIsWarm()) automatic.add(name); else { expected.delete(name); wireDirty = true; }
        }
      }
      if (typeof event.task === 'string') routingTask = event.task;
      if (event.scope === 'task' && typeof event.task === 'string') {
        authoredTask = event.task;
        if (event.beforeStart) started = true;
      }
      for (const name of expected) if (excluded(name)) { expected.delete(name); wireDirty = true; }
      const names = event.persistent === false ? [] : event.names.filter((name: string) => allowed.has(name) && !excluded(name) && !expected.has(name));
      for (const name of names) automatic.add(name);
      if (names.length) { expected = new Set([...expected, ...names]); wireDirty = true; }
      if (typeof event.tier === 'string') stageCore(event.tier, routingTask);
      if (event.beforeStart) flushPending();
    } catch { /* no schema changes on uncertain access */ }
  });
  pi.registerTool({
    name:'tool_search',label:'Find tools',
    description:'Find tools beyond the active ones. A query returns matches, exact names enable them for your next turn, and detail:true shows their inputs and usage. It never runs a tool.',
    promptGuidelines:[
      'More tools exist than are active: tool_search with a query finds one, enable:true activates it for your next turn.',
    ],
    parameters:Type.Object({
      kind:Type.Optional(choices(['tools','capabilities','commands'],'tools (default), capability bundles, or extension, prompt and skill commands.')),
      group:Type.Optional(Type.String({maxLength:64,description:'Group id from the overview, as a filter.'})),
      enable:Type.Optional(Type.Boolean({description:'Also enable what a query matches.'})),
      query:Type.Optional(Type.String({maxLength:256,description:'Task or capability, e.g. browser screenshot.'})),
      names:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:128}),{maxItems:8,description:'Exact tool names to enable.'})),
      id:Type.Optional(Type.String({maxLength:256,description:'Exact capability or command id to look up.'})),
      detail:Type.Optional(Type.Boolean({description:'Include inputs, actions and usage.'})),
      limit:Type.Optional(Type.Integer({minimum:1,maximum:8})),
      offset:Type.Optional(Type.Integer({minimum:0,description:'Page through matches.'})),
    }),
    async execute(_id: string,input: any,_signal: any,_update: any,ctx: any) {
      const answer = (details: any,isError=false) => ({content:[{type:'text',text:JSON.stringify(details)}],details,...(isError?{isError:true}:{})});
      if (_signal?.aborted) return answer({error:'Tool discovery cancelled.'},true);
      const kind = input.kind ?? 'tools';
      const explicitNames = Array.isArray(input.names) && input.names.length > 0;
      const bundleActivationRequested = kind === 'capabilities' && (input.enable === true || (typeof input.id === 'string' && input.id.trim() !== '' && explicitNames && input.enable !== false));
      const activationRequested = (kind === 'tools' && (input.enable === true || (explicitNames && input.enable !== false))) || bundleActivationRequested;
      const ticket = generation, requestOwner = identity(ctx);
      const signal = _signal ? AbortSignal.any([_signal, sessionController.signal]) : sessionController.signal;
      const superseded = () => signal.aborted || ticket !== generation || identity(ctx) !== requestOwner
        || activationRequested && !same(flushed, new Set(pi.getActiveTools()));
      const ownerMatches = Boolean(owner && identity(ctx)===owner);
      if (ownerMatches) reconcile();
      const active = new Set(pi.getActiveTools());
      const selectionChanged = !ownerMatches || !same(flushed,active);
      // Read-only metadata discovery remains useful after an external tool
      // selection change. Any request that can alter schemas still requires
      // the discovery-owned active set and therefore fails closed.
      if (activationRequested && selectionChanged)
        return answer({error:'Tool activation is unavailable because the active selection is externally owned or changed outside discovery. Use metadata browsing, or start without an explicit tool restriction.', ...(ownerMatches ? {drift: wireDrift()} : {})},true);

      if (kind !== 'tools' && kind !== 'capabilities' && kind !== 'commands')
        return answer({error:'Unknown discovery kind. Use "tools", "capabilities", or "commands".'},true);

      if (kind === 'capabilities') {
        if (explicitNames && !bundleActivationRequested)
          return answer({error:'The capability index is metadata only; use kind:"tools" with names or enable:true to change tool schemas.'},true);
        const groups = browseCapabilities({limit:1}).groups ?? [];
        const group = typeof input.group === 'string' ? input.group.trim() : '';
        if (group && !groups.some((item: any) => item.id === group))
          return answer({error:'Unknown capability index group.',group,groups:groups.map((item: any)=>item.id)},true);
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        // One semantic lookup can activate the complete relevant bundle.
        // An explicitly named capability (id, tool, or entrypoint such as
        // AgentMail) bypasses generic repeated discovery: kind:"capabilities"
        // with id or query plus enable:true stages every available tool in
        // the matched capability records in the same call, instead of
        // requiring a metadata call followed by a separate names call.
        const stageBundle = (records: any[]) => {
          const visible = !selectionChanged ? allowed : active;
          const wanted = new Set<string>();
          for (const record of records) for (const name of record?.tools ?? []) if (typeof name === 'string' && visible.has(name)) wanted.add(name);
          return stageSelected(wanted);
        };
        if (id) {
          const detail = getCapabilityDetail(id);
          if (!detail) return answer({error:'Unknown or unavailable capability id.',id},true);
          if (input.enable === true) {
            const added = stageBundle([detail]);
            return answer({capability:capabilityMetadata(detail,pi,true),staged:added,
              note:added.length?'Staged: the complete capability bundle joins the wire on the next model turn in this request. No tool executed.':'Capability bundle already staged for the wire. No tool executed.'});
          }
          return answer({capability:capabilityMetadata(detail,pi,true),note:'Metadata only; the capability was described and nothing was executed. Re-request with enable:true to stage its complete tool bundle in one lookup.'});
        }
        const query = typeof input.query === 'string' ? input.query.trim() : '';
        const page = query
          ? searchCapabilities({query,group,limit:input.limit,offset:input.offset})
          : browseCapabilities({group,limit:input.limit,offset:input.offset});
        let jevRank: { mark: string; top: string; confidence: number } | undefined;
        let ranked = page.results;
        if (query) {
          const reranked = await rerankWithJev('capability', query, page.results,
            (record: any) => String(record?.id ?? ''),
            (record: any) => `${record?.id ?? ''}: ${record?.summary ?? ''} [${[...(record?.entrypoints ?? []), ...(record?.tools ?? [])].slice(0, 6).join(', ')}]`, pi, signal, ctx);
          if (superseded()) return answer({error:'Tool discovery was cancelled or superseded; no tools activated.'},true);
          if (reranked) { ranked = reranked.matches; if (reranked.info) jevRank = reranked.info; }
        }
        const results = ranked.map((record: any) => input.detail === true || input.enable === true
          ? getCapabilityDetail(record.id) ?? record
          : record);
        if (input.enable === true) {
          const added = stageBundle(results);
          const availability = availabilitySnapshot(pi);
          return answer({capabilities:results.map((record: any)=>capabilityMetadata(record,pi,true,availability)),staged:added,
          ...(page.groups ? {groups:page.groups} : {}),
          ...(page.query ? {query:page.query} : {}),
          ...(page.group ? {group:page.group} : {}),
          offset:page.offset,limit:page.limit,total:page.total,remaining:page.remaining,
          nextOffset:page.remaining ? page.offset + results.length : null,
          ...(jevRank ? {jev:jevRank} : {}),
          note:added.length?'Staged: the complete matched capability bundle(s) join the wire on the next model turn in this request. No tool executed.':'Matched capability bundle(s) already staged for the wire. No tool executed.'});
        }
        const availability = availabilitySnapshot(pi);
        return answer({capabilities:results.map((record: any)=>capabilityMetadata(record,pi,input.detail === true,availability)),
          ...(page.groups ? {groups:page.groups} : {}),
          ...(page.query ? {query:page.query} : {}),
          ...(page.group ? {group:page.group} : {}),
          offset:page.offset,limit:page.limit,total:page.total,remaining:page.remaining,
          nextOffset:page.remaining ? page.offset + results.length : null,
          ...(jevRank ? {jev:jevRank} : {}),
          note:'Metadata only; the ability index is descriptive and no tool, command, or workflow was executed.'});
      }

      // Slash commands are metadata exposed by the current SDK/runtime. They
      // are intentionally read live on every request so reloads and extension
      // registrations cannot leave a stale command inventory behind.
      if (kind === 'commands') {
        if (Array.isArray(input.names) && input.names.length)
          return answer({error:'names enables tools only; use id or query for commands.'},true);
        const commands = normalizedCommandCatalog(pi);
        if (!commands) return answer({error:'Live command discovery is unavailable in this host.'},true);
        const group = typeof input.group === 'string' ? input.group.trim().toLowerCase() : '';
        if (group && !['extension','prompt','skill'].includes(group))
          return answer({error:'Unknown command source. Use extension, prompt, or skill.'},true);
        const sourceFiltered = group ? commands.filter(command => command.source === group) : commands;
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (id && !sourceFiltered.some(command => command.name === id))
          return answer({error:'Unknown or unavailable command id.',id},true);
        const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
        let matches: any[];
        if (id) {
          matches = sourceFiltered.filter(command => command.name === id);
        } else if (!query && !group) {
          return answer({
            commands:{count:commands.length,sources:commandSourceGroups(commands)},
            next:'Use kind:"commands" with query, group, or id for a short registered command page.',
          });
        } else {
          matches = searchCapabilityMetadata(sourceFiltered, query);
          const reranked = await rerankWithJev('command', query, matches,
            (command: any) => String(command?.name ?? ''),
            (command: any) => `${command?.name ?? ''}: ${command?.description ?? ''}`, pi, signal, ctx);
          if (superseded()) return answer({error:'Tool discovery was cancelled or superseded; no tools activated.'},true);
          if (reranked) {
            matches = reranked.matches;
            if (reranked.info) (matches as any).jevRank = reranked.info;
          }
        }
        const offset = id ? 0 : safeOffset(input.offset);
        const limit = pageLimit(input.limit);
        const selected = matches.slice(offset,offset + limit);
        return answer({
          commands:selected.map(command => commandMetadata(command,input.detail === true || Boolean(id))),
          offset,limit,remaining:Math.max(0,matches.length - offset - selected.length),
          ...((matches as any).jevRank ? {jev:(matches as any).jevRank} : {}),
          note:'Metadata only; registered extension, prompt-template, and skill commands are listed for orientation and were not executed.',
        });
      }

      const visibleAuthority = !selectionChanged ? allowed : active;
      let catalog = pi.getAllTools().filter((tool: any) => visibleAuthority.has(tool.name) && tool.name!=='tool_search');
      if (input.group) {
        if (!CAPABILITY_GROUPS.some(group=>group.id === input.group)) return answer({error:'Unknown capability group.'},true);
        catalog = catalog.filter((tool: any)=>capabilityGroup(tool.name,tool.description) === input.group);
      }
      const explicit = Array.isArray(input.names) ? [...new Set(input.names)] : [];
      let matches: any[];
      if (explicit.length) {
        const unknown = explicit.filter(name => !catalog.some((tool: any) => tool.name===name));
        if (unknown.length) {
          // The host's own active set is the truth: a tool it did not take stays off the catalog, and the answer says why.
          const unavailable = Object.fromEntries(unknown.flatMap(name => refused.has(name) ? [[name, refused.get(name)]] : []));
          return answer({error:'Unknown or unavailable tool names.',names:unknown,...(Object.keys(unavailable).length ? {unavailable} : {})},true);
        }
        matches = explicit.map(name => catalog.find((tool: any) => tool.name===name));
      } else {
        const query = typeof input.query==='string' ? input.query.trim() : '';
        if (!query && !input.group) {
          const commands = normalizedCommandCatalog(pi);
          return answer({
            groups:groupOverview(catalog.map((tool: any)=>({name:tool.name,description:tool.description}))),
            commands:commands ? {count:commands.length,sources:commandSourceGroups(commands)} : {available:false},
            shortcuts:{...(visibleAuthority.has('skills') ? {skills:{tool:'skills',arguments:{action:'list'}}} : visibleAuthority.has('skill_review') ? {skills:{tool:'skill_review',arguments:{action:'browse'}}} : {}),abilities:{tool:'tool_search',arguments:{kind:'capabilities'}},localAI:{tool:'tool_search',arguments:{kind:'capabilities',id:'local-intelligence'}}},
            next:'Use kind:"capabilities" for the ability index, kind:"commands" for registered command metadata, group or query for tool previews, or names to enable tools. The skills shortcut, when listed, opens the workflow catalog.',
          });
        }
        matches = searchCapabilityMetadata(catalog, query);
        if (!explicit.length) {
          const reranked = await rerankWithJev('tool', query, matches,
            (tool: any) => String(tool?.name ?? ''),
            (tool: any) => `${tool?.name ?? ''}: ${tool?.description ?? ''}`, pi, signal, ctx);
          if (superseded()) return answer({error:'Tool discovery was cancelled or superseded; no tools activated.'},true);
          if (reranked) { matches = reranked.matches; if (reranked.info) (matches as any).jevRank = reranked.info; }
        }
      }
      const offset = explicit.length ? 0 : safeOffset(input.offset);
      const limit = pageLimit(input.limit,explicit.length || 3);
      const selected = matches.slice(offset,offset+limit);
      const activate = input.enable === true || (explicit.length > 0 && input.enable !== false);
      // A tool the request leaves out is dropped from the wire again at the next event, so it is neither staged nor reported as available.
      const left = new Set<string>(activate ? selected.filter(tool => excluded(tool.name)).map(tool => tool.name) : []);
      const added = activate ? stageSelected(selected.filter(tool => !left.has(tool.name)).map(tool => tool.name)) : [];
      const resultingActive = new Set<string>(pi.getActiveTools());
      const toolsJevRank = (matches as any).jevRank as { mark: string; top: string; confidence: number } | undefined;
      return answer({tools:selected.map(tool=>({name:tool.name,description:String(tool.description??'').slice(0,input.detail === true ? 800 : 160),active:resultingActive.has(tool.name) && !left.has(tool.name),staged:expected.has(tool.name) && !resultingActive.has(tool.name) && !left.has(tool.name),
        ...(left.has(tool.name) ? {unavailable:LEFT_OUT} : {}),
        ...(input.detail === true || activate ? toolUsageMetadata(tool) : {})})),
        offset,limit,remaining:Math.max(0,matches.length-offset-selected.length),
        nextOffset:offset+selected.length<matches.length ? offset+selected.length : null,
        ...(toolsJevRank ? {jev:toolsJevRank} : {}),
        note:activate?(added.length?'Staged: chosen schemas become available on the next model turn in this request. No tool executed.':'Chosen schemas are already active or staged for the next model turn. No tool executed.'):'Preview only. Enable chosen tools with names; use offset for more matches.'});
    },
  });
}

/** Skills eligible for projection, or null when projection does not apply. */
function projectionSkills(event: any, activeTools: string[]): any[] | null {
  if (process.env.PI_SKILL_CATALOG === 'full') return null;
  const isChild = process.env.PI_SUBAGENT_CHILD === "1";
  if (!isChild && !activeTools.includes('skill_review') && !activeTools.includes('skills')) return null;
  const skills = event.systemPromptOptions?.skills?.filter((skill: any)=>!skill.disableModelInvocation);
  if (!Array.isArray(skills) || !skills.length) return null;
  if (skills.some((skill: any)=>![skill.name,skill.description,skill.filePath].every(value=>typeof value==='string'))) return null;
  return skills;
}

/** Project only the SDK's exact configured skill inventory, after local skill
 * routing has read it. User/project text and custom prompt sections stay intact. */
export function compactSkillCatalog(event: any, activeTools: string[]): string | undefined {
  const skills = projectionSkills(event, activeTools);
  const source = event.systemPrompt;
  if (!skills || typeof source !== 'string') return;
  const catalog = formatSkillCatalogBlock(skills);
  if (source.split(catalog).length!==2) return;
  const isChild = process.env.PI_SUBAGENT_CHILD === "1";
  const replacement = activeTools.includes('skills')
    ? `Installed skills: ${skills.length}; the skills tool lists, searches and compares them.`
    : isChild
    ? `Installed skills: ${skills.length} workflows (managed by parent session).`
    : `Installed skills: ${skills.length} workflows. Use skill_review action:"browse" for groups or action:"search" with a query for short matches.`;
  return source.replace(catalog, replacement);
}

/** Explain why projection could not run, so a silent full-catalogue injection
 * becomes a one-time maintenance signal. Foreign catalogue text is never
 * rewritten; the strict match above stays the only rewrite path. */
export function skillCatalogProjectionMiss(event: any, activeTools: string[]): string | null {
  const skills = projectionSkills(event, activeTools);
  const source = event.systemPrompt;
  if (!skills || typeof source !== 'string') return null;
  const occurrences = source.split(formatSkillCatalogBlock(skills)).length - 1;
  if (occurrences === 1) return null;
  if (occurrences > 1) return 'duplicate-blocks';
  if (source.includes('<available_skills>')) return 'block-not-exact';
  return null;
}
