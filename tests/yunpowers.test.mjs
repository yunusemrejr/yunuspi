import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import extension, { YUNPOWERS_REMINDER } from '../agent/extensions/yunpowers.ts';

test('native yunpowers tool uses bounded arguments and reminds the session', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'pi-powers-')); const old = process.env.YUNPOWERS_BIN;
 try {
  const bin = join(dir, 'yunpowers'); writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o755 }); process.env.YUNPOWERS_BIN = bin;
  let tool, hook; extension({registerTool: t => tool = t, on: (name, fn) => { if (name === 'before_agent_start') hook = fn; }});
  assert.match(hook({systemPrompt:'base'}).systemPrompt, /yunpowers/); assert.equal(hook({systemPrompt:YUNPOWERS_REMINDER}), undefined);
  const ok = await tool.execute('id', {action:'search',query:'factory animation'}); assert.match(ok.content[0].text, /Untrusted reference data/); assert.match(ok.content[0].text, /--limit/);
  const page = await tool.execute('id', {action:'get',id:6,offset:4500}); assert.match(page.content[0].text, /\[\"get\",\"6\",\"--offset\",\"4500\"\]/);
  assert.equal((await tool.execute('id', {action:'get',id:1.5})).isError, true);
  assert.equal((await tool.execute('id', {action:'search',query:'x',offset:1})).isError, true);
  assert.equal((await tool.execute('id', {action:'get',id:' --help'})).isError, true);
  assert.equal((await tool.execute('id', {action:'search',query:' --help'})).isError, true);
  writeFileSync(bin, `#!/usr/bin/env node
const a=process.argv.slice(2); console.log(JSON.stringify(a[0]==='search'?{results:[{id:7}]}:a.includes('--offset')?{body:'second'}:{body:'first',next_offset:4500}));
`, {mode:0o755});
  const parse = r => JSON.parse(r.content[0].text.split('\n').slice(1).join('\n'));
  const id = parse(await tool.execute('id',{action:'search',query:'poster'})).results[0].id;
  const first = parse(await tool.execute('id',{action:'get',id}));
  const second = parse(await tool.execute('id',{action:'get',id,offset:first.next_offset}));
  assert.equal(first.body+second.body,'firstsecond');
  writeFileSync(bin, '#!/bin/sh\necho SECRET_SENTINEL >&2\nexit 1\n', {mode: 0o755});
  const failure = await tool.execute('id', {action:'search',query:'PRIVATE_QUERY_SENTINEL'});
  assert.equal(failure.isError, true); assert.doesNotMatch(JSON.stringify(failure), /SECRET_SENTINEL|PRIVATE_QUERY_SENTINEL/);
  assert.equal((await tool.execute('id', {action:'search',query:'x',limit:4})).isError, true);
 } finally { if (old === undefined) delete process.env.YUNPOWERS_BIN; else process.env.YUNPOWERS_BIN = old; rmSync(dir,{recursive:true,force:true}); }
});
