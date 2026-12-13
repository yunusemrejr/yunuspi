import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { SessionManager, getDefaultSessionDir, findMostRecentSession } from '../core/coding-agent/src/core/session-manager.js';
import { createSessionManager } from '../core/coding-agent/src/main.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yp-discovery-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = base;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const cwd = path.join(base, 'a-b'), other = path.join(base, 'a', 'b');
  const dir = getDefaultSessionDir(cwd);
  const write = (id, project = cwd, name = id, extra = {}) => {
    const file = path.join(getDefaultSessionDir(project), name + '.jsonl');
    const header = { type: 'session', id, cwd: project, version: 3, timestamp: new Date().toISOString(), ...extra };
    fs.writeFileSync(file, JSON.stringify(header) + '\n');
    return file;
  };
  return { base, cwd, other, dir, write };
}

test('colliding project directory names stay separate for list, resume, continue and exact IDs', async t => {
  const { cwd, other, dir, write } = fixture(t);
  assert.equal(getDefaultSessionDir(other), dir);
  const local = write('local');
  fs.utimesSync(local, 1, 1);
  write('foreign', other);
  const progress = [];
  assert.deepEqual((await SessionManager.list(cwd, undefined, (...args) => progress.push(args))).map(s => s.id), ['local']);
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  assert.deepEqual((await SessionManager.list(cwd, dir)).map(s => s.id), ['local']);
  assert.equal((await SessionManager.listAll()).length, 2);
  assert.equal(SessionManager.continueRecent(cwd).getSessionId(), 'local');
  const created = await createSessionManager({ sessionId: 'foreign' }, cwd);
  assert.equal(created.getCwd(), cwd);
  assert.equal(created.getSessionId(), 'foreign');
  assert.equal(fs.existsSync(created.getSessionFile()), false);
});

test('ID lookup trusts the header, prefers exact IDs and refuses to guess between prefixes', async t => {
  const { cwd, dir, write } = fixture(t);
  write('sample-one', cwd, 'renamed');
  write('sample-two', cwd, 'sample');
  write('sample', cwd, 'different');
  write(42, cwd, 'bad-id');
  assert.equal((await createSessionManager({ session: 'sample' }, cwd, dir)).getSessionId(), 'sample');
  assert.equal((await createSessionManager({ session: 'sample-o' }, cwd, dir)).getSessionId(), 'sample-one');
  await assert.rejects(createSessionManager({ session: 'sample-' }, cwd, dir), /multiple sessions/i);
  await assert.rejects(createSessionManager({ fork: 'sample-' }, cwd, dir), /multiple sessions/i);
  assert.equal((await SessionManager.list(cwd, dir)).length, 3);
});

test('global fork, local precedence, custom directory and large legacy headers', async t => {
  const { cwd, base, dir, write } = fixture(t);
  const far = path.join(base, 'far');
  write('old-header', far, 'old', { annotation: 'ü'.repeat(530000) });
  const fork = await createSessionManager({ fork: 'old-h' }, cwd);
  assert.equal(fork.getCwd(), cwd);
  assert.equal(fork.getHeader().parentSession, path.join(getDefaultSessionDir(far), 'old.jsonl'));
  write('old-here');
  assert.equal((await createSessionManager({ session: 'old-h' }, cwd)).getSessionId(), 'old-here');
  write('same', cwd, 'one');
  write('same', cwd, 'two');
  await assert.rejects(createSessionManager({ sessionId: 'same' }, cwd, dir), /multiple sessions/i);
});

test('discovery skips special files, broken links and unreadable entries without blocking', { skip: process.platform === 'win32' }, async t => {
  const { cwd, dir, write } = fixture(t);
  const good = write('good');
  fs.symlinkSync(good, path.join(dir, 'alias.jsonl'));
  fs.symlinkSync('missing', path.join(dir, 'broken.jsonl'));
  fs.mkdirSync(path.join(dir, 'folder.jsonl'));
  execFileSync('mkfifo', [path.join(dir, 'pipe.jsonl')], { timeout: 2000 });
  assert.equal(findMostRecentSession(dir, cwd), good);
  assert.deepEqual((await SessionManager.listAll(dir)).map(s => s.path), [good]);
});

test('a unique ID lookup stops at the header of unrelated large transcripts', async t => {
  const { cwd, dir, write } = fixture(t);
  write('selected');
  const unrelated = write('unrelated');
  fs.appendFileSync(unrelated, JSON.stringify({ type: 'message', message: { role: 'user', content: 'x'.repeat(1024 * 1024) } }) + '\n');
  const original = fs.createReadStream;
  let streamed = 0;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = original(file, options);
    if (file === unrelated) stream.on('data', chunk => { streamed += chunk.length; });
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await createSessionManager({ sessionId: 'selected' }, cwd, dir)).getSessionId(), 'selected');
  assert.ok(streamed > 0 && streamed <= 8192, `read ${streamed} unrelated bytes`);
});

test('relative header paths cannot claim the invoking project, and oversized ID scans stop early', async t => {
  const { dir, write, cwd } = fixture(t);
  const relative = write('relative', cwd, 'rel', { cwd: '.' });
  assert.equal(findMostRecentSession(dir, process.cwd()), null);
  assert.deepEqual(await SessionManager.list(process.cwd(), dir), []);
  fs.unlinkSync(relative);
  const huge = write('huge', cwd, 'huge', { annotation: 'x'.repeat(5 * 1024 * 1024) });
  const found = write('small');
  const original = fs.createReadStream;
  let bytes = 0;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = original(file, options);
    if (file === huge) stream.on('data', chunk => { bytes += chunk.length; });
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await createSessionManager({ session: 'small' }, cwd, dir)).getSessionFile(), found);
  assert.ok(bytes > 0 && bytes <= 4 * 1024 * 1024 + 1);
  assert.equal(SessionManager.open(huge).getSessionId(), 'huge', 'explicit paths still load legacy files');
});

test('project ownership recognizes directory aliases but never unrelated folders', { skip: process.platform === 'win32' }, async t => {
  const { base, cwd, dir, write } = fixture(t);
  fs.mkdirSync(cwd);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(cwd, alias);
  const local = write('linked', cwd, 'renamed', { cwd: alias });
  assert.equal(findMostRecentSession(dir, cwd), local);
  assert.equal((await createSessionManager({ sessionId: 'linked' }, cwd, dir)).getSessionFile(), local);
  fs.unlinkSync(alias);
  fs.mkdirSync(alias);
  assert.equal(findMostRecentSession(dir, cwd), null);
});
