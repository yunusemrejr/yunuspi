import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotWriter } from '../agent/extensions/lib/snapshot-writer.ts';

const session = () => { const entries = []; return { entries, pi: { appendEntry: (type, data) => entries.push({ type, data }) } }; };

test('identical saves write one entry, a changed save one more', () => {
  const { entries, pi } = session();
  const writer = createSnapshotWriter('state-v1');
  for (let i = 0; i < 5; i++) writer.write(pi, { a: 1, b: { x: [1, 2] } });
  assert.equal(entries.length, 1);
  assert.equal(writer.write(pi, { b: { x: [1, 2] }, a: 1 }), false, 'key order does not matter');
  assert.equal(writer.write(pi, { a: 2, b: { x: [1, 2] } }), true);
  assert.equal(entries.length, 2);
  assert.equal(writer.write(pi, { a: 1, b: { x: [1, 2] } }), true, 'going back to an older state is a change');
  assert.deepEqual(entries.map((e) => e.type), ['state-v1', 'state-v1', 'state-v1']);
});

test('fields that only tick do not make a save a change, and flush writes their latest value', () => {
  const { entries, pi } = session();
  const writer = createSnapshotWriter('state-v1', ['activeMs', 'updatedAt']);
  assert.equal(writer.write(pi, { n: 1, activeMs: 10, nested: { updatedAt: 1 } }), true);
  assert.equal(writer.write(pi, { n: 1, activeMs: 99, nested: { updatedAt: 7 } }), false);
  assert.equal(writer.write(pi, { n: 2, activeMs: 120, nested: { updatedAt: 8 } }), true);
  assert.equal(writer.write(pi, { n: 2, activeMs: 500, nested: { updatedAt: 9 } }), false);
  assert.equal(entries.length, 2);
  assert.equal(writer.flush(pi, { n: 2, activeMs: 500, nested: { updatedAt: 9 } }), true, 'the final active time is written');
  assert.equal(entries.at(-1).data.activeMs, 500);
  assert.equal(writer.flush(pi, { n: 2, activeMs: 500, nested: { updatedAt: 9 } }), false, 'nothing left to write');
});

test('a new session gets its first snapshot even when it equals the last one written', () => {
  const first = session(), second = session();
  const writer = createSnapshotWriter('state-v1', ['activeMs']);
  writer.write(first.pi, { n: 1, activeMs: 1 });
  writer.reset();
  assert.equal(writer.write(second.pi, { n: 1, activeMs: 1 }), true);
  assert.equal(second.entries.length, 1);
});

test('a failed append is not remembered, so the retry writes', () => {
  const entries = [];
  let failing = true;
  const pi = { appendEntry: (type, data) => { if (failing) throw new Error('disk full'); entries.push({ type, data }); } };
  const writer = createSnapshotWriter('state-v1');
  assert.throws(() => writer.write(pi, { n: 1 }), /disk full/);
  failing = false;
  assert.equal(writer.write(pi, { n: 1 }), true);
  assert.equal(entries.length, 1);
});

test('an extension host without appendEntry is tolerated', () => {
  const writer = createSnapshotWriter('state-v1');
  assert.doesNotThrow(() => writer.write({}, { n: 1 }));
});
