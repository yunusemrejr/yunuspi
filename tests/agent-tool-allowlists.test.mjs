import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolvePiLaunchToolPlan } from '../agent/extensions/pi-subagents/src/runs/shared/pi-args.ts';
import { readChildToolDiagnosticError, writeChildToolDiagnostic } from '../agent/extensions/pi-subagents/src/runs/shared/tool-availability.ts';

const root = path.resolve(import.meta.dirname, '..');
const agentsDir = path.join(root, 'agent/extensions/pi-subagents/agents');
// Provided by core or by the child runtime bridge rather than by an extension in the installed graph.
const CORE = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'contact_supervisor', 'intercom']);

// A child that lists a tool nobody registers is reported as failed with "requested unavailable child tools", so a
// refactor that retires an extension must not silently drop tools that built-in agents are allowed to call.
// The graph is loaded the way a child loads it in a default install: as a subagent process, with no opt-in gate set.
// Loading it with PI_LEAN_GATES=on once hid `project_intel`, a tool only that gate registers, in all six agents.
// Some tools register only for one child identity (PI_SUBAGENT_CHILD_AGENT): the taste verdict tools exist in the
// taste child and nowhere else, so the graph is loaded once as a generic child and once as each identity named here.
const IDENTITY_TOOLS = { taste: ['taste_verdict', 'taste_notes'] };

function loadChildGraph(identity) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-agent-tools-'));
  const agentDir = path.join(dir, 'agent');
  fs.mkdirSync(agentDir);
  try {
    for (const name of ['extensions', 'scripts']) fs.symlinkSync(path.join(root, 'agent', name), path.join(agentDir, name), 'dir');
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(agentDir, 'node_modules'), 'dir');
    const loaderUrl = pathToFileURL(path.join(root, 'core/coding-agent/src/core/resource-loader.js')).href;
    const settingsUrl = pathToFileURL(path.join(root, 'core/coding-agent/src/core/settings-manager.js')).href;
    const script = `
      import {DefaultResourceLoader} from ${JSON.stringify(loaderUrl)};
      import {SettingsManager} from ${JSON.stringify(settingsUrl)};
      const loader = new DefaultResourceLoader({cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR,
        settingsManager: SettingsManager.inMemory({packages: []}), noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true});
      await loader.reload();
      const result = loader.getExtensions();
      console.log(JSON.stringify({errors: result.errors, tools: result.extensions.flatMap(extension => [...extension.tools.keys()])}));
      process.exit(0);
    `;
    // yunwiki registers only where its launcher is installed, so the graph is loaded on a machine that has one.
    const launcher = path.join(dir, 'yunwiki');
    fs.writeFileSync(launcher, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SUBAGENT_CHILD: '1', PI_LEAN_GATES: '', YUNWIKI_BIN: launcher };
    delete env.PI_SUBAGENT_CHILD_AGENT;
    if (identity) env.PI_SUBAGENT_CHILD_AGENT = identity;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir, env, encoding: 'utf8', timeout: 80000, maxBuffer: 1024 * 1024,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const graph = JSON.parse(child.stdout.trim().split('\n').at(-1));
    assert.deepEqual(graph.errors, []);
    assert.ok(graph.tools.includes('workspace_search'), 'the extension graph loaded');
    return new Set(graph.tools);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function allowedTools(file) {
  const frontmatter = fs.readFileSync(path.join(agentsDir, file), 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const tools = frontmatter.match(/^tools:\s*(.*)$/m)?.[1] ?? '';
  return tools.split(',').map(part => part.trim()).filter(part => /^[a-z][a-z0-9_]*$/.test(part));
}

test('every tool a built-in agent allows is registered in a default child session', { timeout: 200000 }, () => {
  const generic = loadChildGraph();
  const byIdentity = new Map(Object.keys(IDENTITY_TOOLS).map(identity => [identity, loadChildGraph(identity)]));
  const missing = [];
  for (const file of fs.readdirSync(agentsDir).filter(name => name.endsWith('.md'))) {
    const identity = file.replace(/\.md$/, '');
    const graph = byIdentity.get(identity) ?? generic;
    for (const name of allowedTools(file)) {
      if (!graph.has(name) && !CORE.has(name)) missing.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(missing, []);
  for (const [identity, names] of Object.entries(IDENTITY_TOOLS)) {
    assert.ok(fs.existsSync(path.join(agentsDir, `${identity}.md`)), `the ${identity} agent is defined`);
    for (const name of names) {
      assert.ok(byIdentity.get(identity).has(name), `${name} registers in the ${identity} child`);
      assert.ok(allowedTools(`${identity}.md`).includes(name), `the ${identity} agent allows ${name}`);
      assert.ok(!generic.has(name), `${name} is not registered in a generic child`);
    }
  }
});

test('a machine without the yunwiki launcher does not fail the built-in agents that list the tool', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-optional-tool-'));
  const previous = process.env.YUNWIKI_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.YUNWIKI_BIN; else process.env.YUNWIKI_BIN = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // What the parent reports for a child that finished with every listed tool except `absent`.
  const failure = (file, absent) => {
    const tools = allowedTools(file), diagnostic = path.join(dir, 'tools.json');
    const plan = resolvePiLaunchToolPlan({ cwd: dir, tools, agentName: file });
    writeChildToolDiagnostic(diagnostic, plan.requiredChildTools, tools.filter(name => name !== absent), file);
    return { error: readChildToolDiagnosticError(diagnostic), plan };
  };
  const agents = fs.readdirSync(agentsDir).filter(name => name.endsWith('.md'));
  process.env.YUNWIKI_BIN = path.join(dir, 'not-installed');
  for (const file of agents) {
    const { error, plan } = failure(file, 'yunwiki');
    assert.equal(error, undefined, file);
    assert.ok(plan.effectiveToolAllowlist.includes('yunwiki'), `${file} may still use it when it is there`);
    assert.match(failure(file, 'read').error, /unavailable child tools: read\./, 'every other tool stays required');
  }
  const launcher = path.join(dir, 'yunwiki');
  fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 });
  process.env.YUNWIKI_BIN = launcher;
  assert.match(failure('scout.md', 'yunwiki').error, /unavailable child tools: yunwiki\./, 'an installed launcher makes it required again');
});
