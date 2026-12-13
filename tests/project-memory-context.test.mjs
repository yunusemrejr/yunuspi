import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROJECT_MEMORY_PROJECT_RECALL,
  PROJECT_MEMORY_RECALL,
  PROJECT_RECALL_CHARS,
  knownProjects,
  namedProject,
  recallProjectContext,
} from '../agent/extensions/lib/project-memory-context.ts';
import { sessionObservability } from '../agent/extensions/lib/session-observability.ts';
import { projectDbPath, resolveProjectIdentity } from '../agent/extensions/lib/project-identity.ts';
import { openProjectStore } from '../agent/extensions/lib/project-vector-store.ts';
import { indexEvent } from '../agent/extensions/lib/project-memory-index.ts';
import piVectorMemory from '../agent/extensions/pi-vector-memory.ts';

/** A projects directory with registry entries pointing at real folders. */
function registry(t, projects) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-context-'));
  const env = { PI_PROJECTS_DIR: path.join(root, 'projects') };
  const keys = {};
  for (const project of projects) {
    const dir = path.join(root, 'work', project.folder ?? project.name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    keys[project.id] = { id: project.id, slug: project.name, basis: 'git-remote', firstSeen: '', lastSeen: '', roots: [dir] };
  }
  fs.mkdirSync(env.PI_PROJECTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.PI_PROJECTS_DIR, 'registry.json'), JSON.stringify({ version: 1, keys }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env, dir: (name) => path.join(root, 'work', projects.find((project) => project.name === name).folder ?? name) };
}

/** Replace both recall providers for one test. */
function providers(t, own, extra) {
  const state = sessionObservability();
  const previous = [state[PROJECT_MEMORY_RECALL], state[PROJECT_MEMORY_PROJECT_RECALL]];
  state[PROJECT_MEMORY_RECALL] = own;
  state[PROJECT_MEMORY_PROJECT_RECALL] = extra;
  t.after(() => {
    state[PROJECT_MEMORY_RECALL] = previous[0];
    state[PROJECT_MEMORY_PROJECT_RECALL] = previous[1];
  });
}

const prompt = (extra = '') => `Compare the billing rules before editing anything. ${extra}`.trim();

test('a message that names a known project recalls it after the session folder', async (t) => {
  const { env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }, { id: 'prj_beacon', name: 'beacon' }]);
  const calls = [];
  providers(
    t,
    async (cwd, query, role) => { calls.push({ kind: 'own', cwd, query, role }); return 'atlas memory: invoice routing'; },
    async (project, query, role) => { calls.push({ kind: 'named', project, query, role }); return 'beacon memory: billing retries'; },
  );
  const result = await recallProjectContext(dir('atlas'), prompt('Check beacon too.'), 'main', undefined, { env });
  assert.equal(result, 'atlas memory: invoice routing\nbeacon memory: billing retries');
  assert.equal(calls[0].kind, 'own');
  assert.equal(calls[0].cwd, dir('atlas'));
  assert.equal(calls[1].kind, 'named');
  assert.deepEqual(calls[1].project, { id: 'prj_beacon', name: 'beacon', dir: dir('beacon') });
  assert.equal(calls[1].query, calls[0].query, 'both projects search the same request text');
});

test('a message that names no project recalls only the session folder', async (t) => {
  const { env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }, { id: 'prj_beacon', name: 'beacon' }]);
  let namedCalls = 0;
  providers(
    t,
    async () => 'atlas memory: invoice routing',
    async () => { namedCalls++; return 'unexpected'; },
  );
  const result = await recallProjectContext(dir('atlas'), prompt('Check the dashboard.'), 'main', undefined, { env });
  assert.equal(result, 'atlas memory: invoice routing');
  assert.equal(namedCalls, 0);
});

test('a folder name two projects share names nothing', async (t) => {
  const { env, dir } = registry(t, [
    { id: 'prj_one', name: 'beacon', folder: 'beacon-site' },
    { id: 'prj_two', name: 'beacon', folder: 'beacon-app' },
    { id: 'prj_atlas', name: 'atlas' },
  ]);
  let namedCalls = 0;
  providers(t, async () => 'atlas memory', async () => { namedCalls++; return 'unexpected'; });
  const result = await recallProjectContext(dir('atlas'), prompt('Check beacon.'), 'main', undefined, { env });
  assert.equal(result, 'atlas memory');
  assert.equal(namedCalls, 0);
});

test('a name inside another word does not recall that project', async (t) => {
  const { env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }, { id: 'prj_beacon', name: 'beacon' }]);
  let namedCalls = 0;
  providers(t, async () => 'atlas memory', async () => { namedCalls++; return 'unexpected'; });
  assert.equal(await recallProjectContext(dir('atlas'), prompt('Check beaconless traffic and atlas2.'), 'main', undefined, { env }), 'atlas memory');
  assert.equal(namedCalls, 0);
});

test('a path of a known project recalls it; traversal and unrelated paths never do', async (t) => {
  const { root, env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }, { id: 'prj_beacon', name: 'beacon' }]);
  const seen = [];
  providers(
    t,
    async () => 'atlas memory',
    async (project) => { seen.push(project); return 'beacon memory'; },
  );
  assert.equal(await recallProjectContext(dir('atlas'), prompt(`Fix ${dir('beacon')}/src/../package.json.`), 'main', undefined, { env }), 'atlas memory\nbeacon memory');
  assert.deepEqual(seen.map((project) => project.dir), [dir('beacon')], 'the known folder is passed, never the written path');
  seen.length = 0;
  assert.equal(await recallProjectContext(dir('atlas'), prompt(`Read ${dir('beacon')}/../../../etc/passwd.`), 'main', undefined, { env }), 'atlas memory');
  assert.equal(await recallProjectContext(dir('atlas'), prompt(`Read ${path.join(root, 'work', 'elsewhere')}/notes.md.`), 'main', undefined, { env }), 'atlas memory');
  assert.equal(seen.length, 0);
});

test('the session own project is never recalled twice', async (t) => {
  const { env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }]);
  let namedCalls = 0;
  providers(t, async () => 'atlas memory', async () => { namedCalls++; return 'unexpected'; });
  assert.equal(await recallProjectContext(path.join(dir('atlas'), 'src'), prompt('Change atlas now.'), 'main', undefined, { env }), 'atlas memory');
  assert.equal(await recallProjectContext(path.join(dir('atlas'), 'src'), prompt(`Change ${dir('atlas')}/src now.`), 'main', undefined, { env }), 'atlas memory');
  assert.equal(namedCalls, 0);
});

test('both recalls share one size ceiling, the session folder first', async (t) => {
  const { env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }, { id: 'prj_beacon', name: 'beacon' }]);
  const line = 'evidence '.repeat(40).trim() + '\n';
  providers(t, async () => `atlas\n${line.repeat(200)}`, async () => `beacon\n${line.repeat(200)}`);
  const result = await recallProjectContext(dir('atlas'), prompt('Check beacon.'), 'main', undefined, { env });
  assert.ok(result.length <= PROJECT_RECALL_CHARS, `capped at ${PROJECT_RECALL_CHARS}, got ${result.length}`);
  assert.ok(result.startsWith('atlas\n'));
  assert.ok(!result.includes('beacon'), 'the named project never pushes the session folder recall past the ceiling');
});

test('the registry reader keeps only projects whose folder still exists', (t) => {
  const { root, env, dir } = registry(t, [{ id: 'prj_atlas', name: 'atlas' }]);
  const registryFile = path.join(env.PI_PROJECTS_DIR, 'registry.json');
  const data = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  data.keys.gone = { id: 'prj_gone', slug: 'gone', basis: 'git-remote', firstSeen: '', lastSeen: '', roots: [path.join(root, 'work', 'gone')] };
  data.keys.bad = { id: '../../etc', slug: 'bad', basis: 'generated', firstSeen: '', lastSeen: '', roots: ['/etc'] };
  fs.writeFileSync(registryFile, JSON.stringify(data));
  assert.deepEqual(knownProjects(env), [{ id: 'prj_atlas', name: 'atlas', dir: dir('atlas') }]);
  assert.equal(namedProject('Check atlas.', dir('atlas'), []), undefined, 'no known project names nothing');
});

// -- the real vector-memory extension: read-only named recall --------------------

const local = () => ({ id: 'needle3', backend: 'needle', model: 'needle3', embed: async (texts) => texts.map(() => [1, 0]) });
const waitFor = async (ready, tries = 200) => {
  for (let i = 0; i < tries; i++) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for the flush');
};
const chunkCount = (file, projectId) => {
  const store = openProjectStore(file, { projectId });
  try { return store.counts().chunks; } finally { store.close(); }
};

/** Real projects, identities, stores and a running vector-memory extension over one temp projects dir. */
function live(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-live-'));
  const env = { PI_PROJECTS_DIR: path.join(root, 'projects'), PI_NEEDLE_DISK_CACHE: 'off' };
  const sessions = [];
  // Each session closes its stores on shutdown, so shut them all down before
  // removing the root (Windows cannot delete an open SQLite file).
  t.after(() => {
    for (const { hooks, ctx } of sessions) {
      try { hooks.get('session_shutdown')?.({}, ctx); } catch { /* already closed */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const project = (dir, id) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.pi-project-id'), id);
    return resolveProjectIdentity(dir, {}, env);
  };
  const remember = (identity, text) => {
    const store = openProjectStore(projectDbPath({ id: identity.id }, env), { projectId: identity.id });
    try { indexEvent(store, identity.id, { kind: 'decision', text }, {}); } finally { store.close(); }
  };
  const start = (cwd) => {
    const hooks = new Map();
    piVectorMemory({ on: (name, fn) => hooks.set(name, fn), registerTool: () => {}, registerCommand() {} }, { env, embedder: local() });
    const ctx = { cwd, sessionManager: { getSessionId: () => `named-${path.basename(cwd)}` } };
    hooks.get('session_start')({}, ctx);
    sessions.push({ hooks, ctx });
    return { hooks, ctx };
  };
  return { root, env, project, remember, start };
}

test('a named project is recalled read-only, without repeating its chunk or moving the session', async (t) => {
  const { root, env, project, remember, start } = live(t);
  const atlas = project(path.join(root, 'atlas'), 'prj-atlas');
  const beacon = project(path.join(root, 'atlas', 'beacon'), 'prj-beacon');
  remember(beacon, 'Beacon billing retries keep the receipt boundary intact.');
  const { hooks, ctx } = start(path.join(root, 'atlas'));
  const query = 'Explain the beacon billing retries and the receipt boundary.';
  const ownOnly = await sessionObservability()[PROJECT_MEMORY_RECALL](path.join(root, 'atlas'), query, 'main', AbortSignal.timeout(5000), true);
  assert.match(ownOnly, /receipt boundary/, 'the session family already cites the named project chunk');
  const namedOnly = await sessionObservability()[PROJECT_MEMORY_PROJECT_RECALL]({ id: beacon.id, name: 'beacon', dir: path.join(root, 'atlas', 'beacon') }, query, 'main', AbortSignal.timeout(5000), true, Promise.resolve(''));
  assert.match(namedOnly, /receipt boundary/, 'the named provider really reads the named project store');
  const result = await recallProjectContext(path.join(root, 'atlas'), query, 'main', undefined, { env });
  assert.equal(result.match(/receipt boundary/g).length, 1, 'the chunk the own block already cites is not repeated');
  assert.equal(result, ownOnly, 'nothing is appended when every named hit is already cited');
  const before = chunkCount(projectDbPath({ id: beacon.id }, env), beacon.id);
  hooks.get('input')({ source: 'user', text: 'A unique marker written after the named recall' }, ctx);
  hooks.get('agent_settled')({}, ctx);
  await waitFor(() => {
    const store = openProjectStore(projectDbPath({ id: atlas.id }, env), { projectId: atlas.id });
    try { return store.listRecent(20).some((chunk) => chunk.text.includes('unique marker')); } finally { store.close(); }
  });
  assert.equal(chunkCount(projectDbPath({ id: beacon.id }, env), beacon.id), before, 'later indexing never lands in the named project');
});

test('named and family recall keep distinct cached scopes for the same project and query', async t => {
  const { root, project, remember, start } = live(t);
  const dir = path.join(root, 'atlas');
  const atlas = project(dir, 'prj-atlas');
  const child = project(path.join(dir, 'beacon'), 'prj-beacon');
  remember(atlas, 'Orchard receipt parent design.');
  remember(child, 'Orchard receipt child design.');
  start(dir);
  const query = 'Explain orchard receipt design';
  const signal = AbortSignal.timeout(5000);
  const named = await sessionObservability()[PROJECT_MEMORY_PROJECT_RECALL]({ id: atlas.id, name: 'atlas', dir }, query, 'main', signal);
  assert.match(named, /parent design/);
  assert.doesNotMatch(named, /child design/);
  const family = await sessionObservability()[PROJECT_MEMORY_RECALL](dir, query, 'main', signal, true);
  assert.match(family, /parent design/);
  assert.match(family, /child design/);
});

test('a named project without a memory store adds nothing and keeps the session intact', async (t) => {
  const { root, env, project, start } = live(t);
  const atlas = project(path.join(root, 'atlas'), 'prj-atlas');
  project(path.join(root, 'cobalt'), 'prj-cobalt');
  const { hooks, ctx } = start(path.join(root, 'atlas'));
  const result = await recallProjectContext(path.join(root, 'atlas'), 'Summarize the cobalt warehouse shipments before the audit.', 'main', undefined, { env });
  assert.equal(result, '');
  hooks.get('input')({ source: 'user', text: 'Another unique marker after the missing named store' }, ctx);
  hooks.get('agent_settled')({}, ctx);
  await waitFor(() => {
    const store = openProjectStore(projectDbPath({ id: atlas.id }, env), { projectId: atlas.id });
    try { return store.listRecent(20).some((chunk) => chunk.text.includes('Another unique marker')); } finally { store.close(); }
  });
});

test('an unreadable named project store adds nothing and is reported once', async (t) => {
  const { root, env, project, start } = live(t);
  const atlas = project(path.join(root, 'atlas'), 'prj-atlas');
  const delta = project(path.join(root, 'delta'), 'prj-delta');
  fs.mkdirSync(path.dirname(projectDbPath({ id: delta.id }, env)), { recursive: true });
  fs.writeFileSync(projectDbPath({ id: delta.id }, env), 'not a sqlite database');
  const health = [];
  const sink = sessionObservability()[Symbol.for('yunus-pi.health.v1')];
  sessionObservability()[Symbol.for('yunus-pi.health.v1')] = (kind, data) => { health.push([kind, data]); };
  t.after(() => { sessionObservability()[Symbol.for('yunus-pi.health.v1')] = sink; });
  const { hooks, ctx } = start(path.join(root, 'atlas'));
  const result = await recallProjectContext(path.join(root, 'atlas'), 'Summarize the delta warehouse shipments before the audit.', 'main', undefined, { env });
  assert.equal(result, '');
  assert.equal(health.filter(([kind]) => kind === 'ml.project-memory.project-recall-error').length, 1);
  hooks.get('input')({ source: 'user', text: 'A final unique marker after the broken named store' }, ctx);
  hooks.get('agent_settled')({}, ctx);
  await waitFor(() => {
    const store = openProjectStore(projectDbPath({ id: atlas.id }, env), { projectId: atlas.id });
    try { return store.listRecent(20).some((chunk) => chunk.text.includes('A final unique marker')); } finally { store.close(); }
  });
});
