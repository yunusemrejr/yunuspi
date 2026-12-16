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
  assert.equal((await tool.execute('id', {action:'get',id:'-oops'})).isError, true);
  assert.equal((await tool.execute('id', {action:'search',query:'x',limit:4})).isError, true);
 } finally { if (old === undefined) delete process.env.YUNPOWERS_BIN; else process.env.YUNPOWERS_BIN = old; rmSync(dir,{recursive:true,force:true}); }
});
