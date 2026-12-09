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
const {createProjectTestLifecycle}=await import(pathToFileURL(path.join(agent,'extensions/lib/project-tests.ts')));
const {collectVerificationReceipts}=await import(pathToFileURL(path.join(agent,'extensions/lib/continuation-notice.ts')));

/** A session with one changed source file and `node --test` as the planned check. */
async function session(t,{planned=true}={}){
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-echoed-status-')),tools={};
 const ctx={cwd,sessionManager:{getSessionId:()=>'echo-session'}};
 const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],appendEntry(){}});
 t.after(()=>{api.shutdown();fs.rmSync(cwd,{recursive:true,force:true});});
 await api.restore(ctx);api.input({source:'interactive',text:'Fix the value'});
 fs.writeFileSync(path.join(cwd,'value.js'),'export const value=1;');
 await api.result({toolName:'write',toolCallId:'w',input:{path:'value.js'},isError:false},ctx);
 if(planned)await tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused check covers the change.',commands:['node --test']},undefined,undefined,ctx);
 const run=async(command,text,{exit=0,isError=false}={})=>{
  const event={toolName:'bash',toolCallId:'run-'+Math.random().toString(36).slice(2),input:{command}};
  await api.call(event,ctx);
  await api.result({...event,isError,details:{exitCode:exit},content:[{type:'text',text}]},ctx);
  return api.snapshot().need;
 };
 return {api,ctx,run};
}

// The shell's own exit is the last command's (tail, cat), so every case reports exit 0 to the tool.
const accepted=[
 ['node --test > /tmp/full-test3.log 2>&1; echo "exit=$?"; tail -5 /tmp/full-test3.log',n=>`exit=${n}\n# tests 3\n# pass 3\n# fail 0`],
 ['node --test > build/out.log 2>&1; echo "exit=$?"',n=>`exit=${n}`],
 ['node --test &> /tmp/t.log; echo $?; tail -3 /tmp/t.log',n=>`${n}\n# tests 3`],
 ['node --test >> /tmp/t.log 2>&1; echo "exit code: $?"; grep -c ok /tmp/t.log',n=>`exit code: ${n}\n2`],
 ['node --test; echo EXIT=$?',n=>`# tests 3\n# pass 3\nEXIT=${n}`],
 ['cd . && node --test > /tmp/t.log 2>&1; echo "exit=$?"; head -2 /tmp/t.log; cat /tmp/t.log',n=>`exit=${n}\n# tests 3`],
];
for(const [command,output] of accepted){
 test(`the echoed status of a test run is its result: ${command}`,async t=>{
  const passing=await session(t);
  assert.equal(await passing.run(command,output(0)),null,'status 0 records a pass');
  const failing=await session(t);
  assert.equal(await failing.run(command,output(1)),'failed','status 1 records a failure although the last command exited 0');
 });
}

test('an echoed status that cannot be read records no pass',async t=>{
 const command='node --test > /tmp/t.log 2>&1; echo "exit=$?"; tail -5 /tmp/t.log';
 for(const text of ['# tests 3\n# pass 3\n# fail 0','Command timed out after 120 seconds and was stopped.']){
  const {run}=await session(t);
  assert.notEqual(await run(command,text),null,JSON.stringify(text));
 }
 const {run}=await session(t);
 assert.notEqual(await run(command,'exit=0\n# tests 0\n# pass 0'),null,'a run of no tests is no pass');
});

test('the status is the echo line itself: first when the output went to a file, last when it did not',async t=>{
 const redirected='node --test > /tmp/t.log 2>&1; echo "exit=$?"; tail -5 /tmp/t.log';
 const plain='node --test; echo "exit=$?"';
 // a log that prints its own exit line, tailed after a failing run
 assert.equal(await (await session(t)).run(redirected,'exit=1\n# tests 3\n# fail 1\nexit=0'),'failed','the first line is the echo');
 assert.notEqual(await (await session(t)).run(redirected,'# tests 3\n# fail 1\nexit=0'),null,'a log line that says exit=0 is not the echo');
 // not where the echo prints: no pass
 assert.notEqual(await (await session(t)).run(redirected,'# tests 3\nexit=0'),null,'an exit line below the first is not the echo');
 assert.notEqual(await (await session(t)).run(plain,'exit=0\n# tests 3'),null,'an exit line above the last is not the echo');
 assert.equal(await (await session(t)).run(plain,'# tests 3\n# fail 1\nexit=1\n'),'failed','a trailing newline does not move the last line');
});

test('a glued or cut result records no pass',async t=>{
 const plain='node --test; echo "exit=$?"';
 const redirected='node --test > /tmp/t.log 2>&1; echo "exit=$?"; tail -5 /tmp/t.log';
 assert.notEqual(await (await session(t)).run(plain,'exit=0\nprogressexit=1'),null,'the echo glued to output that had no final newline');
 assert.notEqual(await (await session(t)).run(plain,'# tests 3\nexit=0\n[... middle output omitted ...]\n# pass 2\nexit=0'),null,'a result cut in the middle');
 assert.notEqual(await (await session(t)).run(redirected,'exit=0\n[Showing lines 2-40 of 900. Full output: /tmp/x.log]'),null,'a result with a truncation notice');
 assert.notEqual(await (await session(t)).run(redirected,'progressexit=0\n# tests 3'),null,'text glued before the echo');
});

test('output split between a file and the result, or a viewer after an echo that is not redirected, is not a counted shape',async t=>{
 for(const command of ['node --test > /tmp/t.log; echo "exit=$?"; tail -5 /tmp/t.log','node --test 2> /tmp/e.log; echo "exit=$?"','node --test; echo "exit=$?"; tail -5 /tmp/t.log']){
  const {api,run}=await session(t);
  assert.equal(await run(command,'exit=0\n# tests 3'),'missing',command);
  assert.equal(api.snapshot().checks.length,0,'no receipt');
 }
});

const rejected=[
 'node --test 2>&1 | tail -5; echo "exit=$?"',
 'node --test || true; echo "exit=$?"',
 'node --test; echo done',
 'node --test; echo "exit=$?" > /tmp/x',
 "node --test; echo 'exit=$?'",
 'node --test; cd /tmp; echo "exit=$?"',
 'echo "exit=$?"; node --test',
 'node --test; echo "exit=$?"; rm -rf build',
 'node --test; echo "exit=$?"; tail -5 /tmp/t.log | sh',
 'node --test; echo "exit=$? $(date)"',
 'node --test; echo\n"exit=$?"',
 'node --test > /tmp/t.log 2>&1; echo "exit=$?"\ncat /tmp/t.log',
];
for(const command of rejected){
 test(`a status that is lost or ambiguous is not recorded: ${command}`,async t=>{
  const {api,run}=await session(t);
  assert.equal(await run(command,'exit=0\n# tests 3'),'missing',command);
  assert.equal(api.snapshot().checks.length,0,'no receipt');
  assert.match(api.notice(),/A run counts as/,'the message says which shape counts');
 });
}

test('the completion gate line says what shape of run counts, inside its 160 characters',async t=>{
 for(const planned of [false,true]){
  const {run,ctx}=await session(t,{planned});
  if(planned)await run('node --test; echo done','x');
  const [receipt]=collectVerificationReceipts(3,ctx.sessionManager).filter(r=>r.source==='project-tests');
  assert.ok(receipt,'an unresolved item is reported');
  assert.match(receipt.line,/Current checks unresolved/);
  assert.match(receipt.line,/echo "exit=\$\?"\.$/,'the counted shape closes the line the gate prints');
 }
});
