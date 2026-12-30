import { clamp, charEntropy, createWelford, sampleBeta, updateWelford } from './math.ts';
import type { Rng, WelfordState } from './math.ts';
export type TaskArchetype = 'code-edit'|'debug'|'search-read'|'shell-ops'|'planning'|'general';
export interface RouteCandidate { provider:string; modelId:string; baseUrl?:string; isLocal?:boolean; costUsd?:number }
export interface RouteOutcomeInput extends RouteCandidate { archetype:TaskArchetype; success:boolean; costUsd:number; latencyMs:number }
export interface RankedRoute extends RouteCandidate { utility:number; sampledQuality:number; expectedCostPer10Turns:number; pulls:number }
export interface ToolDistillInput { toolName:string; archetype:TaskArchetype; output:string | unknown[]; isError?:boolean }
export interface ToolDistillResult { output:string | unknown[]; charsSaved:number; estimatedTokensSaved:number; distilled:boolean }
export type LocalProviderMatcher = (model: { provider: string; baseUrl?: string }) => boolean;
export interface TokenEconomyOptions { isLocalProvider?: LocalProviderMatcher }
type Arm = {alpha:number;beta:number;cost:WelfordState;latency:WelfordState;isLocal:boolean;pulls:number};
type TextPart = { type: 'text'; text: string; [key: string]: unknown };
const LOCAL_PROVIDER = /^(?:lmstudio|ollama|ollama-local|llamacpp|local-.+)$/i;
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const MIN_DISTILL_CHARS = 2400;
const MIN_BUDGET = 4000;
const MAX_BUDGET = 16000;
const INITIAL_BUDGET = 8000;
const BUDGET_QUANTILE = 0.72;
const BUDGET_ERROR_NUDGE = 0.05;
const BUDGET_STEP_SCALE = (MAX_BUDGET - MIN_BUDGET) / 4;
export function classifyTaskArchetype(text:string):TaskArchetype { const t=text.toLowerCase(); if(/\b(debug|bug|error|fix|crash|failing|failure|traceback)\b/.test(t))return 'debug'; if(/\b(edit|implement|refactor|write code|modify|feature)\b/.test(t))return 'code-edit'; if(/\b(search|find|read|inspect|look up|grep)\b/.test(t))return 'search-read'; if(/\b(shell|terminal|command|install|process|directory)\b/.test(t))return 'shell-ops'; if(/\b(plan|strategy|design|roadmap)\b/.test(t))return 'planning'; return 'general'; }
export function isLocalRoute(model: { provider: string; baseUrl?: string; isLocal?: boolean }, isLocalProvider?: LocalProviderMatcher): boolean;
export function isLocalRoute(provider: string, costUsd?: number, isLocal?: boolean, isLocalProvider?: LocalProviderMatcher): boolean;
export function isLocalRoute(
  providerOrModel: string | { provider: string; baseUrl?: string; isLocal?: boolean },
  costUsdOrMatcher?: number | LocalProviderMatcher,
  isLocal?: boolean,
  isLocalProvider?: LocalProviderMatcher,
): boolean {
  const model = typeof providerOrModel === 'string'
    ? {
        provider: providerOrModel,
        ...(typeof costUsdOrMatcher === 'number' ? { costUsd: costUsdOrMatcher } : {}),
        ...(isLocal !== undefined ? { isLocal } : {}),
      }
    : providerOrModel;
  if (model.isLocal === true) return true;
  const matcher = typeof costUsdOrMatcher === 'function' ? costUsdOrMatcher : isLocalProvider;
  if (matcher) {
    try {
      if (matcher(model)) return true;
    } catch {
      // Fall back to the built-in provider-name rules.
    }
  }
  return LOCAL_PROVIDER.test(model.provider.trim());
}
const signal = /\b(?:error|exception|fail(?:ed|ure)?|assert(?:ion)?|traceback|fatal|panic)\b|^\s*at\s+\S+|^\s*File ".+", line \d+|^(?:diff --git|--- |\+\+\+ |@@ )|(?:^|\s|[(/])[^\s:]+:\d+(?::\d+)?(?:\b|:)/i;
function isTextPart(part: unknown): part is TextPart {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
  const p = part as Record<string, unknown>;
  return p.type === 'text' && typeof p.text === 'string';
}
function cleanOutput(text: string): string {
  const normalized = text.replace(ANSI_ESCAPE, '').replace(/\r\n/g, '\n');
  return normalized.split('\n').map(line => {
    const parts = line.split('\r');
    return parts.length === 1 ? line : [...parts.slice(0, -1).filter(part => signal.test(part)), parts.at(-1)!].join('\n');
  }).join('\n');
}
export class TokenEconomyModel {
  private arms=new Map<string,Arm>(); private budgets=new Map<string,number>(); private budgetSteps=new Map<string,number>();
  private charsSaved=0; private estimatedTokensSaved=0; private distillations=0; private totalDecisions=0;
  isLocalProvider?: LocalProviderMatcher;
  constructor(options: TokenEconomyOptions | LocalProviderMatcher = {}) {
    this.isLocalProvider = typeof options === 'function' ? options : options && typeof options === 'object' ? options.isLocalProvider : undefined;
  }
  classifyTaskArchetype(text:string){return classifyTaskArchetype(text);}
  private key(c:RouteCandidate,a:TaskArchetype){return JSON.stringify([c.provider,c.modelId,a]);}
  private isLocalCandidate(c:RouteCandidate,isLocalProvider?:LocalProviderMatcher):boolean { return isLocalRoute(c,isLocalProvider??this.isLocalProvider); }
  observeRouteOutcome(obs:RouteOutcomeInput,isLocalProvider?:LocalProviderMatcher):void { if(!obs.provider||!obs.modelId||!Number.isFinite(obs.costUsd)||obs.costUsd<0||!Number.isFinite(obs.latencyMs)||obs.latencyMs<0)return; const key=this.key(obs,obs.archetype); let arm=this.arms.get(key); if(!arm){if(this.arms.size>=128)this.arms.delete(this.arms.keys().next().value!);arm={alpha:1,beta:1,cost:createWelford(),latency:createWelford(),isLocal:this.isLocalCandidate(obs,isLocalProvider),pulls:0};} else this.arms.delete(key); arm.alpha=1+(arm.alpha-1)*0.99+(obs.success?1:0);arm.beta=1+(arm.beta-1)*0.99+(obs.success?0:1);arm.isLocal=this.isLocalCandidate(obs,isLocalProvider);updateWelford(arm.cost,arm.isLocal?0:obs.costUsd);updateWelford(arm.latency,obs.latencyMs);arm.pulls++;this.arms.set(key,arm); }
  rankRoutes(candidates:RouteCandidate[],archetype:TaskArchetype,opts:{costWeight?:number;rng?:Rng;isLocalProvider?:LocalProviderMatcher}={}):RankedRoute[] { this.totalDecisions++; const rng=opts.rng??Math.random; const weight=Number.isFinite(opts.costWeight)?Math.max(0,opts.costWeight!):1; return candidates.map(c=>{const key=this.key(c,archetype);const arm=this.arms.get(key);if(arm){this.arms.delete(key);this.arms.set(key,arm);}const q=sampleBeta(arm?.alpha??1,arm?.beta??1,rng);const cost=this.isLocalCandidate(c,opts.isLocalProvider)||arm?.isLocal?0:10*(arm?.cost.mean??Math.max(0,c.costUsd??0));return {...c,utility:q/(1+weight*cost),sampledQuality:q,expectedCostPer10Turns:cost,pulls:arm?.pulls??0};}).sort((a,b)=>b.utility-a.utility); }
  private updateBudget(key:string,cleanedLength:number,isError:boolean):number {
    const updates=(this.budgetSteps.get(key)??0)+1;
    if(!this.budgets.has(key)&&this.budgets.size>=128){const oldest=this.budgets.keys().next().value;if(oldest!==undefined){this.budgets.delete(oldest);this.budgetSteps.delete(oldest);}}
    const current=this.budgets.get(key)??INITIAL_BUDGET;
    // Robbins-Monro for P(cleaned length <= budget) = 0.72 with a_n = scale / n and an error bias.
    const step=BUDGET_STEP_SCALE/updates;
    const drift=(cleanedLength>current?1:0)-(1-BUDGET_QUANTILE);
    const budget=clamp(current+step*(drift+(isError?BUDGET_ERROR_NUDGE:0)),MIN_BUDGET,MAX_BUDGET);
    this.budgets.set(key,budget);
    this.budgetSteps.set(key,updates);
    return budget;
  }
  observeToolError(toolName:string,archetype:TaskArchetype,output:string | unknown[]):void {
    const key=JSON.stringify([toolName,archetype]);
    let cleanedLength=0;
    if(typeof output==='string')cleanedLength=cleanOutput(output).length;
    else if(Array.isArray(output))cleanedLength=output.reduce<number>((n,p)=>n+(isTextPart(p)?cleanOutput(p.text).length:0),0);
    this.updateBudget(key,cleanedLength,true);
  }
  private distillText(original:string,budget:number):{output:string;saved:number} {
    const cleaned=cleanOutput(original);
    const raw=cleaned.split('\n');
    const lines:string[]=[];
    for(let i=0;i<raw.length;){let j=i+1;while(j<raw.length&&raw[j]===raw[i]&&!signal.test(raw[i]))j++; lines.push(raw[i]); if(j-i>1)lines.push(`[x${j-i} repeated]`);i=j;}
    const keep=new Set<number>();
    for(let i=0;i<lines.length;i++)if(i<5||i>=lines.length-5||signal.test(lines[i]))keep.add(i);
    let used=[...keep].reduce((n,i)=>n+lines[i].length+1,0);
    const ranked=lines.map((line,i)=>({i,score:charEntropy(line)/7+Math.min(1,(line.match(/[{}()[\]:=\/]/g)?.length??0)/Math.max(1,line.length)*5)})).filter(x=>!keep.has(x.i)).sort((a,b)=>b.score-a.score);
    for(const item of ranked)if(used+lines[item.i].length+1<=budget){keep.add(item.i);used+=lines[item.i].length+1;}
    const omitted=lines.length-keep.size;
    let result=lines.filter((_,i)=>keep.has(i)).join('\n');
    const preliminary=original.length-result.length;
    const marker=`[ML-TokenEconomy: distilled ${omitted} lines / ${Math.max(0,preliminary)} chars, saved ~${Math.max(0,Math.floor(preliminary/4))} tokens]`;
    if(omitted>0||result!==original)result+=`\n${marker}`;
    const saved=original.length-result.length;
    return saved>0?{output:result,saved}:{output:original,saved:0};
  }
  distillToolOutput(input:ToolDistillInput):ToolDistillResult {
    this.totalDecisions++;
    const unchanged=():ToolDistillResult=>({output:input.output,charsSaved:0,estimatedTokensSaved:0,distilled:false});
    const originalOutput=input.output;
    const key=JSON.stringify([input.toolName,input.archetype]);
    if(Array.isArray(originalOutput)){
      const totalOriginal=originalOutput.reduce<number>((n,p)=>n+(isTextPart(p)?p.text.length:0),0);
      if(totalOriginal<MIN_DISTILL_CHARS)return unchanged();
      const totalCleaned=originalOutput.reduce<number>((n,p)=>n+(isTextPart(p)?cleanOutput(p.text).length:0),0);
      const budget=this.updateBudget(key,totalCleaned,input.isError===true);
      let saved=0;
      const output=originalOutput.map(part=>{
        if(!isTextPart(part))return part;
        const share=Math.max(512,Math.round(budget*(part.text.length/Math.max(1,totalOriginal))));
        const res=this.distillText(part.text,share);
        saved+=res.saved;
        return res.saved>0?{...part,text:res.output}:part;
      });
      if(saved<=0)return unchanged();
      const tokens=Math.floor(saved/4);
      this.charsSaved+=saved;this.estimatedTokensSaved+=tokens;this.distillations++;
      return {output,charsSaved:saved,estimatedTokensSaved:tokens,distilled:true};
    }
    if(typeof originalOutput!=='string'||originalOutput.length<MIN_DISTILL_CHARS)return unchanged();
    const cleaned=cleanOutput(originalOutput);
    const budget=this.updateBudget(key,cleaned.length,input.isError===true);
    const res=this.distillText(originalOutput,budget);
    if(res.saved<=0)return unchanged();
    const tokens=Math.floor(res.saved/4);
    this.charsSaved+=res.saved;this.estimatedTokensSaved+=tokens;this.distillations++;
    return {output:res.output,charsSaved:res.saved,estimatedTokensSaved:tokens,distilled:true};
  }
  getStats(){return {charsSaved:this.charsSaved,estimatedTokensSaved:this.estimatedTokensSaved,distillations:this.distillations,totalDecisions:this.totalDecisions,arms:this.arms.size};}
  serialize(){return {arms:[...this.arms],budgets:[...this.budgets],budgetSteps:[...this.budgetSteps],charsSaved:this.charsSaved,estimatedTokensSaved:this.estimatedTokensSaved,distillations:this.distillations,totalDecisions:this.totalDecisions};}
  deserialize(data:unknown):boolean { if(!data||typeof data!=='object')return false;const d=data as Record<string,unknown>;if(!Array.isArray(d.arms)||!Array.isArray(d.budgets))return false;this.arms.clear();for(const row of d.arms.slice(-128)){if(!Array.isArray(row)||typeof row[0]!=='string'||!row[1]||typeof row[1]!=='object')continue;const a=row[1] as Arm;const valid=(w:WelfordState)=>w&&Number.isFinite(w.n)&&w.n>=0&&Number.isFinite(w.mean)&&Number.isFinite(w.m2)&&w.m2>=0;if(Number.isFinite(a.alpha)&&a.alpha>0&&Number.isFinite(a.beta)&&a.beta>0&&Number.isFinite(a.pulls)&&a.pulls>=0&&valid(a.cost)&&valid(a.latency))this.arms.set(row[0],{alpha:a.alpha,beta:a.beta,pulls:Math.floor(a.pulls),isLocal:a.isLocal===true,cost:{...a.cost},latency:{...a.latency}});}this.budgets.clear();for(const row of d.budgets.slice(-128))if(Array.isArray(row)&&typeof row[0]==='string'&&typeof row[1]==='number'&&Number.isFinite(row[1]))this.budgets.set(row[0],clamp(row[1],MIN_BUDGET,MAX_BUDGET));this.budgetSteps.clear();if(Array.isArray(d.budgetSteps))for(const row of d.budgetSteps.slice(-128))if(Array.isArray(row)&&typeof row[0]==='string'&&typeof row[1]==='number'&&Number.isFinite(row[1])&&row[1]>=0)this.budgetSteps.set(row[0],Math.floor(row[1]));for(const k of ['charsSaved','estimatedTokensSaved','distillations','totalDecisions'] as const)if(typeof d[k]==='number'&&Number.isFinite(d[k])&&(d[k] as number)>=0)this[k]=d[k] as number; return true; }
  reset():void {this.arms.clear();this.budgets.clear();this.budgetSteps.clear();this.charsSaved=this.estimatedTokensSaved=this.distillations=this.totalDecisions=0;}
}
