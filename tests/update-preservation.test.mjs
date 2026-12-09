import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync,spawn} from 'node:child_process';

const source=path.resolve(import.meta.dirname,'..');
const cliSetupUrl=new URL('../core/coding-agent/dist/cli/setup.js',import.meta.url).href;
const activeCliFixture=`import(${JSON.stringify(cliSetupUrl)}).then(({setupCli})=>{setupCli();console.log('ready');setInterval(()=>{},10000);});`;
function fixture(t, additions=[]){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'yunuspi-state-update-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repo=path.join(root,'repo'), target=path.join(root,'installed');
  const write=(base,relative,text)=>{const file=path.join(base,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text,{mode:0o600});};
  write(repo,'scripts/install.mjs',fs.readFileSync(path.join(source,'scripts/install.mjs')));
  write(repo,'agent/scripts/lib/active-core-processes.mjs',fs.readFileSync(path.join(source,'agent/scripts/lib/active-core-processes.mjs')));
  for(const file of ['agent/scripts/lib/session-lease.mjs','agent/scripts/lib/rust-core.mjs','agent/scripts/pi-launch.mjs','scripts/lib/npm.mjs'])write(repo,file,fs.readFileSync(path.join(source,file)));
  write(repo,'scripts/build-core.mjs','// owned fixture build');
  write(repo,'package.json','{}');write(repo,'package-lock.json','{}');
  write(repo,'core/coding-agent/package.json',JSON.stringify({name:'@yunuspi/coding-agent',version:'0.1.0'}));
  write(repo,'core/coding-agent/src/cli.js','// owned source');
  write(repo,'agent/extensions/manifest.json','{}');
  write(repo,'agent/extensions/managed.ts','export const revision=1;');
  write(repo,'agent/npm/package.json','{}');
  for(const name of ['settings','models'])write(repo,`config/${name}.example.json`,'{}');
  for(const [relative,text] of additions)write(repo,`agent/${relative}`,text);
  const run=(...args)=>spawnSync(process.execPath,[path.join(repo,'scripts/install.mjs'),'--target',target,'--skip-needle','--apply',...args],{encoding:'utf8'});
  const first=run();assert.equal(first.status,0,first.stderr);
  const update=()=>run('--backup-existing','--preserve-state');
  const backups=()=>fs.readdirSync(root).filter(name=>name.startsWith('installed.backup-'));
  return {root,repo,target,write,update,backups,read:relative=>fs.readFileSync(path.join(target,relative),'utf8')};
}

test('update refusal describes each fake blocking process', t => {
  const f = fixture(t);
  f.write(f.repo, 'agent/scripts/lib/active-core-processes.mjs', `export function activePiProcesses() { return [{pid: 101, kind: 'desktop', cwd: '/work/desktop'}, {pid: 202, kind: 'terminal session', cwd: '/work/project'}]; }`);
  const result = f.update();
  const message = ['YunusPi core processes are active; installation was not replaced.', '  PID 101: desktop, working directory \"/work/desktop\"', '  PID 202: terminal session, working directory \"/work/project\"', 'Quit YunusPi desktop, or finish and close these sessions, then run the same command again.', 'Open sessions are saved: after the update the desktop reopens them, and a turn that was cut short offers Continue turn.'].join('\n');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(message), result.stderr);
  assert.equal(f.backups().length, 0);
  console.log(message);
});

test('an update preserves local state and custom source while advancing untouched managed files',t=>{
  const f=fixture(t);
  const state=['settings.json','models.json','auth.json','sessions/synthetic.jsonl','memory/notes.md','local-models/synthetic/runtime.json','extensions/custom.ts','cache/synthetic.txt'];
  for(const file of state)f.write(f.target,file,JSON.stringify({syntheticFixture:file}));
  f.write(f.repo,'agent/extensions/managed.ts','export const revision=2;');
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);
  for(const file of state)assert.equal(f.read(file),JSON.stringify({syntheticFixture:file}),file);
  assert.equal(f.read('extensions/managed.ts'),'export const revision=2;');
  assert.equal(f.backups().length,1);
  assert.equal(fs.readFileSync(path.join(f.root,f.backups()[0],'extensions/managed.ts'),'utf8'),'export const revision=1;');
  assert.equal(fs.statSync(path.join(f.target,'auth.json')).mode&0o777,0o600);
  assert.equal(JSON.parse(f.read('installation.json')).managedFiles['extensions/managed.ts'].length,64);
});

test('conflicting local managed modifications abort before activation or backup',t=>{
  const f=fixture(t);f.write(f.target,'extensions/managed.ts','local edit');f.write(f.repo,'agent/extensions/managed.ts','incoming edit');
  const updated=f.update();assert.notEqual(updated.status,0);
  assert.equal(f.read('extensions/managed.ts'),'local edit');assert.equal(f.backups().length,0);
  assert.equal(fs.readdirSync(f.root).some(name=>name.startsWith('.yunuspi-install-')),false);
});

test('a local source modification survives an unchanged incoming baseline and conflicts on a later change',t=>{
  const f=fixture(t);f.write(f.target,'extensions/managed.ts','local edit');
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);assert.equal(f.read('extensions/managed.ts'),'local edit');
  f.write(f.repo,'agent/extensions/managed.ts','incoming change');
  assert.notEqual(f.update().status,0);assert.equal(f.read('extensions/managed.ts'),'local edit');assert.equal(f.backups().length,1);
});

test('local deletion remains deleted when incoming owned source is unchanged, but conflicts if it changes',t=>{
  const f=fixture(t);fs.unlinkSync(path.join(f.target,'extensions/managed.ts'));
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);assert.equal(fs.existsSync(path.join(f.target,'extensions/managed.ts')),false);
  f.write(f.repo,'agent/extensions/managed.ts','incoming change');assert.notEqual(f.update().status,0);
  assert.equal(fs.existsSync(path.join(f.target,'extensions/managed.ts')),false);
});

test('owned-core local edits cannot disappear during update and an explicit matching source port is accepted',t=>{
  const f=fixture(t);const coreFile='core/coding-agent/src/cli.js';
  f.write(f.target,`runtime/${coreFile}`,'// local core fix');
  assert.notEqual(f.update().status,0);assert.equal(f.read(`runtime/${coreFile}`),'// local core fix');assert.equal(f.backups().length,0);
  f.write(f.repo,coreFile,'// local core fix');
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);assert.equal(f.read(`runtime/${coreFile}`),'// local core fix');
});

test('prototype-shaped filenames remain ordinary tracked source paths',t=>{
  const f=fixture(t,[['__proto__','prototype source'],['constructor','constructor source'],['toString','string source']]);
  const receipt=JSON.parse(f.read('installation.json'));
  for(const name of ['__proto__','constructor','toString']){
    assert.equal(Object.hasOwn(receipt.managedFiles,name),true,name);
    assert.match(receipt.managedFiles[name],/^[a-f0-9]{64}$/);
    f.write(f.repo,`agent/${name}`,`updated ${name}`);
  }
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);
  for(const name of ['__proto__','constructor','toString'])assert.equal(f.read(name),`updated ${name}`);
});

test('a new managed file cannot overwrite conflicting custom source',t=>{
  const f=fixture(t);f.write(f.target,'extensions/custom.ts','private custom source');f.write(f.repo,'agent/extensions/custom.ts','new managed source');
  assert.notEqual(f.update().status,0);assert.equal(f.read('extensions/custom.ts'),'private custom source');assert.equal(f.backups().length,0);
});

test('unapproved private symlinks fail closed without reading external data',t=>{
  const f=fixture(t);const outside=path.join(f.root,'external');f.write(outside,'synthetic.txt','outside sentinel');
  fs.symlinkSync(outside,path.join(f.target,'cache-link'));
  const updated=f.update();assert.notEqual(updated.status,0);
  assert.equal(fs.readlinkSync(path.join(f.target,'cache-link')),outside);
  assert.equal(fs.readFileSync(path.join(outside,'synthetic.txt'),'utf8'),'outside sentinel');assert.equal(f.backups().length,0);
});

test('large private model directories move intact instead of being copied',t=>{
  const f=fixture(t), model=path.join(f.target,'local-models/tinybert/venv/bin');
  fs.mkdirSync(model,{recursive:true});fs.writeFileSync(path.join(model,'python3.12'),'interpreter');
  const tool=path.join(f.target,'local-tools/blender/blender-5.2.2-linux-x64');fs.mkdirSync(tool,{recursive:true});fs.writeFileSync(path.join(tool,'blender'),'engine');fs.symlinkSync('blender-5.2.2-linux-x64',path.join(f.target,'local-tools/blender/current'));
  fs.symlinkSync('python3.12',path.join(model,'python3'));
  const outside=path.join(f.root,'python');fs.writeFileSync(outside,'external interpreter');
  fs.symlinkSync(outside,path.join(model,'python'));
  const modelFile=path.join(model,'python3.12'), inode=fs.statSync(modelFile).ino;
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);
  assert.equal(fs.lstatSync(path.join(f.target,'local-models')).isDirectory(),true);
  assert.equal(fs.readFileSync(path.join(f.target,'local-tools/blender/current/blender'),'utf8'),'engine', 'local-tools (Blender, LichtFeld) survives an update like local-models');
  assert.equal(fs.statSync(path.join(f.target,'local-models/tinybert/venv/bin/python3.12')).ino,inode);
  assert.equal(fs.readFileSync(path.join(f.target,'local-models/tinybert/venv/bin/python3.12'),'utf8'),'interpreter');
  assert.equal(fs.readlinkSync(path.join(f.target,'local-models/tinybert/venv/bin/python3')),'python3.12');
  assert.equal(fs.readlinkSync(path.join(f.target,'local-models/tinybert/venv/bin/python')),outside);
  const backup=f.backups()[0];assert.equal(fs.existsSync(path.join(f.root,backup,'local-models')),false);
  const second=f.update();assert.equal(second.status,0,second.stderr);
  assert.equal(fs.readFileSync(path.join(f.target,'local-models/tinybert/venv/bin/python3.12'),'utf8'),'interpreter');
});

test('private state roots cannot be symlinks even though contained venv links are preserved',t=>{
  for (const name of ['local-models', 'memory', 'sessions']) {
    const f=fixture(t), outside=path.join(f.root,'outside');
    fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'sentinel'),'untouched');
    fs.symlinkSync(outside,path.join(f.target,name));
    const updated=f.update();assert.notEqual(updated.status,0);assert.match(updated.stderr,/Private state root must be a directory/);
    assert.equal(f.backups().length,0);assert.equal(fs.readFileSync(path.join(outside,'sentinel'),'utf8'),'untouched');
  }
});

test('missing and path-escaping managed inventories fail closed',t=>{
  const f=fixture(t);const receipt=JSON.parse(f.read('installation.json'));
  const valid=structuredClone(receipt);delete receipt.managedFiles;f.write(f.target,'installation.json',JSON.stringify(receipt));
  assert.notEqual(f.update().status,0);assert.equal(f.backups().length,0);
  valid.managedFiles['../outside']='0'.repeat(64);f.write(f.target,'installation.json',JSON.stringify(valid));
  assert.notEqual(f.update().status,0);assert.equal(f.backups().length,0);
});


test('Python caches never become managed source or block a state-preserving update',t=>{
  const f=fixture(t,[['extensions/__pycache__/helper.pyc','stale bytecode']]);
  assert.equal(fs.existsSync(path.join(f.target,'extensions/__pycache__')),false);
  const receipt=JSON.parse(f.read('installation.json'));
  assert.equal(Object.keys(receipt.managedFiles).some(file=>file.includes('__pycache__')),false);
  f.write(f.target,'extensions/__pycache__/helper.pyc','local bytecode');
  f.write(f.target,'runtime/core/coding-agent/src/__pycache__/helper.pyc','local bytecode');
  f.write(f.repo,'core/coding-agent/src/__pycache__/helper.pyc','incoming bytecode');
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);
  for(const file of ['extensions/__pycache__','runtime/core/coding-agent/src/__pycache__'])
    assert.equal(fs.existsSync(path.join(f.target,file)),false);
});

test('real CLI setup preserves detection for absolute, relative and symlink entrypoints; exit permits retry',async t=>{
  const f=fixture(t), core=path.join(f.target,'runtime/core/coding-agent'), cli=path.join(core,'dist/cli.js');
  f.write(f.target,'runtime/core/coding-agent/dist/cli.js',activeCliFixture);
  const linked=path.join(f.root,'linked-cli.js');fs.symlinkSync(cli,linked);
  for(const entry of [cli,path.relative(f.root,cli),linked]){
    const child=spawn(process.execPath,[entry],{cwd:f.root,stdio:['ignore','pipe','pipe']});
    try{
      await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);child.once('exit',code=>reject(Error(`Fixture process exited ${code}`)));});
      const inode=fs.statSync(f.target).ino,updated=f.update();
      assert.notEqual(updated.status,0);assert.match(updated.stderr,/core processes are active/);
      assert.equal(fs.statSync(f.target).ino,inode);assert.equal(f.backups().length,0);
    }finally{const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}
  }
  const updated=f.update();assert.equal(updated.status,0,updated.stderr);assert.equal(f.backups().length,1);
});

test('a bare version or help probe is not an active core process; a session or extra arguments are',async t=>{
  const {activePiProcesses}=await import(new URL('../agent/scripts/lib/active-core-processes.mjs',import.meta.url).href);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'yunuspi-probe-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const core=path.join(root,'core'),cli=path.join(core,'dist/cli.js');fs.mkdirSync(path.dirname(cli),{recursive:true});
  fs.writeFileSync(cli,"console.log('ready');setInterval(()=>{},10000);");
  for(const [args,active] of [[['--version'],false],[['-h'],false],[[],true],[['--version','-p','hi'],true],[['-p','--version'],true]]){
    const child=spawn(process.execPath,[cli,...args],{cwd:root,stdio:['ignore','pipe','ignore']});
    try{
      await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);});
      assert.equal(activePiProcesses(core).includes(child.pid),active,JSON.stringify(args));
    }finally{const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}
  }
});

test('a direct CLI started during dependency staging is caught again before activation',t=>{
  const f=fixture(t),cli=path.join(f.target,'runtime/core/coding-agent/dist/cli.js');
  f.write(f.target,'runtime/core/coding-agent/dist/cli.js',activeCliFixture);
  const bin=path.join(f.root,'bin'),pidFile=path.join(f.root,'direct.pid');fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'npm'),`#!${process.execPath}\nconst fs=require('node:fs');if(process.argv[2]==='ci'){const child=require('node:child_process').spawn(process.execPath,[${JSON.stringify(cli)}],{detached:true,stdio:['ignore','pipe','ignore']});child.stdout.once('data',()=>{fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));child.unref();process.exit(0);});}`,{mode:0o755});
  try{
    const updated=spawnSync(process.execPath,[path.join(f.repo,'scripts/install.mjs'),'--target',f.target,'--skip-needle','--apply','--backup-existing','--preserve-state','--install-deps'],{encoding:'utf8',env:{...process.env,PATH:bin+path.delimiter+process.env.PATH}});
    assert.ok(fs.existsSync(pidFile),'provider process started inside the staged dependency phase');
    assert.notEqual(updated.status,0);assert.match(updated.stderr,/core processes are active/);assert.equal(f.backups().length,0);
    assert.equal(fs.readdirSync(f.root).some(name=>name.startsWith('.yunuspi-install-')),false);
  }finally{if(fs.existsSync(pidFile)){try{process.kill(Number(fs.readFileSync(pidFile,'utf8')));}catch(error){if(error.code!=='ESRCH')throw error;}}}
});
