import { selectedMediaParams, planImageModel } from "./lib/media-model-routing.ts";
/** Closed-loop creative production: one shared direction, rendered QA, and
 * revision-sensitive receipts. Discovered on demand through tool_search;
 * the design-direction protocol owns the
 * creative workflow. Tools:
 *   creative_direct  set/get/brief the structured task direction
 *   visual_review    capture + rubric review with recorded verdicts
 *   ui_explore       viewport/state capture matrix with DOM facts
 *   svg_inspect      SVG geometry, set consistency, size matrix
 *   asset_register   asset provenance, roles and reuse search
 *   image_generate   provider-agnostic generation/editing with briefs
 * Blocking visual verdicts and unreviewed directions feed the completion
 * gate through the "creative" continuation source. */
import fs from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { Type } from "typebox";
import {
  directionFromTaste, directionSummary, normalizeDirection, projectDirectionPath, readProjectDirection, renderDirectionBrief,
  type CreativeDirection,
} from "./lib/creative-direction.ts";
import { sharedTasteLedger, type TasteDirection } from "./lib/taste-ledger.ts";
import { creativeVerificationLines, sourceRevision, TASTE_SECTIONS, uiExploreRun, visualReviewRun, compactQAResult, onceStanding, type QACapture, type VisualReceipt, localRenderPath } from "./lib/creative-qa.ts";
import { svgInspectRun, svgMatrixRun } from "./lib/svg-inspect.ts";
import { workspacePagePath } from "./lib/workspace-page.ts";
import { svgReviewRun } from "./lib/svg-analysis.ts";
import { normalizeAssetInput, inspectAsset, readRegistry, recordAssetUsage, registerAsset, searchAssets } from "./lib/asset-registry.ts";
import { buildGenerationBrief, imageEditRun, imageGenerateRun, imageRecoverRun, imageBackendStatus, imageBackendEnvironment } from "./lib/image-generate.ts";
import { registerContinuationSource, resumesElsewhere } from "./lib/continuation-notice.ts";
import { createCreativeEvidence } from "./lib/creative-evidence.ts";
import { declinedKinds } from "./lib/declined-evidence.ts";
import { sessionObservability } from "./lib/session-observability.ts";
import { uiFileCue, uiPromptCue, isConfirmedPrintOnlyCss, isInsideNestedGitRepo, isNoUiPrompt, isDocOnlyPrompt } from "./lib/ui-doctrine.ts";
import { mediaWork } from "./lib/media-work.ts";
import { resolveRoutingTask } from "./lib/task-pipelines.ts";
import { createContextAnchor } from "./lib/context-anchor.ts";
import { isSessionStopped } from "./lib/session-stop.ts";
import { captureToFile } from "./render-and-wait.ts";
import { sniffImage } from "./lib/design-studio.ts";
import { choices } from "./lib/tool-schema.ts";
import { branchHasMessage, stickyHeadText } from "./lib/wire-warmth.ts";

const localPath = Type.String({ minLength: 1, maxLength: 4096 });
const strList = (maxItems: number, maxLength: number) => Type.Array(Type.String({ maxLength }), { maxItems });
const IMAGE_ATTACH_CAP = 1_100_000;
/** The tools that meet the creative obligations; whoever raises an obligation puts them on the wire (svg_inspect only for SVG work). */
const CREATIVE_TOOLS = ['render_see', 'ui_explore', 'visual_review', 'image_understand', 'browser_session', 'creative_direct'];
const FILE_DIGEST_LIMIT = 640; // 512 loaded dependencies, 64 changed surfaces, and recent observations.
type SourceKind = 'ui' | 'svg';
type FileDigests = Map<string, { key: string; hash: string; kind?: SourceKind | null }>;
const fileIdentity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const sourceKind = (file: string, bytes: Buffer): SourceKind | null => {
  if (/\.svg$/i.test(file) && !/(?:^|\/)(?:node_modules|vendor|dist|build|fixtures?|skills|references)\//i.test(file)) return 'svg';
  const content = bytes.subarray(0, 24000).toString('utf8');
  return uiFileCue(file, content) && (/\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro|twig|erb|hbs|php|phtml)$/i.test(file)
    || /document\.createElement|\.innerHTML\s*=|React\.createElement/.test(content)) ? 'ui' : null;
};

interface SessionCreative {
  direction?: CreativeDirection;
  receipts: VisualReceipt[];
  blockingRuns: Map<string, string>;
  evidence: ReturnType<typeof createCreativeEvidence>;
  followups: number;
  autoSvgStamp?: string;
  browserOrigins: Map<string, { source: string; stamp: string }>;
  verifiedHashes: Map<string, string>;
  fileDigests: FileDigests;
  /** A delivered film's direction was reviewed with video_qa record. */
  mediaReviewed?: boolean;
  /** Latched once a strong UI prompt activates the UI system-prompt block so follow-ups keep the same prompt prefix. */
  uiPromptActive?: boolean;
  /** The obligations the reminder last spelled out; it speaks again only when they change. */
  said?: string;
  /** Digests of the reminder texts already recorded in the session log. */
  heard?: Set<string>;
  /** The revision for which the creative tools were last put on the wire. */
  requestedAt?: string;
  /** Tools whose absence retired an obligation, once told to the user. */
  unavailableTold?: string;
  /** The user's own messages declined the rendered-page check. */
  declined?: boolean;
  lastPrompt?: string;
}

const isChild = () => process.env.PI_SUBAGENT_CHILD === "1";

const TASTE_DIRECTION_REFUSAL = 'The design direction is the taste agent\'s decision: run subagent agent:"taste" in direction mode; its direction is applied here automatically.';

async function projectDirectionFile(cwd: string): Promise<string> {
  return projectDirectionPath(await fs.realpath(cwd));
}

async function writeProjectDirection(cwd: string, direction: CreativeDirection): Promise<string> {
  const file = await projectDirectionFile(cwd);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(path.dirname(file), ".gitignore"), "*\n", { flag: "wx" }).catch(() => {});
  // One temp file per write: concurrent writers never share a name, and a failed write leaves nothing behind to block the next.
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(direction), { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return file;
}

async function maybePixels(pngPath: string, cwd: string, ctx: any) {
  try {
    if (ctx?.model?.input?.includes("image") !== true) return undefined;
    const resolved = path.resolve(cwd, pngPath);
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > IMAGE_ATTACH_CAP) return undefined;
    const bytes = await fs.readFile(resolved), format = sniffImage(bytes);
    if (!format || !["png", "jpeg", "webp", "gif"].includes(format)) return undefined;
    return { type: "image", mimeType: `image/${format}`, data: bytes.toString("base64") };
  } catch {
    return undefined;
  }
}

export default function artDirection(pi: any) {
  const capture: QACapture = (params, destination, cwd, signal) => captureToFile(params as any, destination, cwd, signal);
  const sessions = new Map<string, SessionCreative>();
  let active: any, activeKey = '', epoch = 0, disposeNotice: (() => void) | undefined;
  const owner = Symbol('creative-session-owner');
  // A tool this host does not register cannot be demanded; a host that cannot list its tools demands as before.
  const evidenceTools = { available: (tool: string) => { try { const all = pi.getAllTools?.(); return !Array.isArray(all) || all.some((row: any) => row?.name === tool); } catch { return true; } } };
  const assertOwner = (ctx: any) => { if (ctx[owner] !== undefined && ctx[owner] !== epoch) throw Error('Creative tool session changed; the late result cannot approve another session.'); };
  let observationTail = Promise.resolve();
  const anchor = createContextAnchor();
  const calls = new Map<string, { tool: string; input: any; session: any; epoch: number }>();
  const automatic = () => !['off', '0'].includes(process.env.PI_UI_VERIFICATION ?? 'on');
  // One key per reviewed surface: a workspace page is its file whether it was named by path or by its workspace-origin URL.
  const sourceKey = (source: string, cwd: string) => workspacePagePath(source) ?? (/^https?:\/\//i.test(source) ? new URL(source).href : path.relative(cwd, localRenderPath(cwd, source).replace(/[?#].*$/, '')).replaceAll('\\', '/'));
  // The taste agent's direction becomes the active session's direction as soon as the ledger records it.
  let unsubscribeTaste: (() => void) | undefined;
  const applyTasteDirection = (taste: TasteDirection) => {
    const state = sessions.get(activeKey);
    if (!state) return;
    try {
      const direction = directionFromTaste(taste);
      state.direction = direction;
      state.evidence.direction(JSON.stringify(direction));
      try { pi.appendEntry?.("creative-direction-v1", { scope: "session", source: "taste", summary: directionSummary(direction) }); } catch { /* entries are optional */ }
    } catch { /* a direction that cannot be normalized stays in the taste ledger; the brief tool reports the previous one */ }
  };
  const sessionOf = (ctx: any): { sid: string; state: SessionCreative } => {
    assertOwner(ctx);
    if (!isChild()) unsubscribeTaste ??= sharedTasteLedger().onDirection(applyTasteDirection);
    const sid = JSON.stringify([path.resolve(ctx.cwd), ctx?.sessionManager?.getSessionId?.() ?? '']);
    let state = sessions.get(sid);
    if (!state) { state = { receipts: [], blockingRuns: new Map(), evidence: createCreativeEvidence(evidenceTools), followups: 0, browserOrigins: new Map(), verifiedHashes: new Map(), fileDigests: new Map() }; sessions.set(sid, state); }
    while (sessions.size > 8) sessions.delete(sessions.keys().next().value!);
    if (activeKey !== sid || active?.sessionManager !== ctx.sessionManager) {
      disposeNotice?.(); active = ctx; activeKey = sid; epoch++;
      observationTail = Promise.resolve();
      const own = state;
      disposeNotice = registerContinuationSource({ name: 'creative', session: ctx.sessionManager,
        pending: () => automatic() && own.followups < 2 && obligationsOf(own, ctx).length && !isSessionStopped(ctx) ? ['finish current UI and SVG verification'] : [],
        verification: () => [...(automatic() ? obligationsOf(own, ctx).map(row => row.line) : []), ...creativeVerificationLines(own.receipts, own.direction, own.mediaReviewed), ...own.blockingRuns.values()],
        verificationReceipts: () => [...(automatic() ? obligationsOf(own, ctx) : []), ...[...creativeVerificationLines(own.receipts, own.direction, own.mediaReviewed), ...own.blockingRuns.values()].map(line => ({ id: line, revision: own.evidence.stamp(), state: 'unresolved', line }))].slice(0, 10).map(row => ({ source: 'creative', ...row, brief: row.line })),
      });
    }
    return { sid, state };
  };
  // The obligations this session can meet and the user has not declined. Whoever raises one also puts the tools that
  // meet it on the wire through the shared activation event, so the model never has to discover a tool to satisfy the harness.
  const obligationsOf = (state: SessionCreative, ctx: any) => {
    if (state.declined) return [];
    const rows = state.evidence.verification();
    const stamp = state.evidence.stamp();
    let active: unknown;
    try { active = pi.getActiveTools?.(); } catch { /* an unreadable wire is requested again on the next look */ }
    if (rows.length && Array.isArray(active) && state.requestedAt !== stamp) {
      const wanted = [...CREATIVE_TOOLS, ...(state.evidence.changed().some(row => row.kind === 'svg') ? ['svg_inspect'] : [])].filter(name => !active.includes(name) && evidenceTools.available(name));
      if (wanted.length) { state.requestedAt = stamp; pi.events?.emit?.('adaptive-pipeline-selection', { sessionManager: ctx.sessionManager, names: wanted }); }
    }
    return rows;
  };
  // The user's own messages may have declined the rendered-page check; the decision model reads them once per set of messages.
  const settleDeclined = async (state: SessionCreative, ctx: any) => {
    if (state.evidence.verification().length) state.declined = (await declinedKinds(ctx, pi, ['rendered-page'])).has('rendered-page');
  };
  const tellUnavailable = (state: SessionCreative, ctx: any) => {
    const missing = state.evidence.unavailable().join(', ');
    if (!missing || state.unavailableTold === missing) return;
    state.unavailableTold = missing;
    try { ctx.ui?.notify?.(`Skipped part of the rendered-page check: this session has no ${missing}.`, 'warning'); } catch { /* the notice is a courtesy */ }
  };
  // A page on the public web has nothing from the workspace behind it. A host that is, or resolves to, a loopback or
  // private-range address may be this workspace's own server, and so may one that cannot be resolved.
  const publicAddress = (address: string) => isIP(address) === 4
    ? !/^(?:0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)
    : isIP(address) === 6 && !/^(?:::|f[cd]|fe[89ab])/i.test(address);
  const isWebPage = async (source: string) => {
    try {
      const { protocol, hostname } = new URL(source), host = hostname.replace(/^\[|\]$/g, '');
      if (!/^https?:$/.test(protocol)) return false;
      if (isIP(host)) return publicAddress(host);
      const found = await Promise.race([lookup(host, { all: true }), new Promise<never>((_, reject) => setTimeout(reject, 2000).unref())]);
      return found.length > 0 && found.every(row => publicAddress(row.address));
    } catch { return false; }
  };
  const digestFile = async (file: string, stat: BigIntStats, { digests, classify, allowAlias = false }: {
    digests?: FileDigests; classify?: (bytes: Buffer) => SourceKind | null; allowAlias?: boolean;
  } = {}) => {
    const key = fileIdentity(stat);
    const cached = digests?.get(file);
    if (cached?.key === key && (!classify || cached.kind !== undefined)) return cached;
    const resolved = await fs.realpath(file);
    if (!allowAlias && resolved !== file) throw Error('UI evidence file changed before the read.');
    const handle = await fs.open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || fileIdentity(opened) !== key) throw Error('UI evidence file changed before the read.');
      // The callers have checked the initial size cap. Read at most that many
      // bytes even if a file grows before the descriptor is closed.
      bytes = Buffer.allocUnsafe(Number(stat.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== bytes.length || fileIdentity(await handle.stat({ bigint: true })) !== key || fileIdentity(await fs.stat(file, { bigint: true })) !== key)
        throw Error('UI evidence file changed during the read.');
    } finally { await handle.close(); }
    const hash = cached?.key === key ? cached.hash : createHash('sha256').update(bytes).digest('hex');
    const result = { key, hash, kind: classify?.(bytes) };
    if (digests) {
      digests.delete(file);
      digests.set(file, result);
      if (digests.size > FILE_DIGEST_LIMIT) digests.delete(digests.keys().next().value!);
    }
    return result;
  };
  const hashFile = async (file: string, cwd: string, { maxBytes = 4 * 1024 * 1024, digests }: {
    maxBytes?: number; digests?: FileDigests;
  } = {}) => {
    const root = await fs.realpath(cwd), resolved = await fs.realpath(path.resolve(cwd, file));
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('UI evidence requires an existing file inside the workspace.');
    const stat = await fs.stat(resolved, { bigint: true });
    if (!stat.isFile() || stat.size > maxBytes) throw Error('UI evidence file exceeds its bounded read.');
    const source = relative.replaceAll('\\', '/');
    const { hash, kind } = await digestFile(resolved, stat, { digests, classify: digests ? bytes => sourceKind(source, bytes) : undefined });
    return { file: source, hash, kind };
  };
  // Review dependencies over 8 MB use their filesystem identity. Smaller files
  // keep byte identity so a touch or byte-identical rebuild changes nothing.
  const identify = async (state: SessionCreative, file: string): Promise<string> => {
    try {
      const stat = await fs.stat(file, { bigint: true });
      if (!stat.isFile()) return 'missing';
      return stat.size > 8 * 1024 * 1024 ? fileIdentity(stat) : (await digestFile(file, stat, { digests: state.fileDigests, allowAlias: true })).hash;
    } catch { return 'missing'; }
  };
  /** Record what a review's page loaded. A page on the web loads nothing from the workspace; one served locally by
   * something else may, and cannot say what. */
  const recordLoaded = async (state: any, files: unknown, source?: string, since = Infinity) => {
    if (!Array.isArray(files)) return state.evidence.loaded(source !== undefined && await isWebPage(source) ? {} : undefined);
    const known = new Set(state.evidence.loadedFiles()), identities: Record<string, string> = {};
    // One file at a time: a changed file is read whole, and a page may load hundreds.
    for (const file of files) {
      if (known.has(file) || typeof file !== 'string') continue;
      const identity = await identify(state, file), stat = await fs.stat(file).catch(() => undefined);
      // A file written after the page was given it is not what the page showed: the next check finds it changed.
      identities[file] = stat && stat.mtimeMs >= since ? `written after it was loaded at ${since}` : identity;
    }
    state.evidence.loaded(identities);
  };
  const refresh = async (ctx: any) => {
    const { state } = sessionOf(ctx);
    const ticket = epoch;
    for (const row of state.evidence.changed()) {
      let hash = 'unavailable';
      try { hash = (await hashFile(row.file, ctx.cwd, { digests: state.fileDigests })).hash; } catch (error: any) { if (error?.code === 'ENOENT') hash = 'missing'; }
      if (ticket !== epoch) return state;
      state.evidence.observe(row.file, hash, row.kind);
    }
    for (const file of state.evidence.loadedFiles()) {
      const identity = await identify(state, file);
      if (ticket !== epoch) return state;
      state.evidence.reloaded(file, identity);
    }
    return state;
  };
  const observePaths = async (paths: string[], ctx: any, { fromWorkspaceScan = false } = {}) => {
    if (!automatic()) return;
    const { state } = sessionOf(ctx);
    const ticket = epoch;
    const candidates = paths.filter(file => /\.(?:svg|html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro|twig|erb|hbs|php|phtml|[cm]?[jt]s)$/i.test(file) && (!fromWorkspaceScan || !isInsideNestedGitRepo(ctx.cwd, file)));
    if (candidates.length > 64) state.evidence.incompleteChangeCoverage();
    for (const raw of candidates.slice(0, 64)) {
      try {
        const row = await hashFile(raw, ctx.cwd, { digests: state.fileDigests });
        if (ticket !== epoch) return;
        if (state.verifiedHashes.get(row.file) === row.hash) continue;
        if (row.kind === 'ui' && /\.(?:css|scss|sass|less)$/i.test(row.file)) {
          const content = await fs.readFile(path.resolve(ctx.cwd, row.file), 'utf8');
          if (isConfirmedPrintOnlyCss(row.file, content, ctx.cwd, { uiPromptActive: Boolean(state.uiPromptActive) })) continue;
        }
        if (row.kind) state.evidence.observe(row.file, row.hash, row.kind);
      } catch { /* the native mutation owner records unavailable paths */ }
    }
    if (ticket !== epoch) return;
    await refresh(ctx);
    if (ticket !== epoch) return;
    const changed = state.evidence.changed();
    const svgs = changed.filter(row => row.kind === 'svg').slice(0, 8);
    if (changed.length) pi.events?.emit?.('adaptive-pipeline-selection', { sessionManager: ctx.sessionManager, names: [...CREATIVE_TOOLS, ...(svgs.length ? ['svg_inspect'] : [])].filter(evidenceTools.available) }); // svg_inspect only where an SVG changed: every wire addition re-bills the cached transcript
    if (svgs.length) {
      const stamp = state.evidence.stamp();
      if (state.autoSvgStamp === stamp) return state;
      try {
        const report = await svgReviewRun({ paths: svgs.map(row => row.file) }, ctx.cwd);
        if (ticket !== epoch) return;
        await refresh(ctx);
        if (ticket !== epoch) return;
        if (state.evidence.stamp() !== stamp) return state;
        for (const review of report.reviews) state.evidence.geometry(review.file, review.findings.filter(f => f.severity === 'high').length);
        state.autoSvgStamp = stamp;
        pi.appendEntry?.('creative-svg-auto-v1', { stamp, reviews: report.reviews });
      } catch { /* gaps stay open; automatic checks never prevent the edit */ }
    }
    return state;
  };
  // Standing caveats of the review tools already in this conversation; another conversation, or a
  // compaction that dropped the replies carrying them, starts over.
  const standing = new Set<string>();
  for (const name of ['session_start', 'session_tree']) pi.on?.(name, (_event: any, ctx: any) => {
    epoch++; calls.clear(); standing.clear(); observationTail = Promise.resolve();
    if (ctx?.cwd) sessionOf(ctx).state.fileDigests = new Map();
  });
  pi.on?.('session_compact', () => { standing.clear(); });
  pi.on?.('session_shutdown', () => { epoch++; calls.clear(); standing.clear(); observationTail = Promise.resolve(); sessions.clear(); disposeNotice?.(); unsubscribeTaste?.(); unsubscribeTaste = undefined; active = undefined; activeKey = ''; });
  pi.on?.('input', (event: any, ctx: any) => {
    if (event.source === 'extension' || !ctx?.cwd) return;
    const { state } = sessionOf(ctx);
    const prompt = String(event.text ?? '');
    const explicitNonUiSwitch = isNoUiPrompt(prompt) || mediaWork(prompt) || isDocOnlyPrompt(prompt)
      || /\b(?:new task|different task|unrelated(?: task)?|start (?:over|fresh)|forget (?:that|the previous))\b/i.test(prompt)
      || /\b(?:build|create|make|install|write|implement|set up)\s+(?:me\s+)?(?:a|an|some|new|another|different)\b/i.test(prompt);
    if (state.lastPrompt && !resolveRoutingTask(state.lastPrompt, prompt).continuing && explicitNonUiSwitch && uiPromptCue(prompt).strength === 'none') {
      epoch++; observationTail = Promise.resolve(); calls.clear();
      state.evidence = createCreativeEvidence(evidenceTools); state.blockingRuns.clear(); state.receipts = [];
      state.said = undefined; state.fileDigests.clear(); state.browserOrigins.clear(); state.uiPromptActive = false;
    }
    state.lastPrompt = prompt;
    state.followups = 0;
    state.declined = false;
    if (!state.evidence.gaps().length && !state.blockingRuns.size && !creativeVerificationLines(state.receipts, state.direction, state.mediaReviewed).length) {
      for (const row of state.evidence.changed()) state.verifiedHashes.set(row.file, row.hash);
      while (state.verifiedHashes.size > 64) state.verifiedHashes.delete(state.verifiedHashes.keys().next().value!);
      state.evidence = createCreativeEvidence(evidenceTools);
      state.said = undefined;
      state.fileDigests = new Map();
      state.browserOrigins.clear();
      state.uiPromptActive = false;
    }
  });
  pi.on?.('before_agent_start', (event: any, ctx: any) => {
    if (!automatic() || !ctx?.cwd) return;
    const { state } = sessionOf(ctx);
    if (uiPromptCue(String(event.prompt ?? '')).strength === 'strong') state.uiPromptActive = true;
    const carried = stickyHeadText(ctx, 'art-direction:ui-brief', undefined);
    if (!state.uiPromptActive) return carried === undefined ? undefined : { systemPrompt: `${event.systemPrompt ?? ''}\n${carried}` };
    const brief = `UI work: before the first design decision, run the taste agent (subagent agent:"taste", direction mode) and build from its direction. Inspect the existing product, real content, user tasks, tokens and component states. Use render_see for 320px/mobile/tablet/desktop captures and browser_session for keyboard/focus and the representative task. Repair observed defects. After the last visual change, run the taste agent in verdict mode: only its recorded PASS closes the look. On text-only routes use the render_see capture; report unavailable vision explicitly. Measurements and clean source cannot prove appearance.`;
    const head = stickyHeadText(ctx, 'art-direction:ui-brief', brief);
    if (head !== undefined) return { systemPrompt: `${event.systemPrompt ?? ''}\n${head}` };
    // A warm session keeps its cached head: the same brief rides one persisted message instead, once per branch
    // (an aborted run never persisted it, so the next prompt delivers it again).
    if (branchHasMessage(ctx, 'art-direction')) return;
    return { message: { customType: 'art-direction', content: brief, display: false } };
  });
  pi.on?.('context', async (event: any, ctx: any) => {
    if (!automatic() || !ctx?.cwd) return;
    const ticket = epoch;
    await observationTail;
    if (ticket !== epoch) return;
    const state = await refresh(ctx);
    if (ticket !== epoch) return;
    await settleDeclined(state, ctx);
    if (ticket !== epoch) return;
    const rows = obligationsOf(state, ctx), gaps = rows.map(row => row.line);
    tellUnavailable(state, ctx);
    const messages = event.messages.filter((m: any) => m.customType !== 'creative-verification-context');
    // The obligation is said when it arises and again when its state changes (part met, edited after its evidence), not on every request.
    const said = rows.map(row => `${row.id}|${row.state}`).sort().join('\n');
    if (!gaps.length || state.said === said) {
      if (!gaps.length) state.said = undefined;
      return messages.length !== event.messages.length ? { messages } : undefined;
    }
    state.said = said;
    const content = `[UI verification on the current revision]\n${gaps.join('\n')}\nUse current captures; fix actual defects. Do not repeat unchanged checks or substitute source analysis for pixels. If a required route is unavailable, disclose the specific limit.`;
    // Said through the context hook, it is not in the transcript: the session log keeps one record per distinct text.
    const digest = createHash('sha256').update(content).digest('hex');
    if (!(state.heard ??= new Set()).has(digest)) {
      state.heard.add(digest);
      try { sessionObservability()[Symbol.for('yunus-pi.health.v1')]?.('notice', { type: 'creative-verification-context', chars: content.length, shown: false }); } catch { /* the log is optional */ }
    }
    return { messages: anchor(messages, { role: 'custom', customType: 'creative-verification-context', content, display: false }, state.evidence.stamp()) };
  });
  pi.on?.('tool_call', async (event: any, ctx: any) => {
    if (!automatic() || !ctx?.cwd || typeof event.toolCallId !== 'string') return;
    const ticket = epoch;
    await observationTail;
    if (ticket !== epoch) return;
    calls.set(event.toolCallId, { tool: event.toolName, input: event.input ?? {}, session: ctx.sessionManager, epoch });
    while (calls.size > 128) calls.delete(calls.keys().next().value!);
  });
  pi.on?.('tool_result', async (event: any, ctx: any) => {
    const call = calls.get(event.toolCallId);
    if (!call || call.tool !== event.toolName || call.session !== ctx?.sessionManager || call.epoch !== epoch) return;
    calls.delete(event.toolCallId);
    const committed = event.details?.fileMutation?.resolved;
    let state;
    if ((!event.isError || committed) && ['write', 'edit'].includes(event.toolName) && typeof (committed ?? call.input.path) === 'string') state = await observePaths([committed ?? call.input.path], ctx);
    if (call.epoch !== epoch) return;
    state ??= await refresh(ctx);
    if (event.isError || call.epoch !== epoch) return;
    // A film's direction is reviewed against its delivered frames with video_qa
    // record. visual_review's page rubric rejects raster media, so requiring it
    // held finished videos open through repeated failing review calls.
    if (event.toolName === 'video_qa' && call.input.action === 'record') state.mediaReviewed = true;
    if (event.toolName === 'image_understand' && event.details?.observations && event.details?.provider && !event.details?.truncated) {
      for (const image of event.details.images ?? []) if (typeof image.hash === 'string' && !image.region) state.evidence.vision(image.hash);
    }
    if (event.toolName === 'read' && ctx.model?.input?.includes('image') && event.content?.some((part: any) => part.type === 'image')) {
      try { state.evidence.vision((await hashFile(call.input.path, ctx.cwd, { maxBytes: 20 * 1024 * 1024 })).hash); } catch { /* unmatched pixels cannot certify a run */ }
    }
    // What the browser answered a workspace page with is what that page depends on, whichever reply reports it.
    if (event.toolName === 'browser_session' && event.details && 'localFiles' in event.details)
      await recordLoaded(state, event.details.localFiles, undefined, typeof event.details.localFilesSince === 'number' ? event.details.localFilesSince : Infinity);
    if (event.toolName === 'browser_session' && event.details?.ok === true && typeof event.details.url === 'string') {
      const kind = (step: any) => step?.action === 'press' && ['Tab', 'Shift+Tab', 'Enter', 'Space', 'Escape'].includes(step.key) ? 'keyboard' : String(step?.action ?? '');
      // A batch is its steps: a key press or a matching verify inside one counts as it does alone.
      const steps: Array<{ action: string; url?: unknown; passed: boolean }> = call.input.action === 'batch' && Array.isArray(call.input.steps)
        ? call.input.steps.map((step: any, index: number) => ({ action: kind(step), url: step?.url, passed: kind(step) !== 'verify' || event.details.batch?.stepResults?.some((row: any) => row.step === index + 1 && row.matches === true) === true }))
        : [{ action: kind(call.input), url: call.input.url, passed: kind(call.input) !== 'verify' || event.details.verification?.matches === true }];
      const handle = JSON.stringify([event.details.session, event.details.tab]);
      const rows: any[] = Array.isArray(event.details.batch?.stepResults) ? event.details.batch.stepResults : [];
      steps.forEach((step, index) => {
        if (typeof event.details.session === 'string' && ['open', 'new_tab', 'navigate', 'reload'].includes(step.action)) {
          const source = typeof step.url === 'string' ? sourceKey(step.url, ctx.cwd) : state.browserOrigins.get(handle)?.source;
          if (source) state.browserOrigins.set(handle, { source, stamp: state.evidence.stamp() });
          while (state.browserOrigins.size > 8) state.browserOrigins.delete(state.browserOrigins.keys().next().value!);
        }
        if (!step.passed) return;
        // A batch step counts for the page it ran on, which a link or a navigate inside the batch may since have left.
        const ranOn = call.input.action === 'batch' ? rows.find(row => row.step === index + 1)?.page : event.details.pageIdentity;
        if (call.input.action !== 'batch' || typeof ranOn === 'string') state.evidence.interaction(event.details.url, step.action, ranOn);
        const origin = state.browserOrigins.get(handle);
        if (origin?.stamp === state.evidence.stamp() && typeof event.details.pageIdentity === 'string') state.evidence.interaction(origin.source, step.action);
      });
      if (call.input.action === 'close') state.browserOrigins.delete(handle);
    }
  });
  // The shared bus deliberately emits without awaiting listeners. Retain this
  // owner's bounded observation work so shell/bulk writes cannot race a model
  // context or the completion gate. Do not change the bus or run another scan.
  const observeEvent = (event: any, workspace: boolean) => {
    if (!automatic() || !event.ctx?.cwd || event.ctx.sessionManager !== active?.sessionManager) return;
    const ticket = epoch, ctx = { ...event.ctx, [owner]: epoch };
    const job = observationTail.then(async () => {
      if (ticket !== epoch) return;
      if (workspace) sessionOf(ctx).state.evidence.workspace(`${event.revision}:${event.tree ?? 'unknown'}:${event.complete === true}`);
      await observePaths(event.paths ?? [], ctx, { fromWorkspaceScan: workspace });
    });
    observationTail = job.catch(() => {});
    return job;
  };
  pi.events?.on?.('project-source-observed', (event: any) => observeEvent(event, true));
  pi.on?.('agent_settled', async (_event: any, ctx: any) => {
    if (!automatic() || !ctx?.cwd || isSessionStopped(ctx) || resumesElsewhere(ctx.sessionManager) || ctx.hasPendingMessages?.()) return;
    const ticket = epoch;
    await observationTail;
    if (ticket !== epoch) return;
    const state = await refresh(ctx);
    if (ticket !== epoch || isSessionStopped(ctx)) return;
    await settleDeclined(state, ctx);
    if (ticket !== epoch) return;
    const gaps = obligationsOf(state, ctx).map(row => row.line);
    if (!gaps.length || state.followups >= 2) return;
    state.followups++;
    await pi.sendMessage?.({ customType: 'creative-verification-followup', content: `Complete current UI/SVG verification (${state.followups}/2 bounded follow-ups):\n${gaps.join('\n')}\nRepair demonstrated defects; retain current evidence. If vision, browser or serving access is unavailable, report the exact gap and stop retrying unchanged failures.`, display: false }, { deliverAs: 'followUp', triggerTurn: true });
  });

  function register(name: string, description: string, parameters: any, handler: (params: any, ctx: any, signal: AbortSignal) => Promise<{ result: any; pixels?: string }>, deadlineMs: number) {
    pi.registerTool({
      name, label: name.replaceAll("_", " "), description, parameters,
      async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: any, ctx: any) {
        const deadline = AbortSignal.timeout(deadlineMs);
        const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const cwd = ctx?.cwd || process.cwd();
        // The browser shows a workspace page under its workspace-origin URL; here that names the same file.
        if (typeof params?.source === 'string') params = { ...params, source: workspacePagePath(params.source) ?? params.source };
        sessionOf({ ...ctx, cwd });
        const ticket = epoch;
        await observationTail;
        assertOwner({ [owner]: ticket });
        const { result, pixels } = await handler(params, { ...ctx, cwd, [owner]: ticket }, bounded);
        bounded.throwIfAborted();
        if (ticket !== epoch) throw Error('Creative tool session changed; the late result cannot approve another session.');
        const content: any[] = [];
        if (pixels) {
          const image = await maybePixels(pixels, cwd, ctx);
          assertOwner({ [owner]: ticket });
          if (image) {
            content.push(image);
            const state = sessionOf(ctx).state;
            const hash = (await hashFile(pixels, cwd, { maxBytes: 20 * 1024 * 1024 })).hash;
            assertOwner({ [owner]: ticket });
            state.evidence.vision(hash);
          }
          else result.pixels = `${pixels} (open with read/vision: this model was not served pixels inline)`;
        }
        const textResult = params.detail === true ? result : onceStanding(compactQAResult(name, result), standing);
        content.unshift({ type: 'text', text: JSON.stringify(textResult) });
        return { content, details: result };
      },
    });
  }

  // ── creative_direct ──
  register("creative_direct",
    "The task's structured creative direction: intent, ambition (restrained, balanced or immersive), the one signature element, focal hierarchy, visual bounds, avoid-list, motion and audio character, references. The taste agent (subagent agent:\"taste\", direction mode) decides it and it is applied here automatically; set by the main model is refused unless the taste agent is unavailable. get reads session then project; brief renders the compact context block; status summarizes; clear removes. Parent owns mutation; children stay read-only.",
    Type.Object({
      action: choices(["set", "get", "brief", "status", "clear"]),
      scope: Type.Optional(choices(["session", "project"])),
      // The shape is spelled out because the object itself is open: a guessed shape cost a refused first call, and keys outside it are dropped.
      direction: Type.Optional(Type.Object({}, { additionalProperties: true, description: 'set: { name, intent: ["serious", "editorial"], hierarchy: { primary: "the one focal element", secondary, tertiary }, avoid: ["…"], ambition: "restrained" | "balanced" | "immersive", signature, visual: { density, geometry, depth, texture, illustration }, motion: { character, intensity, duration, continuous }, audio: { character, music, uiSfx }, references: ["…"] }. intent and hierarchy.primary are required; other keys are not kept.' } as any)),
    }),
    async (params, ctx) => {
      const { state } = sessionOf(ctx);
      const cwd = ctx.cwd as string;
      const scope = params.scope ?? "session";
      if (params.action === "set") {
        if (isChild()) throw new Error("creative_direct set is parent-only; children read the direction with get/brief.");
        const withoutTaste = sharedTasteLedger().unavailable();
        if (withoutTaste === undefined) throw new Error(TASTE_DIRECTION_REFUSAL);
        // The taste agent cannot decide: the main model's direction stands and says so. Its own `taste` and `note` keys are not kept.
        const { taste: _taste, note: _note, ...stated } = normalizeDirection(params.direction);
        const direction: CreativeDirection = { ...stated, note: `set without the taste agent: ${withoutTaste}`.replace(/\s+/g, " ").trim().slice(0, 240) };
        state.evidence.direction(JSON.stringify(direction));
        if (scope === "project") {
          const file = await writeProjectDirection(cwd, direction);
          state.direction = direction;
          try { pi.appendEntry?.("creative-direction-v1", { scope: "project", file, summary: directionSummary(direction) }); } catch { /* entries are optional */ }
          return { result: { scope: "project", file, summary: directionSummary(direction), brief: renderDirectionBrief(direction) } };
        }
        state.direction = direction;
        try { pi.appendEntry?.("creative-direction-v1", { scope: "session", summary: directionSummary(direction) }); } catch { /* entries are optional */ }
        return { result: { scope: "session", summary: directionSummary(direction), brief: renderDirectionBrief(direction) } };
      }
      if (params.action === "get" || params.action === "brief") {
        const direction = scope === "project" ? await readProjectDirection(cwd) : state.direction ?? await readProjectDirection(cwd);
        if (!direction) throw new Error("No creative direction is set. Run subagent agent:\"taste\" in direction mode (its direction is applied here) before building or reviewing.");
        if (params.action === "brief") return { result: { scope: state.direction ? "session" : "project", brief: renderDirectionBrief(direction) } };
        return { result: { scope: state.direction ? "session" : "project", direction } };
      }
      if (params.action === "status") {
        const project = await readProjectDirection(cwd);
        return { result: { session: state.direction ? { summary: directionSummary(state.direction), updatedAt: state.direction.updatedAt } : null, project: project ? { summary: directionSummary(project), updatedAt: project.updatedAt } : null, receipts: state.receipts.length, openBlockingRuns: [...state.blockingRuns.values()] } };
      }
      if (isChild()) throw new Error("creative_direct clear is parent-only.");
      if (scope === "project") await fs.rm(await projectDirectionFile(cwd), { force: true });
      else { delete state.direction; state.evidence.direction('null'); }
      return { result: { cleared: scope } };
    }, 30_000);

  // ── visual_review ──
  register("visual_review",
    "Review rendered output. run needs source (HTML/SVG path or URL); returns runId, rubric sections, defects, needsVision gaps; measurements in report. record needs runId and a verdict for each measured section (accessibility, spacing, responsive, svg). The taste agent judges typography, composition, slop, hierarchy, distinctiveness, direction: omit them; they never approve or block here. Visual judgments need delivered pixels or image_understand evidence. Repair measured FAILs or give specific dismissals. UNKNOWN and stale evidence keep completion open. status shows gaps. detail:true inlines measurements.",
    Type.Object({
      action: choices(["run", "record", "status"]),
      source: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
      width: Type.Optional(Type.Integer({ minimum: 200, maximum: 2048 })),
      height: Type.Optional(Type.Integer({ minimum: 200, maximum: 2048 })),
      colorScheme: Type.Optional(choices(["light", "dark"])),
      entrypoint: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: 'Workspace UI entry file represented by this served URL; binds compiled/served captures to changed HTML when source is a URL' })),
      runId: Type.Optional(Type.String({ maxLength: 64 })),
      detail: Type.Optional(Type.Boolean({ description: 'Include full saved design measurements inline (default false); all rubric sections, defects and coverage remain in the compact reply' })),
      dismissals: Type.Optional(Type.Array(Type.Object({ id: Type.String({ maxLength: 64 }), reason: Type.String({ minLength: 20, maxLength: 600 }) }), { maxItems: 16 })),
      // The owner keeps the first 300 characters of an evidence line; refusing a longer one here only cost a retry turn.
      verdict: Type.Optional(Type.Array(Type.Object({ id: Type.String({ maxLength: 64 }), verdict: Type.String({ maxLength: 16 }), evidence: Type.Array(Type.String({ maxLength: 4000 })) }), { minItems: 1, maxItems: 16, description: "record: one entry per rubric section from run; an evidence line is kept to 300 characters" })),
      note: Type.Optional(Type.String({ maxLength: 1000 })),
    }),
    async (params, ctx, signal) => {
      const state = await refresh(ctx);
      const cwd = ctx.cwd as string;
      if (params.action === "run") {
        if (typeof params.source !== "string" || !params.source) throw new Error("visual_review run needs a source (local HTML/SVG path or http(s) URL)");
        const direction = state.direction ?? await readProjectDirection(cwd);
        state.evidence.direction(JSON.stringify(direction ?? null));
        const surface = params.entrypoint ? (await hashFile(params.entrypoint, cwd)).file : undefined;
        assertOwner(ctx);
        const stamp = state.evidence.stamp();
        const responsive = state.evidence.responsive(surface ?? (state.evidence.changed().some(row => row.file === sourceKey(params.source, cwd)) ? sourceKey(params.source, cwd) : 'application'));
        const began = Date.now();
        const run = await visualReviewRun({ source: params.source, width: params.width, height: params.height, colorScheme: params.colorScheme, direction, responsive }, cwd, signal, capture);
        await refresh(ctx);
        state.evidence.run({ ...run, originalSource: run.source, source: sourceKey(run.source, cwd), surface } as any, (await hashFile(run.file, cwd, { maxBytes: 20 * 1024 * 1024 })).hash, false, stamp);
        await recordLoaded(state, run.loaded, run.source, began);
        return { result: run, pixels: run.file };
      }
      if (params.action === "record") {
        const recordedSource = params.source ?? state.evidence.sourceForRun(params.runId);
        if (typeof recordedSource !== "string" || !recordedSource) throw new Error("Record needs runId from a matching visual_review run in this session.");
        const source = sourceKey(recordedSource, cwd);
        const revision = await sourceRevision(recordedSource, cwd);
        const verdict = state.evidence.record({ runId: params.runId, source, revision, verdict: params.verdict, dismissals: params.dismissals });
        const receipt: VisualReceipt = {
          source, revision, at: Date.now(),
          sections: verdict.sections, blocking: verdict.blocking, improvements: verdict.improvements,
          ...(typeof params.note === "string" && params.note ? { note: params.note.slice(0, 1000) } : {}),
        };
        state.receipts = [...state.receipts, receipt].slice(-24);
        try { pi.appendEntry?.("creative-qa-v1", { action: "visual-record", source: receipt.source, revision: receipt.revision, blocking: receipt.blocking }); } catch { /* entries are optional */ }
        return { result: {
          recorded: { source: receipt.source, revision: receipt.revision, blocking: receipt.blocking, improvements: receipt.improvements },
          gate: receipt.blocking ? "blocking verdicts hold completion until a clean re-review lands" : "no blocking verdict on this revision",
          taste: `${[...TASTE_SECTIONS].join(", ")} are judged by the taste agent (subagent agent:"taste", verdict mode); they are not part of this record and never approve or block it.${verdict.taste.length ? ` Not kept from your verdict: ${verdict.taste.join(", ")}.` : ""}`,
        } };
      }
      return { result: { receipts: state.receipts.slice(-12), revision: state.evidence.stamp(), gaps: state.evidence.gaps() } };
    }, 300_000);

  // ── ui_explore ──
  register("ui_explore",
    "Render a responsive device/state matrix: defaults to narrow 320px, mobile 390px, tablet and desktop. Optional devices add touch/DPR profiles; breakpoints probe b-1/b/b+1 widths. Default, dark, reduced-motion and full-page states share 12 captures, requested widths before variants, with every omission disclosed. Returns a contact sheet, per-cell DOM facts, defects, device behavior, errors and coverage. Full typography/spacing measurements are saved in report; detail:true includes them inline. Inspect the contact sheet; keyboard, menus and loading/error tasks require browser_session.",
    Type.Object({
      source: Type.String({ minLength: 1, maxLength: 4096 }),
      entrypoint: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: 'Workspace UI entry file represented by the served URL' })),
      viewports: Type.Optional(Type.Array(choices(["narrow", "mobile", "tablet", "desktop"]), { minItems: 1, maxItems: 4 })),
      states: Type.Optional(Type.Array(choices(["default", "dark", "reduced-motion", "full"]), { minItems: 1, maxItems: 4 })),
      widths: Type.Optional(Type.Array(Type.Integer({ minimum: 200, maximum: 2048 }), { minItems: 1, maxItems: 4 })),
      devices: Type.Optional(Type.Array(choices(["phone-portrait","phone-landscape","tablet-portrait","desktop"]),{minItems:1,maxItems:4})),
      breakpoints: Type.Optional(Type.Array(Type.Integer({minimum:201,maximum:2047}),{minItems:1,maxItems:4,description:'CSS breakpoints; capture the immediate width on either side as well as the breakpoint'})),
      outputDir: Type.Optional(localPath),
      detail: Type.Optional(Type.Boolean({ description: 'Include full saved design measurements inline (default false)' })),
    }),
    async (params, ctx, signal) => {
      const state = await refresh(ctx);
      const direction = state.direction ?? await readProjectDirection(ctx.cwd);
      state.evidence.direction(JSON.stringify(direction ?? null));
      const surface = params.entrypoint ? (await hashFile(params.entrypoint, ctx.cwd)).file : sourceKey(params.source, ctx.cwd);
      assertOwner(ctx);
      const stamp = state.evidence.stamp();
      const began = Date.now();
      const result = await uiExploreRun(params, ctx.cwd as string, signal, capture);
      await refresh(ctx);
      const hash = result.preview ? (await hashFile(result.preview, ctx.cwd, { maxBytes: 20 * 1024 * 1024 })).hash : '';
      state.evidence.matrix(surface, result, stamp, hash);
      await recordLoaded(state, result.loaded, params.source, began);
      return { result, pixels: result.preview };
    }, 600_000);

  // ── svg_inspect ──
  register("svg_inspect",
    "Measure SVG engineering: viewBox, bounds, stroke language, fills, defs (gradients, filters incl. default regions, masks, clipPaths), id collisions, unresolved fragment refs, transform stacks, accessibility, path complexity and optical center/padding/mass proxies. paths (2..24 files) adds set-consistency review flagging the sibling that drifted (stroke, corners, mass, center, padding, canvas). action review gives each file a score and verdict with fixes (clipped art, missing viewBox, hard-coded colour where currentColor belongs, node bloat, primitives drawn as paths, embedded rasters, live text, active content, size potential); optimize:true also writes a lossless cleaned copy to a fresh git-ignored folder after verifying shapes and bounds are unchanged (originals untouched). matrix rasterizes representative sizes with ink-coverage proxies for legibility judgment. Bounds apply translate, scale, rotation, skew and matrix transforms; sampled curves and unsupported paint retain explicit approximation limits. Runs automatically on saved .svg files.",
    Type.Object({
      action: Type.Optional(choices(["inspect", "review", "matrix"])),
      path: Type.Optional(localPath),
      paths: Type.Optional(Type.Array(localPath, { minItems: 1, maxItems: 24 })),
      sizes: Type.Optional(Type.Array(Type.Integer({ minimum: 8, maximum: 1024 }), { minItems: 1, maxItems: 6 })),
      kind: Type.Optional(choices(["icon", "logo", "illustration"], "review: override the inferred kind")),
      optimize: Type.Optional(Type.Boolean({ description: "review: write verified lossless copies" })),
      precision: Type.Optional(Type.Integer({ minimum: 0, maximum: 6, description: "review optimize: path decimals kept (default 3)" })),
      outputDir: Type.Optional(localPath),
    }),
    async (params, ctx, signal) => {
      const { state } = sessionOf(ctx);
      if (params.action === "review") {
        await refresh(ctx);
        const report = await svgReviewRun(params, ctx.cwd as string);
        for (const review of report.reviews) state.evidence.geometry(review.file, review.findings.filter(f => f.severity === 'high').length);
        return { result: report };
      }
      if (params.action === "matrix") {
        if (typeof params.path !== "string" || !params.path) throw new Error("svg_inspect matrix needs path");
        return { result: await svgMatrixRun({ path: params.path, sizes: params.sizes }, ctx.cwd as string, signal, capture) };
      }
      const report = await svgInspectRun({ path: params.path, paths: params.paths }, ctx.cwd as string);
      for (const m of (report.measures as any[])) {
        const key = `svg:${m.file}`;
        if (m.activeContent?.length || m.unresolvedRefs?.length || m.idCollisions?.length) {
          state.blockingRuns.set(key, `svg: blocking geometry on ${m.file}: ${[...(m.activeContent ?? []), ...(m.unresolvedRefs ?? []).map((r: string) => `#${r}?`), ...(m.idCollisions ?? []).map((c: string) => `dup ${c}`)].slice(0, 3).join("; ")}`.slice(0, 280));
        } else state.blockingRuns.delete(key);
      }
      return { result: report };
    }, 300_000);

  // ── asset_register ──
  register("asset_register",
    "Record and reuse creative assets with provenance: role (hero-focal, editorial-support, diagram, texture, icon, illustration, background, product-shot, avatar), source kind, prompt, parent/variant chains, usage, license and description in workspace .pi/assets/registry.json. register validates inside-workspace files, hashes, header-sniffs dimensions and dedupes by content; search filters by role/kind/parent with lexical and palette-near matching; usage links an asset to its placement. inspect is read-only current-file evidence: local glTF/GLB resource containment and budgets, decoded mesh-local bounds/animation times, counts and required loaders; it does not render or approve art. sourceUrl/creator/licenseUrl preserve provenance. Generation tools register automatically.",
    Type.Object({
      action: choices(["register", "get", "search", "usage", "inspect"]),
      path: Type.Optional(localPath),
      id: Type.Optional(Type.String({ maxLength: 64 })),
      role: Type.Optional(choices(["hero-focal", "editorial-support", "diagram", "texture", "icon", "illustration", "background", "product-shot", "avatar", "generic"])),
      kind: Type.Optional(choices(["generated", "cropped", "traced", "authored", "plate", "captured"])),
      prompt: Type.Optional(Type.String({ maxLength: 2000 })),
      parent: Type.Optional(Type.String({ maxLength: 64 })),
      usage: Type.Optional(Type.Union([Type.String({ maxLength: 1024 }), Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 64 })])),
      license: Type.Optional(Type.String({ maxLength: 256 })),
      description: Type.Optional(Type.String({ maxLength: 500 })),
      query: Type.Optional(Type.String({ maxLength: 200 })),
      paletteNear: Type.Optional(Type.String({ pattern: "^#[0-9a-fA-F]{6}$", maxLength: 7 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
      sourceImage: Type.Optional(Type.String({ maxLength: 1024 })),
      sourceUrl: Type.Optional(Type.String({ maxLength: 1024 })), creator: Type.Optional(Type.String({ maxLength: 200 })), licenseUrl: Type.Optional(Type.String({ maxLength: 1024 })),
    }),
    async (params, ctx, signal) => {
      const cwd = ctx.cwd as string;
      if (params.action === "inspect") { if (typeof params.path !== "string") throw new Error("asset_register inspect needs path"); return { result: await inspectAsset({ path: params.path }, cwd, signal) }; }
      if (params.action === "register") {
        if (isChild()) throw new Error("asset_register register is parent-only; children stay read-only.");
        normalizeAssetInput(params);
        const { record, duplicateOf } = await registerAsset(params as any, cwd);
        return { result: duplicateOf ? { duplicateOf, record } : { record } };
      }
      if (params.action === "get") {
        const registry = await readRegistry(await fs.realpath(cwd));
        const record = registry.assets.find((a) => a.id === params.id);
        if (!record) throw new Error(`Asset "${params.id}" is not registered`);
        return { result: { record } };
      }
      if (params.action === "search") {
        const registry = await readRegistry(await fs.realpath(cwd));
        return { result: { assets: searchAssets(registry, params), total: registry.assets.length } };
      }
      if (isChild()) throw new Error("asset_register usage is parent-only; children stay read-only.");
      if (typeof params.id !== "string" || !params.id) throw new Error("asset_register usage needs id");
      const location = Array.isArray(params.usage) ? params.usage[0] : params.usage;
      if (typeof location !== "string" || !location) throw new Error("asset_register usage needs a usage location");
      return { result: { record: await recordAssetUsage(cwd, params.id, location) } };
    }, 120_000);

  // ── image_generate ──
  register("image_generate",
    "Generate or edit a raster image. Use it only when the user asks for an image, or for a texture or reference a build itself uses; never as a stand-in for rendered 3D, motion graphics or UI. /models Images sets an independent default. plan checks live capabilities and conservative pricing without generation. model:auto chooses a compatible fixed-price endpoint within maxCostUsd; no paid retry or model fallback. status lists the bundled OpenRouter image catalog; refresh:true discovers its current Images API models for transport:images. generate/edit accept an exact model overriding the environment for this call. edit supports path or 1..5 references, inputFidelity on supported models, and validated transparent PNG masks with openai-compatible. GPT Image requests omit unsupported legacy response_format/seed. Format/compression/transparency/quality are explicit. recover with path to a retained download.json downloads its saved URL without generation credentials or another generation request; original usage is retained. Outputs are decode-verified, registered and returned for review; no cheaper fallback or paid retry is selected automatically.",
    Type.Object({
      action: choices(["status", "brief", "plan", "generate", "edit", "recover"]),
      model: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Exact model id or openrouter/auto; /models Images supplies the default" })),
      maxCostUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 500, description: "Native OpenRouter preflight cap; automatic choice defaults to $0.25 for one image. Unknown token/megapixel costs cannot pass this cap." })),
      refresh: Type.Optional(Type.Boolean({ description: "status: fetch current OpenRouter Images API catalog" })),
      transport: Type.Optional(choices(["chat", "images"], "OpenRouter: existing chat-image route (default), or native Images API")),
      prompt: Type.Optional(Type.String({ maxLength: 4000 })),
      path: Type.Optional(localPath),
      references: Type.Optional(Type.Array(localPath, { minItems: 1, maxItems: 5 })),
      mask: Type.Optional(localPath),
      role: Type.Optional(choices(["hero-focal", "editorial-support", "diagram", "texture", "icon", "illustration", "background", "product-shot", "avatar", "generic"])),
      negative: Type.Optional(strList(16, 200)),
      aspect: Type.Optional(choices(["square", "landscape", "portrait"])),
      aspectRatio: Type.Optional(Type.String({ pattern: "^(auto|[1-9][0-9]?:[1-9][0-9]?)$", description: "OpenRouter ratio, e.g.16:9; use size or aspectRatio" })), resolution: Type.Optional(choices(["512", "1K", "2K", "4K"], "OpenRouter resolution; must be supported by the chosen model")), size: Type.Optional(Type.String({ maxLength: 32 })),
      seed: Type.Optional(Type.Integer({ minimum: 0, maximum: 4294967295 })),
      transparent: Type.Optional(Type.Boolean()),
      quality: Type.Optional(Type.String({ maxLength: 32 })),
      format: Type.Optional(choices(["png", "jpeg", "webp"])),
      compression: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
      inputFidelity: Type.Optional(choices(["low", "high"])),
    }),
    async (params, ctx, signal) => {
      if (params.action === 'recover') { const run = await imageRecoverRun(params, ctx.cwd as string, signal); return { result: run, pixels: run.file }; }
      params = selectedMediaParams(params, 'image', ctx.mediaModels);
      const selectedBackend = params.mediaProvider;
      const imageBaseEnv = { ...process.env, ...(selectedBackend ? { PI_IMAGE_BACKEND: selectedBackend } : {}), ...(params.model ? { PI_IMAGE_MODEL: params.model } : {}) };
      if (selectedBackend && selectedBackend !== process.env.PI_IMAGE_BACKEND) {
        delete imageBaseEnv.PI_IMAGE_API_URL; delete imageBaseEnv.PI_IMAGE_API_KEY;
      }
      if (selectedBackend === 'openrouter' && params.model === 'auto' && params.maxCostUsd === undefined) params.maxCostUsd = .25;
      const ownerManager = ctx.sessionManager;
      const ownerSession = ownerManager?.getSessionId?.();
      const backendName = imageBaseEnv.PI_IMAGE_BACKEND?.trim().toLowerCase();
      const providerKey = params.action !== "brief" && (!backendName || backendName === "openrouter") && !imageBaseEnv.PI_IMAGE_API_KEY && !process.env.OPENROUTER_API_KEY
        ? await ctx.modelRegistry?.getApiKeyForProvider?.("openrouter") : undefined;
      signal.throwIfAborted();
      if (params.action === "status") return { result: await imageBackendStatus(imageBaseEnv, !!providerKey, { refresh: params.refresh, key: imageBaseEnv.PI_IMAGE_API_KEY ?? process.env.OPENROUTER_API_KEY ?? providerKey, signal }) };
      const { state } = sessionOf(ctx);
      const direction = state.direction ?? (await readProjectDirection(ctx.cwd as string).catch(() => undefined));
      if (params.action === "brief") return { result: buildGenerationBrief(direction, params) };
      if (params.action === 'plan') return { result: await planImageModel({ ...params, model: params.model ?? imageBaseEnv.PI_IMAGE_MODEL ?? 'auto' }, signal) };
      const imageEnv = imageBackendEnvironment(imageBaseEnv, !!providerKey, params.model);
      assertOwner(ctx);
      // The charged request can outlive the creative tool's session context.
      const appendUsage = typeof pi.bindAuxiliaryUsage === "function" ? pi.bindAuxiliaryUsage() : undefined;
      let usageModel = imageEnv.PI_IMAGE_MODEL;
      const usageId = randomUUID();
      const runtime = { providerKey, onModel: (model: string) => { usageModel = model; }, onUsage: (usage: unknown, status: string) => {
        const receipt = { id: usageId, owner: "image-generate", provider: imageEnv.PI_IMAGE_BACKEND === "openrouter" ? "openrouter" : "openai-compatible", model: usageModel?.trim().slice(0, 128), status, ...(usage === undefined ? {} : { usage }) };
        try {
          if (appendUsage) appendUsage(receipt);
          else if (ownerSession && ctx.sessionManager === ownerManager && ownerManager.getSessionId?.() === ownerSession) {
            pi.appendEntry?.("auxiliary-model-usage-v1", receipt);
          }
        } catch { /* accounting must not discard generated pixels */ }
      } };
      if (params.action === "generate") {
        const run = await imageGenerateRun(params, ctx.cwd as string, signal, direction, imageEnv, runtime);
        return { result: run, pixels: run.file };
      }
      const run = await imageEditRun(params as any, ctx.cwd as string, signal, direction, imageEnv, runtime);
      return { result: run, pixels: run.file };
    }, 300_000);
}
