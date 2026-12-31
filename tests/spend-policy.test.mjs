import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.dirname);
const gs = await jiti.import('../agent/extensions/lib/goal-state.ts');
const cc = await jiti.import('../agent/extensions/lib/course-check.ts');
const overrun = await jiti.import('../agent/extensions/lib/output-overrun.ts');
const cold = await jiti.import('../agent/extensions/lib/cold-resume.ts');

const goalWith = (text = 'Ship the exporter\n- C1: export CSV') => gs.createGoal(text);
const judgeOf = (looping, offTrack) => async () => ({ ok: true, answers: { looping: { type: 'noul', noul: looping }, offTrack: { type: 'noul', noul: offTrack } }, usage: { model: 'm', inputTokens: 1, ms: 1, cached: false } });
const input = (facts = new cc.CourseWatch().facts()) => ({ request: 'Fix the failing test', openCriteria: ['C1: fix it'], calls: [], usd: 5.1, minutes: 74, facts });

test('course check: typed verdicts, and a missing or slow decision model is on track with its cause', async () => {
  assert.equal((await cc.runCourseCheck(judgeOf(0.1, 0.1), input())).verdict, 'on_track');
  assert.equal((await cc.runCourseCheck(judgeOf(0.1, 0.95), input())).verdict, 'off_track');
  assert.equal((await cc.runCourseCheck(judgeOf(0.95, 0.1), input())).verdict, 'looping');
  const none = await cc.runCourseCheck(undefined, input());
  assert.deepEqual([none.verdict, none.judged, none.missing], ['on_track', false, 'no decision model is available']);
  const hung = await cc.runCourseCheck(() => new Promise(() => {}), input(), AbortSignal.timeout(30));
  assert.deepEqual([hung.verdict, hung.judged], ['on_track', false]);
  const broken = await cc.runCourseCheck(async () => { throw new Error('boom'); }, input());
  assert.equal(broken.verdict, 'on_track');
  assert.equal((await cc.runCourseCheck(judgeOf(5, 'x'), input())).verdict, 'on_track', 'invalid scores fall open');
});

test('course notices: plain wording that never reads like a stop', () => {
  assert.equal(cc.checkpointNotice(5.1, 74, { verdict: 'on_track', reason: '2 checks passed', judged: true }), 'Checkpoint at $5.10 / 1 h 14 min: on track (2 checks passed).');
  assert.match(cc.sanityPauseNotice(5.12, 190, 'no verified progress'), /^Sanity check at \$5\.12 after 3 h 10 min: no verified progress\. Nothing is lost; \/goal resume continues\./);
  assert.match(cc.ceilingNotice(25, 25.4, 245, 40), /^Goal paused at its \$25 ceiling \(\$25\.40 spent, 4 h 5 min, last progress 40 min ago\)\. Nothing is lost; \/goal resume continues/);
  for (const text of [cc.offTrackSteer('x'), cc.loopingSteer('x')]) assert.doesNotMatch(text, /time left|wrap|report what is done|budget/i);
});

test('checkpoints: spend doubles, time repeats, the digest stays small', () => {
  const limits = { softMinutes: 60, softUsd: 5 };
  let checkpoint = cc.firstCheckpoint(limits);
  assert.equal(cc.checkpointDue(checkpoint, 4.9, 10), undefined);
  assert.equal(cc.checkpointDue(checkpoint, 5.1, 10), 'spend');
  checkpoint = cc.advanceCheckpoint(checkpoint, limits, 5.1, 10);
  assert.equal(checkpoint.nextUsd, 10);
  assert.equal(cc.checkpointDue(checkpoint, 9.9, 10), undefined);
  checkpoint = cc.advanceCheckpoint(cc.advanceCheckpoint(checkpoint, limits, 10.5, 10), limits, 20.5, 10);
  assert.equal(checkpoint.nextUsd, 40, 'it keeps doubling past the spend reached');
  assert.equal(cc.checkpointDue(cc.firstCheckpoint({ softMinutes: 0, softUsd: 0 }), 1000, 10000), undefined, 'both limits off: never due');
  const watch = new cc.CourseWatch();
  for (let i = 0; i < 40; i++) watch.record('bash', { command: 'x'.repeat(500) }, true);
  const digest = cc.courseDigest({ ...input(watch.facts()), request: 'r'.repeat(5000), openCriteria: Array(20).fill('c'.repeat(300)), calls: watch.recentCalls() });
  assert.ok(JSON.stringify(digest).length <= 2500, `digest is ${JSON.stringify(digest).length} chars`);
});

test('spiral triggers: five errors in a row, the same failing call three times, spend without strong progress', () => {
  const errors = new cc.CourseWatch();
  errors.begin(0);
  for (let i = 0; i < 4; i++) errors.record('bash', { command: `c${i}` }, true);
  assert.equal(errors.spiral(0), undefined);
  errors.record('bash', { command: 'c4' }, true);
  assert.ok(errors.spiral(0), '5 errors in a row');
  const same = new cc.CourseWatch();
  same.begin(0);
  for (let i = 0; i < 3; i++) same.record('bash', { command: 'make test' }, true);
  assert.ok(same.spiral(0), 'the same failing call 3 times');
  const money = new cc.CourseWatch();
  money.begin(0);
  money.record('read', { path: 'a' }, false);
  assert.equal(money.spiral(cc.SPIRAL_USD - 0.1), undefined);
  assert.equal(money.spiral(cc.SPIRAL_USD + 0.1)?.spend, true, 'the spend trigger since the last strong progress');
  money.progress('evidence', cc.SPIRAL_USD + 0.1);
  assert.equal(money.spiral(cc.SPIRAL_USD + 1), undefined, 'strong progress resets the spend clock');
  assert.equal(money.facts().evidence, 1);
});

test('a spend figure that is not a number never becomes the baseline of the spend trigger', () => {
  const watch = new cc.CourseWatch();
  watch.begin(Number.NaN);
  watch.begin(1);
  watch.record('read', { path: 'a' }, false);
  assert.equal(watch.spiral(cc.SPIRAL_USD + 0.9), undefined, 'under the trigger since the first real figure');
  assert.equal(watch.spiral(cc.SPIRAL_USD + 1.1)?.reason, `$${(cc.SPIRAL_USD + 0.1).toFixed(2)} spent since the last verified progress`);
  watch.progress('check', Number.NaN);
  assert.equal(watch.spiral(Number.NaN), undefined);
  assert.equal(watch.spiral(50), undefined, 'progress at an unknown spend leaves no baseline to measure from');
});

test('stop gate: weak progress is counted, a course check decides, fresh evidence keeps a long goal active', () => {
  const stop = { lastStop: 'stop', hasPendingMessages: false };
  let goal = goalWith();
  goal = gs.stopGate(goal, stop).goal;
  goal = gs.stopGate(goal, stop).goal;
  assert.equal(gs.stalledContinuations(goal), 1 + 1 - 1 + 1, 'two continuations without evidence are counted');
  const looping = gs.stopGate(goal, { ...stop, course: { verdict: 'looping', reason: 'same call failed 3 times' } });
  assert.equal(looping.goal.status, 'blocked');
  assert.match(looping.goal.note, /going in circles \(same call failed 3 times\)/);
  const onTrack = gs.stopGate(goal, { ...stop, course: { verdict: 'on_track' } });
  assert.equal(onTrack.goal.status, 'active');
  assert.ok(onTrack.nudge);
  const off = gs.stopGate(goal, { ...stop, course: { verdict: 'off_track', reason: 'edits are unrelated' } });
  assert.match(off.nudge, /Course check: edits are unrelated\. Re-read the request/);
  const blind = gs.stopGate(goal, { ...stop, course: { verdict: 'unavailable' } });
  assert.equal(blind.goal.status, 'active', 'two stalls without a decision model keep going');
  const strong = gs.recordEvidence(goal, goal.criteria[0].id, 'met', 'npm test: 12 passed, exit 0').goal;
  assert.equal(gs.stalledContinuations(strong), 0, 'new evidence is strong progress');
  const continued = gs.stopGate({ ...strong, nudges: 40 }, stop);
  assert.equal(continued.goal.status, 'active');
  assert.match(continued.nudge, /continuation 41/);
  assert.equal(continued.goal.stalls, 0);
});

test('stop gate: an output-limit or provider-error stop gets one continuation, then the cause', () => {
  const goal = goalWith();
  const first = gs.stopGate(goal, { lastStop: 'length', hasPendingMessages: false });
  assert.ok(first.nudge && first.goal.status === 'active');
  assert.match(first.notice.text, /output limit/i);
  const second = gs.stopGate(first.goal, { lastStop: 'length', hasPendingMessages: false });
  assert.equal(second.goal.status, 'blocked');
  assert.match(second.goal.note, /output limit/i);
  const error = gs.stopGate(first.goal, { lastStop: 'error', lastError: '529 overloaded', hasPendingMessages: false });
  assert.equal(error.goal.status, 'active', 'a transient overload after an overrun is recoverable');
  assert.match(error.notice.text, /529 overloaded/);
  const repeated = gs.stopGate(error.goal, { lastStop: 'error', lastError: '529 overloaded', hasPendingMessages: false });
  assert.equal(repeated.goal.status, 'blocked');
  assert.match(repeated.goal.note, /529 overloaded/);
});

test('goal spend is measured from the baseline kept in the goal, across restore, and the ceiling is raised by a step on resume', () => {
  let goal = gs.withSpendBaseline(goalWith(), 40);
  assert.equal(goal.spendBaseline, 40);
  assert.equal(gs.withSpendBaseline(goal, 99).spendBaseline, 40, 'a resumed goal keeps its baseline');
  const restored = JSON.parse(JSON.stringify(goal));
  assert.equal(gs.goalSpend(restored, 43), 3, 'spend from before the goal never counts');
  assert.equal(gs.goalSpend(gs.createGoal('x'), 43), undefined, 'no baseline, no number');
  assert.equal(gs.goalCeiling(goal, 25), 25);
  assert.equal(gs.goalCeiling(goal, 0), undefined, 'ceiling 0 is off');
  assert.equal(gs.raiseCeiling(goal, 25, 10), goal, 'under the ceiling nothing changes');
  const raised = gs.raiseCeiling(goal, 25, 25.4);
  assert.equal(gs.goalCeiling(raised, 25), 50);
});

test('goal resume message is short and keeps the marker, open criteria, standards and the note', () => {
  const goal = goalWith('Ship the exporter\n- C1: export CSV\n- C2: handle unicode');
  const text = gs.goalResumeMessage(goal, ['verify-before-done', 'secure-code'], 'focus on unicode first');
  assert.ok(text.startsWith(`[goal-tracked ${goal.id}] Goal: Ship the exporter`));
  assert.match(text, /Acceptance criteria still open \(\d+ of \d+\):/);
  assert.match(text, /Standards in force: verify-before-done, secure-code/);
  assert.match(text, /The user's note on resuming: focus on unicode first/);
  assert.ok(text.length < 1500, `${text.length} chars`);
  assert.doesNotMatch(gs.goalResumeMessage(goal, [], undefined), /note on resuming|Standards in force/);
});

test('reasoning overrun: only a length stop with no text and no tool call, thinking steps down one level', () => {
  const reply = (stopReason, content) => ({ role: 'assistant', stopReason, content });
  assert.equal(overrun.isReasoningOverrun(reply('length', [{ type: 'thinking', thinking: 'hmm' }])), true);
  assert.equal(overrun.isReasoningOverrun(reply('length', [])), true);
  assert.equal(overrun.isReasoningOverrun(reply('length', [{ type: 'text', text: 'partial answer' }])), false);
  assert.equal(overrun.isReasoningOverrun(reply('length', [{ type: 'toolCall', name: 'bash', arguments: {} }])), false, 'the agent loop handles length with tool calls');
  assert.equal(overrun.isReasoningOverrun(reply('stop', [])), false);
  assert.equal(overrun.lowerThinking('max'), 'xhigh');
  assert.equal(overrun.lowerThinking('xhigh'), 'high');
  assert.equal(overrun.lowerThinking('off'), undefined, 'nothing lower than off');
  assert.equal(overrun.MAX_OVERRUN_RECOVERIES, 2);
  assert.match(overrun.OVERRUN_FOLLOW_UP, /^\[harness\] Your last reply spent the whole output limit on reasoning and produced no answer\./);
  assert.match(overrun.overrunNotice('high'), /whole output limit on reasoning.*high thinking/);
});

test('cold resume folds only when re-reading the history costs more than $0.05', () => {
  const model = (input) => ({ provider: 'x', id: 'y', cost: { input } });
  assert.equal(cold.COLD_RESUME_FOLD_USD, 0.05);
  assert.equal(cold.foldOnColdResume(92_000, model(0.14)), false, '92k tokens at $0.14 per 1M is about a cent');
  assert.equal(cold.foldOnColdResume(92_000, model(3)), true, '92k tokens at $3 per 1M is about 28 cents');
  assert.equal(cold.foldOnColdResume(92_000, {}), false, 'a route with no price costs nothing to re-read; the window fraction still applies elsewhere');
});
