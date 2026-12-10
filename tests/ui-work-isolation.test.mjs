// Regression suite: isolate UI verification/routing from non-UI work, nested git clones,
// and print-only PDF CSS while keeping real UI briefs and shared CSS strictly verified.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.PI_JEV = 'off';
process.env.PI_SELF_REVIEW = '0';

const { projectTestFacts } = await import('../agent/scripts/workspace-facts.mjs');
const { uiPromptCue, isConfirmedPrintOnlyCss, isInsideNestedGitRepo } = await import('../agent/extensions/lib/ui-doctrine.ts');
const { heuristicDesignBrief, detectDesignBrief, designDirectionGuidance, DESIGN_GUIDANCE_CAP } = await import('../agent/extensions/lib/design-direction.ts');
const { selectTaskPipelines } = await import('../agent/extensions/lib/task-pipelines.ts');
const { intentBundleTools } = await import('../agent/extensions/lib/tool-discovery.ts');
const { default: artDirection } = await import('../agent/extensions/art-direction.ts');
const { default: checkGate } = await import('../agent/extensions/check-gate.ts');

const CREATIVE_TOOLS = ['render_see', 'ui_explore', 'visual_review', 'image_understand', 'browser_session', 'creative_direct'];
let seq = 0;

async function makeTempDir(t, prefix) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeArtSession(t, root, initialPrompt) {
  const hooks = new Map(), bus = new Map(), followups = [], messages = [{ role: 'user', content: initialPrompt, timestamp: 1 }];
  const id = `iso-${++seq}`;
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => id, getBranch: () => [{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: initialPrompt }] } }] },
    ui: { notify() {} },
    hasPendingMessages: () => false,
  };
  const pi = {
    on: (name, fn) => hooks.set(name, fn),
    registerTool() {},
    appendEntry() {},
    getAllTools: () => ['read', ...CREATIVE_TOOLS].map(name => ({ name })),
    getActiveTools: () => ['read'],
    sendMessage: async (msg) => { followups.push(msg); },
    events: {
      on: (name, fn) => bus.set(name, fn),
      emit: (name, event) => bus.get(name)?.(event),
    },
  };
  artDirection(pi);
  const run = (name, event) => hooks.get(name)?.(event, ctx);
  t.after(() => run('session_shutdown', {}));
  return { hooks, bus, followups, ctx, run, messages };
}

test('session 5719e991 replay: cloned nested git repos and print-only PDF CSS trigger zero UI gates', async (t) => {
  const root = await makeTempDir(t, 'yunuspi-5719e991-');
  await fs.mkdir(path.join(root, 'engines/llama.cpp/.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'engines/llama.cpp/ui/apps/chat'), { recursive: true });
  await fs.writeFile(path.join(root, 'engines/llama.cpp/ui/apps/chat/SidebarNavigation.svelte'), '<nav>chat</nav>');
  await fs.writeFile(path.join(root, 'engines/llama.cpp/ui/index.html'), '<html><body>llama</body></html>');
  await fs.mkdir(path.join(root, 'engines/submodule-lib'), { recursive: true });
  await fs.writeFile(path.join(root, 'engines/submodule-lib/.git'), 'gitdir: ../.git/modules/sub\n');
  await fs.writeFile(path.join(root, 'engines/submodule-lib/app.tsx'), 'export const App = () => <div/>;');
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  const printCss = '@page { size: A4; margin: 18mm; }\nbody { font-family: Georgia, serif; line-height: 1.5; }\n';
  await fs.writeFile(path.join(root, 'docs/style.css'), printCss);
  await fs.writeFile(path.join(root, 'docs/01-overview.md'), '# Kernels\n');
  await fs.writeFile(path.join(root, 'Makefile'), 'test:\n\t@true\n');

  const facts = await projectTestFacts(root);
  assert.equal(facts.truncated, false);
  const allPaths = [...Object.keys(facts.sources), ...Object.keys(facts.reviewSources)];
  assert.ok(!allPaths.some(p => p.includes('llama.cpp') || p.includes('submodule-lib')), 'nested repos must be skipped');
  assert.ok(allPaths.includes('Makefile') && allPaths.includes('docs/01-overview.md'));

  assert.equal(isInsideNestedGitRepo(root, 'engines/llama.cpp/ui/apps/chat/SidebarNavigation.svelte'), true);
  assert.equal(isInsideNestedGitRepo(root, 'engines/submodule-lib/app.tsx'), true);
  assert.equal(isConfirmedPrintOnlyCss('docs/style.css', printCss, root, { uiPromptActive: false }), true);

  const prompt = 'install popular ai/llm kernels and inference engines into this folder and create some pdf and markdown docs. be quick. minimalist ones are best';
  assert.equal(uiPromptCue(prompt).strength, 'none');

  const art = makeArtSession(t, root, prompt);
  await art.run('session_start', {});
  await art.run('input', { text: prompt, source: 'user' });
  await art.bus.get('project-source-observed')?.({ ctx: art.ctx, revision: 1, tree: 't1', complete: true, paths: ['engines/llama.cpp/ui/apps/chat/SidebarNavigation.svelte', 'docs/style.css'] });
  const cssFile = path.join(root, 'docs/style.css');
  await art.run('tool_call', { toolName: 'write', toolCallId: 'w-css', input: { path: cssFile } });
  await art.run('tool_result', { toolName: 'write', toolCallId: 'w-css', isError: false });
  assert.equal((await art.run('context', { messages: art.messages }))?.messages?.find(m => m.customType === 'creative-verification-context'), undefined);
  await art.run('agent_settled', {});
  assert.equal(art.followups.length, 0);

  // check-gate: print-only CSS is not flagged as an unlooked web surface, and text-only deliverable_check cannot clear a web UI look.
  const gateHooks = new Map(), gateMessages = [];
  const gatePi = { on: (n, fn) => { const list = gateHooks.get(n) ?? []; list.push(fn); gateHooks.set(n, list); }, events: { on() {} }, sendMessage: async (m) => { gateMessages.push(m); } };
  const fireGate = async (n, ev, c) => { for (const fn of gateHooks.get(n) ?? []) await fn(ev, c); };
  checkGate(gatePi, async () => ({ root: null, remote: null, unpushed: null, liveSigns: [], cacheLayers: [] }));
  await fireGate('session_start', {}, art.ctx);
  await fireGate('input', { text: prompt, source: 'user' }, art.ctx);
  await fireGate('tool_result', { toolName: 'write', input: { path: cssFile }, isError: false }, art.ctx);
  await fireGate('tool_result', { toolName: 'deliverable_check', input: { paths: ['docs/Kernels-and-Engines.pdf'] }, isError: false, content: [{ type: 'text', text: 'PASS' }] }, art.ctx);
  await fireGate('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] } }, art.ctx);
  await fireGate('agent_settled', {}, art.ctx);
  assert.equal(gateMessages.length, 0, 'print-only CSS should not trigger a look gate');

  // Negative control: a real HTML page cannot have its look cleared by a text-only deliverable_check.
  const webHtml = path.join(root, 'app.html');
  await fs.writeFile(webHtml, '<html><main>Hi</main></html>');
  await fireGate('input', { text: 'Update app.html', source: 'user' }, art.ctx);
  await fireGate('tool_result', { toolName: 'write', input: { path: webHtml }, isError: false }, art.ctx);
  await fireGate('tool_result', { toolName: 'deliverable_check', input: { paths: ['app.html'] }, isError: false, content: [{ type: 'text', text: 'OK' }] }, art.ctx);
  await fireGate('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] } }, art.ctx);
  await fireGate('agent_settled', {}, art.ctx);
  assert.equal(gateMessages.length, 1, 'text-only deliverable_check must not satisfy web UI look gate');
});

test('shared CSS invariant: @page CSS referenced by index.html still triggers UI verification', async (t) => {
  const root = await makeTempDir(t, 'yunuspi-shared-css-');
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  const css = '@page { size: A4; }\nbody { color: #111; }\n';
  await fs.writeFile(path.join(root, 'docs/style.css'), css);
  await fs.writeFile(path.join(root, 'index.html'), '<html><head><link rel="stylesheet" href="docs/style.css"></head><body>Hi</body></html>');
  assert.equal(isConfirmedPrintOnlyCss('docs/style.css', css, root, { uiPromptActive: false }), false);

  const art = makeArtSession(t, root, 'Update the stylesheet');
  await art.run('session_start', {});
  const cssFile = path.join(root, 'docs/style.css');
  await art.run('tool_call', { toolName: 'write', toolCallId: 'w-shared', input: { path: cssFile } });
  await art.run('tool_result', { toolName: 'write', toolCallId: 'w-shared', isError: false });
  const notice = (await art.run('context', { messages: art.messages }))?.messages?.find(m => m.customType === 'creative-verification-context')?.content;
  assert.match(notice ?? '', /ui_explore/);
});

test('monorepo safety: packages without nested .git remain fully scanned', async (t) => {
  const root = await makeTempDir(t, 'yunuspi-monorepo-');
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'packages/web/src'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages/web/src/App.tsx'), 'export function App() { return <main/>; }\n');
  const facts = await projectTestFacts(root);
  assert.ok('packages/web/src/App.tsx' in facts.sources);
  assert.equal(isInsideNestedGitRepo(root, 'packages/web/src/App.tsx'), false);
});

test('real UI briefs and visual follow-ups are recognized accurately', () => {
  assert.equal(uiPromptCue('make big improvements to my web watch app').strength, 'strong');
  assert.equal(uiPromptCue('make the https://fixmint.cc/css-animation-generator tool MUCH better').strength, 'strong');
  assert.equal(uiPromptCue('the landing page is a mess').strength, 'strong');
  assert.equal(uiPromptCue('the page looks broken').strength, 'weak');
  assert.equal(heuristicDesignBrief('now build the marketing site')?.visualDesign, true);
  assert.equal(detectDesignBrief('now build the marketing site', { source: 'model', visualDesign: false, openEnded: false })?.visualDesign, true);
});

test('goal-wrapped non-UI, technical non-UI, and film briefs do not trigger UI pipelines or tools', () => {
  const goalPrompt = '[goal-tracked abc] Goal: install minimalist llm kernels and create pdf docs\n\nAcceptance criteria:\n- C1: Noslop: UI and visual slop gone\n- V: verify';
  assert.equal(uiPromptCue(goalPrompt).strength, 'none');
  assert.equal(heuristicDesignBrief(goalPrompt), undefined);
  const goalPipe = selectTaskPipelines({ prompt: goalPrompt });
  assert.ok(!goalPipe.ids.includes('ui-quality') && !goalPipe.ids.includes('frontend'));

  const techPrompt = 'Build the kernel interface and memory layout in C, cli-only';
  assert.equal(heuristicDesignBrief(techPrompt), undefined);
  assert.ok(!selectTaskPipelines({ prompt: techPrompt }).ids.includes('ui-quality'));

  const filmPrompt = 'Create a 20-second promo video animation with bold typography and warm color palette';
  assert.equal(heuristicDesignBrief(filmPrompt), undefined);
  assert.ok(!selectTaskPipelines({ prompt: filmPrompt }).ids.includes('ui-quality'));
  const filmTools = intentBundleTools(filmPrompt);
  assert.ok(!filmTools.includes('render_see') && !filmTools.includes('ui_explore'));

  const backendInReact = selectTaskPipelines({ prompt: 'Fix database authentication', dependencies: ['react'] });
  assert.ok(!backendInReact.ids.includes('frontend') && !backendInReact.ids.includes('ui-quality') && !backendInReact.ids.includes('react-node'), 'backend-only task in a React repo must not select frontend/react-node/ui-quality');

  const nodeInReact = selectTaskPipelines({ prompt: 'Write a Node.js script to rotate logs', dependencies: ['react'] });
  assert.ok(nodeInReact.ids.includes('node') && !nodeInReact.ids.includes('frontend') && !nodeInReact.ids.includes('ui-quality') && !nodeInReact.ids.includes('react-node'), 'Node.js server script in a React repo must not select frontend/ui-quality');
  const bareNodeInReact = selectTaskPipelines({ prompt: 'Rotate logs with Node.js', dependencies: ['react'] });
  assert.ok(!bareNodeInReact.ids.includes('frontend') && !bareNodeInReact.ids.includes('ui-quality') && !bareNodeInReact.ids.includes('react-node'));

  const siteWithAuth = selectTaskPipelines({ prompt: 'Build a website with database authentication', dependencies: ['react'] });
  assert.ok(siteWithAuth.ids.includes('frontend') && siteWithAuth.ids.includes('ui-quality') && siteWithAuth.ids.includes('react-node'), 'explicit website build with auth keeps frontend/ui-quality/react-node');

  const apiForSite = selectTaskPipelines({ prompt: 'Build an API for the website', dependencies: ['react'] });
  assert.ok(!apiForSite.ids.includes('frontend') && !apiForSite.ids.includes('ui-quality') && !apiForSite.ids.includes('react-node'), 'API for website must not select frontend/ui-quality');

  const reactDashWithAuth = selectTaskPipelines({ prompt: 'Build a React dashboard with authentication', dependencies: ['react'] });
  assert.ok(reactDashWithAuth.ids.includes('frontend') && reactDashWithAuth.ids.includes('react-node') && reactDashWithAuth.ids.includes('ui-quality'), 'React dashboard with auth keeps react-node and ui-quality');

  const pythonInReact = selectTaskPipelines({ prompt: 'Fix the Python parser', dependencies: ['react'] });
  assert.deepEqual(pythonInReact.ids, ['python'], 'Python task in React repo selects python only');

  const reactCdnDocs = selectTaskPipelines({ prompt: 'Write documentation only about loading React from a CDN' });
  assert.deepEqual(reactCdnDocs.ids, [], 'docs-only React CDN prompt must not select react-cdn or frontend');

  const nodeScript = selectTaskPipelines({ prompt: 'Write a Node.js script to rotate logs' });
  assert.ok(nodeScript.ids.includes('node') && !nodeScript.ids.includes('frontend') && !nodeScript.ids.includes('ui-quality'), 'Node.js script must not select frontend');
});

test('art-direction keeps obligations on same-task follow-ups and clears them on explicit non-UI task switch', async (t) => {
  const root = await makeTempDir(t, 'yunuspi-stale-reset-');
  const art = makeArtSession(t, root, 'Build a landing page');
  await art.run('session_start', {});
  await art.run('input', { text: 'Build a landing page', source: 'user' });
  const html = path.join(root, 'index.html');
  await fs.writeFile(html, '<html><main>Hello</main></html>');
  await art.run('tool_call', { toolName: 'write', toolCallId: 'w-html', input: { path: html } });
  await art.run('tool_result', { toolName: 'write', toolCallId: 'w-html', isError: false });
  assert.match((await art.run('context', { messages: art.messages }))?.messages?.find(m => m.customType === 'creative-verification-context')?.content ?? '', /index\.html/);

  await art.run('input', { text: 'Fix the padding', source: 'user' });
  await art.run('agent_settled', {});
  assert.equal(art.followups.length, 1, 'same-task follow-up must keep unresolved UI obligations');

  art.followups.length = 0;
  await art.run('input', { text: 'Now install minimalist llm kernels and create pdf docs', source: 'user' });
  assert.equal((await art.run('context', { messages: art.messages }))?.messages?.find(m => m.customType === 'creative-verification-context'), undefined);
  await art.run('agent_settled', {});
  assert.equal(art.followups.length, 0, 'explicit non-UI switch must clear stale UI obligations');
});

test('designDirectionGuidance keeps explicit styleReferences within DESIGN_GUIDANCE_CAP', () => {
  const text = designDirectionGuidance({
    visualDesign: true,
    openEnded: true,
    ambition: 'immersive',
    contextReferences: ['example.com/a', 'example.com/b', 'example.com/c', 'example.com/d'],
    styleReferences: ['stripe.com', 'linear.app'],
    source: 'heuristic',
  });
  assert.ok(text.length <= DESIGN_GUIDANCE_CAP);
  assert.ok(text.includes('stripe.com') && text.includes('linear.app'));
});
