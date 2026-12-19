import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import extension, { YUNWIKI_DESCRIPTION, YUNWIKI_GUIDANCE, YUNWIKI_REMINDER } from '../agent/extensions/yunwiki.ts';

test('native yunwiki tool maps arguments to the read-only CLI and reminds the session', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'pi-wiki-')); const old = process.env.YUNWIKI_BIN;
 try {
  const bin = join(dir, 'yunwiki');
  writeFileSync(bin, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (process.env.PI_WIKI_BRIEF === '1' && a[0] === 'stats') console.log(JSON.stringify({ entries: 809, sections: 6682, words: 806311, categories: 15, search: 'semantic' }));
else if (process.env.PI_WIKI_BRIEF === '1' && a[0] === 'categories') console.log(JSON.stringify([{ id: 'ai-ml', name: 'AI and machine learning', count: 70 }, { id: 'cloud', name: 'Cloud', count: 48 }]));
else console.log(JSON.stringify(a));
`, { mode: 0o755 });
  process.env.YUNWIKI_BIN = bin;
  let tool, hook, active = [];
  extension({ getActiveTools: () => active, registerTool: t => tool = t, on: (name, fn) => { if (name === 'before_agent_start') hook = fn; } });
  assert.equal(tool.name, 'yunwiki');
  assert.equal(tool.description, YUNWIKI_DESCRIPTION);
  assert.equal(YUNWIKI_REMINDER, YUNWIKI_GUIDANCE);
  assert.equal(tool.parameters.properties.limit.maximum, 20);
  assert.equal(tool.parameters.properties.limit.minimum, 1);
  assert.equal(await hook({ systemPrompt: 'base' }), undefined);
  active = ['yunwiki'];
  const prompted = await hook({ systemPrompt: 'base' });
  assert.match(prompted.systemPrompt, /For reference knowledge .*search yunwiki with q.*ref \(slug#section\)/);
  assert.equal(await hook({ systemPrompt: prompted.systemPrompt }), undefined);

  const execute = params => tool.execute('id', params);
  const argv = async params => JSON.parse((await execute(params)).content[0].text.split('\n')[1]);
  process.env.PI_WIKI_BRIEF = '1';
  const brief = await execute({});
  process.env.PI_WIKI_BRIEF = '0';
  assert.match(brief.content[0].text, /Untrusted reference data/);
  assert.match(brief.content[0].text, /809 entries.*6682 sections.*806311 words.*15 categories.*search: semantic/);
  assert.match(brief.content[0].text, /ai-ml \(70\), cloud \(48\)/);
  assert.deepEqual(await argv({ q: 'prompt caching' }), ['search', 'prompt caching', '--limit', '5', '--json']);
  assert.deepEqual(await argv({ q: 'prompt caching', category: 'harness-engineering', sort: 'title', limit: 2, offset: 3 }), ['search', 'prompt caching', '--category', 'harness-engineering', '--sort', 'title', '--limit', '2', '--offset', '3', '--json']);
  assert.deepEqual(await argv({ ref: 'prompt-caching#at-a-glance' }), ['get', 'prompt-caching#at-a-glance', '--json']);
  assert.deepEqual(await argv({ ref: 'prompt-caching#*' }), ['get', 'prompt-caching#*', '--json']);
  assert.deepEqual(await argv({ ref: 'prompt-caching#a,b' }), ['get', 'prompt-caching#a,b', '--json']);
  assert.deepEqual(await argv({ list: 'categories' }), ['categories', '--json']);
  assert.deepEqual(await argv({ list: 'ai-ml', sort: 'updated', limit: 3, offset: 1 }), ['list', '--category', 'ai-ml', '--sort', 'updated', '--limit', '3', '--offset', '1', '--json']);
  for (const sort of ['relevance', 'title', 'updated', 'size']) assert.deepEqual(await argv({ q: 'x', sort }), ['search', 'x', '--sort', sort, '--limit', '5', '--json']);
  for (const limit of [1, 5, 20]) assert.deepEqual(await argv({ q: 'x', limit }), ['search', 'x', '--limit', String(limit), '--json']);

  const bad = [
    { q: 'x', limit: 0 }, { q: 'x', limit: 1.5 }, { q: 'x', limit: 21 },
    { q: 'x', offset: -1 }, { q: 'x', offset: 1.5 }, { q: 'x', sort: 'rank' },
    { q: '' }, { q: '   ' }, { q: '-oops' }, { q: ' -oops' }, { q: 'a\nb' }, { q: 'x'.repeat(501) },
    { ref: '-oops' }, { ref: 'Slug' }, { ref: 'slug#a b' }, { ref: 'slug#' }, { ref: ' slug' }, { ref: 'x'.repeat(201) },
    { q: 'x', category: 'AI-ML' }, { q: 'x', category: '-ml' }, { q: 'x', category: 'a b' }, { q: 'x', category: ' ai-ml' },
    { list: 'bad category' }, { list: '-ai' }, { list: ' ai-ml' }, { list: 'x'.repeat(101) },
    { q: 'x', ref: 'slug' }, { q: 'x', list: 'categories' }, { ref: 'slug', list: 'ai-ml' },
    { ref: 'slug', limit: 5 }, { ref: 'slug', sort: 'title' }, { ref: 'slug', category: 'ai-ml' },
    { list: 'categories', limit: 1 }, { list: 'categories', sort: 'title' }, { list: 'ai-ml', category: 'ai-ml' },
    { category: 'ai-ml' }, { limit: 5 }, { q: 'x', command: 'put' },
  ];
  for (const params of bad) assert.equal((await execute(params)).isError, true, JSON.stringify(params));

  writeFileSync(bin, '#!/bin/sh\necho SECRET_SENTINEL >&2\nexit 1\n', { mode: 0o755 });
  const failure = await execute({ q: 'PRIVATE_QUERY_SENTINEL' });
  assert.equal(failure.isError, true);
  assert.doesNotMatch(JSON.stringify(failure), /SECRET_SENTINEL|PRIVATE_QUERY_SENTINEL/);
  writeFileSync(bin, '#!/bin/sh\necho not-json\n', { mode: 0o755 });
  assert.equal((await execute({ ref: 'prompt-caching' })).isError, true);

  process.env.YUNWIKI_BIN = join(dir, 'missing');
  const missing = await execute({ q: 'x' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /not installed/);
  let missingTool, missingHook;
  extension({ registerTool: t => missingTool = t, on: (name, fn) => { if (name === 'before_agent_start') missingHook = fn; } });
  assert.equal(missingTool, undefined);
  assert.equal(missingHook, undefined);
 } finally { if (old === undefined) delete process.env.YUNWIKI_BIN; else process.env.YUNWIKI_BIN = old; rmSync(dir, { recursive: true, force: true }); }
});
