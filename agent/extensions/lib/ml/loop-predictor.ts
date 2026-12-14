import { clamp, fnv1aHex, shannonEntropy, tokenize } from './math.ts';
export interface ToolStepInput { toolName: unknown; target?: unknown; path?: unknown; command?: unknown; outcome?: 'ok' | 'err'; isError?: boolean; error?: unknown; errorMessage?: unknown }
export type LoopPattern = 'none' | 'repeat' | 'oscillation' | 'cycle' | 'error_streak' | 'entropy_collapse';
export interface LoopPrediction { loopProbability: number; pattern: LoopPattern; consecutiveFailures: number; retryFailProb: number; shouldIntervene: boolean; hint: string | null }
type Entry = { key: string; family: string; error: string; failed: boolean };
type Posterior = { alpha: number; beta: number };
const coerceText = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(item => (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') ? String(item) : '').filter(Boolean).join(' ');
  if (v && typeof v === 'object') { try { return JSON.stringify(v); } catch { return ''; } }
  return v === undefined || v === null ? '' : String(v);
};
const norm = (s: unknown) => coerceText(s).toLowerCase().replace(/\\/g, '/').replace(/\s+/g, ' ').trim();
const signature = (s: unknown) => norm(s).replace(/0x[0-9a-f]+|\b\d+\b/g, '#').slice(0, 500);
function similarity(a: string,b: string): number { const x = new Set(tokenize(a)), y = new Set(tokenize(b)); if (!x.size || !y.size) return 0; let n=0; for (const t of x) if (y.has(t)) n++; return n/(x.size+y.size-n); }
export class LoopPredictorModel {
  private window: Entry[] = []; private transitions = new Map<string, Map<string, number>>(); private posterior = new Map<string, Posterior>();
  private streak = 0; private streakFamily = ''; private cooldown = 0; private pending: {family:string; streak:number} | null = null;
  private loopsDetected = 0; private successfulPivots = 0; private estimatedTokensSaved = 0; private totalDecisions = 0;
  recordToolStep(step: ToolStepInput): LoopPrediction {
    this.totalDecisions++;
    const family = norm(step?.toolName) || 'unknown';
    const rawTarget = step?.target ?? step?.path ?? coerceText(step?.command).split(/\s+/).slice(0, 3).join(' ');
    const target = norm(rawTarget);
    const failed = step?.isError === true || step?.outcome === 'err';
    const error = signature(step?.error ?? step?.errorMessage);
    const key = fnv1aHex(`${family}:${target}:${failed ? 'err':'ok'}`);
    if (this.streak && this.streakFamily) { const pk = `${this.streakFamily}:${Math.min(4,this.streak)}`; const p = this.posterior.get(pk) ?? {alpha:1,beta:1}; p.alpha = 1+(p.alpha-1)*0.99; p.beta = 1+(p.beta-1)*0.99; if (failed && family === this.streakFamily) p.alpha++; else p.beta++; this.posterior.set(pk,p); }
    this.streak = failed ? (family === this.streakFamily ? this.streak+1 : 1) : 0; this.streakFamily = failed ? family : '';
    for (let order=1;order<=3;order++) if (this.window.length >= order) { const state = `${order}:`+this.window.slice(-order).map(x=>x.key).join(','); let next=this.transitions.get(state); if (!next) { if (this.transitions.size>=128) this.transitions.delete(this.transitions.keys().next().value!); next=new Map(); this.transitions.set(state,next); } next.set(key,(next.get(key)??0)+1); if (next.size>24) next.delete(next.keys().next().value!); }
    this.window.push({key,family,error,failed}); if (this.window.length>24) this.window.shift();
    const keys=this.window.map(e=>e.key); let pattern:LoopPattern='none'; let cycleProbability=0;
    for (let period=1;period<=3;period++) { const need=period===1?3:period*2; if (keys.length>=need && keys.slice(-need).every((k,i,a)=>i<period || k===a[i-period])) { pattern=period===1?'repeat':period===2?'oscillation':'cycle'; cycleProbability=period===1?0.94:0.88; break; } }
    let revisit=0; for(let order=1;order<=3;order++) if(keys.length>=order) { const state=`${order}:`+keys.slice(-order).join(','); const next=this.transitions.get(state); if(next) { let total=0, recurrent=0; for(const [k,v] of next){ total+=v; if(keys.slice(-6).includes(k)) recurrent+=v; } revisit=Math.max(revisit,recurrent/total); } }
    const p=this.posterior.get(`${family}:${Math.min(4,Math.max(1,this.streak))}`) ?? {alpha:1,beta:1}; const retryFailProb=p.alpha/(p.alpha+p.beta);
    if (pattern==='none' && this.streak>=3) pattern='error_streak';
    const errors=this.window.filter(x=>x.error).slice(-4); let similar=false; for(let i=1;i<errors.length;i++) if(similarity(errors[i-1].error,errors[i].error)>=0.65) similar=true;
    const entropy=keys.length>1 ? shannonEntropy(keys)/Math.log2(keys.length) : 1;
    if (pattern==='none' && keys.length>=4 && entropy<0.45 && similar) pattern='entropy_collapse';
    const probability=clamp(Math.max(cycleProbability, pattern==='error_streak' ? 0.65+0.25*retryFailProb : 0, pattern==='entropy_collapse' ? 0.8 : 0, keys.length>=4 ? revisit*0.45 : 0),0,1);
    const eligible=pattern!=='none' && probability>=0.7; const shouldIntervene=eligible && this.cooldown===0; let hint:string|null=null;
    if (shouldIntervene) { hint=`${pattern.replace(/_/g,' ')} in ${family}: change strategy and inspect the cause before retrying.`.slice(0,200); this.cooldown=2; this.loopsDetected++; this.pending={family,streak:Math.max(1,this.streak)}; } else if(this.cooldown>0) this.cooldown--;
    return {loopProbability:probability,pattern,consecutiveFailures:this.streak,retryFailProb,shouldIntervene,hint};
  }
  observeRecovery(succeeded:boolean):void { if(!this.pending)return; const key=`${this.pending.family}:${Math.min(4,this.pending.streak)}`; const p=this.posterior.get(key)??{alpha:1,beta:1}; p.alpha=1+(p.alpha-1)*0.99; p.beta=1+(p.beta-1)*0.99; if(succeeded) {p.beta++;this.successfulPivots++;this.estimatedTokensSaved+=500;} else p.alpha++; this.posterior.set(key,p); this.pending=null; }
  resetSession():void {this.window=[];this.transitions.clear();this.streak=0;this.streakFamily='';this.cooldown=0;this.pending=null;}
  getStats(){return {totalDecisions:this.totalDecisions,loopsDetected:this.loopsDetected,successfulPivots:this.successfulPivots,estimatedTokensSaved:this.estimatedTokensSaved,windowSize:this.window.length,transitionStates:this.transitions.size};}
  serialize(){return {posterior:[...this.posterior],totalDecisions:this.totalDecisions,loopsDetected:this.loopsDetected,successfulPivots:this.successfulPivots,estimatedTokensSaved:this.estimatedTokensSaved};}
  deserialize(data:unknown):boolean {if(!data || typeof data!=='object')return false; const d=data as Record<string,unknown>; if(!Array.isArray(d.posterior))return false; const p=new Map<string,Posterior>(); for(const item of d.posterior.slice(0,512)) {if(!Array.isArray(item)||typeof item[0]!=='string'||!item[1]||typeof item[1]!=='object')continue; const x=item[1] as Posterior; if(Number.isFinite(x.alpha)&&x.alpha>0&&Number.isFinite(x.beta)&&x.beta>0)p.set(item[0],{alpha:x.alpha,beta:x.beta});} this.posterior=p; for(const k of ['totalDecisions','loopsDetected','successfulPivots','estimatedTokensSaved'] as const) if(typeof d[k]==='number'&&Number.isFinite(d[k])&&(d[k] as number)>=0)this[k]=d[k] as number; this.resetSession(); return true;}
  reset():void {this.posterior.clear();this.totalDecisions=this.loopsDetected=this.successfulPivots=this.estimatedTokensSaved=0;this.resetSession();}
}
