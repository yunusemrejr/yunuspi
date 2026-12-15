import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = path.resolve(import.meta.dirname, '../agent/extensions/lib/taste-ledger.ts');
const {
  TASTE_HASH_MAX_BYTES, TASTE_MAX_FILES, TASTE_ROUNDS, TASTE_OUTAGE_STARTS, TASTE_VERDICT_ENTRY,
  createTasteLedger, sharedTasteLedger, resetSharedTasteLedger,
  recordTasteMutation, forgetTasteMutation, tasteCoverage, tasteReceipts, tasteReceiptLines,
} = await import(pathToFileURL(modulePath));

const AT = '2026-12-06T12:00:00.000Z';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'taste-ledger-'));
}

let sessionCounter = 0;
function sessionFile(root, entries) {
  const file = path.join(root, `child-${++sessionCounter}-${randomUUID()}.jsonl`);
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  return file;
}

const looked = [{ target: 'src/App.css', note: 'hero and body, at 360 and 1280' }];

function directionEntry(data = {}) {
  return {
    type: 'custom',
    customType: TASTE_VERDICT_ENTRY,
    data: {
      mode: 'direction',
      summary: 'Calm editorial system on warm paper',
      decisions: [{ area: 'type', choice: 'one serif display face', why: 'the subject is documentary' }],
      evidence: { looked, sources: [{ url: 'https://example.com/gallery/a', take: 'spacing rhythm' }] },
      at: AT,
      ...data,
    },
  };
}

function verdictEntry(verdict, data = {}) {
  return {
    type: 'custom',
    customType: TASTE_VERDICT_ENTRY,
    data: {
      mode: 'verdict',
      verdict,
      summary: `${verdict} on the current files`,
      evidence: { looked, sources: [{ url: 'https://example.com/gallery/b', take: 'color logic' }] },
      files: ['src/App.css'],
      at: AT,
      ...(verdict === 'REVISE' ? { mustFix: [{ what: 'Weak hierarchy', where: 'hero', fix: 'one headline scale' }] } : {}),
      ...data,
    },
  };
}

function capture(ledger, root, entries, revisionAtLaunch = ledger.revision(), row = {}) {
  return ledger.capture({ agent: 'taste', sessionFile: sessionFile(root, entries), exitCode: 0, ...row }, revisionAtLaunch);
}

test('revision is a short sha256 over sorted path/identity and empty without files', () => {
  const ledger = createTasteLedger();
  assert.equal(ledger.revision(), '');
  const css = recordTasteMutation(ledger, 'src/App.css', { content: 'body{color:red}' });
  assert.equal(css.path, 'src/App.css');
  assert.equal(css.identity, sha256('body{color:red}'));
  assert.equal(css.bytes, Buffer.byteLength('body{color:red}'));
  assert.match(ledger.revision(), /^[a-f0-9]{16}$/);

  const left = createTasteLedger();
  const right = createTasteLedger();
  recordTasteMutation(left, 'src/A.css', { content: 'a' });
  recordTasteMutation(left, 'src/B.css', { content: 'b' });
  recordTasteMutation(right, 'src/B.css', { content: 'b' });
  recordTasteMutation(right, 'src/A.css', { content: 'a' });
  assert.equal(left.revision(), right.revision(), 'insertion order does not change the revision');

  const before = left.revision();
  recordTasteMutation(left, 'src/A.css', { content: 'changed' });
  assert.notEqual(left.revision(), before);
  recordTasteMutation(left, 'src/A.css', { content: 'a' });
  assert.equal(left.revision(), right.revision(), 'restoring the bytes restores the revision');

  forgetTasteMutation(left, 'src/A.css');
  assert.notEqual(left.revision(), before);
  forgetTasteMutation(left, 'src/B.css');
  assert.equal(left.revision(), '', 'an empty ledger has no revision');
  assert.equal(TASTE_HASH_MAX_BYTES, 50 * 1024 * 1024);
  assert.equal(TASTE_MAX_FILES, 256);
  assert.equal(TASTE_ROUNDS, 3);
});

test('files over the hash cap are identified by size and mtime', () => {
  const ledger = createTasteLedger();
  const content = 'x'.repeat(100);
  const first = recordTasteMutation(ledger, 'src/big.css', { content, maxBytes: 10, mtimeMs: 111 });
  assert.equal(first.bytes, 100);
  assert.equal(first.identity, '100:111');
  const revision = ledger.revision();
  recordTasteMutation(ledger, 'src/big.css', { content, maxBytes: 10, mtimeMs: 111 });
  assert.equal(ledger.revision(), revision, 'same size and mtime keeps the identity');
  recordTasteMutation(ledger, 'src/big.css', { content, maxBytes: 10, mtimeMs: 333 });
  assert.notEqual(ledger.revision(), revision, 'a new mtime makes the revision stale');
});

test('only the listed extensions count, and component formats need UI markup', () => {
  const ledger = createTasteLedger();
  const allowed = [
    'html', 'htm', 'css', 'scss', 'sass', 'less', 'styl', 'jsx', 'tsx', 'vue', 'svelte', 'astro',
    'mdx', 'hbs', 'handlebars', 'ejs', 'njk', 'liquid', 'pug', 'twig', 'erb', 'svg', 'png', 'jpg',
    'jpeg', 'webp', 'gif', 'avif', 'ico', 'mp4', 'webm', 'mov', 'mkv', 'wav', 'mp3', 'ogg', 'flac',
    'm4a', 'pptx', 'key', 'docx', 'pdf', 'odp', 'glb', 'gltf', 'usdz',
  ];
  for (const extension of allowed) {
    const body = ['jsx', 'tsx', 'vue', 'svelte', 'astro'].includes(extension)
      ? 'export const View = () => <section className="hero">Hello</section>;'
      : 'content';
    assert.ok(recordTasteMutation(ledger, `src/File.${extension}`, { content: body }), extension);
  }
  for (const extension of ['ts', 'js', 'mjs', 'json', 'md', 'txt', 'wat']) {
    assert.equal(recordTasteMutation(ledger, `src/File.${extension}`, { content: 'content' }), undefined, extension);
  }

  const marker = createTasteLedger();
  assert.equal(recordTasteMutation(marker, 'src/types.tsx', { content: 'export type Props = { title: string };' }), undefined);
  assert.ok(recordTasteMutation(marker, 'src/Hero.tsx', { content: 'export const Hero = () => <section className="hero"/>;' }));
  assert.equal(recordTasteMutation(marker, 'src/parser.jsx', { content: 'export const parse = (s) => s.split(",");' }), undefined);
  assert.ok(recordTasteMutation(marker, 'src/Card.vue', { content: '<template><div class="card">x</div></template>' }));
  assert.equal(recordTasteMutation(marker, 'src/logic.vue', { content: 'export default { data() { return {}; } };' }), undefined);
  assert.ok(recordTasteMutation(marker, 'src/Page.svelte', { content: '<main class="page">x</main>' }));
  assert.ok(recordTasteMutation(marker, 'src/Page.astro', { content: '---\nconst x = 1;\n---\n<section class="hero">x</section>' }));
});

test('only the named segments are excluded and dist stays reviewable', () => {
  const ledger = createTasteLedger();
  for (const file of [
    'node_modules/pkg/app.css', '.git/app.css', '.cache/app.css', 'coverage/app.css',
    '__snapshots__/app.css', 'fixtures/app.css', 'test/app.css', 'tests/app.css',
    'src/tests/Nested.css', 'src/coverage/Report.css',
  ]) {
    assert.equal(recordTasteMutation(ledger, file, { content: 'a' }), undefined, file);
  }
  for (const file of [
    'dist/app.css', 'src/app.css', 'src/testimony.css', 'src/fixture/app.css',
    'src/fixtures2/app.css', 'src/.cacheish/app.css', 'build/app.css',
  ]) {
    assert.ok(recordTasteMutation(ledger, file, { content: 'a' }), file);
  }
});

test('paths normalize, disk mutations are hashed, and deletions are removed', () => {
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src', 'App.css');
    fs.writeFileSync(file, 'body{color:red}');
    const ledger = createTasteLedger();
    const tracked = recordTasteMutation(ledger, 'src\\App.css', { cwd: root });
    assert.equal(tracked.path, 'src/App.css');
    assert.equal(tracked.identity, sha256('body{color:red}'));
    assert.equal(ledger.revision().length, 16);

    fs.writeFileSync(file, 'body{color:blue}');
    const changed = recordTasteMutation(ledger, 'src/App.css', { cwd: root });
    assert.notEqual(changed.identity, tracked.identity);

    assert.equal(forgetTasteMutation(ledger, './src/App.css', { cwd: root }), true);
    assert.equal(forgetTasteMutation(ledger, 'src/App.css', { cwd: root }), false);
    assert.equal(ledger.revision(), '');

    recordTasteMutation(ledger, 'src/App.css', { cwd: root });
    assert.notEqual(ledger.revision(), '');
    fs.rmSync(file);
    assert.equal(recordTasteMutation(ledger, 'src/App.css', { cwd: root }), undefined);
    assert.equal(ledger.revision(), '', 'a deleted file is removed from the revision');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('more than 256 files marks coverage incomplete instead of dropping silently', () => {
  const ledger = createTasteLedger();
  for (let index = 0; index < TASTE_MAX_FILES; index++) {
    assert.ok(recordTasteMutation(ledger, `src/Part${index}.css`, { content: `body{--n:${index}}` }));
  }
  const revision = ledger.revision();
  assert.equal(recordTasteMutation(ledger, 'src/OneMore.css', { content: 'body{}' }), undefined);
  assert.equal(ledger.revision(), revision);
  assert.equal(tasteCoverage(ledger), 'incomplete');
  const receipts = tasteReceipts(ledger);
  assert.equal(receipts[0].state, 'coverage-incomplete');
  assert.match(receipts[0].line, /coverage is incomplete/);
  assert.match(receipts[0].line, /256/);
});

test('a current PASS or NOT_TASTE closes; none, stale, REVISE and BLOCKED each report', () => {
  const root = tempRoot();
  try {
    const pass = createTasteLedger();
    recordTasteMutation(pass, 'src/App.css', { content: 'v1' });
    const passRecord = capture(pass, root, [verdictEntry('PASS')]);
    assert.equal(passRecord.mode, 'verdict');
    assert.equal(passRecord.verdict, 'PASS');
    assert.equal(passRecord.stale, false);
    assert.equal(passRecord.revision, pass.revision());
    assert.deepEqual(passRecord.looked, ['src/App.css']);
    assert.deepEqual(passRecord.sources, ['https://example.com/gallery/b']);
    assert.deepEqual(tasteReceipts(pass), []);
    assert.deepEqual(tasteReceiptLines(pass), []);

    const notTaste = createTasteLedger();
    recordTasteMutation(notTaste, 'src/App.css', { content: 'v1' });
    const notTasteRecord = capture(notTaste, root, [verdictEntry('NOT_TASTE', { omittedMustFix: 2 })]);
    assert.equal(notTasteRecord.omittedMustFix, undefined);
    assert.deepEqual(tasteReceipts(notTaste), []);

    const none = createTasteLedger();
    recordTasteMutation(none, 'src/App.css', { content: 'v1' });
    const noneReceipt = tasteReceipts(none)[0];
    assert.equal(noneReceipt.state, 'none');
    assert.match(noneReceipt.line, /No taste verdict/);

    const stale = createTasteLedger();
    recordTasteMutation(stale, 'src/App.css', { content: 'v1' });
    const old = capture(stale, root, [verdictEntry('PASS')], '0'.repeat(16));
    assert.equal(old.stale, true);
    const staleReceipt = tasteReceipts(stale)[0];
    assert.equal(staleReceipt.state, 'stale');
    assert.match(staleReceipt.line, /stale/);
    recordTasteMutation(stale, 'src/App.css', { content: 'v2' });
    assert.equal(stale.latest().stale, true, 'latest recomputes staleness against the current revision');

    const revise = createTasteLedger();
    recordTasteMutation(revise, 'src/App.css', { content: 'v1' });
    const reviseRecord = capture(revise, root, [verdictEntry('REVISE', { omittedMustFix: 3 })]);
    assert.equal(reviseRecord.omittedMustFix, 3);
    const reviseReceipt = tasteReceipts(revise)[0];
    assert.equal(reviseReceipt.state, 'revise');
    assert.deepEqual(reviseReceipt.mustFix, ['Weak hierarchy — hero — one headline scale']);
    assert.match(reviseReceipt.line, /Weak hierarchy/);
    assert.match(reviseReceipt.line, /capture a new verdict/);
    assert.match(reviseReceipt.line, /\(\+3 clipped\)/);

    const blocked = createTasteLedger();
    recordTasteMutation(blocked, 'src/App.css', { content: 'v1' });
    const blockedRecord = capture(blocked, root, [verdictEntry('BLOCKED', { summary: 'Brand direction conflicts with legal copy' })]);
    assert.equal(blockedRecord.reason, 'Brand direction conflicts with legal copy');
    const blockedReceipt = tasteReceipts(blocked)[0];
    assert.equal(blockedReceipt.state, 'blocked');
    assert.match(blockedReceipt.line, /BLOCKED: Brand direction conflicts/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('three overlapping REVISE rounds name every must-fix and tell the caller to ask', () => {
  const root = tempRoot();
  try {
    const ledger = createTasteLedger();
    recordTasteMutation(ledger, 'src/App.css', { content: 'round-0' });
    for (let round = 1; round <= TASTE_ROUNDS; round++) {
      recordTasteMutation(ledger, 'src/App.css', { content: `round-${round}` });
      const record = capture(ledger, root, [
        verdictEntry('REVISE', { files: ['src/App.css'], mustFix: [{ what: `issue ${round}`, where: 'hero', fix: `fix ${round}` }] }),
      ]);
      assert.equal(record.verdict, 'REVISE');
      assert.equal(record.stale, false);
      const receipt = tasteReceipts(ledger).find((row) => row.state === 'revise');
      if (round < TASTE_ROUNDS) {
        assert.doesNotMatch(receipt.line, /Report each open item/);
      } else {
        assert.match(receipt.line, /3 overlapping rounds/);
        assert.match(receipt.line, /Report each open item or ask the user/);
        assert.equal(receipt.mustFix.length, 3);
        for (let index = 1; index <= TASTE_ROUNDS; index++) assert.match(receipt.line, new RegExp(`issue ${index}`));
      }
    }
    const escalated = tasteReceipts(ledger).find((row) => row.state === 'revise');
    assert.deepEqual(escalated.mustFix, [
      'issue 1 — hero — fix 1',
      'issue 2 — hero — fix 2',
      'issue 3 — hero — fix 3',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed or unavailable child is fail-closed and a clean capture recovers', () => {
  const root = tempRoot();
  try {
    const ledger = createTasteLedger();
    recordTasteMutation(ledger, 'src/App.css', { content: 'v1' });

    assert.equal(ledger.capture({ agent: 'taste', exitCode: 1 }, ledger.revision()), undefined);
    assert.match(ledger.unavailable(), /exited with code 1/);
    assert.equal(tasteReceipts(ledger)[0].state, 'unavailable');
    assert.match(tasteReceipts(ledger)[0].line, /exited with code 1/);

    assert.equal(ledger.capture({ agent: 'taste', timedOut: true, sessionFile: sessionFile(root, [verdictEntry('PASS')]) }, ledger.revision()), undefined);
    assert.match(ledger.unavailable(), /timed out/);

    assert.equal(ledger.capture({ agent: 'taste', error: 'model unavailable' }, ledger.revision()), undefined);
    assert.match(ledger.unavailable(), /model unavailable/);

    assert.equal(ledger.capture({ agent: 'taste' }, ledger.revision()), undefined);
    assert.match(ledger.unavailable(), /no session file/);

    const recovered = capture(ledger, root, [verdictEntry('PASS')]);
    assert.equal(recovered.verdict, 'PASS');
    assert.equal(ledger.unavailable(), undefined);
    assert.deepEqual(tasteReceipts(ledger), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failed starts on one revision become an outage; timeouts, a new revision and a verdict clear the count', () => {
  const root = tempRoot();
  try {
    const ledger = createTasteLedger();
    recordTasteMutation(ledger, 'src/App.css', { content: 'v1' });
    const failStart = (row = { error: 'model not found' }) => ledger.capture({ agent: 'taste', ...row }, ledger.revision());
    assert.equal(TASTE_OUTAGE_STARTS, 2);

    failStart();
    assert.equal(tasteReceipts(ledger)[0].state, 'unavailable');
    failStart({ exitCode: 1 });
    const outage = tasteReceipts(ledger);
    assert.equal(outage.length, 1);
    assert.equal(outage[0].state, 'outage');
    assert.match(outage[0].line, /outage, not a verdict.*\(2 failed starts\).*exited with code 1/);
    assert.match(ledger.unavailable(), /exited with code 1/);

    recordTasteMutation(ledger, 'src/App.css', { content: 'v2' });
    assert.equal(tasteReceipts(ledger)[0].state, 'unavailable', 'new work is not covered by the old outage');
    failStart({ timedOut: true });
    failStart();
    assert.equal(tasteReceipts(ledger)[0].state, 'unavailable', 'a child that ran and timed out breaks the run of failed starts');
    failStart();
    assert.equal(tasteReceipts(ledger)[0].state, 'outage');

    capture(ledger, root, [verdictEntry('PASS')]);
    assert.deepEqual(tasteReceipts(ledger), []);
    failStart();
    assert.equal(tasteReceipts(ledger)[0].state, 'unavailable', 'a recovered review starts counting again');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('child JSONL capture reads the last custom entry and ignores finalOutput', () => {
  const root = tempRoot();
  try {
    const ledger = createTasteLedger();
    recordTasteMutation(ledger, 'src/App.css', { content: 'v1' });
    const file = sessionFile(root, [
      { type: 'session', version: 1 },
      verdictEntry('REVISE'),
      verdictEntry('PASS'),
      { type: 'finalOutput', finalOutput: JSON.stringify({ mode: 'verdict', verdict: 'BLOCKED' }), text: 'pass, looks done' },
    ]);
    const record = ledger.capture({ agent: 'taste', sessionFile: file, exitCode: 0 }, ledger.revision());
    assert.equal(record.verdict, 'PASS', 'the last custom entry wins and the final output is not a verdict');

    const onlyOutput = createTasteLedger();
    recordTasteMutation(onlyOutput, 'src/App.css', { content: 'v1' });
    const outputFile = sessionFile(root, [{ type: 'finalOutput', finalOutput: JSON.stringify({ mode: 'verdict', verdict: 'PASS' }) }]);
    assert.equal(onlyOutput.capture({ agent: 'taste', sessionFile: outputFile, exitCode: 0 }, onlyOutput.revision()), undefined);
    assert.match(onlyOutput.unavailable(), /recorded no taste-verdict-v1 entry/);

    const invalid = createTasteLedger();
    recordTasteMutation(invalid, 'src/App.css', { content: 'v1' });
    const invalidFile = sessionFile(root, [verdictEntry('PASS'), verdictEntry('MAYBE')]);
    assert.equal(invalid.capture({ agent: 'taste', sessionFile: invalidFile, exitCode: 0 }, invalid.revision()), undefined);
    assert.match(invalid.unavailable(), /last taste-verdict-v1 entry is invalid/);
    assert.match(invalid.unavailable(), /MAYBE/);

    const reviseWithoutFix = createTasteLedger();
    recordTasteMutation(reviseWithoutFix, 'src/App.css', { content: 'v1' });
    const noFixFile = sessionFile(root, [{ type: 'custom', customType: TASTE_VERDICT_ENTRY, data: { mode: 'verdict', verdict: 'REVISE', summary: 'x', evidence: { looked }, at: AT } }]);
    assert.equal(reviseWithoutFix.capture({ agent: 'taste', sessionFile: noFixFile, exitCode: 0 }, reviseWithoutFix.revision()), undefined);
    assert.match(reviseWithoutFix.unavailable(), /REVISE needs at least one mustFix/);

    const broken = createTasteLedger();
    recordTasteMutation(broken, 'src/App.css', { content: 'v1' });
    const brokenFile = path.join(root, 'broken.jsonl');
    fs.writeFileSync(brokenFile, `${JSON.stringify(verdictEntry('PASS'))}\n{"truncated":\n`);
    assert.equal(broken.capture({ agent: 'taste', sessionFile: brokenFile, exitCode: 0 }, broken.revision()), undefined);
    assert.match(broken.unavailable(), /malformed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a bounded tail still finds the verdict in a large child log', () => {
  const root = tempRoot();
  try {
    const ledger = createTasteLedger();
    recordTasteMutation(ledger, 'src/App.css', { content: 'v1' });
    const padding = Array.from({ length: 2400 }, (_, index) => JSON.stringify({ type: 'message', index, text: 'x'.repeat(240) })).join('\n');
    const file = path.join(root, 'large.jsonl');
    fs.writeFileSync(file, `${padding}\n${JSON.stringify(verdictEntry('PASS'))}\n`);
    assert.ok(fs.statSync(file).size > 512 * 1024);
    const record = ledger.capture({ agent: 'taste', sessionFile: file, exitCode: 0 }, ledger.revision());
    assert.equal(record.verdict, 'PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a direction record fires listeners and becomes the current direction', () => {
  const root = tempRoot();
  try {
    const ledger = createTasteLedger();
    recordTasteMutation(ledger, 'src/App.css', { content: 'v1' });
    const seen = [];
    const off = ledger.onDirection((direction) => seen.push(direction));
    const record = capture(ledger, root, [directionEntry()]);
    assert.equal(record.mode, 'direction');
    assert.equal(record.verdict, undefined);
    assert.deepEqual(record.direction, {
      summary: 'Calm editorial system on warm paper',
      decisions: [{ area: 'type', choice: 'one serif display face', why: 'the subject is documentary' }],
      references: [{ url: 'https://example.com/gallery/a', took: 'spacing rhythm' }],
      at: Date.parse(AT),
    });
    assert.deepEqual(ledger.direction(), record.direction);
    assert.equal(seen.length, 1);
    assert.equal(seen[0], record.direction);
    assert.deepEqual(record.looked, ['src/App.css']);
    assert.deepEqual(record.sources, ['https://example.com/gallery/a']);
    off();
    capture(ledger, root, [directionEntry({ summary: 'Bold poster energy' })]);
    assert.equal(seen.length, 1, 'unsubscribed listeners stop receiving directions');
    assert.equal(ledger.direction().summary, 'Bold poster energy');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the shared ledger is one globalThis singleton', () => {
  assert.equal(sharedTasteLedger(), sharedTasteLedger());
  const first = sharedTasteLedger();
  recordTasteMutation(first, 'src/App.css', { content: 'shared' });
  assert.notEqual(first.revision(), '');
  const fresh = resetSharedTasteLedger();
  assert.notEqual(fresh, first);
  assert.equal(fresh.revision(), '');
  assert.equal(sharedTasteLedger(), fresh);
  assert.notEqual(createTasteLedger(), createTasteLedger());
});

test('unreadable mutation retains prior revision and marks coverage incomplete',()=>{
 const root=tempRoot(); try { const file=path.join(root,'x.css');fs.writeFileSync(file,'a{}');const ledger=createTasteLedger();recordTasteMutation(ledger,file);const revision=ledger.revision();const open=fs.openSync;try {fs.openSync=()=>{const e=new Error('denied');e.code='EACCES';throw e};recordTasteMutation(ledger,file);} finally {fs.openSync=open} assert.equal(ledger.revision(),revision);assert.equal(tasteCoverage(ledger),'incomplete');} finally {fs.rmSync(root,{recursive:true,force:true})}
});
test('marker-free component removes its former identity',()=>{const ledger=createTasteLedger();recordTasteMutation(ledger,'x.tsx',{content:'<div />'});assert.notEqual(ledger.revision(),'');recordTasteMutation(ledger,'x.tsx',{content:'export const x = 1'});assert.equal(ledger.revision(),'')});
test('file reads never exceed the configured cap plus one byte',()=>{const root=tempRoot();try {const file=path.join(root,'x.css');fs.writeFileSync(file,'x'.repeat(100));const ledger=createTasteLedger();const read=fs.readSync;let max=0;try {fs.readSync=(fd,buffer,offset,length,pos)=>{max=Math.max(max,length);return read(fd,buffer,offset,length,pos)};recordTasteMutation(ledger,file,{maxBytes:8})}finally{fs.readSync=read}assert.ok(max<=9)}finally{fs.rmSync(root,{recursive:true,force:true})}});

test('files outside the session folder are not taste work under review', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-scope-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-scratch-'));
  try {
    fs.writeFileSync(path.join(root, 'page.css'), 'body{color:red}');
    fs.writeFileSync(path.join(outside, 'shot.png'), 'png');
    const ledger = createTasteLedger();
    assert.equal(recordTasteMutation(ledger, path.join(outside, 'shot.png'), { cwd: root }), undefined);
    assert.equal(ledger.revision(), '');
    assert.ok(recordTasteMutation(ledger, 'page.css', { cwd: root }));
    assert.notEqual(ledger.revision(), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// The identity is a visual fingerprint: edits that cannot change what renders keep the revision.
function revisionAfter(file, before, after) {
  const ledger = createTasteLedger();
  recordTasteMutation(ledger, file, { content: before });
  const first = ledger.revision();
  recordTasteMutation(ledger, file, { content: after });
  return { first, second: ledger.revision() };
}
const keeps = (file, before, after, message) => { const r = revisionAfter(file, before, after); assert.equal(r.second, r.first, message); };
const changes = (file, before, after, message) => { const r = revisionAfter(file, before, after); assert.notEqual(r.second, r.first, message); };

const COUNTER = [
  'import { useState } from "react";',
  'export function Counter({ user }: Props) {',
  '  const [count, setCount] = useState(0);',
  '  const bump = () => {',
  '    if (!user) return;',
  '    setCount(count + 1);',
  '  };',
  '  return <button className="btn" style={{ padding: 8 }} onClick={bump}>Count {count}</button>;',
  '}',
].join('\n');

test('a tsx handler edit, a comment and a reformat keep the revision', () => {
  keeps('src/Counter.tsx', COUNTER, COUNTER.replace('setCount(count + 1);', 'setCount((n) => n + 2);\n    track(count);'), 'handler body');
  keeps('src/Counter.tsx', COUNTER, COUNTER.replace('const bump', '// bump on press\n  /* not shown */\n  const bump'), 'comments');
  keeps('src/Counter.tsx', COUNTER, COUNTER.split('\n').map((line) => (line.trim().endsWith(';') ? line.replace(/;$/, '') : line)).join('\n').replaceAll('  ', '\t'), 'formatter run');
});

test('a tsx className, text, style value, structure or import change moves the revision', () => {
  changes('src/Counter.tsx', COUNTER, COUNTER.replace('"btn"', '"btn-primary"'), 'className');
  changes('src/Counter.tsx', COUNTER, COUNTER.replace('Count {count}', 'Clicks {count}'), 'text');
  changes('src/Counter.tsx', COUNTER, COUNTER.replace('padding: 8', 'padding: 12'), 'style value');
  changes('src/Counter.tsx', COUNTER, COUNTER.replace('</button>;', '</button>;\n  // x\n').replace('return <button', 'return <div><button').replace('</button>;', '</button></div>;'), 'JSX structure');
  changes('src/Counter.tsx', COUNTER, COUNTER.replace('"react"', '"preact/hooks"'), 'import');
});

test('css comments and whitespace keep the revision, a value change moves it', () => {
  const css = '/* hero */\nbody {\n  color: red;\n  margin: 0 auto;\n}\n';
  keeps('src/app.css', css, '/* other */ body { color: red;\n\n\tmargin: 0 auto; } /* tail */', 'comments and whitespace');
  changes('src/app.css', css, css.replace('red', 'blue'), 'value');
  changes('src/app.css', css, css.replace('0 auto', '0 2rem'), 'second value');
  keeps('src/app.scss', '// note\n.a { color: red; }', '.a { color: red; } // other note', 'scss line comment');
  changes('src/app.scss', '.a { color: red; }', '.a { color: blue; }', 'scss value');
  keeps('src/art.svg', '<svg> <path d="M0 0"/> </svg>', '<svg>\n  <path d="M0 0"/>\n</svg>', 'svg whitespace');
  changes('src/art.svg', '<svg><path d="M0 0"/></svg>', '<svg><path d="M0 4"/></svg>', 'svg path');
  keeps('src/url.css', 'a{background:url(http://x/a.png)}', 'a{background:url(http://x/a.png)}\n', 'a // inside a url is not a comment');
  changes('src/url.css', 'a{background:url(http://x/a.png)}', 'a{background:url(http://x/b.png)}', 'the url after // still counts');
});

test('a vue script logic edit keeps the revision, a template edit moves it', () => {
  const vue = '<template>\n  <div class="card" @click="go">{{ title }}</div>\n</template>\n<script setup lang="ts">\nimport { ref } from "vue";\nconst n = ref(0);\nfunction go() {\n  n.value++;\n}\n</script>\n';
  keeps('src/Card.vue', vue, vue.replace('n.value++;', 'n.value += 2;\n  log(n.value);'), 'script logic');
  changes('src/Card.vue', vue, vue.replace('class="card"', 'class="card wide"'), 'template class');
  changes('src/Card.vue', vue, vue.replace('{{ title }}', '{{ name }}'), 'template text');
  changes('src/Card.vue', vue, vue.replace('"vue"', '"vue/x"'), 'script import');
});

test('an html inline-script logic edit keeps the revision, a markup edit moves it', () => {
  const html = '<!doctype html>\n<main class="hero">\n  <h1>Hello</h1>\n</main>\n<script>\n  let n = 0;\n  function tick() {\n    n += 1;\n  }\n</script>\n';
  keeps('public/index.html', html, html.replace('n += 1;', 'n += 2;\n    stop();'), 'inline script logic');
  keeps('public/index.html', html, html.replaceAll('\n  ', '\n      '), 'indent only');
  changes('public/index.html', html, html.replace('Hello', 'Hi'), 'text');
  changes('public/index.html', html, html.replace('class="hero"', 'class="hero dark"'), 'markup attribute');
});

test('binary and media formats still hash the whole file', () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x20, 0x20, 0x0a]);
  const ledger = createTasteLedger();
  assert.equal(recordTasteMutation(ledger, 'src/shot.png', { content: bytes }).identity, sha256(bytes));
  const spaced = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x20, 0x0a]);
  assert.equal(recordTasteMutation(ledger, 'src/shot.png', { content: spaced }).identity, sha256(spaced), 'whitespace bytes in a png still count');
});

test('a file read from disk gets the same fingerprint as supplied content', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'a.css');
    fs.writeFileSync(file, '/* c */ a { color: red }');
    const disk = recordTasteMutation(createTasteLedger(), 'a.css', { cwd: root });
    assert.equal(disk.identity, sha256('a { color: red }'), 'the comment and the spacing run are gone');
    assert.equal(disk.identity, recordTasteMutation(createTasteLedger(), 'a.css', { content: 'a  {\n color: red }' }).identity);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prose lines in JSX text count, a handler edit still does not', () => {
  const page = 'export const Page = () => {\n  return (\n    <section>\n      <p>\n        Hello there\n      </p>\n    </section>\n  );\n};\nfunction go() {\n  count++;\n  save(count);\n}\n';
  changes('src/Page.tsx', page, page.replace('Hello there', 'Hello again'), 'multi-line text');
  keeps('src/Page.tsx', page, page.replace('save(count);', 'save(count + 1);\n  return;'), 'handler edit');
  keeps('src/Page.tsx', page, page.replace('return (', 'return ( // wrap'), 'bare return line and comment');
});

test('Astro frontmatter is script, the template below it is markup', () => {
  const astro = '---\nimport Layout from "../Layout.astro";\nconst total = items.length;\nif (!total) return;\n---\n<Layout><h1 class="title">Hi</h1></Layout>\n';
  keeps('src/Page.astro', astro, astro.replace('items.length', 'items.filter(Boolean).length').replace('return;', 'process.exit(1);'), 'frontmatter logic');
  changes('src/Page.astro', astro, astro.replace('../Layout.astro', '../Base.astro'), 'frontmatter import');
  changes('src/Page.astro', astro, astro.replace('class="title"', 'class="headline"'), 'template class');
});
