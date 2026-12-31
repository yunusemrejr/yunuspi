import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OWNER_RULE } from '../core/coding-agent/src/core/owner-rule.js';
import { readmeRequirement } from '../agent/extensions/lib/delivery-review.ts';
import { slopGuidanceSignals } from '../agent/extensions/lib/slop-guidance-signals.ts';

test('rulebook index matches the shipped instructions', () => {
  const book = readFileSync(new URL('../agent/skills/delivery-review/SKILL.md', import.meta.url), 'utf8');
  for (const id of ['ENG1','UI1','UI2','UI3','UI4','TXT1','TXT2','TXT3']) {
    assert.ok(OWNER_RULE.includes(id));
    assert.match(book, new RegExp('^## ' + id + ' ', 'm'));
  }
});

test('scope changes, quoted examples and questions are not project-root deliverables', () => {
  for (const item of ['Create docs/README.md', 'Create README.md.bak', 'Create README.md/notes.txt', 'Do we need to write README.md?', 'Create README.md?', 'Example: create README.md', 'Do not create README.md', '```\nWrite README.md\n```']) assert.equal(readmeRequirement(item), false, item);
  assert.equal(readmeRequirement('Write README.md. Also omit README.md.'), false);
  assert.equal(readmeRequirement('Keep the theme', true), true);
  assert.equal(readmeRequirement('Also add a `README.md`'), true);
});

test('preserve an operable filter, authored caveat and quoted editorial example', () => {
  const text = '<button class="pill" onclick="clear()">Remove April</button><p>April totals are provisional.</p>';
  assert.deepEqual(slopGuidanceSignals('sales.html', text).filter(r => r.skill === 'delivery-review'), []);
  assert.deepEqual(slopGuidanceSignals('manual.md', '> Internal note: quoted example'), []);
  assert.ok(slopGuidanceSignals('invoice.txt','Internal note: replace price').some(r => r.key === 'prose-drafting-note'));
});

test('an installed guide can be recovered in memory without overwriting local work', async t => {
  const { installedReview } = await import('../agent/extensions/lib/delivery-review.ts');
  const { createHash } = await import('node:crypto');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const agent = mkdtempSync(join(tmpdir(), 'delivery-install-'));
  t.after(() => rmSync(agent, {recursive:true, force:true}));
  const path = 'skills/delivery-review/SKILL.md';
  const book = readFileSync(new URL('../agent/' + path, import.meta.url), 'utf8');
  mkdirSync(join(agent,'runtime'));
  mkdirSync(join(agent,'skills/delivery-review'), {recursive:true});
  writeFileSync(join(agent,'installation.json'), JSON.stringify({managedFiles:{[path]:createHash('sha256').update(book).digest('hex')}}));
  writeFileSync(join(agent,'runtime/delivery-review.md'), book);
  assert.deepEqual(installedReview(agent), {source:'recovered',guide:book});
  writeFileSync(join(agent,path), 'local draft');
  assert.equal(installedReview(agent).guide, book);
  assert.equal(readFileSync(join(agent,path),'utf8'), 'local draft');
  writeFileSync(join(agent,'runtime/delivery-review.md'), 'stale');
  assert.deepEqual(installedReview(agent), {source:'core'});
  writeFileSync(join(agent,path), book);
  assert.deepEqual(installedReview(agent), {source:'skill'});
});
