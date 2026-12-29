import test from 'node:test';
import assert from 'node:assert/strict';
import { createConversation, applyAgentEvent, shortReason } from '../desktop/renderer/conversation.mjs';
import { describeTurn, counterText, countdownLeft, isLive, lineName } from '../desktop/renderer/status-line.mjs';
import { createTicker } from '../desktop/renderer/ticker.mjs';
import { desktopEvent } from '../core/coding-agent/src/modes/rpc/desktop-projection.js';

const feed = (state, ...events) => events.reduce((acc, event) => applyAgentEvent(acc, event), state);
const line = (state, extra = {}) => describeTurn({ state, session: {}, busy: state.busy, ...extra });

test('each live state follows its own event', () => {
  const state = createConversation();
  feed(state, { type: 'agent_start' });
  assert.equal(line(state).text, 'Working');
  feed(state, { type: 'message_start', message: { role: 'assistant', content: [] } }, { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hm' } });
  assert.equal(line(state).kind, 'thinking');
  feed(state, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok', contentIndex: 1 } });
  assert.equal(line(state).kind, 'writing');
  feed(state, { type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: {} });
  assert.deepEqual([line(state).kind, line(state).text], ['tool', 'Running bash']);
  feed(state, { type: 'tool_execution_start', toolCallId: 'b', toolName: 'read', args: {} }, { type: 'tool_execution_start', toolCallId: 'c', toolName: 'grep', args: {} });
  assert.equal(line(state).text, 'Running 3 tools');
  feed(state, { type: 'tool_execution_end', toolCallId: 'a', toolName: 'bash', result: {} }, { type: 'tool_execution_end', toolCallId: 'b', toolName: 'read', result: {} }, { type: 'tool_execution_end', toolCallId: 'c', toolName: 'grep', result: {} });
  assert.notEqual(line(state).kind, 'tool');
  feed(state, { type: 'auto_compaction_start' });
  assert.equal(line(state).text, 'Making room in context');
  assert.equal(line(state, { waiting: true }).text, 'Waiting for you');
});

test('a retry counts down from its own delay and names the shortened reason', () => {
  const state = createConversation();
  feed(state, { type: 'agent_start' }, { type: 'auto_retry_start', attempt: 2, maxAttempts: 5, delayMs: 8000, errorMessage: '429 Too Many Requests: slow down' });
  const retrying = line(state);
  assert.equal(retrying.kind, 'retrying');
  assert.equal(retrying.detail, 'attempt 2 of 5, rate limit');
  assert.equal(counterText(retrying, retrying.from), 'in 8 s');
  assert.equal(counterText(retrying, retrying.from + 5500), 'in 3 s');
  assert.equal(counterText(retrying, retrying.until + 10), 'now');
  assert.equal(countdownLeft(retrying, retrying.from + 4000), 0.5);
  assert.equal(isLive(retrying), true);
  assert.equal(lineName(retrying), 'Retrying, attempt 2 of 5, rate limit');
  feed(state, { type: 'auto_retry_end' });
  assert.notEqual(line(state).kind, 'retrying');
});

test('a turn that ended is Done, Stopped or Failed, and a stored interruption keeps its reason', () => {
  const done = feed(createConversation(), { type: 'agent_start' }, { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop' }] });
  assert.equal(line(done).text, 'Done');
  assert.equal(isLive(line(done)), false);
  const stopped = feed(createConversation(), { type: 'agent_start' }, { type: 'agent_end', aborted: true, messages: [] });
  assert.equal(line(stopped).text, 'Stopped');
  const failed = feed(createConversation(), { type: 'agent_start' }, { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'Provider overloaded (529)' }] });
  assert.deepEqual([line(failed).text, line(failed).detail], ['Failed', 'provider overloaded']);
  const idle = createConversation();
  for (const [turnReason, text, action] of [['stopped', 'Stopped', true], ['worker', 'Interrupted', true], [undefined, 'Interrupted', true], ['failed', 'Failed', true]]) {
    const seen = line(idle, { session: { turnState: 'interrupted', turnReason, turnNote: 'boom' } });
    assert.deepEqual([seen.text, seen.action], [text, action]);
  }
  assert.equal(line(idle, { session: { turnState: 'interrupted' }, opening: true }).text, 'Resuming');
  assert.equal(line(idle), null);
  assert.equal(line(idle, { goalPaused: true }).text, 'Paused');
  const finished = createConversation(); finished.ended = 'done'; finished.turnStarted = 1; finished.turnEnded = 2;
  assert.equal(line(finished).text, 'Done');
  assert.equal(line(finished, { goalPaused: true }).text, 'Paused', 'a paused goal ranks above Done');
  finished.ended = 'stopped';
  assert.equal(line(finished, { goalPaused: true }).text, 'Paused', 'and above Stopped');
});

test('a stopped and a failed turn still say so after the core has cut the events down for the app', () => {
  const end = (stopReason, errorMessage, aborted) => {
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'Half an ans' }], stopReason, errorMessage };
    return feed(createConversation(), ...[{ type: 'agent_start' }, { type: 'message_start', message: answer }, { type: 'message_end', message: answer },
      { type: 'agent_end', messages: [{ role: 'user', content: 'go' }, answer], willRetry: false, ...(aborted && { aborted }) }, { type: 'agent_settled' }].map(desktopEvent));
  };
  const stopped = end('aborted', 'Request was aborted', true);
  assert.equal(line(stopped).text, 'Stopped');
  assert.equal(stopped.error, '', 'stopping a turn is not a failure to report');
  const failed = end('error', 'Provider overloaded (529)');
  assert.deepEqual([line(failed).text, line(failed).detail, failed.error], ['Failed', 'provider overloaded', 'Provider overloaded (529)']);
  assert.equal(line(end('stop')).text, 'Done');
});

test('a provider error is cut to the few words that say why', () => {
  assert.equal(shortReason('429 Too Many Requests'), 'rate limit');
  assert.equal(shortReason('fetch failed: ECONNRESET'), 'connection lost');
  assert.equal(shortReason(''), '');
  assert.ok(shortReason('Something very specific went wrong with the upstream model server today and again').length <= 48);
});

test('the shared ticker runs only while something is live', () => {
  const calls = [];
  const ticker = createTicker(() => {}, { setTimer: (fn, ms) => (calls.push(['start', ms]), 7), clearTimer: id => calls.push(['stop', id]) });
  ticker.set(false);
  ticker.set(true); ticker.set(true);
  assert.equal(ticker.running, true);
  ticker.set(false); ticker.set(false);
  assert.deepEqual(calls, [['start', 1000], ['stop', 7]]);
});

test('a model change that the picker did not make is named in the transcript', () => {
  const state = createConversation();
  state.model = { provider: 'deepseek', id: 'v4-pro', name: 'DeepSeek V4 Pro' };
  feed(state, { type: 'entry_appended', entry: { type: 'model_change', provider: 'deepseek', modelId: 'v4-pro' } });
  assert.equal(state.messages.length, 0);
  feed(state, { type: 'entry_appended', entry: { type: 'model_change', provider: 'openrouter', modelId: 'qwen-flash' } });
  assert.equal(state.messages.at(-1).text, 'Model changed from DeepSeek V4 Pro to qwen-flash.');
  assert.equal(state.model.id, 'qwen-flash');
});

test('a failed answer the core will retry keeps the turn open and names the reason until the retry starts', () => {
  const state = createConversation();
  feed(state, { type: 'agent_start' }, { type: 'agent_end', willRetry: true, reason: 'Openrouter is rate-limiting this model (429)' });
  assert.equal(state.busy, true);
  assert.equal(state.ended, undefined);
  assert.equal(state.error, '');
  feed(state, { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 25000, errorMessage: '429: raw body', reason: 'Openrouter is rate-limiting this model (429)', rateLimited: true });
  const waiting = line(state);
  assert.equal(waiting.kind, 'retrying');
  assert.match(waiting.detail, /Openrouter is rate-limiting this model/);
  assert.equal(counterText(waiting, waiting.from), 'in 25 s');
  feed(state, { type: 'agent_start' });
  assert.equal(state.retry, null);
  assert.equal(line(state).kind, 'working');
});

test('retries that run out, or a run that settles, end the turn the failed answer left open', () => {
  const ran = createConversation();
  feed(ran, { type: 'agent_start' }, { type: 'agent_end', willRetry: true }, { type: 'auto_retry_start', attempt: 3, maxAttempts: 3, delayMs: 1000, errorMessage: 'boom' },
    { type: 'auto_retry_end', success: false, attempt: 3, finalError: 'Openrouter had a server error (503)' });
  assert.equal(ran.busy, false);
  assert.equal(line(ran).kind, 'failed');
  assert.equal(ran.error, 'Openrouter had a server error (503)');
  const stopped = createConversation();
  feed(stopped, { type: 'agent_start' }, { type: 'agent_end', willRetry: true }, { type: 'agent_settled' });
  assert.equal(stopped.busy, false);
  assert.equal(stopped.retry, null);
});

test('an answer cut off and then retried shows as recovered, live and when the session is reopened', () => {
  const cut = { role: 'assistant', content: [{ type: 'text', text: 'Let me lo' }], stopReason: 'error', errorMessage: 'terminated' };
  const live = createConversation();
  applyAgentEvent(live, { type: 'message_start', message: { role: 'assistant', content: [] } });
  applyAgentEvent(live, { type: 'message_end', message: cut });
  const failed = live.messages.findLast((entry) => entry.kind === 'assistant');
  assert.equal(failed.retried, undefined, 'a failure stays a failure until a retry starts');
  applyAgentEvent(live, { type: 'auto_retry_start', attempt: 1, maxAttempts: 12, delayMs: 2000, errorMessage: 'terminated' });
  assert.equal(failed.retried, true);
  assert.equal(shortReason(failed.error), 'connection lost');

  const reopened = createConversation([{ role: 'user', content: 'Read note.txt' }, cut, { role: 'assistant', content: [{ type: 'text', text: 'The note says hi.' }], stopReason: 'stop' }]);
  assert.equal(reopened.messages.filter((entry) => entry.kind === 'assistant')[0].retried, true);
  const resent = createConversation([cut, { role: 'user', content: 'Try again' }, { role: 'assistant', content: [], stopReason: 'stop' }]);
  assert.equal(resent.messages.find((entry) => entry.kind === 'assistant').retried, undefined, 'a failure the user answered stays shown as it was');
});
