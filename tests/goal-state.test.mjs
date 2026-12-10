import test from 'node:test';
import assert from 'node:assert/strict';
import {createJiti} from 'jiti';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {tagGuardianRequestMessage} from '@yunuspi/coding-agent';

// The completion check's static steps read the git change set of ctx.cwd, as the SDK always supplies it.
// A clean one-commit repository gives them a real, deterministic input with nothing to report.
const cleanRepo=(()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'goal-state-repo-'));
 const git=args=>execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],{cwd:dir,stdio:'ignore'});
 git(['init','-q']);fs.writeFileSync(path.join(dir,'README.md'),'fixture\n');git(['add','README.md']);git(['commit','-q','-m','fixture']);
 process.on('exit',()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
})();

const jiti=createJiti(import.meta.dirname);
const gs=await jiti.import('../agent/extensions/lib/goal-state.ts');
const {intentBundleTools}=await jiti.import('../agent/extensions/lib/tool-discovery.ts');
const {default:goalExtension}=await jiti.import('../agent/extensions/goal.ts');
const {registerContinuationSource}=await jiti.import('../agent/extensions/lib/continuation-notice.ts');
const {isSessionStopped}=await jiti.import('../agent/extensions/lib/session-stop.ts');
const jev=await jiti.import('../agent/extensions/lib/jev-client.ts');
import {stubDecisions} from './fixtures/decision-stub.mjs';

const met=(goal,id,evidence='npm test: 12 passed, exit 0')=>{
 const out=gs.recordEvidence(goal,id,'met',evidence);
 assert.equal(out.error,undefined,out.error);
 return out.goal;
};
const settleAll=(goal)=>goal.criteria.reduce((g,c)=>met(g,c.id),goal);

test('a goal is seeded from the user words plus an end-to-end verification criterion',()=>{
 const goal=gs.createGoal('Make the parser handle nested quotes.\n- add regression tests\n- update the docs');
 const texts=goal.criteria.map(c=>c.text);
 assert.ok(goal.criteria.length>=4);
 assert.match(texts.join('\n'),/regression tests/);
 assert.equal(goal.criteria.at(-1).id,'V');
 assert.ok(goal.criteria.every(c=>c.status==='open'));
 assert.equal(gs.createGoal('x').criteria.length>=2,true,'even a terse goal keeps its own text plus verification');
});

test('argument grammar separates subcommands from goal text',()=>{
 assert.deepEqual(gs.parseGoalArgs(''),{kind:'status'});
 assert.deepEqual(gs.parseGoalArgs('pause'),{kind:'pause'});
 assert.deepEqual(gs.parseGoalArgs('stop'),{kind:'clear'});
 assert.deepEqual(gs.parseGoalArgs('retry'),{kind:'retry'});
 assert.deepEqual(gs.parseGoalArgs('criteria tests pass; docs updated'),{kind:'criteria',items:['tests pass','docs updated']});
 assert.deepEqual(gs.parseGoalArgs('clear the cache directory and rebuild'),{kind:'set',text:'clear the cache directory and rebuild'},'a goal that merely starts with a subcommand word stays a goal');
});

test('multiline criteria keep their authored boundaries',()=>{
 assert.deepEqual(gs.parseGoalArgs('criteria tests pass\ndocs updated'),{kind:'criteria',items:['tests pass','docs updated']});
});

test('evidence must describe an observation; vague completion claims are refused',()=>{
 const goal=gs.createGoal('Fix the login redirect and add a test');
 assert.match(gs.recordEvidence(goal,'C1','met','done').error,/observed/);
 assert.match(gs.recordEvidence(goal,'C1','met','it works great now for sure').error,/observed/);
 assert.match(gs.recordEvidence(goal,'C9','met','npm test passed 3/3').error,/No criterion/);
 assert.equal(gs.recordEvidence(goal,'c1','met','npm test: 3 passed, exit 0').goal.criteria[0].status,'met');
 assert.equal(gs.recordEvidence(goal,'C1','waived','superseded by the existing redirect helper').error,undefined,'a waiver only needs a reason');
});

test('criteria replacement keeps settled records and always keeps verification',()=>{
 let goal=gs.createGoal('Ship the exporter');
 goal=met(goal,'C1');
 goal=gs.setCriteria(goal,['export CSV with header','export handles unicode']);
 assert.equal(goal.criteria[0].status,'met');
 assert.deepEqual(goal.criteria.filter(c=>c.status==='open').map(c=>c.text),['export CSV with header','export handles unicode',goal.criteria.at(-1).text]);
 assert.equal(goal.criteria.at(-1).id,'V');
 assert.equal(new Set(goal.criteria.map(c=>c.id)).size,goal.criteria.length,'ids stay unique');
});

test('criteria drop agent-supplied id prefixes so ids are not nested',()=>{
 const goal=gs.setCriteria(gs.createGoal('Ship the exporter'),['C1: export CSV with header','V. verified end to end','C12) handles unicode']);
 assert.deepEqual(goal.criteria.filter(c=>c.status==='open').slice(0,3).map(c=>c.text),['export CSV with header','verified end to end','handles unicode']);
});

test('a full criteria list still keeps the verification criterion',()=>{
 let goal=gs.createGoal('Ship the exporter');
 goal=met(goal,'C1');
 goal=gs.setCriteria(goal,Array.from({length:gs.MAX_CRITERIA-1},(_,i)=>`refined requirement ${i+1}`));
 assert.equal(goal.criteria.length,gs.MAX_CRITERIA);
 assert.equal(goal.criteria.at(-1).id,'V','verification survives a list that fills the cap');
 assert.equal(goal.criteria.filter(c=>c.status==='open').length,gs.MAX_CRITERIA-1);
 // Even when settled records alone overflow the cap, verification outranks them.
 const crowded={...goal,criteria:goal.criteria.map(c=>c.id==='V'?{...c,status:'open'}:{...c,status:'met',evidence:'npm test: 12 passed, exit 0'})};
 const trimmed=gs.setCriteria(crowded,['one more requirement']);
 assert.ok(trimmed.criteria.length<=gs.MAX_CRITERIA,`capped at ${gs.MAX_CRITERIA}, got ${trimmed.criteria.length}`);
 assert.equal(trimmed.criteria.at(-1).id,'V','verification outranks trimmed settled records');
 assert.equal(new Set(trimmed.criteria.map(c=>c.id)).size,trimmed.criteria.length,'ids stay unique when the list is trimmed');
});

test('completion never waives open criteria when repeated',()=>{
 const goal=gs.createGoal('Ship the exporter');
 const refused=new Set();
 const first=gs.goalCompletionGate(goal,{unverifiedWrites:0,refused});
 assert.equal(first.block,true);
 assert.match(first.reason,/C1: Ship the exporter/);
 refused.add(first.key);
 const second=gs.goalCompletionGate(goal,{unverifiedWrites:0,refused});
 assert.equal(second.block,true);assert.equal(second.waived,false);
 const done=settleAll(goal);
 assert.equal(gs.goalCompletionGate(done,{unverifiedWrites:0,refused:new Set()}).block,false);
 const stale=gs.goalCompletionGate(done,{unverifiedWrites:3,refused:new Set()});
 assert.equal(stale.block,true);assert.match(stale.reason,/3 file change/);
});

test('a completion refusal for an earlier edit cannot waive a new edit with the same debt count', () => {
 const goal = settleAll(gs.createGoal('Ship the exporter'));
 const refused = new Set();
 const first = gs.goalCompletionGate(goal, { unverifiedWrites: 1, writeRevision: 1, refused });
 refused.add(first.key);
 const next = gs.goalCompletionGate(goal, { unverifiedWrites: 1, writeRevision: 2, refused });
 assert.equal(next.block, true);
 assert.notEqual(next.key, first.key);
});

test('the stop gate continues only a clean stop, and never loops without new evidence',()=>{
 const goal=gs.createGoal('Ship the exporter');
 const idle={lastStop:'stop',hasPendingMessages:false};
 assert.equal(gs.stopGate(undefined,idle),undefined);
 assert.equal(gs.stopGate({...goal,status:'paused'},idle),undefined);
 assert.equal(gs.stopGate(goal,{...idle,hasPendingMessages:true}),undefined,'queued user input wins');
 assert.equal(gs.stopGate(goal,{lastStop:'toolUse',hasPendingMessages:false}),undefined,'a turn that is still working is left alone');
 const aborted=gs.stopGate(goal,{lastStop:'aborted',hasPendingMessages:false});
 assert.equal(aborted.goal.status,'paused');assert.equal(aborted.nudge,undefined,'an interrupt pauses instead of fighting the user');

 let state=goal,sent=0;
 for(let i=0;i<10&&state.status==='active';i++){
  const decision=gs.stopGate(state,idle);
  state=decision.goal;
  if(decision.nudge)sent++;
 }
 assert.equal(state.status,'blocked');
 assert.equal(sent,gs.MAX_BLIND_STALLS,`without a decision model, ${gs.MAX_BLIND_STALLS} stalled continuations in a row block the goal`);
 assert.match(state.note,/No new evidence/);
});

test('evidence between continuations keeps the goal running up to the budget, then hands back',()=>{
 let state=gs.createGoal('a\n- b\n- c\n- d\n- e\n- f\n- g');
 const idle={lastStop:'stop',hasPendingMessages:false};
 let continuations=0;
 for(const criterion of [...state.criteria]){
  const decision=gs.stopGate(state,idle);
  if(decision.nudge){continuations++;state=decision.goal;state=met(state,criterion.id);}
  else break;
 }
 assert.ok(continuations>=1);
 assert.ok(continuations<=gs.MAX_NUDGES);
 const final=gs.stopGate({...state,nudges:gs.MAX_NUDGES,progressMark:'x'},idle);
 assert.equal(final.goal.status,'paused');assert.match(final.notice.text,/continuations used.*resume/);
 const closing=gs.stopGate(settleAll(gs.createGoal('Ship it')),idle);
 assert.match(closing.nudge,/goal\(\{action:"complete"/);
});

test('the anchor and kickoff are compact and the discovery marker stages the goal tool',()=>{
 const goal=gs.createGoal('Rebuild the pricing page so it loads in under a second');
 assert.equal(gs.goalAnchor({...goal,status:'paused'}),undefined);
 const anchor=gs.goalAnchor(goal);
 assert.match(anchor,/automatic harness reminder, not a new user message/);
 assert.equal(gs.goalAnchor(goal),anchor,'unchanged goals produce byte-stable reminders');
 assert.match(anchor,/\[ \] C1/);assert.ok(anchor.length<1_200);
 assert.deepEqual(intentBundleTools(gs.goalKickoff(goal)),['goal']);
 assert.deepEqual(intentBundleTools('Please explain the goal of this module'),[],'ordinary prompts never stage it');
});

test('a goal keeps the user\'s words as typed: line breaks stay and long prompts are not clipped',()=>{
 // Long prompts pass through verbatim by user direction; a goal used to flatten and cut at 2,000 characters.
 const long=Array.from({length:60},(_,i)=>`- requirement ${i+1}: keep the ${'detailed '.repeat(8)}behaviour intact`).join('\n');
 const goal=gs.createGoal(`Rework the importer\r\n\r\n${long}`);
 assert.ok(goal.text.length>2_000,'nothing is clipped at the old 2,000 character limit');
 assert.match(goal.text,/^Rework the importer\n\n- requirement 1:/,'line breaks survive and CRLF is normalised');
 assert.ok(goal.text.endsWith('behaviour intact'));
 assert.ok(gs.goalKickoff(goal).includes(goal.text),'the model receives the whole goal');
 assert.ok(!gs.goalAnchor(goal).includes(goal.text)&&gs.goalAnchor(goal).length<4_500,'the per-turn anchor stays bounded however long the goal is');
 const absurd=gs.createGoal('x'.repeat(gs.MAX_GOAL_TEXT*2));
 assert.equal(absurd.text.length,gs.MAX_GOAL_TEXT,'only a runaway paste is bounded');
});

test('persisted snapshots restore the latest goal on a branch',()=>{
 const a=gs.createGoal('first');const b={...met(gs.createGoal('second'),'C1'),id:'gb'};
 const entries=[{type:'custom',customType:'goal-state-v1',data:a},{type:'message'},{type:'custom',customType:'goal-state-v1',data:b}];
 assert.equal(gs.restoreGoal(entries).id,'gb');
 assert.equal(gs.restoreGoal([{type:'custom',customType:'other',data:a}]),undefined);
});

let harnessCount=0;
function harness({failSend=false}={}){
 const sessionId=`goal-fixture-${++harnessCount}`;
 const handlers={},commands={},tools={},entries=[],sent=[],sentOptions=[],notes=[],emitted=[];
 const listeners={};
 const pi={
  on:(name,fn)=>{(handlers[name]??=[]).push(fn);},
  registerCommand:(name,options)=>{commands[name]=options;},
  registerTool:(tool)=>{tools[tool.name]=tool;},
  appendEntry:(customType,data)=>{entries.push({type:'custom',customType,data});},
  sendUserMessage:async(text,options)=>{if(failSend)throw new Error('input queue closed');sent.push(text);sentOptions.push(options);},
  getActiveTools:()=>['read'],setActiveTools:()=>{},
  events:{emit:(name,event)=>{emitted.push({name,event});for(const fn of listeners[name]??[])fn(event);},on:(name,fn)=>{(listeners[name]??=[]).push(fn);return()=>{};}},
 };
 const ctx={cwd:cleanRepo,ui:{notify:(text,level)=>notes.push({text,level}),setStatus:()=>{}},sessionManager:{getBranch:()=>entries,getSessionId:()=>sessionId},hasPendingMessages:()=>false};
 goalExtension(pi);
 const emit=async(name,event={})=>{let out;for(const fn of handlers[name]??[]){const result=await fn(event,ctx);if(result!==undefined)out=result;}return out;};
 const call=(params)=>tools.goal.execute('id',params,undefined,undefined,ctx).then(r=>r.content[0].text);
 return {commands,entries,sent,sentOptions,notes,emit,call,ctx,emitted,bus:pi.events,tools};
}

test('goal calls are barriers and an interrupt after a tool-use response pauses the goal', async()=>{
 const h=harness();
 await h.commands.goal.handler('Verify the exporter',h.ctx);
 assert.equal(h.tools.goal.executionMode,'sequential','completion waits for earlier tools in the batch');
 await h.emit('message_end',{message:{role:'assistant',stopReason:'toolUse'}});
 await h.emit('agent_end',{messages:[],aborted:true});
 await h.emit('agent_settled');
 assert.equal(h.entries.at(-1).data.status,'paused');
 assert.equal(h.sent.length,1,'the stopped run must not queue a goal continuation');
});

test('a queued kickoff is screened: copies already waiting and kickoffs for a stopped goal are dropped',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 const kickoff=h.sent[0];
 const queue=text=>h.emit('input',{text,source:'interactive',streamingBehavior:'followUp'});
 assert.equal(await queue(kickoff),undefined,'the first queued copy is accepted');
 assert.deepEqual(await queue(kickoff),{action:'handled'},'an identical copy already waiting is dropped');
 await h.emit('message_start',{message:{role:'user',content:[{type:'text',text:kickoff}]}});
 assert.equal(await queue(kickoff),undefined,'once delivered, a later resume may queue it again');
 await h.emit('message_start',{message:{role:'user',content:kickoff}});
 assert.equal(await h.emit('input',{text:kickoff,source:'interactive'}),undefined,'an idle send is never held back');
 assert.equal(await h.emit('input',{text:kickoff,source:'interactive'}),undefined,'and idle sends are not remembered as queued');
 await h.call({action:'blocked',reason:'Needs a human listening review of the final mix.'});
 assert.deepEqual(await h.emit('input',{text:kickoff,source:'interactive'}),{action:'handled'},'a kickoff for a goal that is no longer active is dropped');
 assert.equal(await h.emit('input',{text:'the sound is too loud',source:'interactive'}),undefined,'ordinary input is untouched');
 await h.commands.goal.handler('resume',h.ctx);
 const resumed=h.sent.at(-1);
 assert.equal(await queue(resumed),undefined);
 await h.emit('agent_settled');
 assert.equal(await queue(resumed),undefined,'a queue that settled empty (Stop cleared it) holds nothing back');
});

test('a planned project runner that passes the whole plan clears the goal\'s write debt, in either event order',async()=>{
 for(const order of ['result-first','event-first']){
  const h=harness();
  await h.commands.goal.handler('Add garrisonable castles',h.ctx);
  for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'forttest seed 12345: ok'});
  await h.emit('tool_result',{toolName:'edit',input:{path:'map.cpp'}});
  const command='make -s -j2 && ./build/onehour --forttest';
  await h.emit('tool_call',{toolName:'bash',toolCallId:'chain',input:{command}});
  if(order==='event-first')h.bus.emit('project-tests-plan-passed',{callId:'chain',revision:3});
  await h.emit('tool_result',{toolName:'bash',toolCallId:'chain',input:{command},details:{exitCode:0}});
  if(order==='result-first')h.bus.emit('project-tests-plan-passed',{callId:'chain',revision:3});
  assert.match(await h.call({action:'complete'}),/Goal achieved/,order);
 }
 const h=harness();
 await h.commands.goal.handler('Add garrisonable castles',h.ctx);
 for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'forttest seed 12345: ok'});
 await h.emit('tool_result',{toolName:'edit',input:{path:'map.cpp'}});
 await h.emit('tool_call',{toolName:'bash',toolCallId:'other',input:{command:'./build/onehour --forttest'}});
 await h.emit('tool_result',{toolName:'bash',toolCallId:'other',input:{command:'./build/onehour --forttest'},details:{exitCode:0}});
 assert.match(await h.call({action:'complete'}),/file change/,'an unplanned project binary is still not verification by itself');
});

test('an earlier background verification cannot clear later edits',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'npm test: 9 passed, exit 0'});
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 await h.emit('tool_call',{toolName:'bg_run',toolCallId:'check',input:{command:'npm test'}});
 await h.emit('tool_result',{toolName:'bg_run',toolCallId:'check',input:{command:'npm test'},details:{taskId:'check-1'}});
 await h.emit('tool_result',{toolName:'edit',input:{path:'b.ts'}});
 await h.emit('message_end',{message:{role:'custom',customType:'background-task-notification',details:{taskId:'check-1',status:'completed',exitCode:0,command:'npm test'}}});
 assert.match(await h.call({action:'complete'}),/file change/);
});

test('restoring a goal preserves unverified edits',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'npm test: 9 passed, exit 0'});
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 await h.emit('session_start');
 assert.match(await h.call({action:'complete'}),/file change/);
});

test('planning a check does not verify a goal',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'npm test: 9 passed, exit 0'});
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 await h.emit('tool_result',{toolName:'project_tests',input:{action:'plan'},details:{projectTests:{status:'planned'}}});
 assert.match(await h.call({action:'complete'}),/file change/);
});

test('one settled run can issue only one goal continuation',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});
 await h.emit('agent_settled');
 await h.emit('agent_settled');
 assert.equal(h.sent.length,2);
 assert.equal(h.entries.at(-1).data.nudges,1);
});

test('only delivered corrections steer the current goal, and separate work does not add goal debt', async () => {
 const h = harness();
 await h.commands.goal.handler('Ship the exporter', h.ctx);
 const queue = (id, text, streamingBehavior) => h.emit('input', { requestId: id, text, source: 'interactive', streamingBehavior });
 const deliver = (id, text) => h.emit('message_start', { message: tagGuardianRequestMessage({ role: 'user', content: text }, { requestId: id }) });
 const finish = async () => {
  await h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
  await h.emit('agent_settled');
 };
 await queue('rejected', 'New task: explain this unrelated log.');
 await queue('amend', "Also don't do a GitHub release.");
 await deliver('amend', "Also don't do a GitHub release.");
 assert.match((await h.emit('context', { messages: [] })).messages[0].content, /Ship the exporter/);
 await finish();
 assert.equal(h.sent.length, 2, 'an amendment keeps automatic pursuit');

 await queue('pivot', 'New task: explain this unrelated log.', 'steer');
 await deliver('pivot', 'New task: explain this unrelated log.');
 assert.equal(await h.emit('context', { messages: [] }), undefined);
 await h.emit('tool_result', { toolName: 'edit', input: { path: 'other.ts' } });
 await finish();
 assert.equal(h.sent.length, 2, 'explicit pivots can suspend automatic pursuit even mid-run');
 assert.equal(h.entries.at(-1).data.verification?.revision ?? 0, 0);
 await h.commands.goal.handler('resume', h.ctx);
 await h.emit('message_start', { message: { role: 'user', content: h.sent.at(-1) } });
 assert.match((await h.emit('context', { messages: [] })).messages[0].content, /Ship the exporter/);
});

test('an undelivered rejection does not reopen an achieved goal', async () => {
 const h = harness();
 await h.commands.goal.handler('Ship the exporter', h.ctx);
 await h.commands.goal.handler('done', h.ctx);
 const correction = 'The result is still broken.\nKeep the file names.';
 await h.emit('input', { requestId: 'correction', text: correction, source: 'rpc' });
 assert.equal(h.entries.at(-1).data.status, 'achieved');
 await h.emit('message_start', { message: tagGuardianRequestMessage({ role: 'user', content: correction }, { requestId: 'correction' }) });
 assert.equal(h.entries.at(-1).data.status, 'active');
 assert.ok(h.entries.at(-1).data.text.endsWith(correction));
 assert.ok(h.entries.at(-1).data.criteria.every(criterion => criterion.status === 'open'));
});

test('/goal drives a session: kickoff, evidence-gated completion, and a bounded continuation',async()=>{
 const h=harness();
 await h.commands.goal.handler('Make the exporter handle unicode and add tests',h.ctx);
 assert.equal(h.sent.length,1);assert.match(h.sent[0],/^\[goal-tracked/);
 assert.match(await h.call({action:'complete'}),/refused/);
 // A finished answer with open criteria is continued, not accepted.
 await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});
 await h.emit('agent_settled');
 assert.equal(h.sent.length,2);assert.match(h.sent[1],/continuation 1/);
 // Context carries the definition of done every turn, and only one copy.
 const first=(await h.emit('context',{messages:[]}),undefined);
 // Record evidence for everything; edits since verification block completion.
 const state=()=>h.entries.at(-1).data;
 for(const criterion of state().criteria)assert.match(await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'}),/Recorded/);
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await h.call({action:'complete'}),/1 file change/);
 await h.emit('tool_result',{toolName:'bash',input:{command:'npm test'}});
 assert.match(await h.call({action:'complete'}),/Goal achieved/);
 assert.equal(state().status,'achieved');
 await h.emit('agent_settled');
 assert.equal(h.sent.length,2,'an achieved goal never continues');
});

test('the kickoff is the user\'s own request; harness continuations never are',async()=>{
 // Core treats `source:"extension"` input as synthetic: the Guardian opens no task for it, prompt
 // analysis and design-direction guidance skip it, and the requirement ledger and memory never see it.
 // A /goal kickoff carries the user's words, so it must arrive authored. A continuation must not.
 const h=harness();
 await h.commands.goal.handler('Redesign the settings page',h.ctx);
 assert.deepEqual(h.sentOptions[0],{authored:true,userText:'Redesign the settings page',deliverAs:'followUp'},'the kickoff is authored input that carries the user\'s own words');
 await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});
 await h.emit('agent_settled');
 assert.match(h.sent[1],/continuation 1/);
 assert.equal(h.sentOptions[1],undefined,'a continuation is harness-generated and stays synthetic');
 await h.emit('message_end',{message:{role:'assistant',stopReason:'aborted'}});
 await h.emit('agent_settled');
 await h.commands.goal.handler('resume',h.ctx);
 assert.deepEqual(h.sentOptions.at(-1),{authored:true,userText:'Redesign the settings page',deliverAs:'followUp'},'resuming restarts the user\'s request, also authored');
});

test('an interrupt pauses the goal and blocked reports reach the user without another turn',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 await h.emit('message_end',{message:{role:'assistant',stopReason:'aborted'}});
 await h.emit('agent_settled');
 assert.equal(h.entries.at(-1).data.status,'paused');
 assert.equal(h.sent.length,1);
 await h.commands.goal.handler('resume',h.ctx);
 assert.equal(h.sent.length,2);
 assert.match(await h.call({action:'blocked',reason:'need the production API key'}),/blocked/);
 await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});
 await h.emit('agent_settled');
 assert.equal(h.sent.length,2,'a blocked goal waits for the user');
 assert.match(h.notes.at(-1).text,/Goal blocked/);
});

test('a background run settles its own debt: starting one verifies nothing, finishing green does',async()=>{
 // Each assertion needs its own goal: a refused completion keys the gate, and a
 // second identical call is a deliberate recorded waiver rather than a re-refusal.
 async function settled(command,details){
  const h=harness();
  await h.commands.goal.handler('Ship the exporter',h.ctx);
  for(const criterion of h.entries.at(-1).data.criteria)await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
  await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
  if(command!==null)await h.emit('tool_result',{toolName:'bg_run',input:{command}});
  if(details)await h.emit('message_end',{message:{role:'custom',customType:'background-task-notification',details}});
  return h.call({action:'complete'});
 }
 assert.match(await settled('pnpm test',null),/1 file change/,'a launched background run leaves the debt intact');
 assert.match(await settled('pnpm test',{status:'failed',exitCode:1,command:'pnpm test'}),/1 file change/,'a failed background run is not verification');
 assert.match(await settled('pnpm test',{status:'killed',command:'pnpm test'}),/1 file change/,'a killed background run is not verification');
 assert.match(await settled('pnpm test',{status:'completed',exitCode:0,command:'pnpm test'}),/Goal achieved/,'a green background check clears the debt');
 assert.match(await settled('npm install',{status:'completed',exitCode:0,command:'npm install'}),/1 file change/,'an unrelated green background job is not verification');
 assert.match(await settled('pnpm test',{status:'completed',exitCode:0,command:'pnpm test'}),/Goal achieved/);
});

test('an unfinished goal keeps its tool; a settled goal silences follow-ups until it is active again',async()=>{
 const h=harness();
 const pin=async()=>{h.emitted.length=0;await h.emit('before_agent_start');return h.emitted.find(e=>e.name==='adaptive-pipeline-selection')?.event;};
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 assert.equal((await pin()).persistent,true);
 assert.match(await h.call({action:'blocked',reason:'Needs the production API key from the user.'}),/blocked/);
 assert.equal(isSessionStopped(h.ctx),true,'a blocked goal stops automatic follow-ups');
 const blocked=await pin();
 assert.deepEqual([blocked.names,blocked.persistent],[['goal'],true],'"go on" after a block can still close the goal');
 await h.commands.goal.handler('resume',h.ctx);
 assert.equal(isSessionStopped(h.ctx),false,'resuming lifts the stop');
 for(const criterion of h.entries.at(-1).data.criteria)await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
 assert.match(await h.call({action:'complete'}),/^Goal achieved\./);
 assert.equal(isSessionStopped(h.ctx),true,'an achieved goal stops test, review and delivery follow-ups');
 assert.equal((await pin()).persistent,false,'an achieved goal releases its tool');
 await h.commands.goal.handler('Ship the importer',h.ctx);
 assert.equal(isSessionStopped(h.ctx),false,'a new goal starts unstopped');
});

test('only the verification gaps actually reported can be waived on retry',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 const state=()=>h.entries.at(-1).data;
 const reason='The test runner is unavailable in this fixture.';
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await h.call({action:'complete',reason}),/refused/,'open criteria refuse even with a reason');
 assert.match(await h.call({action:'complete',reason}),/refused/,'a second attempt still cannot bypass open criteria');
 for(const criterion of state().criteria)await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
 assert.match(await h.call({action:'complete',reason}),/1 file change/);
 await h.emit('tool_result',{toolName:'edit',input:{path:'b.ts'}});
 assert.match(await h.call({action:'complete',reason}),/2 file change/,'an earlier refusal cannot authorize this new edit');
 assert.match(await h.call({action:'complete',reason}),/recorded waiver/);
 assert.equal(state().status,'achieved');
});

test('a spent waiver does not carry over to a later, unrelated gap',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 const state=()=>h.entries.at(-1).data;
 for(const criterion of state().criteria)await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
 // One edit, refused, then deliberately waived. A bare repeat no longer waives:
 // the waiver needs the reason each gap cannot close, and that reason is recorded.
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await h.call({action:'complete'}),/1 file change/);
 assert.match(await h.call({action:'complete'}),/still unresolved[\s\S]*call complete again with reason/);
 assert.equal(state().status,'active','a reasonless repeat leaves the goal open');
 assert.match(await h.call({action:'complete',reason:'The user said to ship without re-running tests.'}),/recorded waiver/);
 assert.equal(state().status,'achieved');
 assert.match(state().note,/recorded waiver: The user said to ship without re-running tests\./);
 // A later goal in the same session must refuse a fresh unverified edit, not inherit it.
 await h.commands.goal.handler('Ship the importer',h.ctx);
 for(const criterion of state().criteria)await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
 await h.emit('tool_result',{toolName:'edit',input:{path:'b.ts'}});
 assert.match(await h.call({action:'complete'}),/1 file change/,'a fresh unverified edit is refused, not waived by an older approval');
 // And within one goal, a second gap of the same shape after re-verification is also fresh.
 const h2=harness();
 await h2.commands.goal.handler('Ship the exporter',h2.ctx);
 for(const criterion of h2.entries.at(-1).data.criteria)await h2.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
 await h2.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await h2.call({action:'complete'}),/1 file change/);
 assert.match(await h2.call({action:'complete',reason:'No test runner exists in this fixture project.'}),/recorded waiver/);
 // Resume re-arms the same goal; a fresh unverified edit must refuse again rather
 // than inherit the waiver that closed it.
 await h2.commands.goal.handler('resume',h2.ctx);
 await h2.emit('tool_result',{toolName:'bash',input:{command:'npm test'}});
 await h2.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await h2.call({action:'complete'}),/1 file change/,'the spent waiver does not re-open the gate');
});

test('a continuation that cannot be sent is reported, not swallowed',async()=>{
 const h=harness({failSend:true});
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 assert.equal(h.sent.length,0,'the kickoff itself failed too, and reported it');
 assert.match(h.notes.at(-1).text,/Goal kickoff failed: input queue closed/);
 await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});
 await h.emit('agent_settled');
 // The run settled with criteria open, so the harness claimed it was continuing.
 assert.ok(h.notes.some(n=>/continuing \(1\)/.test(n.text)),'the harness announced the continuation');
 // The claim must be followed by the truth: the nudge never left the harness.
 assert.match(h.notes.at(-1).text,/could not continue \(input queue closed\)/);
 assert.match(h.notes.at(-1).text,/criteria are still open; \/goal resume restarts it/);
 assert.equal(h.entries.at(-1).data.nudges,1,'the attempt is still counted, and the stall gate still bounds it');
});

test('goal check lists criteria and unverified edits, then reports every step settled',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 const open=await h.call({action:'check'});
 assert.match(open,/\[ \] C1 /);
 assert.match(open,/Resolve the open steps/);
 for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'npm test: 9 passed, exit 0'});
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 const edited=await h.call({action:'check'});
 assert.match(edited,/\[!\] 1 file change\(s\) since the last passing test/);
 assert.doesNotMatch(edited,/Every step is settled/);
 assert.doesNotMatch(edited,/did not count/);
 await h.emit('tool_call',{toolName:'bash',toolCallId:'t0',input:{command:'npm test 2>&1 | tail -20 && git diff'}});
 const noted=await h.emit('tool_result',{toolName:'bash',toolCallId:'t0',input:{command:'npm test 2>&1 | tail -20 && git diff'},content:[{type:'text',text:'9 passed'}],details:{exitCode:0}});
 assert.deepEqual(noted.content.map(part=>part.text),['9 passed','[goal] This run does not count as the check for your last change: its output is piped, which hides whether it passed. Run `npm test` as its own command before completing the goal.'],'the run itself says it cannot count and names the command that would');
 await h.emit('tool_call',{toolName:'bash',toolCallId:'t0b',input:{command:'cd app; npm test; echo "exit=$?"'}});
 assert.equal(await h.emit('tool_result',{toolName:'bash',toolCallId:'t0b',input:{command:'cd app; npm test; echo "exit=$?"'},content:[],details:{exitCode:0}}),undefined,'said once per change, not on every run');
 assert.match(await h.call({action:'check'}),/The last run did not count \(`cd app; npm test; echo "exit=\$\?"`\): it is joined to other commands, so its own exit status is not seen\. Run `cd app && npm test` as its own command/,'a check that could not count is named with the reason and the command to run');
 await h.emit('tool_call',{toolName:'bash',toolCallId:'t1',input:{command:'npm test'}});
 await h.emit('tool_result',{toolName:'bash',toolCallId:'t1',input:{command:'npm test'},details:{exitCode:0}});
 const settled=await h.call({action:'check'});
 assert.match(settled,/Every step is settled; call goal complete\./);
 assert.match(await h.call({action:'complete'}),/Goal achieved/);
});

test('a filtered check inside a chain counts as it ran, with the pipefail prefix project tests put in front',async()=>{
 const command='cd app && node --test 2>&1 | tail -25 && echo "===DIFF===" && git diff';
 for(const [exitCode,settled] of [[0,true],[1,false]]){
  const h=harness();
  await h.commands.goal.handler('Ship the exporter',h.ctx);
  for(const c of h.entries.at(-1).data.criteria)await h.call({action:'met',id:c.id,evidence:'npm test: 9 passed, exit 0'});
  await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
  // The call is seen as the model wrote it; the result carries the command that ran.
  await h.emit('tool_call',{toolName:'bash',toolCallId:'c0',input:{command}});
  await h.emit('tool_result',{toolName:'bash',toolCallId:'c0',input:{command:`set -o pipefail; ${command}`},details:{exitCode}});
  const text=await h.call({action:'check'});
  if(settled)assert.match(text,/Every step is settled; call goal complete\./);
  else assert.match(text,/\[!\] 1 file change\(s\) since the last passing test/);
 }
});

test('one completion call records criterion results atomically and still refuses unverified edits',async()=>{
 const h=harness();
 await h.commands.goal.handler('Ship the exporter',h.ctx);
 const state=()=>h.entries.at(-1).data;
 const results=state().criteria.map(c=>({id:c.id,evidence:'Exporter unicode regression: 9 tests passed, exit 0'}));
 const before=state();
 assert.match(await h.call({action:'complete',results:[results[0],{id:'V',evidence:'done'}]}),/must state what was observed/);
 assert.equal(state(),before,'an invalid batch leaves every criterion unchanged');
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await h.call({action:'complete',results}),/1 file change/);
 assert.ok(state().criteria.every(c=>c.status==='met'),'valid evidence is retained while native verification remains open');
 await h.emit('tool_result',{toolName:'bash',input:{command:'npm test'},details:{exitCode:0}});
 assert.match(await h.call({action:'complete'}),/Goal achieved/);
 const direct=harness();
 await direct.commands.goal.handler('Ship the exporter',direct.ctx);
 assert.match(await direct.call({action:'complete',results:direct.entries.at(-1).data.criteria.map(c=>({id:c.id,evidence:'Exporter regression: 9 tests passed, exit 0'}))}),/Goal achieved/);
 assert.equal(direct.entries.at(-1).data.status,'achieved','no separate met, status or check calls are needed');
});

test('batch evidence keeps individual waivers and rejects duplicate or unknown criteria without partial writes',()=>{
 const goal=gs.createGoal('Ship the exporter');
 for(const results of [
  [{id:'C1',evidence:'test passed: 1/1'},{id:'c1',evidence:'test passed: 1/1'}],
  [{id:'C1',evidence:'test passed: 1/1'},{id:'missing',evidence:'test passed: 1/1'}],
  [],
 ]) {
  const outcome=gs.recordEvidenceBatch(goal,results);
  assert.ok(outcome.error);assert.equal(outcome.goal,goal);
 }
 const recorded=gs.recordEvidenceBatch(goal,[{id:'C1',status:'waived',evidence:'Superseded by the existing exporter; no new artifact requested.'},{id:'V',evidence:'Existing output inspected: unicode filenames preserved.'}]);
 assert.equal(recorded.error,undefined);
 assert.deepEqual(recorded.goal.criteria.map(c=>c.status),['waived','met']);
});

test('settled closes a fully verified goal without a bookkeeping continuation, but never waives verification debt',async()=>{
 for(const edited of [false,true]) {
  const h=harness();
  await h.commands.goal.handler('Ship the exporter',h.ctx);
  await h.call({action:'met',results:h.entries.at(-1).data.criteria.map(c=>({id:c.id,evidence:'Exporter tests: 9 passed, exit 0'}))});
  if(edited) await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
  await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});
  await h.emit('agent_settled');
  await h.emit('agent_settled');
  assert.equal(h.entries.at(-1).data.status,edited?'active':'achieved');
  assert.equal(h.sent.length,edited?2:1,'only unresolved work wakes the model');
 }
});

test('documentation after a passing check does not force another test run; executable MDX and unknown writes do',async()=>{
 for(const file of ['CHANGELOG.md','docs/guide.rst','component.mdx',undefined]) {
  const h=harness();await h.commands.goal.handler('Ship the exporter and update its docs',h.ctx);
  await h.emit('tool_result',{toolName:'edit',input:{path:'exporter.ts'}});
  await h.emit('tool_result',{toolName:'bash',input:{command:'npm test'},details:{exitCode:0}});
  await h.emit('tool_result',{toolName:'write',input:{path:file}});
  const result=await h.call({action:'complete',results:h.entries.at(-1).data.criteria.map(c=>({id:c.id,evidence:'Exporter tests: 9 passed, exit 0; final documentation diff inspected.'}))});
  assert.match(result,file?.endsWith('.md')||file?.endsWith('.rst')?/Goal achieved/:/1 file change/);
 }
});

test('automatic goal closure respects another owner\'s verification gaps and pending background work',async()=>{
 for(const background of [false,true]) {
  const h=harness();await h.commands.goal.handler('Ship the exporter',h.ctx);
  let pending=true;
  const dispose=registerContinuationSource({name:'goal fixture',session:h.ctx.sessionManager,
   pending:()=>background&&pending?['existing job will resume this session']:[],
   verificationReceipts:()=>!background&&pending?[{source:'tests',id:'failed',state:'unresolved',line:'Current exporter regression failed.'}]:[]});
  try {
   await h.call({action:'met',results:h.entries.at(-1).data.criteria.map(c=>({id:c.id,evidence:'Exporter diff inspected: expected unicode output present.'}))});
   await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});await h.emit('agent_settled');
   assert.equal(h.entries.at(-1).data.status,'active');
   assert.equal(h.sent.length,background?1:2,'pending background work resumes itself; unresolved verification gets a bounded continuation');
   pending=false;
   await h.emit('message_end',{message:{role:'assistant',stopReason:'stop'}});await h.emit('agent_settled');
   assert.equal(h.entries.at(-1).data.status,'achieved');
  } finally {dispose();}
 }
});

// --- proof the user declined, and a review that could not run -----------------------------------------------------------
const typed=text=>({type:'message',message:{role:'user',content:[{type:'text',text}]}});
const RECEIPTS={
 tests:{source:'project-tests',id:'suite',state:'unverified',line:'project tests: the suite has not run on this revision'},
 taste:{source:'taste',id:'revise',state:'revise',line:'taste: the verdict asks for a revision',requiresUserWaiver:true},
 outage:{source:'taste',id:'outage',state:'outage',line:'Taste review outage, not a verdict: finish the rest and name it in the final report. Cause (2 failed starts): spawn failed',requiresUserWaiver:true},
 outageOpen:{source:'taste',id:'outage',state:'outage',line:'Taste review outage, not a verdict: finish the rest and name it in the final report. Cause (2 failed starts): spawn failed'},
};
/** A goal whose criteria are all met, with the user's typed words and the receipts the owners would report. */
async function settledGoal(t,{said,receipts=[]}={}){
 const h=harness();
 await h.commands.goal.handler('Make the exporter handle unicode and add tests',h.ctx);
 for(const criterion of h.entries.at(-1).data.criteria)assert.match(await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'}),/Recorded/);
 if(said)h.entries.push(typed(said));
 const disposers=receipts.map(receipt=>registerContinuationSource({name:receipt.source,session:h.ctx.sessionManager,pending:()=>[],verificationReceipts:()=>[receipt]}));
 t.after(()=>disposers.forEach(dispose=>dispose()));
 return h;
}
const SKIPPED='Skipped the project tests: you asked not to run them.';
const skipNotes=h=>h.notes.filter(note=>note.text===SKIPPED);

test('a declined project-test receipt does not hold the goal back: one line to the user, one question per kind and set of messages',async t=>{
 const asked=stubDecisions(t,jev,()=>({declined:0.95,required:0.05}));
 const h=await settledGoal(t,{said:'Fix the exporter, but please do not run the tests',receipts:[RECEIPTS.tests]});
 assert.match(await h.call({action:'check'}),/Every step is settled/);
 assert.match(await h.call({action:'complete'}),/Goal achieved/);
 assert.equal(asked.length,1,'asked once, not once per gate pass');
 assert.deepEqual(asked[0].state.userMessages,['Fix the exporter, but please do not run the tests'],'the evidence is the user\'s own message');
 assert.equal(skipNotes(h).length,1,'the user is told once');
 assert.equal(h.entries.filter(entry=>entry.customType==='evidence-declined-v1').length,1,'the reason is recorded');
});

test('a refusal is honoured only on a clear answer: no decision model, an error or a doubtful answer keeps the demand',async t=>{
 const cases={'decision model off':[()=>({declined:1,required:0}),{enabled:false}],'transport error':[()=>500],'doubtful answer':[()=>({declined:0.6,required:0.4})],'the user asked for it':[()=>({declined:0.05,required:0.95})]};
 for(const [name,[answer,options]] of Object.entries(cases)){
  stubDecisions(t,jev,answer,options);
  const h=await settledGoal(t,{said:'Please add tests for the exporter',receipts:[RECEIPTS.tests]});
  const refusal=await h.call({action:'complete'});
  assert.match(refusal,/refused/,name);assert.match(refusal,/project tests: the suite has not run/,name);
  assert.equal(skipNotes(h).length,0,name);
 }
 const asked=stubDecisions(t,jev,()=>({declined:0.95,required:0.05}));
 const none=await settledGoal(t,{receipts:[RECEIPTS.tests]});
 assert.match(await none.call({action:'complete'}),/refused/,'no typed message, no refusal to read');
 assert.equal(asked.length,0,'the question is not asked without the user\'s words');
});

test('a taste receipt and the goal\'s own file-change receipt are never lifted by a refusal',async t=>{
 const asked=stubDecisions(t,jev,()=>({declined:0.97,required:0.03}));
 const h=await settledGoal(t,{said:'No tests, no screenshots, no review, skip the taste review, no checks at all',receipts:[RECEIPTS.tests,RECEIPTS.taste]});
 await h.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 const refusal=await h.call({action:'complete'});
 assert.match(refusal,/refused/);assert.match(refusal,/1 file change/,'a build, check or run is still owed after a change');
 assert.match(refusal,/taste: the verdict asks for a revision/);
 assert.doesNotMatch(refusal,/project tests: the suite/,'only the declined kind is lifted');
 assert.equal(asked.length,1,'the question is asked about project tests only, never about taste or file changes');
});

test('a taste outage is reported but never enforced, whether or not the taste owner marks it for the user\'s waiver',async t=>{
 for(const outage of [RECEIPTS.outage,RECEIPTS.outageOpen]){
  const h=await settledGoal(t,{receipts:[outage]});
  const report=await h.call({action:'check'});
  assert.match(report,/Every step is settled/);assert.match(report,/Taste review outage, not a verdict/,'the report shows the outage as a line');
  const done=await h.call({action:'complete'});
  assert.match(done,/Goal achieved/,'no refusal before accepting an outage');assert.match(done,/Taste review outage, not a verdict/);
 }
 const unknown=await settledGoal(t,{receipts:[{...RECEIPTS.outageOpen,state:'unavailable',id:'unavailable',line:'taste: the review is unavailable'}]});
 assert.match(await unknown.call({action:'complete'}),/refused/,'a state the gate does not know is enforced as before');
});

test('identical refused closes end on the agent\'s assurance: missing reviews close as unverified, a failed check stops the goal',async t=>{
 const goalOf=h=>h.entries.filter(entry=>entry.data?.criteria).at(-1).data;
 const missing={source:'taste',id:'none',state:'none',line:'No taste verdict has been recorded for the current revision abc.',requiresUserWaiver:true};
 const reason='Docs and installs only; no interface changed, so a taste review cannot apply.';
 const h=await settledGoal(t,{receipts:[missing]});
 assert.match(await h.call({action:'complete',reason}),/refused/);
 const second=await h.call({action:'complete',reason});
 assert.match(second,/refused/);assert.match(second,/your assurance closes the goal/,'the second refusal names the way out');
 assert.match(await h.call({action:'complete',reason}),/Goal closed on your assurance/);
 assert.equal(goalOf(h).status,'achieved');
 assert.match(goalOf(h).note,/Completed with unverified checks/);assert.match(goalOf(h).note,/No taste verdict/);assert.match(goalOf(h).note,/cannot apply/);

 const bare=await settledGoal(t,{receipts:[missing]});
 for(let i=0;i<4;i++)assert.match(await bare.call({action:'complete'}),/refused/,'without a stated reason the claim is not an assurance');
 assert.equal(goalOf(bare).status,'active');

 const edited=await settledGoal(t,{receipts:[missing]});
 await edited.call({action:'complete',reason});await edited.call({action:'complete',reason});
 await edited.emit('tool_result',{toolName:'edit',input:{path:'a.ts'}});
 assert.match(await edited.call({action:'complete',reason}),/refused/,'a change between attempts starts the count again');
 assert.equal(goalOf(edited).status,'active');

 const failed=await settledGoal(t,{receipts:[RECEIPTS.taste]});
 for(let i=0;i<2;i++)assert.match(await failed.call({action:'complete',reason}),/refused/);
 assert.match(await failed.call({action:'complete',reason}),/Goal stopped as blocked/,'a check that ran and failed is never closed on assurance');
 assert.equal(goalOf(failed).status,'blocked');assert.match(goalOf(failed).note,/checks failed: taste: the verdict asks for a revision/);
 const closeWith=async state=>{const g=await settledGoal(t,{receipts:[{...missing,id:state,state,line:`Review state ${state}.`}]});for(let i=0;i<3;i++)await g.call({action:'complete',reason});return goalOf(g).status;};
 assert.equal(await closeWith('needs_work'),'blocked','a failure word in any spelling stops the goal');
 assert.equal(await closeWith('terminal-blocked'),'blocked');
 assert.equal(await closeWith('unblocked'),'achieved','a word that only contains a failure word is no failure');
});

// --- the session log -----------------------------------------------------------------------------------------------------
test('the session log hears each change of a goal and nothing from an unchanged save',async t=>{
 const sink=Symbol.for('yunus-pi.health.v1'),before=globalThis[sink],heard=[];
 globalThis[sink]=(type,data)=>{if(type==='goal.state')heard.push(data);};
 t.after(()=>{if(before===undefined)delete globalThis[sink];else globalThis[sink]=before;});
 const h=harness();
 await h.commands.goal.handler('Make the exporter handle unicode and add tests',h.ctx);
 const criteria=h.entries.at(-1).data.criteria;
 assert.equal(heard.length,1);
 assert.deepEqual(heard[0],{status:'active',from:undefined,criteria:criteria.length,settled:0,nudges:heard[0].nudges,stalls:heard[0].stalls,activeMs:heard[0].activeMs});
 await h.call({action:'met',id:criteria[0].id,evidence:'npm test: 9 passed, exit 0'});
 assert.equal(heard.length,2);assert.equal(heard[1].status,'active');assert.equal(heard[1].from,'active');assert.equal(heard[1].settled,1,'a settled criterion is a change');
 await h.call({action:'met',id:criteria[0].id,evidence:'npm test: 9 passed, exit 0'});
 assert.equal(heard.length,2,'recording the same result again sends nothing');
 for(const criterion of criteria.slice(1))await h.call({action:'met',id:criterion.id,evidence:'npm test: 9 passed, exit 0'});
 assert.equal(heard.at(-1).settled,criteria.length);
 const before_done=heard.length;
 assert.match(await h.call({action:'complete'}),/Goal achieved/);
 assert.equal(heard.length,before_done+1);
 assert.deepEqual([heard.at(-1).status,heard.at(-1).from,heard.at(-1).criteria,heard.at(-1).settled],['achieved','active',criteria.length,criteria.length]);
});

const goalEntries=h=>h.entries.filter(entry=>entry.customType==='goal-state-v1');

test('identical goal saves write one snapshot, a changed one writes one more, and a new session starts with its own',async()=>{
 const h=harness();
 await h.commands.goal.handler('Verify the exporter',h.ctx);
 await h.commands.goal.handler('pause',h.ctx);
 const settled=goalEntries(h).length;
 for(let i=0;i<4;i++)await h.commands.goal.handler('pause',h.ctx);
 assert.equal(goalEntries(h).length,settled,'pausing again changes nothing but a clock');
 await h.commands.goal.handler('resume',h.ctx);
 assert.equal(goalEntries(h).length,settled+1,'a changed save is appended');
 await h.commands.goal.handler('pause',h.ctx);
 assert.equal(goalEntries(h).length,settled+2);
 await h.emit('session_start',{reason:'new'});
 await h.commands.goal.handler('pause',h.ctx);
 await h.commands.goal.handler('pause',h.ctx);
 assert.equal(goalEntries(h).length,settled+3,'the new session file gets one snapshot even though the last one written was the same state');
});

test('the final active time is written when the session ends or switches, and a restore reads either shape',async t=>{
 t.mock.timers.enable({apis:['Date'],now:1_700_000_000_000});
 const h=harness();
 await h.commands.goal.handler('Verify the exporter',h.ctx);
 await h.emit('turn_end');
 t.mock.timers.tick(90_000);
 await h.emit('turn_end');
 const before=goalEntries(h).length;
 assert.ok(!goalEntries(h).some(entry=>entry.data.activeMs>=90_000),'time that only ticked was not appended yet');
 await h.emit('session_before_switch');
 assert.equal(goalEntries(h).length,before+1,'the switch writes the final active time');
 assert.ok(goalEntries(h).at(-1).data.activeMs>=90_000);
 await h.emit('session_shutdown');
 assert.equal(goalEntries(h).length,before+1,'nothing more to write at the end');
 // Old versions appended every save; the new one appends fewer. Both restore the same goal.
 const latest=goalEntries(h).at(-1).data;
 const oldShape=[{...latest,activeMs:10},{...latest,activeMs:20},latest].map(data=>({type:'custom',customType:'goal-state-v1',data}));
 assert.deepEqual(gs.restoreGoal(oldShape),gs.restoreGoal(goalEntries(h).slice(-1)));
 assert.equal(gs.restoreGoal(goalEntries(h)).activeMs,latest.activeMs);
});
