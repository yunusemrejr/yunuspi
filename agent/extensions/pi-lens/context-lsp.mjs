/** Adapters for existing Pi Lens clients and owned deferred source mutations. */
import path from 'node:path';
import fs from 'node:fs';
let selectClients;
export function configureContextLsp(selector) {selectClients=selector;}

// Command classifiers from the lib TypeScript. This file is plain JavaScript and so loads natively and shared; a static
// import of them would have Node compile a second copy of that lib graph at every start (about 0.4 s) next to the one
// inside the checkpoints bundle. The check owner hands over its own functions; a host without it (Pi Lens alone, tests)
// imports them on the first command that needs classifying.
let checkClassifiers;
export function configureCheckClassifiers(classifiers) {checkClassifiers=classifiers;}
async function loadCheckClassifiers() {
  const [tests,ingest]=await Promise.all([import('../lib/project-tests.ts'),import('../lib/task-state/ingest.ts')]);
  return checkClassifiers={projectCheckCommand:tests.projectCheckCommand,checkInvocation:tests.checkInvocation,echoedStatusInvocation:tests.echoedStatusInvocation,isTestLikeCommand:ingest.isTestLikeCommand};
}

// The check owner awaits this before capturing source identity. Lens's own
// tool_call also uses it when hosted without the native checkpoint owner.
const mutationDrains = new WeakMap();
const mutationOwner = ctx => {
  try { return JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId()]); } catch { return undefined; }
};
export function configureDeferredMutationDrain(ctx, drain, readbackPaths) {
  if (!ctx?.sessionManager || typeof drain !== 'function') return;
  const owner=mutationOwner(ctx),current=mutationDrains.get(ctx.sessionManager);
  if (current?.owner===owner) Object.assign(current,{drain,readbackPaths});
  else mutationDrains.set(ctx.sessionManager, {owner,drain,readbackPaths});
}
function fullProseRead(event,ctx,filename) {
  if (event.input.offset !== undefined && event.input.offset !== 1) return false;
  try {
    const stat=fs.lstatSync(filename),relative=path.relative(fs.realpathSync(ctx.cwd),fs.realpathSync(filename));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size>16384 || !relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    const lines=fs.readFileSync(filename,'utf8').split('\n').length,limit=event.input.limit;
    return lines<=200 && (limit===undefined || Number.isSafeInteger(limit) && limit>=lines);
  } catch { return false; }
}
export async function flushLensBeforeVerification(event, ctx, declaredCheck = false) {
  const record = ctx?.sessionManager && mutationDrains.get(ctx.sessionManager);
  if (!record || record.owner === undefined || record.owner !== mutationOwner(ctx) || ctx.signal?.aborted) return;
  const name = event?.toolName;
  const command = event?.input?.command;
  // Every run the completion gate counts as a check, a chain included (`npm test | tail -5 && git diff`,
  // which the check owner runs under pipefail): source formatted after such a run would make it stale
  // and the same check would be asked for again.
  let check = false;
  if (['bash','bg_run'].includes(name)) {
    const {projectCheckCommand,checkInvocation,echoedStatusInvocation,isTestLikeCommand}=checkClassifiers ?? await loadCheckClassifiers();
    check = projectCheckCommand((checkInvocation(command) ?? echoedStatusInvocation(command))?.body ?? command,ctx.cwd,declaredCheck)
      || isTestLikeCommand(command) || isTestLikeCommand(`set -o pipefail; ${command}`);
  }
  try {
    let readbackPath;
    if (name==='read' && typeof event.input?.path==='string' && /\.(?:md|rst|txt)$/i.test(event.input.path)) {
      const filename=path.resolve(ctx.cwd,event.input.path);
      // This schedules owned source work, never grants a Guardian exception.
      // Its native read/edit hash equality remains authoritative afterwards.
      if ((!record.flightPaths?.has(filename) && !record.readbackPaths?.(ctx)?.includes(filename)) || !fullProseRead(event,ctx,filename)) return;
      readbackPath=filename;
    } else if (!check && !['project_tests','quality_review'].includes(name)) return;
    while (record.flight) {
      const covers=record.flightPath===undefined || record.flightPath===readbackPath;
      const result=await record.flight;
      if (result || covers) return result;
    }
    const paths=record.readbackPaths?.(ctx) ?? [];
    if (readbackPath && !paths.includes(readbackPath)) return;
    record.flightPath=readbackPath;
    record.flightPaths=new Set(readbackPath ? [readbackPath] : paths);
    const flight=Promise.resolve().then(()=>record.drain(ctx,readbackPath)).finally(()=>{if(record.flight===flight){record.flight=undefined;record.flightPaths=undefined;record.flightPath=undefined;}});
    record.flight=flight;
    return await flight;
  }
  catch { return {block:true,reason:'Pi Lens deferred source mutations could not finish before verification. Resolve the formatter/autofix failure and rerun this check/review.'}; }
}
