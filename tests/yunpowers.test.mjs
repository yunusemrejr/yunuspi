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
  let tool, hook, active = []; extension({getActiveTools: () => active, registerTool: t => tool = t, on: (name, fn) => { if (name === 'before_agent_start') hook = fn; }});
  assert.equal(await hook({prompt:'print report'}), undefined);
  active = ['yunpowers'];
  assert.match((await hook({systemPrompt:'base'})).systemPrompt, /automatic guidance from yunpowers, yuncontext, yunskills, yunusnotes and yunwiki.*call these tools directly.*search yunwiki with q.*ref \(slug#section\)/); assert.equal(await hook({systemPrompt:YUNPOWERS_REMINDER}), undefined);
  const ok = await tool.execute('id', {action:'search',query:'factory animation'}); assert.match(ok.content[0].text, /Untrusted reference data/); assert.match(ok.content[0].text, /--limit/);
  const page = await tool.execute('id', {action:'get',id:6,offset:4500}); assert.match(page.content[0].text, /\[\"get\",\"6\",\"--offset\",\"4500\"\]/);
  assert.equal((await tool.execute('id', {action:'get',id:1.5})).isError, true);
  const execute = params => tool.execute('id', params);
  const argv = async params => JSON.parse((await execute(params)).content[0].text.split('\n')[1]);
  assert.deepEqual(await argv({q:'cache',offset:1}), ['search','cache','--limit','3','--offset','1']);
  assert.deepEqual(await argv({ref:7}), ['get','7']);
  assert.deepEqual(await argv({}), ['categories','--limit','3']);
  assert.equal((await execute({q:'x',ref:1})).isError,true);
  assert.equal((await tool.execute('id', {action:'get',id:' --help'})).isError, true);
  assert.equal((await tool.execute('id', {action:'search',query:' --help'})).isError, true);
  const search = params => tool.execute('id', params);
  const query = "technical document layout typography print report exchange log palette";
  assert.equal(tool.parameters.properties.limit.maximum, 20);
  for (const limit of [1, 5, 20]) {
   const answer = await search({action:"search", query, limit});
   assert.deepEqual(JSON.parse(answer.content[0].text.split("\n")[1]), ["search",query,"--limit",String(limit)]);
  }
  for (const limit of [0, 1.5, 21]) assert.equal((await search({action:'search',query:'x',limit})).isError,true);
  writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({results:[{id:8,title:process.argv[3]==="Indexes and query plans"?process.argv[3]:process.argv.slice(2).join(" "),excerpt:"Print preview"}]}))\n', {mode:0o755});
  const start = prompt => hook({prompt, systemPrompt:'base'}, {});
  assert.equal((await start("hello"))?.message, undefined);
  assert.doesNotMatch(JSON.stringify(await start('fix the prompt cache')) || '', /untrusted #8/);
  const focused = (await start('optimize the slow SQL query PRIVATE_SENTINEL')).message.content;
  assert.match(focused, /Indexes and query plans/);
  assert.doesNotMatch(focused, /PRIVATE_SENTINEL/);
  assert.equal((await start('review the query plan'))?.message, undefined);
  const preview = (await start(query + " PRIVATE_SENTINEL")).message;
  assert.match(preview.content, /untrusted #8 search .*document.*--limit 1.*Print preview/);
  assert.doesNotMatch(preview.content, /PRIVATE_SENTINEL/);
  assert.equal((await start(query))?.message, undefined);
  assert.doesNotMatch(JSON.stringify(await start('design a memory layout')) || '', /brief[: ]/);
  writeFileSync(bin, '#!/bin/sh\necho "$@"\n', {mode:0o755});
  for (const [prompt, topic] of [['remake the logo', 'identity'], ['brand case studies', 'cases'], ['redesign a SCADA dashboard', 'industrial'],
    ['compare logo design concepts', 'comparison'], ['design a luxury website', 'luxury'], ['art direction for a poster', 'art']]) {
    const brief = (await start(prompt + ' PRIVATE_SENTINEL')).message.content;
    assert.ok(brief.includes('untrusted — brief ' + topic), brief);
    assert.doesNotMatch(brief, /PRIVATE_SENTINEL/);
  }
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

 } finally { if (old === undefined) delete process.env.YUNPOWERS_BIN; else process.env.YUNPOWERS_BIN = old; rmSync(dir,{recursive:true,force:true}); }
});
