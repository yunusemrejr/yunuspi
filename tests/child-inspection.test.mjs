import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
const checkGate = (await createJiti(import.meta.dirname).import('../agent/extensions/check-gate.ts')).default;
const { sharedCheckLedger } = await createJiti(import.meta.dirname).import('../agent/extensions/lib/check-evidence.ts');
const { buildPiArgs, cleanupTempDir } = await createJiti(import.meta.dirname).import('../agent/extensions/pi-subagents/src/runs/shared/pi-args.ts');
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { inspectTranscript, auditClaims, inspectionNote, inspectChildResult, readChildTail } = await createJiti(import.meta.dirname).import('../agent/extensions/lib/child-inspection.ts');
const line = message => JSON.stringify({type:'message', message});
const call = (id, name, args) => line({role:'assistant',content:[{type:'toolCall',id,name,arguments:args}]});
const result = (id, details, isError = false) => line({role:'toolResult',toolCallId:id,details,isError});

test('isolated child launches include the inspection extension', () => {
 const launch=buildPiArgs({baseArgs:[],task:'Fixture',extensions:[],model:'test/x',sessionEnabled:false});
 try { assert.ok(launch.args.includes('--no-extensions')); assert.ok(launch.args.includes(join(import.meta.dirname,'../agent/extensions/check-gate.ts'))); } finally { cleanupTempDir(launch.tempDir); }
});

test('parses successful edits, shell writes, exits, nested results and terminal background jobs', () => {
 const text = [
  'invalid', call('1','edit',{path:'src/a.ts'}),result('1',{}),
  call('2','write',{path:'bad.ts'}),result('2',{},true),
  call('3','bash',{command:'echo x > src/b.ts'}),result('3',{execution:{exitCode:0}}),
  call('4','bash',{command:'npm test'}),result('4',{execution:{exitCode:1}},true),
  call('5','subagent',{}),result('5',{inspection:{changed:['/repo/nested.ts']}}),
  call('6','bg_run',{command:'npm run build'}),result('6',{task:{id:'t',status:'running'}}),
  call('7','bg_wait',{}),result('7',{task:{id:'t',status:'completed',exitCode:0}}),
 ].join('\n');
 const value=inspectTranscript(text,'/repo','I ran the tests and they passed');
 assert.deepEqual(value.changed,['/repo/src/a.ts','/repo/src/b.ts','/repo/nested.ts']);
 assert.deepEqual(value.commands.map(x=>x.exit),[0,1,0]);
 assert.deepEqual(value.unsupported,['I ran the tests and they passed']);
});

test('claims are conservative and unfinished background tasks do not count',()=>{
 assert.deepEqual(auditClaims('I did not run the tests',[]),[]);
 assert.deepEqual(auditClaims('I pushed. I committed',[]),['I pushed','I committed']);
 assert.deepEqual(auditClaims('tests passed; build passes; pushed',[{command:'npm test',exit:0},{command:'npm run build',exit:0},{command:'git push',exit:0}]),[]);
 const t=[call('1','bg_run',{command:'npm test'}),result('1',{task:{id:'t',status:'running'}})].join('\n');
 assert.deepEqual(inspectTranscript(t,'/repo','I ran the tests and they passed').unsupported,['I ran the tests and they passed']);
});

test('resolves relative writes against the child session and command directories',()=>{
 const t=[JSON.stringify({type:'session',cwd:'/work/child'}),call('1','edit',{path:'a.ts'}),result('1',{}),call('2','bash',{command:'echo ok > b.ts'}),result('2',{execution:{cwd:'/work/other',exitCode:0}})].join('\n');
 assert.deepEqual(inspectTranscript(t,'/parent','').changed,['/work/child/a.ts','/work/other/b.ts']);
});

test('tail read is bounded and retains complete trailing records',()=>{
 const dir=mkdtempSync(join(tmpdir(),'inspection-')); try { const f=join(dir,'session'); writeFileSync(f,'x'.repeat(4*1024*1024)+'\n'+line({role:'assistant',content:[]})); const tail=readChildTail(f); assert.ok(Buffer.byteLength(tail)<=4*1024*1024); assert.ok(tail.startsWith('{')); } finally {rmSync(dir,{recursive:true,force:true});}
});

test('hook emits bounded notes, feeds provided parent ledger and handles missing input',()=>{
 const dir=mkdtempSync(join(tmpdir(),'inspection-')); try {
  const f=join(dir,'session');writeFileSync(f,[call('1','edit',{path:'x.ts'}),result('1',{})].join('\n'));
  const event={toolName:'subagent',content:[{type:'text',text:'done'}],input:{cwd:dir},details:{results:[{agent:'worker',sessionFile:f,finalOutput:'I ran the tests and they passed'}]}};
  const changed=[];const out=inspectChildResult(event,dir,{change:(file)=>changed.push(file)});
  assert.deepEqual(changed,[join(dir,'x.ts')]); assert.deepEqual(out.details.inspection.changed,changed);assert.match(out.content[1].text,/unsupported/);
  assert.equal(inspectChildResult({...event,details:{results:[]}},dir),undefined);
  assert.match(inspectChildResult({...event,details:{results:[{}]}},dir).content[1].text,/inspection could not run/);
  const recovery=inspectChildResult({...event,details:{results:[{timeoutRecovery:{changedFiles:['recovered.ts']}}]}},dir);
  assert.deepEqual(recovery.details.inspection.changed,[join(dir,'recovered.ts')]);
  assert.ok(inspectionNote('a'.repeat(1000),{changed:Array(20).fill('/'+ 'x'.repeat(100)),commands:Array(3).fill({command:'z'.repeat(1000),exit:0}),unsupported:['a','b','c']}).length<=400);
  assert.ok(inspectChildResult({...event,details:{results:Array(20).fill({agent:'worker',sessionFile:f})}},dir).content[1].text.length<=1200);
  assert.equal(inspectChildResult({...event,details:{mode:'management',results:event.details.results}},dir),undefined);
  assert.doesNotThrow(()=>inspectChildResult(event,dir,{change(){throw Error('ledger unavailable')}}));
  const handlers=[]; const pi={on(name,fn){if(name==='tool_result') handlers.push(fn)},events:{on(){}},sendMessage(){}};
  const previous=process.env.PI_SUBAGENT_CHILD; const ledger=sharedCheckLedger(); try {
   ledger.reset(); process.env.PI_SUBAGENT_CHILD='1';checkGate(pi); assert.equal(handlers.length,1);
   const childResult=handlers[0](event,{cwd:dir});assert.deepEqual(childResult.details.inspection.changed,[join(dir,'x.ts')]);
   assert.equal(ledger.finish({check:true,look:false}),undefined);
   delete process.env.PI_SUBAGENT_CHILD; const parentHandlers=[]; checkGate({...pi,on(name,fn){if(name==='tool_result') parentHandlers.push(fn)}});
   parentHandlers[0](event,{cwd:dir}); assert.match(ledger.finish({check:true,look:false}),/x\.ts/);
   assert.equal(ledger.finish({check:true,look:false}),undefined);
  } finally {ledger.reset(); if(previous===undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD=previous;}
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('rejects blocked writes and does not guess unknown child cwd', () => {
 const t=[call('1','bash',{command:'echo x > rejected.ts'}),result('1',{blocked:true},true),call('2','bash',{command:'echo x > failed.ts'}),result('2',{execution:{exitCode:1}},true),call('3','edit',{path:'a.ts'}),result('3',{})].join('\n');
 const got=inspectTranscript(t,undefined,''); assert.deepEqual(got.changed,[]); assert.deepEqual(got.unresolved,['failed.ts','a.ts']);
});
test('claims require affirmative outcome and unmasked recognized checks', () => {
 assert.deepEqual(auditClaims('Please verify that tests pass before merging',[]),[]);
 assert.deepEqual(auditClaims('I ran the tests and they passed',[{command:'pnpm exec vitest',exit:0}]),[]);
 for(const command of ['npm test || true','npm test; true','npm test | tee out']) assert.deepEqual(auditClaims('I ran the tests and they passed',[{command,exit:0}]),['I ran the tests and they passed']);
 assert.deepEqual(auditClaims('I ran the tests and they passed',[{command:'echo npm test',exit:0}]),[]);
});
test('child gate registers only result hook',()=>{
 const seen=[]; const before=process.env.PI_SUBAGENT_CHILD; try {process.env.PI_SUBAGENT_CHILD='1'; checkGate({on:(name)=>seen.push(name),registerTool:()=>seen.push('tool'),registerCommand:()=>seen.push('command'),events:{on:(name)=>seen.push(name)}}); assert.deepEqual(seen,['tool_result']);} finally {if(before===undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD=before;}
});
