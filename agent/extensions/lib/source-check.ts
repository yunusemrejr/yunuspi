/** Bounded parse-only checks. No project commands, imports, installs, caches or
 * LLM calls. Native parsers receive a stable source snapshot on stdin. */
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

import { readSourceFiles } from '../pi-lens/context-code.mjs';
import { trustedExecutable } from '../../scripts/workspace-facts.mjs';
import {codeNoiseSupported, inspectCodeNoise} from './code-noise.mjs';
import {codeSlop, familyOf, findDuplicates, neighborSources} from './code-quality.ts';
import {auditable, auditSource} from './code-audit.ts';
import {sessionObservability} from './session-observability.ts';

type Outcome = {status:'passed'|'failed'|'unavailable'|'incomplete'; checker:string; diagnostics:string[]};
// Patterns precise enough to mention after an edit without being asked.
// Audit domains cheap and precise enough to run on every edit; patterns are re-checked by the goal completion check (code audit).
const AUTOMATIC_AUDIT = ['security','backend','efficiency','ui'] as const;
const AUTOMATIC_SLOP = new Set(['placeholder-elision','placeholder-implementation','debug-leftover','swallowed-error','bare-except','commented-out-code','redundant-boolean','vacuous-assertion','empty-test','skipped-test']);
const PYTHON = `import sys,json
source=sys.stdin.buffer.read()
try:
 compile(source,'<source>','exec',dont_inherit=True)
except (SyntaxError,ValueError) as e:
 print(json.dumps({'line':getattr(e,'lineno',None),'column':getattr(e,'offset',None),'message':getattr(e,'msg',str(e))}));sys.exit(1)
`;
const TOML = `import sys,json
try:
 import tomllib
except ImportError:
 print('Python 3.11+ tomllib is unavailable');sys.exit(3)
try:
 tomllib.loads(sys.stdin.read())
except (ValueError,RecursionError) as e:
 print(str(e));sys.exit(1)
`;
const specs: Record<string,{command:string;args:string[]}> = {
  // -X utf8: -I ignores the environment, and a Windows console codepage would misread the source.
  '.py':{command:'python3',args:['-I','-S','-X','utf8','-c',PYTHON]},
  '.pyi':{command:'python3',args:['-I','-S','-X','utf8','-c',PYTHON]},
  '.toml':{command:'python3',args:['-I','-S','-X','utf8','-c',TOML]},
  '.sh':{command:'bash',args:['--noprofile','--norc','-n']},
  '.bash':{command:'bash',args:['--noprofile','--norc','-n']},
  '.rb':{command:'ruby',args:['--disable=gems','-c']},
  '.php':{command:'php',args:['-n','-l']},
  '.go':{command:'gofmt',args:['-e','-l']},
};
export const sourceCheckSupported = (file: string) => /\.(?:[cm]?[jt]sx?|pyi?|sh|bash|rb|php|go|json|ya?ml|toml)$/i.test(file);
const cancelled = (signal?: AbortSignal) => {if(signal?.aborted) throw Error('Cancelled');};
const compact = (value: unknown) => {
  const text = String(value).replace(/\x1b\[[0-9;]*[A-Za-z]/g,'');
  return text.length>900 ? text.slice(0,875)+'… [diagnostic truncated]' : text;
};
function noiseActivity(noise: any) {
  if (noise?.runtime !== 'tree-sitter-wasm') return;
  try {sessionObservability()[Symbol.for('yunus-pi.health.v1')]?.('ml.wasm.completed',{
    helper:'source-check',runtime:noise.runtime,count:1,findings:noise.findings.length,durationMs:noise.durationMs,decision:noise.status,
  });} catch { /* Activity visibility must not change the source-check outcome. */ }
}

/** Resolve the parser outside the workspace and its dependencies, with the
 * program names and install places each platform actually has. */
export async function nativeParser(ext: string, cwd: string, {platform = process.platform, env = process.env}: {platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv} = {}) {
  const spec = specs[ext];
  const windows = platform === 'win32';
  // Windows has no python3.exe from python.org: its launcher is "py -3", then "python".
  const names = windows && spec.command === 'python3'
    ? [['py','-3'],['python'],['python3']] : [[spec.command]];
  // Git for Windows keeps bash.exe off PATH.
  const fallbackDirectories = windows && spec.command === 'bash'
    ? [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean).map(base => path.join(base!,'Git','bin')) : [];
  for (const [name,...prefix] of names) {
    const command = await trustedExecutable(name,cwd,{env,platform,fallbackDirectories});
    if (command) return {command,args:[...prefix,...spec.args]};
  }
  return undefined;
}

async function nativeCheck(ext: string, source: string, cwd: string, timeout: number, signal?: AbortSignal): Promise<Outcome> {
  const spec = specs[ext];
  const parser = await nativeParser(ext,cwd);
  cancelled(signal);
  if (!parser) return {status:'unavailable',checker:spec.command,diagnostics:[`${spec.command} is not installed outside the workspace`]};
  return new Promise((resolve,reject) => {
    let output = '', stopped = false, finished = false;
    // Windows programs load their libraries from their own folder; libuv adds SystemRoot and the profile variables.
    const searchPath = process.platform === 'win32' ? path.dirname(parser.command) : '/usr/bin:/bin';
    const child = spawn(parser.command,parser.args,{cwd:os.tmpdir(),env:{PATH:searchPath,LANG:'C.UTF-8',LC_ALL:'C.UTF-8'},stdio:['pipe','pipe','pipe'],windowsHide:true});
    const timer = setTimeout(() => {stopped=true;child.kill('SIGKILL');},timeout);
    const abort = () => {stopped=true;child.kill('SIGKILL');};
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted) abort();
    const finish = (status: Outcome['status'], diagnostics: string[]) => {
      if(finished) return; finished=true; clearTimeout(timer); signal?.removeEventListener('abort',abort);
      if(signal?.aborted) reject(Error('Cancelled'));
      else resolve({status,checker:spec.command,diagnostics});
    };
    const collect = (chunk: Buffer) => {
      if(output.length < 32768) output += chunk.toString('utf8').slice(0,32768-output.length);
      else {stopped=true;child.kill('SIGKILL');}
    };
    child.stdout.on('data',collect); child.stderr.on('data',collect);
    child.stdin.on('error',() => {}); // Early parser exits can close stdin.
    child.on('error',() => finish('unavailable',['Parser could not start']));
    child.on('close',(code,termination) => {
      if(stopped || termination) return finish('incomplete',['Parser time/output budget exceeded or execution interrupted']);
      if(code === 0) return finish('passed',[]);
      finish(code === 1 || code === 2 || code === 255 ? 'failed' : 'unavailable', [compact(output.trim() || `Parser exited with status ${code}`)]);
    });
    child.stdin.end(source);
  });
}

export async function checkSourceText(filename: string, source: string, cwd: string, signal?: AbortSignal, timeout = 3000): Promise<Outcome> {
  cancelled(signal);
  if (typeof source !== 'string' || Buffer.byteLength(source)>262144) return {status:'incomplete',checker:'none',diagnostics:['Source exceeds 256 KiB limit']};
  const ext = path.extname(filename).toLowerCase();
  if (specs[ext]) return nativeCheck(ext,source,cwd,timeout,signal);
  if (ext === '.json') {
    try {JSON.parse(source);return {status:'passed',checker:'JSON.parse',diagnostics:[]};}
    catch(error) {return {status:'failed',checker:'JSON.parse',diagnostics:[compact((error as Error).message)]};}
  }
  if (ext === '.yaml' || ext === '.yml') {
    try {
      const {parseAllDocuments} = await import('yaml');
      const documents = parseAllDocuments(source,{prettyErrors:false,strict:true,uniqueKeys:true});
      const errors = documents.flatMap(doc => doc.errors);
      return {status:errors.length?'failed':'passed',checker:'yaml',diagnostics:errors.slice(0,3).map(e => compact(e.message))};
    } catch {return {status:'unavailable',checker:'yaml',diagnostics:['YAML parser unavailable']};}
  }
  if (/^\.[cm]?js$/.test(ext)) {
    try {
      const {parse} = await import('acorn');
      try {
        // .js module mode is intentionally explicit: project package resolution
        // is outside this syntax-only tool. CJS wrappers allow top-level return.
        parse(source,{ecmaVersion:'latest',sourceType:ext === '.cjs'?'script':'module',allowReturnOutsideFunction:ext === '.cjs'});
        return {status:'passed',checker:'acorn',diagnostics:[]};
      } catch(error) {return {status:'failed',checker:'acorn',diagnostics:[compact((error as Error).message)]};}
    } catch {return {status:'unavailable',checker:'acorn',diagnostics:['JavaScript parser unavailable']};}
  }
  if (/^\.(?:[cm]?ts|tsx|jsx)$/.test(ext)) {
    try {
      const {parserFor} = await import('../pi-lens/semantic-radar/extract.mjs');
      const parser = await parserFor(ext);
      if (!parser) throw Error('No grammar');
      cancelled(signal);
      const tree = parser.parse(source);
      if (!tree) return {status:'incomplete',checker:'tree-sitter',diagnostics:['Parser did not complete']};
      try {
        const diagnostics: string[] = [], nodes = [tree.rootNode]; let visited = 0;
        while(nodes.length && diagnostics.length < 3 && ++visited <= 100000) {
          const node = nodes.pop()!;
          if (node.type === 'ERROR' || node.isMissing) {
            diagnostics.push(`${node.startPosition.row+1}:${node.startPosition.column+1}: ${node.isMissing?'Missing '+node.type:'Syntax error'}`);
            continue;
          }
          if(node.hasError) for(let i=node.childCount-1;i>=0;i--) nodes.push(node.child(i)!);
        }
        return {status:tree.rootNode.hasError?'failed':'passed',checker:'tree-sitter',diagnostics:diagnostics.length?diagnostics:tree.rootNode.hasError?['Syntax errors; narrow source for locations']:[]};
      } finally {tree.delete();}
    } catch {cancelled(signal);return {status:'unavailable',checker:'tree-sitter',diagnostics:['Installed Pi Lens grammar/parser unavailable']};}
  }
  return {status:'unavailable',checker:'none',diagnostics:['Unsupported extension']};
}

export async function sourceCheck({paths,cwd,signal}: {paths:string[];cwd:string;signal?:AbortSignal}) {
  const started = Date.now();
  const data = await readSourceFiles(cwd,paths,signal,sourceCheckSupported);
  const results = [];
  for(const file of data.files) {
    cancelled(signal);
    const remaining = 10000-(Date.now()-started);
    const outcome: Outcome = remaining <= 0 ? {status:'incomplete',checker:'none',diagnostics:['Batch time budget exceeded']}
      : await checkSourceText(file.path,file.source,cwd,signal,Math.min(3000,remaining));
    const noise = codeNoiseSupported(file.path) && outcome.status === 'passed'
      ? await inspectCodeNoise(file.path,file.source) : undefined;
    noiseActivity(noise);
    // Keep clean-file receipts small; detailed bounds accompany findings.
    const noiseReceipt = noise?.findings.length ? noise : noise ? {status:noise.status,truncated:noise.truncated} : undefined;
    results.push({path:file.path,digest:file.digest,...outcome,...(noiseReceipt ? {noise:noiseReceipt} : {})});
  }
  for(const error of data.errors) results.push({path:error.path,status:'unavailable' as const,checker:'file',diagnostics:[compact(error.error)]});
  const counts = {passed:0,failed:0,unavailable:0,incomplete:0};
  for(const result of results) counts[result.status]++;
  const output: any = {kind:'syntax_check',ok:counts.passed>0&&!counts.failed&&!counts.unavailable&&!counts.incomplete,
    counts,results,scope:'Syntax only, from the supplied file snapshots. No type checking, imports, runtime tests, formatting verdict or environment/schema validation. .js uses module syntax; .cjs uses script syntax.'};
  // Preserve every file/status/digest; shorten only diagnostic prose if needed.
  if(JSON.stringify(output).length>16000) for(const result of results) {result.diagnostics=result.diagnostics.map(d=>d.slice(0,180));output.truncated=true;}
  if(JSON.stringify(output).length>16000) return {kind:'syntax_check',ok:false,counts,incomplete:true,reason:'Result paths exceed output budget; use shorter workspace-relative paths or a smaller batch'};
  return output;
}

export default function registerSourceCheck(pi: any) {
  if (process.env.PI_REASONING_AIDS === 'off') return;
  // Successful edits get a small advisory receipt on their existing result,
  // never a steering message or mandatory repair loop. State belongs to this
  // extension/session and is fenced across session changes and async reads.
  let generation = 0, checks = 0;
  const seen = new Set<string>();
  // Audit findings already mentioned this session: an edit elsewhere in the file must not repeat them.
  const announced = new Set<string>();
  // Files written this session: a new block is compared with them and with
  // its neighbours and bounded cross-directory candidates. The explicit duplicates tool covers the full requested source scope.
  const edited: string[] = [];
  const reset = () => {generation++; checks = 0; seen.clear(); announced.clear(); edited.length = 0;};
  for (const event of ['session_start','session_tree','session_shutdown']) pi.on(event,reset);
  pi.on('before_agent_start',() => {checks = 0;});
  pi.on('tool_result',async (event: any,ctx: any) => {
    // A local WASM parse costs ~20ms; the cap only bounds a runaway turn.
    if (process.env.PI_REASONING_AIDS === 'off' || event.isError || !['write','edit'].includes(event.toolName) || checks >= 24 || seen.size >= 512) return;
    const filename = event.input?.path;
    if (typeof filename !== 'string' || (!codeNoiseSupported(filename) && !familyOf(filename) && !auditable(filename))) return;
    const owner = generation;
    try {
      const data = await readSourceFiles(ctx.cwd,[filename],undefined,(file: string) => codeNoiseSupported(file) || !!familyOf(file) || auditable(file));
      const file = data.files[0];
      if (owner !== generation || !file || Buffer.byteLength(file.source) > 65536) return;
      let changedLines: [number,number] | undefined, spans: Array<[number,number]> = [];
      if (event.toolName === 'edit') {
        // Batched edits carry their replacements in `edits`; a top-level
        // newText is the single-edit form. Every edit in a session used the
        // batch form, so reading only newText skipped nearly every check.
        const replacements = [event.input?.newText, ...(Array.isArray(event.input?.edits) ? event.input.edits.map((entry: any) => entry?.newText) : [])]
          .filter((text: unknown): text is string => typeof text === 'string' && text.trim().length > 0);
        // Only diagnose changed regions. An ambiguous repeated replacement
        // cannot establish which existing code belongs to this edit.
        for (const replacement of replacements) {
          const offset = file.source.indexOf(replacement);
          if (offset < 0 || file.source.indexOf(replacement,offset + 1) !== -1) continue;
          const start = file.source.slice(0,offset).split('\n').length;
          spans.push([start,start + replacement.replace(/\n$/,'').split('\n').length - 1]);
        }
        if (!spans.length) return;
        changedLines = [Math.min(...spans.map(span => span[0])),Math.max(...spans.map(span => span[1]))];
      }
      const key = `${ctx.sessionManager?.getSessionId?.() ?? 'current'}:${ctx.cwd}:${file.path}:${file.digest}`;
      if (seen.has(key)) return;
      seen.add(key); checks++;
      const noise: any = codeNoiseSupported(file.path) ? await inspectCodeNoise(file.path,file.source) : {status:'unsupported',findings:[],scope:''};
      if (owner !== generation) return;
      if (changedLines) {
        noise.findings = noise.findings.filter((f: any) => spans.some(([from,to]) => f.line >= from && f.line <= to));
        noise.scope += ' Automatic edit findings are restricted to the unambiguous replacement span.';
      }
      noiseActivity(noise);
      const span: [number,number] = changedLines ?? [1,file.source.split('\n').length];
      // High-precision patterns only; the goal completion check re-runs the full audit.
      const noisy = new Set(noise.findings.map((f: any) => f.line));
      const slop = codeSlop(file.path,file.source,span).filter(f => AUTOMATIC_SLOP.has(f.rule) && !(f.rule === 'swallowed-error' && noisy.has(f.line))).slice(0,3);
      let clones: any[] = [];
      try {
        const others = await neighborSources(ctx.cwd,file.path,edited.slice(-20));
        if (owner !== generation) return;
        // Automatic hints need a function-sized copy (8+ lines): 5-line renamed repeats in scene and material code were noise. The duplicates tool keeps the fine-grained scan.
        const report = findDuplicates([{path:file.path,source:file.source},...others],{minTokens:60,minLines:8,focus:new Set([file.path]),focusLines:new Map([[file.path,span]]),limit:2});
        clones = report.clones.slice(0,2);
      } catch { /* Duplicate hints are optional evidence. */ }
      if (!edited.includes(file.path)) edited.push(file.path);
      if (edited.length > 40) edited.shift();
      // Security, backend, efficiency and UI-source cues on the changed span, once per finding per session.
      const audit = auditSource(file.path,file.source,{domains:[...AUTOMATIC_AUDIT],lines:span,minSeverity:'medium'})
        .filter(f => { const key = `${file.path}:${f.rule}:${f.excerpt}`; if (announced.has(key)) return false; announced.add(key); return true; }).slice(0,2);
      if (announced.size > 512) announced.clear();
      if (!noise.findings.length && !slop.length && !clones.length && !audit.length) return;
      const parts = [
        ...noise.findings.map((f: any) => `L${f.line} ${f.kind}`),
        ...slop.map(f => `L${f.line} ${f.rule}: ${f.message}`),
        ...clones.map(c => { const mine = c.a.path === file.path && c.a.start >= span[0] - 2 && c.a.start <= span[1] ? c.a : c.b, other = mine === c.a ? c.b : c.a;
          return `L${mine.start}-${mine.end} repeats ${other.path === file.path ? '' : other.path + ':'}${other.start}-${other.end} (${c.lines} lines, ${c.kind}${c.renamed.length ? `; differs in ${c.renamed.slice(0,3).join(', ')}` : ''}): reuse or extract it if the copies must change together`; }),
        ...audit.map(f => `L${f.line} ${f.domain}/${f.rule} (${f.severity}): ${f.message} Fix: ${f.fix}`),
      ];
      const more = audit.some(f => f.severity === 'high') ? ' A high-severity cue was found: goal({action:"check"}) audits the rest of this change.' : '';
      return {content:[...event.content,{type:'text',text:`Code review (advisory): ${parts.join('; ')}. Keep intentional behavior; no automatic retry is required.${more}`}],
        details:{...event.details,codeNoise:{path:file.path,digest:file.digest,...noise},...(slop.length||clones.length?{codeQuality:{slop,clones,coverage:'Bounded neighbours and cross-directory candidates; the goal completion check covers the full change'}}:{}),...(audit.length?{codeAudit:audit}:{})}};
    } catch { /* Advisory inspection must not turn a successful edit into a failed tool. */ }
  });
}
