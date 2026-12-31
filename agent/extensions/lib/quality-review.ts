import { qualityReviewOutput } from './assurance-output.ts';
import { sessionObservability } from './session-observability.ts';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { isProjectReviewSource, statFingerprint } from '../../scripts/workspace-facts.mjs';
import { canonicalPath, containsPath, realRoot } from './path-safety.ts';
import { registerContinuationSource, resumesElsewhere } from './continuation-notice.ts';
import { isSessionStopped } from './session-stop.ts';
import { createSnapshotWriter } from './snapshot-writer.ts';
import { authoredReviewSnippets, authoredReviewSignals } from './authored-review.ts';
import { UI_DESIGN_POLICY, UI_POLICY_KEYS } from './slop-guidance-signals.ts';
import { sharedTasteLedger } from './taste-ledger.ts';
import { REVIEW_LIMITS } from '../pi-subagents/src/runs/shared/automatic-budgets.ts';
import { normalizeReviewPath, parseReviewReport, type ReviewReport } from '../pi-subagents/src/shared/quality-review-report.ts';
export { parseReviewReport } from '../pi-subagents/src/shared/quality-review-report.ts';
export type { ReviewReport } from '../pi-subagents/src/shared/quality-review-report.ts';
import { noteQualityReviewCompleted, registerSharedQualityReview } from './quality-review-owner.ts';
import { consolidateFindings, type ConsolidatedGroup, type JudgeFn } from './micro-intelligence/review.ts';
import { isTrivialChangeRequest } from './review-coordinator.ts';
import { createInterventionSession } from './intervention-session.ts';
import { reviewRoundIntent } from './intervention-intents.ts';
import { registerShadowSource } from './intervention-registry.ts';
import { choices, clipRationale, RATIONALE_INTAKE } from "./tool-schema.ts";
import { classifyExecution, currentExecutionProfile } from './adaptive-execution.ts';
export { REVIEW_LIMITS };
export { settleSharedQualityReview } from './quality-review-owner.ts';

// Services retain their existing process/graph owners. This checkpoint never
// launches a process, picks a provider, executes project code or owns a database.
export const QUALITY_REVIEW_RUNNER = Symbol.for('yunus-pi.quality-review-runner.v1');
export const QUALITY_PROJECT_CONTEXT = Symbol.for('yunus-pi.quality-project-context.v1');
const ENTRY = 'quality-review-v1';
const EVIDENCE_CHANGED = 'Outcome evidence changed after review began; the retained report cannot approve the current artifacts.';
// Settled events deferred to a stuck agent-actionable test need before the
// automatic review runs anyway. Reviewers receive the test snapshot, so the
// unresolved need rides along instead of starving review forever.
const TESTS_WAIT_SETTLED = 3;
const brief = (text: string) => text.length <= 6000 ? text : `${text.slice(0,3000)}\n[Middle omitted from bounded review brief; parent retains full instructions.]\n${text.slice(-2800)}`;
// A tidy change that leaves the requested problem in place is the costliest
// review miss: it reads as finished while delivering the old outcome.
const GOAL_FIDELITY = ' Goal fidelity first: compare the delivered behavior with the user request in the task. If the stated problem persists, or the change only adjusts incidental details around it, report changes with a blocking finding naming the unmet part of the request.';
/** Interface behaviour and accessibility are measured facts, not taste: the correctness reviewer checks them whenever interface files changed. */
const UI_BEHAVIOUR = ' Interface files changed, so also check behaviour and accessibility on the real application, never from source alone: every control reachable and operable by keyboard with a visible focus indicator and focus kept or restored after dialogs and route changes; hover, focus, empty, error, loading and disabled states present and truthful; contrast and readable text size as measured values against the WCAG minimums; prefers-reduced-motion honored; nothing shifting or resizing on hover, focus or click. Block a demonstrated failure of these with a blocking finding naming the file and the failing state. Appearance, type, color and composition belong to the taste agent: do not judge them.';
const RUBRICS: Record<string, string> = {
  correctness: 'ENG1. Check ownership, duplicate policy, unnecessary layers and project documentation against the changed contract. Trace the changed behavior, actual source owner, affected callers and failure/cancellation paths. Check compatibility and meaningful tests: a test that cannot fail (tautological or empty assertion, no assertion, a skip that hides a failing check, an assertion on a mock\'s own return value) is missing coverage, not coverage. Identify a concrete counterexample; do not request speculative refactors.' + GOAL_FIDELITY,
  security: 'Trace input to authorization, escaping, secret handling and data/storage boundaries. Check denied cases and migration compatibility when applicable. A filename or pattern alone is not a vulnerability.',
  interface: 'UI1–UI4. Check real task completion, native controls and responsive layout; keyboard, focus, states, contrast and motion preferences are checked by the correctness reviewer. Review blinking live-status pills, glowing/pulsing dots, eyebrow pills above headings, invented status labels (BETA/NEW/LIVE/AI ACTIVE without backing state), work-thought narration leaked into copy, competing font roles, tiny tracked labels, effect clusters, redundant cards, fixed-coordinate content, pill clusters, hype badges, gradient text, glass panels, oversized display type, emoji chrome, fake terminal output, missing image alt, unnamed controls and skipped heading levels against the project design system and user preferences. Default to quiet truthful status text. Source cues and learned similarity only select inspection targets: require captured pixels from the actual application for appearance and actual interaction evidence for behavior, including native desktop/game windows. Offscreen renders, internal autoplay assertions, image headers and process exit zero do not prove the displayed application works. Check the normal launch path, displayed content and real input through a representative task. A failed capture is an unresolved gap; do not blame the display server without an independent probe. When outcome evidence paths are supplied, inspect them before judging; appearance and behavior claims require that evidence, never source inference. Hold website work to the anti-slop checklist (docs/ANTI-SLOP-CHECKLIST.md: core principle, agent decision test, final rule): every element must earn its place for this reader, and simulated state, invented proof, unrequested AI chrome and scope-creeping additions fail the decision test. Block demonstrated broken behavior or unmet explicit requirements. Do not certify appearance from source or repeat redesign rounds for optional polish.' + GOAL_FIDELITY,
  content: 'TXT1–TXT3. Inspect the delivered copy and export metadata for drafting notes. Preserve material uncertainty. Check audience, clarity, specific supported claims, links and calls to action; tone and voice belong to the taste agent. For public web content also check titles, headings, canonical/indexing, structured data and crawlability where relevant. Do not invent marketing facts or demand SEO for internal documentation. For promotional or public-facing copy, require specific supported claims over buzzword stacks, invented metrics and AI-provenance clutter (anti-slop checklist docs/ANTI-SLOP-CHECKLIST.md). Placeholder copy or placeholder image hosts left in shipped content (lorem ipsum, John Doe, placehold/picsum URLs) is an unfinished deliverable unless a mockup was requested.' + GOAL_FIDELITY,
  runtime: 'Check language/runtime contracts (JavaScript, PHP, Python or other touched stack), browser compatibility, resource lifetimes and WebAssembly memory/ABI/fallback behavior where relevant. Require measurements for performance claims.',
  delivery: 'Check the actual target and release configuration, backwards compatibility, environment boundaries and rollback. Distinguish local, staged and observed production behavior; never deploy or access production just to review.',
};
/** Reader-facing wording for each review status; the agent receives its own guidance from `advice`. */
const QUALITY_BRIEF: Record<string, string> = {
  awaiting_assessment: 'reviewers finished, not yet accepted',
  reviewing: 'review still running',
  pending: 'review not yet run on the latest changes',
  unavailable: 'no independent reviewer returned',
  budget_exhausted: 'review rounds used without acceptance',
};
export function reviewAspects(files: string[], task = '', history: any[] = [], patterns: Array<{key?: string}> = []) {
  const names = files.join('\n'), prose = task.slice(0, 6000);
  const selected = new Set<string>();
  const codeFile = files.some(f => /\.(?:[cm]?[jt]sx?|py|php|go|rs|java|c|cc|cpp|cs|sh|sql|ya?ml|toml|json|vue|svelte)$/i.test(f));
  if (codeFile) selected.add('correctness');
  const signal = (...wanted: string[]): boolean => patterns.some(p => typeof p?.key === 'string' && wanted.includes(p.key));
  // Filenames miss semantics (auth logic in service.ts), so changed-content
  // signals promote aspects too. Prose-only cues stay gated on corroborating
  // file shape: "redesign the API" must not buy an interface review.
  const authProse = /\b(?:login|logout|sign-?in|sign-?up|signup|password|passkey|oauth|sso)\b/i.test(prose);
  if (/auth|permission|security|migration|schema|\.sql\b/i.test(names) || /\b(?:security|authentication|authorization)\b/i.test(prose) ||
    signal('quality-trust-boundary', 'quality-auth-content', 'quality-html-boundary', 'quality-data-change', 'audit-security') ||
    (authProse && codeFile)) selected.add('security');
  const uiFile = /\.(?:html?|css|scss|sass|less|tsx|jsx|vue|svelte)\b/i.test(names);
  const uiSignal = patterns.some(p => typeof p?.key === 'string' && p.key.startsWith('ui-'));
  if (uiFile || /\b(?:UI|GUI|interface|accessibility|responsive|desktop app|game|gameplay|windowed|pixel art)\b/i.test(prose)) selected.add('interface');
  // DOM-generating scripts (vanilla JS/TS builders) touch no UI-file
  // extension yet render interface. Their markup-shape cues promote the
  // interface aspect so rendered verification is demanded there too.
  if (uiSignal) selected.add('interface');
  if ((uiFile || uiSignal) && /\bredesign\b|\brestyle\b|styling|stylesheet|\btheme\b|dark mode|\blayout\b/i.test(prose)) selected.add('interface');
  // Behaviour and accessibility of changed interface files stay with a reviewer leg: the interface aspect is the taste agent's.
  if (uiFile || uiSignal) selected.add('correctness');
  // Captured verification logs are outcome evidence, not newly authored
  // copy. A *.log.txt check receipt must not buy a second content reviewer.
  // Preserve explicitly requested textual artifacts and ordinary prose files.
  const contentFiles = files.filter(file => {
    if (!/\.log(?:\.txt)?$/i.test(file)) return true;
    const base = path.basename(file);
    return prose.includes(file) || prose.includes(base)
      || /\b(?:write|create|produce|deliver|edit|improve)\b[^.!?\n]{0,80}\b(?:logs?|reports?|text(?:ual)? artifacts?)\b/i.test(prose);
  }).join('\n');
  if (/\.(?:mdx?|rst|txt|html?)\b/i.test(contentFiles) || /\b(?:SEO|marketing|copywriting|landing page)\b/i.test(prose)) selected.add('content');
  if (/\.(?:wasm|wat|c|cc|cpp|rs|py|php)\b/i.test(names) || /\b(?:performance|WebAssembly|memory leak)\b/i.test(prose) ||
    signal('quality-fanout', 'audit-runtime') ||
    (codeFile && /\b(?:deadlock|race condition|backpressure|latency|throughput|timeouts?|slow query|n\+1)\b/i.test(prose))) selected.add('runtime');
  if (/deploy|docker|containerfile|procfile|makefile|jenkinsfile|justfile|(?:^|\/)compose\.ya?ml\b|pipeline|terraform|\.tf\b|release|publish|artifact/i.test(names) || /\b(?:deploy|deployment|production|release)\b/i.test(prose)) selected.add('delivery');
  if (!selected.size && files.length) selected.add('correctness');
  // History sets attention order, never correctness standards or an extra round.
  const recent = history.slice(-20);
  const priority = (id: string) => (id === 'security' ? 100 : 0) + (id === 'correctness' ? 20 : id === 'interface' ? 15 : 0) +
    recent.filter(s => s.aspect === id && (s.outcome === 'changes' || s.hadChanges === true)).length * 3;
  return [...selected].sort((a,b) => priority(b)-priority(a)).map(id => ({ id, rubric: RUBRICS[id] + (id === 'correctness' && selected.has('interface') ? UI_BEHAVIOUR : '') + (id === 'interface' ? ` ${UI_DESIGN_POLICY} Address each supplied UI policy key explicitly in evidence or findings, citing its rendered/source context and any justified exception.` : '') }));
}

/** Best-effort review telemetry. Failures here never affect the lifecycle. */
function noteHealth(kind: string, data: Record<string, unknown>): void {
  try { sessionObservability()[Symbol.for('yunus-pi.health.v1')]?.(kind, data); } catch { /* telemetry is optional */ }
}

/** Parent-supplied outcome evidence (renders, logs, test output) so reviewers
 * judge behavior instead of inferring it from source. Validation is explicit:
 * a path must be a regular file inside the project, not merely a normalized
 * string. The legacy helper remains available for callers that only need the
 * syntax filter; the tool path uses validateReviewEvidence and reports every
 * rejected entry to the model. */
export function validReviewEvidence(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const entry of value.slice(0, 8)) {
		const file = normalizeReviewPath(entry);
		if (!file) continue;
		if (!out.includes(file)) out.push(file);
	}
	return out;
}

export function validateReviewEvidence(root: string, value: unknown): { paths: string[]; rejected: string[] } {
	const paths: string[] = [], rejected: string[] = [];
	if (value === undefined) return { paths, rejected };
	if (!Array.isArray(value)) return { paths, rejected: ["evidence must be an array"] };
	for (const entry of value.slice(0, 8)) {
		const display = typeof entry === "string" ? entry.slice(0, 256) : String(entry).slice(0, 256);
		const file = normalizeReviewPath(entry);
		if (!file) { rejected.push(`${display}: invalid relative path`); continue; }
		const absolute = path.resolve(root, file);
		const relative = path.relative(root, absolute);
		if (relative.startsWith("..") || path.isAbsolute(relative)) { rejected.push(`${display}: outside project root`); continue; }
		try {
			const stat = fs.lstatSync(absolute);
			if (!stat.isFile() || stat.isSymbolicLink()) { rejected.push(`${file}: not a regular project file`); continue; }
		} catch {
			rejected.push(`${file}: file does not exist`);
			continue;
		}
		try {
			const real = realRoot(absolute);
			if (!insideRoot(canonicalPath(root), real)) { rejected.push(`${file}: resolves outside project root`); continue; }
		} catch {
			rejected.push(`${file}: could not resolve file`);
			continue;
		}
		if (!paths.includes(file)) paths.push(file);
	}
	return { paths, rejected };
}

function insideRoot(root: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
/** Bound even a faulty service that fails to honor AbortSignal. Its late result
 * has no path back into checkpoint state; the native executor still owns kill. */
async function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void work.catch(() => {}); signal.throwIfAborted(); }
  let abort: () => void = () => {};
  try {
    return await Promise.race([work, new Promise<never>((_resolve,reject) => {
      abort = () => reject(signal.reason ?? Error('Review cancelled'));
      signal.addEventListener('abort',abort,{once:true});
    })]);
  } finally { signal.removeEventListener('abort',abort); }
}

/** Stat fingerprints change without any byte changing when a build rewrites
 * identical output, a tool touches a file, or an atomic replace keeps content.
 * Confirm a real content change before charging a review revision; oversized or
 * unreadable files stay stat-only and are treated as changed (conservative). */
const REVIEW_HASH_LIMIT = 1 << 20;
/** Discovered files one scan hashes before it returns; the rest are hashed in later event-loop turns. */
const REVIEW_HASH_NOW = 256;
function reviewContentHash(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > REVIEW_HASH_LIMIT) return undefined;
    return `${stat.size}:${createHash('sha1').update(fs.readFileSync(file)).digest('hex')}`;
  } catch { return undefined; }
}

function fileFingerprint(file: string): string | undefined {
  try { return statFingerprint(fs.lstatSync(file)); }
  catch { return undefined; }
}

function outcomeEvidenceKey(root: string, files: string[]): string {
  return createHash('sha256').update(JSON.stringify(files.slice().sort().map(file => {
    const full = path.join(root, file), hash = reviewContentHash(full);
    if (hash) return [file, hash];
    try { const stat = fs.statSync(full); return [file, stat.size, stat.mtimeMs, stat.ctimeMs]; }
    catch { return [file, 'unavailable']; }
  }))).digest('hex');
}

/** Reload reconciliation: every restored file must still hold the exact bytes
 * the persisted disposition and reports were earned on. Unhashable files
 * (oversized, unreadable, deleted) or entries from before hashes were
 * persisted fail closed to the conservative bump-and-drop path. */
function verifyReviewTree(root: string, changed: string[], persisted: unknown): Record<string, string> | undefined {
  if (!persisted || typeof persisted !== 'object') return undefined;
  const saved = persisted as Record<string, unknown>;
  const verified: Record<string, string> = {};
  for (const file of changed) {
    const old = saved[file];
    if (typeof old !== 'string') return undefined;
    const current = reviewContentHash(path.join(root, file));
    if (!current || current !== old) return undefined;
    verified[file] = current;
  }
  return verified;
}

export function createQualityReviewLifecycle(pi: any, options: { shadow?: boolean; refresh(ctx: any): Promise<void>; tests(): any; runner?: any; context?: any; dedup?: { ask?: JudgeFn }; revision?: { readonly current: number; advance(token: string): number; seed(value: number): void } } ) {
  let changeSequence = 0;
  let releaseShared = () => {}, disposeContinuationNotice = () => {};
  let root = '', baseline: Record<string,string> | undefined, revision = 0, changed: string[] = [], task = '', rounds = 0, followups = 0, refunded = 0;
  let reports: ReviewReport[] = [], reviewed = -1, disposition = '', reason = '', paused = true, active = true, generation = 0, busy: Promise<any> | undefined, controller: AbortController | undefined;
  let truncated = false, delivered = '', deliveryInFlight = '', noted = '', pauseReason = '', history: any[] = [], graph = 'Project graph unavailable; inspect source and label missing context.';
	let scopeOverflow = false, dispatchGap = '', reviewedEvidence = '', reviewedEvidencePaths: string[] = [], evidenceRejected: string[] = [];
  let scanning: Promise<void> | undefined, activity = 0, reviewUnavailable = false;
  let policyContext: any, explicitReview = false;
  let testsWaitSettled = 0, testsWaitNeed = '';
  const patterns = new Map<string, ReturnType<typeof authoredReviewSignals>>();
  let policyFindings: Array<{id:string; key:string; detail:string; file?:string}> = [];
  // Provenance-preserving duplicate groups over blocking findings from all
  // aspects. Exact full-text duplicates collapse locally; a bounded Jev
  // batch must confirm semantic matches before parent prose is compacted. A dismissal of a group's
  // representative covers its merged duplicates.
  let consolidation: { revision: number; groups: ConsolidatedGroup[] } | undefined;
  const refreshConsolidation = async (signal?: AbortSignal): Promise<void> => {
    const ticket = generation, rev = reviewed;
    try {
      const findings: Array<{ id: string; text: string; aspect: string; file?: string }> = [];
      for (const report of reports) for (const finding of report.findings) {
        if (finding.severity !== 'blocking') continue;
        findings.push({ id: finding.id, text: finding.detail, file: finding.file, aspect: report.aspect });
        if (findings.length >= 48) break;
      }
      if (findings.length < 2) { consolidation = undefined; return; }
      const aspectOf = new Map(findings.map((finding) => [finding.id, finding.aspect]));
      const result = await consolidateFindings(findings, {
        ask: options.dedup?.ask, maxJudgePairs: 12, signal,
        sourceOf: (id) => aspectOf.get(id),
      });
      if (ticket !== generation || rev !== reviewed || signal?.aborted) return;
      consolidation = { revision: reviewed, groups: result.groups };
      if (result.groups.length) noteHealth('review.consolidated', { count: result.groups.length, merged: result.groups.reduce((n, group) => n + group.merged.length, 0) });
    } catch { if (ticket === generation && rev === reviewed) consolidation = undefined; }
  };
  // File -> last confirmed content hash. Shared by the discovery pass and the
  // native receipt path so one real edit is charged exactly one revision.
  let hashes: Record<string, string> = {};
  let reviewedHashes: Record<string, string> = {};
  // File -> discovery fingerprint, for first-time hashes that wait for a later turn.
  const unhashed = new Map<string, string>();
  let hashing = false;
  const hashLater = () => {
    if (hashing || !unhashed.size) return;
    hashing = true;
    setImmediate(() => {
      hashing = false;
      const until = performance.now() + 4;
      for (const [file, seen] of unhashed) {
        unhashed.delete(file);
        if (hashes[file] === undefined) {
          const full = path.join(root, file), current = reviewContentHash(full);
          // Record only the bytes discovery saw: a later write must still read as a change.
          if (current && fileFingerprint(full) === seen) hashes[file] = current;
        }
        if (performance.now() >= until) break;
      }
      hashLater();
    }).unref();
  };
  const progressListeners = new Set<(value: any) => void>();
  let progress: { round: number; startedAt: number; startedClock: number; deadlineMs: number; aspects: Record<string, string> } | undefined;
  const emitProgress = () => {
    if (!progress) return;
    const elapsedMs = Math.max(0, Math.floor(performance.now() - progress.startedClock));
    const data = { round:progress.round, startedAt:progress.startedAt, deadlineMs:progress.deadlineMs, aspects:{...progress.aspects}, elapsedMs, remainingMs:Math.max(0, progress.deadlineMs - elapsedMs) };
    const text = `Quality review ${progress.round}/${REVIEW_LIMITS.rounds}: ${Object.entries(progress.aspects).map(([aspect, state]) => `${aspect} ${state}`).join('; ') || 'preparing source context'}. ${Math.floor(elapsedMs / 1000)}s elapsed; deadline ${Math.ceil(data.remainingMs / 1000)}s remaining.`;
    for (const listener of progressListeners) try { listener({ content: [{type:'text', text}], details: {reviewProgress:data} }); } catch { /* UI observers do not own the review */ }
  };
  const enabled = () => !options.shadow && process.env.PI_SUBAGENT_CHILD !== '1' && !['off','0'].includes(process.env.PI_QUALITY_REVIEWS ?? 'on');
  // Lean harness: automatic reviews are retired by default like the other
  // automatic gates (observer, micro-intelligence, councils). Local checks
  // plus same-model goal self-verification are the completion path; a
  // deliberate quality_review call always works. PI_LEAN_GATES=on restores
  // automatic rounds. Read per call so a session can opt in live.
  const automaticReviewsOn = () => process.env.PI_LEAN_GATES === 'on';
  const capable = () => pi.getActiveTools?.().includes('quality_review');
  // Control session (per-subsystem envelope per D-011).
  const shadowPlane = createInterventionSession();
  try { registerShadowSource("review", () => shadowPlane.audit()); } catch { /* diagnostics only */ }
  const testsPending = () => { const tests = options.tests(); return !tests?.disabled && !!tests?.need; };
  const snapshots = createSnapshotWriter(ENTRY);
  const save = () => { try { snapshots.write(pi, { root, revision, changed, task, rounds, refunded, followups, reports, reviewed, disposition, reason, scopeOverflow, dispatchGap, reviewedEvidence, reviewedEvidencePaths, evidenceRejected, reviewUnavailable, policyFindings,
    hashes: Object.fromEntries(Object.entries(hashes).filter(([file]) => changed.includes(file)).slice(-128)) }); } catch {} };
  const invalidate = (files: string[], token = `quality:${++changeSequence}`): boolean => {
    if (!files.length) return false;
    policyFindings = [];
    for (const file of files) patterns.delete(file);
    for (const file of patterns.keys()) if (file.startsWith('render:')) patterns.delete(file);
    const all = [...new Set([...changed,...files])]; scopeOverflow ||= all.length > 128;
    // An accepted revision closes its review cycle. Work that follows it keeps
    // one round so it can be reviewed instead of closing on a forced waiver;
    // automatic admission stays under the per-request escalation budget.
    if (disposition === 'accepted') rounds = Math.min(rounds, REVIEW_LIMITS.rounds - 1);
    // The workspace revision is shared with project tests: one tree, one number.
    revision = options.revision ? options.revision.advance(token) : revision + 1; changed = all.slice(-128); disposition = ''; reason = ''; delivered = ''; save();
    return true;
  };
  const unavailableReason = () => dispatchGap || reason || (reviewUnavailable ? 'Independent review unavailable: ' + [...new Set(reports.map(r => r.gap))].join(' ').slice(0, 1000) : '');
  // Completion reviews cover the retained whole task and current changed
  // source, never only its final mechanical todo. Direct work can finish on
  // local evidence without manufacturing an independent approval receipt.
  const automaticReviewExempt = () => {
    const live = currentExecutionProfile(policyContext);
    if (!live || explicitReview || busy || rounds || reports.length || dispatchGap || reviewUnavailable || disposition || !task.trim() || truncated || scopeOverflow || policyFindings.length) return false;
    // Measured reliability moves only optional review. A route whose slip rate is credibly high gets an
    // independent look at code changes even when the work is small; one with a clean record may finish a
    // modest change whose checks are resolved without a copy reviewer. Deliberate review stays available.
    const level = live.control?.level ?? 'standard';
    const proseOnly = changed.length > 0 && changed.every(file => /\.(?:md|markdown|rst|txt)$/i.test(file));
    if (level === 'guarded' && !proseOnly) return false;
    const lightened = level === 'earned' && live.tier === 'standard' && !live.control?.burst && changed.length <= 4 && !testsPending();
    if (live.tier !== 'direct' && !lightened || live.failures || [...patterns.values()].some(signals => signals.length)) return false;
    const consequentialPaths = changed.some(file => /(?:^|\/)(?:auth(?:entication|orization)?|security|credentials?|billing|payments?|migrations?)(?:[./_-]|$)|(?:^|\/)\.github\/workflows\//i.test(file));
    const retained = classifyExecution({task,changedFiles:changed}).tier;
    return !consequentialPaths && (retained === 'direct' || lightened && retained === 'standard');
  };
  /** One unresolved-verification item shared by the rendered warning line and
   * the structured gate receipt, so prose and identity cannot diverge. */
  const qualityVerification = (): { id: string; state: string; text: string; brief: string } | undefined => {
    // No debt without an opted-in review: an automatic round nobody asked
    // for, or an executor that is off by configuration (dispatchGap: no
    // reviewer was ever dispatched), is a settings state, not unfinished
    // verification. It must never surface as "Verification open" or force
    // an assess turn; the tool result reports it once when asked.
    if (dispatchGap || (!explicitReview && !automaticReviewsOn())) return undefined;
    if (!(enabled() && capable() && active && !paused && changed.length && disposition !== 'accepted') || automaticReviewExempt()) return undefined;
    const current = status();
    const guidance = current === 'awaiting_assessment'
      ? 'current reviewer reports are complete. Reuse them and call quality_review({action:"assess",disposition:"accepted"|"blocked",reason:"..."}) once with the current reports and required checks; do not launch another review just to finish.'
      : current === 'reviewing' ? 'the native review is already running; reuse its result before assessing.'
      : 'current changes have not been accepted; inspect the review evidence and remaining gaps.';
    const why = String(unavailableReason() || reason).replace(/\s+/g, ' ').trim();
    return { id: `status:${current}`, state: disposition === 'blocked' ? 'blocked' : 'unresolved', text: `Independent review ${current}: ${unavailableReason() || guidance}`,
      brief: `quality review: ${disposition === 'blocked' && why ? `blocked, ${why.slice(0, 80)}` : QUALITY_BRIEF[current] ?? current.replace(/_/g, ' ')}` };
  };
  const qualityVerificationLine = (): string[] => {
    const item = qualityVerification();
    return item ? [item.text] : [];
  };
  const qualityVerificationReceipt = () => {
    const item = qualityVerification();
    return item ? [{ source: 'quality-review', id: item.id, revision: String(revision), state: item.state, count: changed.length, line: `quality review: ${item.text}`, brief: item.brief }] : [];
  };
  const status = () => !changed.length || automaticReviewExempt() ? 'not_needed' : disposition || (dispatchGap || reviewUnavailable ? 'unavailable' : reviewed !== revision ? busy ? 'reviewing' : rounds >= REVIEW_LIMITS.rounds ? 'budget_exhausted' : 'pending' : 'awaiting_assessment');
  const patternReport = () => [...patterns].flatMap(([file,signals])=>signals.map(s=>({...s,file})))
    .sort((a,b)=>Number(UI_POLICY_KEYS.has(b.key))-Number(UI_POLICY_KEYS.has(a.key))).slice(0,12);
  /** Bounded current-source scan used to route review aspects by what the code does, not only its name. */
  const scanSource = (files: string[], budget = 2_000_000) => {
    const scanned = new Map<string, ReturnType<typeof authoredReviewSignals> | 'skipped' | 'missing'>();
    for (const file of files) try {
      const target = path.join(root, file), stat = fs.lstatSync(target), size = stat.size;
      if (!stat.isFile() || !containsPath(canonicalPath(root), realRoot(target)) || size > 256000 || size > budget) { scanned.set(file, 'skipped'); continue; }
      budget -= size;
      scanned.set(file, authoredReviewSignals(file, authoredReviewSnippets('write', {content:fs.readFileSync(target,'utf8')})));
    } catch { scanned.set(file, 'missing'); /* Deleted/unreadable source is handled by the reviewer. */ }
    return scanned;
  };
  /** Aspects a set of moved files can affect. Semantic routing needs the files' CURRENT content: invalidation
   * drops their cues, so a changed file is re-read here. Missing or skipped content has unknown coverage
   * for every content-selected aspect. A pass whose coverage cannot be shown unchanged is not reusable. */
  const touchedAspects = (files: string[], scanned: ReturnType<typeof scanSource>) => {
    const touched = new Set(reviewAspects(files, '', [], [...scanned.values()].flatMap(value => Array.isArray(value) ? value : [])).map(aspect => aspect.id));
    if ([...scanned.values()].some(value => value === 'missing' || value === 'skipped'))
      for (const id of ['security', 'interface', 'runtime']) touched.add(id);
    return touched;
  };
  const parentReports = () => {
    if (!consolidation || consolidation.revision !== reviewed) return reports;
    const duplicates = new Map(consolidation.groups.flatMap(group => group.merged.map(item => [item.id, group.kept] as const)));
    // Full source reports remain in the existing ledger and action=inspect.
    // Only repeated issue prose is replaced; every ID, severity, file and
    // reviewer evidence citation remains available to the parent.
    return reports.map(report => ({ ...report, findings: report.findings.map(finding => {
      const kept = duplicates.get(finding.id);
      if (!kept) return finding;
      const compact = { ...finding, detail: `Same issue as ${kept}.`, duplicateOf: kept };
      return JSON.stringify(compact).length < JSON.stringify(finding).length ? compact : finding;
    }) }));
  };
  const summary = (includePrevious = false, fullReports = false) => ({ root, revision, changed, status: status(), rounds, refunded, limits: REVIEW_LIMITS, reports: reviewed === revision ? fullReports ? reports : parentReports() : [], staleReports: reviewed !== revision && reports.length > 0,
    ...(automaticReviewExempt() ? { automaticReview: 'suppressed', policyReason: 'Direct task and changed scope: preserve required local checks; independent review remains deliberately available.' } : {}),
    ...(includePrevious && reviewed !== revision && reports.length ? { previousReview: { revision: reviewed, reports } } : {}),
    reason: unavailableReason() || (evidenceRejected.length ? `Outcome evidence rejected: ${evidenceRejected.join(' ').slice(0, 1000)}` : '') || (status() === 'budget_exhausted' ? `Review rounds exhausted. Changed source was not reviewed at the current revision; ${reports.length ? 'inspect previousReview for earlier evidence' : 'no earlier report is available'} and report the remaining gap.` : ''),
    ...(evidenceRejected.length ? { evidenceRejected } : {}), truncated: truncated || scopeOverflow,
    aspects: reviewAspects(changed,task,history).map(({id}) => ({id})), historicalSamples: history.length,
    patterns: patternReport(), policyFindings: reviewed === revision ? policyFindings : [],
    ...(reviewed === revision && consolidation && consolidation.revision === reviewed && consolidation.groups.length ? { consolidated: consolidation.groups.slice(0, 16).map((group) => ({ kept: group.kept, merged: group.merged, sources: group.sources })) } : {}),
    ...(reviewUnavailable || dispatchGap ? { nextAction: rounds >= REVIEW_LIMITS.rounds ? 'Independent review returned no usable assessment and review rounds are exhausted. Preserve completed local checks and report this verification limit; do not retry or reopen completed requested work.' : 'Independent review returned no usable assessment. Preserve completed local checks and report this verification limit. Retry only after correcting the launch/capacity cause, supplying retryReason; changing source or evidence alone does not repair the reviewer.' } : !disposition && rounds >= REVIEW_LIMITS.rounds ? { nextAction: 'Review rounds are exhausted. Assess the retained evidence now: accepted when current reports and required checks support it (an aspect whose reviewer did not return is a disclosed verification limit, not a blocker, once another aspect passed and no blocking finding remains), otherwise blocked with the precise verification gap. Do not add optional polish or repeat completed checks to compensate for unavailable independent review. A blocked review receipt records a verification limit; it does not require reopening completed requested work.' } : !disposition && reviewed === revision ? { nextAction: 'Assess the retained reports. Fix concrete blocking findings; defer improvement-only suggestions unless the user requested them. An aspect whose reviewer did not return does not prevent accepted once another aspect passed and required checks are green; it is disclosed automatically. Record blocked only for an actual blocker. A second round is for a concrete repair or newly supplied missing evidence, not a fresh polish audit.' } : {}),
    scope: 'Duplicate prose references its representative; action=inspect retains full original reports. Independent advisory source reviews plus parent assessment; not certification. Retry a missing-evidence review with new outcome evidence; retry a launch failure only after correcting its cause. Tests, visual evidence and deployed behavior require their own observations.' });
  const advice = () => {
    if (!changed.length || disposition || automaticReviewExempt() || (!explicitReview && !automaticReviewsOn())) return '';
    if (busy && reviewed !== revision) return `[quality review] Revision ${revision}: reviewing. The native review is already running. Reuse its result; do not launch a duplicate review.`;
    if (reviewed === revision) return `[quality review] Revision ${revision}: reports complete. Call quality_review({action:"assess",disposition:"accepted"|"blocked",reason:"..."}) once from the current reports and checks. Fix blocking findings only; another round needs a concrete repair or new evidence.`;
    return `[quality review] Revision ${revision}: ${status()}. ${rounds >= REVIEW_LIMITS.rounds ? 'Rounds exhausted; assess the retained evidence now.' : 'Run quality_review({action:"review"}), then assess once. Attach outcome captures via evidence for UI/behavior work; native test diagnostics are already included.'} Fix blocking findings, defer optional polish, never claim unverified evidence. Max two rounds.`;
  };
  const automaticAdvice = () => !automaticReviewsOn() || testsPending() || dispatchGap || reviewUnavailable ? '' : advice();
  /** Every aspect reviewer returned cited evidence, none found a blocker, nothing is dismissed or limited, and the
   * required project checks are resolved: exactly the state in which `assess accepted` succeeds with nothing left to
   * adjudicate. A model turn spent only on calling assess adds latency and cost, not assurance (12 of 23 measured
   * review follow-ups were that call), so the harness records the same disposition and says so. */
  const cleanReview = (): boolean => {
    if (!changed.length || disposition || reviewed !== revision || !reports.length) return false;
    if (truncated || scopeOverflow || dispatchGap || reviewUnavailable || policyFindings.length) return false;
    if (reports.some(r => r.outcome !== 'pass' || r.unavailable === true || r.gap.trim() || !r.evidence.length || r.findings.some(f => f.severity === 'blocking'))) return false;
    const checks = options.tests();
    return !(!checks?.disabled && (checks?.need || checks?.assessment?.disposition === 'blocked'));
  };
  const acceptCleanReview = () => {
    const aspects = reports.map(r => r.aspect).join(', ');
    disposition = 'accepted';
    reason = `Recorded by the harness: ${reports.length} independent aspect review(s) (${aspects}) passed with cited evidence, no blocking findings, and the required project checks are resolved.`;
    save(); noteDisposition();
    try { pi.sendMessage?.({ customType: 'harness-activity', content: `Quality review · accepted automatically (${aspects})`, display: true, excludeFromContext: true, details: { kind: 'intelligence.activity', label: 'Quality review', status: 'ok', detail: `${reports.length} aspect review(s) passed with evidence; no model turn needed`, count: 1 } }, { triggerTurn: false }); } catch { /* visibility only */ }
  };
  const cancel = () => { generation++; controller?.abort(); controller = undefined; busy = undefined; };
  const refresh = async (ctx: any) => {
    // Every caller must await discovery; skipping an active scan can approve
    // evidence for source that the scan is about to invalidate.
    if (scanning) return scanning;
    const ticket = generation;
    const operation = Promise.resolve().then(async () => {
      await options.refresh(ctx);
      if (ticket === generation && active && reviewed === revision && reviewedEvidencePaths.length && outcomeEvidenceKey(root, reviewedEvidencePaths) !== reviewedEvidence && reports.some(r => !r.gap.startsWith(EVIDENCE_CHANGED))) {
        reports = reports.map(r => ({...r, outcome:'unknown', gap:`${EVIDENCE_CHANGED} ${r.gap}`.slice(0,900)}));
        disposition = ''; reason = ''; delivered = ''; save();
      }
    });
    scanning = operation;
    try { await operation; } finally { if (scanning === operation) scanning = undefined; }
  };
  const noteDisposition = () => {
    noteHealth('review.disposition', { decision: disposition, count: reports.flatMap(r => r.findings).filter(f => f.severity === 'blocking').length });
  };
  const run = async (ctx: any, signal?: AbortSignal, automatic = false, evidence: string[] = [], rejectedEvidence: string[] = [], retryReason = '') => {
    policyContext = ctx;
    if (!automatic) explicitReview = true;
    const entryGeneration = generation;
    await refresh(ctx);
    if (entryGeneration !== generation || signal?.aborted || ctx.signal?.aborted) return summary();
    if (automatic && !automaticReviewsOn()) return summary();
    if (automatic && automaticReviewExempt()) return summary();
    // Test assessment/execution owns the next automatic step while unresolved.
    // An explicit source review still works, but parallel automatic reviews
    // would spend their bounded rounds on source/tests that are still changing.
    // A stuck agent-actionable need is different from active verification: it
    // escalates after TESTS_WAIT_SETTLED deferrals instead of starving review.
    if (automatic && testsPending()) {
      const need = String(options.tests()?.need ?? '');
      if (need === 'running' || need !== testsWaitNeed) {
        testsWaitNeed = need === 'running' ? '' : need;
        testsWaitSettled = need === 'running' ? 0 : 1;
        return summary();
      }
      if (++testsWaitSettled <= TESTS_WAIT_SETTLED) return summary();
      testsWaitSettled = 0; testsWaitNeed = '';
    } else if (automatic) {
      testsWaitSettled = 0; testsWaitNeed = '';
    }
    if (automatic && (dispatchGap || reviewUnavailable)) return summary();
    // Trivial formatting/lint/cleanup work never earns an automatic review.
    // Deliberate quality_review({action:"review"}) always stays available.
    if (automatic && isTrivialChangeRequest(task, changed)) return summary();
    // Changing artifacts cannot repair a failed reviewer launch. A deliberate
    // retry documents its corrected cause; a new user request resets the gate.
    const infraBlocked = reviewUnavailable || Boolean(dispatchGap);
    const infrastructureRetry = !automatic && infraBlocked && retryReason.trim().length >= 20;
    if (infraBlocked && !infrastructureRetry) return summary();
    const evidenceKey = outcomeEvidenceKey(root, evidence);
    // A missing screenshot/log can be supplied after source review without a
    // fake code edit. Only a deliberate call with new evidence reopens an
    // incomplete report; repeated receipts and settled hooks spend no round.
    const evidenceRetry = !infraBlocked && !automatic && evidence.length > 0 && reviewed === revision && evidenceKey !== reviewedEvidence && reports.some(r => r.outcome === 'unknown' || r.gap.trim());
    if (!enabled() || !active || paused || !changed.length || (disposition && !infraBlocked && !dispatchGap && !evidenceRetry) || (reviewed === revision && !infrastructureRetry && !evidenceRetry) || rounds >= REVIEW_LIMITS.rounds) return summary();
    if (busy) return busy;
    const ticket = generation, rev = revision;
    const own = new AbortController(); controller = own;
    const combined = AbortSignal.any([own.signal, AbortSignal.timeout(REVIEW_LIMITS.deadlineMs), ...(signal ? [signal] : []), ...(ctx.signal ? [ctx.signal] : [])]);
    // Go-live (step 19): the escalation budget gates AUTOMATIC rounds only.
    // Explicit quality_review tool calls shadow-observe and are never
    // refused. A refused automatic round is skipped: summary returned,
    // round NOT spent. Fail-open on control error.
    if (automatic) {
      let admitted = true;
      try {
        admitted = shadowPlane.enforce(reviewRoundIntent({ revision: rev, round: rounds + 1, automatic, files: changed.length, task })).outcome === "admitted";
      } catch { admitted = true; }
      if (!admitted) return summary();
    } else {
      try { shadowPlane.shadow(reviewRoundIntent({ revision: rev, round: rounds + 1, automatic, files: changed.length, task })); } catch { /* observation never affects review */ }
    }
		dispatchGap = ''; reviewUnavailable = false; disposition = ''; reason = ''; evidenceRejected = rejectedEvidence.slice(0, 8);
    const reviewScopeHashes = Object.fromEntries(changed.map(file => [file, reviewContentHash(path.join(root, file))]).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    const previousEvidence = reviewedEvidence;
    const previousReview = reviewed >= 0 && reports.length ? {
      revision: reviewed,
      changedFiles: changed.filter(file => !reviewScopeHashes[file] || reviewScopeHashes[file] !== reviewedHashes[file]),
      reports: reports.map(report => ({aspect:report.aspect, outcome:report.outcome, gap:report.gap.slice(0,300), findings:report.findings.filter(f => f.severity === 'blocking').map(f => ({id:f.id,file:f.file,detail:f.detail.slice(0,600)}))})),
    } : undefined;
    // A repair round re-reviews only what the repair could have affected: an
    // aspect that passed cleanly, whose files the delta would not select and
    // whose outcome evidence is unchanged, keeps its verdict. Measured: full
    // second rounds re-ran every aspect for 4-5 minutes after one-file fixes.
    const carried = new Map<string, ReviewReport>();
    const carryable = Boolean(previousReview) && reviewed !== rev && (!evidence.length || evidenceKey === previousEvidence);
    rounds++; reviewedEvidence = evidenceKey; reviewedEvidencePaths = [...evidence]; save();
    const roundProgress = { round: rounds, startedAt: Date.now(), startedClock: performance.now(), deadlineMs: REVIEW_LIMITS.deadlineMs, aspects: {} as Record<string,string> };
    progress = roundProgress; emitProgress();
    // Progress is transient tool UI only: no new prompt, ledger entry or model
    // turn is created while a slow reviewer uses its existing bounded deadline.
    const progressTimer = setInterval(emitProgress, 10000); progressTimer.unref?.();
    const operation = (async () => {
      const context = options.context ?? (globalThis as any)[QUALITY_PROJECT_CONTEXT];
      try {
		const info = await withinDeadline(Promise.resolve(context?.({ action:'read', files:changed, task }, ctx, combined)),combined);
		if (ticket !== generation) return summary();
		graph = typeof info?.graph === 'string' ? info.graph.slice(0,5000) : graph;
		history = Array.isArray(info?.history) ? info.history.slice(-20) : [];
	  } catch {}
      // Inspect the current bounded source, including bash-generated edits.
      // Snippet reminders alone miss large writes and are not current evidence.
      const scanned = scanSource(changed);
      for (const [file, signals] of scanned) if (Array.isArray(signals)) patterns.set(file, signals);
      // Reuse a passed aspect only after the fresh scan: a changed file's cues were just invalidated, and
      // choosing before re-reading its source would call a semantic aspect (auth, DOM, runtime) untouched.
      if (carryable) {
        const delta = previousReview!.changedFiles;
        const touched = touchedAspects(delta, new Map(delta.map(file => [file, scanned.get(file) ?? 'missing'] as const)));
        for (const report of reports) if (report.outcome === 'pass' && !report.gap.trim() && !touched.has(report.aspect))
          carried.set(report.aspect, { ...report, evidence: [`Carried forward from revision ${reviewed}: no file this aspect covers changed since that review.`, ...report.evidence].slice(0, 6) });
      }
      const aspects = reviewAspects(changed,task,history,patternReport());
      const pendingAspects = aspects.filter(aspect => !carried.has(aspect.id));
      roundProgress.aspects = Object.fromEntries(aspects.map(aspect => [aspect.id, carried.has(aspect.id) ? 'carried' : 'pending'])); emitProgress();
      const runner = options.runner ?? (globalThis as any)[QUALITY_REVIEW_RUNNER];
      // Admit each completed aspect before the shared deadline. A slow peer
      // must not erase valid evidence, and late callbacks must not revive it.
      const completed = new Map<string, ReviewReport>();
      const failures = new Map<string, string>();
      const unattempted = new Set<string>();
      const onResult = (item: any) => {
        if (ticket !== generation || !active || paused || combined.aborted ||
          !pendingAspects.some(a => a.id === item?.aspect) || completed.has(item.aspect)) return;
        if (item?.unattempted === true) unattempted.add(item.aspect);
        if (!item.ok || typeof item.text !== 'string') {
          if (typeof item.gap === 'string') failures.set(item.aspect,item.gap.slice(0,900));
          roundProgress.aspects[item.aspect] = 'unavailable'; emitProgress();
          return;
        }
        completed.set(item.aspect, parseReviewReport(item.text, item.aspect));
        roundProgress.aspects[item.aspect] = 'received'; emitProgress();
      };
      let failure = typeof runner !== 'function' ? 'The native quality review runner is unavailable.' : '';
      try {
        combined.throwIfAborted();
        const result = !pendingAspects.length ? [] : await withinDeadline(Promise.resolve(runner?.({ revision:rev, files:[...changed], task, aspects:pendingAspects, graph, history, patterns:patternReport(), tests:options.tests(), limits:REVIEW_LIMITS, onResult, automatic, evidence, previousReview }, ctx, combined)),combined);
        if (Array.isArray(result)) result.forEach(onResult);
      } catch { failure = combined.aborted ? 'The review deadline expired before this aspect completed.' : 'The native quality review runner failed before returning this aspect.'; }
		// A user/session cancellation discards the in-flight turn. The local
		// deadline is different: it must settle as an explicit unknown gap so a
		// spent round cannot disappear as if it never ran.
		if (ticket !== generation || !active || paused || own.signal.aborted || signal?.aborted || ctx.signal?.aborted) return summary();
		await refresh(ctx);
      if (ticket !== generation || own.signal.aborted || signal?.aborted || ctx.signal?.aborted) return summary();
      const evidenceChanged = evidence.length > 0 && evidenceKey !== outcomeEvidenceKey(root, evidence);
      const received: ReviewReport[] = aspects.map(a => {
        const report: ReviewReport = carried.get(a.id) ?? completed.get(a.id) ?? { aspect:a.id, outcome:'unknown' as const, evidence:[], findings:[], gap:failures.get(a.id) || failure || 'No permitted reviewer returned an assessment for this aspect.', unavailable:true };
        return evidenceChanged ? {...report, outcome:'unknown', gap:`${EVIDENCE_CHANGED} ${report.gap}`.slice(0,900)} : report;
      });
      // Reviewer availability is independent of the source revision. A source
      // edit during failed startup cannot repair the launch or authorize retry.
      reviewUnavailable = completed.size === 0 && carried.size === 0;
      if (pendingAspects.length > 0 && pendingAspects.every(a => unattempted.has(a.id))) {
        // No reviewer was dispatched (no capacity, disabled assistance,
        // delegation block): refund the round so the 2-round budget is spent
        // on real attempts. Keep the reason and stop automatic retry loops.
        rounds--; refunded++; reports = received; reviewed = rev; reviewUnavailable = true;
        dispatchGap = 'Independent review unavailable: ' + [...new Set(received.map(r => r.gap))].join(' ').slice(0, 900) + ' No reviewer was dispatched; the round was not spent. Retry quality_review action review only after capacity or restrictions change.';
        save(); return summary();
      }
      if (rev !== revision) {
        // Only aspects covering a file that moved during the review can have
        // read mixed revisions. The others judged content that is still
        // current: keep their verdicts (they stay stale for this revision and
        // carry into the next round through reviewedHashes) instead of
        // discarding every paid assessment because one file changed.
        const moved = changed.filter(file => !reviewScopeHashes[file] || reviewContentHash(path.join(root, file)) !== reviewScopeHashes[file]);
        const touched = touchedAspects(moved, scanSource(moved));
        reports = received.map(report => touched.has(report.aspect) ? {...report,outcome:'unknown' as const,gap:`Source changed during this review; evidence may span revisions and cannot approve current source. ${report.gap}`.slice(0,900)} : report);
        reviewed = rev; reviewedHashes = reviewScopeHashes; save(); return summary();
      }
      // Policy obligations cannot disappear behind a generic visual pass. The
      // existing assessment/dismissal contract handles contextual exceptions;
      // this adds no reviewer, retry loop, or parallel acceptance system.
      const ui = received.find(report => report.aspect === 'interface');
      policyFindings = [];
      if (ui) {
        const addressed = ui.outcome === 'unknown' ? '' : JSON.stringify([ui.evidence, ui.findings]);
        // Policy keys are slop and taste matters. A taste verdict recorded on the current files addresses them: PASS all, REVISE all but the keys its must-fix list names.
        const taste = ui.evidence[0]?.startsWith('Taste verdict') ? sharedTasteLedger().latest() : undefined;
        const tasteJudged = taste && !taste.stale && (taste.verdict === 'PASS' || taste.verdict === 'REVISE') ? taste : undefined;
        for (const cue of patternReport().filter(cue => UI_POLICY_KEYS.has(cue.key))) {
          if (addressed.includes(cue.key)) continue;
          if (tasteJudged && (tasteJudged.verdict === 'PASS' || !tasteJudged.mustFix.some(item => item.includes(cue.key)))) continue;
          const id = `policy-${createHash('sha256').update(`${cue.file}:${cue.key}`).digest('hex').slice(0,12)}`;
          policyFindings.push({id, key:cue.key, ...(cue.file.startsWith('render:') ? {} : {file:cue.file}), detail:`Unresolved ${cue.key}: ${cue.check} Inspect this policy cue and repair it or supply a concrete evidence-based exception.`});
        }
      }
      reports = received; reviewed = rev; reviewedHashes = reviewScopeHashes; reviewUnavailable = completed.size === 0 && carried.size === 0;
      await refreshConsolidation(combined);
      if (ticket !== generation || own.signal.aborted || signal?.aborted || ctx.signal?.aborted) return summary();
      // A decisive round suppresses near-term stuck-signal review suggestions;
      // an all-unknown round stays suggestible since no review evidence exists.
      if (received.some(r => r.outcome !== 'unknown')) { try { noteQualityReviewCompleted(ctx); } catch {} }
      if (received.every(r => r.outcome === 'unknown' && !r.evidence.length && !r.findings.length)) {
        disposition = 'blocked';
        reason = 'Independent review unavailable: ' + [...new Set(received.map(r => r.gap))].join(' ').slice(0,1000);
        noteDisposition();
      }
      save();
      // Only bounded numeric/category outcomes cross sessions, not review prose.
      try { await withinDeadline(Promise.resolve(context?.({ action:'record', samples:received.map(r => ({aspect:r.aspect,outcome:r.outcome})) },ctx,combined)),combined); } catch {}
      return summary();
    })();
    busy = operation;
    try { return await operation; } finally { clearInterval(progressTimer); if (progress === roundProgress) progress = undefined; own.abort(); if (busy === operation) busy = undefined; if (controller === own) controller = undefined; }
  };
  const api = {
    observe(facts: any, observeChanges: boolean, token?: string): boolean {
      if (!active || !enabled()) return false;
      let invalidated = false;
    if (root && root !== facts.root) { cancel(); baseline = undefined; revision = 0; changed = []; reports = []; reviewed = -1; disposition = ''; rounds = 0; refunded = 0; history = []; scopeOverflow = false; dispatchGap = ''; reviewUnavailable = false; reviewedEvidence = ''; reviewedEvidencePaths = []; evidenceRejected = []; patterns.clear(); hashes = {}; unhashed.clear(); }
      root = facts.root; truncated = facts.truncated === true;
      if (truncated && disposition === 'accepted') { disposition = ''; reviewed = -1; reason = 'Current source discovery is incomplete; earlier acceptance cannot establish the current scope.'; }
      const next = facts.reviewSources ?? {};
      if (baseline && (observeChanges || changed.length)) {
        // A stat-only change (build rewrite, touch, chmod, atomic replace) must
        // not invalidate an otherwise-current review. Confirm content first; the
        // stored hash also lets a later native write/edit receipt see that this
        // exact content was already accounted for instead of double-counting it.
        const candidates = [...new Set([...Object.keys(baseline),...Object.keys(next)])].filter(f =>
          (observeChanges || changed.includes(f)) && next[f] !== baseline![f] && (next[f] !== undefined || !truncated));
        invalidated = invalidate(candidates.filter(f => {
          if (next[f] === undefined) { delete hashes[f]; return true; }
          const current = reviewContentHash(path.join(root,f));
          if (current && hashes[f] === current) return false;
          if (current) hashes[f] = current;
          return true;
        }), token);
      }
      // Hashing a large tree here held session start for its whole length. Until a file's hash lands,
      // a stat change to it counts as a real change.
      let room = REVIEW_HASH_NOW;
      for (const f of Object.keys(next)) if (hashes[f] === undefined && next[f] !== undefined) {
        if (!changed.includes(f) && (unhashed.has(f) || room <= 0)) { unhashed.set(f, next[f]); continue; }
        room--;
        const current = reviewContentHash(path.join(root,f));
        if (current) hashes[f] = current;
      }
      hashLater();
      baseline = truncated && baseline ? Object.fromEntries(Object.entries({...baseline,...next}).slice(-4000)) : next;
      return invalidated;
    },
    restore(ctx: any) {
      policyContext = ctx; explicitReview = false; snapshots.reset();
      disposeContinuationNotice();
      disposeContinuationNotice = registerContinuationSource({session:ctx.sessionManager,name:'quality review',verification:() => qualityVerificationLine(),verificationReceipts:() => qualityVerificationReceipt(),pending:() => enabled() && capable() && active && !paused && !isSessionStopped(ctx) && followups < 3 && automaticAdvice() ? ['complete bounded quality review and assess remaining evidence gaps'] : []});
      releaseShared();
      hashes = {}; reviewedHashes = {}; unhashed.clear();
      releaseShared = registerSharedQualityReview(ctx,{owner:api,available:()=>enabled() && capable() && active,settle:(context,signal)=>api.settled({},context,signal),snapshot:summary});
      cancel(); active = true; paused = true; pauseReason = 'reload'; root = canonicalPath(ctx.cwd); baseline = undefined; revision = 0; changed = []; reports = []; reviewed = -1; disposition = ''; reason = ''; rounds = 0; refunded = 0; followups = 0; task = ''; delivered = ''; noted = ''; testsWaitSettled = 0; testsWaitNeed = ''; history = []; graph = 'Project graph unavailable; inspect source and label missing context.';
      patterns.clear();
      policyFindings = [];
      scopeOverflow = false; dispatchGap = ''; reviewUnavailable = false; reviewedEvidence = ''; reviewedEvidencePaths = []; evidenceRejected = [];
      const data = ctx.sessionManager?.getBranch?.().findLast((e:any) => e.type === 'custom' && e.customType === ENTRY)?.data;
      if (data?.root === root && Number.isSafeInteger(data.revision) && Array.isArray(data.changed)) {
        const restoredChanged = data.changed.filter((f:any) => typeof f === 'string' && isProjectReviewSource(f)).slice(-128);
        // Byte-identical tree: the persisted disposition and reports still
        // describe this exact content, so resume keeps the revision instead of
        // invalidating approval and re-spending review rounds on already
        // reviewed work. Any byte difference, or an entry from before hashes
        // were persisted, takes the conservative bump-and-drop path below.
        const verified = verifyReviewTree(root, restoredChanged, (data as any)?.hashes);
        revision = verified ? data.revision : data.revision + 1;
        options.revision?.seed(revision);
        changed = restoredChanged;
        if (verified) { hashes = verified; if (data.reviewed === data.revision) reviewedHashes = {...verified}; }
        if (verified && data.reviewed === data.revision && Array.isArray(data.policyFindings)) policyFindings = data.policyFindings.slice(0,12).filter((item:any) => /^policy-[a-f0-9]{12}$/.test(item?.id) && UI_POLICY_KEYS.has(item?.key) && typeof item.detail === 'string' && item.detail.length <= 1200);
        rounds = Math.min(2, Math.max(0,Number(data.rounds)||0)); refunded = Math.max(0,Math.min(99,Number(data.refunded)||0)); followups = Math.min(3,Math.max(0,Number(data.followups)||0)); task = String(data.task??'').slice(0,6000);
        scopeOverflow = data.scopeOverflow === true;
        reviewUnavailable = data.reviewUnavailable === true;
        dispatchGap = typeof data.dispatchGap === 'string' ? data.dispatchGap.slice(0, 1200) : '';
        reviewedEvidence = typeof data.reviewedEvidence === 'string' ? data.reviewedEvidence.slice(0, 64) : '';
        reviewedEvidencePaths = validReviewEvidence(data.reviewedEvidencePaths);
        evidenceRejected = Array.isArray(data.evidenceRejected) ? data.evidenceRejected.filter((entry:any) => typeof entry === 'string').slice(-8).map((entry:string) => entry.slice(0, 320)) : [];
        if (verified && (data.disposition === 'accepted' || data.disposition === 'blocked')) {
          // An acceptance replays only alongside its own reports; a recorded
          // evidence gap stays a gap, never a pass.
          if (data.disposition === 'blocked' || Array.isArray(data.reports) && data.reports.length > 0) {
            disposition = data.disposition; reason = String(data.reason ?? '').slice(0, 1200);
          }
        }
        // Resume invalidates approval, not evidence. Keep a bounded, validated
        // previous report available on explicit inspection; never replay it as
        // current evidence or inflate automatic continuation messages with it.
        if (Number.isSafeInteger(data.reviewed) && data.reviewed >= 0 && data.reviewed <= data.revision && Array.isArray(data.reports)) {
          const seen = new Set<string>();
          for (const item of data.reports.slice(0,Object.keys(RUBRICS).length)) {
            if (!item || !Object.hasOwn(RUBRICS,item.aspect) || seen.has(item.aspect)) continue;
            const parsed = parseReviewReport(JSON.stringify(item),item.aspect);
            if (!parsed.evidence.length && !parsed.findings.length) {
              if (item.outcome !== 'unknown' || typeof item.gap !== 'string' || item.gap.trim().length < 12) continue;
              parsed.gap = item.gap.slice(0,900);
            }
            seen.add(item.aspect); reports.push(parsed);
          }
          if (reports.length) reviewed = data.reviewed;
        }
      }
    },
    input(event: any) {
      if (event.source === 'extension') return;
      explicitReview = false;
      try { shadowPlane.beginRequest('review-input'); } catch { /* shadow only */ }
      cancel(); paused = false; pauseReason = ''; rounds = 0; refunded = 0; dispatchGap = ''; reviewUnavailable = false; reviewedEvidence = ''; reviewedEvidencePaths = []; evidenceRejected = []; followups = 0; delivered = ''; noted = ''; testsWaitSettled = 0; testsWaitNeed = '';
      const resume = /\b(?:continue|resume|retry|recheck|review)\b/i.test(String(event.text??''));
      if (disposition && !(disposition === 'blocked' && resume)) { changed = []; scopeOverflow = false; patterns.clear(); }
      // Explicit input grants a fresh bounded attempt, including recovery from
      // missing capacity. Automatic extension turns must never do this.
      reviewed = -1; reports = []; disposition = ''; reason = '';
      policyFindings = [];
      task = brief(changed.length && task ? `${task}\nUser follow-up: ${String(event.text??'')}` : String(event.text??'')); save();
    },
    result(event: any, ctx: any) {
      if (!enabled() || !active) return;
      if (['render_see', 'browser_session'].includes(event.toolName) && !event.isError && Array.isArray(event.details?.noise?.findings)) {
        const keys: Record<string,string> = {'decorative-dot-marker':'ui-dot-marker','icon-tile':'ui-icon-tile','repeated-heavy-left-border':'ui-accent-rail','animated-status-pill':'ui-live-pill','eyebrow-pill':'ui-eyebrow-pill','text-status-dot':'ui-dot-marker','factual-claim-evidence':'prose-metric-theater','missing-image-alt':'ui-missing-alt','unnamed-control':'ui-icon-button-name','emoji-in-chrome':'ui-emoji-ui','hype-badge-cluster':'ui-badge-spam','fake-terminal-decoration':'ui-fake-terminal'};
        const source = `render:${createHash('sha256').update(String(event.input?.source ?? event.details?.url ?? '') + ':' + String(event.input?.selector ?? '')).digest('hex').slice(0,16)}`;
        const cues = event.details.noise.findings.slice(0,12).filter((f:any)=>Object.hasOwn(keys,f?.kind)).map((f:any)=>({key:keys[f.kind],skill:'ui-design',check:`Rendered ${f.kind} at ${JSON.stringify(String(f.selector ?? '').slice(0,220))}. Inspect the actual role and repair it; decorative use, missing text equivalents and unnamed controls fail unless a specific evidence-based exception applies.`}));
        if (patterns.size >= 128 && !patterns.has(source)) patterns.delete(patterns.keys().next().value!);
        const previous = patterns.get(source);
        patterns.set(source, cues);
        if (cues.length && reviewed === revision && JSON.stringify(previous) !== JSON.stringify(cues)) {
          reviewed = -1; disposition = ''; reason = ''; delivered = ''; policyFindings = []; save();
        }
        return;
      }
      if (!['write','edit'].includes(event.toolName) || event.isError && !event.details?.fileMutation) return;
      const raw = event.details?.fileMutation?.resolved ?? event.input?.path;
      if (typeof raw !== 'string') return;
      // The scan keys files by their canonical root and "/" separators. An
      // absolute receipt may still use an 8.3 or aliased spelling of that root;
      // links inside the project keep their own name.
      const base = canonicalPath(root || ctx.cwd);
      let target = path.resolve(canonicalPath(ctx.cwd),raw);
      if (!containsPath(base,target)) target = canonicalPath(target);
      const file = path.relative(base,target).split(path.sep).join('/');
      // Native mutation receipts cover paths outside the bounded scan. Each
      // successful edit invalidates a review, even a same-size/same-stat write.
      if (file !== '..' && !file.startsWith('../') && !path.isAbsolute(file) && isProjectReviewSource(file)) {
        const earlier = patterns.get(file) ?? [];
        // The discovery pass that runs with every native write/edit already owns
        // scanned paths. Charge the receipt only for content it has not accounted
        // for, so a single edit cannot bump the review revision twice.
        const current = reviewContentHash(path.resolve(base,file));
        if (!(current && hashes[file] === current)) {
          invalidate([file], `native:${event.toolCallId}`);
          if (current) hashes[file] = current;
        }
        if (patterns.size >= 128) patterns.delete(patterns.keys().next().value!);
        const snippets = authoredReviewSnippets(event.toolName,event.input);
        const fresh = authoredReviewSignals(file,snippets);
        // An unrelated partial edit cannot clear an earlier cue. A complete
        // bounded write can; scan-driven changes discard stale snippet evidence.
        const whole = event.toolName === 'write' && typeof event.input?.content === 'string' && event.input.content.length <= 24000;
        patterns.set(file,[...new Map([...(whole?[]:earlier),...fresh].map(s=>[s.key,s])).values()].slice(0,12));
      }
    },
    interrupt() {
      if (pauseReason === 'stop') return;
      cancel(); paused = true; pauseReason = 'stop';
    },
    message(event: any) {
      activity++;
      if (event.message?.role !== 'assistant') return;
      const stop = event.message.stopReason;
      if (stop === 'aborted') api.interrupt();
      else if (stop === 'error' && pauseReason !== 'stop') { cancel(); paused = true; pauseReason = 'error'; }
      else if (pauseReason === 'error' && ['stop','toolUse','length'].includes(stop)) { paused = false; pauseReason = ''; noted = ''; }
    },
    notice() {
      if (!enabled() || !capable() || !active || paused) return '';
      const key = `${root}:${revision}:${reviewed}:${status()}`;
      if (noted === key) return '';
      const content = automaticAdvice(); if (content) noted = key; return content;
    },
    // The watchdog joins this owner with an empty event and keeps its own cadence; only the settled hook itself waits for work that resumes the session.
    async settled(_event: any, ctx: any, signal?: AbortSignal) {
      if (!enabled() || !capable() || !active || paused || signal?.aborted || ctx.signal?.aborted || ctx.isIdle?.() !== true || ctx.hasPendingMessages?.() || _event?.type === 'agent_settled' && resumesElsewhere(ctx.sessionManager)) return;
      const ticket = generation;
      const roundsBefore = rounds;
      await run(ctx,signal,true);
      if (ticket !== generation || !active || paused || signal?.aborted || ctx.signal?.aborted || ctx.isIdle?.() !== true || ctx.hasPendingMessages?.() || followups >= 3) return;
      // Pending tests gate the follow-up only when no round just ran: an
      // escalated round's results must still reach the agent as guidance.
      if (testsPending() && rounds === roundsBefore) return;
      if ((explicitReview || automaticReviewsOn()) && (dispatchGap || reviewUnavailable || disposition === 'blocked' && reason.startsWith('Independent review unavailable:'))) {
        // Show an automatic failure receipt without asking a model to repeat it
        // or re-open completed project work merely to acknowledge capacity loss.
        const blockedKey = `blocked:${revision}`;
        if (delivered === blockedKey || deliveryInFlight === blockedKey) return;
        deliveryInFlight = blockedKey;
        const deliveryGeneration = generation;
        const deliveryRevision = revision;
        try {
          await pi.sendMessage({customType:'quality-review-status',content:`[quality review] ${unavailableReason()} Completed local checks remain valid; report the independent-review limit. Retry only after correcting its launch/capacity cause.`,display:true},{deliverAs:'followUp',triggerTurn:false});
          if (deliveryGeneration !== generation || !active || paused || deliveryRevision !== revision) return;
          // Two settled hooks can await the same in-flight review. Mark the
          // receipt only after delivery so a failed queue remains retryable.
          delivered = blockedKey; save();
        } catch {} finally { if (deliveryInFlight === blockedKey) deliveryInFlight = ''; }
        return;
      }
      if (cleanReview()) { acceptCleanReview(); return; }
      const content = advice(), key = `${revision}:${reviewed}:${status()}`;
      if (!content || delivered === key || deliveryInFlight === key) return;
      deliveryInFlight = key;
      const deliveryGeneration = generation;
      const priorFollowups = followups, priorDelivered = delivered, priorActivity = activity;
      followups++; delivered = key; save();
      try {
        await pi.sendMessage({customType:'quality-review-followup',content:`${content}\n${JSON.stringify(qualityReviewOutput(summary()))}`,display:false},{deliverAs:'followUp',triggerTurn:true});
      } catch {
        if (deliveryGeneration === generation && activity === priorActivity && delivered === key) {
          followups = priorFollowups; delivered = priorDelivered; save();
        }
      }
      finally { if (deliveryInFlight === key) deliveryInFlight = ''; }
    },
    shutdown() { disposeContinuationNotice(); releaseShared(); cancel(); active = false; paused = true; }, snapshot: summary, run,
  };
  pi.on?.('session_compact', () => { noted = ''; });
  pi.registerTool({name:'quality_review',label:'Quality Review',description:'Opt-in independent review of observed changes. Local checks and goal self-verification are the default. Read-only, two rounds at most. Missing evidence blocks acceptance.',
    parameters:Type.Object({action:choices(['inspect','review','assess'],'inspect shows state, review runs reviewers, assess records the verdict.'),view:Type.Optional(choices(['compact','detailed'],'Default compact.')),disposition:Type.Optional(choices(['accepted', 'blocked'],'Required with assess.')),reason:Type.Optional(Type.String({minLength:20,maxLength:1200 * RATIONALE_INTAKE,description:"Required with assess."})),dismissals:Type.Optional(Type.Array(Type.Object({id:Type.String(),reason:Type.String({minLength:20,maxLength:600})}),{maxItems:30,description:"Blocking findings to dismiss, each with its reason."})),retryReason:Type.Optional(Type.String({minLength:20,description:'To retry after no reviewer returned: the concrete launch or capacity fix. New code alone does not count.'})),evidence:Type.Optional(Type.Array(Type.String({maxLength:256}),{maxItems:8,description:"Renders, screenshots or other outcome captures for the reviewers, as relative paths of existing project files. Test results are supplied already. New evidence can reopen an incomplete review."}))}),
    async execute(_id: string, params: any, signal: any, update: any, ctx: any) {
      const ticket = generation;
      const rawRetryReason = typeof params.retryReason === 'string' ? params.retryReason.trim() : '';
      const retryReason = rawRetryReason.length <= 600 ? rawRetryReason : `${rawRetryReason.slice(0, 350)}\n[Middle omitted]\n${rawRetryReason.slice(-220)}`;
      const retryRationale = rawRetryReason.length > 600 ? { inputChars: rawRetryReason.length, excerpt: retryReason, coverage: 'head and tail; full rationale remains in the original tool call' } : undefined;
      const checkCurrent = () => {
        signal?.throwIfAborted();
        if (ticket !== generation || !active) throw Error('Quality review cancelled by user input, session change or shutdown.');
      };
      checkCurrent(); await refresh(ctx); checkCurrent();
      if (params.action === 'review') {
        const validation = validateReviewEvidence(ctx.cwd, params.evidence);
        if (validation.rejected.length && validation.paths.length === 0) throw Error(`No usable outcome evidence was accepted. ${validation.rejected.join(' ')}`);
        if (typeof update === 'function') { progressListeners.add(update); emitProgress(); }
        try { await run(ctx,signal,false,validation.paths,validation.rejected,retryReason); }
        finally { if (typeof update === 'function') progressListeners.delete(update); }
        checkCurrent();
      }
      if (params.action === 'assess') {
        explicitReview = true; // a deliberate assessment opts this review in
        let acceptedLimit = '';
        if (!['accepted','blocked'].includes(params.disposition) || typeof params.reason !== 'string' || params.reason.trim().length < 20) throw Error('Assessment requires a concrete rationale of at least 20 characters.');
        if (params.disposition === 'accepted') {
          // An aspect whose reviewer never returned is a verification limit,
          // not a verdict. With another aspect passing on real evidence, no
          // blocking finding and required checks green, the round converges
          // to accepted with that limit disclosed. Recording "blocked" over
          // green work was the only option before and misreported it.
          const limited = reports.filter(r => r.unavailable === true && r.outcome === 'unknown' && !r.evidence.length && !r.findings.length);
          const decided = reports.filter(r => !limited.includes(r));
          const checks = options.tests();
          const greenChecks = Boolean(checks && !checks.disabled && !checks.need && checks.assessment?.disposition === 'required' && checks.assessment.checks?.length);
          const limitOnly = limited.length > 0 && greenChecks && decided.some(r => r.outcome === 'pass' && r.evidence.length > 0);
          if (reviewed !== revision || !reports.length || decided.some(r=>r.outcome === 'unknown' || r.gap.trim()) || limited.length && !limitOnly) {
            // Name the open items so the caller can resolve them (repair and
            // re-review within the round budget) instead of repeating an
            // accepted assessment blind. The leading sentence is pinned: the
            // diagnostics classifier matches it for the verification category.
            const flat = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
            const open = reports.map(r => r.outcome === 'unknown' ? `${r.aspect} (unknown outcome${r.gap.trim() ? `: ${flat(r.gap).slice(0, 180)}` : ''})` : r.gap.trim() ? `${r.aspect} (gap: ${flat(r.gap).slice(0, 180)})` : '').filter(Boolean);
            if (reviewed !== revision || !reports.length) open.unshift(!reports.length ? 'no independent report retained' : `review is stale (reviewed r${reviewed}, current r${revision})`);
            const detail = open.join('; ').slice(0, 600);
            // Name the one next call. "Record blocked" is only valid once a
            // review for this revision ran or could not start; recording it
            // earlier is refused below, which read as two contradictory
            // instructions (measured: accepted -> blocked -> accepted retries).
            const unreviewed = reviewed !== revision || !reports.length;
            const next = unreviewed && rounds < REVIEW_LIMITS.rounds
              ? ' Next: call quality_review with action "review" for the current revision, then assess again.'
              : ' Next: repair or dismiss the open items and re-review within the round budget, or record "blocked" naming what stayed unavailable.';
            throw Error(`Current independent reviews and their missing evidence must be resolved; record blocked when unavailable.${detail ? ` Open: ${detail}.` : ''}${next}`);
          }
          if (truncated || scopeOverflow) throw Error('Change discovery is incomplete; narrow the workspace or record the uncovered scope as blocked.');
          const test = options.tests();
          if (!test?.disabled && (test?.need || test?.assessment?.disposition === 'blocked')) throw Error('Current project test evidence is unresolved.');
          const blockers = [...reports.flatMap(r=>r.findings).filter(f=>f.severity === 'blocking'), ...policyFindings];
          const dismissals = new Map((params.dismissals ?? []).filter((d: any) => typeof d?.id === 'string' && typeof d?.reason === 'string' && d.reason.trim().length >= 20).map((d: any) => [d.id, d.reason]));
          // A dismissal of a group's representative covers its merged
          // duplicates: one repair, one rationale, full provenance.
          if (consolidation && consolidation.revision === reviewed) {
            for (const group of consolidation.groups) {
              if (!dismissals.has(group.kept)) continue;
              for (const merged of group.merged) if (!dismissals.has(merged.id)) dismissals.set(merged.id, dismissals.get(group.kept));
            }
          }
          for (const finding of blockers) if (!dismissals.has(finding.id)) throw Error(`Resolve ${finding.id} through a repair/review or supply an evidence-based dismissal.`);
          if (limited.length) acceptedLimit = `Verification limit: no independent verdict for ${limited.map(r => r.aspect).join(', ')} (reviewer did not return).`;
        } else {
          // A blocked disposition is still an assessment of the current
          // revision. Do not let a caller turn an unreviewed or stale state
          // into a truthful-looking current review receipt. An explicit
          // project-test blocker is a deliberate exception: it is already
          // current, session-owned evidence that the shared verification
          // boundary cannot be completed, and quality must be able to retain
          // the same blocked disposition alongside it.
          const test = options.tests();
          const verificationBlocked = Boolean(!test?.disabled && test?.changed?.length
            && test.assessment?.revision === test.revision
            && test.assessment.disposition === 'blocked');
          if (!changed.length && !verificationBlocked) throw Error('There is no current changed scope to assess as blocked.');
          if (disposition === 'accepted') throw Error('The current revision was accepted already; new changes or input require a fresh review before recording blocked.');
          const currentReview = reviewUnavailable || Boolean(dispatchGap) || reviewed === revision && reports.length > 0;
          if (!currentReview && !verificationBlocked && rounds < REVIEW_LIMITS.rounds) throw Error('Current independent review is still pending; run or complete the current review (quality_review action "review") before recording blocked.');
        }
        disposition = params.disposition; reason = clipRationale(acceptedLimit ? `${acceptedLimit} ${params.reason.trim()}` : params.reason.trim(),1200); save(); noteDisposition();
        if (params.dismissals?.length) pi.appendEntry?.('quality-review-adjudication-v1',{revision,dismissals:params.dismissals});
      }
      signal?.throwIfAborted(); const data={...summary(true,params.action === 'inspect'),...(retryRationale ? {retryRationale} : {})};return {content:[{type:'text',text:JSON.stringify(qualityReviewOutput(data,params.view === 'detailed',params.action === 'assess'))}],details:data};
    }
  });
  return api;
}
