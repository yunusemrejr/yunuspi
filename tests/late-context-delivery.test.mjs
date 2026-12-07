import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCompletionNotifier } from '../agent/extensions/pi-background-tasks/src/core/completion-wake.ts';
import { Agent } from '../core/agent/src/agent.js';
import { AssistantMessageEventStream } from '../core/ai/src/utils/event-stream.js';
import { DefaultResourceLoader } from '../core/coding-agent/dist/core/resource-loader.js';
import { createAgentSession } from '../core/coding-agent/dist/core/sdk.js';
import { SessionManager } from '../core/coding-agent/dist/core/session-manager.js';
import { SettingsManager } from '../core/coding-agent/dist/core/settings-manager.js';

const model = {
  id: 'fixture', name: 'Synthetic', provider: 'fixture', api: 'openai-completions', baseUrl: 'https://example.invalid',
  input: ['text'], reasoning: false, contextWindow: 32000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

// Request 1 calls the tool `step` (when `useTool`), every later request answers in text.
async function fixture(t, { useTool = true, duringTool, extensions = [] } = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'yunuspi-late-context-'));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const requests = [];
  let session;
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noContextFiles: true, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, extensionFactories: extensions,
  });
  await resourceLoader.reload();
  const modelRuntime = {
    getModel: () => model, getAvailable: () => [model], hasConfiguredAuth: () => true, isUsingSubscription: () => false,
    getAuth: async () => ({ auth: { apiKey: 'synthetic' } }),
    streamSimple(_model, context) {
      requests.push(structuredClone(context.messages));
      const call = useTool && requests.length === 1;
      const message = { role: 'assistant', provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), usage,
        content: call ? [{ type: 'toolCall', id: 'call-1', name: 'step', arguments: {} }] : [{ type: 'text', text: 'ok' }],
        stopReason: call ? 'toolUse' : 'stop' };
      const stream = new AssistantMessageEventStream();
      queueMicrotask(() => stream.push({ type: 'done', reason: message.stopReason, message }));
      return stream;
    },
  };
  const tool = { name: 'step', label: 'step', description: 'step', parameters: { type: 'object', properties: {} },
    execute: async () => { await duringTool?.(session); return { content: [{ type: 'text', text: 'stepped' }], details: {} }; } };
  ({ session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, settingsManager, resourceLoader,
    sessionManager: SessionManager.create(cwd, cwd), tools: ['step'], customTools: [tool], thinkingLevel: 'off' }));
  t.after(() => { session.dispose(); rmSync(cwd, { recursive: true, force: true }); });
  await session.bindExtensions({ mode: 'rpc' });
  return { session, requests };
}
const carries = (messages, needle) => messages.filter(message => JSON.stringify(message.content).includes(needle)).length;
const note = content => ({ customType: 'receipt', content, display: false });

test('a context message sent during a tool joins the next request of the same run, once, after the result', async t => {
  const { session, requests } = await fixture(t, { duringTool: s => s.sendCustomMessage(note('LATE-NOTE'), { triggerTurn: false }) });
  await session.prompt('go');
  assert.equal(requests.length, 2, 'the message starts no request of its own');
  assert.equal(carries(requests[1], 'LATE-NOTE'), 1);
  assert.deepEqual(requests[1].slice(0, requests[0].length), requests[0], 'the cached prefix is unchanged');
  assert.deepEqual(requests[1].map(m => m.role), ['user', 'assistant', 'toolResult', 'user']);
  await session.prompt('again');
  assert.equal(carries(requests[2], 'LATE-NOTE'), 1);
  assert.deepEqual(requests[2].slice(0, requests[1].length), requests[1]);
  assert.equal(readFileSync(session.sessionManager.getSessionFile(), 'utf8').split('LATE-NOTE').length - 1, 1);
});

test('a context message sent while the next request is being prepared still joins it', async t => {
  let turns = 0;
  const { session, requests } = await fixture(t, { extensions: [pi => {
    pi.on('turn_start', () => { if (++turns === 2) pi.sendMessage(note('PREPARING-NOTE'), { triggerTurn: false }); });
  }] });
  await session.prompt('go');
  assert.equal(requests.length, 2);
  assert.equal(carries(requests[1], 'PREPARING-NOTE'), 1);
  assert.equal(requests[1].at(-2).role, 'toolResult');
});

for (const useTool of [true, false]) {
  const name = useTool ? 'a completion a request already carried starts no wake turn' : 'a completion no request carried still wakes once';
  test(name, { timeout: 15000 }, async t => {
    let notify, context, sent = false;
    const complete = () => { if (!sent) { sent = true; notify({ customType: 'background-task-notification', content: 'TASK-DONE', display: false }, { triggerTurn: true }); } };
    const { session, requests } = await fixture(t, {
      useTool, duringTool: complete,
      extensions: [pi => {
        notify = createCompletionNotifier(pi, () => context, { graceMs: 0 });
        pi.on('session_start', (_event, ctx) => { context = ctx; });
        // Without a tool, the completion lands after the only request was built.
        if (!useTool) pi.on('message_start', event => { if (event.message.role === 'assistant') complete(); });
      }],
    });
    await session.prompt('go');
    await new Promise(resolve => setTimeout(resolve, 50));
    await session.waitForIdle();
    const wakes = session.sessionManager.getBranch().filter(entry => entry.customType === 'background-completion-wake');
    assert.equal(requests.length, 2);
    assert.equal(wakes.length, useTool ? 0 : 1);
    assert.equal(carries(requests[1], 'TASK-DONE'), 1);
  });
}

test('a completion saved after a request was built is not settled by that request', async () => {
  const handlers = {}, sent = [];
  let idle = false;
  const context = { isIdle: () => idle, sessionManager: { getBranch: () => [] } };
  const notify = createCompletionNotifier({ on: (name, handler) => { handlers[name] = handler; },
    sendMessage: (message, options) => { sent.push(message); options.onAccepted(); } }, () => context, { graceMs: 0 });
  handlers.session_start({}, context);
  handlers.agent_start({}, context);
  const finished = content => notify({ customType: 'background-task-notification', content, display: false }, { triggerTurn: true });
  finished('IN-REQUEST');
  finished('AFTER-REQUEST');
  handlers.context({ messages: [{ role: 'custom', ...sent[0] }] });
  handlers.message_end({ message: { role: 'assistant', stopReason: 'stop' } });
  idle = true;
  handlers.agent_settled({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 3, 'one wake follows');
  assert.match(sent[2].content, /^1 background task completion/);
});

test('a message appended to the agent during a tool lands after the result in both histories', async () => {
  const requests = [];
  let agent;
  const late = { role: 'user', content: [{ type: 'text', text: 'APPENDED' }], timestamp: Date.now() };
  agent = new Agent({
    initialState: { model, tools: [{ name: 'step', label: 'step', description: 'step', parameters: { type: 'object', properties: {} },
      execute: async () => { agent.appendMessage(late); return { content: [{ type: 'text', text: 'stepped' }], details: {} }; } }] },
    streamFn: (_model, request) => {
      requests.push(request.messages.map(message => message.role));
      const call = requests.length === 1;
      const message = { role: 'assistant', provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), usage,
        content: call ? [{ type: 'toolCall', id: 'call-1', name: 'step', arguments: {} }] : [{ type: 'text', text: 'ok' }], stopReason: call ? 'toolUse' : 'stop' };
      const stream = new AssistantMessageEventStream();
      queueMicrotask(() => stream.push({ type: 'done', reason: message.stopReason, message }));
      return stream;
    },
  });
  await agent.prompt('go');
  assert.deepEqual(requests[1], ['user', 'assistant', 'toolResult', 'user']);
  assert.deepEqual(agent.state.messages.map(message => message.role), ['user', 'assistant', 'toolResult', 'user', 'assistant']);
  assert.equal(agent.state.messages[3], late);
});

test('a context message sent while the context is being transformed waits for the following request', async t => {
  let transforms = 0;
  const { session, requests } = await fixture(t, { extensions: [pi => {
    pi.on('context', () => { if (++transforms === 1) pi.sendMessage(note('TRANSFORM-NOTE'), { triggerTurn: false }); });
  }] });
  await session.prompt('go');
  assert.equal(requests.length, 2);
  assert.equal(carries(requests[0], 'TRANSFORM-NOTE'), 0);
  assert.equal(carries(requests[1], 'TRANSFORM-NOTE'), 1);
  assert.deepEqual(requests[1].map(message => message.role), ['user', 'assistant', 'toolResult', 'user']);
});
