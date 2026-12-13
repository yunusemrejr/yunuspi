import test from 'node:test';
import assert from 'node:assert/strict';
import { indexWorkspace, sidebarGroups } from '../desktop/renderer/session-search.mjs';

const projects = [
  { id: 'p', name: 'Sample project' }, { id: 'b', name: 'Archive', archived: true },
  { id: 'empty', name: 'Unused' }, { id: 'shelf', name: 'Stored', archived: true },
];
const session = (id, title, updatedAt, state = 'open', projectId = 'p') => ({ id, title, updatedAt, state, projectId });
const sessions = [
  session('old', 'Receipt review', 1, 'closed'), session('task', 'Plan receipt fixes', 4),
  session('other', 'Compare yesterday', 5), session('draft', 'Ａdjust totals', 6),
  session('abc-3', 'Receipt fixes', 2), session('away', 'Hidden receipt', 7, 'archived'),
  session('stored', 'Old copy', 8, 'closed', 'b'), session('both', 'Stored twice', 9, 'archived', 'b'),
];
const index = indexWorkspace({ projects, sessions, runtime: [{ id: 'task', busy: true }] });
const status = ({ id }) => ({ other: 'attention', 'abc-3': 'unseen' })[id];
const match = (query, archived = false) => sidebarGroups(index, query, archived, status);
const ids = (...args) => match(...args).flatMap(g => g.sessions.map(s => s.id));

test('the sidebar preserves group order, empty project actions, archive counts and recent ordering', () => {
  assert.deepEqual(match('').map(g => g.project.id), ['p', 'empty']);
  assert.deepEqual(ids(''), ['draft', 'other', 'task', 'abc-3', 'old']);
  assert.deepEqual(match('', true).map(g => g.project.id), ['p', 'b', 'shelf']);
  assert.deepEqual(ids('', true), ['away', 'both', 'stored']);
  assert.equal(index.archiveCount, 3);
  assert.deepEqual(index.recent.map(s => s.id), ['draft', 'other', 'task', 'abc-3']);
  assert.equal(sessions[0].id, 'old', 'source snapshot order stays unchanged');
});

test('session search combines phrases, normalized words, live marks and archive scope', () => {
  assert.deepEqual(ids('receipt PROJECT:"sample project"'), ['task', 'abc-3', 'old']);
  assert.deepEqual(ids('fixes receipt plan'), ['task']);
  assert.deepEqual(ids('"receipt fixes"'), ['task', 'abc-3']);
  assert.deepEqual(ids('adjust'), ['draft']);
  assert.deepEqual(ids('id:ABC'), ['abc-3']);
  assert.deepEqual(ids('is:working'), ['task']);
  assert.deepEqual(ids('is:attention'), ['other']);
  assert.deepEqual(ids('is:finished'), ['abc-3']);
  assert.deepEqual(ids('is:closed'), ['old']);
  assert.deepEqual(ids('is:open receipt'), ['task', 'abc-3']);
  assert.deepEqual(ids('receipt', true), ['away']);
  assert.deepEqual(ids('stored'), []);
  assert.deepEqual(ids('no match'), []);
});

test('index each title once per snapshot and keep draft and transcript text out of search', () => {
  let reads = 0;
  const projects = Array.from({ length: 200 }, (_, id) => ({ id, name: 'Project ' + id }));
  const sessions = Array.from({ length: 2000 }, (_, id) => ({
    id: String(id), projectId: id % projects.length, get title() { reads++; return 'Work ' + id; },
    get draft() { assert.fail('draft read'); }, get messages() { assert.fail('transcript read'); },
  }));
  const snapshot = indexWorkspace({ projects, sessions, runtime: [] });
  for (const query of ['w', 'wo', 'work', 'id:123']) sidebarGroups(snapshot, query, false, status);
  assert.equal(reads, sessions.length);
});

test('Turkish search respects dotless I while ASCII filters remain portable', t => {
  const lower = String.prototype.toLocaleLowerCase;
  t.mock.method(String.prototype, 'toLocaleLowerCase', function () { return lower.call(this, 'tr'); });
  const snapshot = indexWorkspace({ projects, sessions: [session('abc', 'IŞIK', 1)], runtime: [] });
  assert.equal(sidebarGroups(snapshot, 'ışık ID:AB IS:open', false, status).length, 1);
});
