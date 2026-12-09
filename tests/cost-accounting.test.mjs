import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const agent=[path.join(root,'agent'),path.resolve(root,'..')].find(p=>fs.existsSync(path.join(p,'extensions/lib/session-cost.ts')));
const load=rel=>import(pathToFileURL(path.join(agent,rel)));
const {collectSessionCost:collect}=await load('extensions/lib/session-cost.ts');
const {addUsageCost,addAuxiliaryUsage,snapshotChildUsage,finalizeChildUsage}=await load('extensions/pi-subagents/src/shared/cost-accounting.ts');
const {sumResultsCost,sumResultsUsage,toAgentToolUsage}=await load('extensions/pi-subagents/src/shared/utils.ts');
const {persistSubagentCost}=await load('extensions/pi-subagents/src/extension/session-cost.ts');
const {collectAuxiliaryModelUsage}=await load('extensions/lib/cost-evidence.ts');
const {collectSessionMetrics}=await load('extensions/lib/session-metrics.ts');
const {toWaitCompletion}=await load('extensions/pi-subagents/src/runs/background/wait-completions.ts');
const coreRoot=[path.join(root,'core'),path.join(agent,'runtime','core')].find(p=>fs.existsSync(path.join(p,'ai','src','models.js')));
assert.ok(coreRoot,'owned core with ai/src/models.js not found');
const {calculateCost:calculate}=await import(pathToFileURL(path.join(coreRoot,'ai','src','models.js')));
const sliceFn=(src,decl)=>{const start=src.indexOf(decl);assert.ok(start>=0,decl.trim()+' missing from owned core');let i=src.indexOf('{',start),depth=0;for(;i<src.length;i++){const c=src[i];if(c==='\''||c==='"'||c==='`'){const q=c;i++;for(;i<src.length;i++){if(src[i]==='\\'){i++;continue;}if(src[i]===q)break;if(q==='`'&&src[i]==='$'&&src[i+1]==='{'){let d=1;i+=2;for(;i<src.length&&d;i++){if(src[i]==='{')d++;else if(src[i]==='}')d--;}i--;}continue;}}else if(c==='/'&&(src[i+1]==='/'||src[i+1]==='*')){if(src[i+1]==='/'){i=src.indexOf('\n',i);if(i<0)break;}else{i=src.indexOf('*/',i+2);if(i<0)break;i++;}}else if(c==='{')depth++;else if(c==='}'){depth--;if(!depth){i++;break;}}}return src.slice(start,i);};
const responsesSrc=fs.readFileSync(path.join(coreRoot,'ai','src','api','openai-responses.js'),'utf8');
const service=vm.runInNewContext(sliceFn(responsesSrc,'function getServiceTierCostMultiplier')+'\n'+sliceFn(responsesSrc,'function applyServiceTierPricing')+';applyServiceTierPricing',{URL});
for(const f of ['api/openai-completions.js','api/openai-responses.js']){assert.ok(fs.readFileSync(path.join(coreRoot,'ai','src',f),'utf8').includes("'gpt-4o-mini':5/3"),'service pricing table missing from owned '+f);}
const close=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-10,`${actual} != ${expected}`);
const usage=(total,source='provider-reported',extra={})=>({input:100,output:20,cacheRead:80,cacheWrite:0,cost:{total,source},...extra});
const empty=()=>({input:0,output:0,cacheRead:0,cacheWrite:0,cost:0,turns:0});
const message=(total,provider='openai',model='example',extra={})=>({type:'message',message:{role:'assistant',provider,model,usage:usage(total),...extra}});
const receipt=(runId,results)=>({type:'custom',customType:'subagent-cost-v1',data:{runId,results}});
const auxiliary=(id,status,usage,extra={})=>({type:'custom',customType:'auxiliary-model-usage-v1',data:{id,owner:'session-observer',provider:'deepseek',model:'deepseek-flash',status,...(usage?{usage}:{}),...extra}});
const child=(runId,cost,extra={})=>({runId,usage:{input:100,output:20,cacheRead:0,cacheWrite:0,turns:1,cost},...extra});
const model={provider:'openai',id:'gpt-5.6-sol',baseUrl:'https://api.openai.com/v1',cost:{input:4,output:20,cacheRead:.4,cacheWrite:5,tiers:[{inputTokensAbove:200000,input:8,output:30,cacheRead:.8,cacheWrite:10}]}};

test('cache estimates count reasoning within output once and do not establish rebilling',async()=>{
 const entries=[
  message(.01,'fixture','reasoner',{content:[],usage:{input:4000,cacheRead:10000,cacheWrite:0,output:4000,reasoning:3500}}),
  message(.01,'fixture','reasoner',{content:[],usage:{input:8500,cacheRead:15000,cacheWrite:4000,output:100,reasoning:0}}),
 ];
 const metrics=collectSessionMetrics(entries);
 assert.equal(metrics.invalidationExcessTokens,4500,'only a later comparable request can estimate excess');
 assert.equal(metrics.output,4100);assert.equal(metrics.reasoning,3500);
 assert.doesNotMatch(metrics.detail.join('\n'),/was rebilled|billed assistant turns|routes without caching/);
 const {analyzeSessionEntries}=await load('scripts/lib/token-cost-diagnostics.mjs');
 const diagnosis=analyzeSessionEntries(entries);
 assert.equal(diagnosis.totals.invalidationExcess,4500);
 assert.equal(diagnosis.totals.totalTokens,45600);
});

test('Span charges join session costs while legacy missing-price zero remains unknown',()=>{
 const span=data=>({type:'custom',customType:'span-usage-v1',data:{model:'fixture/sensor',...data}});
 const paid=collect([span({costUsd:.02})]);
 assert.equal(paid.reported,.02);assert.equal(paid.auxiliary.reported,.02);
 assert.equal(paid.rows[0].route,'openrouter/fixture/sensor');
 assert.equal(collect([span({costUsd:0})]).unknown,true,'old zero may have been missing provider cost');
 for(const data of [{costUsd:0,costSource:'provider-reported'},{cached:true,costUsd:0}]){
  const zero=collect([span(data)]);assert.equal(zero.total,0);assert.equal(zero.unknown,false);
 }
 assert.equal(collect([span({})]).unknown,true);
});

test('legacy ElevenLabs results recover exact units and current receipts supersede them once',()=>{
 const tool=(toolName,toolCallId,details)=>({type:'message',message:{role:'toolResult',toolName,toolCallId,details}});
 const speech=tool('narration_tts','speech-call',{provider:'elevenlabs',model:'eleven_v3',receipts:[
   {requestId:'fresh-speech',characterCost:'12',reused:false},
   {requestId:'cached-speech',characterCost:'99',reused:true},
 ]});
 const sound=tool('audio_generate','sound-call',{provider:'elevenlabs',model:'eleven_text_to_sound_v2',kind:'sfx',decodeVerified:true,requestId:null,characterCost:'20.5'});
 const malformed=tool('audio_generate','bad-call',{...sound.message.details,characterCost:'-1'});
 const local=tool('audio_generate','local-call',{...sound.message.details,provider:'local'});
 const cost=collect([speech,sound,speech,sound,malformed,local]);
 assert.equal(cost.unknown,true);
 assert.equal(cost.auxiliary.reported,0);
 assert.deepEqual(cost.rows.map(row=>row.billingUnits).sort((a,b)=>a-b),[12,20.5]);
 const terminal=(id,owner,model,data)=>auxiliary(id,'completed',usage(.01),{provider:'elevenlabs',owner,model,...data});
 const currentSpeech=terminal('modern-1','narration_tts','eleven_v3',{requestId:'fresh-speech',characterCost:12});
 const currentSound=terminal('modern-2','audio_generate','eleven_text_to_sound_v2',{toolCallId:'sound-call',characterCost:20.5});
 const current=collect([speech,sound,currentSpeech,currentSound]);
 assert.equal(current.total,.02);
 assert.equal(current.unknown,false);
 assert.equal(current.rows.reduce((sum,row)=>sum+row.billingUnits,0),32.5);
 const zero=collect([tool('audio_generate','free',{...sound.message.details,characterCost:'0'})]);
 assert.equal(zero.formatted,'$0.000');
});

test('provider receipts supersede incomplete or estimated snapshots for the same physical response',()=>{
 const reported=message(.1,'openrouter','example',{responseId:'shared-id'});
 const estimated=message(.25,'openrouter','example',{responseId:'shared-id',usage:usage(.25,'provider-estimate')});
 const incomplete=message(0,'openrouter','example',{responseId:'shared-id',usage:undefined,stopReason:'aborted'});
 const independent=message(.2,'fixture','example',{responseId:'shared-id'});
 for(const snapshots of [[incomplete,estimated,reported],[reported,estimated,incomplete]]){
  const result=collect([...snapshots, independent]);
  close(result.total,.3);
  assert.equal(result.estimated,0);
  assert.equal(result.unknown,false);
 }
});

test('OpenRouter BYOK adds upstream spend separately and flags missing upstream billing',()=>{
 const bill=(byok,upstreamInferenceCost)=>message(0,'openrouter','example',{usage:{
  ...usage(.01),cost:{total:.01,source:'provider-reported',byok,upstreamInferenceCost},
 }});
 close(collect([bill(false,.2)]).reported,.01);
 close(collect([bill(true,.2)]).reported,.21);
 assert.equal(collect([bill(true,.2)]).unknown,false);
 assert.equal(collect([bill(true,undefined)]).formatted,'$0.010000+?');
 assert.equal(collect([bill(true,0)]).unknown,false);
 const estimate=message(.20,'openrouter','example',{responseId:'byok-turn',usage:usage(.20,'estimate')});
 const receipt=bill(true,undefined);
 receipt.message.responseId='byok-turn';
 assert.equal(collect([estimate,receipt]).formatted,'$0.010000+?','confirmed gateway charge takes precedence over an earlier estimate');
});

test('known flat-plan routes do not add list prices from direct auxiliary calls',()=>{
 const aid=auxiliary('flat-plan','completed',usage(.12,'estimate'),{provider:'kimi-coding',model:'fixture'});
 assert.equal(collect([aid]).formatted,'sub');
});

test('per-request long-context thresholds include reads/writes and use actual output once',()=>{
 for(const [tokens,expected] of [[200000,2.44],[200001,3.880008]]){
  const u={input:tokens-100000,cacheRead:100000,cacheWrite:0,output:100000,reasoning:80000};
  calculate(model,u);close(u.cost.total,expected);assert.equal(u.cost.complete,true);
  assert.equal(u.cost.provider,'openai');assert.equal(u.cost.model,model.id);
 }
 const u={input:1,cacheRead:0,cacheWrite:200000,output:1};calculate(model,u);assert.equal(u.cost.inputTokensAbove,200000);
});

test('partial tiers inherit base buckets; hourly cache writes are disjoint',()=>{
 const m={...model,cost:{input:2,output:6,cacheRead:.2,cacheWrite:2.5,tiers:[{inputTokensAbove:100,input:4}]}};
 const u={input:100,output:10,cacheRead:0,cacheWrite:100,cacheWrite1h:50};calculate(m,u);
 close(u.cost.total,(400+60+125+400)/1e6);assert.equal(u.cost.rates.output,6);
 const bad={input:1,output:2,cacheRead:0,cacheWrite:5,cacheWrite1h:10};calculate(m,bad);assert.equal(bad.cost.complete,false);assert.ok(bad.cost.total>=0);
});

test('an hourly cache write is partial when its rate would be derived from a missing input price',()=>{
 // A catalog writes 0 for a price it does not know and lists the bucket in `missing`.
 const m={...model,cost:{input:0,output:6,cacheRead:.2,cacheWrite:2.5,missing:['input']}};
 const derived={input:0,output:10,cacheRead:0,cacheWrite:100,cacheWrite1h:50};calculate(m,derived);
 assert.equal(derived.cost.complete,false,'no input was billed, but twice the input price is the hourly write rate');
 const published={input:0,output:10,cacheRead:0,cacheWrite:100,cacheWrite1h:50};calculate({...m,cost:{...m.cost,cacheWrite1h:4}},published);
 assert.equal(published.cost.complete,true,'a published hourly rate needs no input price');
 close(published.cost.total,(60+125+200)/1e6);
});

test('token counts that are not plain non-negative numbers never corrupt a total',()=>{
 const bad={input:'12',output:-5,cacheRead:NaN,cacheWrite:Infinity,cost:{total:.1,source:'provider-reported'}};
 const a=empty();
 addAuxiliaryUsage(a,{type:'message_end',message:{role:'toolResult',toolName:'search',usage:bad}});
 addAuxiliaryUsage(a,{type:'message_end',message:{role:'toolResult',toolName:'search',usage:usage(.1)}});
 assert.deepEqual([a.input,a.output,a.cacheRead,a.cacheWrite],[100,20,80,0]);
 close(a.cost,.2);
 // The same counts arriving as stored receipts go through the folded ledger.
 const b=empty();
 addAuxiliaryUsage(b,{type:'entry_appended',entry:auxiliary('aux-bad','completed',bad)});
 addAuxiliaryUsage(b,{type:'entry_appended',entry:auxiliary('aux-good','completed',usage(.1))});
 const folded=snapshotChildUsage(b);
 assert.deepEqual([folded.input,folded.output,folded.cacheRead,folded.cacheWrite],[100,20,80,0]);
});

test('invalid and zero-placeholder prices remain partial, explicit zero is supported',()=>{
 const m={...model,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
 const u={input:100,output:10,cacheRead:0,cacheWrite:0};calculate(m,u);assert.equal(u.cost.complete,false);assert.equal(collect([message(0,'fixture','unknown',{usage:u})]).formatted,'$?');
 calculate({...m,cost:{...m.cost,knownFree:true}},u);assert.equal(u.cost.complete,true);assert.equal(collect([message(0,'fixture','free',{usage:u})]).unknown,false);
 calculate({...m,cost:{input:1,output:NaN,cacheRead:0,cacheWrite:0}},u);assert.equal(u.cost.complete,false);close(u.cost.total,.0001);
});

test('OpenAI fast alias, flex and regional pricing; compatible gateways keep their schedule',()=>{
 for(const [tier,multiplier] of [['default',1],['fast',2],['priority',2],['flex',.5]]){
  const u={input:100,output:20,cacheRead:10,cacheWrite:0};calculate(model,u);const n=u.cost.total;service(u,tier,model);close(u.cost.total,n*multiplier);
 }
 const u={input:100,output:20,cacheRead:10,cacheWrite:0};calculate(model,u);const n=u.cost.total;service(u,'fast',{...model,baseUrl:'https://us.api.openai.com/v1'});close(u.cost.total,n*2.2);
 for(const m of [{...model,provider:'gateway'}, {...model,baseUrl:'https://api.openai.com.other.invalid/v1'}]){
  const v={input:100,output:20,cacheRead:10,cacheWrite:0};calculate(m,v);const before=v.cost.total;service(v,'fast',m);assert.equal(v.cost.total,before);assert.equal(v.cost.complete,false);
 }
});

test('model switches and duplicate response delivery never reprice or recount history',()=>{
 const a=message(.25,'openai','model-a',{responseId:'response-a'}),b=message(.8,'openrouter','model-b');
 const c=collect([a,{type:'model_change',provider:'other'},a,b]);close(c.total,1.05);assert.equal(c.estimated,0);assert.equal(c.rows.length,2);
 assert.equal(collect([a],true).subscription,false,'selecting a subscription does not imply it was used');
});

test('child cost provenance survives mixed-model attempts and subscription responses',()=>{
 const a=empty();addUsageCost(a,usage(.25),'openrouter');a.turns++;a.input=100;
 addUsageCost(a,usage(.1,'estimate'),'openai');a.turns++;
 addUsageCost(a,usage(99,'estimate'),'openai-codex');a.turns++;
 close(a.cost,.35);assert.equal(a.costDetails.subscription,true);assert.equal(a.costDetails.unknown,false);
 const b=empty();addUsageCost(b,usage(0),'openrouter');b.turns++;
 const combined=sumResultsUsage([{usage:a},{usage:b}]);close(combined.cost,.35);close(combined.costDetails.reported,.25);
 assert.equal(toAgentToolUsage(combined).costDetails.subscription,true);
 const result=collect([receipt('group',[{runId:'a',usage:combined}])]);close(result.total,.35);assert.match(result.formatted,/\(sub\)/);
});

test('unknown child responses remain partial even when other turns have positive cost',()=>{
 const a=empty();addUsageCost(a,usage(.1));a.turns++;
 addUsageCost(a,usage(0,'estimate'));a.turns++;
 assert.equal(a.costDetails.unknown,true);const result=collect([receipt('group',[{usage:a}])]);close(result.total,.1);assert.equal(result.unknown,true);
});

test('compactions and non-delegation tools count once; delegated tool totals are excluded',()=>{
 const a=empty();addAuxiliaryUsage(a,{type:'compaction_end',result:{usage:usage(.2)}});
 addAuxiliaryUsage(a,{type:'message_end',message:{role:'toolResult',toolName:'search',usage:usage(.1)}});
 for(const toolName of ['subagent','bg_wait'])addAuxiliaryUsage(a,{type:'message_end',message:{role:'toolResult',toolName,usage:usage(100)}});
 close(a.cost,.3);assert.equal(a.input,200);assert.equal(a.turns,0);
 const entries=[{type:'compaction',id:'c',usage:usage(.2)},{type:'branch_summary',usage:usage(.1)}];
 close(collect([...entries,entries[0]]).auxiliary.reported,.3);
});

test('native linked summary receipts replace the legacy aggregate across child replay and incomplete copies',()=>{
 const first={...auxiliary('summary-1','completed',usage(.2),{owner:'compaction'}),accountingOnly:true};
 const second={...auxiliary('summary-2','completed',usage(.1),{owner:'compaction'}),accountingOnly:true};
 const checkpoint={type:'compaction',usage:{...usage(.3),summaryReceiptIds:['summary-1','summary-2']}};
 for(const entries of [[first,second,checkpoint],[first,checkpoint],[checkpoint]]) {
   close(collect(entries).auxiliary.reported,.3);
   const target=empty();
   for(const entry of entries) addAuxiliaryUsage(target, entry.type==='compaction'
     ? {type:'compaction_end',result:checkpoint} : {type:'entry_appended',entry});
   addAuxiliaryUsage(target,{type:'compaction_end',result:checkpoint});
   const result=snapshotChildUsage(target);
   close(result.cost,.3);
   assert.equal(result.costDetails.unknown,false);
   assert.equal(result.input, entries.length===3 ? 200 : 100);
 }
});

test('child hosted receipts reconcile in live snapshots and roll up once in the nested parent ledger',()=>{
 const target=empty();
 addUsageCost(target,usage(.1));
 target.turns++;
 const append=entry=>addAuxiliaryUsage(target,{type:'entry_appended',entry});
 const hosted=(id,status,bill)=>auxiliary(id,status,bill,{owner:'web_search',provider:'perplexity',model:'sonar'});
 const pending={...hosted('search','pending'),id:'pending-entry'};
 append(pending);
 assert.equal(snapshotChildUsage(target).costDetails.unknown,true);
 append({...hosted('search','completed',usage(.6,'provider-estimate')),id:'estimated-entry'});
 close(snapshotChildUsage(target).cost,.7);
 const reported={...hosted('search','completed',usage(.03)),id:'reported-entry'};
 append(reported);
 append(reported);
 append(pending);
 close(snapshotChildUsage(target).cost,.13);
 assert.equal(snapshotChildUsage(target).costDetails.unknown,false);
 append(hosted('unpriced','failed'));
 finalizeChildUsage(target);
 finalizeChildUsage(target);
 close(target.cost,.13);
 assert.equal(target.costDetails.unknown,true);
 assert.equal(target.turns,1,'auxiliary requests are not assistant turns');
 addAuxiliaryUsage(target,{type:'message_end',message:{role:'toolResult',toolName:'subagent',usage:usage(999)}});
 const native={runId:'child-proc',usage:target};
 const parent=collect([receipt('parent',[{runId:'parent-proc',usage:usage(.2),children:[native]}]),receipt('child-proc',[native])]);
 close(parent.total,.33);
 assert.equal(parent.unknown,true);
 assert.ok(parent.rows.some(row=>row.route==='perplexity/sonar'&&row.reported===.03));
});

test('child Jev and Span events deduplicate by entry and preserve confirmed zero',()=>{
 const legacy=(id,customType,data)=>({type:'entry_appended',entry:{type:'custom',id,customType,data}});
 const target=empty();
 const free=legacy('span-free','span-usage-v1',{model:'span',costUsd:0,costSource:'provider-reported'});
 addAuxiliaryUsage(target,free);
 assert.equal(collect([receipt('child-run',[{usage:snapshotChildUsage(target)}])]).formatted,'$0.000');
 const jev=legacy('jev-paid','jev-usage-v1',{model:'jev',costUsd:.02});
 const span=legacy('span-paid','span-usage-v1',{model:'span',costUsd:.04,costSource:'provider-reported'});
 for(const event of [free,jev,span,jev,span])addAuxiliaryUsage(target,event);
 finalizeChildUsage(target);
 const parent=collect([receipt('child-run',[{usage:target}])]);
 close(parent.total,.06);
 close(parent.reported,.04);
 close(parent.estimated,.02);
 assert.equal(parent.unknown,false);
});

test('late native identities replace unknown or priced wrapper evidence without a second charge',()=>{
 const measured={index:0,runId:'native-fixture',stopped:true,usage:usage(.01,'provider-reported',{turns:1})};
 for(const initial of [{index:0,stopped:true,exitCode:1}, {index:0,stopped:true,usage:usage(.01,'provider-reported',{turns:1})}]){
  const cost=collect([receipt('wrapper-fixture',[initial]),receipt('wrapper-fixture',[measured])]);
  close(cost.total,.01);assert.equal(cost.unknown,false);assert.equal(cost.pending,0);
 }
});

test('late wrapper-native linkage merges existing graphs and preserves reported corrections',()=>{
 const leafA=child('leaf-a',{total:.02,source:'provider-reported'});
 const leafB=child('leaf-b',{total:.03,source:'provider-reported'});
 const entries=[
  receipt('wrapper-fixture',[{index:0,usage:usage(.05,'estimate',{turns:1}),children:[leafA]}]),
  receipt('native-fixture',[{index:0,usage:usage(.01,'provider-reported',{turns:1}),children:[leafB]}]),
  receipt('parent-fixture',[{index:0,children:[{runId:'native-fixture',usage:usage(.01,'provider-reported',{turns:1})}]}]),
  receipt('wrapper-fixture',[{index:0,runId:'native-fixture',stopped:true}]),
  receipt('wrapper-fixture',[{index:0,runId:'native-fixture',usage:usage(.05,'estimate',{turns:1})}]),
 ];
 const cost=collect(entries);
 close(cost.total,.06);close(cost.reported,.06);close(cost.estimated,0);assert.equal(cost.unknown,false);
});

test('different native runs and attempts on a reused wrapper row remain separately charged',()=>{
 const a=child('native-a',{total:.01,source:'provider-reported'});
 const b=child('native-b',{total:.02,source:'provider-reported'});
 close(collect([receipt('wrapper',[a]),receipt('wrapper',[b]),receipt('wrapper',[a])]).total,.03);
 const cost=collect([
  receipt('wrapper',[{index:0,attempt:1,stopped:true}]),receipt('wrapper',[{...a,index:0,attempt:1}]),
  receipt('wrapper',[{index:0,attempt:2,stopped:true}]),receipt('wrapper',[{...b,index:0,attempt:2}]),
 ]);
 close(cost.total,.03);assert.equal(cost.unknown,false);
});

test('nested swarm, workflow-step and direct receipts deduplicate the same physical child',()=>{
 const leaf={id:'leaf',totalCost:{costUsd:.3}};
 const nested={id:'nested',children:[leaf],steps:[{children:[leaf]}]};
 const parent=child('parent',.2,{children:[nested]});
 const entries=[receipt('swarm',[parent]),receipt('fusion',[child('leaf',.3)])];
 close(collect(entries).total,.5);close(sumResultsCost([parent,child('leaf',.3)]).costUsd,.5);
});

test('inclusive totals do not add descendants twice, and persisted receipts preserve that graph',()=>{
 const parent=child('parent',.2,{children:[{id:'nested',totalCost:{costUsd:.5},children:[{id:'leaf',totalCost:{costUsd:.3}}]}]});
 const evidence=[],state={currentSessionId:'session',completionOwnerId:'owner'};
 persistSubagentCost({appendEntry:(customType,data)=>evidence.push({type:'custom',customType,data})},state,{...state,sessionId:'session',runId:'swarm',results:[parent]});
 close(collect(evidence).total,.7);close(collect([...evidence,receipt('extra',[child('leaf',.3)])]).total,.7);
 assert.equal(evidence[0].data.results[0].children[0].id,'nested');
});

test('partial and stale snapshots cannot regress totals; a settled run stays settled',()=>{
 const launch={type:'message',message:{role:'toolResult',toolName:'subagent',details:{runId:'run',asyncId:'run',results:[]}}};
 const entries=[launch,receipt('run',[child('child',.4)]),receipt('run',[child('child',.2)]),launch];
 const result=collect(entries);close(result.total,.4);assert.equal(result.pending,0);assert.equal(result.unknown,false);
 assert.equal(collect([message(1),launch]).unknown,true);
});

test('same-request provider billing can correct an earlier higher estimate',()=>{
 const a=empty();addUsageCost(a,usage(.5,'estimate'));a.turns=1;
 const b=empty();addUsageCost(b,usage(.4));b.turns=1;
 const c=collect([receipt('x',[{usage:a}]),receipt('x',[{usage:b}])]);close(c.total,.4);assert.equal(c.estimated,0);
});

test('zero provider amounts and sub-microdollar charges retain meaningful formatting',()=>{
 assert.equal(collect([message(0)]).formatted,'$0.000');
 assert.equal(collect([message(0,'fixture','m',{usage:usage(0,'provider-estimate')})]).formatted,'$~0.000');
 assert.match(collect([message(1e-9)]).formatted,/1\.000e-9/);
 const a=empty();addUsageCost(a,usage(1),'openai-codex');a.turns=1;
 assert.equal(collect([receipt('x',[{usage:a}])]).formatted,'sub');
});

test('wait/replay projection retains accounting without copying arbitrary fields',()=>{
 const a=empty();addUsageCost(a,usage(.2));a.turns=1;
 const projected=toWaitCompletion({results:[{usage:{...a,privatePayload:'never-copy'},runId:'child'}]},'run');
 assert.equal(projected.results[0].usage.costDetails.reported,.2);
 assert.doesNotMatch(JSON.stringify(projected),/never-copy/);
});

test('depth guard marks incomplete accounting, and sparse nested failures remain unknown',()=>{
 let node={id:'leaf',totalCost:{costUsd:1}};for(let i=0;i<20;i++)node={id:'level'+i,children:[node]};
 assert.equal(collect([receipt('x',[child('parent',.1,{children:[node]})])]).unknown,true);
 assert.equal(collect([receipt('x',[child('parent',.1,{children:[{id:'unpriced'}]})])]).unknown,true);
});


test('mixed child routes remain separate in the cost report after attempts merge',()=>{
 const a=empty();addUsageCost(a,usage(.2),'openai','model-a');a.turns++;
 addUsageCost(a,usage(.3),'openrouter','vendor/model-b');a.turns++;
 const merged=sumResultsUsage([{usage:a}]);
 const report=collect([receipt('x',[{usage:merged,model:'last-model'}])]);
 assert.deepEqual(report.rows.map(r=>r.route).sort(),['openai/model-a','openrouter/vendor/model-b']);
 close(report.rows.reduce((n,r)=>n+r.reported+r.estimated,0),report.total);
});


test('fast prices use the published model-specific factors and unknown schedules stay partial',()=>{
 for (const [id,factor] of [['gpt-5-mini',1.8],['gpt-4.1',1.75],['gpt-4.1-mini',1.75],['gpt-4o',1.7],['gpt-4o-mini',5/3],['o3',1.75],['o4-mini',20/11]]) {
  const u={input:100,output:10,cacheRead:20,cacheWrite:0};calculate({...model,id},u);const base=u.cost.total;service(u,'fast',{...model,id});close(u.cost.total,base*factor);
 }
 const u={input:100,output:10,cacheRead:0,cacheWrite:0};calculate({...model,id:'future-model'},u);service(u,'fast',{...model,id:'future-model'});assert.equal(u.cost.complete,false);
});

test('reported zero corrects a same-turn estimate and stale estimates cannot downgrade billing evidence',()=>{
 const a=empty();addUsageCost(a,usage(.5,'estimate'));a.turns=1;
 const b=empty();addUsageCost(b,usage(0));b.turns=1;
 close(collect([receipt('x',[{usage:a}]),receipt('x',[{usage:b}]),receipt('x',[{usage:a}])]).total,0);
 const c=empty();addUsageCost(c,usage(.5));c.turns=1;
 assert.equal(collect([receipt('x',[{usage:c}]),receipt('x',[{usage:a}])]).estimated,0);
});

test('native provider/auth billing classification follows each response across switches',async()=>{
 const sessionSrc=fs.readFileSync(path.join(coreRoot,'coding-agent','src','core','agent-session.js'),'utf8');
 const marker='/* PI_RESPONSE_BILLING_V1 */';
 const mStart=sessionSrc.indexOf(marker);
 assert.ok(mStart>=0,'owned core billing marker missing from agent-session.js');
 const exprEnd=sessionSrc.indexOf(', event))',mStart);
 assert.ok(exprEnd>mStart,'owned core billing expression anchor drift');
 const expr=sessionSrc.slice(mStart+marker.length,exprEnd).trim();
 const {isFlatPlanProvider}=await import(pathToFileURL(path.join(coreRoot,'ai','src','models.js')).href);
 const handle=vm.runInNewContext('(async function handle(event){await this._emitExtensionEvent(('+expr+', event))})',{isFlatPlanProvider});
 const delivered=[];
 const owner={modelRuntime:{isUsingSubscription:provider=>provider==='subscription-provider'},_emitExtensionEvent:event=>delivered.push(event)};
 // API-key token/step plans are flat subscriptions too, never marginal spend.
 for(const provider of ['subscription-provider','openai','stepfun-ai-step-plan','xiaomi-token-plan-sgp']){
  const event={type:'message_end',message:{role:'assistant',provider,model:'same-model',usage:usage(1,'estimate')}};
  await handle.call(owner,event);assert.equal(event.message.usage.cost.billing,provider==='openai'?'metered':'subscription');
 }
 assert.equal(isFlatPlanProvider('deepseek'),false);assert.equal(isFlatPlanProvider('kimi-coding'),true);
 const c=collect(delivered.map(event=>({type:'message',message:event.message})));
 assert.equal(c.total,1);assert.equal(c.subscription,true);
});

test('detached completion replay retains nested inclusive costs and run identities',()=>{
 const a=empty();addUsageCost(a,usage(.2));a.turns=1;
 const saved=toWaitCompletion({results:[{runId:'parent',usage:a,totalCost:{costUsd:.7},children:[{id:'leaf',totalCost:{costUsd:.5},privatePayload:'never-copy'}]}]},'run');
 close(collect([receipt('run',saved.results),receipt('other',[child('leaf',.5)])]).total,.7);
 assert.doesNotMatch(JSON.stringify(saved),/never-copy/);
});

test('helper wrapper accounting settles linked native runs without unattributed rows',()=>{
 const NATIVE='690ef1a3-410e-4c1e-ae81-7dc6de94c4d8';
 const file=`/sessions/parent/${NATIVE}/run-0/session.jsonl`;
 const lifecycle=(runId,state)=>({type:'custom',customType:'subagent-lifecycle-v1',data:{runId,mode:'single',state,results:[{index:0,status:state}]}});
 const entries=[
  receipt('auto-assist-1',[{index:0,status:'running'}]),
  lifecycle(NATIVE,'running'),
  lifecycle(NATIVE,'failed'),
  receipt('auto-assist-1',[{index:0,exitCode:1,error:'child-error',timedOut:true,sessionFile:file,model:'openrouter/free/model',usage:usage(.003),totalCost:{costUsd:.003}}]),
  lifecycle('auto-assist-1','failed'),
 ];
 const result=collect(entries);
 close(result.total,.003);assert.equal(result.pending,0);assert.equal(result.unknown,false);
 assert.ok(result.rows.every(r=>r.route!=='unattributed child'));
 // An in-flight wrapper (placeholder only) still leaves honest pending state.
 const flying=collect(entries.slice(0,2));
 assert.equal(flying.unknown,true);assert.equal(flying.pending,2);
 assert.ok(flying.rows.every(r=>r.route!=='unattributed child'));
});

test('a launched child with initial zero counters stays unknown through aggregation and persistence',async()=>{
 const {readCostEvidence}=await load('extensions/lib/cost-evidence.ts');
 const {buildUsedSummary}=await load('extensions/session-signals.ts');
 const {collectSessionMetrics}=await load('extensions/lib/session-metrics.ts');
 const {projectTranscriptChildren,reduceChildEvents}=await load('extensions/pi-subagents/src/runs/shared/child-ledger.ts');
 const initial=empty();
 assert.equal(readCostEvidence(initial).seen,false);
 assert.equal(readCostEvidence(initial).unknown,true);
 const aggregated=empty();addUsageCost(aggregated,initial);
 assert.equal(aggregated.costDetails.seen,false);assert.equal(aggregated.costDetails.unknown,true);
 assert.equal(aggregated.costByModel[0].evidence.unknown,true);
 const entries=[],state={currentSessionId:'fixture',completionOwnerId:'owner'};
 const persist=(runId,row)=>persistSubagentCost({appendEntry:(customType,data)=>entries.push({type:'custom',customType,data})},state,{sessionId:'fixture',completionOwnerId:'owner',runId,mode:'single',results:[row]});
 persist('started',{error:true,timedOut:true,exitCode:1,usage:aggregated});
 const unknown=collect(entries);
 assert.equal(unknown.formatted,'$?');assert.equal(unknown.unknown,true);assert.equal(unknown.pending,0);
 const row=buildUsedSummary(entries).runs[0];assert.equal(row.usageRecorded,false);assert.equal(row.costUsd,undefined);
 assert.equal(collectSessionMetrics(entries).childRowsWithUsage,0);
 assert.equal(reduceChildEvents(projectTranscriptChildren(entries)).tasks[0].attempts[0].usage,undefined);
 persist('no-child',{error:true,stage:'launch',childProcessStarted:false,usage:empty()});
 const noChild=entries.slice(-1), proof=collect(noChild);
 assert.equal(proof.formatted,'$0.000');assert.equal(proof.unknown,false);
 assert.equal(buildUsedSummary(noChild).runs[0].usageRecorded,true);
 assert.equal(reduceChildEvents(projectTranscriptChildren(noChild)).tasks[0].attempts[0].usage.turns,0);
 assert.equal(collectSessionMetrics(noChild).childRowsWithUsage,1);
 persist('priced',{exitCode:0,usage:usage(.03)});
 const partial=collect(entries);assert.equal(partial.total,.03);assert.equal(partial.unknown,true);assert.match(partial.formatted,/\+\?/);
 const sameAttempt=empty();addUsageCost(sameAttempt,usage(.03));addUsageCost(sameAttempt,initial);
 assert.equal(sameAttempt.cost,.03);assert.equal(sameAttempt.costDetails.unknown,true);
 assert.equal(collect([receipt('aggregate',[{usage:sameAttempt}])]).unknown,true);
});

test('provider zero receipts and complete free pricing remain known even with zero counters',async()=>{
 const {readCostEvidence,hasRecordedTokenUsage}=await load('extensions/lib/cost-evidence.ts');
 for(const cost of [{total:0,source:'provider-reported'},{total:0,source:'provider-estimate'},{total:0,complete:true}]){
  const u={...empty(),cost};
  assert.equal(readCostEvidence(u).seen,true);assert.equal(readCostEvidence(u).unknown,false);
  assert.equal(hasRecordedTokenUsage(u),true);
 }
 assert.equal(readCostEvidence({...empty(),cost:{total:0,complete:false}}).unknown,true);
 assert.equal(hasRecordedTokenUsage({cost:{total:0,source:'provider-reported'}}),false,'cost-only receipt cannot establish token counts');
});

test('auxiliary pending, timeout and late completion reconcile one physical request without fake agents',()=>{
 const pending=auxiliary('observer-1','pending'), timeout=auxiliary('observer-1','timeout');
 for(const entries of [[pending],[pending,timeout]]){
  const cost=collect(entries), metrics=collectSessionMetrics(entries);
  assert.equal(cost.formatted,'$?');assert.equal(cost.unknown,true);
  assert.equal(cost.pending,entries.length===1?1:0);
  assert.equal(metrics.auxiliary.calls,1);assert.equal(metrics.auxiliary.unknownUsage,1);
 }
 const final=auxiliary('observer-1','completed',usage(.03,'provider-reported',{reasoning:7}));
 const entries=[pending,timeout,final,final,pending,timeout];
 const cost=collect(entries), metrics=collectSessionMetrics(entries);
 close(cost.total,.03);close(cost.auxiliary.reported,.03);assert.equal(cost.unknown,false);assert.equal(cost.pending,0);
 assert.deepEqual(cost.rows.map(r=>[r.scope,r.route]),[['auxiliary','deepseek/deepseek-flash']]);
 assert.equal(metrics.auxiliary.calls,1);assert.equal(metrics.auxiliary.pending,0);assert.equal(metrics.auxiliary.usageRecorded,1);
 assert.equal(metrics.auxiliary.tokens,200);assert.equal(metrics.auxiliary.output,20);assert.equal(metrics.auxiliary.reasoning,7);
 for(const key of ['agents','agentsActive','agentsCompleted','agentsStopped','agentFailures','childTokens','childRows','responses','toolCalls','assistantTurns','input','output','reasoning'])assert.equal(metrics[key],0,key);
 assert.equal(metrics.jev.hits,0);assert.match(metrics.detail.join('\n'),/Auxiliary model requests: 1/);
 assert.deepEqual(collectAuxiliaryModelUsage(entries).rows.map(r=>r.status),['completed']);
});

test('auxiliary reported billing corrects estimates to zero and stale receipts cannot erase known usage',()=>{
 const estimated=auxiliary('observer-2','completed',usage(.5,'provider-estimate',{reasoning:10}));
 const reported=auxiliary('observer-2','completed',usage(0,'provider-reported',{reasoning:10}));
 const entries=[estimated,reported,estimated,auxiliary('observer-2','cancelled'),auxiliary('observer-2','pending')];
 const cost=collect(entries), metrics=collectSessionMetrics(entries);
 assert.equal(cost.total,0);assert.equal(cost.estimated,0);assert.equal(cost.unknown,false);assert.equal(cost.formatted,'$0.000');
 assert.equal(metrics.auxiliary.calls,1);assert.equal(metrics.auxiliary.tokens,200);assert.equal(metrics.auxiliary.reasoning,10);
 const noTokens=collectSessionMetrics([auxiliary('cost-only','failed',{cost:{total:.1,source:'provider-reported'}})]);
 assert.equal(noTokens.auxiliary.tokens,0);assert.equal(noTokens.auxiliary.usageRecorded,0);assert.equal(noTokens.auxiliary.unknownUsage,1);
 const initial=collect([auxiliary('initial','timeout',empty())]);
 assert.equal(initial.formatted,'$?');assert.equal(initial.unknown,true);
});

test('auxiliary identity bounds and immutable routes reject malformed metadata without misattribution',()=>{
 const first=auxiliary('observer-3','completed',usage(.2));
 const mismatch=auxiliary('observer-3','completed',usage(100),{model:'different-route'});
 const malformed=auxiliary('x'.repeat(161),'completed',usage(100));
 const entries=[first,mismatch,malformed,auxiliary('observer-3','completed',usage(.1),{owner:'other-helper'})];
 const cost=collect(entries), metrics=collectSessionMetrics(entries);
 close(cost.total,.3);assert.equal(cost.unknown,true);assert.equal(metrics.auxiliary.calls,2);assert.equal(metrics.auxiliary.truncated,true);
 assert.deepEqual(cost.rows.map(r=>r.route),['deepseek/deepseek-flash']);
 const secret=auxiliary('safe-fields','completed',{...usage(.1),prompt:'must-not-copy',response:'must-not-copy',cost:{total:.1,source:'provider-reported',endpoint:'must-not-copy'}});
 assert.doesNotMatch(JSON.stringify(collectAuxiliaryModelUsage([secret])),/must-not-copy/);
 assert.equal(collectAuxiliaryModelUsage([auxiliary('owner:id','completed',usage(.1),{owner:'first'}),auxiliary('id','completed',usage(.2),{owner:'first:owner'})]).rows.length,2);
});

test('retained auxiliary request totals do not evict old charges or double-count late updates',()=>{
 const entries=Array.from({length:10001},(_,i)=>auxiliary(`request-${i}`,'completed',usage(.000001)));
 entries.push(entries[0],auxiliary('request-0','pending'));
 const result=collect(entries);
 close(result.total,.010001);assert.equal(result.unknown,false);assert.equal(result.pending,0);
 assert.equal(collectSessionMetrics(entries).auxiliary.calls,10001);
});
