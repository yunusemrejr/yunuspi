import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const load = (file) => import(pathToFileURL(path.join(root, file)).href);

test('monid preserves non-text content blocks alongside text', async (t) => {
  const { default: registerMonid } = await load('agent/extensions/monid.ts');
  let tool;
  registerMonid({ registerTool: (spec) => { tool = spec; } });
  const prevKey = process.env.MONID_API_KEY;
  const prevUrl = process.env.MONID_MCP_URL;
  process.env.MONID_API_KEY = 'test-key-123';
  process.env.MONID_MCP_URL = 'https://example.invalid/mcp';
  t.after(() => {
    if (prevKey === undefined) delete process.env.MONID_API_KEY; else process.env.MONID_API_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.MONID_MCP_URL; else process.env.MONID_MCP_URL = prevUrl;
  });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify({
      result: {
        content: [
          { type: 'text', text: 'Here is the output' },
          { type: 'image', mimeType: 'image/png', data: Buffer.from('hello').toString('base64') },
          { type: 'resource', resource: { uri: 'file:///tmp/a.txt', mimeType: 'text/plain', text: 'embedded' } },
          { type: 'resource_link', uri: 'https://example.com/r', mimeType: 'application/json' },
          { type: 'custom', foo: 'bar' },
        ],
      },
    }),
  }));
  const res = await tool.execute('id-1', { action: 'balance' });
  const text = res.content[0].text;
  assert.equal(res.isError, false);
  assert.match(text, /Here is the output/);
  assert.match(text, /\[image: image\/png, 5 bytes\]/);
  assert.match(text, /\[resource: file:\/\/\/tmp\/a\.txt \(text\/plain\)\]\nembedded/);
  assert.match(text, /\[resource: https:\/\/example\.com\/r \(application\/json\)\]/);
  assert.match(text, /\{"type":"custom","foo":"bar"\}/);
});

test('yuncontext retries after one failed brief fetch and latches after two failures', async () => {
  const { default: registerYuncontext } = await load('agent/extensions/yuncontext.ts');
  const handlers = {};
  let calls = 0;
  registerYuncontext(
    { on: (n, fn) => { (handlers[n] ??= []).push(fn); }, registerTool: () => {} },
    {
      fetchBrief: async () => {
        calls++;
        if (calls === 1) throw new Error('transient');
        return 'RECOVERED';
      },
    },
  );
  const brief = handlers.before_agent_start[0];
  assert.equal(await brief({}, { cwd: '/p1' }), undefined);
  const second = await brief({}, { cwd: '/p1' });
  assert.equal(second.message.content, 'RECOVERED');
  assert.equal(await brief({}, { cwd: '/p1' }), undefined, 'latched after success');
  assert.equal(calls, 2);

  // Two consecutive failures should latch.
  const h2 = {};
  let c2 = 0;
  registerYuncontext(
    { on: (n, fn) => { (h2[n] ??= []).push(fn); }, registerTool: () => {} },
    { fetchBrief: async () => { c2++; return undefined; } },
  );
  const b2 = h2.before_agent_start[0];
  assert.equal(await b2({}, { cwd: '/p2' }), undefined);
  assert.equal(await b2({}, { cwd: '/p2' }), undefined);
  assert.equal(await b2({}, { cwd: '/p2' }), undefined);
  assert.equal(c2, 2, 'stops retrying after 2 failures');
});

test('needed-check preserves worker brief across session_compact', async (t) => {
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  const prevSensitive = process.env.PI_DECISIONS_SENSITIVE;
  process.env.PI_SUBAGENT_CHILD = '1';
  delete process.env.PI_DECISIONS_SENSITIVE;
  t.after(() => {
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevChild;
    if (prevSensitive === undefined) delete process.env.PI_DECISIONS_SENSITIVE; else process.env.PI_DECISIONS_SENSITIVE = prevSensitive;
  });
  const src = fs.readFileSync(path.join(root, 'agent/extensions/needed-check.ts'), 'utf8');
  assert.ok(!src.includes('pi.on("session_compact"'), 'session_compact must not clear worker brief');
  assert.ok(src.includes('pi.on("session_start", reset)'));
  assert.ok(src.includes('pi.on("session_tree", reset)'));
  assert.ok(src.includes('pi.on("session_shutdown", reset)'));
});

test('utility-mcp, utility-tools, yunwiki, and health-log enforce lifecycle and observability guards', () => {
  const workerSrc = fs.readFileSync(path.join(root, 'agent/extensions/lib/utility-mcp/worker.mjs'), 'utf8');
  assert.match(workerSrc, /detached:\s*process\.platform !== 'win32'/);
  assert.match(workerSrc, /parentPort\.postMessage\(\{ type: 'child-pid', pid: child\.pid \}\)/);

  const serverSrc = fs.readFileSync(path.join(root, 'agent/extensions/lib/utility-mcp/server.mjs'), 'utf8');
  assert.match(serverSrc, /function killChildProcess\(pid\)/);
  assert.match(serverSrc, /value\.type === 'child-pid'/);
  assert.match(serverSrc, /killChildProcess\(job\.childPid\)/);

  const utilSrc = fs.readFileSync(path.join(root, 'agent/extensions/utility-tools.ts'), 'utf8');
  assert.match(utilSrc, /MAX_CLIENTS = 4/);
  assert.match(utilSrc, /new Map<string, UtilityClient>\(\)/);

  const wikiSrc = fs.readFileSync(path.join(root, 'agent/extensions/yunwiki.ts'), 'utf8');
  assert.match(wikiSrc, /let briefFailures = 0;/);
  assert.match(wikiSrc, /briefFailures >= 2/);

  const healthSrc = fs.readFileSync(path.join(root, 'agent/extensions/health-log.ts'), 'utf8');
  assert.match(healthSrc, /CALL_TTL_MS = 30 \* 60 \* 1000/);
  assert.match(healthSrc, /classifyFailureOrigin/);
  assert.match(healthSrc, /if\(!turnActive&&!dirty&&!helperDirty\)return;/);
  assert.match(healthSrc, /nonNegMs/);
});
