import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {collectSessionCost} from '../core/coding-agent/src/core/session-accounting.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const load=rel=>import(pathToFileURL(path.join(root,'agent',rel)));
const {classifyCostState,formatCost}=await load('extensions/lib/cost-states.ts');
const {buildSessionJsonExport}=await load('extensions/lib/session-export-json.ts');
const entry=(message,id)=>({type:'message',id,message});

test('an empty session spent nothing, while recorded activity without a price stays unknown',()=>{
  assert.equal(collectSessionCost([{type:'custom',customType:'jev-usage-v1',data:{outcome:'timeout',inputTokens:0}}]).formatted,'$?');
  assert.equal(collectSessionCost([]).formatted,'$0.000');
  assert.equal(collectSessionCost([{type:'session',id:'s'}]).formatted,'$0.000');
  assert.equal(collectSessionCost([entry({role:'assistant',provider:'p',model:'m',content:[],usage:{input:5,output:1}},'a')]).formatted,'$?');
});

test('the same evidence reads the same on the session footer and in the export',()=>{
  const reported=(total)=>({role:'assistant',provider:'p',model:'m',content:[],usage:{input:5,output:1,cost:{total,source:'provider-reported'}}});
  const unpriced={role:'assistant',provider:'p',model:'m',content:[],usage:{input:5,output:1}};
  const plan={role:'assistant',provider:'openai-codex',model:'m',content:[],usage:{input:5,output:1}};
  const estimate={role:'assistant',provider:'p',model:'m',content:[],usage:{input:5,output:1,cost:{total:.002,source:'estimate'}}};
  const cases={empty:[],reported:[reported(.25)],'reported + unknown':[reported(.25),unpriced],estimated:[estimate],'estimated + unknown':[estimate,unpriced],'plan':[plan],'plan + unknown':[plan,unpriced],unknown:[unpriced],'reported + plan':[reported(.25),plan]};
  for(const [name,messages] of Object.entries(cases)){
    const entries=[{type:'session',id:'s',version:3,timestamp:'2026-01-01T00:00:00.000Z',cwd:'/tmp'},...messages.map((message,i)=>({type:'message',id:`m${i}`,parentId:i?`m${i-1}`:null,timestamp:'2026-01-01T00:00:00.000Z',message}))];
    const core=collectSessionCost(entries);
    const flags={estimatedUsage:core.estimatedUsage,subscription:core.subscription,seen:core.seen};
    const state=classifyCostState({...flags,reported:core.reported,estimated:core.estimated,unknown:core.unknown,pending:core.pending});
    assert.equal(formatCost(core.total,state,flags),core.formatted,name);
    const exported=buildSessionJsonExport({header:entries[0],scope:'branch',branch:entries.slice(1),retained:entries.slice(1),model:{provider:'p',id:'m'},thinkingLevel:'high'});
    const cost=exported.normalized?.cost??exported.cost;
    assert.equal(cost.total,core.formatted,`${name}: export carries the footer label`);
    assert.equal(formatCost(core.total,cost.state,cost),core.formatted,`${name}: export state + flags reproduce it`);
  }
});

test('a duplicate refusal cannot erase a provider bill', () => {
  const receipt = usage => ({ type: 'custom', customType: 'auxiliary-model-usage-v1', data: {
    id: 'test-request', owner: 'jev', provider: 'openrouter', model: 'fixture', status: 'failed', usage,
  } });
  const refused = receipt({ dispatchOutcome: 'rejected' });
  assert.equal(collectSessionCost([refused]).formatted, '$0.000');
  const priced = receipt({ cost: { total: .30, source: 'provider-reported' } });
  assert.equal(collectSessionCost([priced, refused]).reported, .30);
  assert.equal(collectSessionCost([receipt({ cost: .30, dispatchOutcome: 'rejected' })]).total, .30);
});

test('only complete and unbilled rate-limit refusals settle legacy errors', () => {
  const message = { role:'assistant', stopReason:'error', provider:'fixture', model:'fixture', content:[],
    errorMessage:'429: {"code":429,"message":"Rate limit exceeded"}', usage:{input:0,output:0,cost:{total:0}} };
  const cost = overrides => collectSessionCost([entry({...message,...overrides},'answer')]);
  assert.equal(cost({}).formatted, '$0.000');
  for (const overrides of [{providerRetry:{status:504}}, {errorMessage:'429 rate limit'}, {responseId:'started'},
    {content:[{type:'text',text:'partial'}]}, {usage:{input:1}}, {errorMessage:'429: {"code":429,"message":"rate limit","usage":{}}'}])
    assert.equal(cost(overrides).unknown, true);
  assert.equal(cost({usage:{cost:.30}}).total,.30);
});
