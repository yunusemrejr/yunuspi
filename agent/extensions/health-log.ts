import { sessionObservability } from './lib/session-observability.ts';
import {registerSessionTelemetry} from './lib/session-telemetry.ts';
import {failureKind,isContextOverflow} from '@yunuspi/ai';
import {getAgentDir,guardianOwnerForSession,relayIntelligenceUsageFromChild} from '@yunuspi/coding-agent';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createHealthLog,HEALTH_SINK,pruneHealthLogs} from './lib/health-log.ts';
import {sharedCapabilityHealth} from './lib/capability-health.ts';
import {createActivityIndicators,describeIntelligenceActivity,skillNameFromPath} from './lib/activity-indicators.ts';
import {createHelperUsageLedger,HELPER_USAGE_ENTRY,HELPER_USAGE_VIEW} from './lib/helper-usage.ts';
import {createSnapshotWriter} from './lib/snapshot-writer.ts';
import {messageText,renderHarnessNotice} from './lib/harness-notice.ts';
const childRelayNames:Record<string,'JEV'|'Needle3'|'FuzzyML'|'Kompress'|'retrieval'|'Neural ranker'|'Intent classifier'|'WASM source check'|'Deterministic selection'>={
 'JEV':'JEV','Needle3':'Needle3','Fuzzy matching':'FuzzyML','Kompress':'Kompress',
 'Retrieval intelligence':'retrieval','Neural ranker':'Neural ranker','Intent classifier':'Intent classifier','WASM source check':'WASM source check','Deterministic selection':'Deterministic selection',
};
const CALL_TTL_MS = 30 * 60 * 1000;
const nonNegMs = (ms: number | undefined): number | undefined => (ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined);
const classifyFailureOrigin = (message: any): string => {
 if (message?.stopReason === 'aborted') return 'aborted';
 if (isContextOverflow(message)) return 'context-overflow';
 const kind = failureKind(message);
 switch (kind) {
  case 'rate-limit': return 'rate-limit';
  case 'payment': return 'billing';
  case 'credentials': return 'auth';
  case 'model-unavailable': return 'model-unavailable';
  case 'connection': return 'network';
  case 'server': return 'provider';
  default: return 'unknown';
 }
};
const contentChars=(content:unknown):number=>typeof content==='string'?content.length:Array.isArray(content)?content.reduce((sum:number,part:any)=>sum+(typeof part?.text==='string'?part.text.length:0),0):0;
const contentHead=(content:unknown):string|undefined=>{const text=typeof content==='string'?content:Array.isArray(content)?content.find((part:any)=>typeof part?.text==='string')?.text:undefined;return typeof text==='string'?text.slice(0,2400):undefined;};
const argumentChars=(input:unknown):number|undefined=>{try{return JSON.stringify(input)?.length;}catch{return undefined;}};
const modelFacts=(model:any)=>({provider:model?.provider,model:model?.id});
/** A log line must never fail the session: a host that is not ready to answer yet leaves the level out. */
const thinkingLevel=(pi:any):string|undefined=>{try{return pi.getThinkingLevel?.();}catch{return undefined;}};

export default function healthLog(pi:any) {
 registerSessionTelemetry(pi);
 // Guardian speaks rarely; when it does the user sees what it told the agent and why.
 if(process.env.PI_SUBAGENT_CHILD!=='1')pi.registerMessageRenderer?.('guardian_intervention',(message:any,options:any,theme:any)=>{
  const detail=message.details??{},kind=String(detail.kind??'guardian check').replaceAll('-',' ');
  const score=typeof detail.confidenceScore==='number'&&Number.isFinite(detail.confidenceScore)?` · WASM score ${(detail.confidenceScore>1?detail.confidenceScore/10000:detail.confidenceScore).toFixed(2)}`:'';
  const evidence=Array.isArray(detail.evidence)?`${detail.evidence.length} evidence item${detail.evidence.length===1?'':'s'}`:'';
  return renderHarnessNotice({icon:'⛨',tone:'warning',title:`Guardian · ${kind}`,summary:`guidance sent to the agent${score}${evidence?` · ${evidence}`:''}`,body:messageText(message),detail:detail.target?.kind==='subagent'?`From subagent ${detail.target.agentId ?? ''} (run ${detail.target.runId ?? '?'})`:undefined},options,theme);
 });
 let pulseUi:any;
 const activity=createActivityIndicators((message,options)=>pi.sendMessage(message,options),{set:text=>{try{pulseUi?.setStatus?.('02-harness-pulse',text);}catch{/* the UI can close before a late helper event */}},available:()=>typeof pulseUi?.setStatus==='function'});
 let log:ReturnType<typeof createHealthLog>|undefined;
 let timer:ReturnType<typeof setInterval>|undefined;
 const calls=new Map<string,{at:number;tool?:string}>();
 let activeSessionId:string|undefined;
 let activeSessionOwner:object|undefined;
 let helperUsage:ReturnType<typeof createHelperUsageLedger>|undefined,helperView:any;
 // Each ledger is a new segment, so its first snapshot always differs from the last one written; only a timestamp tick is skipped.
 const usageSnapshots=createSnapshotWriter(HELPER_USAGE_ENTRY,['updatedAt','at']);
 let epoch=0, sink:typeof emit|undefined;
 let turnAt:number|undefined,streamAt:number|undefined;
 let turnActive=false,dirty=false,helperDirty=false;
 const flushHelperUsage=()=>{helperDirty=false;try{helperUsage?.flush(data=>usageSnapshots.write(pi,data));}catch{helperDirty=true;/* Keep the ledger dirty for retry; diagnostics never interrupt lifecycle cleanup. */}};
 const childPending=new Map<string,Parameters<typeof relayIntelligenceUsageFromChild>[0]>();
 let childFlushPending=false;
 const relayChildUse=(kind:string,data:Record<string,unknown>)=>{
  if(process.env.PI_SUBAGENT_CHILD!=='1'||!activeSessionId)return;
  const activity=describeIntelligenceActivity(kind,data),name=activity?childRelayNames[activity.label]:undefined;
  if(!name)return;
  const ownerId=guardianOwnerForSession(activeSessionId,activeSessionOwner);
  if(!ownerId)return;
  const stage=kind==='ml.evidence.returned'?'returned':kind==='ml.evidence.delivered'?'delivered':data.cached===true?'cached':activity!.status!=='ok'?'skipped':kind==='ml.needle.call'||kind==='ml.jev.used'||kind==='ml.mini.select'||kind==='ml.wasm.completed'?'result':'applied';
  const source=name==='JEV'?'remote':name==='Needle3'||name==='WASM source check'?'wasm':'local';
  const key=[name,stage,source].join(':');
  const pending=childPending.get(key);
  if(pending){pending.count=(pending.count??0)+1;if(activity!.ms!==undefined)pending.durationMs=(pending.durationMs??0)+activity!.ms;if(typeof data.savedChars==='number'&&Number.isFinite(data.savedChars)&&data.savedChars>=0)pending.savedChars=(pending.savedChars??0)+data.savedChars;}
  else if(childPending.size<64)childPending.set(key,{name,sessionId:activeSessionId,ownerId,stage,source,count:1,durationMs:activity!.ms,savedChars:typeof data.savedChars==='number'?data.savedChars:undefined});
  if(childFlushPending)return;
  childFlushPending=true;
  const generation=epoch;
  queueMicrotask(()=>{
   if(generation!==epoch)return;
   childFlushPending=false;
   const entries=[...childPending.values()];childPending.clear();
   for(const entry of entries)try{relayIntelligenceUsageFromChild(entry);}catch{/* display-only diagnostics never interrupt helpers */}
  });
 };
 const emit=(kind:string,data:Record<string,unknown>={})=>{dirty=true;helperDirty=true;helperUsage?.note(kind,data);log?.record(kind,data);activity.note(kind,data);relayChildUse(kind,data);};
 let warn:((message:string)=>void)|undefined;
 let writeWarning=false;
 const flush=async(closing=false)=>{
  const current=log;
  if(!current)return;
  dirty=false;
  if(!(await (closing?current.close():current.flush()))&&current===log){
   dirty=true;
   if(!writeWarning){
    writeWarning=true;
    try{warn?.(closing?'Health log could not be saved before closing; buffered diagnostics may be unavailable.':'Health log could not be written; recent events remain buffered and will be retried.');}catch{/* diagnostics must not interrupt the session */}
   }
  }
 };
 const start=async(_:unknown,ctx:any)=>{
  const generation=++epoch;
  if(timer)clearInterval(timer);
  await flush(true);
  if(generation!==epoch)return;
  calls.clear();activity.reset();childPending.clear();childFlushPending=false;
  const child=process.env.PI_SUBAGENT_CHILD==='1';
  const id=ctx.sessionManager?.getSessionId?.();
  activeSessionId=typeof id==='string'?id:undefined;
  activeSessionOwner=ctx.sessionManager;
  helperUsage=createHelperUsageLedger();
  sessionObservability()[HELPER_USAGE_VIEW]=helperView=(sessionId:string)=>sessionId===activeSessionId?helperUsage?.snapshot():undefined;
  warn=message=>ctx.ui?.notify?.(message,'warning');writeWarning=false;
  pulseUi=process.env.PI_SUBAGENT_CHILD==='1'||ctx.hasUI===false?undefined:ctx.ui;
  const directory=path.join(getAgentDir(),'logs/health');
  log=createHealthLog(directory,activeSessionId??'unknown');
  if(!child)void pruneHealthLogs(directory);
  sink=(kind,data={})=>{if(generation===epoch)emit(kind,data);};
  sessionObservability()[HEALTH_SINK]=sink;
  // Background reviewers can finish after agent_end; persist dirty accounting
  // on the existing health cadence without depending on another model turn.
  turnAt=streamAt=undefined;turnActive=false;dirty=false;helperDirty=false;
  emit('session.start',{pid:process.pid,child,mode:ctx.mode,core:process.env.YUNUSPI_CORE_KIND??'js',node:process.versions.node,platform:`${process.platform}-${process.arch}`,...modelFacts(ctx.model),thinking:thinkingLevel(pi)});
  let tick=0,last=Date.now(),sampledRss=0;
  timer=setInterval(()=>{
   if(generation!==epoch)return;
   // A late timer is a blocked event loop; memory is sampled each minute and logged when it moved.
   const now=Date.now(),lagMs=now-last-5000;last=now;
   const rssMb=Math.round(process.memoryUsage.rss()/1048576);
   if(lagMs>=500||(++tick%12===0&&Math.abs(rssMb-sampledRss)>=Math.max(32,sampledRss*0.1))){sampledRss=rssMb;emit('proc',{rssMb,heapMb:Math.round(process.memoryUsage().heapUsed/1048576),...(lagMs>=500?{lagMs}:{})});}
   if(!turnActive&&!dirty&&!helperDirty)return;
   flushHelperUsage();void flush();
  },5000);timer.unref();
 };
 pi.on('session_start',start);
 for(const hook of ['agent_start','agent_end','turn_start','turn_end'])pi.on(hook,()=>{emit('hook',{hook});if(hook==='agent_start'||hook==='turn_start')turnActive=true;if(hook==='turn_start'){turnAt=Date.now();streamAt=undefined;}if(hook==='agent_end'){turnActive=false;void flush();}if(hook==='agent_end'||hook==='turn_end')flushHelperUsage();});
 pi.on('model_select',(e:any)=>emit('model.change',{...modelFacts(e.model),source:e.source}));
 pi.on('thinking_level_select',(e:any)=>emit('thinking.change',{from:e.previousLevel,to:e.level,automatic:e.automatic===true}));
 pi.on('session_compact',(e:any)=>emit('compaction',{reason:e.reason,tokensBefore:e.compactionEntry?.tokensBefore,fromExtension:e.fromExtension===true}));
 pi.on('message_start',(e:any)=>{if(e.message?.role==='assistant')streamAt=Date.now();});
 pi.on('session_before_switch',flushHelperUsage);pi.on('session_before_compact',flushHelperUsage);
 pi.on('tool_call',(e:any)=>{
  const now=Date.now();
  for(const [id,entry] of calls){if(now-entry.at>CALL_TTL_MS)calls.delete(id);}
  if(calls.size>=1024){const oldest=calls.keys().next().value;if(oldest!==undefined)calls.delete(oldest);}
  calls.set(e.toolCallId,{at:now,tool:typeof e.toolName==='string'&&e.toolName?e.toolName:undefined});
  emit('tool.call',{tool:e.toolName,chars:argumentChars(e.input)});
 });
 pi.on('tool_result',(e:any)=>{
  const call=calls.get(e.toolCallId);calls.delete(e.toolCallId);
  const toolName=(typeof e.toolName==='string'&&e.toolName)?e.toolName:call?.tool;
  emit('tool.result',{tool:toolName,isError:!!e.isError,durationMs:call===undefined?undefined:nonNegMs(Date.now()-call.at),chars:contentChars(e.content),...(e.isError?{error:contentHead(e.content)}:{})});
  // Shadow capability health: observations accumulate for audits; nothing gates yet.
  if(toolName)sharedCapabilityHealth().observe(`tool:${toolName}`,{ok:e.isError!==true});
  if(toolName==='read'&&typeof e.input?.path==='string'&&/SKILL\.md$/.test(e.input.path)){const skill=skillNameFromPath(e.input.path)??createHash('sha256').update(e.input.path).digest('hex').slice(0,16),partial=!!e.input.limit||e.input.offset>1||!!e.details?.truncation?.truncated;emit('skill.read',{skill,isError:!!e.isError,partial});sharedCapabilityHealth().observe(`skill:${skill}`,{ok:e.isError!==true,useful:e.isError!==true&&!partial});}
  if(toolName==='subagent')emit('subagent.result',{isError:!!e.isError,count:e.details?.results?.length??0});
 });
 pi.on('message_end',(e:any)=>{
  const message=e.message,now=Date.now();
  if(message?.role==='assistant'){
   const usage=message.usage??{},cost=usage.cost??{};
   const failed=message.stopReason==='error'||message.stopReason==='aborted'||Boolean(message.errorMessage);
   emit('inference.end',{outcome:message.stopReason,provider:message.provider,model:message.model,inputTokens:usage.input,outputTokens:usage.output,cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite,
    costUsd:cost.total,costSource:cost.source,costComplete:cost.complete,
    // waitMs: request accepted to first stream event (hooks, queueing, provider latency); durationMs: the stream itself.
    waitMs:turnAt!==undefined&&streamAt!==undefined?nonNegMs(streamAt-turnAt):undefined,durationMs:streamAt!==undefined?nonNegMs(now-streamAt):undefined,
    ...(failed?{failureOrigin:classifyFailureOrigin(message)}:{}),
    ...(message.stopReason==='error'||message.errorMessage?{error:String(message.errorMessage??'')}:{})});
   streamAt=undefined;turnAt=now;
  }else if(message?.role==='user')emit('user.message',{chars:contentChars(message.content)});
  // What the harness itself put into the conversation: the kind and size, never the text.
  else if(message?.role==='custom')emit('notice',{type:message.customType,chars:contentChars(message.content),shown:message.display!==false});
 });
 pi.on('session_shutdown',async()=>{
  if(timer)clearInterval(timer);
  try{emit('session.end');flushHelperUsage();}finally{
   epoch++;childPending.clear();childFlushPending=false;activity.dispose();
   if(sessionObservability()[HEALTH_SINK]===sink)delete sessionObservability()[HEALTH_SINK];
   if(sessionObservability()[HELPER_USAGE_VIEW]===helperView)delete sessionObservability()[HELPER_USAGE_VIEW];
   helperUsage=undefined;
   await flush(true);
  }
 });
}
