// Tests for the native yunskills extension and the launcher transport it shares.
// `yunskills` is a stand-alone launcher that answers one JSON request on stdin with one JSON
// envelope on stdout (`call` verb), so every fake launcher here is an executable Node script in a
// temp dir. No test reads the real ~/.local/bin/yunskills, the real skill folders or any home path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Value } from 'typebox/value';

const root = path.resolve(import.meta.dirname, '..');
const extensionsDir = path.join(root, 'agent', 'extensions');
const LIB = path.join(extensionsDir, 'lib', 'yunskills.ts');
const CLI = path.join(extensionsDir, 'lib', 'local-cli.ts');

async function load(file) {
  try { return await import(pathToFileURL(file).href); } catch (error) {
    // A module that exists but fails to import is a failure, never a skip.
    assert.fail(`${file.slice(root.length + 1)} could not be imported: ${error.message}`);
  }
}

const skipLib = false;
const skipCli = false;
const lib = await load(LIB);
const cli = await load(CLI);

// Find the extension that wires `skills` to the launcher, whatever file it lives in,
// so an arriving extension is picked up without this test knowing its name.
const extensionFiles = existsSync(extensionsDir)
  ? readdirSync(extensionsDir).filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map(name => path.join(extensionsDir, name))
    .filter(file => readFileSync(file, 'utf8').includes('callYunusSkills('))
  : [];
assert.equal(extensionFiles.length, 1, 'exactly one extension wires the skills launcher');
const skipExtension = false;
const extension = (await load(extensionFiles[0])).default;

// Windows does not run shebang files, so executable fake launchers cannot start there.
const skipExec = process.platform === 'win32' ? 'executable fake launchers need a shebang' : false;
const shebang = `#!${process.execPath}\n`;

function workspace(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yunskills-'));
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

/** Write an executable launcher whose body is a Node script. */
function launcher(dir, name, body, mode = 0o755) {
  const file = path.join(dir, name);
  writeFileSync(file, shebang + body);
  chmodSync(file, mode);
  return file;
}

/** A fake `yunskills` launcher that answers the stdin request with the given JSON envelope. */
const reply = (envelope, code = 0) => `let s = ''; process.stdin.on('data', c => s += c).on('end', () => {
  process.stdout.write(${JSON.stringify(JSON.stringify(envelope))} + '\\n');
  ${code ? `process.exitCode = ${code};` : ''}
});`;

function register() {
  const tools = new Map();
  extension({ registerTool: tool => tools.set(tool.name, tool) });
  return tools;
}

const onlyTool = tools => tools.get('skills') ?? tools.get('yunskills') ?? [...tools.values()][0];

test('the extension registers the skills tool only when a launcher resolves', { skip: skipExtension || skipExec }, t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  launcher(binDir, 'yunskills', reply({ ok: true, text: 'x', data: {} }));
  const override = launcher(dir, 'override', reply({ ok: true, text: 'x', data: {} }));

  withEnv(t, { YUNSKILLS_BIN: override, PATH: binDir });
  assert.ok(onlyTool(register()), 'YUNSKILLS_BIN registers the tool even when PATH holds another launcher');

  withEnv(t, { YUNSKILLS_BIN: undefined, PATH: binDir });
  assert.ok(onlyTool(register()), 'PATH entries are searched when no override is set');

  // An explicit override is authoritative: a broken one disables the tool instead of silently
  // running a different launcher from PATH or the home directory.
  withEnv(t, { YUNSKILLS_BIN: path.join(dir, 'missing'), PATH: binDir });
  assert.equal(register().size, 0, 'a missing override does not fall through to PATH');

  const plain = launcher(dir, 'plain', reply({ ok: true, text: 'x', data: {} }), 0o644);
  withEnv(t, { YUNSKILLS_BIN: plain, PATH: binDir });
  assert.equal(register().size, 0, 'a non-executable override does not fall through to PATH');

  // With HOME pointed at an empty temp dir, the home fallback resolves to nothing either:
  // the tool is truly absent rather than wired to the real machine's launcher.
  const home = path.join(dir, 'home');
  mkdirSync(home);
  withEnv(t, { HOME: home, YUNSKILLS_BIN: undefined, PATH: path.join(dir, 'empty') });
  assert.equal(register().size, 0, 'no launcher anywhere registers nothing');
});

test('the schema takes integer pagination fields and at most ten names', { skip: skipLib }, () => {
  const schema = lib.skillsParameters;
  for (const [field, value] of [['variant', 2], ['offset', 0], ['max', 1]]) {
    assert.equal(Value.Check(schema, { action: 'list', [field]: value }), true, `${field} accepts an integer`);
    assert.equal(Value.Check(schema, { action: 'list', [field]: value + 0.5 }), false, `${field} refuses a fraction`);
  }
  assert.equal(Value.Check(schema, { action: 'list', max: 0 }), false, 'max is at least 1');
  assert.equal(Value.Check(schema, { action: 'list', variant: 0 }), false, 'variant is at least 1');

  const names = Array.from({ length: 11 }, (_, i) => `skill-${i}`);
  assert.equal(Value.Check(schema, { action: 'compare', names: names.slice(0, 10) }), true, 'ten names are accepted');
  assert.equal(Value.Check(schema, { action: 'compare', names }), false, 'eleven names are refused');
  assert.equal(Value.Check(schema, { action: 'compare', names: 'one' }), false, 'names must be an array');

  assert.equal(Value.Check(schema, { action: 'suggest', query: 'a short promo video' }), true, 'suggest takes a query');
  assert.equal(Value.Check(schema, { action: 'not-a-verb' }), false, 'unknown actions are refused by the enum');
});

test('the registered tool exposes the same schema and returns the launcher text and data', { skip: skipExtension || skipExec }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'yunskills', reply({ ok: true, text: '1. color-type · design & UI · match 91%', data: { suggestions: [{ name: 'color-type' }] } }));
  withEnv(t, { YUNSKILLS_BIN: bin, PATH: dir });
  const tool = onlyTool(register());
  assert.equal(Value.Check(tool.parameters, { action: 'list', max: 5 }), true, 'the registered tool takes integer fields');
  assert.equal(Value.Check(tool.parameters, { action: 'list', max: 5.5 }), false, 'the registered tool refuses fractions');

  const result = await tool.execute('call-1', { action: 'suggest', query: 'palette' }, undefined, undefined, {});
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: '1. color-type · design & UI · match 91%' }]);
  assert.deepEqual(result.details, { suggestions: [{ name: 'color-type' }] });
});

test('callYunusSkills returns text and data from a successful call', { skip: skipLib || skipExec }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'ok', reply({ ok: true, text: 'skill index built', data: { skills: 2 } }));
  const result = await lib.callYunusSkills(bin, { action: 'list' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: 'text', text: 'skill index built' }]);
  assert.deepEqual(result.details, { skills: 2 });
});

test('callYunusSkills keeps a JSON error envelope as code and message', { skip: skipLib || skipExec }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'fail', reply({ ok: false, code: 'not_found', error: 'No skill named "nope".' }, 1));
  const result = await lib.callYunusSkills(bin, { action: 'show', name: 'nope' });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'not_found: No skill named "nope".');
});

test('a non-JSON reply and a usage error on stderr are reported, the stderr bounded', { skip: skipLib || skipExec }, async t => {
  const dir = workspace(t);
  const garbled = launcher(dir, 'garbled', "console.log('not json');");
  const invalid = await lib.callYunusSkills(garbled, { action: 'list' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.content[0].text, 'skills: invalid response from launcher.');

  // Exit 2 explains itself only on stderr; the adapter carries that diagnostic.
  const usage = launcher(dir, 'usage', "require('node:fs').writeSync(2, 'Unknown flag --nope.\\n'); process.exit(2);");
  const known = await lib.callYunusSkills(usage, { action: 'list' });
  assert.equal(known.isError, true);
  assert.match(known.content[0].text, /Unknown flag --nope\./);

  // The message is bounded: the transport keeps the tail of a 32 KB stderr, and the caller's
  // text stays short enough to send.
  const noisy = launcher(dir, 'noisy', "require('node:fs').writeSync(2, 'E'.repeat(32 * 1024)); process.exit(2);");
  const bounded = await lib.callYunusSkills(noisy, { action: 'list' });
  assert.equal(bounded.isError, true);
  assert.ok(bounded.content[0].text.length <= 8192, `stderr is clipped to a bounded message, got ${bounded.content[0].text.length} characters`);
});

test('callYunusSkills times out a silent launcher within its budget', { skip: skipLib || skipExec }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'slow', 'setTimeout(() => {}, 5000);');
  const started = Date.now();
  const result = await lib.callYunusSkills(bin, { action: 'list' }, undefined, 150);
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'skills: timed out.');
  assert.ok(Date.now() - started < 4000, 'the launcher was killed instead of waited out');
});

test('callYunusSkills aborts in flight and before spawn on the tool signal', { skip: skipLib || skipExec }, async t => {
  const dir = workspace(t);
  const bin = launcher(dir, 'slow', 'setTimeout(() => {}, 5000);');

  const controller = new AbortController();
  const pending = lib.callYunusSkills(bin, { action: 'list' }, controller.signal, 10_000);
  setTimeout(() => controller.abort(), 50);
  const aborted = await pending;
  assert.equal(aborted.isError, true);
  assert.equal(aborted.content[0].text, 'skills: aborted.');

  const already = new AbortController();
  already.abort();
  const before = await lib.callYunusSkills(bin, { action: 'list' }, already.signal);
  assert.equal(before.isError, true);
  assert.equal(before.content[0].text, 'skills: aborted.');
});

test('the shared transport resolves a launcher from the override or PATH only', { skip: skipCli || skipExec }, t => {
  const dir = workspace(t);
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const fromPath = launcher(binDir, 'yunskills', 'process.exit(0)');
  const override = launcher(dir, 'override', 'process.exit(0)');
  const find = cli.findLocalLauncher;
  assert.equal(find('yunskills', { YUNSKILLS_BIN: override, PATH: binDir }), override, 'an explicit override wins over PATH');
  assert.equal(find('yunskills', { PATH: binDir }), fromPath, 'PATH is searched when no override is set');
  const plain = launcher(dir, 'plain', 'process.exit(0)', 0o644);
  assert.equal(find('yunskills', { YUNSKILLS_BIN: plain, PATH: binDir }), undefined, 'a non-executable override does not fall through');
  assert.equal(find('yunskills', { YUNSKILLS_BIN: path.join(dir, 'missing'), PATH: binDir }), undefined, 'a missing override does not fall through');
});

test('the shared transport keeps its diagnostic when the launcher exits before reading stdin', { skip: skipCli || skipExec }, async t => {
  const dir = workspace(t);
  // Answer and exit without reading stdin: the oversized request write fails with EPIPE,
  // and the launcher's own diagnostic must still reach the caller.
  const bin = launcher(dir, 'hangup', "require('node:fs').writeSync(1, JSON.stringify({ ok: false, code: 'bad_request', error: 'query is too long' }) + '\\n'); process.exit(0);");
  const envelope = await cli.callLocalCli(bin, { action: 'search', query: 'x'.repeat(1_000_000) }, { label: 'skills' });
  assert.equal(envelope.ok, false);
  assert.equal(envelope.code, 'bad_request');
  assert.equal(envelope.error, 'query is too long');
});

test('missing action-specific arguments give a repair before launching a process', async () => {
 for (const [action,field] of [['show','name'],['search','query'],['suggest','query'],['compare','names']]) {
   const result=await lib.callYunusSkills('no-launcher-needed',{action});
   assert.equal(result.isError,true);
   assert.match(result.content[0].text,new RegExp(action+'.*'+field));
 }
});

test('compare needs two names and harness can list all harnesses', async t => {
  const result = await lib.callYunusSkills('no-launcher-needed', { action: 'compare', names: ['one'] });
  assert.match(result.content[0].text, /at least two/);
  if (skipCli || skipExec) return;
  const bin = launcher(workspace(t), 'harnesses', "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ ok: true, text: 'all' })));");
  assert.equal((await lib.callYunusSkills(bin, { action: 'harness' })).content[0].text, 'all');
});
