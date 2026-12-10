import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {register} from 'node:module';
import {pathToFileURL} from 'node:url';
const root=path.resolve(import.meta.dirname,'..');
const agent=[path.join(root,'agent'),path.resolve(root,'..')].find(p=>fs.existsSync(path.join(p,'extensions/lib/project-tests.ts')));
const schema='data:text/javascript,'+encodeURIComponent('export const Type=new Proxy({}, {get:()=>()=>({})});');
register('data:text/javascript,'+encodeURIComponent(`export function resolve(n,c,next){return n==='typebox'?{url:${JSON.stringify(schema)},shortCircuit:true}:next(n,c);}`),import.meta.url);
const {projectCheckCommand,createProjectTestLifecycle,andChainChecks}=await import(pathToFileURL(path.join(agent,'extensions/lib/project-tests.ts')));
// The product resolves real paths before touching a file; compare the same way
// so a symlinked temp dir or a Windows drive path still matches the stub.
const samePath=(left,right)=>{try{return fs.realpathSync.native(left)===fs.realpathSync.native(right);}catch{return false;}};

test('non-check shell calls scan on result only; real checks still bind the current tree before execution',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-scan-count-')),tools={};let scans=0,clock=1000;
 const ctx={cwd};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}},{discover:async()=>{scans++;return {root:cwd,sources:{'value.js':String(fs.statSync(path.join(cwd,'value.js')).mtimeMs)},tests:[],manifests:[],scripts:[]};},now:()=>clock});
 fs.writeFileSync(path.join(cwd,'value.js'),'export const value=1;');
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the value and verify its regression'});
 const before=scans;
 const read={toolName:'bash',toolCallId:'read',input:{command:'git status --short'}};
 await api.call(read,ctx);assert.equal(scans,before,'no duplicate pre-probe project scan');
 fs.writeFileSync(path.join(cwd,'value.js'),'export const value=2;');
 await api.result({...read,isError:false,details:{exitCode:0},content:[]},ctx);
 assert.equal(scans,before,'a read-only result within 30 s of the last walk does not walk again');
 assert.ok(!api.snapshot().changed.includes('value.js'),'an external change made right after a walk stays unseen inside the window');
 clock+=30_000;
 await api.result({...read,toolCallId:'read-later',isError:false,details:{exitCode:0},content:[]},ctx);
 assert.equal(scans,before+1);assert.ok(api.snapshot().changed.includes('value.js'),'external mutations are observed on the first read-only result after the window');
 const run={toolName:'bash',toolCallId:'test',input:{command:'node --test'}};
 await api.call(run,ctx);assert.equal(scans,before+2,'verification still captures a fresh source identity');
 fs.writeFileSync(path.join(cwd,'value.js'),'export const value=3;');
 await api.result({...run,isError:false,details:{exitCode:0},content:[{type:'text',text:'1 test passed'}]},ctx);
 assert.notEqual(api.snapshot().need,null,'an edit during a passing check still invalidates that receipt');
});

test('a change made inside the window is observed by the next walk of any kind, and a mutating shell result always walks',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-scan-window-')),file=path.join(cwd,'value.js');let scans=0;
 const api=createProjectTestLifecycle({registerTool(){},getActiveTools:()=>['project_tests','bash'],appendEntry(){}},{discover:async()=>{scans++;return {root:cwd,sources:{'value.js':String(fs.statSync(file).mtimeMs)},tests:[],manifests:[],scripts:[]};},now:()=>1000});
 fs.writeFileSync(file,'export const value=1;');
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 const ctx={cwd};await api.restore(ctx);await api.call({toolName:'bash',toolCallId:'seed',input:{command:'node --test'}},ctx);
 const read=id=>({toolName:'bash',toolCallId:id,input:{command:'git status --short'},isError:false,details:{exitCode:0},content:[]});
 const walked=scans;
 fs.writeFileSync(file,'export const value=2;');
 await api.result(read('r1'),ctx);
 assert.equal(scans,walked);assert.deepEqual(api.snapshot().changed,[]);
 // The next walk, whatever asked for it, still observes the change as an external one.
 await api.call({toolName:'bash',toolCallId:'check',input:{command:'node --test'}},ctx);
 assert.equal(scans,walked+1);assert.deepEqual(api.snapshot().changed,['value.js']);
 // A shell command that may write files walks inside the window and sees a change made meanwhile.
 fs.writeFileSync(file,'export const value=3;\n');
 await api.result({...read('w1'),input:{command:'echo hi > out.txt'}},ctx);
 assert.equal(scans,walked+2);
});

test('a read-only result skipped while a walk is in flight is still owed to the following walk',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-scan-inflight-')),file=path.join(cwd,'value.js');let scans=0,hold;const observed=[];
 const api=createProjectTestLifecycle({registerTool(){},getActiveTools:()=>['project_tests','bash'],appendEntry(){}},{discover:async()=>{scans++;const gate=hold;if(gate)await gate.promise;return {root:cwd,sources:{'value.js':String(fs.statSync(file).mtimeMs)},tests:[],manifests:[],scripts:[]};},onFacts:(_facts,observe)=>observed.push(observe),now:()=>1000});
 fs.writeFileSync(file,'export const value=1;');
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 const ctx={cwd};await api.restore(ctx);
 const read=id=>({toolName:'bash',toolCallId:id,input:{command:'git status --short'},isError:false,details:{exitCode:0},content:[]});
 const check=id=>({toolName:'bash',toolCallId:id,input:{command:'node --test'}});
 await api.result(read('r0'),ctx);
 const settled=scans;let release;hold={promise:new Promise(resolve=>{release=resolve;})};observed.length=0;
 const walking=api.call(check('check-1'),ctx);
 while(scans===settled)await new Promise(resolve=>setImmediate(resolve));
 await api.result(read('r1'),ctx);
 assert.equal(scans,settled+1,'the skipped result starts no walk');
 hold=undefined;release();await walking;
 assert.deepEqual(observed,[true],'the running walk settles only the skip that came before it');
 await api.call(check('check-2'),ctx);
 assert.deepEqual(observed,[true,true],'the following walk observes changes, as the skip during the walk owed');
 await api.call(check('check-3'),ctx);
 assert.deepEqual(observed,[true,true,false],'and only once');
});

test('verification rescans reuse unchanged bytes and invalidate a same-size rewrite with restored mtime', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-source-digest-'));
 const file=path.join(cwd,'value.js'),ctx={cwd};
 const tools={};
 let clock=1000;
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}},{now:()=>clock});
 const open=fs.openSync,read=fs.readFileSync;
 let sourceReads=0;
 fs.openSync=(filename,...args)=>{if(samePath(filename,file))sourceReads++;return open(filename,...args);};
 fs.readFileSync=(filename,...args)=>{if(samePath(filename,file))sourceReads++;return read(filename,...args);};
 t.after(()=>{fs.openSync=open;fs.readFileSync=read;api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 const mtime=new Date('2025-01-01T00:00:00.000Z');
 fs.writeFileSync(file,'const n=1;\n');
 fs.utimesSync(file,mtime,mtime);
 await api.restore(ctx);
 const afterScan=sourceReads;
 assert.ok(afterScan>0);
 const probe={toolName:'bash',toolCallId:'probe',input:{command:'git status --short'},content:[],isError:false};
 for(let i=0;i<4;i++) await api.result(probe,ctx);
 assert.equal(sourceReads,afterScan,'unchanged tree scans do not reopen the source file');

 const before=api.snapshot().tree;
 const stat=fs.statSync(file,{bigint:true});
 fs.writeFileSync(file,'const n=2;\n');
 fs.utimesSync(file,mtime,mtime);
 const rewritten=fs.statSync(file,{bigint:true});
 assert.equal(rewritten.mtimeNs,stat.mtimeNs);
 assert.equal(rewritten.size,stat.size);
 clock+=30_000;
 await api.result(probe,ctx);
 assert.ok(sourceReads>afterScan,'a changed source version is read again');
 assert.notEqual(api.snapshot().tree,before);
 assert.deepEqual(api.snapshot().changed,['value.js']);
});

test('one disappearing source keeps independent file metadata and marks the scan partial', async t => {
 const {projectTestFacts}=await import(pathToFileURL(path.join(agent,'scripts/workspace-facts.mjs')));
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-source-stat-race-'));
 const racing=path.join(cwd,'racing.js');
 fs.mkdirSync(path.join(cwd,'sub'));
 for(const file of [racing,path.join(cwd,'survives.js'),path.join(cwd,'sub','other.js')])fs.writeFileSync(file,'const n=1;\n');
 const lstat=fs.promises.lstat;
 fs.promises.lstat=(filename,...args)=>samePath(filename,racing)
   ? Promise.reject(Object.assign(new Error('fixture source vanished'),{code:'ENOENT'}))
   : lstat(filename,...args);
 t.after(()=>{fs.promises.lstat=lstat;fs.rmSync(cwd,{recursive:true,force:true});});
 const facts=await projectTestFacts(cwd);
 assert.equal(facts.truncated,true);
 assert.deepEqual(Object.keys(facts.sources).sort(),['sub/other.js','survives.js']);
 assert.deepEqual(Object.keys(facts.reviewSources).sort(),['sub/other.js','survives.js']);
});

test('a later failed receipt retires an older pass for the identical tree across scopes', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-latest-receipt-')),tools={};
 const ctx={cwd};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the first scope'});
 const write=async value=>{fs.writeFileSync(path.join(cwd,'value.js'),`export const value=${value};`);await api.result({toolName:'write',toolCallId:`write-${value}`,input:{path:'value.js'},isError:false},ctx);};
 const assess=disposition=>tools.project_tests.execute('assess',{action:'assess',disposition,reason:'The focused check covers the changed behavior.',commands:disposition==='required'?['node --test']:[]},undefined,undefined,ctx);
 const run=async(isError,id)=>{const event={toolName:'bash',toolCallId:id,input:{command:'node --test'}};await api.call(event,ctx);await api.result({...event,isError,details:{exitCode:isError?1:0},content:[{type:'text',text:isError?'1 test failed':'1 test passed'}]},ctx);};
 await write(1);await assess('required');await run(false,'passed');assert.equal(api.snapshot().need,null);
 api.input({source:'interactive',text:'Fix the second scope'});await write(2);await write(1);await assess('required');
 assert.equal(api.snapshot().need,null,'unchanged tree can initially reuse the existing pass');
 await run(true,'failed');assert.equal(api.snapshot().need,'failed');await assess('blocked');
 api.input({source:'interactive',text:'Fix the third scope'});await write(2);await write(1);await assess('required');
 assert.notEqual(api.snapshot().need,null,'the newer failure must not disappear and reveal the older pass');
});

test('the native nested execution result retires an earlier pass on nonzero exit or signal', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-native-execution-')),tools={};
 const ctx={cwd},api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix and verify the parser'});
 fs.writeFileSync(path.join(cwd,'parser.js'),'export const value=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'parser.js'},isError:false},ctx);
 await tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused regression exercises the parser contract.',commands:['node --test']},undefined,undefined,ctx);
 const run=async(id,execution)=>{const event={toolName:'bash',toolCallId:id,input:{command:'node --test'}};await api.call(event,ctx);await api.result({...event,isError:false,details:{execution},content:[{type:'text',text:'1 test executed'}]},ctx);};
 await run('pass',{exitCode:0});assert.equal(api.snapshot().need,null);
 await run('fail',{exitCode:1});assert.equal(api.snapshot().need,'failed');
 await run('pass-again',{exitCode:0});assert.equal(api.snapshot().need,null);
 await run('signal',{signal:'SIGTERM'});assert.equal(api.snapshot().need,'failed');
});

test('a late test from a completed scope cannot approve the next user scope',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-scope-'));
 const tools={};
 const ctx={cwd};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the first behavior'});
 const mutate=async value=>{
  fs.writeFileSync(path.join(cwd,'value.js'),`export const value=${value};`);
  await api.result({toolName:'write',toolCallId:`write-${value}`,input:{path:'value.js'},isError:false},ctx);
 };
 const assess=()=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The check covers the changed behavior.',commands:['node --test']},undefined,undefined,ctx);
 const event=id=>({toolName:'bash',toolCallId:id,input:{command:'node --test'}});
 const finish=e=>api.result({...e,isError:false,details:{exitCode:0},content:[{type:'text',text:'# tests 1\n# pass 1'}]},ctx);
 await mutate(1);await assess();await api.call(event('first'),ctx);await finish(event('first'));
 assert.equal(api.snapshot().need,null);
 await api.call(event('late'),ctx);
 api.input({source:'interactive',text:'Fix the next behavior'});
 await mutate(2);await assess();await finish(event('late'));
 assert.equal(api.snapshot().need,'missing');
 await api.call(event('current'),ctx);await finish(event('current'));
 assert.equal(api.snapshot().need,null);
});

test('Python script and literal-environment test receipts survive later assessment without a duplicate run',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-receipt-'));
 const tools={},sent=[];
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){},sendMessage:(...args)=>sent.push(args)});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the parser and verify its existing regressions'});
 fs.writeFileSync(path.join(cwd,'parser.py'),'value = 1');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'parser.py'},isError:false},ctx);
 const commands=['python3 tests/test_parser.py','PYTHONPATH=. APP_TEST_MODE=1 python3 -m pytest tests -q'];
 for(const [index,command] of commands.entries()){
  const event={toolName:'bash',toolCallId:`run-${index}`,input:{command}};
  await api.call(event,ctx);
  await api.result({...event,isError:false,details:{exitCode:0},content:[{type:'text',text:'2 passed in 0.01s'}]},ctx);
 }
 const assess=commands=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'Existing regressions cover the changed parser boundary.',commands},undefined,undefined,ctx);
 await assess(commands);
 assert.equal(api.snapshot().need,null,'already observed successful test commands remain current evidence');
 await api.settled({},ctx);assert.equal(sent.length,0,'no redundant verification turn');
 await assess(['PYTHONPATH=. APP_TEST_MODE=2 python3 -m pytest tests -q']);
 assert.equal(api.snapshot().need,'missing','a different test environment cannot inherit the original receipt');
 for(const command of ['PYTHONPATH=. echo pytest','PYTHONPATH=. python3 -c "print(1)"','APP_TEST_MODE=1 pytest --collect-only','APP_TEST_MODE=1 pytest || true','APP_TEST_MODE=1'])assert.equal(projectCheckCommand(command,cwd),null,command);
});


test('byte-identical writes retain tests but real edits and in-flight changes invalidate their receipts', async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-content-')),tools={};
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Repair the native window and test it'});
 const file=path.join(cwd,'window.cpp');
 const write=async text=>{fs.writeFileSync(file,text);await api.result({toolName:'write',toolCallId:'write',input:{path:'window.cpp'},isError:false},ctx);};
 const assess=()=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused suite exercises window buffer boundaries.',commands:['make test']},undefined,undefined,ctx);
 const call=id=>({toolName:'bash',toolCallId:id,input:{command:'make test'}});
 const finish=e=>api.result({...e,isError:false,details:{exitCode:0},content:[{type:'text',text:'1 test passed'}]},ctx);
 await write('int value = 1;');await assess(); await api.call(call('first'),ctx);await finish(call('first'));
 const {revision,tree}=api.snapshot();assert.equal(api.snapshot().need,null);
 assert.equal(api.snapshot().checks[0].label,'make test');
 await write('int value = 1;');await assess();
 assert.equal(api.snapshot().revision,revision);assert.equal(api.snapshot().tree,tree);assert.equal(api.snapshot().need,null);
 const now=new Date(Date.now()+5000);fs.utimesSync(file,now,now);await api.start(ctx);
 assert.equal(api.snapshot().revision,revision);assert.equal(api.snapshot().need,null);
 await api.call(call('overlap'),ctx); await write('int value = 2;'); await finish(call('overlap')); await assess();
 assert.equal(api.snapshot().need,'missing');
 const receipt=api.snapshot().checks.find(c=>c.callId==='overlap');assert.equal(receipt.tree,tree,'late result stays bound to the source where it started');
 await api.call(call('latest'),ctx);await finish(call('latest')); assert.equal(api.snapshot().need,null);
});


test('a successful write is still observed when startup discovery was unavailable', async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-discovery-recovery-'));let failed=true;
 const {projectTestFacts}=await import(pathToFileURL(path.join(agent,'scripts/workspace-facts.mjs')));
 const ctx={cwd},api=createProjectTestLifecycle({registerTool(){},getActiveTools:()=>['project_tests','bash'],appendEntry(){}},{discover:async(...args)=>{if(failed)throw Error('unavailable');return projectTestFacts(...args);}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the parser'});failed=false;
 fs.writeFileSync(path.join(cwd,'parser.js'),'export const value=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'parser.js'},isError:false},ctx);
 assert.deepEqual(api.snapshot().changed,['parser.js']);assert.equal(api.snapshot().need,'assessment');
});

test('reload validates dependencies outside changed files before restoring passed checks', async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-reload-dependency-')),tools={},branch=[],sent=[];
 const dependency=path.join(cwd,'dependency.js');fs.writeFileSync(dependency,'export const value=1;');
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false,sessionManager:{getBranch:()=>branch}};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],
  appendEntry:(customType,data)=>branch.push({type:'custom',customType,data:structuredClone(data)}),sendMessage:m=>sent.push(m)});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the application behavior'});
 fs.writeFileSync(path.join(cwd,'app.js'),'export const app=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'app.js'},isError:false},ctx);
 const assess=()=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused check exercises the app and dependency.',commands:['node --test']},undefined,undefined,ctx);
 await assess();
 const event={toolName:'bash',toolCallId:'check',input:{command:'node --test'}};
 await api.call(event,ctx);await api.result({...event,isError:false,details:{exitCode:0},content:[{type:'text',text:'# tests 1\n# pass 1'}]},ctx);
 assert.deepEqual(api.snapshot().changed,['app.js']);assert.equal(api.snapshot().need,null);
 // Metadata-only changes preserve evidence because the source bytes match.
 const now=new Date(Date.now()+5000);fs.utimesSync(dependency,now,now);
 await api.restore(ctx);api.input({source:'interactive',text:'Continue'});assert.equal(api.snapshot().need,null);
 const tree=api.snapshot().tree;
 fs.writeFileSync(dependency,'export const value=2;');
 await api.restore(ctx);assert.equal(api.snapshot().paused,true);await api.settled({},ctx);
 assert.equal(sent.length,0,'reload never wakes the model');assert.notEqual(api.snapshot().tree,tree);
 api.input({source:'interactive',text:'Continue'});assert.equal(api.snapshot().need,'assessment');
 await assess();assert.equal(api.snapshot().need,'missing','an old pass cannot verify a changed dependency');
});

test('background completion observes source writes before accepting the command receipt', async t=>{
 for(const channel of ['notification','process','bg_status']) await t.test(channel,async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-background-source-')),tools={};
  const ctx={cwd},api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash','bg_run'],appendEntry(){}});
  t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
  await api.restore(ctx);api.input({source:'interactive',text:'Fix and verify the application'});
  fs.writeFileSync(path.join(cwd,'app.js'),'export const value=1;');
  await api.result({toolName:'write',toolCallId:'write',input:{path:'app.js'},isError:false},ctx);
  const assess=()=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The check covers the application behavior.',commands:['node --test']},undefined,undefined,ctx);
  await assess();const event={toolName:'bg_run',toolCallId:'check',input:{command:'node --test'}};
  await api.call(event,ctx);await api.result({...event,isError:false,details:{task:{id:'job-1',status:'running'}}},ctx);
  const {tree}=api.snapshot();assert.equal(api.snapshot().need,'running');
  fs.writeFileSync(path.join(cwd,'generated.js'),'export const value=2;');
  const task={id:'job-1',status:'completed',exitCode:0};
  if(channel==='notification')await api.message({message:{role:'custom',customType:'background-task-notification',details:task}},ctx);
  else await api.result({toolName:channel,details:channel==='process'?{managedJob:task}:{tasks:[task]}},ctx);
  assert.ok(api.snapshot().changed.includes('generated.js'));assert.equal(api.snapshot().need,'assessment');
  assert.equal(api.snapshot().checks[0].tree,tree,'the command remains bound to its starting source');
  await assess();assert.equal(api.snapshot().need,'missing','the modified source needs current verification');
 });
});

test('safe pre-plan commands retain exact receipts, while composition and stale source never pass', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-preplan-')),tools={},sent=[];
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){},sendMessage:m=>sent.push(m)});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Build a small static page and verify its data'});
 fs.writeFileSync(path.join(cwd,'app.js'),'const value=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'app.js'},isError:false},ctx);
 const run=async(command,id,exitCode=0)=>{
  const event={toolName:'bash',toolCallId:id,input:{command}};
  await api.call(event,ctx);await api.result({...event,isError:exitCode!==0,details:{exitCode},content:[{type:'text',text:exitCode?'Assertion failed':'126 assertions passed'}]},ctx);
 };
 const assess=commands=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'Syntax and the existing data invariant check cover this static page.',commands},undefined,undefined,ctx);
 await run('node --check app.js','syntax');await run('node check.js','behavior');
 assert.equal(api.snapshot().need,'assessment','receipts do not invent a verification plan');
 await assess(['node --check app.js','node check.js']);
 assert.equal(api.snapshot().need,null,'planning after execution does not require duplicate commands');
 assert.deepEqual(api.snapshot().plannedChecks.map(c=>c.outcome),['passed','passed']);
 await api.settled({},ctx);assert.equal(sent.length,0);
 await run('node check.js; echo passed','masked');
 await assert.rejects(assess(['node check.js; echo passed']),/shell composition/);
 await run('node other-check.js','failed',1);await assess(['node other-check.js']);
 assert.equal(api.snapshot().need,'failed','a declared failed command cannot inherit another pass');
 fs.writeFileSync(path.join(cwd,'app.js'),'const value=2;');
 await api.result({toolName:'write',toolCallId:'edit',input:{path:'app.js'},isError:false},ctx);
 await assess(['node --check app.js','node check.js']);
 assert.equal(api.snapshot().need,'missing');
 assert.deepEqual(api.snapshot().plannedChecks.map(c=>c.outcome),['stale','stale']);
});

test('an AND chain that exits 0 earns a receipt for every check in it; masked or failed chains earn none', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-chain-')),tools={};
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){},sendMessage(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Add garrisonable castles and update github'});
 const edit=async value=>{fs.writeFileSync(path.join(cwd,'map.cpp'),`int forts=${value};`);await api.result({toolName:'write',toolCallId:`w${value}`,input:{path:'map.cpp'},isError:false},ctx);};
 const run=async(command,id,exitCode=0)=>{
  const event={toolName:'bash',toolCallId:id,input:{command}};
  await api.call(event,ctx);await api.result({...event,isError:exitCode!==0,details:{exitCode},content:[{type:'text',text:exitCode?'forttest failed':'forttest seed 12345: ok'}]},ctx);
  return event;
 };
 const assess=()=>tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'Build plus the dedicated stronghold and civic tests cover the map change.',commands:['make -s -j2','./build/onehour --forttest','./build/onehour --civictest']},undefined,undefined,ctx);
 await edit(1);
 // Run before any plan exists, then declared: the observed chain is adopted without a rerun.
 await run(`cd "${cwd}" && make -s -j2 && ./build/onehour --forttest && ./build/onehour --civictest && git status --short`,'pre');
 await assess();
 assert.equal(api.snapshot().need,null,'a passing chain run before the plan satisfies the exact planned commands');
 await edit(2);
 await assess();
 assert.equal(api.snapshot().need,'missing');
 const masked=await run('make -s -j2 && ./build/onehour --forttest || true','masked');
 assert.equal(api.snapshot().need,'missing','`|| true` can hide a failure, so the chain proves nothing');
 assert.equal(masked.input.command,'make -s -j2 && ./build/onehour --forttest || true');
 await run('make -s -j2 && ./build/onehour --forttest && ./build/onehour --civictest','failed',2);
 assert.equal(api.snapshot().need,'missing','a failed chain cannot say which segment failed and records nothing');
 const piped=await run('make -s -j2 && ./build/onehour --forttest && ./build/onehour --civictest | tail -2','piped');
 assert.match(piped.input.command,/^set -o pipefail; /,'a trailing filter runs under pipefail so the last exit stays observable');
 assert.equal(api.snapshot().need,null,'every planned check in a passing chain is current');
 assert.deepEqual(api.snapshot().plannedChecks.map(c=>c.outcome),['passed','passed','passed']);
});

test('a bounded or linted check piped through tail runs under pipefail, and a run the bash timeout cut off is no failed check', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-timeout-pipe-')),tools={};
 const ctx={cwd},api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix and verify the suite'});
 for(const command of [
  `cd "${cwd}" && timeout 900 python -m pytest -q -p no:cacheprovider 2>&1 | tail -4`,
  `cd "${cwd}" && timeout 900 python3 -m unittest discover -s tests -t . -q 2>&1 | tail -6`,
  `cd "${cwd}" && timeout 110 python3 -m unittest tests.test_a tests.test_b -q 2>&1 | tail -4`,
  `cd "${cwd}" && ruff check . --output-format concise 2>&1 | tail -5`,
  `cd "${cwd}" && timeout 60 python3 -m pytest -q 2>&1 | tail -4 && echo done && git status --short`,
 ]){
  const event={toolName:'bash',toolCallId:'pipe',input:{command}};
  await api.call(event,ctx);
  assert.equal(event.input.command,`set -o pipefail; ${command}`,command);
 }
 fs.writeFileSync(path.join(cwd,'value.js'),'export const value=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'value.js'},isError:false},ctx);
 await tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused check covers the change.',commands:['node --test']},undefined,undefined,ctx);
 const event={toolName:'bash',toolCallId:'cut',input:{command:'node --test'}};
 await api.call(event,ctx);
 await api.result({...event,isError:true,details:{},content:[{type:'text',text:'Command timed out after 120 seconds and was stopped. Check its partial output files before rerunning.'}]},ctx);
 assert.equal(api.snapshot().need,'missing','a run cut off by the timeout proved nothing either way');
});

test('a chain that hides segments or changes the shell for later ones earns nothing', () => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-chain-shape-'));
 try {
  const any=()=>true;
  assert.deepEqual(andChainChecks('make && ./build/app --selftest',cwd,any)?.checks.map(c=>c.label),['make','./build/app --selftest']);
  for (const command of [
   'make && ./x # && ./y',                     // bash never runs ./y
   'export SKIP_SLOW=1 && npm test',           // the run is not plain `npm test`
   'SKIP_SLOW=1 && npm test',
   'set +o pipefail && make && ./app | tail -5', // switches the injected pipefail off again
   '. ./env.sh && npm test', 'source env.sh && npm test',
   'make && cd sub && ./app',                  // ./app ran in sub, not the project root
   'make && ./x || true', 'make; npm test', 'make & npm test',
   'exit 0 && npm test', 'make && ! npm test',  // npm test never ran, or failed
  ]) assert.equal(andChainChecks(command,cwd,any),undefined,command);
  assert.ok(andChainChecks("make && node --test 'a#b.test.js'",cwd,any),'a quoted # is not a comment');
  // A filtered check keeps its exit under pipefail wherever it stands. A filtered listing needs none, and the two
  // together earn nothing when `head` could cut the listing's writer short.
  const middle=andChainChecks('node --test 2>&1 | tail -25 && echo "===DIFF===" && git diff',cwd,any);
  assert.deepEqual([middle?.checks.map(c=>c.label),middle?.pipefail],[['node --test'],true]);
  assert.equal(andChainChecks('npm test && git diff',cwd,any)?.pipefail,false,'no filter, no pipefail');
  const grepped=andChainChecks('node --test 2>&1 | grep -E "^(✔|✖|ℹ (tests|pass|fail))" && git diff',cwd,any);
  assert.deepEqual([grepped?.checks.map(c=>c.label),grepped?.pipefail],[['node --test'],true],'a grep over the check output is a filter like tail');
  assert.equal(andChainChecks('npm test && git log | grep fix',cwd,any)?.pipefail,false,'a grepped listing hides nothing about the check before it');
  assert.equal(andChainChecks('npm test | grep ok | wc -l && git diff',cwd,any),undefined,'a pipeline that is more than output filters earns nothing');
  assert.equal(andChainChecks('npm test && git log | head -3 && git status',cwd,any)?.pipefail,false,'a trimmed listing hides nothing about the check before it');
  assert.equal(andChainChecks('npm test && git log | head -3',cwd,any)?.pipefail,false);
  assert.equal(andChainChecks('npm test | tail -5 && git log | tail -3',cwd,any)?.pipefail,true);
  assert.equal(andChainChecks('npm test | tail -5 && git log | head -3',cwd,any),undefined,'pipefail would fail the chain when head cuts git log short');
  assert.deepEqual(andChainChecks(`export PATH='/agent/film/venv/bin':"$PATH" && cd ${cwd} && python3 scripts/check-sync.py a.wav && npm test`,cwd,any)?.checks.map(c=>c.key),
   andChainChecks(`cd ${cwd} && python3 scripts/check-sync.py a.wav && npm test`,cwd,any)?.checks.map(c=>c.key),'the film PATH prefix leaves receipt keys unchanged');
  assert.equal(projectCheckCommand(`export PATH='/agent/film/venv/bin':"$PATH" && npm test`,cwd)?.key,projectCheckCommand('npm test',cwd)?.key,'a single prefixed check keeps its key');
 } finally { fs.rmSync(cwd,{recursive:true,force:true}); }
});

test('follow-up turns that edit and settle recursively cannot replenish their two-turn budget', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-followup-budget-')),sent=[],branch=[];
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false};
 let api;
 const mutate=async value=>{
  fs.writeFileSync(path.join(cwd,'app.js'),`const value=${value};`);
  await api.result({toolName:'write',toolCallId:`write-${value}`,input:{path:'app.js'},isError:false},ctx);
 };
 api=createProjectTestLifecycle({registerTool(){},getActiveTools:()=>['project_tests','bash'],appendEntry:(type,data)=>branch.push(structuredClone(data)),
  async sendMessage(message){
   sent.push(message);assert.ok(sent.length<=2,'no third triggered model turn');
   await api.message({message:{role:'custom',customType:message.customType}},ctx);
   await mutate(sent.length+1);
   await api.settled({},ctx);
  }});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Implement and verify the parser'});
 await mutate(1);await api.settled({},ctx);
 assert.equal(sent.length,2);assert.equal(api.snapshot().followups,2);
 assert.match(sent[0].content,/Automatic follow-up 1\/2/);assert.match(sent[1].content,/Automatic follow-up 2\/2/);
 await api.settled({},ctx);assert.equal(sent.length,2);
 assert.ok(branch.some(entry=>entry.followups===2),'reservation is persisted before model execution');
});

test('a rejected follow-up delivery refunds its reservation before any model work', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-followup-reject-'));let sends=0;
 const ctx={cwd,isIdle:()=>true,hasPendingMessages:()=>false};
 const api=createProjectTestLifecycle({registerTool(){},getActiveTools:()=>['project_tests','bash'],appendEntry(){},async sendMessage(){if(++sends===1)throw Error('queue unavailable');}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Repair the parser'});
 fs.writeFileSync(path.join(cwd,'app.js'),'const value=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'app.js'},isError:false},ctx);
 await api.settled({},ctx);assert.equal(api.snapshot().followups,0);
 await api.settled({},ctx);assert.equal(api.snapshot().followups,1);assert.equal(sends,2);
});


test('planned command labels preserve working-directory prefixes and long literal arguments',()=>{
 const command='cd app && node check.js "'+'fixture-value'.repeat(35)+'"';
 const check=projectCheckCommand(command,'/project',true);
 assert.equal(check.label,command);
 assert.equal(projectCheckCommand(check.label,'/project',true).key,check.key);
 assert.notEqual(projectCheckCommand('node check.js "'+'fixture-value'.repeat(35)+'"','/project',true).key,check.key);
});

test('shaped planned checks bind receipts, bg terminal events settle them at once, recon is never evidence', async t => {
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-shaped-')),tools={},listeners={};
 const ctx={cwd,sessionManager:{getSessionId:()=>'session-a'}};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash','bg_run'],appendEntry(){},
  events:{on:(channel,handler)=>{listeners[channel]=handler;return()=>{};}}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the value'});
 const recon={toolName:'bash',toolCallId:'recon',input:{command:'ls -la'}};
 await api.call(recon,ctx);await api.result({...recon,isError:false,details:{exitCode:0},content:[{type:'text',text:'x'}]},ctx);
 assert.equal(api.snapshot().evidence.length,0,'read-only reconnaissance is not verification evidence');
 fs.writeFileSync(path.join(cwd,'value.js'),'export const value=1;');
 await api.result({toolName:'write',toolCallId:'w',input:{path:'value.js'},isError:false},ctx);
 const attribution=api.snapshot().attribution;
 assert.equal(attribution.length,1,'attribution is collapsed to one line per distinct status');
 assert.equal(attribution[0].status,'current_session','this session\'s native write is attributed without Git');
 await tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused check covers the change.',commands:['node --test']},undefined,undefined,ctx);
 const shaped={toolName:'bg_run',toolCallId:'shaped',input:{command:'node --test 2>&1 | tail -40'}};
 await api.call(shaped,ctx);
 assert.match(shaped.input.command,/^set -o pipefail; node --test 2>&1 \| tail -40$/,'pipefail keeps the check exit observable');
 await api.result({...shaped,isError:false,details:{task:{id:'b1',status:'running'}},content:[{type:'text',text:'started'}]},ctx);
 assert.equal(api.snapshot().need,'running');
 listeners['pi-background-tasks:terminal:v1']({task:{id:'b1',status:'completed',exitCode:0}});
 await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(api.snapshot().need,null,'the registry terminal event settles the receipt without waiting for the queued notification');
 const redirect={toolName:'bash',toolCallId:'redirect',input:{command:'node --test > build/verify/out.txt 2>&1'}};
 await api.call(redirect,ctx);
 assert.equal(redirect.input.command,'node --test > build/verify/out.txt 2>&1','a file redirect needs no rewrite');
 await api.result({...redirect,isError:true,details:{exitCode:1},content:[{type:'text',text:''}]},ctx);
 assert.equal(api.snapshot().need,'failed','a redirected check still records its real exit');
});

test('project tests and quality review share one workspace revision per change', async () => {
 const {createWorkspaceRevision}=await import(pathToFileURL(path.join(agent,'extensions/lib/project-tests.ts')));
 const revision=createWorkspaceRevision();
 assert.equal(revision.advance('scan:1'),1);
 assert.equal(revision.advance('scan:1'),1,'both lifecycles observing one scan advance it once');
 assert.equal(revision.advance('native:call-1'),2);
 revision.seed(7);assert.equal(revision.current,7,'restored revisions seed the shared counter');
 revision.seed(3);assert.equal(revision.current,7,'seeding never moves it backwards');
});

test('native diagnostics follow current tree receipts without a temporary log or extra run',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'native-diagnostics-')),tools={},ctx={cwd};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the parser'});
 const mutate=async n=>{fs.writeFileSync(path.join(cwd,'value.js'),`export const value=${n};`);await api.result({toolName:'write',toolCallId:'write'+n,input:{path:'value.js'},isError:false},ctx);};
 const assess=()=>tools.project_tests.execute('a',{action:'assess',disposition:'required',commands:['node --test'],reason:'Existing check covers the changed behavior.'},undefined,undefined,ctx);
 await mutate(1);await assess();
 const event={toolName:'bash',toolCallId:'run',input:{command:'node --test'}};await api.call(event,ctx);
 await api.result({...event,isError:false,details:{execution:{exitCode:0}},content:[{type:'text',text:'# tests 2\n# pass 2\n# fail 0'}]},ctx);
 const out=await assess();const compact=JSON.parse(out.content[0].text);
 assert.equal(out.details.projectTests.need,null);assert.equal(compact.plannedChecks[0].callId,'run');assert.match(compact.plannedChecks[0].diagnostics.text,/# pass 2/);
 await mutate(2);await assess();assert.notEqual(api.snapshot().need,null);assert.equal(api.snapshot().plannedChecks[0].diagnostics,undefined,'new bytes cannot reuse old diagnostic evidence');
 assert.deepEqual(fs.readdirSync(cwd),['value.js'],'no temporary evidence file is manufactured');
});

test('review discovery covers an ordinary repository nested past five levels without truncating', async t => {
  const {projectTestFacts}=await import(pathToFileURL(path.join(agent,'scripts/workspace-facts.mjs')));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-review-walk-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const deep=path.join(dir,'agent/extensions/pkg/src/runs/shared/inner');fs.mkdirSync(deep,{recursive:true});
  fs.writeFileSync(path.join(deep,'deep.ts'),'export const x = 1;\n');
  for(let i=0;i<1500;i++){const folder=path.join(dir,'src',`m${i%30}`);fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,`f${i}.ts`),'export {};\n');}
  const facts=await projectTestFacts(dir);
  assert.equal(facts.truncated,false,'1,500 files and seven levels used to truncate at 1,200 entries or depth 5, which kept quality review from accepting');
  assert.ok(facts.reviewSources['agent/extensions/pkg/src/runs/shared/inner/deep.ts']);
  assert.equal(Object.keys(facts.reviewSources).length,1501);
  const bounded=await projectTestFacts(dir,undefined,{maxEntries:200});
  assert.equal(bounded.truncated,true,'an explicit budget still truncates');
});

test('the checkpoint is appended only when it changed, and a resumed session restores from it',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-checkpoint-')),tools={},entries=[];
 const pi={registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry:(customType,data)=>entries.push({type:'custom',customType,data:structuredClone(data)})};
 const ctx={cwd,sessionManager:{getBranch:()=>entries}},api=createProjectTestLifecycle(pi);
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix and verify the parser'});
 fs.writeFileSync(path.join(cwd,'parser.js'),'export const value=1;');
 await api.result({toolName:'write',toolCallId:'write',input:{path:'parser.js'},isError:false},ctx);
 await tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused regression exercises the parser contract.',commands:['node --test']},undefined,undefined,ctx);
 const run=async(id,exitCode)=>{const event={toolName:'bash',toolCallId:id,input:{command:'node --test'}};await api.call(event,ctx);await api.result({...event,isError:false,details:{execution:{exitCode}},content:[{type:'text',text:'1 test executed'}]},ctx);};
 await run('pass',0);await run('fail',1);await run('pass-again',0);
 for(let i=0;i<4;i++)api.input({source:'interactive',text:'Carry on with the parser'});
 const snapshots=entries.filter(entry=>entry.customType==='project-test-checkpoint-v1').map(entry=>JSON.stringify(entry.data));
 assert.ok(snapshots.length>=3,'the checks changed the state');
 snapshots.forEach((snapshot,index)=>{if(index)assert.notEqual(snapshot,snapshots[index-1],`snapshot ${index} repeats the one before it`);});
 const before=api.snapshot(),written=entries.length;
 await api.restore(ctx);
 const resumed=api.snapshot();
 assert.equal(resumed.need,before.need);assert.deepEqual(resumed.changed,before.changed);
 assert.ok(entries.length<=written+1,'resuming adds at most one snapshot');
});
