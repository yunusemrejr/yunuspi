import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { registerLocalModels as register } from '../agent/extensions/lib/local-models.ts';
import { fakeInstallDeps } from './helpers/install-fixtures.mjs';
import healthLog from '../agent/extensions/health-log.ts';
import { sharedCapabilityHealth } from '../agent/extensions/lib/capability-health.ts';

const registerLocalModels = (pi, dir) => register(pi, dir, { installDeps: fakeInstallDeps().deps });
const sink = Symbol.for('yunus-pi.health.v1');
test('local server adaptive TTL, health transitions, force and recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-backoff-'));
  const oldFetch = globalThis.fetch, oldNow = Date.now, oldSink = globalThis[sink];
  let now = 1_000_000, calls = 0, mode = 'absent';
  const events = [];
  try {
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { 'ollama-local': {} } }));
    Date.now = () => now;
    globalThis[sink] = (kind, data) => { if (kind === 'local.refresh') events.push(data); };
    globalThis.fetch = async (url) => {
      // A probe is one model-list request; the per-model detail request that follows a list is not counted.
      if (!String(url).endsWith('/api/show')) calls++;
      if (mode === 'absent') throw new TypeError('offline');
      if (mode === 'unavailable') return new Response('{}', { status: 500 });
      return new Response(JSON.stringify({ models: mode === 'models' ? [{ name: 'fixture', context_length: 4096 }] : [] }));
    };
    const providers = {};
    const runtime = registerLocalModels({ registerProvider: (id, p) => { providers[id] = p; } }, dir);
    const refresh = providers['ollama-local'].refreshModels;
    const run = async (advance = 0, force = false) => { now += advance; await refresh({ allowNetwork: true, force }); };
    await run();
    for (const ttl of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      const before = calls;
      await run(ttl - 1); assert.equal(calls, before, `cached for ${ttl}ms`);
      await run(1); assert.equal(calls, before + 1, `probes at ${ttl}ms`);
    }
    assert.equal(events.length, 1, 'identical absent health events are deduplicated');
    await run(1, true); assert.equal(events.length, 2, 'force emits even without a state change');
    const forced = calls; await run(29_999); assert.equal(calls, forced); await run(1); assert.equal(calls, forced + 1, 'force resets backoff');
    mode = 'models'; await run(1, true); assert.equal(events.at(-1).outcome, 'ok');
    let before = calls; await run(14_999); assert.equal(calls, before); await run(1); assert.equal(calls, before + 1);
    mode = 'absent'; await run(1, true); before = calls; await run(29_999); assert.equal(calls, before); await run(1); assert.equal(calls, before + 1, 'success resets absence streak');
    mode = 'empty'; await run(1, true); before = calls; await run(59_999); assert.equal(calls, before); await run(1); assert.equal(calls, before + 1);
    mode = 'unavailable'; await run(1, true); assert.equal(events.at(-1).isError, true); before = calls; await run(29_999); assert.equal(calls, before); await run(1); assert.equal(calls, before + 1);
    runtime.close();
  } finally {
    globalThis.fetch = oldFetch; Date.now = oldNow;
    if (oldSink === undefined) delete globalThis[sink]; else globalThis[sink] = oldSink;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a forced caller joining a pending probe still emits health', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-force-pending-'));
  const oldFetch = globalThis.fetch, oldSink = globalThis[sink], oldNow = Date.now;
  let now = 1_000_000;
  const events = [];
  let release;
  try {
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { 'ollama-local': {} } }));
    globalThis[sink] = (kind, data) => { if (kind === 'local.refresh') events.push(data); };
    globalThis.fetch = async () => { throw new TypeError('offline'); };
    const providers = {};
    const runtime = registerLocalModels({ registerProvider: (id, p) => { providers[id] = p; } }, dir);
    const refresh = providers['ollama-local'].refreshModels;
    await refresh({ allowNetwork: true });
    Date.now = () => now;
    // Establish an identical preceding result with the same clock.
    await refresh({ allowNetwork: true, force: true });
    events.length = 0;
    now += 30_000;
    globalThis.fetch = () => new Promise((_resolve, reject) => { release = () => reject(new TypeError('offline')); });
    const first = refresh({ allowNetwork: true });
    const second = refresh({ allowNetwork: true, force: true });
    release();
    await Promise.all([first, second]);
    assert.equal(events.length, 1);
    assert.equal(events[0].outcome, 'not-running');
    runtime.close();
  } finally {
    globalThis.fetch = oldFetch; Date.now = oldNow;
    if (oldSink === undefined) delete globalThis[sink]; else globalThis[sink] = oldSink;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tool results recover the name from the matching call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-attribution-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const hooks = new Map();
  healthLog({ on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); }, registerCommand() {}, appendEntry() {}, sendMessage() {} });
  const ctx = { sessionManager: { getSessionId: () => 'fixture' }, hasUI: false };
  const fire = async (name, event = {}) => { for (const handler of hooks.get(name) ?? []) await handler(event, ctx); };
  try {
    await fire('session_start');
    await fire('tool_call', { toolCallId: 'read-1', toolName: 'read' });
    await fire('tool_result', { toolCallId: 'read-1', input: { path: '/fixture/example/SKILL.md' }, content: [] });
    await fire('tool_call', { toolCallId: 'sub-1', toolName: 'subagent' });
    await fire('tool_result', { toolCallId: 'sub-1', details: { results: [{}] }, content: [] });
    await fire('session_shutdown');
    const folder = path.join(dir, 'logs/health');
    const events = gunzipSync(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]))).toString().trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.filter(e => e.kind === 'tool.result').map(e => e.tool), ['read', 'subagent']);
    assert.equal(events.find(e => e.kind === 'skill.read')?.skill, 'example');
    assert.equal(events.find(e => e.kind === 'subagent.result')?.count, 1);
    assert.ok(sharedCapabilityHealth().usefulness('tool:read')?.uses >= 1);
    assert.ok(sharedCapabilityHealth().usefulness('tool:subagent')?.uses >= 1);
    assert.ok(sharedCapabilityHealth().usefulness('skill:example')?.uses >= 1);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
