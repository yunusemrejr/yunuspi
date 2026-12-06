import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const { SLOW_MS, MAX_PER_PROJECT, MAX_PROJECTS, MAX_AGE_DAYS, commandKey, recordDuration, slowLine, slowResultNote, loadSlowStore, saveSlowStore, slowStoreFile } = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/slow-commands.ts')).href);
const now = new Date('2026-12-06T12:00:00Z');
const store = () => ({ version: 1, projects: {} });

test('command identity removes launch prefixes and bounds its length', () => {
	assert.equal(commandKey('  '), '');
	assert.equal(commandKey('cd /x && npm test'), 'npm test');
	assert.equal(commandKey('CI=1 FOO=bar npm run build'), 'npm run build');
	assert.equal(commandKey('cd /x; cd /y && CI=1 FOO=bar npm run build'), 'npm run build');
	assert.equal(commandKey('cd "/a b" && timeout -k 5 300 npm test'), 'npm test');
	assert.equal(commandKey('nice -n 10 systemd-run --user --scope --quiet -p MemoryMax=3G -p MemorySwapMax=0 timeout -s KILL 300 node --test tests/a.test.mjs'), 'node --test tests/a.test.mjs');
	assert.equal(commandKey('env CI=1 time npm   test'), 'npm test');
	assert.equal(commandKey('x'.repeat(150)).length, 120);
});

test('record, update, keep six slowest and remove a fixed command', () => {
	const s = store();
	assert.equal(recordDuration(s, '/p', 'fast', SLOW_MS - 1, now), false);
	for (let i = 0; i < 7; i++) assert.equal(recordDuration(s, '/p', `cmd${i}`, SLOW_MS + i * 60_000, now), true);
	assert.equal(s.projects['/p'].length, MAX_PER_PROJECT);
	assert.ok(!s.projects['/p'].some((e) => e.key === 'cmd0'));
	assert.equal(recordDuration(s, '/p', 'cmd6', SLOW_MS, new Date('2026-12-07Z')), true);
	assert.deepEqual(s.projects['/p'].find((e) => e.key === 'cmd6'), { key: 'cmd6', ms: SLOW_MS, at: '2026-12-07' });
	assert.equal(recordDuration(s, '/p', 'cmd6', 5, now), true);
	assert.equal(recordDuration(s, '/p', 'cmd6', 5, now), false);
});

test('prune older entries and cap projects by their newest entry', () => {
	const s = store();
	const old = new Date(now.getTime() - (MAX_AGE_DAYS + 1) * 86_400_000);
	const boundary = new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000);
	recordDuration(s, 'old', 'a', SLOW_MS, old);
	recordDuration(s, 'boundary', 'a', SLOW_MS, boundary);
	recordDuration(s, 'current', 'a', SLOW_MS, now);
	assert.ok(!s.projects.old);
	assert.ok(s.projects.boundary);
	for (let i = 0; i < MAX_PROJECTS; i++) recordDuration(s, `p${i}`, 'a', SLOW_MS, now);
	assert.equal(Object.keys(s.projects).length, MAX_PROJECTS);
	assert.ok(!s.projects.boundary);
});

test('slow line orders, clips, rounds and ignores stale or absent entries', () => {
	const s = store();
	assert.equal(slowLine(s, '/p', now), '');
	for (const [key, ms] of [['a', 180_000], ['b', 210_000], ['x'.repeat(70), 600_000], ['c', 240_000]]) recordDuration(s, '/p', key, ms, now);
	assert.equal(slowLine(s, '/p', now), `Slow here last time: \`${'x'.repeat(60)}\` 10 min, \`c\` 4 min, \`b\` 4 min. Before running one, narrow it to what the change can break or fix what makes it slow; never wait on it idle.`);
	assert.equal(slowLine(s, '/p', new Date('2027-02-06Z')), '');
});

test('result note begins exactly at the threshold', () => {
	assert.equal(slowResultNote(179_999), '');
	assert.equal(slowResultNote(180_000), '[time] This command took 3 min. Before running it again, narrow it to what changed or fix what makes it slow (a cache, parallel shards, a smaller sample, a quicker algorithm); while a long one runs, work on something else.');
});

test('private atomic store round trip and invalid files', (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-commands-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = slowStoreFile(dir);
	assert.equal(file, path.join(dir, 'state', 'slow-commands.json'));
	assert.deepEqual(loadSlowStore(file), store());
	const s = store(); recordDuration(s, '/p', 'npm test', SLOW_MS, now);
	saveSlowStore(file, s);
	assert.deepEqual(loadSlowStore(file), s);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	fs.writeFileSync(file, '{'); assert.deepEqual(loadSlowStore(file), store());
	fs.writeFileSync(file, JSON.stringify({ version: 2, projects: {} })); assert.deepEqual(loadSlowStore(file), store());
	fs.writeFileSync(file, JSON.stringify({ version: 1, projects: { '/p': [{ key: 'a', ms: SLOW_MS, at: '2026-02-30' }] } })); assert.deepEqual(loadSlowStore(file), store());
	assert.doesNotThrow(() => saveSlowStore(path.join(file, 'cannot-write'), s));
});

test('a key never carries a credential and a hostile command cannot stall the tokenizer', () => {
  assert.equal(commandKey('curl -H "Authorization: Bearer abc123" https://api.example.com/export'), 'curl …');
  // Assembled here so the repository holds no credential-shaped URL.
  assert.equal(commandKey(['pg_dump postgres:', '', ['admin', 'pw'].join(':') + '@db.example.com', 'shop'].join('/')), 'pg_dump …');
  assert.equal(commandKey('mysqldump --password=hunter2 shop --single-transaction'), 'mysqldump …');
  assert.equal(commandKey('npm run test:tokenizer'), 'npm …');
  assert.equal(commandKey('npm run build'), 'npm run build');
  const started = Date.now();
  commandKey(`${'\\'.repeat(4000)}"`);
  assert.ok(Date.now() - started < 500, 'tokenizing stays linear');
});
