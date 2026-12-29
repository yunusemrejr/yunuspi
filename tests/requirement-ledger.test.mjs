import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(import.meta.dirname, '..');
const agent = [path.join(root, 'agent'), path.resolve(root, '..')].find(p => fs.existsSync(path.join(p, 'extensions/lib/requirement-ledger.ts')));
const { extractRequirements, foldRequirements, renderRequirementLedger, settleRequirements, emptyRequirementLedger, readSessionLedger, packetRequirements } =
  await import(pathToFileURL(path.join(agent, 'extensions/lib/requirement-ledger.ts')));

test('every part of a short multi-part demand becomes a tracked requirement', () => {
  const found = extractRequirements('Use "developed by" instead of "written by" in the footer. Move the AI disclosure to the article header; also add llms.txt for AI agents.');
  assert.equal(found.items.length, 3, JSON.stringify(found.items));
  assert.match(found.items[1], /AI disclosure/);
  assert.match(found.items[2], /llms\.txt/);
});

test('list items are always requirements; long pasted charters do not flood the ledger', () => {
  const charter = `${'We always value quality and the harness should stay coherent. '.repeat(40)}\n1. Block push when review rounds are zero\n2. Register real suites as checks\n- Keep the release in sync`;
  const found = extractRequirements(charter);
  assert.deepEqual(found.items, ['Block push when review rounds are zero', 'Register real suites as checks', 'Keep the release in sync']);
  const pasted = extractRequirements('Fix it.\n<pasted_content id="x">You must do A. You must do B. You should do C.</pasted_content>');
  assert.deepEqual(pasted.items, [], 'pasted evidence is not the demand');
});

test('subjective criteria and open-ended mandates are bounded by an explicit definition of done', () => {
  let { ledger } = foldRequirements(emptyRequirementLedger(), "Make the landing page more visual and premium, no slop. Don't stop until done.");
  assert.equal(ledger.unbounded, true);
  assert.deepEqual(ledger.subjective.sort(), ['more visual', 'no slop', 'premium']);
  const text = renderRequirementLedger(ledger);
  assert.match(text, /concrete observable check/);
  assert.match(text, /done means every R# above is met/);
  assert.equal(foldRequirements(emptyRequirementLedger(), 'Fix the typo in README.').added.length, 0, 'single-part work stays simple');
});

test('ids stay stable across follow-ups; reported items settle, unreported ones stay open', () => {
  let { ledger } = foldRequirements(emptyRequirementLedger(), '1. Add the chart\n2. Fix the footer\n3. Deploy it');
  ({ ledger } = foldRequirements(ledger, '- Rename the header\n- Add alt text to images'));
  assert.deepEqual(ledger.items.map(i => i.id), ['R1', 'R2', 'R3', 'R4', 'R5']);
  const first = settleRequirements(ledger, 'R1 done (chart renders), R2 fixed, R4 renamed. R5: alt text added.');
  assert.deepEqual(first.open.map(i => i.id), ['R3']);
  ({ ledger } = foldRequirements(first.ledger, '1. Add dark mode\n2. Add a print stylesheet'));
  assert.deepEqual(ledger.items.map(i => i.id), ['R3', 'R6', 'R7'], 'settled ids are never reused');
  const all = settleRequirements(ledger, 'R3 deployed and verified; R6 and R7 done.');
  assert.deepEqual(all.open, []);
  assert.deepEqual(all.ledger.items, []);
  assert.equal(all.ledger.next, 7);
});

test('an id settles only when its report line states an outcome; a bare mention leaves it open', () => {
  const { ledger } = foldRequirements(emptyRequirementLedger(), '1. Add the chart\n2. Fix the footer\n3. Deploy it\n4. Rename the header\n5. Add alt text\n6. Add dark mode');
  const ids = result => ({ open: result.open.map(i => i.id), notDone: result.notDone.map(i => i.id) });
  assert.deepEqual(ids(settleRequirements(ledger, 'Looked at R1, R2 and R3 and R4; R5 is next.')), { open: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'], notDone: [] }, 'mentions alone settle nothing');
  assert.deepEqual(ids(settleRequirements(ledger, '- [x] R1 chart added\n✅ R2: footer fixed\n| R3 | deploy | verified live |\nR4 and R5 done.')), { open: ['R6'], notDone: [] }, 'boxes, ticks, table rows and joined ids settle as met');
  assert.deepEqual(ids(settleRequirements(ledger, 'R1 needs to be verified; R2 is not verified; R3 will be done later')).open.slice(0, 3), ['R1', 'R2', 'R3'], 'a negated or future done word is not an outcome');
  assert.deepEqual(ids(settleRequirements(ledger, 'R1 done, R2 skipped, R3 shipped')), { open: ['R2', 'R4', 'R5', 'R6'], notDone: [] }, 'skipped without a reason is a bare mention; each id takes its own wording');
});

test('not done with a reason is settled as disclosed, not met; Turkish wording counts', () => {
  const { ledger } = foldRequirements(emptyRequirementLedger(), '1. Add the chart\n2. Fix the footer\n3. Deploy it\n4. Rename the header\n5. Add alt text');
  const first = settleRequirements(ledger, '- [ ] R2 footer: needs the design file, which is missing\nR3 not done: no deploy credentials in this session\nR4 could not be renamed because the header is generated\n❌ R5 alt text: blocked by the CMS lock\nR1 done');
  assert.deepEqual(first.notDone.map(i => i.id), ['R2', 'R3', 'R4', 'R5']);
  assert.deepEqual(first.open, []);
  assert.deepEqual(first.ledger.items, [], 'disclosed requirements leave the ledger so nothing loops');
  assert.equal(first.ledger.next, 5);
  const bare = settleRequirements(ledger, 'R2: not done\n[ ] R3\nR4 skipped');
  assert.deepEqual(bare.notDone, [], 'no reason, no disclosure');
  assert.deepEqual(bare.open.map(i => i.id), ['R1', 'R2', 'R3', 'R4', 'R5']);
  const turkish = settleRequirements(ledger, 'R1 tamamlandı, R2 düzeltildi. R3 yapılmadı: erişim yok.\nTAMAM: R4 ve R5');
  assert.deepEqual(turkish.notDone.map(i => i.id), ['R3']);
  assert.deepEqual(turkish.open, []);
  const mixed = settleRequirements(ledger, 'R3 done\nR3 not done in staging: no access there');
  assert.deepEqual(mixed.notDone.map(i => i.id), ['R3'], 'a disclosed gap outranks a met line for the same id');
});

test('open requirements stay bounded: an unsettled set keeps its flags and a settled one retires them', () => {
  let { ledger } = foldRequirements(emptyRequirementLedger(), "1. Add the chart\n2. Fix the footer\nDon't stop until done.");
  assert.equal(ledger.items.length, 3, "the mandate sentence is itself a requirement");
  const bare = settleRequirements(ledger, 'Worked on R1, R2 and R3.');
  assert.deepEqual(bare.open.map(i => i.id), ['R1', 'R2', 'R3']);
  assert.equal(bare.ledger.unbounded, true);
  const closed = settleRequirements(bare.ledger, 'R1 done; R3 done; R2 not done: the footer file is read-only');
  assert.deepEqual(closed.open, []);
  assert.equal(closed.ledger.unbounded, false, 'the open-ended mandate retires once every id is settled');
});

test('reviewer packets read the session ledger, or a labeled packet-local extraction', () => {
  const entries = [
    { type: 'message', message: { role: 'user', content: 'noise' } },
    { type: 'custom', customType: 'requirement-ledger-v1', data: { items: [{ id: 'R2', text: 'Add dark mode' }, { id: 'bogus', text: 'x' }, { id: 'R3', text: '' }], subjective: ['premium', 42], unbounded: true, next: 3 } },
  ];
  const ledger = readSessionLedger(entries);
  assert.deepEqual(ledger.items, [{ id: 'R2', text: 'Add dark mode' }], 'malformed items are dropped');
  assert.deepEqual(ledger.subjective, ['premium']);
  assert.equal(ledger.unbounded, true);
  const brief = packetRequirements('unrelated fallback text', entries, 1500);
  assert.match(brief, /session R#/);
  assert.match(brief, /R2: Add dark mode/);
  assert.match(brief, /R\* \(subjective/);
  assert.match(brief, /R∞ \(open-ended\)/);
  assert.equal(readSessionLedger([{ type: 'custom', customType: 'requirement-ledger-v1', data: { items: 'nope' } }]), undefined);
  assert.equal(readSessionLedger('nope'), undefined);
  const local = packetRequirements('1. Fix the login redirect\n2. Add a print stylesheet', [], 1500);
  assert.match(local, /packet-local numbers, not session R#/);
  assert.match(local, /R1: Fix the login redirect/);
  assert.match(local, /R2: Add a print stylesheet/);
  assert.equal(packetRequirements('hello there', [], 1500), '');
  const tight = packetRequirements('1. Fix the login redirect loop on staging\n2. Add a print stylesheet for invoices\n3. Rename the export button\nMake it premium.', [], 200);
  assert.match(tight, /omitted for the packet bound/);
});

test('the latest empty ledger retires earlier requirements without falling back to prompt mining', () => {
  const entries = [
    { type: 'custom', customType: 'requirement-ledger-v1', data: { items: [{ id: 'R1', text: 'Already completed' }], next: 1 } },
    { type: 'custom', customType: 'requirement-ledger-v1', data: { items: [], subjective: [], unbounded: false, next: 1 } },
  ];
  assert.deepEqual(readSessionLedger(entries), { items: [], subjective: [], unbounded: false, next: 1 });
  assert.equal(packetRequirements('1. Already completed\n2. Previously verified', entries), '');
});

test('a malformed nonempty ledger cannot masquerade as a retirement', () => {
  const entries = [
    { type: 'custom', customType: 'requirement-ledger-v1', data: { items: [{ id: 'R1', text: 'Keep the scope' }], next: 1 } },
    { type: 'custom', customType: 'requirement-ledger-v1', data: { items: [null, { id: 'bogus', text: 'broken' }], next: 2 } },
  ];
  assert.equal(readSessionLedger(entries).items[0].id, 'R1');
});

test('the answer footer names requirements reported as not done, once, beside the open set', async () => {
  const checkpoints = await import(pathToFileURL(path.join(agent, 'extensions/checkpoints.ts')));
  const handlers = {};
  const base = { on(name, fn) { (handlers[name] ??= []).push(fn); }, appendEntry() {}, events: { on() {}, emit() {} } };
  await checkpoints.default(new Proxy(base, { get: (target, key) => key in target ? target[key] : () => undefined }));
  const ctx = { cwd: '/tmp', sessionManager: { getBranch: () => [], getEntries: () => [] }, hasUI: false, ui: {} };
  for (const fn of handlers.input) await fn({ source: 'interactive', text: '1. Add the chart\n2. Fix the footer\n3. Deploy it' }, ctx);
  const answer = async text => {
    let footer;
    for (const fn of handlers.message_end) { const result = await fn({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } }, ctx); if (result?.message) footer = result.message.content.at(-1).text; }
    return footer;
  };
  const first = await answer('R1 done\nR2 not done: the footer file is read-only\nLooked at R3');
  assert.match(first, /Requirements not reported in this answer[^]*- R3: Deploy it/);
  assert.match(first, /- disclosed, not met: R2 — the footer file is read-only/);
  assert.doesNotMatch(first, /- R1:|- R2:/);
  assert.equal(await answer('Still looking at R3'), undefined, 'the same open set is announced once and the disclosed one does not repeat');
  const last = await answer('R3 skipped: no deploy credentials in this session');
  assert.match(last, /disclosed, not met: R3 — no deploy credentials in this session/);
  assert.doesNotMatch(last, /not reported in this answer/);
});

test('open requirements are never evicted by newer ones; only a large hard cap drops the oldest', async () => {
  const batch = (from, count) => Array.from({ length: count }, (_, i) => `${i + 1}. Handle part ${from + i} of the migration`).join('\n');
  let { ledger } = foldRequirements(emptyRequirementLedger(), batch(1, 15));
  ({ ledger } = foldRequirements(ledger, batch(16, 15)));
  ({ ledger } = foldRequirements(ledger, batch(31, 15)));
  assert.equal(ledger.items.length, 45, 'none of the 45 unresolved items was dropped');
  assert.deepEqual(ledger.items.slice(0, 2).map(i => i.id), ['R1', 'R2']);
  const text = renderRequirementLedger(ledger);
  assert.equal(text.match(/^R\d+:/gm).length, 20, 'the model sees the 20 most recent');
  assert.match(text, /\+25 older open requirements stay tracked and are not listed: R1, R2/);
  for (let from = 46; from <= 300; from += 15) ({ ledger } = foldRequirements(ledger, batch(from, 15)));
  assert.equal(ledger.items.length, 200, 'the hard cap bounds the ledger');
  assert.equal(ledger.items.at(-1).id, `R${ledger.next}`);
  assert.equal(readSessionLedger([{ type: 'custom', customType: 'requirement-ledger-v1', data: { items: ledger.items, next: ledger.next } }]).items.length, 200, 'a saved ledger reads back whole');
});

test('the footer lists at most eight open requirements and counts the rest', async () => {
  const checkpoints = await import(pathToFileURL(path.join(agent, 'extensions/checkpoints.ts')));
  const handlers = {};
  const base = { on(name, fn) { (handlers[name] ??= []).push(fn); }, appendEntry() {}, events: { on() {}, emit() {} } };
  await checkpoints.default(new Proxy(base, { get: (target, key) => key in target ? target[key] : () => undefined }));
  const ctx = { cwd: '/tmp', sessionManager: { getBranch: () => [], getEntries: () => [] }, hasUI: false, ui: {} };
  const prompt = Array.from({ length: 12 }, (_, i) => `${i + 1}. Handle part ${i + 1} of the migration`).join('\n');
  for (const fn of handlers.input) await fn({ source: 'interactive', text: prompt }, ctx);
  let footer;
  for (const fn of handlers.message_end) { const result = await fn({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Looked into the migration.' }] } }, ctx); if (result?.message) footer = result.message.content.at(-1).text; }
  assert.equal(footer.match(/^- R\d+:/gm).length, 8);
  assert.match(footer, /\n\+4 more open\n/);
});

const adBrief = 'create a new 20 second video purely made in code and save it as mp4. concept: an ad for fixmint.cc website. very SOTA and good quality ad. has english speech, motion animations etc. not ai slop. must be tiktok sized';

test('a specification stated without a command verb is a demand; quality words stay subjective', () => {
  const found = extractRequirements(adBrief);
  assert.deepEqual(found.items, [
    'create a new 20 second video purely made in code and save it as mp4.',
    'concept: an ad for fixmint.cc website.',
    'has english speech, motion animations etc.',
    'must be tiktok sized',
  ]);
  assert.deepEqual(found.subjective.sort(), ['good quality', 'slop', 'sota']);
  assert.deepEqual(extractRequirements('Concept: caching. Has been slow since Monday.').items, [], 'description alone is not a demand');
});

test('a range of ids reports every requirement in it', () => {
  const ledger = foldRequirements(emptyRequirementLedger(), 'Fix the header. Add a footer. Remove the banner. Update the docs. Test the form.').ledger;
  assert.equal(ledger.items.length, 5);
  for (const answer of ['R1–R3 done.', 'R1-R3: fixed', 'R1 to R3 are done', 'R1-3 done']) {
    assert.deepEqual(settleRequirements(ledger, answer).open.map(item => item.id), ['R4', 'R5'], answer);
  }
  const skipped = settleRequirements(ledger, 'R2–R4 not done: the server was unreachable');
  assert.deepEqual(skipped.notDone.map(item => item.id), ['R2', 'R3', 'R4']);
});

test("the harness's acceptance contract in a child task is not folded in as demands", async () => {
  const { formatAcceptancePrompt, resolveEffectiveAcceptance } = await import(pathToFileURL(path.join(agent, 'extensions/pi-subagents/src/runs/shared/acceptance.ts')));
  const task = 'Fix the date parser. Add a regression test.';
  const acceptance = resolveEffectiveAcceptance({ agentName: 'worker', task });
  for (const contract of [formatAcceptancePrompt(acceptance), formatAcceptancePrompt({ ...acceptance, files: [{ path: 'a.html' }] })]) {
    assert.match(contract, /criterion-1: /);
    assert.deepEqual(extractRequirements(`${task}\n${contract}`).items, ['Fix the date parser.', 'Add a regression test.']);
  }
});

test("no block the harness appends to a child's task is folded in as a demand", async () => {
  const source = file => import(pathToFileURL(path.join(agent, 'extensions/pi-subagents/src', file)));
  const { attachTaskStateSlice } = await source('runs/shared/common-task.ts');
  const { injectSingleOutputInstruction } = await source('runs/shared/single-output.ts');
  const { buildChainInstructions } = await source('shared/settings.ts');
  const task = 'Fix the date parser. Add a regression test.';
  const slice = 'Goal: Use a scout to fix the build\nRequired output: bounded findings. Update the notes before you finish.';
  const blocks = [
    attachTaskStateSlice({ task }, () => slice).task,
    `${task}\n\nAlso at work in this session:\n- worker: Fix the header and add a footer`,
    injectSingleOutputInstruction(task, '/tmp/out/context.md'),
    ...[true, false].map(first => task + buildChainInstructions({ progress: true }, '/tmp/chain', first).suffix),
    injectSingleOutputInstruction(attachTaskStateSlice({ task }, () => slice).task, '/tmp/out/context.md', { tools: ['read'] }),
  ];
  for (const text of blocks) {
    assert.notEqual(text, task);
    assert.deepEqual(extractRequirements(text).items, ['Fix the date parser.', 'Add a regression test.'], text);
  }
  assert.deepEqual(extractRequirements(injectSingleOutputInstruction('Look at the data files and say what they hold.', '/tmp/out/context.md')).items, []);
  for (const quoted of [`\`\`\`md\n${blocks[2]}\n\`\`\``, `<pasted_content>\n${blocks[2]}\n</pasted_content>`]) {
    assert.deepEqual(extractRequirements(`This is what a child gets:\n${quoted}\nFix the wording. Add a regression test.`).items, ['Fix the wording.', 'Add a regression test.'], quoted);
  }
});
