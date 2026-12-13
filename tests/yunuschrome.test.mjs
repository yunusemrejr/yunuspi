import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yunuschromeExtension from '../agent/extensions/yunuschrome.ts';
import { findYunusChrome, callYunusChrome, chromeParameters } from '../agent/extensions/lib/yunuschrome.ts';
import { Value } from 'typebox/value';

test('batch requests without an action pass the schema', () => {
  assert.equal(Value.Check(chromeParameters, { steps: [{ action: 'status' }] }), true);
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

test('findYunusChrome prefers YUNUSCHROME_BIN and falls back to PATH executables only', { skip }, t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const fromPath = launcher(binDir, 'yunuschrome', 'process.exit(0)');
  const override = launcher(dir, 'override', 'process.exit(0)');
  assert.equal(findYunusChrome({ YUNUSCHROME_BIN: override, PATH: binDir }), override, 'an explicit YUNUSCHROME_BIN wins over PATH');
  assert.equal(findYunusChrome({ PATH: binDir }), fromPath, 'PATH entries are searched when no override is set');
});

test('findYunusChrome skips non-executable candidates and keeps searching PATH', { skip }, t => {
  const dir = workspace(t);
  const deadDir = path.join(dir, 'dead');
  const liveDir = path.join(dir, 'live');
  mkdirSync(deadDir);
  mkdirSync(liveDir);
  const plain = launcher(deadDir, 'yunuschrome', 'process.exit(0)', 0o644);
  const live = launcher(liveDir, 'yunuschrome', 'process.exit(0)');
  const env = { YUNUSCHROME_BIN: plain, PATH: `${deadDir}${path.delimiter}${liveDir}` };
  // A non-executable override is refused, and the search falls through to the executable on PATH.
  assert.equal(findYunusChrome(env), live);
  assert.notEqual(findYunusChrome({ PATH: deadDir }), plain, 'a mode-644 file is not a launcher');
});

test('callYunusChrome returns text and data from a successful call', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'ok', "console.log(JSON.stringify({ ok: true, text: 'snapshot ok', data: { tabs: 2 } }));");
  const result = await callYunusChrome(bin, { action: 'status' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details, { tabs: 2 });
  assert.deepEqual(result.content, [{ type: 'text', text: 'snapshot ok' }]);
});

test('callYunusChrome attaches an image the model can read and refuses one it cannot', { skip }, async t => {
  const dir = workspace(t);
  const imagePath = path.join(dir, 'shot.png');
  writeFileSync(imagePath, png);
  const bin = launcher(dir, 'shot', `console.log(JSON.stringify({ ok: true, text: 'captured', image: { path: ${JSON.stringify(imagePath)}, mime: 'image/png' } }));`);
  const result = await callYunusChrome(bin, { action: 'screenshot' }, undefined, true);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/png', data: png.toString('base64') });

  const refused = await callYunusChrome(bin, { action: 'screenshot' }, undefined, false);
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'screenshot: select a model that accepts images.');
});

test('callYunusChrome surfaces a launcher error as code and message on a failed result', { skip }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'fail', "console.log(JSON.stringify({ ok: false, code: 'refused', error: 'owner declined' })); process.exit(1);");
  const result = await callYunusChrome(bin, { action: 'open', url: 'https://example.com' });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'refused: owner declined');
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
  const saved = { PATH: process.env.PATH, YUNUSCHROME_BIN: process.env.YUNUSCHROME_BIN };
  process.env.PATH = `${binDir}${path.delimiter}${saved.PATH ?? ''}`;
  delete process.env.YUNUSCHROME_BIN;
  t.after(() => {
    process.env.PATH = saved.PATH;
    if (saved.YUNUSCHROME_BIN === undefined) delete process.env.YUNUSCHROME_BIN;
    else process.env.YUNUSCHROME_BIN = saved.YUNUSCHROME_BIN;
  });
  const tools = new Map();
  yunuschromeExtension({ registerTool: tool => tools.set(tool.name, tool) });
  const tool = tools.get('chrome');
  assert.equal(tool?.name, 'chrome');
  const ctx = { sessionManager: { getSessionId: () => 'sess-123' }, model: { input: ['text', 'image'] } };
  const result = await tool.execute('call-1', { action: 'status' }, undefined, undefined, ctx);
  assert.match(result.content[0].text, /"session":"pi-sess-123"/);
});

test('the default extension registers nothing when no launcher can be found', { skip }, t => {
  const saved = { PATH: process.env.PATH, YUNUSCHROME_BIN: process.env.YUNUSCHROME_BIN };
  process.env.PATH = '';
  delete process.env.YUNUSCHROME_BIN;
  t.after(() => {
    process.env.PATH = saved.PATH;
    if (saved.YUNUSCHROME_BIN === undefined) delete process.env.YUNUSCHROME_BIN;
    else process.env.YUNUSCHROME_BIN = saved.YUNUSCHROME_BIN;
  });
  // With PATH empty the only remaining candidate is the home launcher, which a public run does not have.
  if (findYunusChrome() !== undefined) return t.skip('a real yunuschrome launcher is installed on this machine');
  const tools = new Map();
  yunuschromeExtension({ registerTool: tool => tools.set(tool.name, tool) });
  assert.equal(tools.size, 0);
});
