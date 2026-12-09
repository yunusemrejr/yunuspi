import test from 'node:test';
import assert from 'node:assert/strict';
import {createJiti} from 'jiti';

const jiti = createJiti(import.meta.dirname);
const {declinedKinds, withoutDeclined, evidenceKindOf} = await jiti.import('../agent/extensions/lib/declined-evidence.ts');

let sessions = 0;
const user = (text) => ({type: 'message', message: {role: 'user', content: [{type: 'text', text}]}});
const world = (...messages) => {
  const notes = [], entries = [];
  const id = `declined-${++sessions}`;
  const ctx = {sessionManager: {getBranch: () => messages.map(user), getSessionId: () => id}, ui: {notify: (text, level) => notes.push({text, level})}};
  return {ctx, notes, entries, pi: {appendEntry: (type, data) => entries.push({type, data})}};
};
const judgeSaying = (probabilities, calls = []) => async (site, state, questions) => {
  calls.push({site, state, questions});
  const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
  return {ok: true, answers: {stance: {type: 'choice', choice, probabilities}}, usage: {inputTokens: 1, cached: false}};
};

test('an explicit refusal in the user\'s own words lifts that kind, tells the user once and records why', async () => {
  const w = world('make the landing page, no screenshots please');
  const calls = [];
  const judge = judgeSaying({declined: 0.95, required: 0.05}, calls);
  assert.deepEqual([...await declinedKinds(w.ctx, w.pi, ['rendered-page'], {judge})], ['rendered-page']);
  assert.deepEqual([...await declinedKinds(w.ctx, w.pi, ['rendered-page'], {judge})], ['rendered-page']);
  assert.equal(calls.length, 1, 'one question per kind and set of messages');
  assert.deepEqual(calls[0].state.userMessages, ['make the landing page, no screenshots please'], 'only the user\'s typed words are evidence');
  assert.deepEqual(w.notes, [{text: 'Skipped the rendered-page check: you asked not to do it.', level: 'info'}], 'told once');
  assert.equal(w.entries.length, 1);
  assert.equal(w.entries[0].data.kind, 'rendered-page');
});

test('a demand stays in force when the answer is "required", doubtful, absent or there is nothing the user typed', async () => {
  for (const judge of [judgeSaying({declined: 0.1, required: 0.9}), judgeSaying({declined: 0.6, required: 0.4}), async () => ({ok: false, skipped: 'disabled'}), async () => { throw Error('transport down'); }]) {
    const w = world('please add tests for the parser');
    assert.equal((await declinedKinds(w.ctx, w.pi, ['tests'], {judge})).size, 0);
    assert.deepEqual(w.notes, []);
  }
  const empty = world();
  const calls = [];
  assert.equal((await declinedKinds(empty.ctx, empty.pi, ['review'], {judge: judgeSaying({declined: 1, required: 0}, calls)})).size, 0);
  assert.equal(calls.length, 0, 'no typed message, no question');
});

test('a new message from the user is a new question, an answer is never reused across kinds', async () => {
  const calls = [];
  const judge = judgeSaying({declined: 0.9, required: 0.1}, calls);
  const w = world('skip the tests');
  await declinedKinds(w.ctx, w.pi, ['tests', 'review'], {judge});
  assert.equal(calls.length, 2);
  const again = world('skip the tests', 'actually run them');
  again.ctx.sessionManager.getSessionId = w.ctx.sessionManager.getSessionId;
  await declinedKinds(again.ctx, again.pi, ['tests'], {judge});
  assert.equal(calls.length, 3, 'the same session with another message asks again');
});

test('only proof the user may decline is lifted: taste, deliverables and the goal\'s own criteria stay', async () => {
  assert.equal(evidenceKindOf({source: 'creative', id: 'x'}), 'rendered-page');
  assert.equal(evidenceKindOf({source: 'project-tests', id: 'x'}), 'tests');
  assert.equal(evidenceKindOf({source: 'goal', id: 'writes'}), undefined, 'skipping the project\'s tests does not excuse the build, check or run its file changes still owe');
  assert.equal(evidenceKindOf({source: 'quality-review', id: 'x'}), 'review');
  assert.equal(evidenceKindOf({source: 'goal', id: 'C1'}), undefined);
  assert.equal(evidenceKindOf({source: 'creative', id: 'x', requiresUserWaiver: true}), undefined, 'a receipt only the user may waive is never lifted here');
  const w = world('no screenshots, no tests');
  const receipts = [{source: 'creative', id: 'a'}, {source: 'project-tests', id: 'b'}, {source: 'taste', id: 'c', requiresUserWaiver: true}, {source: 'goal', id: 'C1'}, {source: 'subagents', id: 'd'}];
  const kept = await withoutDeclined(w.ctx, w.pi, receipts, {judge: judgeSaying({declined: 0.97, required: 0.03})});
  assert.deepEqual(kept.map(r => r.id), ['c', 'C1', 'd']);
});
