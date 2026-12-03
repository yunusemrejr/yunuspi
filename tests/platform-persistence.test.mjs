// Saving to disk on the real system. These run on every platform and are part of the
// Windows platform step, where a folder fsync or a POSIX mode check fails for every user.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  desktopInputDelivered, existingDesktopQueueRecovery, markDesktopInputDelivered, writeDesktopQueueRecovery,
} from '../core/coding-agent/src/core/desktop-queue-recovery.js';
import { SessionManager } from '../core/coding-agent/src/core/session-manager.js';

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
