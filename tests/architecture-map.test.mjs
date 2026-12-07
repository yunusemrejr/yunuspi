import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  subsystems,
  extensions,
  stages,
  outerNodes,
  layers,
  nodes,
  edges,
  tour,
  platforms,
  extensionIndex,
  nodeIndex,
  stageIndex,
  loopOwner,
} from '../desktop/renderer/architecture/map-data.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'agent/extensions/manifest.json'), 'utf8'));

const standaloneIds = manifest.extensions.map(file => path.basename(file, '.ts'));
const forkIds = Object.keys(manifest.forks).map(dir => path.basename(dir));
const manifestIds = [...standaloneIds, ...forkIds];

function collectFilePaths(value, found = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectFilePaths(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'files' && Array.isArray(child)) {
        for (const file of child) found.add(file);
      } else {
        collectFilePaths(child, found);
      }
    }
  }
  return found;
}

test('every manifest extension is mapped exactly once', () => {
  const ids = extensions.map(extension => extension.id);
  assert.equal(ids.length, new Set(ids).size, 'extension ids are unique');
  assert.equal(manifestIds.length, new Set(manifestIds).size, 'manifest ids are unique');
  assert.deepEqual([...ids].sort(), [...manifestIds].sort());
  assert.equal(extensions.length, manifestIds.length);
});

test('every extension names a real subsystem, stage and entry file', () => {
  const subsystemIds = new Set(subsystems.map(subsystem => subsystem.id));
  const stageIds = new Set(stages.map(stage => stage.id));
  for (const extension of extensions) {
    assert.ok(subsystemIds.has(extension.subsystem), `${extension.id} has a subsystem`);
    assert.ok(stageIds.has(extension.stage), `${extension.id} has a stage`);
    assert.ok(extension.name && extension.name.trim(), `${extension.id} has a name`);
    assert.ok(extension.line && extension.line.trim(), `${extension.id} has a plain line`);
    assert.ok(extension.files.includes(extension.entry), `${extension.id} lists its entry`);
    const standaloneEntry = `agent/extensions/${extension.id}.ts`;
    const forkEntry = `agent/extensions/${extension.id}/`;
    assert.ok(
      extension.entry === standaloneEntry || extension.entry.startsWith(forkEntry),
      `${extension.id} entry belongs to its manifest component`,
    );
    assert.equal(extensionIndex[extension.id], extension);
  }
});

test('manifest extension entries exist on disk', () => {
  for (const file of manifest.extensions) {
    assert.ok(fs.existsSync(path.join(root, 'agent/extensions', file)), `missing agent/extensions/${file}`);
  }
  for (const dir of Object.keys(manifest.forks)) {
    assert.ok(fs.existsSync(path.join(root, 'agent', dir)), `missing agent/${dir}`);
  }
});

test('every file named by the map exists and is repository-relative', () => {
  const paths = new Set([
    ...collectFilePaths(extensions),
    ...collectFilePaths(stages),
    ...collectFilePaths(outerNodes),
    ...collectFilePaths(tour),
    ...collectFilePaths(platforms),
    ...collectFilePaths(loopOwner),
    ...collectFilePaths(layers),
  ]);
  assert.ok(paths.size > 0);
  for (const file of paths) {
    assert.ok(!path.isAbsolute(file), `${file} is relative`);
    assert.ok(!file.split('/').includes('..'), `${file} stays inside the repository`);
    assert.ok(fs.existsSync(path.join(root, file)), `missing ${file}`);
  }
});

test('edges and tour steps point at real nodes', () => {
  const stageIds = stages.map(stage => stage.id);
  const outerIds = outerNodes.map(node => node.id);
  assert.equal(new Set(stageIds).size, stageIds.length, 'stage ids are unique');
  assert.equal(new Set(outerIds).size, outerIds.length, 'outer node ids are unique');
  const allIds = [...stageIds, ...outerIds];
  assert.equal(new Set(allIds).size, allIds.length, 'stage and outer ids do not collide');
  assert.deepEqual(nodes.map(node => node.id), allIds);
  for (const node of nodes) assert.equal(nodeIndex[node.id], node);

  for (const edge of edges) {
    assert.ok(allIds.includes(edge.from), `edge from ${edge.from} is a node`);
    assert.ok(allIds.includes(edge.to), `edge to ${edge.to} is a node`);
    assert.ok(edge.label && edge.label.trim(), 'edge has a label');
  }
  for (const step of tour) {
    assert.ok(allIds.includes(step.node), `tour step ${step.id} targets a node`);
    assert.ok(step.text && step.text.trim(), `tour step ${step.id} has text`);
    assert.ok(step.files && step.files.length > 0, `tour step ${step.id} names files`);
  }
});

test('the map has the eight loop stages, the four sides and a 9-12 step tour', () => {
  assert.deepEqual(stages.map(stage => stage.id), [
    'ask', 'context', 'model', 'reply', 'tool-call', 'gates', 'tool-run', 'result',
  ]);
  assert.equal(stageIndex[stages[0].id], stages[0]);
  for (const stage of stages) {
    assert.ok(stage.label && stage.description, `${stage.id} has a label and description`);
    assert.ok(
      stage.package && (stage.package === 'core-rs/host' || fs.existsSync(path.join(root, 'core-rs', stage.package, 'Cargo.toml'))),
      `${stage.id} names a crate under core-rs or core-rs/host`,
    );
  }
  const sides = new Set(outerNodes.map(node => node.side));
  for (const side of ['left', 'top', 'right', 'bottom', 'bottom-right']) assert.ok(sides.has(side), `has ${side} nodes`);
  for (const id of ['you', 'window', 'main', 'worker', 'providers', 'files', 'shell', 'browser', 'web', 'media', 'sessions', 'memory', 'project-notes', 'subagents']) {
    assert.ok(nodeIndex[id], `has node ${id}`);
  }
  assert.ok(tour.length >= 9 && tour.length <= 12, 'tour has 9 to 12 steps');
  assert.equal(new Set(tour.map(step => step.id)).size, tour.length, 'tour ids are unique');
  const targets = new Set(tour.map(step => step.node));
  assert.ok(targets.has('gates'), 'tour includes a gate');
  assert.ok(targets.has('subagents'), 'tour includes a subagent');
});

test('every subsystem groups at least one extension', () => {
  const counts = new Map(subsystems.map(subsystem => [subsystem.id, 0]));
  for (const extension of extensions) counts.set(extension.subsystem, counts.get(extension.subsystem) + 1);
  for (const [id, count] of counts) assert.ok(count > 0, `${id} has extensions`);
});

test('platform process edges and install facts point at real data', () => {
  const processIds = new Set(platforms.processes.nodes.map(node => node.id));
  assert.equal(processIds.size, platforms.processes.nodes.length, 'process ids are unique');
  for (const edge of platforms.processes.edges) {
    assert.ok(processIds.has(edge.from), `process edge from ${edge.from}`);
    assert.ok(processIds.has(edge.to), `process edge to ${edge.to}`);
  }
  for (const side of ['linux', 'windows']) {
    assert.ok(Array.isArray(platforms.install[side]) && platforms.install[side].length > 0, `${side} has points`);
    for (const point of platforms.install[side]) {
      assert.ok(point.text && point.files.length > 0, `${side} point has text and files`);
    }
  }
  assert.ok(platforms.install.differences.length > 0);
});
