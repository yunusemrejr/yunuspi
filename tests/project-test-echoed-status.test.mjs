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

/** A session with changed source files (value.js unless `files` says otherwise) and `node --test` as the planned check. `setup` lays out the project before the first scan.
 * `reopen()` is a fresh lifecycle restored from what the first one saved, as after a reload. */
async function session(t,{planned=true,files=['value.js'],setup=()=>{}}={}){
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'test-echoed-status-')),branch=[];
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 const open=async()=>{
  const tools={},ctx={cwd,sessionManager:{getSessionId:()=>'echo-session',getBranch:()=>branch}};
  const api=createProjectTestLifecycle({registerTool:d=>tools[d.name]=d,getActiveTools:()=>['project_tests','bash'],
   appendEntry:(customType,data)=>branch.push({type:'custom',customType,data:structuredClone(data)})});
  t.after(()=>api.shutdown());
  await api.restore(ctx);
  const write=async(file,text='export const value=1;')=>{
   fs.writeFileSync(path.join(cwd,file),text);
   await api.result({toolName:'write',toolCallId:'w-'+file+Math.random().toString(36).slice(2),input:{path:file},isError:false},ctx);
  };
  const run=async(command,text,{exit=0,isError=false}={})=>{
   const event={toolName:'bash',toolCallId:'run-'+Math.random().toString(36).slice(2),input:{command}};
   await api.call(event,ctx);
   await api.result({...event,isError,details:{exitCode:exit},content:[{type:'text',text}]},ctx);
   return api.snapshot().need;
  };
  return {api,ctx,tools,run,write};
 };
 setup(cwd);
 const first=await open();
 first.api.input({source:'interactive',text:'Fix the value'});
 for(const file of files)await first.write(file);
 if(planned)await first.tools.project_tests.execute('assess',{action:'assess',disposition:'required',reason:'The focused check covers the change.',commands:['node --test']},undefined,undefined,first.ctx);
 return {...first,reopen:open,cwd,branch};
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

// A project with no test setup has nothing to run but its own files: a changed script that ran and exited 0 is its check.
// Live trial 2026-12-13 (/tmp/yp-trial1): write primes.py, run it once, answer; the follow-up cost six more model calls.
const noSetup={planned:false,files:['primes.py']};
const PRIMES='2\n3\n5\n7\n11\n13\n17\n19\n23\n29';
const FOLLOW_UP=/^\[project tests\]/;

test('a changed script that ran directly and exited 0 settles a project with no test setup',async t=>{
 const {api,run}=await session(t,noSetup);
 assert.match(api.notice(),FOLLOW_UP,'before the run the follow-up is owed');
 assert.equal(await run('python3 primes.py; echo "exit=$?"',PRIMES+'\nexit=0'),null);
 assert.equal(api.notice(),'','no follow-up once it ran');
 const state=api.snapshot();
 assert.match(state.assessment.reason,/primes\.py: ran directly, exit 0/);
 assert.deepEqual(state.plannedChecks.map(c=>[c.command,c.outcome]),[['python3 primes.py','passed']]);
});

test('with no test setup the follow-up names the files still to run, and a project with a runner keeps its own wording',async t=>{
 const two={planned:false,files:['a.py','b.py']};
 const text=(await session(t,two)).api.notice();
 assert.match(text,/no test setup[^]*Not yet run: a\.py, b\.py\./);
 assert.doesNotMatch(text,/test-runner receipts/);
 const {api,run}=await session(t,two);
 assert.equal(await run('python3 a.py','ok'),'assessment');
 assert.match(api.notice(),/Not yet run: b\.py\./,'the file that ran is no longer listed');
 const withRunner=await session(t,{planned:false,files:['value.js'],setup:cwd=>fs.writeFileSync(path.join(cwd,'package.json'),'{"scripts":{"test":"node --test"}}')});
 assert.match(withRunner.api.notice(),/test-runner receipts are adopted automatically/);
 assert.doesNotMatch(withRunner.api.notice(),/no test setup/);
});

for(const [files,command,text] of [
 [['primes.py'],'python3 primes.py',PRIMES],
 [['primes.py'],'cd . && python3 primes.py',PRIMES],
 [['primes.py'],'LC_ALL=C python3 primes.py; echo "exit=$?"',PRIMES+'\nexit=0'],
 [['primes.py'],'python3 primes.py > /tmp/primes-out.txt 2>&1; echo "exit=$?"; tail -3 /tmp/primes-out.txt','exit=0\n23\n29'],
 [['app.js'],'node app.js; echo "exit=$?"','ok\nexit=0'],
 [['run.sh'],'bash ./run.sh','ok'],
 [['run.sh'],'./run.sh; echo "exit=$?"','ok\nexit=0'],
]){
 test(`a direct run counts: ${command}`,async t=>{
  const {run}=await session(t,{planned:false,files});
  assert.equal(await run(command,text),null);
 });
}

test('a failed run, a run that proves nothing about the file, or a run it is not, leaves the follow-up',async t=>{
 const failed=await session(t,noSetup);
 assert.equal(await failed.run('python3 primes.py; echo "exit=$?"','Traceback\nexit=1'),'assessment','exit 1 echoed although the shell exited 0');
 assert.match(failed.api.notice(),FOLLOW_UP);
 const unreadable=await session(t,noSetup);
 assert.equal(await unreadable.run('python3 primes.py; echo "exit=$?"',PRIMES),'assessment','the echo line is missing from the result');
 for(const command of ['python3 -m py_compile primes.py','python3 -c "import primes"','python3 other.py','cat primes.py','node --check primes.py','bash -n primes.py']){
  const {run}=await session(t,noSetup);
  assert.equal(await run(command,'ok'),'assessment',command);
 }
 const cut=await session(t,noSetup);
 assert.equal(await cut.run('python3 primes.py || true','ok'),'assessment','a run whose status is hidden');
});

test('a run before the last change of the project does not count',async t=>{
 const {api,run,write}=await session(t,noSetup);
 assert.equal(await run('python3 primes.py','ok'),null);
 await write('primes.py','print(1)');
 assert.equal(api.snapshot().need,'assessment');
 assert.match(api.notice(),FOLLOW_UP);
 assert.equal(await run('python3 primes.py','ok'),null,'run again after the change');
});

test('every changed file needs its own direct run',async t=>{
 const {run}=await session(t,{planned:false,files:['main.py','helper.py']});
 assert.equal(await run('python3 main.py','ok'),'assessment','helper.py never ran');
 assert.equal(await run('python3 helper.py','ok'),null);
});

test('a project with a manifest, test or script keeps the follow-up',async t=>{
 const setups={
  'package.json':cwd=>fs.writeFileSync(path.join(cwd,'package.json'),'{"scripts":{"test":"node --test"}}'),
  'a test file':cwd=>fs.writeFileSync(path.join(cwd,'test_other.py'),'def test_x(): pass'),
  'a Makefile':cwd=>fs.writeFileSync(path.join(cwd,'Makefile'),'all:\n\ttrue\n'),
 };
 for(const [name,setup] of Object.entries(setups)){
  const {api,run}=await session(t,{...noSetup,setup});
  assert.equal(await run('python3 primes.py; echo "exit=$?"',PRIMES+'\nexit=0'),'assessment',name);
  assert.match(api.notice(),FOLLOW_UP,name);
 }
});

test('the follow-up asks to end with what the owner asked for',async t=>{
 const {api}=await session(t,noSetup);
 assert.match(api.notice(),/End with what the owner asked for; this check gets one line at most\./);
});

// Shapes that hide the script's own exit, run something else, or name a file that did not change: each leaves the follow-up.
for(const [command,text] of [
 ['python3 primes.py || true','ok'],
 ['python3 primes.py; true','ok'],
 ['(python3 primes.py)','ok'],
 ['python3 primes.py | cat','Traceback (most recent call last)'],
 ['python3 other.py','ok'],
 ['python3 -c "import primes"','ok'],
]){
 test(`a run that is not the changed script's own exit leaves the follow-up: ${command}`,async t=>{
  const {api,run}=await session(t,noSetup);
  assert.equal(await run(command,text),'assessment');
  assert.match(api.notice(),FOLLOW_UP);
 });
}

test('a failing script behind a pipe to tail counts as failed, through the pipefail the lifecycle adds',async t=>{
 const {api,ctx}=await session(t,noSetup);
 const event={toolName:'bash',toolCallId:'piped',input:{command:'python3 primes.py | tail -3'}};
 await api.call(event,ctx);
 assert.match(event.input.command,/^set -o pipefail; python3 primes\.py \| tail -3$/,'the exit of the script, not tail, becomes the result');
 await api.result({...event,isError:true,details:{exitCode:1},content:[{type:'text',text:'Traceback (most recent call last)'}]},ctx);
 assert.deepEqual(api.snapshot().checks.map(c=>[c.direct,c.outcome]),[['primes.py','failed']]);
 assert.equal(api.snapshot().need,'assessment');
 assert.match(api.notice(),FOLLOW_UP);
});

// Live trial 2026-12-15: a rename across 14 scripts, run in a `for` loop, brought the follow-up, and the model answered it
// with 14 separate calls, then 14 more.
test('many changed scripts are asked for as one chain, and that chain settles them',async t=>{
 const files=Array.from({length:14},(_,i)=>`mod${i}.py`);
 const {api,run}=await session(t,{planned:false,files});
 assert.equal(await run('for f in mod*.py; do python3 "$f"; done','ok'),'assessment','a loop hides an earlier failure and proves nothing');
 const command=/One call covers them: `([^`]+)`/.exec(api.notice())?.[1];
 assert.equal(command,files.map(file=>`python3 ${file}`).join(' && '));
 assert.equal(await run(command,'Traceback',{exit:1,isError:true}),'assessment','a chain that stopped proves none of them');
 assert.equal(await run(command,'ok'),null);
 assert.equal(api.notice(),'');
 assert.match(api.snapshot().assessment.reason,/mod0\.py: ran directly, exit 0/);
});

test('a chain that runs only some of the changed scripts leaves the rest owed',async t=>{
 const {api,run}=await session(t,{planned:false,files:['a.py','b.mjs','c.sh','d.py']});
 assert.equal(await run('python3 a.py && node b.mjs','ok'),'assessment');
 assert.match(api.notice(),/Not yet run: c\.sh, d\.py\. One call covers them: `bash c\.sh && python3 d\.py`/);
 assert.equal(await run('bash c.sh && python3 d.py','ok'),null);
});

test('a command whose exit 0 can hide a script that failed or never ran proves nothing about it',async t=>{
 const shapes=['python3 a.py; python3 b.py','python3 a.py || python3 b.py','python3 a.py && python3 b.py || true','(python3 a.py && python3 b.py) || true',
  'python3 a.py && python3 b.py &','python3 a.py & python3 b.py','cd sub && python3 a.py && python3 b.py','! python3 a.py && python3 b.py','if python3 a.py && python3 b.py; then :; fi',
  'false && python3 a.py && python3 b.py || true','python3 a.py && echo python3 b.py'];
 for (const command of shapes) {
  const {api,run}=await session(t,{planned:false,files:['a.py','b.py'],setup:cwd=>fs.mkdirSync(path.join(cwd,'sub'))});
  assert.equal(await run(command,'ok'),'assessment',command);
  assert.match(api.notice(),/Not yet run: (?:a\.py, )?b\.py\./,command);
 }
});

test('the offered chain leaves out names that need quoting and runners that are not obvious, and a lone file needs none',async t=>{
 const {api}=await session(t,{planned:false,files:['a.py','my script.py','b.py','tool.rb','$(touch x).py']});
 assert.equal(/One call covers them: `([^`]+)`/.exec(api.notice())?.[1],'python3 a.py && python3 b.py');
 assert.doesNotMatch((await session(t,noSetup)).api.notice(),/One call covers them/);
});

test('a script path in quotes, with a space, is the file it names',async t=>{
 const {api,run}=await session(t,{planned:false,files:['my script.py']});
 assert.equal(await run('python3 "my script.py"','ok'),null);
 assert.match(api.snapshot().assessment.reason,/my script\.py: ran directly, exit 0/);
});

test('a direct run survives a reload; a change after it brings the follow-up back',async t=>{
 const first=await session(t,noSetup);
 assert.equal(await first.run('python3 primes.py; echo "exit=$?"',PRIMES+'\nexit=0'),null);
 const {api,write}=await first.reopen();
 assert.deepEqual(api.snapshot().checks.map(c=>[c.direct,c.outcome]),[['primes.py','passed']],'the receipt keeps the file it ran');
 assert.match(api.snapshot().assessment.reason,/primes\.py: ran directly, exit 0/);
 assert.equal(api.snapshot().need,null);assert.equal(api.notice(),'','an unchanged tree owes nothing after the reload');
 api.input({source:'interactive',text:'Continue'});
 assert.equal(api.snapshot().need,null);
 await write('primes.py','print(1)');
 assert.equal(api.snapshot().need,'assessment');assert.match(api.notice(),FOLLOW_UP,'the file changed after the restore');
});

test('a run before a reload still covers its file, so the other file closes the need after it',async t=>{
 const first=await session(t,{planned:false,files:['a.py','b.py']});
 assert.equal(await first.run('python3 a.py','ok'),'assessment','b.py has not run');
 const {api,run}=await first.reopen();
 api.input({source:'interactive',text:'Continue'});
 assert.equal(await run('python3 b.py','ok'),null);
 assert.equal(api.notice(),'');
 assert.match(api.snapshot().assessment.reason,/a\.py: ran directly, exit 0; b\.py: ran directly, exit 0/);
});

test('a file that changed while the session was down is not covered by the run before it',async t=>{
 const first=await session(t,{planned:false,files:['a.py','b.py']});
 assert.equal(await first.run('python3 a.py','ok'),'assessment');
 fs.writeFileSync(path.join(first.cwd,'a.py'),'print("changed meanwhile")');
 const {api,run}=await first.reopen();
 api.input({source:'interactive',text:'Continue'});
 assert.equal(await run('python3 b.py','ok'),'assessment','a.py ran on other bytes');
 assert.match(api.notice(),FOLLOW_UP);
});

test('a saved receipt keeps its whole file name or none of it',async t=>{
 const first=await session(t,noSetup);
 assert.equal(await first.run('python3 primes.py','ok'),null);
 const saved=first.branch.findLast(e=>e.customType==='project-test-checkpoint-v1').data;
 saved.checks[0].direct='d/'.repeat(2049);
 const {api}=await first.reopen();
 assert.equal(api.snapshot().checks[0].direct,undefined,'over 4096 characters is dropped, not cut');
 saved.checks[0].direct='primes.py';
 assert.equal((await first.reopen()).api.snapshot().checks[0].direct,'primes.py');
});
