import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEditToolDefinition } from '../core/coding-agent/src/core/tools/edit.js';
import { createReadToolDefinition } from '../core/coding-agent/src/core/tools/read.js';
import { AgentSession } from '../core/coding-agent/src/core/agent-session.js';

test('edit validates input and prepares arguments without mutating the caller', async () => {
  const edit = createEditToolDefinition('/tmp');
  for (const input of [null, undefined, 3, 'bad', {}, { edits: [] }]) {
    await assert.rejects(edit.execute('id', input), /Edit tool input is invalid.*edits/);
  }
  for (const edits of [JSON.stringify([{ oldText: 'a', newText: 'b' }]), JSON.stringify({ oldText: 'a', newText: 'b' }), { oldText: 'a', newText: 'b' }]) {
    const input = Object.freeze({ path: 'file', edits });
    const prepared = edit.prepareArguments(input);
    assert.notEqual(prepared, input);
    assert.deepEqual(prepared.edits, [{ oldText: 'a', newText: 'b' }]);
    assert.equal(input.edits, edits);
  }
  const legacy = { path: 'file', edits: JSON.stringify([{ oldText: 'a', newText: 'b' }]), oldText: 'c', newText: 'd' };
  const original = structuredClone(legacy);
  assert.equal(edit.prepareArguments(legacy).edits.length, 2);
  assert.deepEqual(legacy, original);
});

test('full reads expose normalized edit hash; partial reads do not', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'yunuspi-read-hash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'file.txt');
  await writeFile(file, '\ufeffalpha\r\nbeta\r\n');
  const read = createReadToolDefinition(dir);
  const edit = createEditToolDefinition(dir);
  const full = await read.execute('read', { path: 'file.txt' });
  assert.match(full.details.contentHash, /^[0-9a-f]{24}$/);
  assert.equal((await read.execute('read', { path: 'file.txt', offset: 1, limit: 3 })).details.contentHash, full.details.contentHash);
  for (const args of [{ offset: 2 }, { limit: 1 }]) {
    const partial = await read.execute('read', { path: 'file.txt', ...args });
    assert.equal(partial.details?.contentHash, undefined);
  }
  const changed = await edit.execute('edit', { path: 'file.txt', expectedHash: full.details.contentHash, edits: [{ oldText: 'alpha', newText: 'changed' }] });
  assert.equal(changed.details.optimisticConcurrency.before, full.details.contentHash);
  await assert.rejects(edit.execute('edit', { path: 'file.txt', expectedHash: full.details.contentHash, edits: [{ oldText: 'beta', newText: 'new' }] }), /optimistic-concurrency conflict/);
  assert.equal(await readFile(file, 'utf8'), '\ufeffchanged\r\nbeta\r\n');
  await writeFile(file, 'x'.repeat(60000));
  assert.equal((await read.execute('read', { path: 'file.txt' })).details?.contentHash, undefined);
});

test('tool result hook receives name and preserves or explicitly replaces details', async () => {
  let emitted;
  let response = { content: [{ type: 'text', text: 'replacement' }] };
  const session = {
    agent: {},
    settingsManager: { getImageAutoResize: () => false },
    _extensionRunner: {
      hasHandlers: name => name === 'tool_result',
      emitToolResult: async event => { emitted = event; return response; },
      emitError: error => { throw new Error(JSON.stringify(error)); },
    },
  };
  AgentSession.prototype._installAgentToolHooks.call(session);
  const details = { contentHash: 'original' };
  const call = { toolCall: { name: 'read', id: 'call' }, args: { path: 'file' }, result: { content: [{ type: 'text', text: 'original' }], details }, isError: false };
  const result = await session.agent.afterToolCall(call);
  assert.equal(emitted.toolName, 'read');
  assert.equal(emitted.details, details);
  assert.equal(result.details, details);
  response = { details: null };
  assert.equal((await session.agent.afterToolCall(call)).details, null);
});
