import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yunuschromeExtension from '../agent/extensions/yunuschrome.ts';
import { findYunusChrome, callYunusChrome, chromeParameters } from '../agent/extensions/lib/yunuschrome.ts';
import { Value } from 'typebox/value';

test('batch requests without an action pass the schema', () => {
  assert.equal(Value.Check(chromeParameters, { steps: [{ action: 'status' }] }), true);
});

test('native schema exposes targeted and desktop batch arguments', () => {
  assert.equal(Value.Check(chromeParameters, {
    tab: 't1', owned_only: true, snapshot: true, steps: [
      { action: 'snapshot' }, { action: 'click', tab: 't2', owned_only: true, ref: 'e4' },
    ],
  }), true);
  assert.equal(Value.Check(chromeParameters, { steps: [{}] }), false);
  assert.equal(Value.Check(chromeParameters, { steps: [{ action: 'os_key', keys: 'Tab Tab PageDown' },
    { action: 'os_scroll', x: 100, y: 120, dy: 3 }] }), true);
  assert.equal(Value.Check(chromeParameters, { steps: [{ action: 'os_scroll', dy: '3' }] }), false);
  assert.match(chromeParameters.properties.dy.description, /integer wheel notches from -20 to 20/);
});

test('count, ms, timeout, wait, offset and max are integer fields', () => {
  for (const field of ['count', 'ms', 'timeout', 'wait', 'offset', 'max']) {
    assert.equal(Value.Check(chromeParameters, { action: 'wait', [field]: field === 'timeout' ? 100 : 1 }), true, `${field} accepts an integer`);
    assert.equal(Value.Check(chromeParameters, { action: 'wait', [field]: 1.5 }), false, `${field} refuses a fraction`);
  }
});

// Every fake launcher is an executable Node script, so the adapter's lookup, spawn,
// stdin write, timeout and kill paths run for real. Windows does not run shebang files.
const skip = process.platform === 'win32' ? 'executable fake launchers need a shebang' : false;
const shebang = `#!${process.execPath}\n`;

function workspace(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yunuschrome-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Set environment variables for one test and restore the previous values afterwards. */
function withEnv(t, changes) {
  const saved = {};
  for (const key of Object.keys(changes)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** Write an executable launcher whose body is a Node ES module, the shape `yunuschrome call` reads. */
function launcher(dir, name, body, mode = 0o755) {
  const file = path.join(dir, name);
  writeFileSync(file, shebang + body);
  chmodSync(file, mode);
  return file;
}

// A minimal 1x1 PNG. The adapter checks size and MIME only, but a real signature keeps the fixture honest.
const png = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

test('findYunusChrome prefers YUNUSCHROME_BIN and searches PATH only when no override is set', { skip }, t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const fromPath = launcher(binDir, 'yunuschrome', 'process.exit(0)');
  const override = launcher(dir, 'override', 'process.exit(0)');
  assert.equal(findYunusChrome({ YUNUSCHROME_BIN: override, PATH: binDir }), override, 'an explicit YUNUSCHROME_BIN wins over PATH');
  assert.equal(findYunusChrome({ PATH: binDir }), fromPath, 'PATH entries are searched when no override is set');
});

test('findYunusChrome refuses an invalid override instead of falling back', { skip }, t => {
  const dir = workspace(t);
  const liveDir = path.join(dir, 'live');
  mkdirSync(liveDir);
  const live = launcher(liveDir, 'yunuschrome', 'process.exit(0)');
  const plain = launcher(dir, 'plain', 'process.exit(0)', 0o644);
  // An override the owner set is authoritative: a broken one fails the lookup rather than
  // silently running a different launcher from PATH or the home directory.
  assert.equal(findYunusChrome({ YUNUSCHROME_BIN: plain, PATH: liveDir }), undefined, 'a non-executable override does not fall through to PATH');
  assert.equal(findYunusChrome({ YUNUSCHROME_BIN: path.join(dir, 'missing'), PATH: liveDir }), undefined, 'a missing override does not fall through to PATH');
  assert.equal(findYunusChrome({ PATH: liveDir }), live, 'PATH is still searched without an override');
});

test('callYunusChrome returns text and data from a successful call', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'ok', "console.log(JSON.stringify({ ok: true, text: 'snapshot ok', data: { tabs: 2 } }));");
  const result = await callYunusChrome(bin, { action: 'status' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details, { tabs: 2 });
  assert.deepEqual(result.content, [{ type: 'text', text: 'snapshot ok' }]);
});

test('callYunusChrome keeps the launcher JSON error when a large request aborts the stdin write', { skip }, async t => {
  const dir = workspace(t);
  // Answer and exit without reading stdin: the adapter's write of the oversized request fails with EPIPE.
  const bin = launcher(dir, 'hangup', "require('node:fs').writeSync(1, JSON.stringify({ ok: false, code: 'bad_request', error: 'text is too long' }) + '\\n'); process.exit(0);");
  const result = await callYunusChrome(bin, { action: 'type', text: 'x'.repeat(1_000_000) });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'bad_request: text is too long', 'the launcher reply survives the broken stdin pipe');
});

test('callYunusChrome inlines an image only from the yunuschrome cache directory', { skip }, async t => {
  const dir = workspace(t);
  const cacheRoot = path.join(dir, 'cache');
  const shots = path.join(cacheRoot, 'yunuschrome', 'shots');
  mkdirSync(shots, { recursive: true });
  withEnv(t, { XDG_CACHE_HOME: cacheRoot });
  const inside = path.join(shots, 'shot.png');
  writeFileSync(inside, png);
  const bin = launcher(dir, 'shot', `console.log(JSON.stringify({ ok: true, text: 'captured', image: { path: ${JSON.stringify(inside)}, mime: 'image/png' } }));`);
  const result = await callYunusChrome(bin, { action: 'screenshot' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/png', data: png.toString('base64') });

  const outside = path.join(dir, 'outside.png');
  writeFileSync(outside, png);
  const stray = launcher(dir, 'stray', `console.log(JSON.stringify({ ok: true, text: 'captured', image: { path: ${JSON.stringify(outside)}, mime: 'image/png' } }));`);
  const refused = await callYunusChrome(stray, { action: 'screenshot' });
  assert.equal(refused.isError, undefined);
  assert.equal(refused.content.some(part => part.type === 'image'), false, 'nothing outside the cache directory is read');

  const directory = path.join(shots, 'not-a-file');
  mkdirSync(directory);
  const dirLauncher = launcher(dir, 'dir', `console.log(JSON.stringify({ ok: true, text: 'captured', image: { path: ${JSON.stringify(directory)}, mime: 'image/png' } }));`);
  const notFile = await callYunusChrome(dirLauncher, { action: 'screenshot' });
  assert.equal(notFile.isError, undefined);
  assert.equal(notFile.content.some(part => part.type === 'image'), false, 'a directory inside the cache is not a regular file');
});

test('callYunusChrome refuses a symlinked image even inside the cache directory', { skip }, async t => {
  const dir = workspace(t);
  const cacheRoot = path.join(dir, 'cache');
  const shots = path.join(cacheRoot, 'yunuschrome', 'shots');
  mkdirSync(shots, { recursive: true });
  withEnv(t, { XDG_CACHE_HOME: cacheRoot });
  const real = path.join(dir, 'real.png');
  writeFileSync(real, png);
  const link = path.join(shots, 'link.png');
  symlinkSync(real, link);
  const bin = launcher(dir, 'link', `console.log(JSON.stringify({ ok: true, text: 'captured', image: { path: ${JSON.stringify(link)}, mime: 'image/png' } }));`);
  const result = await callYunusChrome(bin, { action: 'screenshot' });
  assert.equal(result.isError, undefined);
  assert.equal(result.content.some(part => part.type === 'image'), false, 'the link target is not read');
});

test('callYunusChrome returns the success text when the model cannot accept images', { skip }, async t => {
  const dir = workspace(t);
  const cacheRoot = path.join(dir, 'cache');
  const shots = path.join(cacheRoot, 'yunuschrome', 'shots');
  mkdirSync(shots, { recursive: true });
  withEnv(t, { XDG_CACHE_HOME: cacheRoot });
  const imagePath = path.join(shots, 'shot.png');
  writeFileSync(imagePath, png);
  const bin = launcher(dir, 'shot', `console.log(JSON.stringify({ ok: true, text: 'captured', image: { path: ${JSON.stringify(imagePath)}, mime: 'image/png' } }));`);
  const result = await callYunusChrome(bin, { action: 'screenshot' }, undefined, false);
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /does not accept images/);
  assert.equal(result.content.length, 1);
});

test('callYunusChrome surfaces bounded stderr when the launcher exits with a usage error', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'usage', "require('node:fs').writeSync(2, 'Unknown flag --nope.\\n'); process.exit(2);");
  const result = await callYunusChrome(bin, { action: 'status' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unknown flag --nope\./, 'exit code 2 reports what the launcher wrote to stderr');

  const noisy = launcher(dir, 'noisy', "require('node:fs').writeSync(2, 'E'.repeat(32 * 1024)); process.exit(2);");
  const bounded = await callYunusChrome(noisy, { action: 'status' });
  assert.equal(bounded.isError, true);
  assert.ok(bounded.content[0].text.length <= 8192, `stderr is clipped to a bounded message, got ${bounded.content[0].text.length} characters`);
});

test('callYunusChrome surfaces a launcher error as code and message on a failed result', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'fail', "console.log(JSON.stringify({ ok: false, code: 'refused', error: 'owner declined' })); process.exit(1);");
  const result = await callYunusChrome(bin, { action: 'open', url: 'https://example.com' });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'refused: owner declined');
});

test('callYunusChrome returns completed steps and recovery details for a partial failure', { skip }, async t => {
  const dir = workspace(t);
  const text = '[1 snapshot] t1 inspected.\n[2 click] failed: Missing.\nEarlier steps already ran.';
  const data = { steps: [{ ok: true }, { ok: false, code: 'not_found' }] };
  const reply = { ok: false, code: 'not_found', error: 'click failed', text, data };
  const bin = launcher(dir, 'partial', `console.log(${JSON.stringify(JSON.stringify(reply))}); process.exit(1);`);
  const result = await callYunusChrome(bin, { tab: 't1', owned_only: true, steps: [{ action: 'snapshot' }, { action: 'click', ref: 'e4' }] });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text }]);
  assert.deepEqual(result.details, data);
});

test('callYunusChrome reports a non-JSON reply as an invalid response', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'garbled', "console.log('not json');");
  const result = await callYunusChrome(bin, { action: 'status' });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'chrome: invalid response from launcher.');
});

test('callYunusChrome times out a silent launcher within its budget', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'slow', 'setTimeout(() => {}, 5000);');
  const started = Date.now();
  const result = await callYunusChrome(bin, { action: 'status' }, undefined, true, 150);
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'chrome: timed out.');
  assert.ok(Date.now() - started < 4000, 'the launcher was killed instead of waited out');
});

test('callYunusChrome aborts in flight and before spawn on the tool signal', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'slow', 'setTimeout(() => {}, 5000);');
  const controller = new AbortController();
  const pending = callYunusChrome(bin, { action: 'status' }, controller.signal, true, 10_000);
  setTimeout(() => controller.abort(), 50);
  const aborted = await pending;
  assert.equal(aborted.isError, true);
  assert.equal(aborted.content[0].text, 'chrome: aborted.');

  const already = new AbortController();
  already.abort();
  const before = await callYunusChrome(bin, { action: 'status' }, already.signal);
  assert.equal(before.content[0].text, 'chrome: aborted.');
});

test('the default extension registers the chrome tool with the launcher and session wiring', { skip }, async t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  // Echo the incoming request back as text, so the session the extension sent is visible in the result.
  launcher(binDir, 'yunuschrome', "let s = ''; process.stdin.on('data', c => s += c).on('end', () => console.log(JSON.stringify({ ok: true, text: s })));");
  withEnv(t, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, YUNUSCHROME_BIN: undefined });
  const tools = new Map();
  yunuschromeExtension({ registerTool: tool => tools.set(tool.name, tool) });
  const tool = tools.get('chrome');
  assert.equal(tool?.name, 'chrome');
  const ctx = { sessionManager: { getSessionId: () => 'sess-123' }, model: { input: ['text', 'image'] } };
  const result = await tool.execute('call-1', { action: 'status' }, undefined, undefined, ctx);
  assert.match(result.content[0].text, /"session":"pi-sess-123"/);
  const open = { action: 'open', url: 'https://example.org' };
  const run = input => tool.execute('c', input, undefined, undefined, ctx);
  assert.equal((await tool.execute('id',open,AbortSignal.abort(),undefined,ctx)).isError,true);
  assert.equal((await run({...open,url:'localhost:3000'})).isError, undefined);
  assert.equal((await run({...open,url:'http://localhost:3000/'})).isError, undefined, 'a second open of the page reaches yunuschrome, which refreshes the tab it has');
  const batch = { tab: 't1', owned_only: true, snapshot: true, steps: [open, { action: 'snapshot', tab: 't2' }] };
  const echoed = JSON.parse((await run(batch)).content[0].text);
  assert.deepEqual(echoed, {
    ...batch, session: 'pi-sess-123', steps: [{ ...open, terminal_fallback: false }, batch.steps[1]],
  });
  const desktop = { steps: [{ action: 'os_screenshot' }, { action: 'os_key', keys: 'Tab Tab PageDown' },
    { action: 'os_scroll', x: 100, y: 120, dy: 3 }] };
  assert.deepEqual(JSON.parse((await run(desktop)).content[0].text), { ...desktop, session: 'pi-sess-123' });
  assert.equal((await run(open)).isError, undefined);
  assert.equal((await run({...open,action:'go'})).isError, undefined);
});

test('the extension clamps a long session id to what the launcher accepts', { skip }, async t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  launcher(binDir, 'yunuschrome', "let s = ''; process.stdin.on('data', c => s += c).on('end', () => console.log(JSON.stringify({ ok: true, text: s })));");
  withEnv(t, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, YUNUSCHROME_BIN: undefined });
  const tools = new Map();
  yunuschromeExtension({ registerTool: tool => tools.set(tool.name, tool) });
  const ctx = { sessionManager: { getSessionId: () => 's'.repeat(300) }, model: { input: ['text'] } };
  const result = await tools.get('chrome').execute('call-2', { action: 'status' }, undefined, undefined, ctx);
  const echoed = JSON.parse(result.content[0].text);
  assert.ok(echoed.session.startsWith('pi-'), 'the session keeps its pi- prefix');
  assert.ok(echoed.session.length <= 100, `the session id is clamped to the launcher's 100-character limit, got ${echoed.session.length}`);
});

test('the extension registers nothing for an invalid override, even when a launcher is on PATH', { skip }, t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  launcher(binDir, 'yunuschrome', 'process.exit(0)');
  // An owner-set override that does not resolve is not a reason to register a different launcher,
  // and the home launcher must not be consulted while the override is set.
  withEnv(t, { YUNUSCHROME_BIN: path.join(dir, 'missing'), PATH: binDir });
  const tools = new Map();
  yunuschromeExtension({ registerTool: tool => tools.set(tool.name, tool) });
  assert.equal(tools.size, 0);
});
