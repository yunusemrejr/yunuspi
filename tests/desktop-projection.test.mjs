import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop } from '../core/agent/src/agent-loop.js';
import { streamSimple as openAICompletions } from '../core/ai/src/api/openai-completions.js';
import { toJsonEvent } from '../core/coding-agent/src/modes/json-event.js';
import { createDesktopStreamingPreview, desktopHistory, desktopMessage, desktopEvent, desktopBranchMessages, desktopSessionHistory } from '../core/coding-agent/src/modes/rpc/desktop-projection.js';
import { applyAgentEvent, createConversation, messageText, prependConversation } from '../desktop/renderer/conversation.mjs';
import { SessionManager } from '../core/coding-agent/src/core/session-manager.js';

test('desktop history pages newest records without gaps or duplicates', () => {
  const messages = Array.from({ length: 211 }, (_, index) => ({ role: 'user', content: `request ${index}` }));
  const collected = [];
  let before, more = true;
  while (more) { const page = desktopHistory(messages, { limit: 80, before }); collected.unshift(...page.messages); before = page.before; more = page.hasMore; }
  assert.deepEqual(collected, messages);
  assert.throws(() => desktopHistory(messages, { limit: 0 }), /limit/);
  assert.throws(() => desktopHistory(messages, { before: -1 }), /before/);
});

test('live desktop history walks an unchanged branch once and projects each bounded page', () => {
  const manager = SessionManager.inMemory('/tmp');
  manager.appendCustomEntry('goal-state-v1', { id: 'fixture', status: 'active', criteria: [{ status: 'open' }] });
  for (let index = 0; index < 301; index++) manager.appendMessage({ role: 'user', content: `request ${index}`, timestamp: index });
  manager.appendCustomMessageEntry('harness-activity', 'Fixture activity', true, { label: 'Fixture', status: 'done' });
  const expected = desktopBranchMessages(manager.getBranch());
  let walks = 0;
  const getBranch = manager.getBranch.bind(manager);
  manager.getBranch = () => { walks++; return getBranch(); };

  const initial = desktopSessionHistory(manager);
  assert.deepEqual(initial.goal, { id: 'fixture', status: 'active', settled: 0, total: 1 });
  assert.deepEqual(initial.messages, desktopHistory(expected).messages);
  const messages = [...initial.messages];
  let page = initial;
  while (page.hasMore) {
    assert.match(page.anchor, /^[a-f0-9]{64}$/);
    page = desktopSessionHistory(manager, { before: page.before, anchor: page.anchor });
    messages.unshift(...page.messages);
  }
  assert.deepEqual(messages, expected);
  assert.equal(walks, 1);
});

test('live history anchors survive append and shared ancestry but detect divergence and forks', () => {
  const manager = SessionManager.inMemory('/tmp');
  const append = content => manager.appendMessage({ role: 'user', content, timestamp: 1 });
  append('original');
  const shared = append('shared prefix');
  const boundary = append('left branch');
  const lastLeft = append('left tail');
  const initial = desktopSessionHistory(manager, { limit: 2 });
  const cursor = { before: initial.before, anchor: initial.anchor };
  const readOlder = () => desktopSessionHistory(manager, cursor);
  const visible = page => page.messages.map(message => message.content);

  append('appended through the same worker');
  assert.deepEqual(visible(readOlder()), ['original', 'shared prefix']);
  manager.branch(boundary);
  assert.deepEqual(visible(readOlder()), ['original', 'shared prefix']);

  manager.branch(shared);
  append('right branch');
  append('right tail');
  assert.deepEqual(readOlder(), { reset: true });
  assert.deepEqual(visible(desktopSessionHistory(manager, { limit: 2 })), ['right branch', 'right tail']);

  manager.branch(lastLeft);
  assert.deepEqual(visible(readOlder()), ['original', 'shared prefix']);
  const revision = manager.getEntriesRevision();
  const oldLeaf = manager.getLeafEntry();
  manager.createBranchedSession(lastLeft);
  assert.equal(manager.getLeafEntry().id, oldLeaf.id);
  assert.notEqual(manager.getLeafEntry(), oldLeaf);
  assert.notEqual(manager.getEntriesRevision(), revision);
  assert.deepEqual(readOlder(), { reset: true });
  assert.deepEqual(visible(desktopSessionHistory(manager, { limit: 2 })), ['left branch', 'left tail']);
  assert.throws(() => desktopSessionHistory(manager, { anchor: initial.anchor }), /anchor/);
});

test('large and escaped text histories stay below the transport record limit and remain pageable', () => {
  const messages = Array.from({ length: 80 }, (_, index) => ({ role: 'assistant', content: [{ type: 'text', text: `${index}:` + '\u0000'.repeat(500_000) }] }));
  const page = desktopHistory(messages);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 9 * 1024 * 1024);
  assert.ok(page.hasMore);
  assert.ok(page.before > 0);
  assert.equal(messages[79].content[0].text.length, 500_003, 'projection never modifies source history');
  const next = desktopHistory(messages, { before: page.before });
  assert.equal(next.before + next.messages.length, page.before);
});

test('single multi-part message previews have a global byte bound including images and escaped text', () => {
  const content = Array.from({ length: 128 }, () => ({ type: 'text', text: '🙂\u0000'.repeat(100_000) }));
  content.unshift({ type: 'image', mimeType: 'image/png', data: 'x'.repeat(5 * 1024 * 1024) });
  const projected = desktopMessage({ role: 'assistant', content });
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) < 5 * 1024 * 1024);
  assert.ok(projected.content.some(p => /retained in session history/.test(p.text ?? '')));
  assert.equal(content.length, 129);
});

test('desktop live events drop redundant full-history/tool-update payloads but retain final results', () => {
  assert.deepEqual(desktopEvent({ type: 'agent_end', messages: ['huge'] }), { type: 'agent_end' });
  assert.deepEqual(desktopEvent({ type: 'agent_end', messages: ['huge'], willRetry: true, reason: 'Fake is rate-limiting this model (429)' }), { type: 'agent_end', willRetry: true, reason: 'Fake is rate-limiting this model (429)' });
  assert.deepEqual(desktopEvent({ type: 'agent_end', willRetry: false }), { type: 'agent_end' });
  const failed = { role: 'assistant', content: [{ type: 'text', text: 'huge' }], stopReason: 'error', errorMessage: 'Overloaded' };
  assert.deepEqual(desktopEvent({ type: 'agent_end', messages: ['huge', failed] }), { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'Overloaded' }] });
  assert.deepEqual(desktopEvent({ type: 'agent_end', messages: ['huge', failed], aborted: true }), { type: 'agent_end', aborted: true });
  assert.equal(desktopEvent({ type: 'tool_execution_update', toolName: 'read', toolCallId: 'call', partialResult: { details: { progress: [{ agent: 'scout' }] } } }), undefined);
  const partial = { details: { progress: [{ agent: 'scout', index: 0, status: 'running', toolCount: 1, currentTool: 'read', currentPath: '/workspace/src/main.mjs', task: 'private task' }] } };
  assert.deepEqual(desktopEvent({ type: 'tool_execution_update', toolName: 'subagent', toolCallId: 'scout-run', partialResult: partial }), {
    type: 'tool_execution_update', toolName: 'subagent', toolCallId: 'scout-run',
    lanes: [{ index: 0, agent: 'scout', state: 'running', tool: 'read', toolDetail: '/workspace/src/main.mjs', steps: 1 }],
  });
  const event = desktopEvent({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'successful file read' }], details: { privateLargeResult: 'not needed for preview' } } });
  assert.equal(event.result.content[0].text, 'successful file read');
  assert.equal(event.result.details, undefined);
  assert.equal(event.toolCallId, 'call');
});

test('desktop shows the first provider delta once before EOF and preserves repeated text after a resume snapshot', { timeout: 3000 }, async () => {
  const live = createConversation(), visibleUpdates = [];
  let resumed, sourceStartText, body;
  const firstDelta = Promise.withResolvers();
  const text = 'Synthetic first text.';
  const encoder = new TextEncoder();
  const frame = (delta, finish_reason = null) => encoder.encode(`data: ${JSON.stringify({
    id: 'fixture-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  const fetch = async () => new Response(new ReadableStream({ start(controller) {
    body = controller;
    body.enqueue(frame({ role: 'assistant', content: text }));
  } }), { headers: { 'content-type': 'text/event-stream' } });
  const model = {
    id: 'fixture', provider: 'openai', api: 'openai-completions', name: 'Fixture', baseUrl: 'https://example.invalid/v1',
    input: ['text'], reasoning: false, contextWindow: 8192, maxTokens: 256, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  };
  await runAgentLoop([{ role: 'user', content: 'Synthetic prompt', timestamp: 1 }], { messages: [], tools: [] }, {
    model, apiKey: 'synthetic-token', convertToLlm: messages => messages, retryOwner: 'session',
  }, async event => {
    if (event.type === 'message_start' && event.message.role === 'assistant') {
      // A slow start subscriber (such as an extension hook) can let the adapter
      // mutate its shared content before RPC serializes the start event.
      await firstDelta.promise;
      sourceStartText = messageText(event.message);
    }
    const projected = desktopEvent(toJsonEvent(event));
    applyAgentEvent(live, projected);
    if (resumed) applyAgentEvent(resumed, projected);
    if (event.type !== 'message_update' || event.assistantMessageEvent.type !== 'text_delta') return;
    visibleUpdates.push(messageText(live.messages.at(-1)));
    if (resumed) {
      assert.equal(messageText(resumed.messages.at(-1)), text + text);
      return;
    }
    // Capture the same current partial that get_messages uses on reattach.
    resumed = createConversation([], desktopMessage(event.message));
    body.enqueue(frame({ content: text }));
    body.enqueue(frame({}, 'stop'));
    body.close();
  }, undefined, (selected, context, options) => {
    const source = openAICompletions(selected, context, { ...options, fetch });
    const push = source.push.bind(source);
    source.push = event => {
      push(event);
      if (event.type === 'text_delta') firstDelta.resolve();
    };
    return source;
  });

  assert.equal(sourceStartText, text, 'the shared start partial already contains the first delta');
  assert.deepEqual(visibleUpdates, [text, text + text]);
  assert.equal(messageText(live.messages.at(-1)), text + text);
  assert.equal(messageText(resumed.messages.at(-1)), text + text);
});

test('desktop history retains the persisted conversation through model-context compaction', () => {
  const manager = SessionManager.inMemory('/tmp');
  manager.appendMessage({ role: 'user', content: 'Original request before compaction', timestamp: 1 });
  const kept = manager.appendMessage({ role: 'user', content: 'Recent request', timestamp: 2 });
  manager.appendCompaction('A shorter model summary', kept, 50_000);
  const branch = desktopBranchMessages(manager.getBranch());
  assert.equal(branch[0].content, 'Original request before compaction');
  assert.ok(branch.some(message => message.customType === 'desktop-compaction'));
  assert.ok(!manager.buildSessionContext().messages.some(message => message.content === 'Original request before compaction'), 'fixture really compacted the model context');
  assert.equal(desktopHistory(branch).messages[0].content, 'Original request before compaction');
});

test('one tool call split across history pages merges into one completed card', () => {
  const state = createConversation([{ role: 'toolResult', toolCallId: 'same-call', toolName: 'read', content: [{ type: 'text', text: 'Final file output' }], isError: false }]);
  prependConversation(state, [{ role: 'assistant', content: [{ type: 'toolCall', id: 'same-call', name: 'read', arguments: { path: 'fixture.txt' } }] }]);
  const tools = state.messages.filter(m => m.kind === 'tool');
  assert.equal(tools.length, 1);
  assert.equal(tools[0].status, 'done');
  assert.equal(tools[0].output, 'Final file output');
  assert.equal(tools[0].args.path, 'fixture.txt');
});

const EDIT_DIFF = '-1 old line\n+1 new line\n 2 same';
const editResult = (details, extra = {}) => ({ role: 'toolResult', toolCallId: 'edit-1', toolName: 'edit', isError: false, content: [{ type: 'text', text: 'Successfully replaced text.' }], details, ...extra });
const unitsAt = (text, index) => text.charCodeAt(index);

test('history projection carries an edit diff and its first changed line beside the result', () => {
  const preview = desktopMessage(editResult({ diff: EDIT_DIFF, firstChangedLine: 7 }));
  assert.equal(preview.diff, EDIT_DIFF);
  assert.equal(preview.firstChangedLine, 7);
  assert.equal(preview.details, undefined, 'raw tool details never reach the wire');
  assert.equal(desktopMessage(editResult({ diff: EDIT_DIFF, firstChangedLine: 0 })).firstChangedLine, undefined);
  assert.equal(desktopMessage(editResult({ diff: EDIT_DIFF, firstChangedLine: 2.5 })).firstChangedLine, undefined);
  const state = createConversation([preview]);
  assert.equal(state.messages[0].diff, EDIT_DIFF);
  assert.equal(state.messages[0].firstChangedLine, 7);
});

test('legacy tool results without details or a diff project exactly as before', () => {
  for (const details of [undefined, null, {}, { diff: '' }, { diff: 42 }, { results: [] }]) {
    const preview = desktopMessage(editResult(details));
    assert.ok(!('diff' in preview) && !('firstChangedLine' in preview), JSON.stringify(details));
    assert.equal(messageText(preview), 'Successfully replaced text.');
  }
  assert.ok(!('diff' in desktopMessage({ role: 'user', content: 'hi', details: { diff: 'x' } })));
});

test('a long diff is clipped to 16 000 characters with a notice and never inside a surrogate pair', () => {
  const notice = '\n[Diff truncated; full diff is retained in session history.]';
  const bodyCap = 16_000 - notice.length;
  const flat = desktopMessage(editResult({ diff: 'x'.repeat(40_000) })).diff;
  assert.equal(flat, 'x'.repeat(bodyCap) + notice);
  assert.equal(flat.length, 16_000);
  // A pair that straddles the limit: the high surrogate sits right at bodyCap - 1.
  const straddle = 'x'.repeat(bodyCap - 1) + '😀' + 'y'.repeat(100);
  assert.equal(unitsAt(straddle, bodyCap - 1) >= 0xD800 && unitsAt(straddle, bodyCap - 1) <= 0xDBFF, true);
  const clipped = desktopMessage(editResult({ diff: straddle })).diff;
  assert.equal(clipped, 'x'.repeat(bodyCap - 1) + notice);
  assert.ok(clipped.length <= 16_000);
  assert.doesNotMatch(clipped, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  assert.equal(JSON.parse(JSON.stringify(clipped)), clipped);
  // A diff that fits is untouched.
  assert.equal(desktopMessage(editResult({ diff: 'x'.repeat(16_000) })).diff.length, 16_000);
});

test('the diff shares the byte budget with the content and is shrunk or dropped when little is left', () => {
  const diff = 'a'.repeat(16_000);
  const roomy = { remaining: 8 * 1024 * 1024 };
  const full = desktopMessage(editResult({ diff }), roomy);
  assert.equal(full.diff.length, 16_000);
  assert.equal(roomy.remaining, 8 * 1024 * 1024 - 16_000 - Buffer.byteLength(JSON.stringify(full.content[0])), 'diff bytes are deducted from the shared budget');
  const tight = { remaining: 6_000 };
  const shrunk = desktopMessage(editResult({ diff }, { content: [] }), tight);
  assert.ok(shrunk.diff.endsWith('[Diff truncated; full diff is retained in session history.]'));
  assert.ok(Buffer.byteLength(shrunk.diff) <= 6_000 - 512, `${Buffer.byteLength(shrunk.diff)} bytes`);
  assert.ok(tight.remaining >= 512, 'the 512 byte reserve survives');
  const starved = { remaining: 1_000 };
  assert.ok(!('diff' in desktopMessage(editResult({ diff }, { content: [] }), starved)));
  assert.equal(starved.remaining, 1_000);
  // A short diff under a tight budget shrinks to fit instead of being dropped.
  const tightShort = { remaining: 1_024 };
  const kept = desktopMessage(editResult({ diff: 'a'.repeat(1_000) }, { content: [] }), tightShort);
  assert.ok(kept.diff && kept.diff.endsWith('[Diff truncated; full diff is retained in session history.]'));
  assert.ok(Buffer.byteLength(kept.diff) <= 512, `${Buffer.byteLength(kept.diff)} bytes`);
  assert.ok(tightShort.remaining >= 512);
});

test('tool execution end carries the diff once, on the event, and keeps it for the live history preview', () => {
  const event = desktopEvent({ type: 'tool_execution_end', toolCallId: 'edit-1', toolName: 'edit', isError: false, result: { content: [{ type: 'text', text: 'ok' }], details: { diff: EDIT_DIFF, firstChangedLine: 3 } } });
  assert.equal(event.diff, EDIT_DIFF);
  assert.equal(event.firstChangedLine, 3);
  assert.ok(!('diff' in event.result) && !('details' in event.result), 'the result does not repeat the diff');
  const state = createConversation();
  applyAgentEvent(state, event);
  assert.equal(state.messages[0].diff, EDIT_DIFF);
  assert.equal(state.messages[0].firstChangedLine, 3);
  const bare = desktopEvent({ type: 'tool_execution_end', toolCallId: 'r', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  assert.ok(!('diff' in bare) && !('firstChangedLine' in bare));
  const big = desktopEvent({ type: 'tool_execution_end', toolCallId: 'big', toolName: 'edit', isError: false, result: { content: [{ type: 'text', text: 'ok' }], details: { diff: 'z'.repeat(50_000) } } });
  assert.ok(big.diff.length <= 16_000 + 100 && big.diff.includes('[Diff truncated'));
  assert.equal(JSON.stringify(big).includes('z'.repeat(17_000)), false);
});

test('a refresh while an edit is still the newest step keeps its diff in the streaming preview', () => {
  const preview = createDesktopStreamingPreview();
  preview.observe({ type: 'agent_start' });
  preview.observe(desktopEvent({ type: 'tool_execution_end', toolCallId: 'edit-1', toolName: 'edit', isError: false, result: { content: [{ type: 'text', text: 'ok' }], details: { diff: EDIT_DIFF, firstChangedLine: 1 } } }));
  assert.equal(preview.toolMessages.length, 1);
  assert.equal(preview.toolMessages[0].diff, EDIT_DIFF);
  assert.equal(preview.toolMessages[0].firstChangedLine, 1);
});

test('a multi-byte diff shrinks to fit the byte reserve instead of overflowing it', () => {
  const diff = '日本語のテキスト'.repeat(2_000);
  const budget = { remaining: 9_000 };
  const preview = desktopMessage(editResult({ diff }, { content: [] }), budget);
  assert.ok(preview.diff && Buffer.byteLength(preview.diff) <= 9_000 - 512, `${Buffer.byteLength(preview.diff ?? '')} bytes`);
  assert.ok(budget.remaining >= 512);
});
