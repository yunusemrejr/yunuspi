// Saving to disk on the real system. These run on every platform and are part of the
// Windows platform step, where a folder fsync or a POSIX mode check fails for every user.
import assert from 'node:assert/strict';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  desktopInputDelivered, existingDesktopQueueRecovery, markDesktopInputDelivered, writeDesktopQueueRecovery,
} from '../core/coding-agent/src/core/desktop-queue-recovery.js';
import { migrateSessionEntries, SessionManager } from '../core/coding-agent/src/core/session-manager.js';
import { withSessionWriteLock } from '../core/coding-agent/src/utils/session-write-lock.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-persist-'));
const homedir = os.homedir;
os.homedir = () => home;
syncBuiltinESMExports();
const reminders = await import('../agent/extensions/lib/reminders-state.ts');
test.after(() => {
  os.homedir = homedir;
  syncBuiltinESMExports();
  fs.rmSync(home, { recursive: true, force: true });
});

function session() {
  const dir = fs.mkdtempSync(path.join(home, 'session-'));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: 'user', content: 'first prompt', timestamp: Date.now() });
  return { dir, manager };
}

test('the first prompt of a session is written and can be reopened', () => {
  const { dir, manager } = session();
  manager.flush();
  manager.appendMessage({ role: 'user', content: 'second prompt', timestamp: Date.now() }, { durable: true });
  const reopened = SessionManager.open(manager.getSessionFile(), dir);
  assert.deepEqual(reopened.getEntries().filter(e => e.type === 'message').map(e => e.message.content), ['first prompt', 'second prompt']);
});

test('a transcript cut off mid-record is set aside and the rest opens', () => {
  const { dir, manager } = session();
  manager.flush();
  fs.appendFileSync(manager.getSessionFile(), '{"type":"mess');
  const reopened = SessionManager.open(manager.getSessionFile(), dir);
  assert.equal(reopened.getEntries().filter(e => e.type === 'message').length, 1);
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.incomplete-')).length, 1);
});

test('pending desktop input is saved, found again and marked delivered', () => {
  const { manager } = session();
  manager.flush();
  const batch = randomUUID(), id = randomUUID();
  writeDesktopQueueRecovery(manager, batch, [{ id, kind: 'followUp', text: 'queued', images: [] }]);
  assert.deepEqual(existingDesktopQueueRecovery(manager, batch), { id: batch, count: 1 });
  markDesktopInputDelivered(manager, id);
  assert.equal(desktopInputDelivered(manager, id), true);
  markDesktopInputDelivered(manager, batch, { removeBatch: true });
  assert.equal(existingDesktopQueueRecovery(manager, batch), undefined);
});

test('a reminder delivery in progress is recorded durably', () => {
  const sid = randomUUID();
  const state = reminders.defaultRemindersState();
  state.pendingDelivery = randomUUID();
  assert.equal(reminders.writeRemindersState(sid, state), true);
  assert.equal(reminders.readRemindersState(sid).pendingDelivery, state.pendingDelivery);
});

const user = content => ({ role: 'user', content, timestamp: Date.now() });
const contents = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const texts = manager => manager.getEntries().filter(e => e.type === 'message').map(e => e.message.content);
const fixture = (records) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(home), 'fixture-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, records.map(record => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600 });
  return { dir, file };
};
const header = (extra) => ({ type: 'session', id: 'synthetic', timestamp: new Date(0).toISOString(), cwd: home, ...extra });

/** Run `action` with some `fs` functions replaced, also for the modules under test. */
function patched(replacements, action) {
  const originals = {};
  for (const [name, replace] of Object.entries(replacements)) {
    originals[name] = fs[name];
    fs[name] = replace(fs[name]);
  }
  syncBuiltinESMExports();
  try { return action(); }
  finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
}
// Entry writes go to a descriptor; the lock's owner file is written by path.
const fullDisk = write => (target, data, ...rest) => {
  if (typeof target !== 'number') return write(target, data, ...rest);
  write(target, String(data).slice(0, 10));
  throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
};

test('a session file removed or emptied while open comes back whole', () => {
  for (const lose of [fs.unlinkSync, file => fs.truncateSync(file)]) {
    const { dir, manager } = session();
    manager.flush();
    lose(manager.getSessionFile());
    manager.appendMessage(user('second prompt'));
    assert.equal(contents(manager.getSessionFile())[0].type, 'session');
    assert.deepEqual(texts(SessionManager.open(manager.getSessionFile(), dir)), ['first prompt', 'second prompt']);
  }
});

test('a failed branch extraction leaves no broken file behind', () => {
  const { dir, manager } = session();
  const leaf = manager.appendMessage(user('second prompt'));
  assert.throws(() => patched({ writeFileSync: fullDisk }, () => manager.createBranchedSession(leaf)), /full disk/);
  manager.appendMessage(user('third prompt'));
  assert.equal(contents(manager.getSessionFile())[0].type, 'session');
  assert.deepEqual(texts(SessionManager.open(manager.getSessionFile(), dir)), ['first prompt', 'second prompt', 'third prompt']);
});

test('a migration that cannot be written keeps the old file', () => {
  const { dir, file } = fixture([header({ version: 2 }), { type: 'message', id: 'a', parentId: null, message: user('kept') }]);
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => patched({ writeFileSync: fullDisk }, () => SessionManager.open(file, dir)), /full disk/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['session.jsonl']);
  assert.deepEqual(texts(SessionManager.open(file, dir)), ['kept']);
  assert.equal(contents(file)[0].version, 3);
  assert.deepEqual(fs.readdirSync(dir), ['session.jsonl']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('forking an old session keeps its branch', () => {
  const { dir, file } = fixture([header(),
    { type: 'message', message: user('one') },
    { type: 'message', message: user('two') },
    { type: 'compaction', summary: 's', firstKeptEntryIndex: 2, tokensBefore: 1 }]);
  const before = fs.readFileSync(file, 'utf8');
  const fork = SessionManager.forkFrom(file, dir, path.join(dir, 'forks'));
  const branch = fork.getBranch();
  assert.deepEqual(branch.map(e => e.type), ['message', 'message', 'compaction']);
  assert.equal(branch[2].firstKeptEntryId, branch[1].id);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the source is only read');
});

test('the session list reads lines as the loader does and tolerates empty content', async () => {
  const { dir } = fixture([header({ version: 3 }),
    { type: 'message', id: 'a', parentId: null, message: { role: 'assistant', content: null } },
    { type: 'message', id: 'b', parentId: 'a', message: user('before after') },
    { type: 'message', id: 'c', parentId: 'b', message: null },
    { type: 'message', id: 'd', parentId: 'c', message: { role: 'user', content: [null, { type: 'text', text: 'last' }] } }]);
  const [info] = await SessionManager.listAll(dir);
  assert.equal(info?.firstMessage, 'before after');
  assert.equal(info.messageCount, 4);
});

test('migrated entry ids never collide', () => {
  const ids = ['aaaaaaaa', 'aaaaaaaa', 'bbbbbbbb'];
  const original = crypto.randomUUID;
  const entries = [header(), { type: 'message', message: user('one') }, { type: 'message', message: user('two') }];
  crypto.randomUUID = () => `${ids.shift()}-0000-4000-8000-000000000000`;
  syncBuiltinESMExports();
  try { migrateSessionEntries(entries); }
  finally { crypto.randomUUID = original; syncBuiltinESMExports(); }
  assert.deepEqual(entries.slice(1).map(e => e.id), ['aaaaaaaa', 'bbbbbbbb']);
});

test('a partial append is cut off even when the append handle cannot truncate', () => {
  const { dir, manager } = session();
  manager.flush();
  const appendHandles = new Set();
  // What Windows does with an append handle; on Windows the real call fails the same way.
  patched({
    openSync: open => (file, flags, ...rest) => {
      const fd = open(file, flags, ...rest);
      if (typeof flags === 'number' ? flags & fs.constants.O_APPEND : String(flags).startsWith('a')) appendHandles.add(fd);
      else appendHandles.delete(fd);
      return fd;
    },
    ftruncateSync: truncate => (fd, size) => {
      if (appendHandles.has(fd)) throw Object.assign(new Error('synthetic EPERM'), { code: 'EPERM' });
      return truncate(fd, size);
    },
    writeFileSync: fullDisk,
  }, () => assert.throws(() => manager.appendMessage(user('lost')), /full disk/));
  manager.appendMessage(user('second prompt'));
  assert.deepEqual(texts(SessionManager.open(manager.getSessionFile(), dir)), ['first prompt', 'second prompt']);
});

const ownerName = () => `owner-${process.ppid}-${randomUUID()}`;
const otherWriter = lock => {
  fs.mkdirSync(lock);
  const owner = path.join(lock, ownerName());
  fs.writeFileSync(owner, JSON.stringify({ pid: process.ppid }));
  return owner;
};

test('a late reclaimer cannot remove the lock a new writer took', () => {
  const { file } = fixture([header({ version: 3 })]);
  const lock = `${file}.write-lock`;
  fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(0), new Date(0));
  let owner;
  patched({
    statSync: stat => (target, ...rest) => {
      const result = stat(target, ...rest);
      // Between this reclaimer's age check and its removal, another one wins and writes.
      if (target === lock && !owner) {
        fs.rmdirSync(lock);
        owner = otherWriter(lock);
      }
      return result;
    },
  }, () => assert.throws(() => withSessionWriteLock(file, () => assert.fail('two writers')), { code: 'ESESSIONBUSY' }));
  assert.ok(fs.existsSync(owner));
});

test('a lock directory taken over before its owner is published grants nothing', () => {
  for (const replaced of [true, false]) {
    const { file } = fixture([header({ version: 3 })]);
    const lock = `${file}.write-lock`;
    let raced = false, ran = 0;
    const attempt = () => patched({
      writeFileSync: write => (target, ...rest) => {
        if (!raced && String(target).startsWith(lock)) {
          raced = true;
          fs.rmdirSync(lock);
          if (replaced) otherWriter(lock);
        }
        return write(target, ...rest);
      },
    }, () => withSessionWriteLock(file, () => ran++));
    if (replaced) {
      assert.throws(attempt, { code: 'ESESSIONBUSY' });
      assert.equal(ran, 0);
      assert.equal(fs.readdirSync(lock).length, 1, 'only the other owner remains');
    } else {
      attempt();
      assert.equal(ran, 1);
      assert.equal(fs.existsSync(lock), false);
    }
  }
});
