import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agent = [path.join(root, "agent"), path.resolve(root, "..")].find((p) =>
 fs.existsSync(path.join(p, "extensions/lib/quality-review.ts")),
);
// Schema construction is not under test; the installed harness uses TypeBox.
// The release's dependency-free fixtures exercise actual lifecycle/IO owners.
const schema =
 "data:text/javascript," +
 encodeURIComponent(
  "export const Type=new Proxy({}, {get:(_t,name)=>(...args)=>({name,args})});",
 );
register(
 "data:text/javascript," +
  encodeURIComponent(
   `export function resolve(n,c,next){return n==='typebox'?{url:${JSON.stringify(schema)},shortCircuit:true}:next(n,c);}`,
  ),
 import.meta.url,
);
const {
 createQualityReviewLifecycle,
 reviewAspects,
 parseReviewReport,
 REVIEW_LIMITS,
 settleSharedQualityReview,
 validReviewEvidence,
} = await import(
 pathToFileURL(path.join(agent, "extensions/lib/quality-review.ts"))
);
const { sharedTasteLedger, resetSharedTasteLedger } = await import(pathToFileURL(path.join(agent, "extensions/lib/taste-ledger.ts")));
const { projectTestFacts, isProjectReviewSource } = await import(
 pathToFileURL(path.join(agent, "scripts/workspace-facts.mjs"))
);
const { registerContinuationSource, collectVerificationReceipts, CONTINUATION_SOURCES } = await import(pathToFileURL(path.join(agent, "extensions/lib/continuation-notice.ts")));
// Most cases here exercise the automatic-review machinery itself, which the
// lean harness keeps opt-in; the lean-default cases below opt back out.
process.env.PI_LEAN_GATES ??= "on";
const { classifyExecution, registerAdaptiveExecution } = await import(pathToFileURL(path.join(agent, 'extensions/lib/adaptive-execution.ts')));
const storePath = path.join(
 agent,
 "extensions/lib/project-intelligence/store.mjs",
);
const openStore = fs.existsSync(storePath)
 ? (await import(pathToFileURL(storePath))).openStore
 : undefined;
const pass = (aspect) => ({
 aspect,
 ok: true,
 text: JSON.stringify({
  outcome: "pass",
  evidence: [
   "src/value.js:1 preserves zero and negative inputs; source and focused tests checked.",
  ],
  findings: [],
  gap: "",
 }),
});
// A reviewer that found a blocker: the review is complete but not clean, so the model still has to assess it.
const changes = (aspect) => ({
 aspect,
 ok: true,
 text: JSON.stringify({
  outcome: "changes",
  evidence: ["src/value.js:1 returns before negative inputs are validated; traced the caller path."],
  findings: [{ severity: "blocking", file: "src/value.js", detail: "Negative inputs reach the caller unvalidated, so it receives bad data." }],
  gap: "",
 }),
});
const withBlocker = (req) => req.aspects.map((a, i) => (i === 0 ? changes(a.id) : pass(a.id)));
async function fixture(t, { runner, context, beforeRefresh, dedup } = {}) {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-check-"));
 const tools = {},
  sent = [],
  branch = [],
  calls = [],
  hooks = {};
 let idle = true,
  queued = false,
  tests = { need: null },
  rejectDelivery = false;
 const ctx = {
  cwd: dir,
  isIdle: () => idle,
  hasPendingMessages: () => queued,
  sessionManager: { getBranch: () => branch, getSessionId: () => dir },
 };
 const api = createQualityReviewLifecycle(
  {
   on: (event, hook) => (hooks[event] = hook),
   registerTool: (d) => (tools[d.name] = d),
   getActiveTools: () => ["quality_review", "project_tests", "subagent"],
   appendEntry: (customType, data) =>
    branch.push({ type: "custom", customType, data: structuredClone(data) }),
   sendMessage: (m, o) => {
    if (rejectDelivery) throw Error("queue unavailable");
    sent.push({ m, o });
   },
  },
  {
   refresh: async () => {
    await beforeRefresh?.();
    api.observe(await projectTestFacts(dir), false);
   },
   tests: () => tests,
   dedup,
   runner: async (...args) => {
    calls.push(args);
    return runner ? runner(...args) : args[0].aspects.map((a) => pass(a.id));
   },
   context:
    context ??
    (async () => ({
     graph: "Checkout-scoped source graph; evidence may be incomplete.",
     history: [],
    })),
  },
 );
 api.restore(ctx);
 await api.run(ctx);
 api.input({
  source: "interactive",
  text: "Implement the behavior and verify quality",
 });
 t.after(() => {
  api.shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
 });
 return {
  api,
  ctx,
  calls,
  sent,
  branch,
  tools,
  dir,
  tests: (v) => (tests = v),
  idle: (v) => (idle = v),
  queued: (v) => (queued = v),
  rejectDelivery: (v) => (rejectDelivery = v),
  state: () => api.snapshot(),
  async mutate(
   file = "src/value.js",
   text = "export const value = 1;",
   isError = false,
  ) {
   if (!isError) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
   }
   api.observe(await projectTestFacts(dir), true);
   api.result({ toolName: "write", input: { path: file }, isError }, ctx);
  },
  tool: (params) =>
   tools.quality_review.execute("test", params, undefined, undefined, ctx),
  compact: () => hooks.session_compact?.({}, ctx),
  settle: () => api.settled({}, ctx),
 };
}

test('review selection makes no calibration-only model request', async t => {
 let judgments = 0;
 const f = await fixture(t, { dedup: { ask: async () => { judgments++; throw Error('no shadow request'); } } });
 await f.mutate('src/value.js');
 await f.tool({ action: 'review' });
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(f.calls.length, 1, 'the actual source review still runs');
 assert.equal(judgments, 0, 'no discarded aspect suggestion is purchased');
 assert.equal(f.state().status, 'awaiting_assessment');
});

test('direct adaptive work finishes without independent fan-out, pending-review clutter or a synthetic acceptance', async t => {
 const f=await fixture(t);
 f.api.input({source:'interactive',text:'Correct the one-line typo in README.md'});
 const dispose=registerAdaptiveExecution(f.ctx,()=>classifyExecution({task:'Correct the one-line typo in README.md'}));t.after(dispose);
 await f.mutate('README.md','A corrected title.');
 f.tests({need:'assessment',changed:['README.md']});
 await f.settle();
 assert.equal(f.calls.length,0);assert.equal(f.state().status,'not_needed');assert.equal(f.state().automaticReview,'suppressed');
 assert.equal(f.state().rounds,0);assert.equal(f.state().reports.length,0);assert.equal(f.sent.length,0);
 assert.equal(f.api.notice(),'','no unperformed review is advertised as required');
 await f.tool({action:'review'});
 assert.equal(f.calls.length,1,'deliberate review remains available');assert.equal(f.state().status,'awaiting_assessment');
});

test('lean default: no automatic review, no follow-up turn, no verification debt', async t => {
 const previous = process.env.PI_LEAN_GATES;
 delete process.env.PI_LEAN_GATES;
 t.after(() => { if (previous === undefined) delete process.env.PI_LEAN_GATES; else process.env.PI_LEAN_GATES = previous; });
 const f = await fixture(t);
 f.api.input({source:'interactive',text:'Implement the parser change and ship it'});
 await f.mutate('src/value.js');
 await f.settle();
 assert.equal(f.calls.length, 0, 'no reviewer is dispatched without opt-in');
 assert.equal(f.sent.length, 0, 'no follow-up model turn is manufactured');
 assert.equal(f.api.notice(), '', 'no review requirement is advertised');
 assert.deepEqual(collectVerificationReceipts(3, f.ctx.sessionManager), [], 'no "Verification open" debt is registered');
});

test('executor off by configuration is reported once, never as verification debt', async t => {
 const disabled = (req) => req.aspects.map((a) => ({ aspect: a.id, ok: false, unattempted: true, gap: 'Automatic review is disabled or the native subagent capability is unavailable.' }));
 const f = await fixture(t, { runner: disabled });
 f.api.input({source:'interactive',text:'Implement the parser change and ship it'});
 await f.mutate('src/value.js');
 await f.tool({action:'review'});
 assert.equal(f.state().status, 'unavailable', 'the tool result stays honest about the disabled executor');
 assert.match(f.state().reason, /Automatic review is disabled/);
 await f.settle();
 assert.deepEqual(collectVerificationReceipts(3, f.ctx.sessionManager), [], 'a settings state never becomes "Verification open" debt');
 assert.equal(f.api.notice(), '', 'no assess demand follows an undispatched review');
});

test('route control moves only optional review: guarded routes get code reviewed, earned routes with resolved checks may skip a copy review',async t=>{
 const run=async(task,control,file,tests)=>{
  const f=await fixture(t);f.api.input({source:'interactive',text:task});
  const dispose=registerAdaptiveExecution(f.ctx,()=>classifyExecution({task,control}));t.after(dispose);
  await f.mutate(file,file.endsWith('.md')?'A corrected title.':'export const value=1;');f.tests(tests);await f.settle();return f;
 };
 const small='Fix the one-line parser comparison',diagnosis='Investigate why the parser comparison fails';
 const open={need:'assessment',changed:['src/value.js']},resolved={need:null,changed:['src/value.js']};
 const exempt=f=>f.state().status==='not_needed';
 assert.ok(exempt(await run(small,{level:'standard'},'src/value.js',open)),'a direct change by an unmeasured route stays exempt');
 assert.equal(exempt(await run(small,{level:'guarded'},'src/value.js',open)),false,'a credibly error-prone route gets an independent look even at a small code change');
 const guarded=await run(small,{level:'guarded'},'src/value.js',resolved);
 assert.equal(guarded.calls.length,1,'and the review is dispatched once checks allow it');
 assert.ok(exempt(await run('Correct the one-line typo in README.md',{level:'guarded'},'README.md',{need:'assessment',changed:['README.md']})),'a prose edit never needs it');
 assert.equal(exempt(await run(diagnosis,{level:'standard'},'src/value.js',resolved)),false,'diagnosis work by an unmeasured route keeps its review');
 const earned=await run(diagnosis,{level:'earned'},'src/value.js',resolved);
 assert.ok(exempt(earned),'a clean record with resolved checks finishes without a copy reviewer');assert.equal(earned.calls.length,0);
 assert.equal(exempt(await run(diagnosis,{level:'earned'},'src/value.js',open)),false,'unresolved checks keep the review');
 assert.equal(exempt(await run(diagnosis,{level:'earned',burst:{family:'edit',slips:2}},'src/value.js',resolved)),false,'a burst of mistakes suspends the exemption');
 assert.equal(exempt(await run('Fix authentication token validation',{level:'earned'},'src/value.js',resolved)),false,'critical scope is never exempt');
});

test('a direct final todo cannot waive parent task risk or consequential changed paths',async t=>{
 for(const [task,file] of [['Fix authentication token validation','src/value.js'],['Fix the one-line parser comparison','auth.ts']]) {
  const f=await fixture(t,{runner:withBlocker});f.api.input({source:'interactive',text:task});
  const dispose=registerAdaptiveExecution(f.ctx,()=>classifyExecution({task:'Format one source file',scope:'todo'}));t.after(dispose);
  await f.mutate(file,'export const value=1;');await f.settle();
  assert.equal(f.calls.length,1,task);assert.equal(f.state().status,'awaiting_assessment');assert.equal(f.state().automaticReview,undefined);
 }
});

test('adaptive rollback restores established automatic quality review for direct scopes',async t=>{
 const original=process.env.PI_ADAPTIVE_EXECUTION;t.after(()=>{if(original===undefined)delete process.env.PI_ADAPTIVE_EXECUTION;else process.env.PI_ADAPTIVE_EXECUTION=original;});
 const f=await fixture(t);f.api.input({source:'interactive',text:'Fix the one-line parser comparison'});
 const dispose=registerAdaptiveExecution(f.ctx,()=>classifyExecution({task:'Fix the one-line parser comparison'}));t.after(dispose);
 await f.mutate('src/value.js','export const value=1;');process.env.PI_ADAPTIVE_EXECUTION='off';await f.settle();
 assert.equal(f.calls.length,1);assert.equal(f.state().automaticReview,undefined);
});

test('current source and rendered policy cues require repair or a specific assessment dismissal', async t => {
 const f=await fixture(t);
 await f.mutate('ui.css','.answer::before{width:8px;height:8px;border-radius:50%;background:blue}');
 await f.tool({action:'review'});
 assert.ok(f.calls[0][0].patterns.some(p=>p.key==='ui-dot-marker'), 'current source is scanned even without authored tool text');
 const report=f.state().reports.find(r=>r.aspect==='interface');
 assert.equal(report.outcome,'pass','independent reports remain separate from checkpoint policy obligations');
 assert.ok(f.state().policyFindings.some(item=>item.detail.includes('ui-dot-marker')));
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason:'All reviewers reported success and tests passed.'}),/Resolve policy-/);
 await f.mutate('ui.css','.answer{color:blue}');
 f.api.result({toolName:'render_see',input:{source:'http://localhost:8000'},details:{noise:{findings:[{kind:'icon-tile',selector:'header > span'}]}}},f.ctx);
 await f.tool({action:'review'});
 const blocker=f.state().policyFindings.find(item=>item.detail.includes('ui-icon-tile'));
 assert.ok(blocker);
 f.api.restore(f.ctx);
 assert.ok(f.state().policyFindings.some(item=>item.id===blocker.id),'policy obligations survive resume on the unchanged source');
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason:'The remaining brand mark looks fine to the reviewer.'}),/Resolve policy-/);
 await f.tool({action:'assess',disposition:'accepted',reason:'Inspected the supplied user brand and the header at the recorded viewport.',dismissals:[{id:blocker.id,reason:'The supplied brand specification explicitly requires the boxed mark, verified against that source.'}]});
 assert.equal(f.state().status,'accepted');
 const lateCapture={toolName:'browser_session',input:{action:'screenshot'},details:{url:'http://localhost:8000',noise:{findings:[{kind:'decorative-dot-marker',selector:'.answer'}]}}};
 f.api.result(lateCapture,f.ctx);
 assert.notEqual(f.state().status,'accepted','new rendered policy evidence invalidates the earlier acceptance');
 const revision=f.state().revision;
 f.api.result(lateCapture,f.ctx);
 assert.equal(f.state().revision,revision,'repeated capture findings do not invent source revisions');
});

test('interface policy is a standing constraint, with baseline and motion evidence for upgrades',()=>{
 const rubric=reviewAspects(['ui.css'],'Improve the interface').find(a=>a.id==='interface').rubric;
 assert.match(rubric,/generic lightbulb branding/);assert.match(rubric,/muddy orange/);
 assert.match(rubric,/baseline and final captures/);assert.match(rubric,/constraints as blocking/);
 assert.match(rubric,/docs\/ANTI-SLOP-CHECKLIST\.md/,'reviewers get a resolvable checklist path, not just a name');
 const content=reviewAspects(['page.md'],'Write launch copy').find(a=>a.id==='content').rubric;
 assert.match(content,/buzzword stacks/);assert.match(content,/ANTI-SLOP-CHECKLIST\.md/);
});

test('an unavailable UI reviewer cannot erase observed policy cues behind a passing peer', async t => {
 const f=await fixture(t,{runner:async req=>req.aspects.filter(a=>a.id!=='interface').map(a=>pass(a.id))});
 await f.mutate('src/value.js','export const value=1;');
 await f.mutate('ui.css','.answer::before{width:8px;height:8px;border-radius:50%;background:blue}');
 f.tests({need:null,assessment:{disposition:'required',checks:[{key:'test',label:'npm test'}]}});
 await f.tool({action:'review'});
 assert.equal(f.state().reports.find(r=>r.aspect==='interface').unavailable,true);
 assert.ok(f.state().policyFindings.some(c=>c.key==='ui-dot-marker'));
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason:'Tests and a peer passed; the visual reviewer did not return.'}),/Resolve policy-/);
});

test("routing includes text, CSS/HTML, technical stack, security and delivery without turning every project into a web audit", () => {
 assert.deepEqual(
  reviewAspects(["README.md"]).map((a) => a.id),
  ["content"],
 );
 assert.ok(
  reviewAspects(["styles.css", "index.html"]).some((a) => a.id === "interface"),
 );
 assert.ok(reviewAspects(["a.wasm"]).some((a) => a.id === "runtime"));
 assert.ok(reviewAspects(["a.py"]).some((a) => a.id === "runtime"));
 assert.ok(reviewAspects(["a.php"]).some((a) => a.id === "runtime"));
 assert.equal(reviewAspects(["auth.ts", "a.py"])[0].id, "security");
 assert.ok(
  reviewAspects(["build.yml"], "Verify the production deployment").some(
   (a) => a.id === "delivery",
  ),
 );
 const aspects = reviewAspects(
  ["a.py", "README.md"],
  "",
  Array.from({ length: 20 }, () => ({ aspect: "content", outcome: "changes" })),
 );
 assert.equal(aspects[0].id, "content");
 assert.equal(REVIEW_LIMITS.rounds, 2);
});

test('generated check logs do not add copy review while requested textual deliverables remain covered',()=>{
 const ids=(files,task='')=>reviewAspects(files,task).map(row=>row.id).sort();
 assert.deepEqual(ids(['src/parser.js','verify-final.log.txt'],'Fix the parser and run its checks'),['correctness']);
 assert.ok(ids(['src/parser.js','README.md']).includes('content'));
 assert.ok(ids(['src/parser.js','response.txt']).includes('content'));
 assert.ok(ids(['src/parser.js','verify-final.log.txt'],'Write the requested verify-final.log.txt report').includes('content'));
 assert.ok(ids(['src/parser.js','archive.log.txt'],'Create a textual report for the user').includes('content'));
});

test('review guidance distinguishes active dispatch from completed reports needing one parent assessment',async t=>{
 let finish;
 const f=await fixture(t,{runner:req=>new Promise(resolve=>{finish=()=>resolve(req.aspects.map(aspect=>pass(aspect.id)));})});
 await f.mutate();const pending=f.api.run(f.ctx);
 while(!finish)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.state().status,'reviewing');
 assert.match(f.api.notice(),/already running/);
 finish();await pending;
 assert.equal(f.state().status,'awaiting_assessment');
 const guidance=f.api.notice();assert.match(guidance,/action:"assess"/);assert.match(guidance,/reports complete/);assert.match(guidance,/once/);
 assert.equal(f.calls.length,1);
 await f.api.run(f.ctx);assert.equal(f.calls.length,1,'completed reports are reused');
 assert.equal(f.state().status,'awaiting_assessment','guidance never manufactures acceptance');
});

test("aspect routing catches semantics without reviewing everything (precision/recall bench)", () => {
 const ids = (...args) => reviewAspects(...args).map((a) => a.id).sort();
 // Recall: the audit's miss classes.
 assert.deepEqual(ids(["src/service.ts"], "Fix login", [], [{ key: "quality-auth-content" }]), ["correctness", "security"]);
 assert.deepEqual(ids(["src/session.ts"], "Repair the login flow"), ["correctness", "security"]);
 assert.deepEqual(ids(["src/worker.ts"], "Fix the request timeout", [], [{ key: "quality-fanout" }]), ["correctness", "runtime"]);
 assert.deepEqual(ids(["src/pool.ts"], "Requests deadlock under load"), ["correctness", "runtime"]);
 assert.deepEqual(ids(["scripts/publish.mjs"], "Update the publisher"), ["correctness", "delivery"]);
 assert.deepEqual(ids(["app.css"], "Restyle the header"), ["correctness", "interface"], "interface files keep a reviewer leg for behaviour and accessibility beside the taste leg");
 // Precision: near-miss prose must not buy extra aspects.
 assert.deepEqual(ids(["styles/login.css"], "Restyle the login page"), ["correctness", "interface"]);
 assert.deepEqual(ids(["src/api.ts"], "Redesign the API"), ["correctness"]);
 assert.deepEqual(ids(["docs/plan.md"], "Plan the session timeout"), ["content"]);
 assert.deepEqual(ids(["src/tokens.ts"], "Count tokens per request"), ["correctness"]);
 assert.deepEqual(ids(["notes.md"], "Fix login docs"), ["content"]);
 assert.deepEqual(ids(["src/worker.ts"], "Handle the login"), ["correctness", "security"]);
});

test('interface files put the behaviour and accessibility checks on the correctness reviewer, not the taste-owned interface aspect', () => {
 const aspects=reviewAspects(['ui.css'],'Improve the interface');
 const correctness=aspects.find(a=>a.id==='correctness').rubric,ui=aspects.find(a=>a.id==='interface').rubric;
 for(const part of [/keyboard/,/visible focus indicator/,/hover, focus, empty, error, loading and disabled/,/contrast and readable text size as measured/,/prefers-reduced-motion/,/nothing shifting/,/blocking finding/]) assert.match(correctness,part);
 assert.match(correctness,/belong to the taste agent/);assert.doesNotMatch(ui,/Check real task completion, native controls, keyboard\/focus/);
 assert.doesNotMatch(reviewAspects(['src/value.js'],'Fix the parser').find(a=>a.id==='correctness').rubric,/prefers-reduced-motion/,'a non-interface change carries no interface checks');
});
const tasteReport = (outcome, text) => ({ aspect: "interface", ok: true, text: JSON.stringify({ outcome, evidence: [text], findings: [], gap: "" }) });
test('a correctness reviewer still blocks on an interface behaviour defect that the taste pass does not cover',async t=>{
 const f=await fixture(t,{runner:async()=>[changes('correctness'),tasteReport('pass','Taste verdict PASS for ui.css.')]});
 await f.mutate('ui.css','.dialog{color:blue}');await f.mutate('src/value.js','export const close=()=>{};');await f.tool({action:'review'});
 assert.ok(f.state().reports.some(r=>r.aspect==='correctness'&&r.outcome==='changes'),'the behaviour report is kept next to the taste pass');
 assert.ok(f.state().reports.some(r=>r.aspect==='interface'&&r.outcome==='pass'));
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason:'The taste agent passed the interface and the tests passed.'}),/Resolve correctness-1 /);
});
async function tastePolicyRun(t,verdictData,reportEvidence='Taste verdict PASS for ui.css.',outcome='pass'){
 resetSharedTasteLedger();
 const file=path.join(os.tmpdir(),`taste-policy-${process.pid}-${Date.now()}.jsonl`);
 fs.writeFileSync(file,JSON.stringify({type:'custom',customType:'taste-verdict-v1',data:{mode:'verdict',summary:'verdict',evidence:{looked:[{target:'ui.css',note:'narrow and desktop'}]},scope:['ui.css'],at:1,...verdictData}})+'\n');
 try{sharedTasteLedger().capture({agent:'taste',sessionFile:file,exitCode:0},sharedTasteLedger().revision());}finally{fs.rmSync(file,{force:true});}
 const f=await fixture(t,{runner:async req=>req.aspects.map(a=>a.id==='interface'?tasteReport(outcome,reportEvidence):pass(a.id))});
 await f.mutate('ui.css','.answer::before{width:8px;height:8px;border-radius:50%;background:blue}.card{border-left:4px solid #6366f1}.live-pill{animation:pulse 1s infinite;border-radius:999px}.icon-tile{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;background:#eef}');
 await f.tool({action:'review'});
 return f;
}
test('a taste PASS on the current files addresses every UI policy key',async t=>{
 const f=await tastePolicyRun(t,{verdict:'PASS'});
 assert.deepEqual(f.state().policyFindings,[]);
 assert.equal(f.state().status,'awaiting_assessment');
 await f.tool({action:'assess',disposition:'accepted',reason:'The taste agent passed the rendered interface on the current files.'});
});
test('a taste REVISE leaves only the policy keys its must-fix list names open',async t=>{
 const f=await tastePolicyRun(t,{verdict:'REVISE',mustFix:['Remove the ui-dot-marker status dot beside the answer']},'Taste verdict REVISE for ui.css.','changes');
 assert.deepEqual(f.state().policyFindings.map(item=>item.key),['ui-dot-marker'],'the named key stays open; the other detected keys (glow dot, accent rail, icon tile) count as addressed');
});
test('a taste BLOCKED verdict, an unavailable taste agent or a report not from the taste agent leave the policy keys open',async t=>{
 const blocked=await tastePolicyRun(t,{verdict:'BLOCKED',summary:'the model cannot see pixels',mustFix:undefined},'Taste verdict BLOCKED for ui.css.','unknown');
 assert.deepEqual(blocked.state().policyFindings.map(item=>item.key).sort(),['ui-accent-rail','ui-dot-marker','ui-glow-dot','ui-icon-tile']);
 resetSharedTasteLedger();
 const none=await fixture(t,{runner:async req=>req.aspects.map(a=>a.id==='interface'?tasteReport('pass','Taste verdict PASS for ui.css.'):pass(a.id))});
 await none.mutate('ui.css','.answer::before{width:8px;height:8px;border-radius:50%;background:blue}');await none.tool({action:'review'});
 assert.ok(none.state().policyFindings.some(item=>item.key==='ui-dot-marker'),'no recorded taste verdict, no credit');
 const reviewer=await tastePolicyRun(t,{verdict:'PASS'},'src/ui.css:1 checked the markup.');
 assert.ok(reviewer.state().policyFindings.some(item=>item.key==='ui-dot-marker'),'only a report built from the taste verdict counts');
});
test("auth mechanics in ordinary filenames fire a content signal; comments and strings do not", async () => {
 const { qualityReviewSignals } = await import(pathToFileURL(path.join(agent, "extensions/lib/quality-review-signals.ts")));
 const keys = (file, code) => qualityReviewSignals(file, code).map((s) => s.key);
 assert.ok(keys("src/service.ts", "export async function login(u, p) {\n const ok = await verifyPassword(p, u.hash);\n if (!ok) throw new Error('no');\n return jwt.sign({ sub: u.id }, process.env.API_SECRET);\n}").includes("quality-auth-content"));
 assert.ok(keys("src/service.ts", "await requirePermission(ctx, 'billing:refund');").includes("quality-auth-content"));
 assert.ok(!keys("src/service.ts", "// TODO: call verifyPassword here\nconst label = 'jwt.sign failed';\nconst note = \"requirePermission\";\nexport const x = 1;").includes("quality-auth-content"), "masked comments and strings are not mechanics");
 assert.ok(!keys("src/service.ts", "export const hasPermission = true;").includes("quality-auth-content"), "a bare boolean prop is not enforcement");
 assert.deepEqual(reviewAspects(["src/service.ts"], "", [], [{ key: "quality-auth-content" }]).map((a) => a.id).sort(), ["correctness", "security"]);
});
test("malformed, empty and unsupported verdicts never pass; suggestions remain nonblocking", () => {
 for (const text of [
  "",
  "NO_USEFUL_FINDINGS",
  "Looks fine",
  "{}",
  JSON.stringify({ outcome: "pass", evidence: [], findings: [] }),
  JSON.stringify({
   outcome: "pass",
   evidence: ["source content reviewed"],
   findings: [
    {
     severity: "blocking",
     file: "a.js",
     detail: "A real failure boundary is broken here",
    },
   ],
  }),
 ])
  assert.equal(parseReviewReport(text, "correctness").outcome, "unknown");
 const v = {
  outcome: "pass",
  evidence: ["README.md:1 contains the clarified sentence."],
  findings: [
   {
    severity: "improvement",
    file: "README.md",
    detail: "Optional shortening would reduce repetition in this sentence.",
   },
  ],
  gap: "",
 };
 assert.equal(parseReviewReport(JSON.stringify(v), "content").outcome, "pass");
 v.findings[0].file = "../secret";
 assert.equal(
  parseReviewReport(JSON.stringify(v), "content").outcome,
  "unknown",
 );
});
test("automatic settled review runs once; parent assessment and current tests are required; edits invalidate acceptance", async (t) => {
 const f = await fixture(t, { runner: withBlocker });
 await f.settle();
 assert.equal(f.calls.length, 0);
 await f.mutate();
 await f.settle();
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 assert.equal(f.state().status, "awaiting_assessment");
 await f.settle();
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 assert.equal(
  f.calls[0][0].graph,
  "Checkout-scoped source graph; evidence may be incomplete.",
 );
 f.tests({ need: "failed" });
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "Reviewed current source and the relevant behavior.",
  }),
  /test evidence/,
 );
 f.tests({ need: null });
 await f.tool({
  action: "assess",
  disposition: "accepted",
  reason:
   "Reviewed current source and relevant test results; no blocking defects.",
  dismissals: [{ id: "correctness-1", reason: "The caller validates negative inputs before this path runs, so the finding does not apply." }],
 });
 assert.equal(f.state().status, "accepted");
 await f.mutate("src/value.js", "export const value=2;");
 assert.equal(f.state().status, "pending");
 await f.settle();
 // Step 19: same-request automatic re-review is budget-skipped.
 assert.equal(f.calls.length, 1);
 await f.tool({ action: "review" });
 assert.equal(f.calls.length, 2, "explicit review still runs");
 await f.mutate("src/value.js", "export const value=3;");
 await f.settle();
 assert.equal(f.calls.length, 2);
 assert.equal(f.state().status, "budget_exhausted");
 for (let i = 0; i < 5; i++) {
  f.api.input({ source: "extension", text: "continue" });
  await f.settle();
 }
 assert.ok(f.sent.length <= 3);
 await f.tool({
  action: "assess",
  disposition: "blocked",
  reason:
   "The bounded review budget is exhausted; report the remaining source review gap.",
 });
 assert.equal(f.state().status, "blocked");
});
test("unresolved project checks own automatic continuation until their scoped evidence is ready", async (t) => {
 const f = await fixture(t, { runner: withBlocker });
 await f.mutate();
 for (const need of ["assessment", "missing", "running", "failed"]) {
  f.tests({ need });
  assert.equal(
   f.api.notice(),
   "",
   "do not compete with pending project-test guidance",
  );
  await f.settle();
  assert.equal(f.calls.length, 0);
  assert.equal(f.sent.length, 0);
 }
 assert.equal(
  f.state().rounds,
  0,
  "waiting for checks does not consume an independent review round",
 );
 f.tests({ need: null });
 assert.match(f.api.notice(), /quality_review/);
 assert.equal(
  f.api.notice(),
  "",
  "the same review instruction is not injected on every model call",
 );
 await f.compact();
 assert.match(f.api.notice(), /quality_review/);
 assert.equal(f.api.notice(), "", "compaction restores one notice");
 await f.settle();
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 assert.match(f.api.notice(), /assess/);
 assert.equal(f.api.notice(), "");
 await f.settle();
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 const explicit = await fixture(t);
 await explicit.mutate();
 explicit.tests({ need: "running" });
 await explicit.tool({ action: "review" });
 assert.equal(
  explicit.calls.length,
  1,
  "explicit early source review remains available",
 );
 await assert.rejects(
  explicit.tool({
   action: "assess",
   disposition: "accepted",
   reason: "The test process is still running and has no completed evidence.",
  }),
  /test evidence/,
 );
});

test("watchdog joins the same quality owner without duplicate rounds, prompts or stale session access", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 f.tests({ need: "running" });
 await settleSharedQualityReview(f.ctx);
 assert.equal(
  f.calls.length,
  0,
  "shared review respects the project-test owner",
 );
 f.tests({ need: null });
 await Promise.all([
  settleSharedQualityReview(f.ctx),
  f.settle(),
  settleSharedQualityReview(f.ctx),
 ]);
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 assert.equal(f.state().rounds, 1);
 const other = {
  ...f.ctx,
  sessionManager: {
   ...f.ctx.sessionManager,
   getSessionId: () => f.dir + "-next",
  },
 };
 f.api.restore(other);
 assert.equal(
  await settleSharedQualityReview(f.ctx),
  undefined,
  "restore releases the previous session owner",
 );
 assert.ok(await settleSharedQualityReview(other));
 f.api.shutdown();
 assert.equal(
  await settleSharedQualityReview(other),
  undefined,
  "shutdown releases shared state",
 );
});
test("docs and native writes beyond scan limits trigger reviews; read-only and failed writes do not", async (t) => {
 const f = await fixture(t);
 await f.mutate("README.md", "No write", true);
 await f.settle();
 assert.equal(f.calls.length, 0);
 await f.mutate("README.md", "Public documentation update");
 await f.settle();
 assert.equal(f.calls[0][0].aspects[0].id, "content");
 await f.mutate("a/b/c/d/e/f/g/theme.css", "body { color: black }");
 assert.ok(f.state().changed.includes("a/b/c/d/e/f/g/theme.css"));
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "No independent source evidence for the latest changes yet.",
  }),
  /Current independent/,
 );
});
test("deployment workflow edits are reviewed while credentials and hidden runtime state remain excluded", async (t) => {
 const f = await fixture(t);
 await f.mutate(".github/workflows/deploy.yml", "name: Deploy");
 await f.settle();
 assert.ok(f.calls[0][0].aspects.some((a) => a.id === "delivery"));
 const before = f.state().revision;
 await f.mutate(".env", "TEST_PRIVATE_PLACEHOLDER");
 await f.mutate("auth.json", "{}");
 assert.equal(f.state().revision, before);
 const facts = await projectTestFacts(f.dir);
 assert.ok(facts.reviewSources[".github/workflows/deploy.yml"]);
 assert.equal(facts.reviewSources[".env"], undefined);
});
test("credential configuration is excluded across formats, native receipts, scans and restored scopes", async (t) => {
 const f = await fixture(t);
 const files = [
  "secrets.yaml",
  "credentials.yml",
  "config/secrets.json",
  "auth.toml",
  "config/settings.xml",
  "models.yaml",
  "production.credentials.json",
  "api-key.txt",
  "config/private_key.toml",
  "config/tokens.yml",
  "credentials/identity.json",
  ".env",
  "nested/secrets/test.json",
 ];
 for (const file of files) {
  assert.equal(isProjectReviewSource(file), false, file);
  assert.equal(isProjectReviewSource(file.replaceAll("/", "\\")), false, file);
  await f.mutate(file, "TEST_PRIVATE_PLACEHOLDER");
 }
 await f.settle();
 assert.equal(f.calls.length, 0);
 assert.equal(f.state().changed.length, 0);
 const facts = await projectTestFacts(f.dir);
 for (const file of files)
  assert.equal(facts.reviewSources[file], undefined, file);
 f.branch.push({
  type: "custom",
  customType: "quality-review-v1",
  data: { root: f.dir, revision: 0, changed: files },
 });
 f.api.restore(f.ctx);
 assert.equal(f.state().changed.length, 0);
 for (const file of [
  "src/auth.ts",
  "src/settings.py",
  "src/models.rs",
  "config/public.yaml",
 ])
  assert.equal(isProjectReviewSource(file), true, file);
});
test("extensionless delivery files participate in both source discovery and native review dispatch", async (t) => {
 const f = await fixture(t);
 const files = [
  "Dockerfile",
  "containers/Dockerfile.production",
  "Containerfile",
  "release.Containerfile",
  "Makefile",
  "GNUmakefile",
  "Jenkinsfile",
  "Procfile",
  "Justfile",
 ];
 for (const file of files) {
  assert.equal(isProjectReviewSource(file), true, file);
  assert.ok(
   reviewAspects([file]).some((a) => a.id === "delivery"),
   file,
  );
  await f.mutate(file, "FROM example.invalid/base");
 }
 const facts = await projectTestFacts(f.dir);
 for (const file of files) assert.ok(facts.reviewSources[file], file);
 await f.settle();
 assert.equal(f.calls.length, 1);
 assert.deepEqual(new Set(f.calls[0][0].files), new Set(files));
 assert.ok(f.calls[0][0].aspects.some((a) => a.id === "delivery"));
});
test("real bounded discovery detects shell source edits and deletion without attributing unrelated idle changes", async (t) => {
 const f = await fixture(t);
 fs.writeFileSync(path.join(f.dir, "external.md"), "peer work");
 f.api.observe(await projectTestFacts(f.dir), false);
 assert.equal(f.state().changed.length, 0);
 fs.writeFileSync(path.join(f.dir, "external.md"), "shell mutation");
 f.api.observe(await projectTestFacts(f.dir), true);
 await f.settle();
 assert.equal(f.calls.length, 1);
 fs.unlinkSync(path.join(f.dir, "external.md"));
 await f.tool({ action: "inspect" });
 assert.equal(f.state().status, "pending");
});
test("metadata-only rewrites and duplicate receipts do not charge review revisions", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 const afterEdit = f.state().revision;
 assert.equal(f.state().changed.length, 1);
 const file = path.join(f.dir, "src/value.js");
 // Same bytes, newer mtime/ctime: a build or touch must not invalidate the review.
 fs.utimesSync(file, new Date(Date.now() + 3000), new Date(Date.now() + 3000));
 f.api.observe(await projectTestFacts(f.dir), true);
 assert.equal(
  f.state().revision,
  afterEdit,
  "metadata-only change must not charge a revision",
 );
 // A real content change still invalidates exactly once, and the receipt for
 // that same content cannot charge the revision a second time.
 fs.writeFileSync(file, "export const value = 2;");
 f.api.observe(await projectTestFacts(f.dir), true);
 assert.equal(f.state().revision, afterEdit + 1);
 f.api.result(
  { toolName: "write", input: { path: "src/value.js" }, isError: false },
  f.ctx,
 );
 assert.equal(
  f.state().revision,
  afterEdit + 1,
  "duplicate receipt for accounted content",
 );
 assert.equal(f.state().changed.length, 1);
});

test("missing reviewers, invalid responses and omitted aspects are explicit gaps; no repeated retry or false pass", async (t) => {
 const f = await fixture(t, { runner: async () => [] });
 await f.mutate();
 await f.settle();
 assert.equal(f.state().reports[0].outcome, "unknown");
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "This should never accept a missing reviewer response.",
  }),
  /missing evidence/,
 );
 await f.settle();
 await f.tool({ action: "review" });
 assert.equal(f.calls.length, 1);
 await f.tool({
  action: "assess",
  disposition: "blocked",
  reason:
   "No permitted reviewer is available; disclose the independent review gap.",
 });
 assert.equal(f.state().status, "blocked");
});
test("unavailable reviewers settle once with an actionable gap and no automatic acknowledgement turn", async (t) => {
 const gap =
  "No healthy permitted reviewer has the required tool/context/output capacity within the economy policy.";
 const f = await fixture(t, {
  runner: async (req) =>
   req.aspects.map((a) => ({ aspect: a.id, ok: false, text: "", gap })),
 });
 await f.mutate();
 await f.settle();
 assert.equal(f.state().status, "blocked");
 assert.equal(f.state().reports[0].gap, gap);
 assert.equal(f.sent.length, 1);
 assert.equal(f.sent[0].m.customType, "quality-review-status");
 assert.equal(f.sent[0].o.triggerTurn, false);
 assert.equal(f.api.notice(), "");
 for (let i = 0; i < 4; i++) {
  await f.settle();
  await f.tool({ action: "review" });
 }
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "Review capacity failure must never become a quality pass.",
  }),
  /missing evidence/,
 );
});
test("concurrent settled hooks deliver one blocked status receipt", async (t) => {
 const f = await fixture(t, { runner: async () => [] });
 await f.mutate();
 await Promise.all([f.settle(), f.settle()]);
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent.length, 1);
 assert.equal(f.sent[0].m.customType, "quality-review-status");
 assert.equal(f.sent[0].o.triggerTurn, false);
});
test("blocking findings require an explicit evidence-based dismissal or a repair and new review", async (t) => {
 const f = await fixture(t, {
  runner: async (req) =>
   req.aspects.map((a) => ({
    aspect: a.id,
    ok: true,
    text: JSON.stringify({
     outcome: "changes",
     evidence: ["src/value.js:1 returns a wrong result for negative inputs."],
     findings: [
      {
       severity: "blocking",
       file: "src/value.js",
       detail:
        "A negative input becomes positive, violating the documented result contract.",
      },
     ],
     gap: "",
    }),
   })),
 });
 await f.mutate();
 await f.settle();
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "All findings were considered and this looks good enough.",
  }),
  /correctness-1/,
 );
 await f.tool({
  action: "assess",
  disposition: "accepted",
  reason:
   "The independent finding conflicts with the documented absolute-value contract.",
  dismissals: [
   {
    id: "correctness-1",
    reason:
     "The function contract explicitly returns an absolute value; the negative-input test confirms that behavior.",
   },
  ],
 });
 assert.equal(f.state().status, "accepted");
});
test("late reviewer completion after edits cannot approve newer content", async (t) => {
 let finish;
 const f = await fixture(t, {
  runner: (req) =>
   new Promise(
    (resolve) => (finish = () => resolve(req.aspects.map((a) => pass(a.id)))),
   ),
 });
 await f.mutate();
 const pending = f.settle();
 while (!finish) await new Promise((r) => setImmediate(r));
 await f.mutate("src/value.js", "export const value=9;");
 finish();
 await pending;
 assert.notEqual(f.state().status, "accepted");
 assert.equal(f.state().reports.length, 0);
});
test("a peer deadline preserves completed aspect evidence but rejects late results", async (t) => {
 const original = REVIEW_LIMITS.deadlineMs;
 REVIEW_LIMITS.deadlineMs = 40;
 t.after(() => {
  REVIEW_LIMITS.deadlineMs = original;
 });
 let late;
 const f = await fixture(t, {
  runner: async (req) => {
   req.onResult?.(pass("correctness"));
   late = new Promise((resolve) =>
    setTimeout(() => {
     req.onResult?.(pass("content"));
     resolve();
    }, 100),
   );
   await late;
   return req.aspects.map((a) => pass(a.id));
  },
 });
 await f.mutate();
 await f.mutate("README.md", "Explain the current behavior.");
 await f.settle();
 assert.equal(
  f.state().reports.find((r) => r.aspect === "correctness").outcome,
  "pass",
 );
 assert.equal(
  f.state().reports.find((r) => r.aspect === "content").outcome,
  "unknown",
 );
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "A partial review cannot establish all required aspect evidence.",
  }),
  /missing evidence/,
 );
 const snapshot = JSON.stringify(f.state());
 await late;
 assert.equal(JSON.stringify(f.state()), snapshot);
});
test("a green tree with one unreturned reviewer converges to accepted with the limit disclosed", async (t) => {
 const original = REVIEW_LIMITS.deadlineMs;
 REVIEW_LIMITS.deadlineMs = 40;
 t.after(() => { REVIEW_LIMITS.deadlineMs = original; });
 const f = await fixture(t, { runner: async (req) => { req.onResult?.(pass("correctness")); await new Promise((resolve) => setTimeout(resolve, 100)); return []; } });
 await f.mutate();
 await f.mutate("README.md", "Explain the current behavior.");
 await f.settle();
 assert.equal(f.state().reports.find((r) => r.aspect === "content").unavailable, true, "a reviewer that never returned is a limit, not a verdict");
 await assert.rejects(f.tool({ action: "assess", disposition: "accepted", reason: "Checks were never declared, so nothing makes this tree green." }), /missing evidence/);
 f.tests({ need: null, assessment: { revision: 1, disposition: "required", reason: "Run the project checks.", checks: [{ key: "k", label: "npm test" }] } });
 const result = JSON.parse((await f.tool({ action: "assess", disposition: "accepted", reason: "All required checks pass and the correctness review passed with source evidence." })).content[0].text);
 assert.equal(result.status, "accepted");
 assert.match(f.state().reason ?? JSON.stringify(f.branch.at(-1)?.data), /Verification limit: no independent verdict for content/);
});
test("slow review streams aspect progress to the tool UI without adding model messages", async (t) => {
 let finish;
 const f = await fixture(t, {runner: req => new Promise(resolve => {
  req.onResult(pass('correctness'));
  finish = () => { req.onResult({aspect:'content',ok:false,gap:'The configured reviewer is unavailable.'}); resolve([]); };
 })});
 await f.mutate(); await f.mutate('README.md', 'Document the behavior.');
 const updates = [];
 const pending = f.tools.quality_review.execute('progress', {action:'review'}, undefined, value => updates.push(structuredClone(value)), f.ctx);
 while (!finish) await new Promise(resolve => setImmediate(resolve));
 assert.ok(updates.some(update => update.details.reviewProgress.aspects.correctness === 'received'));
 assert.ok(updates.some(update => update.details.reviewProgress.aspects.content === 'pending'));
 assert.ok(updates.every(update => update.details.reviewProgress.deadlineMs === REVIEW_LIMITS.deadlineMs));
 assert.equal(f.sent.length, 0, 'progress must not trigger model work');
 finish(); await pending;
 assert.equal(updates.at(-1).details.reviewProgress.aspects.content, 'unavailable');
 assert.equal(f.sent.length, 0);
 const count = updates.length;
 await f.tool({action:'inspect'});
 assert.equal(updates.length, count, 'finished review releases its tool observer');
});
test("repair review carries earlier blockers and hashes only actual changed source", async (t) => {
 const f = await fixture(t, {runner: req => req.aspects.map(aspect => aspect.id === 'correctness' ? {...pass(aspect.id),text:JSON.stringify({outcome:'changes',evidence:['src/value.js:1 input reaches the unchecked computation.'],findings:[{severity:'blocking',file:'src/value.js',detail:'A negative input reaches an unchecked allocation and throws.'},{severity:'improvement',file:'src/value.js',detail:'Optional naming cleanup would make this easier to read.'}],gap:''})} : pass(aspect.id))});
 await f.mutate(); await f.mutate('README.md', 'Document the behavior.');
 await f.tool({action:'review'});
 assert.equal(f.calls[0][0].previousReview, undefined);
 await f.mutate('src/value.js', 'export const value = 2;');
 await f.tool({action:'review'});
 const previous = f.calls[1][0].previousReview;
 assert.equal(previous.revision < f.state().revision, true);
 assert.deepEqual(previous.changedFiles, ['src/value.js']);
 assert.equal(previous.reports.find(report => report.aspect === 'correctness').findings.length, 1, 'optional polish does not become a repair task');
 assert.match(f.state().nextAction, /rounds are exhausted.*Assess/);
 assert.match(f.state().nextAction, /Do not add optional polish/);
});
test("Stop cancels a noncooperative runner; late output and extension messages cannot resume it", async (t) => {
 let started, finish;
 const f = await fixture(t, {
  runner: (req) => {
   started = true;
   return new Promise(
    (resolve) => (finish = () => resolve(req.aspects.map((a) => pass(a.id)))),
   );
  },
 });
 await f.mutate();
 const pending = f.settle();
 while (!started) await new Promise((r) => setImmediate(r));
 f.api.message({ message: { role: "assistant", stopReason: "aborted" } });
 await pending;
 finish();
 f.api.message({ message: { role: "assistant", stopReason: "stop" } });
 f.api.input({ source: "extension", text: "resume" });
 await f.settle();
 assert.equal(f.sent.length, 0);
 assert.equal(f.state().reports.length, 0);
});
test("queued messages, failed delivery, reload and new user scopes retain bounded continuation semantics", async (t) => {
 const f = await fixture(t, { runner: withBlocker });
 await f.mutate();
 f.queued(true);
 await f.settle();
 assert.equal(f.calls.length, 0);
 f.queued(false);
 f.rejectDelivery(true);
 await f.settle();
 assert.equal(f.sent.length, 0);
 f.rejectDelivery(false);
 await f.settle();
 assert.equal(f.sent.length, 1);
 f.api.restore(f.ctx);
 await f.settle();
 assert.equal(f.sent.length, 1);
 // Verified restore replays the still-valid pass evidence for assessment
 // instead of invalidating it and re-spending a review round; no automatic
 // re-review runs for the identical tree (explicit input below still does).
 assert.equal(f.state().reports.length, 1);
 f.api.input({ source: "interactive", text: "Continue reviewing this change" });
 await f.settle();
 assert.equal(f.calls.length, 2);
});
test("new user input can retry unavailable capacity or a blocked review without an artificial edit", async (t) => {
 let capacity = false;
 const f = await fixture(t, {
  runner: async (req) => (capacity ? withBlocker(req) : []),
 });
 await f.mutate();
 await f.settle();
 assert.equal(f.state().reports[0].outcome, "unknown");
 capacity = true;
 f.api.input({ source: "interactive", text: "Retry the quality review" });
 await f.settle();
 assert.equal(f.calls.length, 2);
 assert.equal(f.state().reports[0].outcome, "changes");
 await f.tool({
  action: "assess",
  disposition: "blocked",
  reason: "An environment check remains unavailable; report this limitation.",
 });
 f.api.input({ source: "interactive", text: "Continue reviewing the changes" });
 await f.settle();
 assert.equal(f.calls.length, 3);
});
test("file-count overflow remains explicit and cannot certify an omitted part of the change", async (t) => {
 const f = await fixture(t);
 for (let i = 0; i < 140; i++) {
  const file = "file-" + i + ".md";
  fs.writeFileSync(path.join(f.dir, file), "Scoped content");
  f.api.result(
   { toolName: "write", input: { path: file }, isError: false },
   f.ctx,
  );
 }
 await f.settle();
 assert.equal(f.state().changed.length, 128);
 assert.equal(f.state().truncated, true);
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "The reviewer returned passes for the bounded subset of files.",
  }),
  /incomplete/,
 );
 f.api.restore(f.ctx);
 assert.equal(f.state().truncated, true);
});
test("history is checkout-scoped, excludes the current session, is bounded and preserves earlier discovered defects", {
 skip: !openStore,
}, (t) => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-history-")),
  db = openStore(path.join(dir, "project.sqlite"));
 t.after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
 });
 if (typeof db.reviewHistory !== "function") {
  t.skip(
   "Project intelligence is installed without the optional quality-history adapter.",
  );
  return;
 }
 db.reviewHistory("checkout-a", "session-a", [
  { aspect: "content", outcome: "changes", secret: "TEST_MUST_NOT_PERSIST" },
 ]);
 db.reviewHistory("checkout-a", "session-a", [
  { aspect: "content", outcome: "pass" },
 ]);
 assert.equal(db.reviewHistory("checkout-a", "session-a").length, 0);
 const records = db.reviewHistory("checkout-a", "session-b");
 assert.equal(records[0].outcome, "pass");
 assert.equal(records[0].hadChanges, true);
 assert.doesNotMatch(JSON.stringify(records), /secret|session-a/);
 assert.deepEqual(db.reviewHistory("checkout-b", "session-b"), []);
 for (let i = 0; i < 90; i++)
  db.reviewHistory("checkout-a", "peer-" + i, [
   { aspect: "content", outcome: "unknown" },
  ]);
 assert.equal(db.reviewHistory("checkout-a", "last").length, 20);
 assert.throws(
  () =>
   db.reviewHistory("checkout-a", "session-a", [
    { aspect: "secret text", outcome: "pass" },
   ]),
  /Invalid review/,
 );
});

test("exhausted rounds retain earlier reports as stale evidence without approving changed source", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 await f.settle();
 assert.equal(f.calls.length, 1, "first automatic round admitted");
 await f.mutate("src/value.js", "export const value=2;");
 await f.settle();
 // Step 19 (1/request automation budget): the same-request automatic
 // re-review is skipped — no runner call, round not spent, earlier
 // report retained. Explicit review below is never gated.
 assert.equal(f.calls.length, 1, "second automatic round skipped by budget");
 assert.equal(f.state().rounds, 1, "refused round spends nothing");
 await f.tool({ action: "review" });
 assert.equal(f.calls.length, 2, "explicit review always runs");
 const previous = f.state();
 assert.equal(previous.reports.length, 1);
 await f.mutate("src/value.js", "export const value=3;");
 const result = await f.tool({ action: "review" });
 assert.equal(f.calls.length, 2);
 assert.equal(result.details.status, "budget_exhausted");
 assert.equal(result.details.reports.length, 0);
 assert.deepEqual(result.details.previousReview, {
  revision: previous.revision,
  reports: previous.reports,
 });
 assert.match(result.details.reason, /changed.*not reviewed/i);
 await f.settle();
 assert.ok(
  !f.sent.at(-1).m.content.includes('"previousReview"'),
  "automatic continuations do not replay stale report bodies",
 );
 await assert.rejects(
  f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "An older report cannot verify the latest changed source.",
  }),
  /Current independent/,
 );
 f.api.restore(f.ctx);
 const restored = await f.tool({ action: "inspect" });
 assert.deepEqual(restored.details.previousReview, {
  revision: previous.revision,
  reports: previous.reports,
 });
 assert.equal(restored.details.reports.length, 0);
});

test("restored malformed reports are not exposed as retained evidence", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 f.branch.push({
  type: "custom",
  customType: "quality-review-v1",
  data: {
   root: f.dir,
   revision: 2,
   reviewed: 2,
   changed: ["src/value.js"],
   rounds: 2,
   reports: [
    { aspect: "correctness", outcome: "pass", evidence: [], findings: [] },
   ],
  },
 });
 f.api.restore(f.ctx);
 assert.equal(f.state().previousReview, undefined);
});

test("an unavailable-review receipt retries failed delivery without another review or model turn", async (t) => {
 const f = await fixture(t, { runner: async () => [] });
 await f.mutate();
 f.rejectDelivery(true);
 await f.settle();
 assert.equal(f.state().status, "blocked");
 assert.equal(f.sent.length, 0);
 assert.equal(f.calls.length, 1);
 f.rejectDelivery(false);
 await f.settle();
 assert.equal(f.sent.length, 1);
 assert.equal(f.calls.length, 1);
 assert.equal(f.sent[0].m.customType, "quality-review-status");
 assert.equal(f.sent[0].o.triggerTurn, false);
 await f.settle();
 assert.equal(f.sent.length, 1);
});

test("idle edits outside the observed task scope do not reopen an accepted review", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 await f.settle();
 await f.tool({
  action: "assess",
  disposition: "accepted",
  reason: "The current source and checks establish the scoped behavior.",
 });
 const revision = f.state().revision;
 fs.writeFileSync(
  path.join(f.dir, "peer.md"),
  "Unrelated work from another session",
 );
 await f.tool({ action: "inspect" });
 assert.equal(f.state().revision, revision);
 assert.equal(f.state().status, "accepted");
 assert.ok(!f.state().changed.includes("peer.md"));
 fs.writeFileSync(path.join(f.dir, "src/value.js"), "export const value=9;");
 await f.tool({ action: "inspect" });
 assert.equal(
  f.state().status,
  "pending",
  "changes to reviewed files still invalidate acceptance",
 );
});

test("a review invalidated in flight retains its output as incomplete evidence instead of disappearing", async (t) => {
 let finish;
 const f = await fixture(t, {
  runner: (req) =>
   new Promise(
    (resolve) => (finish = () => resolve(req.aspects.map((a) => pass(a.id)))),
   ),
 });
 await f.mutate();
 const revision = f.state().revision;
 const pending = f.api.run(f.ctx);
 while (!finish) await new Promise((resolve) => setImmediate(resolve));
 await f.mutate("src/value.js", "export const value=9;");
 finish();
 await pending;
 const result = await f.tool({ action: "inspect" });
 assert.equal(result.details.reports.length, 0);
 assert.equal(result.details.previousReview.revision, revision);
 assert.equal(result.details.previousReview.reports[0].outcome, "unknown");
 assert.match(result.details.previousReview.reports[0].gap, /changed during/i);
 assert.equal(result.details.previousReview.reports[0].evidence.length, 1);
 assert.equal(
  result.details.rounds,
  1,
  "executed reviews still consume their bounded budget",
 );
});

test("a mid-review edit invalidates only the aspects covering the moved file; the next round carries the rest", async (t) => {
 let finish;
 const f = await fixture(t, {
  runner: (req) =>
   new Promise(
    (resolve) => (finish = () => resolve(req.aspects.map((a) => pass(a.id)))),
   ),
 });
 await f.mutate();
 await f.mutate("docs/guide.md", "# Guide\n\nUse the value.\n");
 const pending = f.api.run(f.ctx);
 while (!finish) await new Promise((resolve) => setImmediate(resolve));
 await f.mutate("docs/guide.md", "# Guide\n\nUse the value carefully.\n");
 finish();
 await pending;
 const inspected = await f.tool({ action: "inspect" });
 const previous = Object.fromEntries(inspected.details.previousReview.reports.map((r) => [r.aspect, r]));
 assert.equal(previous.correctness.outcome, "pass", "the unchanged JavaScript owner keeps its paid verdict");
 assert.equal(previous.content.outcome, "unknown");
 assert.match(previous.content.gap, /changed during/i);
 assert.equal(inspected.details.reports.length, 0, "a stale revision never approves current source");
 finish = undefined;
 const next = f.api.run(f.ctx);
 while (!finish) await new Promise((resolve) => setImmediate(resolve));
 assert.deepEqual(f.calls.at(-1)[0].aspects.map((a) => a.id), ["content"], "only the touched aspect is re-reviewed");
 finish();
 await next;
 const current = Object.fromEntries(f.state().reports.map((r) => [r.aspect, r]));
 assert.equal(current.content.outcome, "pass");
 assert.equal(current.correctness.outcome, "pass");
 assert.match(current.correctness.evidence[0], /Carried forward/);
});

test("assessment waits for an in-flight source scan before accepting evidence", async (t) => {
 let release,
  scanning = false;
 const f = await fixture(t, {
  beforeRefresh: () =>
   scanning ? new Promise((r) => (release = r)) : undefined,
 });
 await f.mutate();
 await f.tool({ action: "review" });
 scanning = true;
 const inspecting = f.tool({ action: "inspect" });
 while (!release) await new Promise((r) => setImmediate(r));
 fs.writeFileSync(path.join(f.dir, "src/value.js"), "export const value=999;");
 const assessment = f.tool({
  action: "assess",
  disposition: "accepted",
  reason: "Previously reviewed source and its focused tests passed.",
 });
 const rejected = assert.rejects(assessment, /Current independent/);
 scanning = false;
 release();
 await inspecting;
 await rejected;
 assert.notEqual(f.state().status, "accepted");
});

test("a tool waiting for discovery cannot assess a replacement user turn", async (t) => {
 let release,
  scanning = false;
 const f = await fixture(t, {
  beforeRefresh: () =>
   scanning ? new Promise((r) => (release = r)) : undefined,
 });
 await f.mutate();
 scanning = true;
 const assessment = f.tool({
  action: "assess",
  disposition: "blocked",
  reason: "Old turn has no independent evidence available.",
 });
 while (!release) await new Promise((r) => setImmediate(r));
 f.api.input({ source: "interactive", text: "Fix a different issue" });
 const rejected = assert.rejects(assessment, /cancelled/i);
 scanning = false;
 release();
 await rejected;
 assert.notEqual(f.state().status, "blocked");
});

test("review evidence paths validate like findings: relative, bounded, no traversal", () => {
 assert.deepEqual(validReviewEvidence(["shots/a.png", "logs/out.log"]), ["shots/a.png", "logs/out.log"]);
 assert.deepEqual(validReviewEvidence(["/abs/x.png", "../evil", "", "ok.log", "ok.log", 42, "x".repeat(300)]), ["ok.log"]);
 assert.deepEqual(validReviewEvidence("nope"), []);
 assert.deepEqual(validReviewEvidence(undefined), []);
 assert.equal(validReviewEvidence(Array.from({ length: 12 }, (_, i) => `f${i}.log`)).length, 8);
});

test("review evidence reaches the runner brief", async (t) => {
 let seen;
 const f = await fixture(t, {
  runner: async (req) => {
   seen = req.evidence;
   return req.aspects.map((a) => pass(a.id));
  },
 });
 await f.mutate();
 fs.mkdirSync(path.join(f.dir, "shots"), { recursive: true });
 fs.writeFileSync(path.join(f.dir, "shots/a.png"), "reviewed screenshot bytes");
 await f.tool({ action: "review", evidence: ["shots/a.png", "/abs/x", "../evil"] });
 assert.deepEqual(seen, ["shots/a.png"]);
});

test("rounds with no dispatched reviewer are refunded, not charged", async (t) => {
 const f = await fixture(t, {
  runner: async (req) =>
   req.aspects.map((a) => ({ aspect: a.id, ok: false, text: "", gap: "No healthy permitted reviewer.", unattempted: true })),
 });
 await f.mutate();
 await f.tool({ action: "review" });
 await f.tool({ action: "review" });
 assert.equal(f.state().rounds, 0);
 assert.equal(f.state().refunded, 1);
 assert.equal(f.state().status, "unavailable");
 assert.match(f.state().reason, /No healthy permitted reviewer/);
 assert.equal(f.state().reports[0].outcome, "unknown");
 await f.settle(); await f.settle();
 assert.equal(f.calls.length, 1, "unchanged capacity and settled hooks do not retry");
 assert.ok(f.sent.every(s => s.o.triggerTurn === false), "no model wakeup to acknowledge a dispatch gap");
});

test("disposition changes emit review.disposition telemetry", async (t) => {
 const events = [];
 const key = Symbol.for("yunus-pi.health.v1");
 const prev = globalThis[key];
 globalThis[key] = (kind, data) => events.push({ kind, data });
 try {
  const blocked = await fixture(t, { runner: async () => [] });
  await blocked.mutate();
  await blocked.tool({ action: "review" });
  assert.ok(events.some((e) => e.kind === "review.disposition" && e.data.decision === "blocked"));
  const f = await fixture(t);
  await f.mutate();
  await f.tool({ action: "review" });
  await f.tool({
   action: "assess",
   disposition: "accepted",
   reason: "Reviewed current source and relevant test results; no blocking defects.",
  });
  assert.ok(events.some((e) => e.kind === "review.disposition" && e.data.decision === "accepted"));
 } finally {
  if (prev === undefined) delete globalThis[key];
  else globalThis[key] = prev;
 }
});


test('extra reviewer citations retain concrete findings instead of erasing the report', () => {
 const finding = {severity:'blocking',file:'src/window.cpp',detail:'The resize error path retains an old buffer and writes beyond its allocation.'};
 const report = parseReviewReport(JSON.stringify({outcome:'changes',evidence:Array.from({length:9},(_,i)=>`src/window.cpp:${i+1} inspected buffer ownership and the displayed frame path`),findings:[finding],gap:''}), 'correctness');
 assert.equal(report.outcome,'changes'); assert.equal(report.evidence.length,6);
 assert.equal(report.findings[0].detail,finding.detail); assert.equal(report.gap,'');
 const invalid = parseReviewReport(JSON.stringify({outcome:'changes',evidence:report.evidence,findings:[finding,{...finding,file:'../private'}],gap:''}), 'correctness');
 assert.equal(invalid.outcome,'unknown'); assert.equal(invalid.findings.length,1);
 assert.match(invalid.gap,/invalid finding/); assert.ok(!JSON.stringify(invalid).includes('../private'));
 const unavailable = parseReviewReport(JSON.stringify({outcome:'unknown',evidence:[],findings:[],gap:'The display capture could not be read.'}),'interface');
 assert.equal(unavailable.gap,'The display capture could not be read.');
});

test('native games receive interface review before documentation and require actual displayed behavior', () => {
 const aspects=reviewAspects(['src/window.cpp','src/main.cpp','README.md','Makefile'],'Create a pixel art space game on Ubuntu');
 assert.equal(aspects[1].id,'interface');
 assert.match(aspects[1].rubric,/native desktop\/game windows/);
 assert.match(aspects[1].rubric,/Offscreen renders.*do not prove/);
 assert.match(aspects[1].rubric,/independent probe/);
 assert.ok(!reviewAspects(['src/server.cpp'],'Fix server buffer ownership').some(a=>a.id==='interface'));
});

test('an explicit retry can recover refunded capacity while later edits do not auto-retry it', async t => {
 let available=false;
 const f=await fixture(t,{runner:async req=>req.aspects.map(a=>available?pass(a.id):{aspect:a.id,ok:false,text:'',gap:'No permitted reviewer has capacity.',unattempted:true})});
 await f.mutate(); await f.tool({action:'review'});
 await f.mutate('src/value.js','export const value=2;'); await f.settle();
 assert.equal(f.calls.length,1); assert.equal(f.state().status,'unavailable');
 available=true; await f.tool({action:'review',retryReason:'A reviewer slot is now available after the prior job completed.'});
 assert.equal(f.calls.length,2); assert.equal(f.state().rounds,1);
 assert.equal(f.state().reports[0].outcome,'pass'); assert.equal(f.state().status,'awaiting_assessment');
});

test('a long retry explanation is excerpted visibly instead of rejecting the review', async t => {
 let available=false;
 const f=await fixture(t,{runner:async req=>req.aspects.map(a=>available?pass(a.id):{aspect:a.id,ok:false,text:'',gap:'No permitted reviewer has capacity.',unattempted:true})});
 await f.mutate(); await f.tool({action:'review'});
 available=true;
 const retryReason='Corrected the reviewer launch configuration. ' + 'Diagnostic context. '.repeat(90) + 'Confirmed that a reviewer slot is available.';
 const result=await f.tool({action:'review',retryReason});
 assert.equal(f.state().status,'awaiting_assessment');
 assert.equal(f.calls.length,2);
 assert.equal(result.details.retryRationale.inputChars,retryReason.length);
 assert.match(result.details.retryRationale.excerpt,/Corrected the reviewer.*[\s\S]*Middle omitted[\s\S]*slot is available/);
 assert.ok(result.details.retryRationale.excerpt.length<=600);
 assert.equal(JSON.parse(result.content[0].text).retryRationale.coverage,result.details.retryRationale.coverage,'excerpt coverage is visible in the tool result');
 assert.equal(f.calls[1][0].retryReason,undefined,'retry rationale is a local correction gate, not a reviewer instruction');
 assert.ok(!JSON.stringify(f.calls[1][0]).includes('Corrected the reviewer launch configuration.'),'neither raw rationale nor excerpt enters the independent reviewer packet');
 assert.equal(f.tools.quality_review.parameters.args[0].retryReason.args[0].args[0].maxLength,undefined);
});

test('malformed report fields preserve valid blockers as unknown and normalization is stable', () => {
 const finding = {severity:'blocking',file:'src/window.cpp',detail:'The resize handler writes through the previous allocation after replacing its dimensions.'};
 const raw = {outcome:'failure', evidence:{path:'src/window.cpp'}, findings:[{...finding,file:'../private'},finding], gap:''};
 const report = parseReviewReport(JSON.stringify(raw),'runtime');
 assert.equal(report.outcome,'unknown');
 assert.equal(report.findings.length,1);
 assert.equal(report.findings[0].detail,finding.detail);
 assert.match(report.gap,/invalid outcome/);
 assert.deepEqual(parseReviewReport(JSON.stringify(report),'runtime'),report);
 const long = parseReviewReport(JSON.stringify({outcome:'changes',evidence:['src/window.cpp:42 retains a stale allocation.'],findings:[{...finding,detail:finding.detail.repeat(15)}],gap:''}),'runtime');
 assert.equal(long.outcome,'unknown');
 assert.equal(long.findings.length,1);
 assert.equal(long.findings[0].detail.length,900);
 assert.match(long.gap,/detail truncated/);
 const overflow = parseReviewReport(JSON.stringify({outcome:'changes',evidence:['src/window.cpp:42 retains a stale allocation.'],findings:Array.from({length:7},(_,i)=>({...finding,severity:i===6?'blocking':'improvement'})),gap:''}),'runtime');
 assert.equal(overflow.findings[0].severity,'blocking');
 assert.deepEqual(parseReviewReport(JSON.stringify(overflow),'runtime'),overflow);
});

test('review paths share project-relative validation across findings and evidence', () => {
 const invalid = [' C:\\private\\shot.png ', 'C:private.png', '\\\\host\\share\\shot.png', ' /tmp/shot.png ', '..\\shot.png', 'shots/../shot.png', 'shots/evil\npath.png'];
 assert.deepEqual(validReviewEvidence([...invalid,' shots/live.png ']),['shots/live.png']);
 for (const file of invalid) {
  const report=parseReviewReport(JSON.stringify({outcome:'changes',evidence:['src/window.cpp:42 retains a stale allocation.'],findings:[{severity:'blocking',file,detail:'The displayed frame does not reflect the current state.'}],gap:''}),'interface');
  assert.equal(report.outcome,'unknown'); assert.equal(report.findings.length,0);
 }
});

test('new outcome evidence reopens an incomplete same-revision review without a source edit', async t => {
 let ready=false;
 const f=await fixture(t,{runner:async req=>req.aspects.map(a=>ready?pass(a.id):{aspect:a.id,ok:true,text:JSON.stringify({outcome:'unknown',evidence:['src/value.js:1 implements the requested behavior.'],findings:[],gap:'The normal runtime output has not been observed.'})})});
 await f.mutate();
 fs.writeFileSync(path.join(f.dir,'runtime.log'),'initial runtime observation');
 const revision=f.state().revision;
 await f.tool({action:'review',evidence:['runtime.log']});
 await f.tool({action:'assess',disposition:'blocked',reason:'The runtime output is missing and must be observed before acceptance.'});
 await f.tool({action:'review',evidence:['runtime.log']});
 await f.settle();
 assert.equal(f.calls.length,1,'identical missing evidence and settled hooks cannot spend the second round');
 fs.writeFileSync(path.join(f.dir,'runtime.log'),'normal entrypoint exercised and output captured');
 ready=true;
 await f.tool({action:'review',evidence:['runtime.log']});
 assert.equal(f.calls.length,2);
 assert.equal(f.state().revision,revision,'gathering evidence must not require a fake source edit');
 assert.equal(f.state().rounds,2);
 assert.equal(f.state().reports[0].outcome,'pass');
 await f.tool({action:'assess',disposition:'accepted',reason:'Current source and the newly observed runtime output have been reviewed.'});
 assert.equal(f.state().status,'accepted');
});

test('changed evidence cannot exceed the two-round cap or reopen a complete review', async t => {
 const f=await fixture(t);
 await f.mutate(); await f.tool({action:'review'});
 fs.writeFileSync(path.join(f.dir,'runtime.log'),'additional observation');
 await f.tool({action:'review',evidence:['runtime.log']});
 assert.equal(f.calls.length,1);
 const g=await fixture(t,{runner:async req=>req.aspects.map(a=>({aspect:a.id,ok:true,text:JSON.stringify({outcome:'unknown',evidence:[],findings:[],gap:'The display capture remains unavailable for inspection.'})}))});
 await g.mutate(); await g.tool({action:'review'});
 fs.writeFileSync(path.join(g.dir,'runtime.log'),'first observation');
 await g.tool({action:'review',evidence:['runtime.log']});
 fs.writeFileSync(path.join(g.dir,'runtime.log'),'second observation');
 await g.tool({action:'review',evidence:['runtime.log']});
 assert.equal(g.calls.length,2);
 assert.equal(g.state().rounds,2);
 assert.equal(g.state().status,'awaiting_assessment');
 assert.equal(g.state().reports[0].outcome,'unknown');
});

test('bounded evidence normalization never turns whitespace into a source citation', () => {
 const raw={outcome:'pass',evidence:[' '.repeat(701)+'src/value.js:1 has the expected return value.'],findings:[],gap:''};
 const report=parseReviewReport(JSON.stringify(raw),'correctness');
 assert.equal(report.outcome,'pass');
 assert.equal(report.evidence[0],'src/value.js:1 has the expected return value.');
 assert.deepEqual(parseReviewReport(JSON.stringify(report),'correctness'),report);
 const spaced=parseReviewReport(JSON.stringify({outcome:'changes',evidence:['source'+' '.repeat(800)+'citation identifies the faulty state'],findings:[{severity:'blocking',file:'src/value.js',detail:'Bug:'+' '.repeat(950)+'the resize callback writes outside its allocation.'}],gap:''}),'correctness');
 assert.equal(spaced.outcome,'changes');assert.equal(spaced.findings.length,1);
 assert.deepEqual(parseReviewReport(JSON.stringify(spaced),'correctness'),spaced);
});

test('outcome artifacts changed during or after review cannot receive current acceptance', async t => {
 let release,held=true;
 const f=await fixture(t,{runner:async req=>{
  if(held)await new Promise(resolve=>{release=resolve;});
  return req.aspects.map(a=>pass(a.id));
 }});
 await f.mutate();
 const artifact=path.join(f.dir,'runtime.log');fs.writeFileSync(artifact,'old runtime observation');
 const review=f.tool({action:'review',evidence:['runtime.log']});
 while(!release)await new Promise(resolve=>setImmediate(resolve));
 fs.writeFileSync(artifact,'new contradictory observation');release();await review;
 assert.equal(f.state().reports[0].outcome,'unknown');assert.match(f.state().reports[0].gap,/Outcome evidence changed/);
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason:'The source report appeared successful but its output artifact changed.'}),/missing evidence/);
 held=false;await f.tool({action:'review',evidence:['runtime.log']});
 assert.equal(f.calls.length,2);assert.equal(f.state().reports[0].outcome,'pass');
 await f.tool({action:'assess',disposition:'accepted',reason:'The second review observes the current source and outcome artifact.'});
 fs.writeFileSync(artifact,'another contradictory observation');
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason:'The previous pass must not certify an overwritten outcome artifact.'}),/missing evidence/);
 assert.equal(f.state().status,'awaiting_assessment');assert.equal(f.state().reports[0].outcome,'unknown');
 assert.equal(f.state().rounds,2,'freshness invalidation never replenishes the budget');
});

test("accepted assessment names the open aspects and gaps instead of failing blind", async (t) => {
 const gappy = (aspect) => ({
  aspect,
  ok: true,
  text: JSON.stringify({
   outcome: "pass",
   evidence: [
    "src/value.js:1 preserves zero and negative inputs; source checked.",
   ],
   findings: [],
   gap: "Prior content unavailable without a Git history; judged against current source only.",
  }),
 });
 const f = await fixture(t, {
  runner: async (req) => req.aspects.map((a) => gappy(a.id)),
 });
 await f.mutate();
 await f.tool({ action: "review" });
 const err = await f
  .tool({
   action: "assess",
   disposition: "accepted",
   reason: "Reviewed current source and the relevant behavior.",
  })
  .then(
   () => null,
   (e) => e,
  );
 assert.ok(err, "a pass with an open gap must not be accepted");
 assert.match(err.message, /Current independent reviews.*missing evidence/);
 assert.match(err.message, /Open: .*\(gap: Prior content unavailable/);
});

test('launch failure cannot be retried by changing evidence or source; a corrected cause explicitly reopens it', async t => {
 let available=false;
 const f=await fixture(t,{runner:async req=>req.aspects.map(a=>available?pass(a.id):{aspect:a.id,ok:false,gap:'Reviewer launch failed: runtime configuration was missing.'})});
 await f.mutate();fs.writeFileSync(path.join(f.dir,'screen.png'),'synthetic evidence fixture');
 await f.tool({action:'review',evidence:['screen.png']});
 fs.writeFileSync(path.join(f.dir,'screen.png'),'new fixture evidence');
 await f.tool({action:'review',evidence:['screen.png']});
 await f.tool({action:'review'});
 await f.mutate('src/value.js','export const value=2;');await f.settle();
 assert.equal(f.calls.length,1,'neither screenshots nor source repairs fix the reviewer environment');
 assert.equal(f.state().rounds,1);assert.match(f.state().nextAction,/retryReason/);
 assert.ok(f.sent.every(s=>s.o.triggerTurn===false));
 assert.ok(f.state().aspects.every(a=>!Object.hasOwn(a,'rubric')),'parent receipts omit repeated reviewer-only rubrics');
 available=true;
 await f.tool({action:'review',retryReason:'Corrected the missing reviewer runtime configuration and verified the launch.'});
 assert.equal(f.calls.length,2);assert.equal(f.state().reports[0].outcome,'pass');
 await f.tool({action:'assess',disposition:'accepted',reason:'The repaired reviewer inspected the current source and found no blockers.'});
 assert.equal(f.state().status,'accepted');
});

test('source changes during failed review do not erase the infrastructure retry gate', async t => {
 for (const unattempted of [false, true]) {
  let release, started;
  const waiting = new Promise(resolve => started = resolve);
  const f = await fixture(t, { runner: async request => {
   started(); await new Promise(resolve => release = resolve);
   return request.aspects.map(a => ({ aspect: a.id, ok: false, unattempted, gap: 'Reviewer unavailable because the configured runtime could not start.' }));
  } });
  await f.mutate();
  const running = f.tool({ action: 'review' });
  await waiting;
  await f.mutate('src/value.js', 'export const value = 2;');
  release(); await running;
  assert.equal(f.state().status, 'unavailable');
  assert.equal(f.state().rounds, unattempted ? 0 : 1);
  await f.settle();
  assert.equal(f.calls.length, 1, 'a source edit cannot repair unavailable reviewer infrastructure');
  assert.ok(f.sent.every(({ o }) => o.triggerTurn === false));
  await assert.rejects(f.tool({ action: 'assess', disposition: 'accepted', reason: 'This unsupported acceptance must remain rejected.' }), /Current independent reviews/);
  await f.tool({ action: 'assess', disposition: 'blocked', reason: 'Independent review remains unavailable until its runtime is repaired.' });
  assert.equal(f.state().status, 'blocked', 'source changes do not prevent truthful acknowledgement of unavailable infrastructure');
 }
});

test('an aliased ctx.cwd tracks native writes by project-relative name and restores the persisted review on reload', async (t) => {
 // ctx.cwd is a junction/symlink alias of the real project directory, as a
 // Windows workspace or a linked checkout presents it. The receipt may carry
 // either the aliased or the canonical absolute path; both name the same file.
 const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-alias-'));
 const linkDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'quality-link-')), 'alias');
 fs.symlinkSync(realDir, linkDir, 'junction');
 const tools = {}, branch = [];
 const ctx = {
  cwd: linkDir,
  isIdle: () => true,
  hasPendingMessages: () => false,
  sessionManager: { getBranch: () => branch, getSessionId: () => linkDir },
 };
 const api = createQualityReviewLifecycle(
  {
   on: () => {},
   registerTool: (d) => (tools[d.name] = d),
   getActiveTools: () => ['quality_review'],
   appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data: structuredClone(data) }),
   sendMessage: () => {},
  },
  {
   refresh: async () => api.observe(await projectTestFacts(linkDir), false),
   tests: () => ({ need: null }),
   runner: async (req) => req.aspects.map((a) => pass(a.id)),
   context: async () => ({ graph: '', history: [] }),
  },
 );
 t.after(() => {
  api.shutdown();
  fs.rmSync(realDir, { recursive: true, force: true });
  fs.rmSync(path.dirname(linkDir), { recursive: true, force: true });
 });
 api.restore(ctx);
 await api.run(ctx);
 for (let i = 0; i < 3; i++) api.input({ source: 'interactive', text: 'Implement the behavior and verify quality' });
 fs.writeFileSync(path.join(realDir, 'app.js'), 'export const value = 1;');
 api.observe(await projectTestFacts(linkDir), true);
 // Receipt spells the path through the aliased root; tracking is by the
 // project-relative name, exactly once.
 api.result({ toolName: 'write', input: { path: path.join(linkDir, 'app.js') }, isError: false }, ctx);
 assert.deepEqual(api.snapshot().changed, ['app.js'], 'the aliased absolute receipt is tracked under its project-relative name');
 // A second receipt through the canonical root is the same accounted content,
 // so it must not double-count the file.
 api.result({ toolName: 'write', input: { path: path.join(realDir, 'app.js') }, isError: false }, ctx);
 assert.deepEqual(api.snapshot().changed, ['app.js'], 'the canonical receipt names the same file once');
 // Reload: the persisted changed files and disposition are restored, not reset.
 await api.settled({}, ctx);
 const accepted = api.snapshot();
 assert.equal(accepted.status, 'accepted', 'the clean review is accepted before reload');
 const snapshots = branch.filter((entry) => entry.customType === 'quality-review-v1').map((entry) => JSON.stringify(entry.data));
 assert.ok(snapshots.length >= 2, 'the review changed state more than once');
 snapshots.forEach((snapshot, index) => { if (index) assert.notEqual(snapshot, snapshots[index - 1], `snapshot ${index} repeats the one before it`); });
 api.restore(ctx);
 const restored = api.snapshot();
 assert.deepEqual(restored.changed, ['app.js'], 'reload restores the persisted changed files instead of resetting');
 assert.equal(restored.status, 'accepted', 'reload restores the persisted disposition instead of resetting');
});

test('review follow-up budget is reserved while a triggered model turn edits and settles', async t => {
 // Exercise the actual lifecycle with a sendMessage promise that, like the
 // core idle dispatcher, resolves only after the triggered work has finished.
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'review-reentrant-')),sent=[],tools={};
 let api,edit=0;
 const ctx={cwd:dir,isIdle:()=>true,hasPendingMessages:()=>false,sessionManager:{getBranch:()=>[]}};
 const mutate=async()=>{fs.writeFileSync(path.join(dir,'app.js'),`const value=${++edit};`);api.observe(await projectTestFacts(dir),true);};
 api=createQualityReviewLifecycle({on(){},registerTool:d=>tools[d.name]=d,getActiveTools:()=>['quality_review'],appendEntry(){},async sendMessage(message,options){
  sent.push({message,options});assert.ok(sent.length<=3);
  api.message({message:{role:'custom',customType:message.customType}});
  await mutate();await api.settled({},ctx);
 }},{refresh:async()=>api.observe(await projectTestFacts(dir),false),tests:()=>({need:null}),runner:async req=>withBlocker(req)});
 t.after(()=>{api.shutdown();fs.rmSync(dir,{recursive:true,force:true});});
 api.restore(ctx);await api.run(ctx);api.input({source:'interactive',text:'Implement the behavior'});await mutate();
 await api.settled({},ctx);assert.equal(sent.length,3);
 await api.settled({},ctx);assert.equal(sent.length,3,'edits do not replenish acknowledgement turns');
});
test("a test need stuck across settled events escalates to an automatic review with its follow-up", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 f.tests({ need: "assessment" });
 for (let i = 0; i < 3; i++) {
  await f.settle();
  assert.equal(f.calls.length, 0, `deferral ${i + 1} spends no round`);
 }
 assert.equal(f.sent.length, 0);
 await f.settle();
 assert.equal(f.calls.length, 1, "the fourth stuck settle runs the review");
 assert.equal(f.state().rounds, 1);
 assert.equal(f.sent.length, 1, "the escalated round's results reach the agent");
 assert.deepEqual(f.calls[0][0].tests, { need: "assessment" }, "the unresolved need rides along to the reviewers");
});
test("running checks keep gating automatic review without escalation", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 f.tests({ need: "running" });
 for (let i = 0; i < 6; i++) await f.settle();
 assert.equal(f.calls.length, 0, "active verification is progress, not stuckness");
 assert.equal(f.sent.length, 0);
 assert.equal(f.state().rounds, 0);
});
test("a changing test need resets the escalation wait", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 for (const need of ["assessment", "missing", "failed", "assessment", "missing", "failed"]) {
  f.tests({ need });
  await f.settle();
 }
 assert.equal(f.calls.length, 0, "movement in the need restarts the wait");
 assert.equal(f.state().rounds, 0);
});
test("new user input resets the stuck-need escalation wait", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 f.tests({ need: "assessment" });
 await f.settle();
 await f.settle();
 assert.equal(f.calls.length, 0);
 f.api.input({ source: "interactive", text: "keep going" });
 await f.settle();
 await f.settle();
 await f.settle();
 assert.equal(f.calls.length, 0, "three deferrals after fresh input stay silent");
 await f.settle();
 assert.equal(f.calls.length, 1);
});

test('a repair round re-reviews only aspects the delta touches; clean passes carry forward', async (t) => {
 const f = await fixture(t);
 await f.mutate('src/value.js', 'export const value=1;');
 await f.mutate('src/site.css', '.a{color:#111}');
 await f.tool({ action: 'review' });
 assert.deepEqual(f.calls.at(-1)[0].aspects.map(a => a.id).sort(), ['correctness', 'interface']);
 await f.mutate('src/value.js', 'export const value=2;');
 const second = await f.tool({ action: 'review' });
 assert.deepEqual(f.calls.at(-1)[0].aspects.map(a => a.id), ['correctness'], 'interface passed and its files did not change');
 const data = second.details ?? JSON.parse(second.content[0].text);
 const carried = data.reports.find(r => r.aspect === 'interface');
 assert.equal(carried.outcome, 'pass');
 assert.match(carried.evidence[0], /Carried forward from revision/);
});


test('a repair that changes semantic auth mechanics in a generic file re-reviews security instead of carrying it', async (t) => {
 const f = await fixture(t);
 const login = (secret) => `export async function login(u, p) {\n const ok = await verifyPassword(p, u.hash);\n if (!ok) throw new Error('no');\n return jwt.sign({ sub: u.id }, process.env.${secret});\n}`;
 await f.mutate('src/service.js', login('API_SECRET'));
 await f.tool({ action: 'review' });
 assert.ok(f.calls.at(-1)[0].aspects.some(a => a.id === 'security'), 'auth mechanics select security by content, not by name');
 await f.mutate('src/service.js', login('OTHER_SECRET'));
 await f.tool({ action: 'review' });
 assert.ok(f.calls.at(-1)[0].aspects.some(a => a.id === 'security'), 'the earlier security pass must not stand for changed auth mechanics');
});

test('deleting the file that justified a semantic aspect never presents its old pass as current evidence', async (t) => {
 const f = await fixture(t);
 await f.mutate('src/service.js', "export async function login(u, p) {\n const ok = await verifyPassword(p, u.hash);\n if (!ok) throw new Error('no');\n return jwt.sign({ sub: u.id }, process.env.API_SECRET);\n}");
 await f.mutate('src/value.js', 'export const value=1;');
 await f.tool({ action: 'review' });
 assert.ok(f.calls.at(-1)[0].aspects.some(a => a.id === 'security'));
 fs.rmSync(path.join(f.dir, 'src/service.js'));
 await f.mutate('src/value.js', 'export const value=2;');
 const second = await f.tool({ action: 'review' });
 const data = second.details ?? JSON.parse(second.content[0].text);
 const security = data.reports.find(report => report.aspect === 'security');
 assert.ok(!security || !/Carried forward/.test(security.evidence[0] ?? ''), 'a removed file cannot be certified by its earlier pass');
});

for (const reason of ['oversized file', 'aggregate scan budget']) test(`a repair with an ${reason} cannot reuse content-dependent passes`, async (t) => {
 const f = await fixture(t);
 f.api.input({ source: 'interactive', text: 'Check security, interface and runtime performance while implementing this behavior.' });
 if (reason === 'aggregate scan budget') {
  for (let i = 0; i < 8; i++) await f.mutate(`src/padding-${i}.js`, '// padding\n' + ' '.repeat(239900));
 }
 await f.mutate('src/service.js', 'export const value=1;');
 await f.tool({ action: 'review' });
 assert.ok(['security', 'interface', 'runtime'].every(id => f.calls.at(-1)[0].aspects.some(a => a.id === id)));
 await f.mutate('src/service.js', 'export const value=2;\n' + ' '.repeat(reason === 'oversized file' ? 256001 : 100000));
 const second = await f.tool({ action: 'review' });
 const data = second.details ?? JSON.parse(second.content[0].text);
 for (const id of ['security', 'interface', 'runtime']) {
  assert.ok(f.calls.at(-1)[0].aspects.some(a => a.id === id), `${id} coverage is unknown until re-reviewed`);
  assert.ok(!data.reports.find(r => r.aspect === id).evidence.some(e => /Carried forward/.test(e)));
 }
});

test('review parent receipts compact duplicate findings while inspect retains full original evidence', async t => {
  const detail = 'The login handler persists session credentials in browser-visible cookies without HttpOnly protection, allowing injected scripts to capture the token and impersonate the authenticated user.';
  const f = await fixture(t, { runner: async req => req.aspects.map(aspect => ({ aspect: aspect.id, ok: true, text: JSON.stringify({
    outcome: 'changes', evidence: ['src/auth.js:1 reads and persists the authenticated session cookie.'],
    findings: [{ severity: 'blocking', file: 'src/auth.js', detail }], gap: '',
  }) })) });
  await f.mutate('src/auth.js');
  const compact = (await f.tool({ action: 'review' })).details;
  const full = (await f.tool({ action: 'inspect' })).details;
  assert.ok(compact.consolidated.length > 0);
  const duplicate = compact.reports.flatMap(report => report.findings).find(finding => finding.duplicateOf);
  assert.ok(duplicate); assert.ok(duplicate.detail.length < detail.length);
  assert.equal(full.reports.flatMap(report => report.findings).find(finding => finding.id === duplicate.id).detail, detail);
  assert.equal(compact.reports.flatMap(report => report.findings).length, full.reports.flatMap(report => report.findings).length);
  assert.deepEqual(compact.reports.map(report => report.evidence), full.reports.map(report => report.evidence));
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
});

test("work after an accepted revision keeps one review round instead of forcing a waiver", async (t) => {
 // Live 2026-09-27: both rounds went to revision 1; after it was accepted the
 // session built a new feature (r4-r12) that could never be reviewed.
 const f = await fixture(t);
 await f.mutate();
 await f.tool({ action: "review" });
 await f.mutate("src/value.js", "export const value=2;");
 await f.tool({ action: "review" });
 assert.equal(f.state().rounds, 2);
 await f.tool({ action: "assess", disposition: "accepted", reason: "Reviewed current source and relevant test results; no blocking defects." });
 await f.mutate("src/value.js", "export const value=3;");
 assert.equal(f.state().status, "pending", "new work after acceptance is reviewable");
 await f.tool({ action: "review" });
 assert.equal(f.calls.length, 3);
 await f.mutate("src/value.js", "export const value=4;");
 assert.equal(f.state().status, "budget_exhausted", "unaccepted repair churn still exhausts the budget");
});

test('a rejected assessment names the single next call instead of two contradictory instructions',async t=>{
 const f=await fixture(t);f.api.input({source:'interactive',text:'Fix authentication token validation'});
 await f.mutate('src/value.js','export const value=1;');
 const reason='Looked at the change and it appears complete to the parent session.';
 await assert.rejects(f.tool({action:'assess',disposition:'accepted',reason}),/must be resolved; record blocked when unavailable\..*Next: call quality_review with action "review"/s,'no review exists for this revision: run one');
 await assert.rejects(f.tool({action:'assess',disposition:'blocked',reason}),/quality_review action "review"/,'blocked is not yet valid, and the message says which call is');
});

test("a clean review with resolved checks is accepted by the harness without a model turn", async (t) => {
 const f = await fixture(t);
 await f.mutate();
 await f.settle();
 assert.equal(f.calls.length, 1);
 assert.equal(f.state().status, "accepted");
 assert.match(f.state().reason, /Recorded by the harness/);
 assert.equal(f.sent.filter((entry) => entry.m.customType === "quality-review-followup").length, 0, "no follow-up turn is spent on calling assess");
 assert.equal(f.sent.filter((entry) => entry.o?.triggerTurn).length, 0);
 const note = f.sent.find((entry) => entry.m.customType === "harness-activity");
 assert.ok(note && note.m.excludeFromContext === true && note.o.triggerTurn === false, "the acceptance is visible but never enters model context");
 assert.equal(f.api.notice(), "", "an accepted revision carries no review instruction");
 await f.settle();
 assert.equal(f.sent.filter((entry) => entry.m.customType === "harness-activity").length, 1, "acceptance is recorded once");
 await f.mutate("src/value.js", "export const value=2;");
 assert.equal(f.state().status, "pending", "a later edit reopens the review");
});

test("automatic acceptance needs every reviewer clean, cited and the checks resolved", async (t) => {
 const quiet = async (f) => { await f.mutate(); await f.settle(); return f; };
 const blocker = await quiet(await fixture(t, { runner: withBlocker }));
 assert.equal(blocker.state().status, "awaiting_assessment", "a blocking finding needs the model");
 const missing = await quiet(await fixture(t, { runner: async (req) => req.aspects.map((a, i) => (i === 0 ? { aspect: a.id, ok: false, gap: "reviewer did not return" } : pass(a.id))) }));
 assert.notEqual(missing.state().status, "accepted", "an aspect without a verdict is a limit, not a pass");
 const uncited = await quiet(await fixture(t, { runner: async (req) => req.aspects.map((a) => ({ aspect: a.id, ok: true, text: JSON.stringify({ outcome: "pass", evidence: [], findings: [], gap: "" }) })) }));
 assert.notEqual(uncited.state().status, "accepted", "a pass with no cited evidence is not accepted");
 const stuck = await fixture(t);
 await stuck.mutate();
 stuck.tests({ need: "missing" });
 await stuck.settle();
 assert.notEqual(stuck.state().status, "accepted", "unresolved checks defer review and acceptance");
 const blockedChecks = await fixture(t);
 await blockedChecks.mutate();
 blockedChecks.tests({ need: null, assessment: { disposition: "blocked" } });
 await blockedChecks.settle();
 assert.notEqual(blockedChecks.state().status, "accepted", "an explicit test blocker keeps the model in the loop");
});

test("the settled hook waits for work that will resume the session; the watchdog join keeps its own cadence", async (t) => {
 const previous = globalThis[CONTINUATION_SOURCES];
 globalThis[CONTINUATION_SOURCES] = [];
 t.after(() => { globalThis[CONTINUATION_SOURCES] = previous; });
 let running = true;
 const waiting = async () => {
  const f = await fixture(t);
  registerContinuationSource({ name: "background tasks", session: f.ctx.sessionManager, pending: () => (running ? ["Render film (b84f) will automatically resume this session when it finishes"] : []) });
  await f.mutate();
  return f;
 };
 const hook = await waiting();
 await hook.api.settled({ type: "agent_settled" }, hook.ctx);
 assert.equal(hook.calls.length, 0, "no review round is spent on a tree that is about to change");
 assert.equal(hook.sent.length, 0);
 running = false;
 await hook.api.settled({ type: "agent_settled" }, hook.ctx);
 assert.equal(hook.calls.length, 1, "the review runs once the session is really finishing");
 assert.equal(hook.state().status, "accepted");
 running = true;
 const watchdog = await waiting();
 await watchdog.api.settled({}, watchdog.ctx);
 assert.equal(watchdog.calls.length, 1, "the watchdog join is not a settled hook and still reaches the shared owner");
});
test("a large first scan hashes the rest later, and only from the bytes discovery saw", async (t) => {
 const f = await fixture(t);
 for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(f.dir, `part${String(i).padStart(3, "0")}.js`), `export const v = ${i};\n`);
 const facts = await projectTestFacts(f.dir);
 f.api.observe(facts, false);
 // Both files are past the share hashed before the scan returns.
 const [touched, raced] = Object.keys(facts.reviewSources).slice(-2);
 // Written before its hash lands: the new bytes must not become the reference.
 fs.writeFileSync(path.join(f.dir, raced), "export const v = 'raced';\n");
 // Each background chunk hashes at least one file and queues the next with setImmediate, so one yield per file drains them all, however busy the machine is.
 for (let i = 0; i < 400; i++) await new Promise((done) => setImmediate(done));
 const later = new Date(Date.now() + 3000);
 fs.utimesSync(path.join(f.dir, touched), later, later);
 f.api.observe(await projectTestFacts(f.dir), true);
 assert.deepEqual(f.state().changed, [raced]);
});
