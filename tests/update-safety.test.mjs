import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import vm from 'node:vm';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agent = [path.join(root, 'agent'), path.resolve(root, '..')].find(dir => fs.existsSync(path.join(dir, 'scripts/core-update.mjs')));
const {updateInvocation} = await import(pathToFileURL(path.join(agent, 'scripts/core-update.mjs')));
const {CORE_COMPATIBILITY_TESTS} = await import(pathToFileURL(path.join(agent, 'scripts/lib/core-compatibility.mjs')));

test('the verifier dependency inventory matches the shipped runtime dependencies', () => {
 const manifest=JSON.parse(fs.readFileSync(path.join(agent,'extensions/manifest.json'),'utf8'));
 const runtime=JSON.parse(fs.readFileSync(path.join(agent,'npm/package.json'),'utf8'));
 assert.deepEqual([...manifest.vendoredDeps].sort(),Object.keys(runtime.dependencies).sort(),
  'a shipped runtime dependency must not be reported as installation drift');
});

test('retirement checks match whole component names', () => {
 const source=fs.readFileSync(path.join(agent,'scripts/verify-harness.mjs'),'utf8');
 const declaration=source.match(/function retireNameRe\(name\) \{[\s\S]*?\n\}/)?.[0];assert.ok(declaration);
 const pattern=vm.runInNewContext(`(${declaration})`);
 assert.equal(pattern('capabilities.ts').test('lib/capabilities.ts'),true);
 assert.equal(pattern('capabilities.ts').test('harness-capabilities.ts'),false);
});
test('every source compatibility check is shipped without patch application', () => {
 assert.equal(new Set(CORE_COMPATIBILITY_TESTS).size,CORE_COMPATIBILITY_TESTS.length);
 for(const name of CORE_COMPATIBILITY_TESTS){const source=fs.readFileSync(path.join(agent,'scripts/compatibility',name),'utf8');assert.doesNotMatch(source,/import\s+["'][^"']*bench\//);assert.doesNotMatch(source,/from\s+["']\.\.\/patches\//);assert.doesNotMatch(source,/npm[^\n]*root/);}
});
test('update has no default source and refuses old upstream advance options', () => {
 assert.equal(updateInvocation([]),null);
 for(const option of ['--force','--rehearse','--recover','--self','--all','--offline','--skip-needle'])assert.throws(()=>updateInvocation([option]),/Usage/);
});
test('source-less update flags fail instead of launching an interactive Node process', () => {
 const result=spawnSync(process.execPath,[path.join(agent,'scripts/core-update.mjs'),'--offline'],{encoding:'utf8',input:'console.log("unexpected child runtime");',timeout:5000});
 assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/Usage: yunuspi update .*--source/);
 assert.doesNotMatch(result.stdout,/unexpected child runtime/);
});
test('explicit updates consume reviewed local YunusPi source and preserve installation backup', () => {
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yunuspi-update-source-'));
 try {
  fs.mkdirSync(path.join(tmp,'core/coding-agent'),{recursive:true});fs.mkdirSync(path.join(tmp,'scripts'));
  const manifest=path.join(tmp,'core/coding-agent/package.json');fs.writeFileSync(manifest,JSON.stringify({name:'@yunuspi/coding-agent',version:'0.1.0'}));
  fs.writeFileSync(path.join(tmp,'scripts/install.mjs'),'// fixture');
  assert.deepEqual(updateInvocation(['--source',tmp,'--offline','--skip-needle'],'/tmp/private-agent'),[path.join(tmp,'scripts/install.mjs'),'--apply','--backup-existing','--preserve-state','--target','/tmp/private-agent','--offline','--skip-needle']);
  fs.writeFileSync(manifest,JSON.stringify({name:'external-core',version:'99.0.0'}));
  assert.throws(()=>updateInvocation(['--source',tmp]),/must own/);
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
test('a hypothetical newer upstream release has no effect on idle update or timer', () => {
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yunuspi-ignore-upstream-'));
 try {
  const bin=path.join(tmp,'bin'),scripts=path.join(tmp,'agent/scripts'),calls=path.join(tmp,'registry-calls');fs.mkdirSync(bin);fs.mkdirSync(scripts,{recursive:true});
  for(const name of ['npm','curl','wget'])fs.writeFileSync(path.join(bin,name),`#!/bin/sh\necho contacted >> '${calls}'\necho 99.0.0\n`,{mode:0o755});
  const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,PI_CODING_AGENT_DIR:path.dirname(scripts)};
  const unchanged=spawnSync(process.execPath,[path.join(agent,'scripts/core-update.mjs')],{encoding:'utf8',env});assert.equal(unchanged.status,0,unchanged.stderr);assert.match(unchanged.stdout,/no automatic background core updates/i);
  fs.copyFileSync(path.join(agent,'scripts/auto-update.sh'),path.join(scripts,'auto-update.sh'));fs.writeFileSync(path.join(scripts,'verify-harness.mjs'),'console.log("local-only verification");');
  const timer=spawnSync('/bin/bash',[path.join(scripts,'auto-update.sh')],{encoding:'utf8',env});assert.equal(timer.status,0,timer.stderr);assert(!fs.existsSync(calls));
  assert.match(fs.readFileSync(path.join(tmp,'agent/logs/auto-update.log'),'utf8'),/local-only verification/);
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
test('verification does not apply runtime core patches or find a global npm core', () => {
 const source=fs.readFileSync(path.join(agent,'scripts/verify-harness.mjs'),'utf8');assert.doesNotMatch(source,/checkPatch\(|launcherSpec\(|npm root -g|core-update-transaction/);assert.match(source,/resolveOwnedCore/);
});

test('module syntax is checked in one child: types are stripped first and each error names its file', async () => {
 // Recorded 2026-09-26: Node 24's --check parsed .ts as JavaScript and the
 // verifier reported every extension as a syntax error.
 // Recorded 2026-12-12: one --check process per file started about 340 at once;
 // on a slow macOS runner all of them outlived their timeout and every file failed.
 const source=fs.readFileSync(path.join(agent,'scripts/verify-harness.mjs'),'utf8');
 const checker=source.match(/const MODULE_SYNTAX_CHECKER = `[\s\S]*?`;\n/)?.[0];
 const declaration=source.match(/async function checkModuleSyntax\(files\) \{[\s\S]*?\n\}/)?.[0];assert.ok(checker&&declaration);
 const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
 const check=vm.runInNewContext(`${checker}(${declaration})`,{execFileP:promisify(execFile),process});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'module-syntax-'));
 try{
  const good=path.join(dir,'good.ts');fs.writeFileSync(good,"import { readFileSync, type PathLike } from 'node:fs';\nexport const read = (p: PathLike): string => readFileSync(p, 'utf8');\n");
  const awaits=path.join(dir,'awaits.mjs');fs.writeFileSync(awaits,"import os from 'node:os';\nexport const cores = await Promise.resolve(os.availableParallelism());\n");
  const badTypes=path.join(dir,'bad.ts');fs.writeFileSync(badTypes,"export const broken = (value: string => value;\n");
  const badScript=path.join(dir,'bad.mjs');fs.writeFileSync(badScript,"export const first = 1;\nexport const second = ;\n");
  const failures=await check([good,awaits,badTypes,badScript,path.join(dir,'absent.ts')]);
  assert.deepEqual(Object.keys(failures).map((file)=>path.basename(file)).sort(),['absent.ts','bad.mjs','bad.ts']);
  assert.match(failures[badTypes],/SyntaxError/);assert.match(failures[badScript],/bad\.mjs:2[\s\S]*SyntaxError/);assert.match(failures[path.join(dir,'absent.ts')],/ENOENT/);
  assert.deepEqual({...await check([])},{},'nothing to check starts no process');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('provider smoke executes the selected installed launcher even when PATH has a successful unrelated pi', async () => {
 const source=fs.readFileSync(path.join(agent,'scripts/verify-harness.mjs'),'utf8');
 const declaration=source.match(/async function runSmokeTest\(agentDir, timeoutMs = 180_000\) \{[\s\S]*?\n\}/)?.[0];assert.ok(declaration);
 const {spawn}=await import('node:child_process');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'owned-smoke-'));
 const target=path.join(dir,'selected-agent'),rogue=path.join(dir,'unrelated-bin');
 fs.mkdirSync(path.join(target,'bin'),{recursive:true});fs.mkdirSync(rogue);
 const actual=path.join(dir,'actual.json'),wrong=path.join(dir,'wrong');
 const launcher=path.join(target,'bin/yunuspi');
 fs.writeFileSync(launcher,`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(actual)},JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),agentDir:process.env.PI_CODING_AGENT_DIR}));process.stdout.write('OK\\n');\n`,{mode:0o755});
 fs.writeFileSync(path.join(rogue,'pi'),`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(wrong)},'unrelated');process.stdout.write('OK\\n');\n`,{mode:0o755});
 const smoke=vm.runInNewContext(`(${declaration})`,{spawn,path,process:{...process,env:{...process.env,PATH:rogue+path.delimiter+process.env.PATH,PI_CODING_AGENT_DIR:path.join(dir,'wrong-agent')}},setTimeout,clearTimeout});
 try {
  const success=await smoke(target,3000);
  assert.equal(success.code,0);assert.equal(success.stdout,'OK\n');assert.equal(fs.existsSync(wrong),false);
  assert.deepEqual(JSON.parse(fs.readFileSync(actual,'utf8')),{argv:['-p','--no-session','--mode','text','Reply with exactly: OK'],cwd:target,agentDir:target});
  fs.rmSync(launcher);
  const missing=await smoke(target,3000);
  assert.equal(missing.error.code,'ENOENT');assert.equal(fs.existsSync(wrong),false,'a missing installation cannot fall back to PATH');
  fs.writeFileSync(launcher,`#!${process.execPath}\nprocess.stderr.write('selected install broken');process.exit(7);\n`,{mode:0o755});
  const broken=await smoke(target,3000);
  assert.equal(broken.code,7);assert.match(broken.stderr,/selected install broken/);assert.equal(fs.existsSync(wrong),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('local updates report a missing or failed verifier even when installation succeeded', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-verify-update-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 const target = path.join(dir,'target');
 const verifier = path.join(target,'scripts','verify-harness.mjs');
 for (const folder of ['core/coding-agent','scripts','target/scripts']) fs.mkdirSync(path.join(dir,folder),{recursive:true});
 fs.writeFileSync(path.join(dir,'core/coding-agent/package.json'), JSON.stringify({name:'@yunuspi/coding-agent'}));
 fs.writeFileSync(path.join(dir,'scripts/install.mjs'), "console.log('installed')");
 const run = () => spawnSync(process.execPath, [path.join(agent,'scripts/core-update.mjs'),'--source',dir,'--offline'], {
  encoding:'utf8', timeout:15000, env:{...process.env,PI_CODING_AGENT_DIR:target},
 });
 const missing=run();
 assert.equal(missing.status,1,missing.stdout);
 assert.match(missing.stderr,/installed.*missing/i);
 fs.writeFileSync(verifier, 'process.exitCode = 7');
 const failed=run();
 assert.equal(failed.status,1,failed.stdout);
 assert.match(failed.stderr,/installed.*verification.*7/i);
 fs.writeFileSync(verifier, "console.log('checked target', process.env.PI_CODING_AGENT_DIR)");
 const passed=run();
 assert.equal(passed.status,0,passed.stderr);
 assert.ok(passed.stdout.includes('checked target '+target));
});

test('launching the updater through a linked installation still runs the CLI', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-update-link-'));
 t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
 const link = path.join(dir,'linked-agent');
 fs.symlinkSync(agent, link, process.platform === 'win32' ? 'junction' : 'dir');
 const result = spawnSync(process.execPath, [path.join(link,'scripts/core-update.mjs'),'--help'], {encoding:'utf8',timeout:15000});
 assert.equal(result.status,0,result.stderr);
 assert.match(result.stdout,/yunuspi update --source/);
});
