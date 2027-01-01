import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callReadyUse } from '../agent/extensions/lib/yunreadyuse-client.ts';
import register from '../agent/extensions/utility-tools.ts';

const launcher = path.join(os.homedir(), '.local/bin/yunreadyuse');
test('real MCP discovers scripts, compares workspace files and refuses escape', { skip: !existsSync(launcher) }, async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'readyuse-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'a'), 'one\n'); writeFileSync(path.join(cwd, 'b'), 'two\n');
  const search = await callReadyUse(launcher, cwd, { action: 'search', q: 'compare files' });
  assert.match(JSON.stringify(search), /files\.diff/);
  const desc = await callReadyUse(launcher, cwd, { action: 'describe', name: 'files.diff' });
  assert.match(JSON.stringify(desc), /left/);
  const result = await callReadyUse(launcher, cwd, { action: 'run', name: 'files.diff', args: { left: 'a', right: 'b' }, cwd });
  assert.match(JSON.stringify(result), /one|two/);
  const denied = await callReadyUse(launcher, cwd, { action: 'run', name: 'files.diff', args: { left: '/etc/passwd', right: 'b' }, cwd });
  assert.ok(denied.isError || /error|denied|outside/i.test(JSON.stringify(denied)));
});
test('tool observes offline and worker tool restrictions', { skip: !existsSync(launcher) }, async () => {
  const tools = new Map();
  const pi = { registerTool: t => tools.set(t.name, t), on() {}, getActiveTools: () => [] };
  register(pi);
  const tool = tools.get('yunreadyuse'); assert.ok(tool);
  const search = await tool.execute('s', { action: 'search', q: 'compare files' }, undefined, undefined, { cwd: process.cwd() });
  assert.match(JSON.stringify(search), /files\.diff/);
  const result = await tool.execute('x', { action: 'run', name: 'example', args: {}, network: true }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(result.isError, true);
});

test('transport rejects oversized and cancelled requests before spawning', async () => {
  await assert.rejects(callReadyUse('/missing', process.cwd(), { q: 'x'.repeat(1024 * 1024) }), /request too large/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(callReadyUse('/missing', process.cwd(), {}, controller.signal), /cancelled/);
});
