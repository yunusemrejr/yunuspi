import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createCreativeEvidence } from '../agent/extensions/lib/creative-evidence.ts';
import { normalizeVerdict, summarizePageState, summarizeNoise, planUiMatrix } from '../agent/extensions/lib/creative-qa.ts';
import { collectVerificationReceipts } from '../agent/extensions/lib/continuation-notice.ts';

const capture = (overrides = {}) => ({ runId: 'run-1', source: 'index.html', revision: 'rev-1', consistent: true, file: 'capture.png', sections: [{ id: 'spacing', verdict: 'UNKNOWN', needsVision: true }], ...overrides });
const verdict = value => [{ id: 'spacing', verdict: value, evidence: ['Primary form owns the left column; secondary help is below it.'] }];

test('run identity recovers only this session source and does not bypass stale or mismatched evidence', () => {
  const evidence = createCreativeEvidence();
  evidence.run(capture(), 'png', true);
  assert.equal(evidence.sourceForRun('run-1'), 'index.html');
  assert.equal(evidence.sourceForRun('unknown'), undefined);
  assert.equal(createCreativeEvidence().sourceForRun('run-1'), undefined);
  evidence.run(capture({ runId: 'alias', originalSource: './index.html?view=preview#contact' }), 'png', true);
  assert.equal(evidence.sourceForRun('alias'), './index.html?view=preview#contact', 'revision lookup retains the original local path/URL spelling');
  assert.equal(evidence.record({ runId: 'alias', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }).blocking, 0, 'evidence still compares the canonical identity');
  assert.throws(() => evidence.record({ runId: 'run-1', source: 'other.html', revision: 'rev-1', verdict: verdict('PASS') }), /matching/);
  evidence.workspace('changed');
  assert.throws(() => evidence.record({ runId: 'run-1', source: evidence.sourceForRun('run-1'), revision: 'rev-1', verdict: verdict('PASS') }), /changed/);
});
test('once reviews have named the files their pages load, evidence goes stale with those files and not with the rest of the workspace', () => {
  const evidence = createCreativeEvidence();
  evidence.observe('index.html', 'h1', 'ui');
  const start = evidence.stamp();
  evidence.workspace('rev-1');
  assert.notEqual(evidence.stamp(), start, 'before any review has named its files, every change counts');
  const reviewed = evidence.stamp();
  evidence.loaded({ '/site/index.html': 'a', '/site/styles.css': 'b', '/site/absent.js': 'missing' });
  assert.equal(evidence.stamp(), reviewed, 'naming the files is not a change');
  evidence.workspace('rev-2');
  assert.equal(evidence.stamp(), reviewed, 'a change elsewhere in the workspace');
  evidence.reloaded('/site/styles.css', 'b');
  evidence.reloaded('/site/never-loaded.css', 'z');
  assert.equal(evidence.stamp(), reviewed, 'the same bytes, and a file no page loaded');
  evidence.reloaded('/site/styles.css', 'b2');
  assert.notEqual(evidence.stamp(), reviewed, 'a loaded file changed');
  let last = evidence.stamp();
  evidence.reloaded('/site/absent.js', 'c');
  assert.notEqual(evidence.stamp(), last, 'a file the page asked for and did not get now exists');
  last = evidence.stamp();
  evidence.loaded({ '/site/styles.css': 'b3' });
  assert.equal(evidence.stamp(), last, 'a later review keeps the identity the earlier one saw');
  evidence.reloaded('/site/styles.css', 'b3');
  assert.notEqual(evidence.stamp(), last, 'so a file that changed between two reviews makes the earlier one stale');
  last = evidence.stamp();
  evidence.loaded(undefined);
  assert.equal(evidence.stamp(), last);
  evidence.workspace('rev-3');
  assert.notEqual(evidence.stamp(), last, 'after a review that could not name its files, every change counts again');
  last = evidence.stamp();
  evidence.reloaded('/site/index.html', 'a2');
  assert.notEqual(evidence.stamp(), last, 'and the files already named still count');
});
test('more loaded files than can be watched count as a review that could not name them', () => {
  const evidence = createCreativeEvidence();
  evidence.loaded({ '/site/index.html': 'a' });
  evidence.workspace('rev-1');
  const reviewed = evidence.stamp();
  const parts = Object.fromEntries(Array.from({ length: 511 }, (_, index) => [`/site/part-${index}.js`, 'x']));
  evidence.loaded(parts);
  evidence.loaded(parts);
  evidence.workspace('rev-2');
  assert.equal(evidence.stamp(), reviewed, 'files named again are not counted twice');
  evidence.loaded({ '/site/one-more.js': 'x' });
  assert.equal(evidence.loadedFiles().length, 512);
  evidence.workspace('rev-3');
  assert.notEqual(evidence.stamp(), reviewed);
});
const matrix = (status = 'measured') => ({ consistent: true, status, cells: [320, 390, 834, 1440].map(width => ({ ok: true, width, dom: { available: true } })) });

test('real DOM schema preserves native controls, names, broken images and page overflow', () => {
  const facts = summarizePageState({ layout: { horizontalOverflowPx: 61 }, items: [
    { tag: 'button', name: '', bounds: { width: 18, height: 20 } },
    { tag: 'input', name: 'Customer', bounds: { width: 200, height: 44 } },
    { tag: 'img', alt: null, image: { loadState: 'unavailable' } },
    { tag: 'img', alt: '', image: { loadState: 'loaded' } },
  ] });
  assert.equal(facts.scopeOverflowPx, 61);
  assert.equal(facts.controls, 2); assert.equal(facts.unnamedControls, 1); assert.equal(facts.smallTargets, 1);
  assert.equal(facts.images, 2); assert.equal(facts.missingAlt, 1); assert.equal(facts.brokenImages, 1);
  assert.equal(facts.available, true); assert.equal(summarizePageState(undefined).available, false);
  assert.deepEqual(summarizeNoise({ findings: [{ kind: 'placeholder-copy', selector: 'main > p' }] }), [{ key: 'placeholder-copy', detail: 'main > p' }]);
});

test('capture budget cannot silently discard custom breakpoint widths', () => {
  const plan = planUiMatrix({ widths: [390, 375, 768, 1024], states: ['default', 'dark', 'reduced-motion', 'full'] });
  assert.equal(plan.capped, true);
  assert.deepEqual(plan.cells.filter(c => c.state === 'default').map(c => c.width), [320, 390, 834, 1440, 375, 768, 1024]);
  assert.equal(plan.cells.length, 12);
});

test('a fabricated, omitted, text-only, stale or changed-dependency verdict cannot approve UI', () => {
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  assert.throws(() => evidence.record({ source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }), /runId/);
  evidence.run(capture(), 'png-hash', false);
  assert.throws(() => evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: [{ id: 'accessibility', verdict: 'PASS', evidence: ['4.8:1'] }] }), /every measured rubric section, including spacing/);
  assert.throws(() => evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }), /delivered pixels/);
  evidence.vision('other-image');
  assert.throws(() => evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }), /delivered pixels/);
  evidence.vision('png-hash');
  assert.equal(evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }).blocking, 0);
  evidence.observe('styles.css', 'new-css', 'ui');
  assert.throws(() => evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }), /dependencies changed/);
  assert.ok(evidence.gaps().some(line => line.includes('stale')));
});

test('taste sections are the taste agent\'s: not required, never approving, never blocking; measured failures still hold', () => {
  const sections = [
    { id: 'spacing', verdict: 'PASS' },
    { id: 'hierarchy', verdict: 'UNKNOWN', owner: 'taste' },
    { id: 'slop', verdict: 'WARN', owner: 'taste' },
  ];
  const measured = [{ id: 'spacing', verdict: 'PASS', evidence: ['8px grid holds across the page.'] }];
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  evidence.run(capture({ sections }), 'png', true);
  const recorded = evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: measured });
  assert.deepEqual([recorded.blocking, recorded.improvements, recorded.sections.map(s => s.id), recorded.taste], [0, 0, ['spacing'], []], 'a taste section needs no entry');
  const opinion = evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: [...measured,
    { id: 'hierarchy', verdict: 'FAIL', evidence: ['Cards compete with the hero.'] }, { id: 'slop', verdict: 'UNKNOWN', evidence: ['Pill row looks stock.'] }] });
  assert.deepEqual([opinion.blocking, opinion.improvements, opinion.sections.map(s => s.id), opinion.taste], [0, 0, ['spacing'], ['hierarchy', 'slop']], 'the main model\'s opinion on taste neither blocks nor is kept');
  assert.equal(normalizeVerdict([{ id: 'typography', verdict: 'FAIL', evidence: ['Body copy is 9px.'] }, ...measured]).blocking, 0);
  assert.equal(evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: [{ id: 'spacing', verdict: 'FAIL', evidence: ['Gutters differ: 3px, 7px, 19px.'] }] }).blocking, 1, 'a measured failure blocks');
  const failing = createCreativeEvidence(); failing.observe('index.html', 'h1', 'ui');
  failing.run(capture({ sections: [...sections, { id: 'direction', verdict: 'FAIL', owner: 'taste' }] }), 'png', true);
  assert.throws(() => failing.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: measured }), /Measured direction failure needs repair/, 'a measured failure needs repair or a dismissal even in a taste-owned section');
  failing.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: measured, dismissals: [{ id: 'direction', reason: 'The avoid-list hit is the intentional pill row shown in the crop.' }] });
});

test('UNKNOWN, measured failures, incomplete capture and uninspected responsive pixels remain open', () => {
  assert.equal(normalizeVerdict(verdict('UNKNOWN')).blocking, 1);
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  evidence.run(capture({ sections: [{ id: 'spacing', verdict: 'FAIL', needsVision: true }] }), 'png', true);
  assert.throws(() => evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') }), /dismissal/);
  evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS'), dismissals: [{ id: 'spacing', reason: 'The sampled overlap belongs to the intentional scroll container shown in the crop.' }] });
  evidence.matrix('index.html', matrix(), evidence.stamp(), 'matrix-png');
  assert.ok(evidence.gaps().some(line => line.includes('responsive matrix pixels')));
  evidence.vision('matrix-png'); assert.deepEqual(evidence.gaps(), []);
  evidence.matrix('index.html', { ...matrix('incomplete'), plan: { capped: true } }, evidence.stamp(), 'matrix-png', true);
  assert.ok(evidence.gaps().some(line => line.includes('incomplete')), 'a capped matrix stays open: fewer states complete it');
  evidence.matrix('index.html', matrix('incomplete'), evidence.stamp(), 'limited-png');
  assert.ok(evidence.gaps().some(line => line.includes('responsive matrix pixels')), 'an inspection-limited matrix still needs its pixels seen');
  evidence.vision('limited-png');
  assert.deepEqual(evidence.gaps(), [], 'DOM inspection bounds the agent cannot repair hold nothing open once the pixels are seen');
  assert.throws(() => evidence.run(capture({ consistent: false }), 'png', true), /revision changed/);
});

test('served entrypoint requires keyboard and a successful state verification; plain snapshots do not pass', () => {
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  const url = 'http://localhost:8000/';
  evidence.run(capture({ source: url, surface: 'index.html', dom: { controls: 2 } }), 'png', true);
  evidence.matrix('index.html', matrix(), evidence.stamp(), 'matrix', true);
  evidence.record({ runId: 'run-1', source: url, revision: 'rev-1', verdict: verdict('PASS') });
  evidence.interaction(url, 'snapshot');
  assert.ok(evidence.gaps().some(line => line.includes('key press and a matching verify')), 'a snapshot is neither of the two');
  evidence.interaction(url, 'keyboard');
  assert.ok(evidence.gaps().some(line => line.includes('still needs a matching verify')), 'only the action still missing is named');
  evidence.interaction(url, 'verify'); assert.deepEqual(evidence.gaps(), []);
  evidence.workspace('new-tree'); assert.ok(evidence.gaps().some(line => line.includes('final revision')));
});

test('separate entry pages and SVGs retain their own missing evidence', () => {
  const evidence = createCreativeEvidence(); evidence.observe('one.html', 'a', 'ui'); evidence.observe('two.html', 'b', 'ui'); evidence.observe('icon.svg', 'c', 'svg');
  evidence.matrix('one.html', matrix(), evidence.stamp(), 'matrix', true);
  evidence.run(capture({ source: 'one.html' }), 'png', true);
  evidence.record({ runId: 'run-1', source: 'one.html', revision: 'rev-1', verdict: verdict('PASS') });
  const gaps = evidence.gaps();
  assert.ok(!gaps.some(line => line.startsWith('one.html')));
  assert.ok(gaps.some(line => line.startsWith('two.html')));
  assert.ok(gaps.some(line => line.includes('SVG geometry')));
});

test('each verification obligation has its own identity and deleting a surface retires its checks', () => {
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  const obligations = evidence.verification();
  assert.deepEqual(obligations.map(row => row.id), ['responsive:index.html', 'visual:index.html']);
  assert.equal(new Set(obligations.map(row => row.id)).size, obligations.length);
  evidence.observe('index.html', 'unavailable', 'ui'); assert.ok(evidence.gaps().length > 0);
  evidence.observe('index.html', 'missing', 'ui'); assert.deepEqual(evidence.gaps(), []);
});

test('creative verification computes one revision digest until its revision inputs change', t => {
  const hashing = t.mock.method(crypto, 'createHash');
  syncBuiltinESMExports();
  try {
    const evidence = createCreativeEvidence();
    for (let i = 0; i < 64; i++) evidence.observe(`page-${i}.html`, 'original', 'ui');
    const rows = evidence.verification();
    assert.equal(rows.length, 10);
    const revision = rows[0].revision;
    for (let i = 0; i < 5; i++) {
      evidence.observe('page-0.html', 'original', 'ui');
      assert.deepEqual(evidence.verification(), rows);
    }
    assert.equal(hashing.mock.callCount(), 1);
    evidence.observe('page-0.html', 'revised', 'ui');
    assert.notEqual(evidence.verification()[0].revision, revision);
    assert.equal(hashing.mock.callCount(), 2);
    evidence.observe('page-0.html', 'original', 'ui');
    assert.deepEqual(evidence.verification(), rows);
    assert.equal(hashing.mock.callCount(), 3);
  } finally {
    hashing.mock.restore();
    syncBuiltinESMExports();
  }
});

test('creative context reuses unchanged source digests and invalidates evidence across filesystem changes', async t => {
  const { default: artDirection } = await import('../agent/extensions/art-direction.ts');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'creative-context-digests-')));
  const workspaces = [path.join(root, 'one'), path.join(root, 'two')];
  const paths = workspaces.map(cwd => path.join(cwd, 'index.html'));
  const contexts = workspaces.map(cwd => ({ cwd, sessionManager: { getSessionId: () => 'fixture' } }));
  const [first, second] = contexts;
  const [file, other] = paths;
  const hooks = new Map();
  const receipts = new Map();
  const update = (name, event, ctx) => hooks.get(name)(event, ctx);
  artDirection({ on: (name, fn) => hooks.set(name, fn), registerTool() {}, events: { on: (name, fn) => receipts.set(name, fn) } });
  t.after(async () => { await update('session_shutdown', {}, first); await fs.rm(root, { recursive: true, force: true }); });
  const fixedTime = new Date('2025-01-01T00:00:00Z');
  const put = async (target, value) => {
    await fs.writeFile(target, `<html><main>${value}</main></html>`);
    await fs.utimes(target, fixedTime, fixedTime);
  };
  for (const cwd of workspaces) await fs.mkdir(cwd);
  await put(file, 'a');
  await put(other, 'z');
  const open = fs.open;
  const stat = fs.stat;
  const reads = [];
  const stats = [];
  let rewriteAfterRead;
  let growBeforeOpen = false;
  let aliasBeforeStat = false;
  const displaced = path.join(first.cwd, 'original');
  t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === file && growBeforeOpen) {
      growBeforeOpen = false;
      await fs.appendFile(file, Buffer.alloc(4 * 1024 * 1024));
    }
    const handle = await open(target, ...args);
    if (!paths.includes(target)) return handle;
    const read = handle.read.bind(handle);
    handle.read = async (...params) => {
      const result = await read(...params);
      reads.push(target);
      if (target === file && rewriteAfterRead) {
        const value = rewriteAfterRead;
        rewriteAfterRead = undefined;
        await put(file, value);
      }
      return result;
    };
    return handle;
  });
  t.mock.method(fs, 'stat', async (target, ...args) => {
    if (paths.includes(target)) stats.push(target);
    if (target === file && aliasBeforeStat) {
      aliasBeforeStat = false;
      await fs.rename(file, displaced);
      await fs.symlink(other, file);
    }
    return stat(target, ...args);
  });
  const revision = ctx => collectVerificationReceipts(10, ctx.sessionManager)[0]?.revision;
  const messages = [{ role: 'user', content: 'Inspect the fixture UI.', timestamp: 1 }];
  const render = ctx => update('context', { messages }, ctx);
  const observe = async (ctx, target) => {
    const toolCallId = 'fixture-write';
    await update('tool_call', { toolName: 'write', toolCallId, input: { path: target } }, ctx);
    await update('tool_result', { toolName: 'write', toolCallId, isError: false }, ctx);
  };

  await update('session_start', {}, first);
  await observe(first, file);
  assert.deepEqual(reads, [file], 'observation reads the changed file once');
  assert.deepEqual(stats, [file, file, file], 'stat before and after the read and one post-mutation refresh');
  for (let i = 0; i < 3; i++) await receipts.get('project-source-observed')({ ctx: first, revision: 1, tree: 'fixture', complete: true, paths: [file] });
  assert.deepEqual(reads, [file], 'repeated workspace scan receipts reuse the unchanged source classification');
  const initial = revision(first);
  assert.ok(initial);
  const expected = await render(first);
  assert.match(expected.messages.at(-1).content, /index\.html/);
  // The reminder is said when the obligation arises and again only when its state changes.
  for (let i = 0; i < 5; i++) assert.equal(await render(first), undefined);
  assert.equal(revision(first), initial);
  assert.deepEqual(reads, [file], 'unchanged contexts do not read source bytes');

  const before = await stat(file, { bigint: true });
  await put(file, 'b');
  const after = await stat(file, { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  await render(first);
  const rewritten = revision(first);
  assert.notEqual(rewritten, initial, 'restored mtime cannot keep old evidence current');
  assert.deepEqual(reads, [file, file]);

  const replacement = path.join(first.cwd, 'replacement');
  await put(replacement, 'c');
  await fs.rename(replacement, file);
  assert.notEqual((await stat(file, { bigint: true })).ino, after.ino);
  await render(first);
  const replaced = revision(first);
  assert.notEqual(replaced, rewritten);
  assert.deepEqual(reads, [file, file, file]);

  await put(file, 'd');
  rewriteAfterRead = 'e';
  await render(first);
  const interrupted = revision(first);
  await render(first);
  const refreshed = revision(first);
  assert.notEqual(refreshed, interrupted, 'an overlapping read does not cache the digest of a superseded file version');
  assert.equal(reads.length, 5);

  await put(file, 'g');
  growBeforeOpen = true;
  await render(first);
  assert.equal(reads.length, 5, 'a file that grew past its cap is rejected before reading');

  await put(file, 'h');
  aliasBeforeStat = true;
  await render(first);
  assert.equal(reads.length, 5, 'a late symlink outside the workspace is rejected before reading');
  await fs.unlink(file);
  await fs.rename(displaced, file);

  await update('session_start', {}, second);
  assert.equal(await render(second), undefined, 'the other workspace does not inherit verification state');
  await observe(second, other);
  assert.equal(reads.at(-1), other);
  await put(file, 'f');
  await update('session_start', {}, first);
  await render(first);
  const returned = revision(first);
  assert.notEqual(returned, refreshed);
  assert.equal(reads.at(-1), file);
  await fs.unlink(file);
  assert.equal(await render(first), undefined);
  assert.equal(revision(first), undefined, 'deleted surfaces retire their verification obligations');
});

test('SVG captures cannot approve application UI and abandoned alternatives do not own its task', () => {
  const evidence = createCreativeEvidence(); evidence.observe('App.tsx', 'h1', 'ui');
  evidence.matrix('icon.svg', { ...matrix(), source: 'icon.svg' }, evidence.stamp(), 'svg-matrix', true);
  evidence.run(capture({ source: 'icon.svg', dom: { documentType: 'image/svg+xml' } }), 'svg', true);
  evidence.record({ runId: 'run-1', source: 'icon.svg', revision: 'rev-1', verdict: verdict('PASS') });
  assert.equal(evidence.gaps().length, 2);
  const source = 'http://localhost/app';
  evidence.matrix(source, { ...matrix(), source }, evidence.stamp(), 'ui-matrix', true);
  evidence.run(capture({ runId: 'chosen', source, dom: { controls: 2, documentType: 'text/html' } }), 'ui', true);
  evidence.record({ runId: 'chosen', source, revision: 'rev-1', verdict: verdict('PASS') });
  evidence.interaction(source, 'keyboard'); evidence.interaction(source, 'verify');
  evidence.run(capture({ runId: 'unused', source: 'http://localhost/alternative', dom: { controls: 2 } }), 'alternative', true);
  assert.deepEqual(evidence.gaps(), []);
});

test('desktop pixels cannot substitute for a current responsive visual judgment', () => {
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  const sections = [{ id: 'responsive', verdict: 'UNKNOWN', needsVision: true }];
  const record = { runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: [{ id: 'responsive', verdict: 'PASS', evidence: ['Narrow controls remain legible and the form reflows into one column.'] }] };
  evidence.run(capture({ sections }), 'desktop', true);
  assert.throws(() => evidence.record(record), /contact sheet of the page as it is now/);
  evidence.matrix('index.html', matrix(), evidence.stamp(), 'matrix');
  assert.throws(() => evidence.record(record), /contact sheet looked at/, 'a sheet nobody looked at judges nothing');
  evidence.matrix('index.html', matrix(), evidence.stamp(), 'matrix', true);
  assert.equal(evidence.record(record).blocking, 0, 'a sheet taken and inspected after the capture is the same evidence as one taken before');
  evidence.run(capture({ sections, responsiveHash: 'matrix' }), 'desktop', true);
  assert.equal(evidence.record(record).blocking, 0);
  // A sheet taken after the capture was not in its rubric: a failure it measured still binds the verdict.
  evidence.matrix('index.html', matrix('fail'), evidence.stamp(), 'failing', true);
  assert.throws(() => evidence.record(record), /Measured responsive failure needs repair/);
  assert.equal(evidence.record({ ...record, dismissals: [{ id: 'responsive', reason: 'The measured overflow is the price table, which scrolls sideways by design.' }] }).blocking, 0);
  // A sheet of an earlier state of the page is no evidence for this one.
  evidence.workspace('edited');
  evidence.run(capture({ sections }), 'desktop', true);
  assert.throws(() => evidence.record(record), /contact sheet of the page as it is now/);
});

test('interaction identity retains query and fragment state without exposing URL parameters', () => {
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  const source = 'http://localhost/app?screen=customer#contact';
  evidence.matrix('index.html', matrix(), evidence.stamp(), 'matrix', true);
  evidence.run(capture({ source, surface: 'index.html', dom: { controls: 2 } }), 'png', true);
  evidence.record({ runId: 'run-1', source, revision: 'rev-1', verdict: verdict('PASS') });
  evidence.interaction('http://localhost/app?screen=other', 'keyboard'); evidence.interaction('http://localhost/app?screen=other', 'verify');
  assert.ok(evidence.gaps().some(line => line.includes('key press and a matching verify')), 'another screen proves nothing about this one');
  evidence.interaction(source, 'keyboard'); evidence.interaction(source, 'verify');
  assert.deepEqual(evidence.gaps(), []);
});

test('a responsive matrix must hold a recorded capture in every advertised viewport range', () => {
  const cells = widths => ({ consistent: true, status: 'measured', cells: widths.map(width => ({ ok: true, width, dom: { available: true } })) });
  const open = widths => {
    const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
    evidence.run(capture(), 'png', true);
    evidence.matrix('index.html', cells(widths), evidence.stamp(), 'matrix', true);
    return evidence.verification().filter(row => row.id === 'responsive:index.html');
  };
  assert.equal(open([320, 1024]).length, 1, 'only the narrowest and widest captures leave mobile and tablet open');
  assert.match(open([320, 1024])[0].line, /mobile \(390px\), tablet \(834px\) and desktop/);
  assert.equal(open([320, 390, 1440]).length, 1, 'no tablet capture');
  assert.equal(open([320, 834, 1440]).length, 1, 'no mobile capture');
  assert.equal(open([390, 834, 1440]).length, 1, 'no narrow capture');
  assert.equal(open([320, 390, 834, 1440]).length, 0, 'the default matrix covers every range');
  assert.equal(open([360, 599, 600, 1024]).length, 0, 'the range edges count');
});

test('an obligation is demanded only when this session has a tool that can produce its evidence', () => {
  const evidence = createCreativeEvidence({ available: tool => tool !== 'ui_explore' && tool !== 'browser_session' });
  evidence.observe('index.html', 'h1', 'ui');
  assert.deepEqual(evidence.verification().map(row => row.id), ['visual:index.html'], 'the page review stays: visual_review exists');
  assert.ok(evidence.gaps().every(line => !/ui_explore|browser_session/.test(line)), 'no line names a tool the session lacks');
  assert.deepEqual(evidence.unavailable(), ['ui_explore'], 'the retired obligation is reported by the tool that was missing');
  const all = createCreativeEvidence();
  all.observe('index.html', 'h1', 'ui');
  assert.deepEqual(all.unavailable(), []);
  assert.equal(all.verification().length, 2);
  const none = createCreativeEvidence({ available: () => false });
  none.observe('index.html', 'h1', 'ui'); none.observe('icon.svg', 'h2', 'svg');
  assert.deepEqual(none.gaps(), [], 'with nothing able to produce the evidence, nothing is demanded');
  assert.deepEqual(none.unavailable(), ['svg_inspect', 'ui_explore', 'visual_review']);
});

test('an obligation whose evidence went stale is told apart from one that was never met', () => {
  const evidence = createCreativeEvidence(); evidence.observe('index.html', 'h1', 'ui');
  const states = () => Object.fromEntries(evidence.verification().map(row => [row.id, row.state]));
  assert.equal(states()['responsive:index.html'], 'needs-capture');
  evidence.matrix('index.html', matrix(), evidence.stamp(), 'matrix', true);
  evidence.run(capture(), 'png', true);
  evidence.record({ runId: 'run-1', source: 'index.html', revision: 'rev-1', verdict: verdict('PASS') });
  assert.deepEqual(states(), {}, 'met');
  evidence.observe('index.html', 'h2', 'ui');
  assert.deepEqual(states(), { 'responsive:index.html': 'stale', 'visual:index.html': 'stale' }, 'an edit after the evidence');
  evidence.observe('index.html', 'h3', 'ui');
  assert.deepEqual(states(), { 'responsive:index.html': 'stale', 'visual:index.html': 'stale' }, 'a further edit does not change the state');
});
