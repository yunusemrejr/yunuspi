import {mkdir,open,readdir,stat,unlink,writeFile} from 'node:fs/promises';
import {gzip} from 'node:zlib';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {redactSecrets} from './memory-redaction.ts';
const zip=promisify(gzip);
export const HEALTH_SINK=Symbol.for('yunus-pi.health.v1');
const reserved=new Set(['v','t','kind']);
const fieldName=/^[a-z][a-zA-Z0-9]{0,31}$/;
const slug=/^[a-z0-9_.:/@+-]{1,120}$/i;
/** A bare token long enough to be a credential is never a label worth keeping. */
const opaque=/[a-z0-9]{32,}/i;
const textFields=new Set(['error','detail']);
/** A field named like a credential is dropped whatever it holds. */
const secretField=/password|passwd|secret|credential|authorization|api_?key|cookie|^(?:token|auth|key)$/i;
const pathStart = String.raw`(?:[a-z]:[\\/]|\\\\|[~.]{0,2}/)`;
// Text reduced once stays as it is: an already written "[path]/name" is not a path again.
const paths = new RegExp(`(["'])${pathStart}[^\\r\\n]*?\\1|(?<!\\[path\\])${pathStart}[^\\s"'<>]+`, 'gi');
/** Free text for troubleshooting: secrets redacted, paths reduced to their last segment, one line, bounded. */
export function safeHealthText(value:unknown,max=240):string|undefined {
 if(typeof value!=='string'||!value)return undefined;
 const lastSegment=(match:string)=>{
  const tail=/[:;,.)\]]*$/.exec(match)![0],name=match.slice(0,match.length-tail.length).replace(/["']/g,'').split(/[\\/]/).filter(Boolean).pop()??'';
  return (/^[\w.@+-]{1,64}$/.test(name)&&!opaque.test(name)?`[path]/${name}`:'[path]')+tail;
 };
 return redactSecrets(value.slice(0,max*8)).replace(paths,lastSegment).replace(/[\x00-\x1f\x7f]+/g,' ').trim().slice(0,max)||undefined;
}
/** One log line: numbers, booleans and short labels under any plain field name; prose only in `error` and
 *  `detail`, redacted. Prompts, tool output and reasoning never fit the label shape and stay out. */
export function safeHealthEvent(kind:string,data:Record<string,unknown>={}) {
 const event:Record<string,unknown>={v:2,t:Date.now(),kind:kind.replace(/[^a-z0-9_.-]/gi,'_').slice(0,64)};
 let kept=0;
 for(const [k,v] of Object.entries(data)) {
  if(kept>=40||reserved.has(k)||!fieldName.test(k)||secretField.test(k))continue;
  if(typeof v==='boolean')event[k]=v;
  else if(typeof v==='number'){if(!Number.isFinite(v))continue;event[k]=Number.isInteger(v)?v:Number(v.toPrecision(6));}
  else if(typeof v!=='string')continue;
  else if(textFields.has(k)){const text=safeHealthText(v,k==='error'?300:240);if(text===undefined)continue;event[k]=text;}
  else if(slug.test(v)&&!opaque.test(v)&&redactSecrets(v)===v)event[k]=v;
  else continue;
  kept++;
 }
 // A decision's verdict: one number or label per question, so a log shows what was decided and not only that something was asked.
 if(data.answers&&typeof data.answers==='object'&&!Array.isArray(data.answers)){
  const answers:Record<string,number|string>={};
  for(const[name,value]of Object.entries(data.answers).slice(0,12)){
   if(!/^[a-z][a-zA-Z0-9_-]{0,39}$/.test(name)||secretField.test(name))continue;
   if(typeof value==='number'&&Number.isFinite(value))answers[name]=Number(value.toPrecision(3));
   else if(typeof value==='string'&&/^[a-z0-9_.:-]{1,40}$/i.test(value)&&!opaque.test(value))answers[name]=value;
  }
  if(Object.keys(answers).length)event.answers=answers;
 }
 if(kind==='ml.evidence.route'&&Array.isArray(data.reasons))event.reasons=data.reasons.filter((value):value is string=>typeof value==='string'&&/^[a-z0-9_.:-]{1,80}$/i.test(value)).slice(0,16);
 return event;
}
/** Old segments go after 45 days and near-empty ones (a start line and nothing else) after two; at most once a day. */
export async function pruneHealthLogs(directory:string,now=Date.now()):Promise<number> {
 const day=86_400_000,marker=`${directory}.pruned`;
 try{if(now-(await stat(marker)).mtimeMs<day)return 0;}catch{/* first run */}
 let removed=0;
 try{
  await writeFile(marker,'',{mode:0o600});
  for(const name of await readdir(directory)) {
   if(!name.endsWith('.jsonl.gz'))continue;
   const file=path.join(directory,name);
   try{const info=await stat(file),age=now-info.mtimeMs;if(age>45*day||(info.size<400&&age>2*day)){await unlink(file);removed++;}}catch{/* another process removed it */}
  }
 }catch{/* an unreadable log directory is reported by the writer */}
 return removed;
}
/** Concatenated gzip members: each successful flush is independently decompressible.
 * Bounded queue and per-process session segment; errors never break inference. */
export function createHealthLog(directory:string,session:string) {
 const segment=randomUUID();
 const file=path.join(directory,`${session.replace(/[^a-z0-9_-]/gi,'_').slice(0,80)||'unknown'}-${segment}.jsonl.gz`);
 let queue:string[]=[],bytes=0,total=0,dropped=0,closed=false,failures=0;
 let chain:Promise<boolean>=Promise.resolve(true);
 const flush=()=>{
  chain=chain.then(async()=>{
   if(!queue.length&&!dropped)return true;
   // Keep the batch until append succeeds. A transient disk error must not erase it.
   const count=queue.length,lost=dropped,batchBytes=bytes;
   const batch=queue.join('')+(lost?JSON.stringify(safeHealthEvent('log.loss',{dropped:lost}))+'\n':'');
   try{
    await mkdir(directory,{recursive:true,mode:0o700});
    const data=await zip(batch,{level:1});
    const handle=await open(file,'a',0o600);
    try{
     const size=(await handle.stat()).size;
     try{await handle.writeFile(data);}catch(error){await handle.truncate(size);throw error;}
    }finally{await handle.close();}
    queue.splice(0,count);bytes-=batchBytes;dropped-=lost;return true;
   }catch{failures++;return false;}
  });
  return chain;
 };
 return {file,record(kind:string,data:Record<string,unknown>={}){
  if(closed)return;
  const line=JSON.stringify(safeHealthEvent(kind,data))+'\n';
  if(bytes+line.length>128*1024||total+line.length>16*1024*1024){dropped++;return;}
  queue.push(line);bytes+=line.length;total+=line.length;
 },flush,close(){closed=true;return flush();},get dropped(){return dropped;},get pending(){return queue.length;},get failures(){return failures;}};
}
