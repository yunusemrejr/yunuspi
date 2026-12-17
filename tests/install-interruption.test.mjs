import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { privateStateIn, recoverInstall, writeInstallJournal } from '../scripts/install.mjs';

// An installer killed with SIGKILL between the backup rename and the activation must leave every private file
// exactly once, and the next installer start must finish or undo the update before anything else.
const source = path.resolve(import.meta.dirname, '..');
const PRIVATE = { 'sessions/a.jsonl': 'session-a', 'sessions/deep/b.jsonl': 'session-b', 'memory/notes.md': 'memory', 'tasks/t1.json': 'task' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-interrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), target = path.join(root, 'installed');
  const write = (base, relative, text) => { const file = path.join(base, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o600 }); };
  for (const file of ['scripts/install.mjs', 'scripts/lib/npm.mjs', 'agent/scripts/lib/active-core-processes.mjs', 'agent/scripts/lib/session-lease.mjs', 'agent/scripts/lib/rust-core.mjs', 'agent/scripts/pi-launch.mjs'])
    write(repo, file, fs.readFileSync(path.join(source, file)));
  write(repo, 'scripts/build-core.mjs', '// owned fixture build');
  write(repo, 'package.json', '{}'); write(repo, 'package-lock.json', '{}');
  write(repo, 'core/coding-agent/package.json', JSON.stringify({ name: '@yunuspi/coding-agent', version: '0.1.0' }));
  write(repo, 'core/coding-agent/src/cli.js', '// owned source');
  write(repo, 'agent/extensions/manifest.json', '{}'); write(repo, 'agent/extensions/managed.ts', 'export const revision=1;'); write(repo, 'agent/npm/package.json', '{}');
  for (const name of ['settings', 'models']) write(repo, `config/${name}.example.json`, '{}');
  const run = (extra = {}, ...args) => spawnSync(process.execPath, [path.join(repo, 'scripts/install.mjs'), '--target', target, '--skip-needle', '--apply', ...args], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', ...extra } });
  assert.equal(run().status, 0);
  for (const [file, text] of Object.entries(PRIVATE)) write(target, file, text);
  write(repo, 'agent/extensions/managed.ts', 'export const revision=2;');
  const update = (extra = {}) => run(extra, '--backup-existing', '--preserve-state');
  // Every private file, wherever it sits next to the target, with the number of copies found.
  const copies = () => {
    const found = Object.fromEntries(Object.keys(PRIVATE).map(file => [file, []]));
    for (const name of fs.readdirSync(root)) {
      if (name === 'repo') continue;
      for (const file of Object.keys(PRIVATE)) { const place = path.join(root, name, file); if (fs.existsSync(place)) found[file].push(path.join(name, file)); }
    }
    return found;
  };
  const exactlyOnce = () => { for (const [file, places] of Object.entries(copies())) assert.equal(places.length, 1, `${file}: ${places.join(', ') || 'missing'}`); };
  return { root, target, run, update, copies, exactlyOnce, journal: `${target}.install-journal` };
}

for (const point of ['after-journal', 'after-backup', 'after-move-1', 'after-move-2', 'before-activate', 'after-activate']) {
  test(`a kill at ${point} leaves no private file lost or doubled once the next installer has run`, t => {
    const f = fixture(t);
    const killed = f.update({ YUNUSPI_TEST_KILL_AT: point });
    assert.notEqual(killed.status, 0, 'the installer must have been killed');
    assert.ok(fs.existsSync(f.journal) || point === 'after-activate', 'the journal outlives the kill');
    // Nothing runs yet: the data is split but present, never duplicated.
    for (const places of Object.values(f.copies())) assert.ok(places.length <= 1);
    const next = f.run({}, '--backup-existing', '--preserve-state');
    assert.equal(next.status, 0, next.stderr);
    assert.ok(!fs.existsSync(f.journal));
    f.exactlyOnce();
    for (const [file, text] of Object.entries(PRIVATE)) assert.equal(fs.readFileSync(path.join(f.target, file), 'utf8'), text);
    assert.equal(fs.readFileSync(path.join(f.target, 'extensions/managed.ts'), 'utf8'), 'export const revision=2;');
    assert.ok(fs.existsSync(path.join(f.target, 'installation.json')));
    assert.deepEqual(fs.readdirSync(f.root).filter(name => name.startsWith('.yunuspi-install-')), []);
  });
}

test('recovery is repeatable and never overwrites a newer file', async t => {
  const f = fixture(t);
  f.update({ YUNUSPI_TEST_KILL_AT: 'after-move-1' });
  const stage = fs.readdirSync(f.root).find(name => name.startsWith('.yunuspi-install-'));
  assert.ok(stage);
  // A newer copy of one entry appeared in the new tree meanwhile: both copies stay.
  const entry = JSON.parse(fs.readFileSync(f.journal, 'utf8')).entries.find(name => fs.existsSync(path.join(f.root, stage, name)));
  assert.ok(entry);
  const backup = fs.readdirSync(f.root).find(name => name.startsWith('installed.backup-'));
  fs.mkdirSync(path.join(f.root, backup, entry), { recursive: true }); fs.writeFileSync(path.join(f.root, backup, entry, 'newer.txt'), 'older-backup-copy');
  const result = await recoverInstall(f.target);
  assert.equal(result.action, 'completed'); assert.deepEqual(result.conflicts, [entry]);
  assert.ok(!fs.existsSync(path.join(f.target, entry, 'newer.txt')), 'the new tree\'s own copy is untouched');
  assert.ok(fs.existsSync(path.join(f.root, backup, entry, 'newer.txt')), 'the conflicting copy stays in the backup');
  assert.equal(await recoverInstall(f.target), null, 'a second run has nothing to do');
});

test('a tree that appeared in the gap is parked, not deleted', async t => {
  const f = fixture(t);
  f.update({ YUNUSPI_TEST_KILL_AT: 'after-backup' });
  fs.mkdirSync(f.target); fs.writeFileSync(path.join(f.target, 'fresh.txt'), 'new session');
  const result = await recoverInstall(f.target);
  assert.equal(result.action, 'completed');
  assert.equal(fs.readFileSync(path.join(result.parked, 'fresh.txt'), 'utf8'), 'new session');
  f.exactlyOnce();
});

test('an incomplete staged tree is undone: the old installation comes back whole', async t => {
  const f = fixture(t);
  f.update({ YUNUSPI_TEST_KILL_AT: 'after-move-2' });
  const stage = fs.readdirSync(f.root).find(name => name.startsWith('.yunuspi-install-'));
  fs.rmSync(path.join(f.root, stage, 'installation.json'));
  const result = await recoverInstall(f.target);
  assert.equal(result.action, 'restored');
  f.exactlyOnce();
  assert.equal(fs.readFileSync(path.join(f.target, 'extensions/managed.ts'), 'utf8'), 'export const revision=1;');
});

test('a live installer, an unreadable journal and a journal naming outside paths are left alone', async t => {
  const f = fixture(t);
  f.update({ YUNUSPI_TEST_KILL_AT: 'after-backup' });
  await assert.rejects(recoverInstall(f.target, { alive: () => true }), /still working/);
  assert.ok(fs.existsSync(f.journal));
  const record = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
  fs.writeFileSync(f.journal, JSON.stringify({ ...record, entries: ['../escape'] }));
  await assert.rejects(recoverInstall(f.target), /not usable/);
  fs.writeFileSync(f.journal, '{broken');
  await assert.rejects(recoverInstall(f.target), /not valid JSON/);
  assert.ok(fs.existsSync(f.journal));
});

test('pruning never removes a backup that still holds a non-empty private folder', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-prune-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const full = path.join(root, 'full'), empty = path.join(root, 'empty'), onlyCache = path.join(root, 'cache-only');
  fs.mkdirSync(path.join(full, 'sessions'), { recursive: true }); fs.writeFileSync(path.join(full, 'sessions/a.jsonl'), 'x');
  fs.mkdirSync(path.join(empty, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(onlyCache, 'cache'), { recursive: true }); fs.writeFileSync(path.join(onlyCache, 'cache/c'), 'x');
  assert.deepEqual(privateStateIn(full), ['sessions']);
  assert.deepEqual(privateStateIn(empty), []);
  assert.deepEqual(privateStateIn(onlyCache), []);
});
