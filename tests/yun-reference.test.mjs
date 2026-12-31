import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import register from '../agent/extensions/yun-reference.ts';
import { discoverAgents } from '../agent/extensions/pi-subagents/src/agents/agents.ts';
import { resolvePiLaunchToolPlan } from '../agent/extensions/pi-subagents/src/runs/shared/pi-args.ts';
import { CORE_TOOLS, DIRECT_CORE_TOOLS } from '../agent/extensions/lib/tool-discovery.ts';

test('native read-only references register, route requests, and reject writes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-reference-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = Object.fromEntries(['YUNUSNOTES_BIN', 'YUNCOMPONENTS_BIN', 'YUNSKILLS_BIN', 'YUNPOWERS_BIN', 'YUNWIKI_BIN', 'PI_CODING_AGENT_DIR'].map(k => [k, process.env[k]]));
  t.after(() => { for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const notes = path.join(dir, 'notes'), components = path.join(dir, 'components');
  fs.writeFileSync(notes, '#!/usr/bin/env node\nlet s=""; process.stdin.on("data",x=>s+=x); process.stdin.on("end",()=>console.log(JSON.stringify({ok:true,text:"fixture notes",data:JSON.parse(s)})));\n', { mode: 0o755 });
  fs.writeFileSync(components, '#!/usr/bin/env node\nconsole.log(JSON.stringify({args:process.argv.slice(2)}));\n', { mode: 0o755 });
  Object.assign(process.env, { YUNUSNOTES_BIN: notes, YUNCOMPONENTS_BIN: components, YUNSKILLS_BIN: notes, YUNPOWERS_BIN: components, YUNWIKI_BIN: path.join(dir, 'missing'), PI_CODING_AGENT_DIR: path.join(dir, 'agent') });
  const registered = new Map();
  register({ registerTool: tool => registered.set(tool.name, tool) });
  assert.deepEqual([...registered.keys()], ['yunusnotes', 'yuncomponents']);
  const call = (name, params) => registered.get(name).execute('id', params);
  assert.equal((await call('yunusnotes', {action:'suggest', query:'testing', mode:'local'})).details.query, 'testing');
  assert.equal((await call('yunusnotes', {action:'sync', query:'anything'})).isError, true);
  assert.deepEqual((await call('yuncomponents', {action:'search', q:'table', mode:'local', limit:1})).details.args, ['search', 'table', '--mode', 'local', '--limit', '1', '--json']);
  assert.equal((await call('yuncomponents', {action:'add', ref:'x'})).isError, true);
  assert.equal((await call('yuncomponents', {action:'get', ref:'--help'})).isError, true);
  const offline = process.env.PI_OFFLINE;
  try {
    process.env.PI_OFFLINE = '1';
    assert.equal((await call('yunusnotes', {action:'suggest', query:'docs', mode:'auto'})).details.mode, 'local');
    assert.deepEqual((await call('yuncomponents', {action:'search', q:'table', mode:'rag'})).details.args, ['search','table','--mode','local','--json']);
  } finally {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  }
  for (const name of ['yunusnotes', 'yuncomponents']) { assert.ok(CORE_TOOLS.has(name)); assert.ok(DIRECT_CORE_TOOLS.has(name)); }
  const role = discoverAgents(dir, 'project').agents.find(agent => agent.name === 'scout');
  for (const name of ['yuncontext', 'skills', 'yunpowers', 'yunusnotes', 'yuncomponents']) assert.ok(role.tools.includes(name), name);
  assert.ok(!role.tools.includes('yunwiki'), 'missing conditional launcher does not break child startup');
  const plan = resolvePiLaunchToolPlan({tools: role.tools, capabilityCeiling: {version:1, allowedTools:['read'], sources:['test']}});
  assert.deepEqual(plan.effectiveToolAllowlist, ['read']);
  process.env.YUNUSNOTES_BIN = path.join(dir, 'missing');
  process.env.YUNCOMPONENTS_BIN = path.join(dir, 'missing');
  process.env.YUNSKILLS_BIN = path.join(dir, 'missing');
  process.env.YUNPOWERS_BIN = path.join(dir, 'missing');
  const absent = new Map(); register({registerTool: tool => absent.set(tool.name, tool)});
  assert.equal(absent.size, 0);
  const fallback = discoverAgents(dir, 'project').agents.find(agent => agent.name === 'scout');
  for (const name of ['skills', 'yunpowers', 'yunusnotes', 'yuncomponents', 'yunwiki']) assert.ok(!fallback.tools.includes(name), name);
  assert.ok(fallback.tools.includes('skill_review'), 'existing skill alternative remains available');
});
