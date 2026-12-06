import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recentTasteDirections, rememberTasteDirection, TASTE_DIRECTIONS_KEPT } from '../agent/extensions/lib/taste-directions.ts';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'taste-directions-'));

test('directions are kept newest first, clipped, and capped', () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'taste', 'directions.json');
    assert.deepEqual(recentTasteDirections(file), []);
    for (let i = 0; i < TASTE_DIRECTIONS_KEPT + 3; i++) {
      rememberTasteDirection(file, { project: `p${i}`, summary: `  ink  and\nbrass ${i} ${'x'.repeat(i === 0 ? 400 : 0)}` }, new Date(Date.UTC(2026, 11, 1 + i)));
    }
    const notes = recentTasteDirections(file);
    assert.equal(notes.length, TASTE_DIRECTIONS_KEPT);
    assert.deepEqual(notes[0], { day: '2026-12-11', project: 'p10', summary: 'ink and brass 10' });
    assert.equal(notes.at(-1).project, 'p3');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['directions.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a long summary is clipped and an empty one is not stored', () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'directions.json');
    rememberTasteDirection(file, { project: 'shop', summary: '   ' });
    assert.equal(fs.existsSync(file), false);
    rememberTasteDirection(file, { project: 'shop', summary: 'y'.repeat(500) }, new Date('2026-12-06T10:00:00Z'));
    const [note] = recentTasteDirections(file);
    assert.equal(note.summary.length, 240);
    assert.ok(note.summary.endsWith('…'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a damaged history reads as empty and is replaced by the next record', () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'directions.json');
    fs.writeFileSync(file, '{not json');
    assert.deepEqual(recentTasteDirections(file), []);
    fs.writeFileSync(file, JSON.stringify([{ day: 'yesterday', project: 'a', summary: 'b' }, 7, null]));
    assert.deepEqual(recentTasteDirections(file), []);
    rememberTasteDirection(file, { project: 'a', summary: 'paper and one red' }, new Date('2026-12-06T10:00:00Z'));
    assert.deepEqual(recentTasteDirections(file), [{ day: '2026-12-06', project: 'a', summary: 'paper and one red' }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
