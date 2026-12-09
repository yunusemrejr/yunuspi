import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';
import { createEventBus } from '../core/coding-agent/src/core/event-bus.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-bg-visibility-'));
process.env.PI_CODING_AGENT_DIR = path.join(root, 'agent');
const jiti = createJiti(import.meta.dirname);
const { default: registerBackground } = await jiti.import('../agent/extensions/pi-background-tasks/src/extension.ts');
const { createCompletionNotifier } = await jiti.import('../agent/extensions/pi-background-tasks/src/core/completion-wake.ts');
after(() => process.once('beforeExit', () => fs.rmSync(root, { recursive: true, force: true })));

async function fixture(t) {
  const tools = new Map(), hooks = new Map();
  const pi = { events: createEventBus(), registerCommand() {}, registerTool: tool => tools.set(tool.name, tool), registerShortcut() {},
    registerMessageRenderer() {}, appendEntry() {}, sendMessage() {},
    on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]) };
  registerBackground(pi);
  const cwd = fs.mkdtempSync(path.join(root, 'case-'));
  const ctx = { cwd, mode: 'rpc', hasUI: false, isIdle: () => true, modelRegistry: { getAll: () => [] },
    model: { provider: 'fixture', id: 'model', contextWindow: 65536 },
    sessionManager: { getSessionId: () => 'visibility', getEntries: () => [], getBranch: () => [] },
    ui: { notify() {}, setStatus() {}, setWidget() {} } };
  for (const start of hooks.get('session_start') ?? []) await start({}, ctx);
  // The status timer and any running task keep the process alive, so shut down even when an assertion throws.
  t.after(async () => { for (const shutdown of hooks.get('session_shutdown') ?? []) await shutdown({}, ctx); });
  return { tools, ctx, cwd };
}

const params = command => ({ name: 'fixture', command, isAgent: false, notifyOnCompletion: false });

test('a task reports an absolute output path that resolves from any working directory', async t => {
  const f = await fixture(t);
  const run = await f.tools.get('bg_run').execute('abs', params('printf done'), undefined, undefined, f.ctx);
  const { outputPath } = run.details.task;
  assert.ok(path.isAbsolute(outputPath), outputPath);
  assert.ok(outputPath.startsWith(f.cwd), 'resolved against the working directory at launch');
  assert.ok(run.content[0].text.includes(`Output: ${outputPath}`));
});

test('a second start names the task this session still has running; the first start says nothing', async t => {
  const f = await fixture(t);
  const first = await f.tools.get('bg_run').execute('one', params('sleep 30 # render the whole batch in one go'), undefined, undefined, f.ctx);
  assert.doesNotMatch(first.content[0].text, /Still running/);
  const second = await f.tools.get('bg_run').execute('two', params('sleep 31'), undefined, undefined, f.ctx);
  assert.match(second.content[0].text, /Still running from this session: "sleep 30 # render the whole batch in one go", \d+\w* so far\./);
  assert.ok(second.details.task.id, 'the second task still starts');
});

test('a finished task receipt joins the running request instead of waiting for the run to end', async () => {
  const handlers = {}, sent = [];
  const context = { isIdle: () => false, sessionManager: { getBranch: () => [] } };
  const notify = createCompletionNotifier({ on: (name, handler) => { handlers[name] = handler; },
    sendMessage: (message, options) => { sent.push({ message, options }); options.onAccepted(); } }, () => context, { graceMs: 0 });
  handlers.session_start({}, context);
  handlers.agent_start({}, context);
  notify({ customType: 'background-task-notification', content: 'DONE', display: false }, { triggerTurn: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].options.deliverAs, 'steer', 'a follow-up is drained only when the whole run is over');
  assert.equal(sent[0].options.triggerTurn, false);
});
