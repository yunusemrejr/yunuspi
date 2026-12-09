import { createHash } from 'node:crypto';
import { normalizeVerdict, TASTE_SECTIONS } from './creative-qa.ts';

type Capture = { runId: string; source: string; originalSource?: string; surface?: string; revision: string; consistent?: boolean; file: string; sections: any[]; dom?: any; errors?: any[]; responsiveHash?: string };
type Run = { capture: Capture; stamp: string; imageHash: string; seen: boolean };
type Obligation = { id: string; revision: string; state: string; line: string };

/** Evidence owned by art-direction, independent of skills and the executing
 * provider. Measurements, delivered pixels and judgments are distinct facts. */
/** The advertised capture ranges (narrow, mobile, tablet, desktop): a matrix must hold a recorded capture inside each. */
const VIEWPORT_RANGES: Array<[number, number]> = [[0, 360], [361, 599], [600, 1023], [1024, Infinity]];

export function createCreativeEvidence(options: { available?: (tool: string) => boolean } = {}) {
  // Whether this session has the tool that produces an obligation's evidence; unknown means yes.
  const available = options.available ?? (() => true);
  const changes = new Map<string, { hash: string; kind: 'ui' | 'svg' }>();
  const runs = new Map<string, Run>();
  const matrices = new Map<string, { stamp: string; kind: 'ui' | 'svg'; widths: number[]; status: string; imageHash: string; seen: boolean; findings: string[]; file?: string; limited?: boolean }>();
  const judgments = new Map<string, { stamp: string; kind: 'ui' | 'svg'; blocking: number; source: string; controls: number }>();
  const geometry = new Map<string, { stamp: string; failures: number }>();
  const interactions = new Map<string, { stamp: string; actions: Set<string> }>();
  let workspace = '', seen = '', direction = 'null', overflow = false;
  // The local files the reviewed pages asked for, each with the identity it had when first seen. While every review
  // could name its files, evidence goes stale when one of them changes; once one could not, any workspace change counts.
  const loaded = new Map<string, string>();
  let unnamed = false, moved = 0;
  let revision: string | undefined;
  const stamp = () => revision ??= createHash('sha256').update(JSON.stringify([workspace, direction, [...changes].sort()])).digest('hex').slice(0, 20);
  const current = (entry: { stamp: string } | undefined) => entry?.stamp === stamp();
  const interactionKey = (source: string) => /^https?:\/\//i.test(source) ? createHash('sha256').update(new URL(source).href).digest('hex') : source;
  const surfaces = (kind: 'ui' | 'svg') => {
    const entries = [...changes].filter(([, row]) => row.kind === kind).map(([file]) => file);
    const sources = entries.filter(file => kind === 'svg' || /\.html?(?:[?#].*)?$/i.test(file));
    return sources.length ? sources : entries.length ? ['application'] : [];
  };
  const uiSource = (source: string, dom?: any) => dom?.documentType ? /^(text\/html|application\/xhtml\+xml)$/.test(dom.documentType) : !/\.svg(?:[?#].*)?$/i.test(source);
  const matching = <T>(map: Map<string, T>, source: string): T | undefined => source === 'application'
    ? [...map.values()].findLast(row => current(row as any) && (row as any).kind === 'ui') : (map.get(source) as any)?.kind === 'ui' ? map.get(source) : undefined;
  // A recorded entry for another revision: its obligation is stale, not new, so the reminder says so once and not again per edit.
  const earlier = (map: Map<string, { kind: 'ui' | 'svg' }>, source: string) => source === 'application' ? [...map.values()].some(row => row.kind === 'ui') : map.get(source)?.kind === 'ui';
  // An obligation whose evidence only a tool this session lacks could produce is not demanded; the missing tools are reported instead.
  const scan = () => {
    const rows: Obligation[] = [], missing = new Set<string>();
    const add = (id: string, state: string, line: string, ...needs: string[]) => {
      const lacking = needs.filter(tool => !available(tool));
      if (lacking.length) for (const tool of lacking) missing.add(tool);
      else rows.push({ id, revision: stamp(), state, line });
    };
    if (overflow) add('coverage', 'incomplete', 'UI change coverage exceeded 64 files; inspect the remaining scope and disclose incomplete verification.');
    for (const source of surfaces('ui')) {
      const matrix = matching(matrices, source);
      if (!current(matrix) || !VIEWPORT_RANGES.every(([min, max]) => matrix!.widths.some(w => w >= min && w <= max)))
        add(`responsive:${source}`, !current(matrix) && earlier(matrices, source) ? 'stale' : 'needs-capture', `${source}: run ui_explore at narrow (320px), mobile (390px), tablet (834px) and desktop (1024px or wider) on the final revision.`, 'ui_explore');
      // Incomplete only because DOM inspection hit its bounds (a 20k-row mail app always truncates) is a
      // disclosed limit the agent cannot repair: once the captured pixels are seen it holds nothing open.
      // A capped plan (too many states) stays open, since fewer states fix it.
      else if (matrix!.status === 'fail' || matrix!.status === 'incomplete' && !matrix!.limited) add(`responsive:${source}`, matrix!.status, `${source}: responsive measurements ${matrix!.status}; repair defects or disclose the precise unresolved coverage.`);
      else if (!matrix!.seen) add(`responsive:${source}`, 'needs-pixels', `${source}: inspect the responsive matrix pixels with read/vision or permitted image_understand; DOM measurements cannot judge mobile composition.`);
      const judgment = matching(judgments, source);
      if (!current(judgment) || judgment!.blocking) add(`visual:${source}`, !current(judgment) && earlier(judgments, source) ? 'stale' : 'unresolved', `${source}: visual review is missing, stale or unresolved; run visual_review, inspect pixels and record the measured rubric sections with runId (the taste agent judges the rest).`, 'visual_review');
      // Only the actual reviewed surface owns an interaction obligation; an
      // abandoned comparison capture cannot hold every future task open.
      const run = [...runs.values()].findLast(row => current(row) && uiSource(row.capture.source, row.capture.dom) && (source === 'application' || (row.capture.surface ?? row.capture.source) === source));
      const target = current(judgment) ? judgment : run ? { source: run.capture.source, controls: run.capture.dom?.controls } : undefined;
      if (target?.controls > 0) {
        const interaction = interactions.get(interactionKey(target.source));
        const done = current(interaction) ? interaction!.actions : new Set<string>();
        // Name the missing action itself: "verify the state" read as evaluate or a screenshot, and each such guess cost a refused completion.
        const missing = [!done.has('keyboard') && 'a Tab/Enter/Space/Escape key press', !done.has('verify') && 'a matching verify'].filter(Boolean);
        if (missing.length) add(`interaction:${source}`, 'unresolved', `${target.source}: browser_session on this revision still needs ${missing.join(' and ')} (evaluate and screenshots do not count; a tab opened before the last edit shows the old page until it is reloaded).`, 'browser_session');
      }
    }
    for (const source of surfaces('svg')) {
      const inspected = geometry.get(source);
      if (!current(inspected) || inspected!.failures) add(`geometry:${source}`, 'unresolved', `${source}: SVG geometry is missing, stale or has blocking defects; run svg_inspect action review and repair references, bounds and scaling.`, 'svg_inspect');
      const judgment = judgments.get(source);
      if (!current(judgment) || judgment!.blocking) add(`visual:${source}`, 'unresolved', `${source}: inspect intended-size SVG pixels and record the measured visual_review sections; geometry scores cannot establish legibility (the taste agent judges optical quality).`, 'visual_review');
    }
    return { rows: rows.slice(0, 10), missing };
  };
  const obligations = (): Obligation[] => scan().rows;
  return {
    stamp,
    changed: () => [...changes].map(([file, row]) => ({ file, ...row })),
    incompleteChangeCoverage() { overflow = true; },
    observe(file: string, hash: string, kind: 'ui' | 'svg') {
      if (hash === 'missing') {
        if (changes.delete(file)) revision = undefined;
        return;
      }
      const previous = changes.get(file);
      if (changes.size >= 64 && !previous) { overflow = true; return; }
      if (previous?.hash === hash && previous.kind === kind) return;
      changes.set(file, { hash, kind });
      revision = undefined;
    },
    /** A change somewhere in the workspace. It counts only while the files behind the reviews are not all known:
     * notes, a licence or a script no reviewed page loads cannot have altered what was reviewed. */
    workspace(token: string) {
      if (token === seen) return;
      seen = token;
      if ((unnamed || !loaded.size) && workspace !== token) {
        workspace = token;
        revision = undefined;
      }
    },
    /** The local files a review's page asked for, each with its identity now. Without them the review could not
     * name its files (a page served by something else, or too many requests). */
    loaded(files?: Record<string, string>) {
      const fresh = Object.entries(files ?? {}).filter(([file]) => !loaded.has(file));
      if (!files || loaded.size + fresh.length > 512) { unnamed = true; return; }
      for (const [file, identity] of fresh) loaded.set(file, identity);
    },
    loadedFiles: () => [...loaded.keys()],
    /** The identity a loaded file has now; a new one makes the evidence stale. */
    reloaded(file: string, identity: string) {
      if (!loaded.has(file) || loaded.get(file) === identity) return;
      loaded.set(file, identity);
      workspace = `loaded:${++moved}`;
      revision = undefined;
    },
    direction(token: string) {
      if (token === direction) return;
      direction = token;
      revision = undefined;
    },
    run(capture: Capture, imageHash: string, seen: boolean, capturedStamp = stamp()) {
      if (!capture.consistent || capturedStamp !== stamp() || !imageHash) throw Error('Capture revision changed or is unavailable; run visual_review again on the final source.');
      runs.set(capture.runId, { capture, stamp: capturedStamp, imageHash, seen });
      while (runs.size > 24) runs.delete(runs.keys().next().value!);
    },
    // An opaque run id already binds the source inside this session. Reusing
    // that identity still goes through record's revision and vision checks.
    sourceForRun(runId: string | undefined) {
      const capture = runs.get(runId ?? '')?.capture;
      return capture?.originalSource ?? capture?.source;
    },
    vision(imageHash: string) {
      for (const run of [...runs.values(), ...matrices.values()]) if (current(run) && run.imageHash === imageHash) run.seen = true;
    },
    matrix(source: string, report: any, capturedStamp = stamp(), imageHash = '', seen = false) {
      if (!report.consistent || capturedStamp !== stamp()) return;
      const widths = (report.cells ?? []).filter((c: any) => c.ok && c.dom?.available).map((c: any) => c.width);
      matrices.delete(source);
      const limited = report.status === 'incomplete' && report.plan?.capped !== true && !(report.cells ?? []).some((c: any) => !c.ok);
      matrices.set(source, { stamp: capturedStamp, kind: uiSource(report.source ?? source, report.cells?.find((c: any) => c.ok)?.dom) ? 'ui' : 'svg', widths, status: report.status, imageHash, seen, findings: (report.findings ?? []).slice(0, 6), file: report.preview, limited });
      while (matrices.size > 24) matrices.delete(matrices.keys().next().value!);
    },
    geometry(source: string, failures: number) { geometry.set(source, { stamp: stamp(), failures }); while (geometry.size > 64) geometry.delete(geometry.keys().next().value!); },
    responsive(source: string) {
      const matrix = matching(matrices, source);
      return current(matrix) ? { widths: matrix!.widths, status: matrix!.status, findings: matrix!.findings, imageHash: matrix!.imageHash, file: matrix!.file } : undefined;
    },
    interaction(source: string, action: string, identity?: string) {
      const key = typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity) ? identity : interactionKey(source);
      const previous = interactions.get(key);
      const row = current(previous) ? previous! : { stamp: stamp(), actions: new Set<string>() };
      row.actions.add(action); interactions.set(key, row);
      while (interactions.size > 24) interactions.delete(interactions.keys().next().value!);
    },
    record(input: { runId?: string; source: string; revision: string; verdict: unknown; dismissals?: Array<{ id: string; reason: string }> }) {
      const run = runs.get(input.runId ?? '');
      if (!run || run.capture.source !== input.source) throw Error('Record needs runId from a matching visual_review run in this session.');
      if (!current(run) || input.revision !== run.capture.revision) throw Error('Source or dependencies changed after capture; re-run visual_review before recording.');
      const verdict = normalizeVerdict(input.verdict);
      for (const section of run.capture.sections) {
        const judged = verdict.sections.find(s => s.id === section.id);
        // The taste agent judges a taste section: the record needs no entry for it. A measured failure there still
        // needs repair or a dismissal, since a measurement is not a matter of taste.
        if (!judged && !TASTE_SECTIONS.has(section.id)) throw Error(`Record every measured rubric section, including ${section.id}; omitted evidence cannot approve quality.`);
        if (judged && section.needsVision && judged.verdict !== 'UNKNOWN' && !run.seen) throw Error('Visual judgment needs delivered pixels or image_understand evidence for this capture; the current route has not received them.');
        if (section.verdict === 'FAIL' && (!judged || judged.verdict !== 'FAIL' && judged.verdict !== 'UNKNOWN') && !input.dismissals?.some(d => d.id === section.id && d.reason.trim().length >= 20))
          throw Error(`Measured ${section.id} failure needs repair or an explicit evidence-based dismissal.`);
      }
      const responsive = verdict.sections.find(section => section.id === 'responsive');
      if (responsive && !['UNKNOWN', 'FAIL'].includes(responsive.verdict)) {
        const matrix = matching(matrices, run.capture.surface ?? (surfaces('ui').includes(input.source) ? input.source : 'application'));
        // The sheet has to show the page as it is now and has to have been looked at. Taken before or after this
        // capture, it is the same evidence; one taken after was not in the capture's rubric, so a failure it measured
        // is applied here.
        if (!current(matrix)) throw Error('Responsive judgment needs a ui_explore contact sheet of the page as it is now: run ui_explore on it, look at the sheet, then record again with the same runId.');
        if (!matrix!.seen) throw Error(`Responsive judgment needs the ui_explore contact sheet looked at${matrix!.file ? ` (${matrix!.file})` : ''}: read it or use image_understand, then record again with the same runId.`);
        if (matrix!.imageHash !== run.capture.responsiveHash && matrix!.status === 'fail' && !input.dismissals?.some(d => d.id === 'responsive' && d.reason.trim().length >= 20))
          throw Error('Measured responsive failure needs repair or an explicit evidence-based dismissal.');
      }
      if (run.capture.errors?.length && !input.dismissals?.some(d => d.id === 'load-errors' && d.reason.trim().length >= 20) && verdict.blocking === 0)
        throw Error('Capture has load/runtime errors; repair them or record a specific load-errors dismissal.');
      const surface = run.capture.surface ?? input.source;
      judgments.delete(surface);
      judgments.set(surface, { stamp: stamp(), kind: uiSource(input.source, run.capture.dom) ? 'ui' : 'svg', blocking: verdict.blocking, source: input.source, controls: run.capture.dom?.controls ?? 0 });
      while (judgments.size > 24) judgments.delete(judgments.keys().next().value!);
      return verdict;
    },
    gaps: () => obligations().map(row => row.line),
    verification: obligations,
    /** The tools whose absence retired an obligation, so the user can be told what was not checked and why. */
    unavailable: () => [...scan().missing].sort(),
  };
}
