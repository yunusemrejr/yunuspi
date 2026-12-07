import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {register} from 'node:module';
import {pathToFileURL} from 'node:url';
const template=path.resolve(import.meta.dirname,'..');
const agent=[path.join(template,'agent'),path.resolve(template,'..')].find(p=>fs.existsSync(path.join(p,'extensions/pi-memory/index.ts')));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-memory-exit-budget-'));
const original=Object.fromEntries(['PI_CODING_AGENT_DIR','PI_MEMORY_QMD_UPDATE','PI_MEMORY_EXIT_SUMMARY_TIMEOUT_MS','PI_MEMORY_EXIT_SUMMARY','PI_OFFLINE'].map(k=>[k,process.env[k]]));
process.env.PI_CODING_AGENT_DIR=root;
register('data:text/javascript,'+encodeURIComponent(`export async function resolve(name,ctx,next){
 const actual=await next(name,ctx);
 if(name!=='@yunuspi/ai/compat') return actual;
 const source='export * from '+JSON.stringify(actual.url)+';export async function complete(...args){return globalThis.__exitBudgetComplete(...args)}';
 return {url:'data:text/javascript,'+encodeURIComponent(source),shortCircuit:true};
}`),import.meta.url);
const memory=await import(pathToFileURL(path.join(agent,'extensions/pi-memory/index.ts')));
const {registerPriming}=await import(pathToFileURL(path.join(agent,'extensions/pi-memory/priming.ts')));
// Keep the real schema constructors; only provider completion is intercepted.
// Isolate host/offline runner settings without weakening the runtime contract.
delete process.env.PI_OFFLINE;
process.env.PI_MEMORY_EXIT_SUMMARY='1';
process.env.PI_MEMORY_QMD_UPDATE='off';
process.env.PI_MEMORY_EXIT_SUMMARY_TIMEOUT_MS='20';
function fixture(branch, model = {provider:"fixture",id:"costly"}, getApiKey = async()=> "fixture-only", ui = true, getAvailable = ()=>[]){
 const hooks={};memory._setBaseDir(root);
 memory.default({on:(name,fn)=>{hooks[name]=fn},registerTool(){},registerCommand(){},appendEntry:(customType,data)=>branch?.push({type:"custom",customType,data})});
 const ctx={cwd:root,hasUI:ui,model,modelRegistry:{getApiKey,find:()=>undefined,getAvailable},sessionManager:{getSessionId:()=> 'fixture',getBranch:()=>branch??Array.from({length:4},()=>({type:'message',message:{role:'user',content:'fixture'}}))}};
 return (name='session_shutdown')=>hooks[name]({reason:'quit'},ctx);
}
test.after(()=>{fs.rmSync(root,{recursive:true,force:true});delete globalThis.__exitBudgetComplete;for(const[k,v]of Object.entries(original))v===undefined?delete process.env[k]:process.env[k]=v;});
test('summary timeout aborts the provider request and bounds output',async()=>{
 let options;
 globalThis.__exitBudgetComplete=(_m,_c,o)=>{options=o;return new Promise(resolve=>o.signal?.addEventListener('abort',()=>resolve({content:[],stopReason:'aborted'}),{once:true}));};
 await fixture()();
 assert.ok(options.signal.aborted,'timeout must reach provider cancellation');
 assert.equal(options.maxTokens,2048);
});
test('offline mode makes no automatic summary request',async()=>{
 let calls=0;globalThis.__exitBudgetComplete=async()=>{calls++;return{content:[]}};
 process.env.PI_OFFLINE='1';
 try{await fixture()();assert.equal(calls,0);}finally{delete process.env.PI_OFFLINE;}
});
test('truncated summary text is never persisted as completed memory',async()=>{
 globalThis.__exitBudgetComplete=async()=>({content:[{type:'text',text:'UNFINISHED_SUMMARY_SENTINEL'}],stopReason:'length'});
 await fixture()();
 const files=fs.readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.md'));
 for(const file of files)assert.equal(fs.readFileSync(path.join(root,file),'utf8').includes('UNFINISHED_SUMMARY_SENTINEL'),false);
});

test('resuming unchanged summarized history makes no second request; new messages do',async()=>{
 let calls=0;globalThis.__exitBudgetComplete=async()=>{calls++;return{content:[{type:'text',text:'### Decisions\n- Keep the documented interface.'}],stopReason:'stop'}};
 const branch=Array.from({length:4},(_,i)=>({type:'message',id:`message-${i}`,message:{role:'user',content:'fixture'}}));
 await fixture(branch)();
 await fixture(branch)();
 assert.equal(calls,1);
 assert.equal(branch.filter(e=>e.customType==='memory-exit-summary-v1').length,1);
 branch.push({type:'message',id:'message-new',message:{role:'user',content:'New work'}});
 await fixture(branch)();
 assert.equal(calls,2);
});

test('summary output cap respects a smaller model limit',async()=>{
 let cap;globalThis.__exitBudgetComplete=async(_m,_c,o)=>{cap=o.maxTokens;return{content:[],stopReason:'stop'}};
 await fixture(undefined,{provider:'fixture',id:'small',maxTokens:512})();
 assert.equal(cap,512);
});

test('a credential lookup resolving after the deadline cannot launch a late request',async()=>{
 let calls=0,release;globalThis.__exitBudgetComplete=async()=>{calls++;return{content:[]}};
 const key=new Promise(resolve=>{release=resolve});
 await fixture(undefined,undefined,()=>key)();
 release('fixture-only');
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,0);
});


test('compaction never copies the daily log into itself or repeats unchanged scratchpad snapshots',async()=>{
 fs.writeFileSync(path.join(root,'SCRATCHPAD.md'),'- [ ] COMPACTION_OPEN_ITEM\n');
 const compact=fixture();
 await compact('session_before_compact');
 const files=fs.readdirSync(root,{recursive:true}).filter(file=>file.endsWith('.md') && fs.readFileSync(path.join(root,file),'utf8').includes('HANDOFF_STATE'));
 assert.equal(files.length,1);
 const file=path.join(root,files[0]);
 fs.appendFileSync(file,'\nDAILY_TAIL_SENTINEL\n');
 const before=fs.readFileSync(file,'utf8');
 for(let i=0;i<5;i++) await compact('session_before_compact');
 assert.equal(fs.readFileSync(file,'utf8'),before);
 fs.appendFileSync(path.join(root,'SCRATCHPAD.md'),'- [ ] SECOND_OPEN_ITEM\n');
 await compact('session_before_compact');
 const after=fs.readFileSync(file,'utf8');
 assert.equal(after.split('DAILY_TAIL_SENTINEL').length-1,1);
 assert.equal(after.split('<!-- HANDOFF_STATE').length-1,2);
 assert.match(after,/SECOND_OPEN_ITEM/);
});

test('default priming selects relevant project history once and abstains on generic or unrelated prompts',async()=>{
 const cwd=path.join(root,'widget');fs.mkdirSync(cwd,{recursive:true});
 const project=path.join(cwd,'project.md'),daily=path.join(cwd,'daily'),global=path.join(cwd,'global.md');
 fs.mkdirSync(daily,{recursive:true});
 fs.writeFileSync(project,'Widget authentication requires the current scoped cache policy.\n');
 fs.writeFileSync(path.join(daily,'2026-01-01.md'),'Widget deployment used a previous release branch.\n');
 fs.writeFileSync(global,'Widget authentication GLOBAL_OUT_OF_SCOPE reference.\n');
 fs.rmSync(path.join(root,'memory-priming.json'),{force:true});
 const make=()=>{
  const hooks={},entries=[];
  registerPriming({on:(name,fn)=>hooks[name]=fn,registerCommand(){},appendEntry:(customType,data)=>entries.push({type:'custom',customType,data})},()=>({project,daily,global}));
  const ctx={cwd,sessionManager:{getEntries:()=>entries}};
  return {entries,start:()=>hooks.session_start({},ctx),prompt:prompt=>hooks.before_agent_start({prompt},ctx)};
 };
 const f=make();f.start();
 assert.equal(await f.prompt('Continue working on this project'),undefined,'generic continuation does not spend the priming attempt');
 assert.equal(f.entries.length,0);
 const result=await f.prompt('Review widget authentication');
 assert.match(result?.message.content??'',/current scoped cache policy/,'missing config enables selective retrieval');
 assert.doesNotMatch(result.message.content,/previous release branch|GLOBAL_OUT_OF_SCOPE/);
 assert.ok(result.message.content.length<1800);
 assert.equal(await f.prompt('Review widget authentication'),undefined);
 f.start();assert.equal(await f.prompt('Review widget authentication'),undefined,'resume preserves the once-session receipt');
 const unrelated=make();unrelated.start();
 assert.equal(await unrelated.prompt('authentication astronomy'),undefined,'project directory names do not supply a second task match');
 const empty=make();empty.start();assert.equal(await empty.prompt(''),undefined);assert.equal(empty.entries.length,0);
});

test('the previous session\'s follow-ups are carried into a generic next prompt with a visible notice',async()=>{
 const cwd=path.join(root,'carry');fs.mkdirSync(cwd,{recursive:true});
 const project=path.join(cwd,'project.md'),daily=path.join(cwd,'daily');fs.mkdirSync(daily,{recursive:true});
 fs.writeFileSync(project,'Unrelated project fact about widgets.\n');
 fs.writeFileSync(path.join(daily,'2026-09-23.md'),'<!-- 2026-09-23 10:00:00 [aaaa] -->\n## Session Summary (auto, exit: session-end)\n\n### Follow-ups\n- Old follow-up that a newer summary supersedes.\n');
 fs.writeFileSync(path.join(daily,'2026-09-24.md'),'<!-- 2026-09-24 15:41:29 [bbbb] -->\n## Session Summary (auto, exit: session-end)\n\n### Decisions\n- Shipped the portrait.\n\n### Follow-ups\n- Rerun the syntax check after the dev server restart.\n- robots.txt is missing crawler entries (user decision needed).\n- The staging password is in the vault and must never be carried.\n');
 const hooks={},entries=[],sent=[];
 registerPriming({on:(name,fn)=>hooks[name]=fn,registerCommand(){},registerMessageRenderer(){},sendMessage:m=>sent.push(m),appendEntry:(customType,data)=>entries.push({type:'custom',customType,data})},()=>({project,daily,global:project}));
 const ctx={cwd,sessionManager:{getEntries:()=>entries}};hooks.session_start({},ctx);
 const result=await hooks.before_agent_start({prompt:'continue'},ctx);
 assert.match(result.message.content,/previous session \(2026-09-24 15:41\)[\s\S]*Rerun the syntax check[\s\S]*robots\.txt/);
 assert.doesNotMatch(result.message.content,/Old follow-up|staging password/);
 assert.equal(entries.filter(e=>e.customType==='memory-priming-attempt').length,1);
 assert.match(sent[0].content,/Continuity · 2 follow-ups carried from the previous session/);
 assert.equal(sent[0].excludeFromContext,true);
 assert.equal(await hooks.before_agent_start({prompt:'continue'},ctx),undefined,'carried once per session');
});

test('CI facts report the current commit, private and offline limits, and nothing without CI config',async()=>{
 const {ciFacts}=await import(pathToFileURL(path.join(agent,'extensions/lib/ci-awareness.ts')));
 const repo=path.join(root,'ci-repo'),sha='a'.repeat(40);
 fs.mkdirSync(path.join(repo,'.git/refs/heads'),{recursive:true});fs.mkdirSync(path.join(repo,'.github/workflows'),{recursive:true});
 fs.writeFileSync(path.join(repo,'.git/HEAD'),'ref: refs/heads/main\n');fs.writeFileSync(path.join(repo,'.git/refs/heads/main'),sha+'\n');
 fs.writeFileSync(path.join(repo,'.git/config'),'[remote "origin"]\n\turl = git@github.com:owner/project.git\n');
 fs.writeFileSync(path.join(repo,'.github/workflows/ci.yml'),'name: Build and test\non: push\n');
 const urls=[];
 const reply=(status,body)=>async url=>{urls.push(url);return new Response(JSON.stringify(body),{status});};
 const ok=await ciFacts(path.join(repo),{env:{},fetchImpl:reply(200,{workflow_runs:[{name:'Build and test',status:'completed',conclusion:'failure'}]})});
 assert.match(urls[0],new RegExp(`repos/owner/project/actions/runs\\?head_sha=${sha}`));
 assert.equal(ok.status,'GitHub Actions for HEAD aaaaaaa on main: "Build and test" failure');
 assert.match(ok.text,/workflows "Build and test"[\s\S]*failing or missing run is unfinished work/);
 assert.match((await ciFacts(repo,{env:{},fetchImpl:reply(200,{workflow_runs:[]})})).status,/no GitHub Actions run recorded for HEAD aaaaaaa/);
 assert.match((await ciFacts(repo,{env:{},fetchImpl:reply(404,{})})).status,/private repositories need GITHUB_TOKEN/);
 const calls=urls.length;assert.match((await ciFacts(repo,{env:{PI_OFFLINE:'1'},fetchImpl:reply(200,{})})).status,/offline/);assert.equal(urls.length,calls);
 const plain=path.join(root,'no-ci');fs.mkdirSync(plain,{recursive:true});assert.equal(await ciFacts(plain,{env:{}}),undefined);
});

test('explicit global and project priming opt-outs remain authoritative',async()=>{
 const cwd=path.join(root,'opt-out-project');fs.mkdirSync(cwd,{recursive:true});
 const project=path.join(cwd,'memory.md');fs.writeFileSync(project,'Widget authentication requires the current scoped cache policy.\n');
 const config=path.join(root,'memory-priming.json');
 try {
  for(const settings of [{enabled:false,projects:{}},{enabled:true,projects:{[cwd]:false}}]){
   fs.writeFileSync(config,JSON.stringify(settings));
   const hooks={},entries=[];
   registerPriming({on:(name,fn)=>hooks[name]=fn,registerCommand(){},appendEntry:(customType,data)=>entries.push({type:'custom',customType,data})},()=>({project,global:project,daily:path.join(cwd,'missing')}));
   const ctx={cwd,sessionManager:{getEntries:()=>entries}};hooks.session_start({},ctx);
   assert.equal(await hooks.before_agent_start({prompt:'widget authentication'},ctx),undefined);
   assert.equal(entries.length,0,'an explicit opt-out never consumes a priming attempt');
  }
 } finally {fs.rmSync(config,{force:true});}
});

test('existing priming consumes semantic project history with main and subagent policies once', async () => {
  const key = Symbol.for('yunus-pi.project-memory-recall.v1'), prior = globalThis[key], child = process.env.PI_SUBAGENT_CHILD, roles = [];
  globalThis[key] = async (_cwd, _query, role) => { roles.push(role); return '[mem_fixture] Reuse the existing abstraction; the previous extra subsystem was rejected.'; };
  try {
    for (const role of ['main', 'subagent']) {
      if (role === 'subagent') process.env.PI_SUBAGENT_CHILD = '1'; else delete process.env.PI_SUBAGENT_CHILD;
      const cwd = path.join(root, 'semantic-' + role); fs.mkdirSync(cwd, { recursive: true });
      const hooks = {}, entries = [];
      registerPriming({ on: (name, fn) => hooks[name] = fn, registerCommand() {}, appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }) }, () => ({ project: path.join(cwd, 'absent.md'), daily: path.join(cwd, 'daily'), global: '' }));
      const ctx = { cwd, sessionManager: { getEntries: () => entries } }; hooks.session_start({}, ctx);
      const first = await hooks.before_agent_start({ prompt: 'Why duplicate another architecture subsystem?' }, ctx);
      assert.match(first.message.content, /existing abstraction/);
      assert.equal(await hooks.before_agent_start({ prompt: 'Why duplicate another architecture subsystem?' }, ctx), undefined);
    }
    assert.deepEqual(roles, ['main', 'subagent']);
  } finally { if (prior === undefined) delete globalThis[key]; else globalThis[key] = prior; if (child === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = child; }
});


test('an unrelated new request does not inherit the previous session follow-up checklist',async()=>{
 const cwd=path.join(root,'new-scope');fs.mkdirSync(cwd,{recursive:true});
 const project=path.join(cwd,'memory.md'),daily=path.join(cwd,'daily');fs.mkdirSync(daily,{recursive:true});
 fs.writeFileSync(project,'');
 fs.writeFileSync(path.join(daily,'2026-09-24.md'),'## Session Summary\n\n### Follow-ups\n- Restart the old deployment server and publish its release.\n');
 const hooks={},entries=[];
 registerPriming({on:(name,fn)=>hooks[name]=fn,registerCommand(){},appendEntry:(customType,data)=>entries.push({type:'custom',customType,data})},()=>({project,daily,global:project}));
 const ctx={cwd,sessionManager:{getEntries:()=>entries}};
 for(const prompt of ['Draw a pink orchard illustration','Devam etme, pembe bir bahçe çiz']) {
  entries.length=0;hooks.session_start({},ctx);
  assert.equal(await hooks.before_agent_start({prompt},ctx),undefined);
 }
});

test('a one-shot run ends without a model summary and still records the deterministic one',async()=>{
 let calls=0;globalThis.__exitBudgetComplete=async()=>{calls++;return{content:[{type:'text',text:'### Decisions\n- MODEL_SUMMARY_SENTINEL'}],stopReason:'stop'}};
 const branch=Array.from({length:6},(_,i)=>({type:'message',id:`oneshot-${i}`,message:{role:i%2?'assistant':'user',content:[{type:'text',text:i%2?'Fixed the median.':'Fix the failing statistics tests in lib/stats.js'}]}}));
 const started=Date.now();
 await fixture(branch,undefined,undefined,false)();
 assert.equal(calls,0,'no provider request when nobody is waiting for the memory');
 assert.ok(Date.now()-started<2000,'shutdown does not wait for a model');
 const files=fs.readdirSync(root,{recursive:true}).filter(f=>String(f).endsWith('.md'));
 const text=files.map(f=>fs.readFileSync(path.join(root,String(f)),'utf8')).join('\n');
 assert.equal(text.includes('MODEL_SUMMARY_SENTINEL'),false);
 assert.ok(branch.some(e=>e.customType==='memory-exit-summary-v1'),'the deterministic summary is recorded against the last message');
});

test('a child session never makes a model summary request either',async()=>{
 let calls=0;globalThis.__exitBudgetComplete=async()=>{calls++;return{content:[]}};
 const before=process.env.PI_SUBAGENT_CHILD;process.env.PI_SUBAGENT_CHILD='1';
 try{const branch=Array.from({length:6},(_,i)=>({type:'message',id:`child-${i}`,message:{role:'user',content:'child work'}}));await fixture(branch)();assert.equal(calls,0);}
 finally{if(before===undefined)delete process.env.PI_SUBAGENT_CHILD;else process.env.PI_SUBAGENT_CHILD=before;}
});

// The exit summary is a background side call: it runs on the legwork model when
// the team settings name one that is available, and on the session model otherwise.
const legworkModel = {provider:'example',id:'legwork-1',maxTokens:4096};
function useTeamSettings(t, settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-team-'));
  if (settings !== undefined) fs.writeFileSync(path.join(dir, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(dir, {recursive:true,force:true});
  });
}
async function summarizedWith(t, settings, getAvailable = () => [legworkModel]) {
  useTeamSettings(t, settings);
  const branch = Array.from({length:4},(_,i)=>({type:'message',id:`team-${i}`,message:{role:'user',content:'fixture'}}));
  const used = [], keyedFor = [];
  globalThis.__exitBudgetComplete = async (selected) => { used.push(`${selected.provider}/${selected.id}`); return {content:[{type:'text',text:'### Decisions\n- TEAM_ROUTE_SUMMARY'}],stopReason:'stop',usage:{input:10,output:5,totalTokens:15}}; };
  const getApiKey = async (selected) => { keyedFor.push(`${selected.provider}/${selected.id}`); return 'fixture-only'; };
  await fixture(branch, {provider:'fixture',id:'session-model',maxTokens:4096}, getApiKey, true, getAvailable)();
  const daily = fs.readdirSync(root,{recursive:true}).filter(f=>String(f).endsWith('.md')).map(f=>fs.readFileSync(path.join(root,String(f)),'utf8')).join('\n');
  return {used, keyedFor, persisted: daily.includes('TEAM_ROUTE_SUMMARY'), recorded: branch.some(e=>e.customType==='memory-exit-summary-v1'), spend: branch.filter(e=>e.customType==='auxiliary-model-usage-v1').map(e=>`${e.data.owner} ${e.data.provider}/${e.data.model} ${e.data.status}`)};
}
test('the exit summary runs on the session model with no team block', async (t) => {
  const run = await summarizedWith(t, undefined);
  assert.deepEqual(run.used, ['fixture/session-model']);
  assert.deepEqual(run.keyedFor, ['fixture/session-model']);
  assert.ok(run.persisted && run.recorded);
  assert.deepEqual(run.spend, ['memory-exit-summary fixture/session-model completed']);
});
test('the exit summary runs on the configured, available legwork model with its own credential lookup', async (t) => {
  const run = await summarizedWith(t, {team: {legwork: 'example/legwork-1'}});
  assert.deepEqual(run.used, ['example/legwork-1']);
  assert.deepEqual(run.keyedFor, ['example/legwork-1']);
  assert.ok(run.persisted && run.recorded);
  assert.deepEqual(run.spend, ['memory-exit-summary example/legwork-1 completed'], 'its spend is recorded under the model that ran');
});
test('team.sideCalls "session" keeps the exit summary on the session model', async (t) => {
  const run = await summarizedWith(t, {team: {legwork: 'example/legwork-1', sideCalls: 'session'}});
  assert.deepEqual(run.used, ['fixture/session-model']);
  assert.ok(run.persisted && run.recorded);
});
test('an unavailable legwork model and an unreadable team file keep the exit summary on the session model', async (t) => {
  const missing = await summarizedWith(t, {team: {legwork: 'example/missing'}});
  assert.deepEqual(missing.used, ['fixture/session-model']);
  assert.ok(missing.persisted && missing.recorded);
  const broken = await summarizedWith(t, '{ "team": { "sideCalls": "elsewhere" } }');
  assert.deepEqual(broken.used, ['fixture/session-model'], 'an invalid team settings file must not cost the session its memory summary');
  assert.ok(broken.persisted && broken.recorded);
});

test('the first prompt never waits for the CI request, and a delegated child makes none', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-prime-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.git', 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
  fs.writeFileSync(path.join(cwd, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/fake-owner/fake-repo.git\n');
  const real = globalThis.fetch, previousChild = process.env.PI_SUBAGENT_CHILD;
  let requests = 0;
  globalThis.fetch = () => { requests++; return new Promise(() => {}); };
  t.after(() => { globalThis.fetch = real; if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previousChild; });
  for (const child of ['0', '1']) {
    process.env.PI_SUBAGENT_CHILD = child;
    const handlers = {};
    registerPriming({ on: (name, fn) => { handlers[name] = fn; }, appendEntry() {}, registerCommand() {} }, () => ({ global: path.join(cwd, 'g.md'), project: path.join(cwd, 'p.md'), daily: path.join(cwd, 'daily') }));
    const ctx = { cwd, sessionManager: { getEntries: () => [] } };
    handlers.session_start({}, ctx);
    await new Promise(resolve => setTimeout(resolve, 50));
    const started = performance.now();
    await handlers.before_agent_start({ prompt: 'repair the launch registry test' }, ctx);
    assert.ok(performance.now() - started < 200, 'the prompt does not wait for GitHub');
  }
  assert.equal(requests, 1);
});
