import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {register} from 'node:module';
import {pathToFileURL} from 'node:url';
const root=path.resolve(import.meta.dirname,'..');
const agent=[path.join(root,'agent'),path.resolve(root,'..')].find(p=>fs.existsSync(path.join(p,'extensions/lib/user-words.ts')));
const schema='data:text/javascript,'+encodeURIComponent('export const Type=new Proxy({}, {get:()=>()=>({})});');
register('data:text/javascript,'+encodeURIComponent(`export function resolve(n,c,next){return n==='typebox'?{url:${JSON.stringify(schema)},shortCircuit:true}:next(n,c);}`),import.meta.url);
const load=file=>import(pathToFileURL(path.join(agent,'extensions',file)));
const {userWords,splitDemands,clip,TOTAL}=await load('lib/user-words.ts');
const {default:compactionUserWords}=await load('compaction-user-words.ts');

let seq=0;
const id=()=>`e${++seq}`;
const userEntry=text=>({type:'message',id:id(),parentId:null,timestamp:'2026-12-17T00:00:00.000Z',message:{role:'user',content:[{type:'text',text}],timestamp:0}});
const assistantEntry=text=>({type:'message',id:id(),parentId:null,timestamp:'2026-12-17T00:00:00.000Z',message:{role:'assistant',content:[{type:'text',text}],timestamp:0}});
const customEntry=(customType,content)=>({type:'custom_message',id:id(),parentId:null,timestamp:'2026-12-17T00:00:00.000Z',customType,content,display:false});
const compaction=firstKeptEntryId=>({type:'compaction',id:'compaction-1',parentId:null,timestamp:'2026-12-17T00:00:00.000Z',summary:'model summary',firstKeptEntryId,tokensBefore:1000});

// A long brief: 30 numbered demands, each with one or two continuation lines, between long prose paragraphs.
const prose=(tag,n)=>Array.from({length:n},(_,i)=>`${tag} paragraph ${i} ${'lorem ipsum dolor sit amet '.repeat(200)}`.trim()).join('\n\n');
const demands=Array.from({length:30},(_,i)=>{
  const n=i+1;
  return [`${n}. Demand ${n} token D${n}-MARK: deliver the export for region ${n} with the exact totals.`,`   Keep the audit column for region ${n}.`,...(n%3===0?[`   Check region ${n} against the ledger before reporting.`]:[])].join('\n');
});
const briefText=[prose('Opening',6),'Requirements in order:',...demands,prose('Closing',4)].join('\n\n');
const laterWithNumbers=['Also, for the follow-up:\n1. Add a dark-mode toggle LATER-A.\n2. Fix the footer LATER-B.\n\nThanks.', 'Please go on with item 2 LATER-C. '.repeat(10)];

function branchFixture(){
  const goal=userEntry('[goal-tracked g1] Goal: Ship the export tool GOAL-OBJECTIVE\n\nAcceptance criteria (refine with goal({action:"criteria", items:[…]}) if they miss something; keep it to what the user asked):\n- c1: builds\n\nWork autonomously until all are verified with evidence.');
  const entries=[
    userEntry(briefText),
    assistantEntry('ok'),
    customEntry('background-completion-wake','BACKGROUND-WAKE-TEXT finished task 7'),
    customEntry('reminders','REMINDER-TEXT drink water'),
    goal,
    userEntry('[goal g1, continuation 2] keep going CONTINUATION-TEXT'),
    userEntry('Reminder context <system-reminder>SYSTEM-REMINDER-TEXT</system-reminder>please keep the audit column.'),
    userEntry(laterWithNumbers[0]),
    assistantEntry('done'),
    userEntry(laterWithNumbers[1]),
  ];
  const kept=userEntry('KEPT-AFTER-COMPACTION keep this in context');
  entries.push(kept, assistantEntry('after'), compaction(kept.id));
  return entries;
}

test('every numbered demand appears whole and the output stays bounded', () => {
  const branch=branchFixture();
  const words=userWords(branch);
  assert.ok(words, 'a compaction yields words');
  for (const demand of demands) assert.ok(words.text.includes(demand), `demand kept whole: ${demand.slice(0,40)}`);
  for (const later of ['1. Add a dark-mode toggle LATER-A.','2. Fix the footer LATER-B.']) assert.ok(words.text.includes(later));
  assert.ok(words.text.length <= TOTAL + 400, `length ${words.text.length} within TOTAL plus header`);
  assert.ok(words.text.length > TOTAL * 0.9, `prose fills the budget: ${words.text.length}`);
  assert.ok(words.text.includes('characters left out'), 'clipped prose says so');
  assert.ok(words.text.includes('Demand 30 token D30-MARK'));
});

test('machine-written messages, reminders and kept entries do not appear', () => {
  const words=userWords(branchFixture());
  for (const forbidden of ['BACKGROUND-WAKE-TEXT','REMINDER-TEXT','CONTINUATION-TEXT','SYSTEM-REMINDER-TEXT','Acceptance criteria','Work autonomously','KEPT-AFTER-COMPACTION']) assert.ok(!words.text.includes(forbidden), forbidden);
  assert.ok(words.text.includes('GOAL-OBJECTIVE'), 'a goal kickoff keeps its objective');
  assert.ok(words.text.includes('please keep the audit column.'), 'the user words around a reminder are kept');
});

test('identical text for identical branches, including after a JSON round-trip', () => {
  const branch=branchFixture();
  const first=userWords(branch).text, second=userWords(branch).text;
  assert.equal(first, second);
  const restored=JSON.parse(JSON.stringify(branch));
  assert.equal(userWords(restored).text, first);
});

test('numbered demands alone beyond TOTAL keep the newest that fit and count the rest', () => {
  const items=Array.from({length:300},(_,i)=>`${i+1}. Item ${i+1} ${'x'.repeat(90)}`);
  const words=userWords([userEntry(items.join('\n')),compaction(undefined)]);
  assert.ok(words.text.includes('300. Item 300'));
  assert.ok(!words.text.includes('1. Item 1 '));
  const left=/\((\d+) earlier numbered demands left out\)/.exec(words.text);
  assert.ok(left, 'the omission is stated');
  assert.equal(Number(left[1]) + items.filter(line=>words.text.includes(line)).length, 300);
  assert.ok(words.text.length <= TOTAL + 400);
});

test('a branch without a compaction gives undefined', () => {
  assert.equal(userWords([userEntry('no compaction here')]), undefined);
});

test('bullets continue a numbered list; prose and stray bullets do not', () => {
  const segs=splitDemands('Intro line\n1. First demand\n   wrapped line\n- second bullet\n\nClosing prose\n- stray bullet');
  assert.deepEqual(segs.map(s=>[s.item, s.text]), [
    [false,'Intro line'],
    [true,'1. First demand\n   wrapped line'],
    [true,'- second bullet'],
    [false,'Closing prose\n- stray bullet'],
  ]);
});

test('clip keeps both ends and stays within its limit', () => {
  const text='a'.repeat(500)+'b'.repeat(500);
  const out=clip(text,200);
  assert.ok(out.length<=200);
  assert.ok(out.startsWith('a') && out.endsWith('b'));
  assert.equal(clip('short',200),'short');
});

test('the extension appends the words to the compaction summary and keeps them stable', () => {
  const handlers=new Map();
  compactionUserWords({on:(name,fn)=>handlers.set(name,fn)});
  const branch=branchFixture();
  const ctx={sessionManager:{getBranch:()=>branch}};
  const context=handlers.get('context');
  const messages=[{role:'compactionSummary',summary:'model summary',tokensBefore:1,timestamp:0},{role:'user',content:[],timestamp:0}];
  const a=context({messages},ctx).messages[0].summary;
  const b=context({messages},ctx).messages[0].summary;
  assert.equal(a,b);
  assert.ok(a.startsWith('model summary\n\nThe user'));
  assert.ok(a.includes('D30-MARK'));
  assert.equal(context({messages:[{role:'user',content:[],timestamp:0}]},ctx), undefined);
  assert.equal(messages[0].summary,'model summary', 'the input is not mutated');
});
