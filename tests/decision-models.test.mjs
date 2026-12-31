import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-models-'));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
delete process.env.PI_JEV;
delete process.env.PI_DECISIONS_SENSITIVE;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const jiti = createJiti(import.meta.dirname);
const { resolveDecisionSetting, parseTeamPatch, mergeTeamPatches } = await jiti.import('../agent/extensions/lib/team.ts');
const { rankOpenRouterDecisionModels, loadLiveDecisionModelOptions } = await jiti.import('../agent/extensions/lib/decision-models.ts');
const { askEffortJudge } = await jiti.import('../agent/extensions/lib/effort-judge.ts');

test('decision tiers inherit and override independently', () => {
  const team = mergeTeamPatches(parseTeamPatch({ team: { decision: 'jev', decisionSubagent: 'kev', decisionSubsubagent: 'inherit' } }, 'test')).team;
  assert.equal(resolveDecisionSetting(team), 'jev');
  assert.equal(resolveDecisionSetting(team, 'subagent'), 'kev');
  assert.equal(resolveDecisionSetting(team, 'subsubagent'), 'kev');
  team.decisionSubagent = 'inherit';
  assert.equal(resolveDecisionSetting(team, 'subsubagent'), 'jev');
  team.decisionSubsubagent = 'pplx';
  assert.equal(resolveDecisionSetting(team, 'subsubagent'), 'pplx');
  for (const name of ['drex', 'liquid']) {
    const cfg = parseTeamPatch({team:{decision:name,decisionSubagent:name,decisionSubsubagent:name}}, 'test');
    assert.equal(cfg.team.decision, name);
    assert.equal(cfg.team.decisionSubagent, name);
    assert.equal(cfg.team.decisionSubsubagent, name);
  }
  assert.throws(() => parseTeamPatch({team:{decisionSubagent:'invalid'}}, 'test'));
});

const model = (id, prompt, extra = {}) => ({id, name:id, context_length:131072, created: 1760000000, architecture:{output_modalities:['text']}, pricing:{prompt:String(prompt), completion:String(prompt * 2), request:'0'}, supported_parameters:['response_format'], ...extra});
test('ranking filters unsuitable routes and orders qualified models by actual call cost', () => {
  const rows = [model('qwen/qwen-32b', 0.000001), model('deepseek/flash', 0), model('qwen/qwen-3b', 0), model('anthropic/claude-4', 0), model('openai/gpt-5', 0), model('google/gemini-3', 0), model('qwen/reasoner', 0, {reasoning:{mandatory:true}}), model('qwen/image', 0, {architecture:{output_modalities:['image']}}), model('qwen/short', 0, {context_length:4096}), model('qwen/external', 0, {provider:'other'}), model('unknown/model',0,{context_length:16000,supported_parameters:[]})];
  const ranked = rankOpenRouterDecisionModels(rows, {paidVendors:'block', now: 1770000000000});
  assert.deepEqual(ranked.map(x => x.value), ['openrouter/deepseek/flash', 'openrouter/qwen/qwen-32b', 'openrouter/unknown/model']);
  assert.equal(ranked[0].pricePerM, 0);
  assert.equal(rankOpenRouterDecisionModels([rows[3]], {paidVendors:'allow'})[0].value, 'openrouter/anthropic/claude-4');
});

test('offline catalog uses only eligible registry models and supplies controls', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw Error('offline'); };
  try {
    const options = await loadLiveDecisionModelOptions({registry:{getAvailable:()=>[{provider:'openrouter',id:'qwen/qwen-32b',contextWindow:65536,cost:{input:0.1,output:0.2}}, {provider:'other',id:'qwen/qwen-32b',contextWindow:65536,cost:{input:0,output:0}}]}});
    assert.deepEqual(options.map(x=>x.value), ['auto','jev','kev','raven','drex','liquid','pplx','other/qwen/qwen-32b','openrouter/qwen/qwen-32b','off']);
  } finally { globalThis.fetch = original; }
});

test('expired models and mandatory reasoning are excluded; request charges affect ranking', () => {
  const rows = [model('qwen/expired', 0, {expiration_date:'2020-01-01'}), model('qwen/deprecated', 0, {deprecation:{deprecation_date:'2020-01-01'}}), model('qwen/thinking:thinking', 0), model('qwen/request-fee', 0, {pricing:{prompt:'0',completion:'0',request:'0.1'}}), model('qwen/cheap', 0.000001)];
  assert.deepEqual(rankOpenRouterDecisionModels(rows, {now:1770000000000}).map(x=>x.value), ['openrouter/qwen/cheap','openrouter/qwen/request-fee']);
});

test('live catalog is cached while policy is applied on each read', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return {ok:true,json:async()=>({data:[model('anthropic/claude-4',0),model('qwen/qwen-32b',0)]})}; };
  try {
    const registry = {getAvailable:()=>[{provider:'openrouter',id:'anthropic/claude-4'},{provider:'openrouter',id:'qwen/qwen-32b'}]};
    const blocked = await loadLiveDecisionModelOptions({paidVendors:'block',registry});
    const allowed = await loadLiveDecisionModelOptions({paidVendors:'allow',registry});
    assert.equal(calls, 1);
    assert.equal(blocked.some(x=>x.value === 'openrouter/anthropic/claude-4'),false);
    assert.equal(allowed.some(x=>x.value === 'openrouter/anthropic/claude-4'),true);
  } finally { globalThis.fetch = original; }
});

test('judge resolves tiers, parses fenced JSON and accepts configured providers', async () => {
  fs.writeFileSync(path.join(dir,'settings.json'), JSON.stringify({team:{decision:'off',decisionSubagent:'openrouter/qwen/qwen-32b',decisionSubsubagent:'inherit'}}));
  const open = {provider:'openrouter',id:'qwen/qwen-32b',api:'openai-completions',maxTokens:1000};
  const other = {provider:'other',id:'qwen-32b',api:'openai-completions',maxTokens:1000};
  let calls = 0;
  const ctx = {cwd:dir,modelRegistry:{getAvailable:()=>[open,other],completeSimple:async () => {calls++; return {stopReason:'stop',content:[{type:'text',text:'  ```json\n{"simple":0.8}\n```  '}]};}}};
  const q = {simple:{type:'noul',instructions:'Simple?'}};
  assert.equal((await askEffortJudge(ctx,'tier-test',{request:'repair typo'},q,{})).skipped,'disabled');
  assert.equal((await askEffortJudge(ctx,'tier-test',{request:'repair typo'},q,{tier:'subagent'})).answers.simple.noul,0.8);
  assert.equal(parseTeamPatch({team:{decisionSubsubagent:'other/qwen-32b'}}, 'test').team.decisionSubsubagent, 'other/qwen-32b');
  assert.throws(() => parseTeamPatch({team:{decision:'inherit'}}, 'test'));
  assert.equal(calls,1);
});

test('decision calls infer the subprocess tier and allow an explicit override', async () => {
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({team:{decision:'off',decisionSubagent:'other/child',decisionSubsubagent:'other/grandchild'}}));
  const models = ['child', 'grandchild'].map(id => ({provider:'other',id,api:'openai-completions',maxTokens:1000}));
  const sent = [];
  const ctx = {cwd:dir,modelRegistry:{getAvailable:()=>models,completeSimple:async m => {
    sent.push(m.id);
    return {stopReason:'stop',content:[{type:'text',text:'{"simple":0.8}'}]};
  }}};
  const q = {simple:{type:'noul',instructions:'Simple?'}};
  const oldDepth = process.env.PI_SUBAGENT_DEPTH;
  try {
    for (const [depth, expected] of [['0', 'disabled'], ['1', 'child'], ['2', 'grandchild'], ['3', 'grandchild'], ['invalid', 'disabled']]) {
      process.env.PI_SUBAGENT_DEPTH = depth;
      const result = await askEffortJudge(ctx, 'depth-test', {request:`case ${depth}`}, q, {});
      if (expected === 'disabled') assert.equal(result.skipped, expected);
      else { assert.equal(result.ok, true); assert.equal(sent.at(-1), expected); }
    }
    process.env.PI_SUBAGENT_DEPTH = '2';
    const override = await askEffortJudge(ctx, 'depth-test', {request:'override'}, q, {tier:'subagent'});
    assert.equal(override.ok, true);
    assert.equal(sent.at(-1), 'child');
  } finally {
    if (oldDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH; else process.env.PI_SUBAGENT_DEPTH = oldDepth;
  }
});


test('unregistered routes are blocked for an inheriting sub-subagent', async () => {
  fs.writeFileSync(path.join(dir,'settings.json'), JSON.stringify({team:{decision:'off',decisionSubagent:'openrouter/qwen/live-only',decisionSubsubagent:'inherit'}}));
  const template = {provider:'openrouter',id:'qwen/existing',api:'openai-completions',baseUrl:'https://openrouter.ai/api/v1',headers:{'X-Test':'yes'},compat:{supportsStore:false}};
  let sent;
  const ctx = {cwd:dir,modelRegistry:{getAvailable:()=>[template],completeSimple:async (m) => {sent=m; return {stopReason:'stop',content:[{type:'text',text:'{"simple":0.9}'}]};}}};
  const q = {simple:{type:'noul',instructions:'Simple?'}};
  assert.equal((await askEffortJudge(ctx,'live-only',{request:'fix typo'},q,{tier:'subsubagent'})).skipped,'decision-route-blocked');
  assert.equal(sent, undefined);
  fs.writeFileSync(path.join(dir,'settings.json'), JSON.stringify({team:{decision:'openrouter/auto',decisionSubagent:'inherit',decisionSubsubagent:'inherit'}}));
  assert.equal((await askEffortJudge(ctx,'single-seg-live',{request:'fix typo'},q,{tier:'subsubagent'})).skipped,'decision-route-blocked');
  fs.writeFileSync(path.join(dir,'settings.json'), JSON.stringify({team:{decision:'openrouter/anthropic/claude-new'}}));
  assert.equal((await askEffortJudge(ctx,'blocked-live',{request:'fix typo'},q,{})).skipped,'decision-route-blocked');
});


test('explicit typed selectors respect offline and sensitive privacy controls', async () => {
  const q={simple:{type:'noul',instructions:'Simple?'}};
  for (const decision of ['drex','liquid']) {
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({team:{decision}}));
    try {
      process.env.PI_OFFLINE='1';
      assert.equal((await askEffortJudge({cwd:dir},'private', {request:'normal task'}, q, {})).skipped,'disabled');
      delete process.env.PI_OFFLINE;
      process.env.PI_DECISIONS_SENSITIVE='1';
      assert.equal((await askEffortJudge({cwd:dir},'private', {request:'normal task'}, q, {})).skipped,'decision-unavailable');
      delete process.env.PI_DECISIONS_SENSITIVE;
      assert.equal((await askEffortJudge({cwd:dir},'private', {request:'confidential task'}, q, {})).skipped,'decision-private-or-large');
    } finally { delete process.env.PI_OFFLINE; delete process.env.PI_DECISIONS_SENSITIVE; }
  }
});

test('automatic course checks and explicit Raven can use cheap routes when flagship vendors are blocked', async () => {
  let fetches = 0;
  const original = globalThis.fetch, key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-test';
  globalThis.fetch = async () => { fetches++; throw Error('must not contact provider'); };
  try {
    for (const decision of ['auto', 'raven']) {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ team: { decision, paidVendors: 'block' } }));
      const result = await askEffortJudge({ cwd: dir }, 'course-check', { request: 'do the task', recentCalls: ['read'] }, { check: { type: 'noul' } }, {});
      assert.equal(result.ok, false);
    }
    assert.ok(fetches > 0);
  } finally { globalThis.fetch = original; if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key; }
});

test('automatic specialists run only for their bounded sites and respect privacy and explicit pins', async () => {
  const jev = await jiti.import('../agent/extensions/lib/jev-client.ts');
  const oldKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-test';
  const seen = [];
  jev.resetJevClient();
  jev.configureJevClient({fetchImpl: async (_url, opts) => {
    const model = JSON.parse(opts.body).model; seen.push(model);
    return {ok:true,status:200,json:async()=>({model,answers:{check:{type:'noul',noul:0.8}},usage:{input_tokens:10,cost:0}})};
  }});
  try {
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({team:{decision:'auto',paidVendors:'block'}}));
    const q={check:{type:'noul',instructions:'Relevant?'}};
    assert.equal((await askEffortJudge({cwd:dir},'command-request',{request:'inspect status'},q,{})).ok,true);
    assert.equal((await askEffortJudge({cwd:dir},'evidence-declined',{request:'skip screenshot'},q,{})).ok,true);
    assert.equal((await askEffortJudge({cwd:dir},'ordinary',{request:'inspect output'},q,{})).ok,true);
    assert.deepEqual(seen,['nace-ai/drex-max-v2','liquid/d1.3-ultra','typesafe/jev-1.16']);
    assert.equal((await askEffortJudge({cwd:dir},'command-request',{request:'private key'},q,{})).skipped,'decision-private-or-large');
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({team:{decision:'off',paidVendors:'allow'}}));
    assert.equal((await askEffortJudge({cwd:dir},'command-request',{request:'inspect'},q,{})).skipped,'disabled');
    assert.equal(seen.length,3);
  } finally { jev.resetJevClient(); if(oldKey===undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY=oldKey; }
});

test('explicit typed choices do not silently fall back to a different model', async () => {
  const jev = await jiti.import('../agent/extensions/lib/jev-client.ts');
  const oldKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-test';
  const seen = [];
  jev.resetJevClient();
  jev.configureJevClient({fetchImpl: async (_url, opts) => {
    const model = JSON.parse(opts.body).model;
    seen.push(model);
    return {ok:true,status:200,json:async()=>({model,answers:{check:{type:'noul',noul:0.5}},usage:{input_tokens:10,cost:0}})};
  }});
  try {
    for (const [choice, model] of [['pplx','perplexity/pplx-decider-v1.2'],['drex','nace-ai/drex-max-v2'],['liquid','liquid/d1.3-ultra']]) {
      fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({team:{decision:choice}}));
      const result = await askEffortJudge({cwd:dir},`explicit-${choice}`,{request:`case ${choice}`},{check:{type:'noul'}},{});
      assert.equal(result.ok,false);
      assert.equal(seen.at(-1),model);
    }
    assert.equal(seen.length,3);
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({team:{decision:'raven'}}));
    const result = await askEffortJudge({cwd:dir},'explicit-raven',{request:'test'}, {check:{type:'unsupported'}}, {});
    assert.equal(result.skipped,'decision-incompatible');
    assert.equal(seen.length,3);
  } finally { jev.resetJevClient(); if(oldKey===undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY=oldKey; }
});
