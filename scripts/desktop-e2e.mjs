#!/usr/bin/env node
// Real Electron + owned RPC core, with an isolated loopback provider. No live
// credentials, inference services, private projects or user sessions are used.
import strictAssert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { _electron } from 'playwright';
import { SessionStore } from '../desktop/session-store.mjs';
import { SessionManager } from '../core/coding-agent/dist/core/session-manager.js';
import { activePiProcesses } from '../agent/scripts/lib/active-core-processes.mjs';

// YUNUSPI_E2E_SOFT=1 logs a failed assertion and carries on, so a design pass still gets every screenshot; the run then exits non-zero.
const softFailures = [];
const soften = fn => (...args) => { try { return fn(...args); } catch (error) { softFailures.push(String(error.message).replace(/\s+/g, ' ').slice(0, 200)); console.log(`  failed: ${softFailures.at(-1)}`); } };
const assert = process.env.YUNUSPI_E2E_SOFT === '1'
  ? Object.assign(soften(strictAssert), Object.fromEntries(['equal', 'ok', 'match', 'doesNotMatch', 'deepEqual'].map(name => [name, soften(strictAssert[name])])))
  : strictAssert;

const repo = path.resolve(import.meta.dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-desktop-e2e-'));
const output = path.resolve(process.env.YUNUSPI_E2E_OUTPUT || path.join(os.tmpdir(), 'yunuspi-desktop-evidence'));
fs.mkdirSync(output, { recursive: true });
const agentDir = path.join(scratch, 'agent'), dataDir = path.join(scratch, 'desktop');
const alpha = path.join(scratch, 'project-alpha'), beta = path.join(scratch, 'project-beta');
const attachGate = path.join(scratch, 'attach-gate'), attachHeld = path.join(scratch, 'attach-held');
const lanesRelease = path.join(scratch, 'lanes-release');
for (const directory of [agentDir, alpha, beta, path.join(agentDir, 'extensions')]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(alpha, 'sample.txt'), 'The desktop tool fixture is readable.\n');
const requests = [];
const crashToolPid = path.join(scratch, 'crash-tool.pid');
const idleWorkerPid = path.join(scratch, 'idle-worker.pid');
let continuedHistory;
const continuationPrompt = 'Continue the interrupted turn.';
const providerText = message => typeof message?.content === 'string'
  ? message.content
  : (message?.content ?? []).map(part => part.text || '').join('');
const recoveryImage = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0dUAAAAASUVORK5CYII=' };
let recoveredImageRequests = 0;
const queuedImages = [];
let finishImageHold, finishSteer;
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
  let body = ''; for await (const chunk of req) body += chunk;
  const input = JSON.parse(body), user = [...input.messages].reverse().find(m => m.role === 'user');
  const prompt = providerText(user);
  if (Array.isArray(user?.content) && user.content.some(part => part.image_url?.url?.endsWith(recoveryImage.data))) recoveredImageRequests++;
  requests.push(prompt);
  if (prompt.includes(continuationPrompt)) continuedHistory = input.messages;
  const responseId = `synthetic-desktop-${requests.length}`;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = delta => res.write(`data: ${JSON.stringify({ id: responseId, object: 'chat.completion.chunk', model: 'desktop-fixture', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  const finish = reason => {
    res.write(`data: ${JSON.stringify({ id: responseId, choices: [{ index: 0, delta: {}, finish_reason: reason }], usage: { prompt_tokens: 25, completion_tokens: 30, total_tokens: 55 } })}\n\ndata: [DONE]\n\n`); res.end();
  };
  if (prompt === 'Hold the queue recovery fixture') {
    chunk({ role: 'assistant', content: 'Holding this fixture turn open.' });
    return;
  }
  if (prompt === 'Reattach during the blocked stream start') {
    chunk({ role: 'assistant', content: 'The streamed answer appears once.' });
    finish('stop'); return;
  }
  if (prompt === 'Hold for queued image fixture') {
    chunk({ role: 'assistant', content: 'Waiting for two queued images.' });
    finishImageHold = () => finish('stop');
    return;
  }
  if (prompt === 'Same attachment caption') {
    queuedImages.push(Array.isArray(user.content) ? user.content.find(part => part.type === 'image_url')?.image_url?.url : undefined);
    if (queuedImages.length === 1) {
      chunk({ role: 'assistant', content: 'Checking the first delivered image.' });
      finishSteer = () => finish('stop');
    } else {
      chunk({ role: 'assistant', content: 'Both images arrived.' });
      finish('stop');
    }
    return;
  }
  if (prompt === 'LANES over the fixture') {
    const ran = input.messages.slice(input.messages.map(m => m.role).lastIndexOf('user') + 1).filter(m => m.role === 'tool').length;
    const args = [
      { tasks: [{ agent: 'helper', task: 'Check the renderer imports' }, { agent: 'legwork', task: 'Read the conversation reducer' }, { agent: 'advisor', task: 'Check the fixture configuration' }] },
      { agent: 'scout', task: 'Locate the renderer entry point' },
    ][ran];
    if (args) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `desktop-lanes-${ran}`, type: 'function', function: { name: 'subagent', arguments: JSON.stringify(args) } }] });
      finish('tool_calls'); return;
    }
  }
  // A turn of several steps: narration and one read per request, the second read failing, then the answer.
  if (prompt.includes('STEPS')) {
    const ran = input.messages.slice(input.messages.map(m => m.role).lastIndexOf('user') + 1).filter(m => m.role === 'tool').length;
    const target = ['sample.txt', 'missing.txt', 'sample.txt'][ran];
    if (target) {
      chunk({ role: 'assistant', content: `Step ${ran + 1}: reading ${target}.` });
      chunk({ tool_calls: [{ index: 0, id: `desktop-step-${ran}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: path.join(alpha, target) }) } }] }); finish('tool_calls'); return;
    }
  }
  if (prompt.includes('TOOL') && input.messages.at(-1)?.role !== 'tool') {
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'desktop-read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: path.join(alpha, 'sample.txt') }) } }] }); finish('tool_calls'); return;
  }
  const answer = `## Desktop verified\n\n${prompt}\n\n${input.messages.at(-1)?.role === 'tool' ? 'The desktop tool fixture is readable.' : 'A locally streamed response.'}\n\n\`\`\`js\nconst session = "independent";\n\`\`\`\n\n| Project | Status |\n| --- | --- |\n| Local | Ready |`;
  const pieces = answer.match(/.{1,12}/gs) || [];
  chunk({ role: 'assistant' });
  let index = 0;
  const timer = setInterval(() => { if (index < pieces.length) chunk({ content: pieces[index++] }); else { clearInterval(timer); finish('stop'); } }, prompt.includes('SLOW') ? 110 : 8);
  res.once('close', () => clearInterval(timer));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [], skills: [], defaultProvider: 'desktop-example', defaultModel: 'desktop-fixture', defaultThinkingLevel: 'off', retry: { enabled: false } }));
const fixtureModel = { id: 'desktop-fixture', name: 'Local fixture', contextWindow: 100_000, maxTokens: 2000, reasoning: true, thinkingLevelMap: { max: 'high', ultra: 'high' }, input: ['text', 'image'], cost: { input: 4, output: 30, cacheRead: 0, cacheWrite: 0 } };
fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { 'desktop-example': { api: 'openai-completions', baseUrl, apiKey: 'synthetic-example-key', models: [fixtureModel] }, openrouter: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-key', models: [{ ...fixtureModel, id: 'qwen/qwen3.8-flash', name: 'Qwen fixture' }] } } }));
// What LM Studio and Ollama look like on this computer is fixed, so the run needs neither installed and never starts either:
// LM Studio is installed with three models and its first two Starts (the picker's, then the row's) fail with a command to run by hand; Ollama is not installed.
fs.mkdirSync(path.join(agentDir, 'extensions/lib'), { recursive: true });
fs.writeFileSync(path.join(agentDir, 'extensions/lib/local-models.ts'), `export * from ${JSON.stringify(pathToFileURL(path.join(repo, 'agent/extensions/lib/local-models.ts')).href)};
let starts = 0;
export const detectLocalInstalls = async () => [
  { kind: 'lmstudio', installed: true, baseUrl: 'http://127.0.0.1:1', evidence: ['e2e'], models: ['qwen3-8b', 'gemma-3-12b', 'llama-3.1-8b'].map(id => ({ id, display: id })), startHint: 'Run lms server start.', canStart: true },
  { kind: 'ollama', installed: false, baseUrl: 'http://127.0.0.1:2', evidence: [], models: [], startHint: '', canStart: false },
];
export const startLocalServer = async () => (starts++ >= 2 ? { ok: true, message: 'Started.' } : { ok: false, message: 'LM Studio could not be started here. Run lms server start in a terminal.' });
`);
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'openrouter-upstreams.json'), JSON.stringify({ 'qwen/qwen3.8-flash': { at: Date.now(), speedChecked: true, upstreams: ['fixture-one', 'fixture-two'], upstreamDetails: { 'fixture-one': { name: 'Fixture One', promptPrice: 0.1, completionPrice: 0.2, context: 100000, quantization: 'FP8' }, 'fixture-two': { name: 'Fixture Two', promptPrice: 0.3, completionPrice: 0.4, context: 100000, quantization: 'FP16' } } } }));
fs.writeFileSync(path.join(agentDir, 'extensions/session-turns.ts'),
  `export { default } from ${JSON.stringify(pathToFileURL(path.join(repo, 'agent/extensions/session-turns.ts')).href)};`);
fs.writeFileSync(path.join(agentDir, 'extensions/desktop-fixture.ts'), `import {spawn} from 'node:child_process';
import fs from 'node:fs';
export default function(pi) {
  let job;
  // The provider can request tools, but only a tool can emit execution updates.
  pi.registerTool({
    name: 'subagent', label: 'Subagent', description: 'Synthetic delegation progress',
    parameters: { type: 'object', properties: { agent: { type: 'string' }, task: { type: 'string' }, tasks: { type: 'array', items: { type: 'object', properties: { agent: { type: 'string' }, task: { type: 'string' } }, required: ['agent', 'task'] } } } },
    async execute(_id, args, signal, onUpdate) {
      const model = 'desktop-fixture';
      const read = { currentTool: 'read', currentPath: 'desktop/renderer/conversation.mjs' };
      const failed = { currentTool: 'read', currentPath: 'fixtures/missing-config.json' };
      const progress = args.tasks ? [
        { index: 0, agent: 'helper', model, status: 'completed', toolCount: 3, durationMs: 12000, tokens: 4100 },
        { index: 1, agent: 'legwork', model, status: 'running', toolCount: 2, ...read },
        { index: 2, agent: 'advisor', model, status: 'failed', toolCount: 1, ...failed },
      ] : [{ index: 0, agent: 'scout', model, status: 'completed', toolCount: 1, durationMs: 1200, tokens: 250 }];
      const snapshot = rows => ({
        progress: rows, results: rows.map(({ index, agent, status }) => ({ index, agent, status, ...(status !== 'running' && { exitCode: status === 'failed' ? 1 : 0 }), usage: { cost: index === 0 ? 0.02 : 0 } })),
      });
      if (args.tasks) {
        onUpdate?.({ content: [], details: snapshot(progress) });
        const deadline = Date.now() + 30000;
        while (!signal?.aborted && !fs.existsSync(${JSON.stringify(lanesRelease)}) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        progress[1].status = 'completed';
      }
      return { content: [{ type: 'text', text: 'Fixture delegation finished.' }], details: snapshot(progress) };
    },
  });
  pi.on('tool_call', async (_event, ctx) => {
    const marker = ${JSON.stringify(crashToolPid)};
    if (!fs.existsSync(marker + '.arm') || fs.readFileSync(marker + '.arm', 'utf8') !== ctx.sessionManager.getSessionId()) return;
    fs.unlinkSync(marker + '.arm');
    fs.writeFileSync(marker, String(process.pid));
    await new Promise(resolve => setTimeout(resolve, 15000));
  });
  pi.on('message_start', async (event, ctx) => {
    const gate = ${JSON.stringify(attachGate)};
    if (event.message.role !== 'assistant' || !fs.existsSync(gate) ||
      fs.readFileSync(gate, 'utf8') !== ctx.sessionManager.getSessionId()) return;
    fs.writeFileSync(${JSON.stringify(attachHeld)}, 'held');
    const deadline = Date.now() + 15000;
    while (fs.existsSync(gate) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
  });
  pi.registerCommand('desktop-job', {description:'Synthetic background ownership coverage',handler:async()=>{
    job=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    fs.writeFileSync(${JSON.stringify(path.join(scratch, 'job.pid'))},String(job.pid));
  }});
  pi.registerCommand('desktop-worker-pid', {description:'Synthetic idle worker identity',handler:async()=>{
    fs.writeFileSync(${JSON.stringify(idleWorkerPid)},String(process.pid));
  }});
  pi.registerCommand('desktop-charge', {description:'Synthetic detached billing coverage',handler:async()=>{
    setTimeout(()=>pi.appendEntry('auxiliary-model-usage-v1',{
      id:'fixture-detached',owner:'fixture',provider:'desktop-example',model:'metered-helper',status:'completed',
      usage:{cost:{total:0.25,source:'provider-reported'}}
    }),50);
  }});
  pi.on('session_shutdown',()=>{job?.kill();});
  pi.registerCommand('desktop-timeout', {description:'Synthetic background dialog timeout',handler:async(_args,ctx)=>{
    await ctx.ui.confirm('Expiring background dialog','This local test expires.',{timeout:100});
  }});
  for (const name of ['desktop-boost', 'desktop-boost-two']) pi.registerCommand(name, {description:'Synthetic chainable boost', chainable:true, handler:async(args)=>{
    pi.sendMessage({customType:'desktop-boost',content:'Boost ran with '+name+' '+args,display:true},{triggerTurn:false});
  }});
  pi.registerCommand('goal', {description:'Synthetic goal command', chainable:true, handler:async(args)=>{
    pi.sendMessage({customType:'desktop-boost',content:'Goal ran with '+args,display:true},{triggerTurn:false});
  }});
  pi.registerCommand('desktop-hidden-shortcut', {description:'Synthetic shortcut the menus do not advertise', hidden:true, handler:async()=>{
    pi.sendMessage({customType:'desktop-boost',content:'Hidden shortcut ran',display:true},{triggerTurn:false});
  }});
  pi.registerCommand('desktop-notify', {description:'Synthetic long notice', handler:async(_args,ctx)=>{
    ctx.ui.notify('Long notice. '.repeat(160),'warning');
  }});
  pi.registerCommand('desktop-confirm', {description:'Synthetic dialog coverage', handler:async (_args,ctx)=>{
    const confirmed=await ctx.ui.confirm('Desktop confirmation','Approve the local test dialog?');
    pi.sendMessage({customType:'desktop-confirmation',content:confirmed?'Confirmed local dialog.':'Cancelled local dialog.',display:true},{triggerTurn:false});
  }});
}`);
const store = new SessionStore(dataDir), pa = store.addProject(alpha), pb = store.addProject(beta);
const first = store.create(pa.id), second = store.create(pa.id), third = store.create(pb.id), history = store.create(pa.id);
for (const [session, title] of [[first, 'Alpha one'], [second, 'Alpha two'], [third, 'Beta one'], [history, 'Long history']]) store.update(session.id, { title });
const manager = SessionManager.create(alpha, store.transcriptDirectory(history.id), { id: history.id });
for (let index = 0; index < 90; index++) {
  const amount = index === 0 ? 0.25 : 0;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: amount, cacheRead: 0, cacheWrite: 0, total: amount, source: 'provider-reported' } };
  manager.appendMessage({ role: 'user', content: `History request ${index}`, timestamp: Date.now() });
  manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `History response ${index}\n\n${'Some measured history with enough content to scroll. '.repeat(10)}\n\n\`\`\`js\n${'x'.repeat(300)}\n\`\`\`` }], api: 'openai-completions', provider: 'desktop-example', model: 'desktop-fixture', stopReason: 'stop', usage, timestamp: Date.now() });
}
store.activate(first.id);
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', YUNUSPI_DESKTOP_DATA: dataDir, YUNUSPI_NODE_BINARY: process.execPath };
delete env.ELECTRON_RUN_AS_NODE; delete env.YUNUSPI_INITIAL_PROMPT;
// The windows run on a private X server. On the person's own display the OS delivers their real keyboard to the
// focused window: a held key arrived as "draftwwwwww" in the prompt between a fill() and its assertion. A private
// server has no other client, so only Playwright can type. YUNUSPI_E2E_HOST_DISPLAY=1 uses the session's display.
let xvfb;
if (process.env.YUNUSPI_E2E_HOST_DISPLAY !== '1') {
  xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1200x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'inherit', 'pipe'] });
  const number = await new Promise((resolve, reject) => {
    xvfb.once('error', reject);
    xvfb.once('exit', code => reject(Error(`Xvfb exited with ${code} before it was ready`)));
    xvfb.stdio[3].once('data', data => resolve(String(data).trim()));
  });
  Object.assign(env, { DISPLAY: `:${number}`, XDG_SESSION_TYPE: 'x11', ELECTRON_OZONE_PLATFORM_HINT: 'x11' }); delete env.WAYLAND_DISPLAY;
}
const scheme = ['light', 'dark'].includes(process.env.YUNUSPI_E2E_SCHEME) ? process.env.YUNUSPI_E2E_SCHEME : '';
const report = { platform: process.platform, checks: [], screenshots: [], bootMs: null, readyMs: null };
let electron, page;
let softSeen = 0;
const check = (name, detail) => {
  const failed = softFailures.length > softSeen; softSeen = softFailures.length;
  report.checks.push({ name, detail, ...(failed ? { failed } : {}) }); console.log(`${failed ? 'FAIL' : 'PASS'} ${name}`);
};
// Electron's own stdout and stderr (Chromium reports GPU and compositor failures there) go to the test log.
const forwardElectronLogs = app => {
  for (const name of ['stdout', 'stderr']) readline.createInterface({ input: app.process()[name] }).on('line', line => console.log(`[electron ${name}] ${line}`));
};
// A bare "Unable to capture screenshot" says nothing about the window it was taken from, so a failed capture
// prints the window, display and page state on one line and then fails the run as before.
const screenshotWithState = async file => {
  try { await page.screenshot({ path: file }); }
  catch (error) {
    const native = await electron.evaluate(({ BrowserWindow, screen }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return window ? { visible: window.isVisible(), minimized: window.isMinimized(), bounds: window.getBounds(), contentBounds: window.getContentBounds(), screen: screen.getPrimaryDisplay().size } : { window: null };
    }).catch(failure => ({ error: failure.message }));
    const web = await page.evaluate(() => ({
      innerWidth, innerHeight, devicePixelRatio, visibility: document.visibilityState,
      scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
    })).catch(failure => ({ error: failure.message }));
    console.log(`SCREENSHOT-STATE ${JSON.stringify({ file: path.basename(file), native, web })}`);
    throw error;
  }
};
const started = performance.now();
try {
  electron = await _electron.launch({ args: [path.join(repo, 'desktop/main.mjs')], env, timeout: 30_000 });
  forwardElectronLogs(electron);
  page = await electron.firstWindow();
  // YUNUSPI_E2E_SCHEME=light|dark holds one colour scheme for the whole run, so every screenshot can be taken in both.
  if (scheme) await page.emulateMedia({ colorScheme: scheme });
  const viewport = () => page.evaluate(() => [innerWidth, innerHeight]);
  report.resize = 'native';
  const resizeViewport = async (width, height) => {
    let mode = 'native';
    await electron.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.disableDeviceEmulation();
      if (window.isMaximized()) window.unmaximize();
      if (window.isFullScreen()) window.setFullScreen(false);
    });
    await page.waitForTimeout(300);
    await electron.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height), { width, height });
    const atTarget = timeout => page.waitForFunction(
      ([w, h]) => innerWidth === w && innerHeight === h, [width, height], { timeout });
    try { await atTarget(1500); }
    catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      // Wayland may settle the initial window decorations after setContentSize.
      // Correct the native frame by the measured CSS delta, then require the exact viewport.
      const [actualWidth, actualHeight] = await viewport();
      await electron.evaluate(({ BrowserWindow }, [dw, dh]) => {
        const window = BrowserWindow.getAllWindows()[0], [w, h] = window.getSize();
        window.setSize(w + dw, h + dh);
      }, [width - actualWidth, height - actualHeight]);
      try { await atTarget(1500); }
      catch (correctionError) {
        if (correctionError.name !== 'TimeoutError') throw correctionError;
        await electron.evaluate(({ BrowserWindow }, { width, height }) => {
          BrowserWindow.getAllWindows()[0].webContents.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: { width, height }, viewSize: { width, height }, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, scale: 1 });
        }, { width, height });
        await atTarget(8000);
        report.resize = mode = 'emulated';
      }
    }
    console.log(`Resize ${width}x${height}: ${mode}`);
  };
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.waitForSelector('#welcome h1'); report.bootMs = Math.round(performance.now() - started);
  await page.waitForFunction(() => !document.getElementById('prompt').disabled, { timeout: 60_000 }); report.readyMs = Math.round(performance.now() - started);
  assert.equal(await page.locator('#welcome .suggestions button').first().getAttribute('data-suggest'), 'goal');
  await screenshotWithState(path.join(output, 'desktop-welcome.png')); report.screenshots.push('desktop-welcome.png');
  const opened = await viewport();
  await resizeViewport(560, 640);
  const narrow = await page.evaluate(() => ({ width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth, right: Math.max(...[...document.querySelectorAll('#welcome .suggestions button')].map(node => node.getBoundingClientRect().right)) }));
  assert.ok(narrow.overflow <= 1 && narrow.right <= narrow.width, `welcome actions leave a ${narrow.width}px window (${Math.round(narrow.right)})`);
  await page.screenshot({ path: path.join(output, 'desktop-welcome-560.png') }); report.screenshots.push('desktop-welcome-560.png');
  await page.locator('#sidebar-toggle').click();
  await page.locator('#session-search').focus();
  assert.match(await page.locator('#session-search').getAttribute('placeholder'), /is:working/);
  await screenshotWithState(path.join(output, 'desktop-search-hint.png')); report.screenshots.push('desktop-search-hint.png');
  await page.locator('#session-search').fill('project:beta one');
  assert.deepEqual(await page.locator('#session-list .session-name').allTextContents(), ['Beta one']);
  await screenshotWithState(path.join(output, 'desktop-session-search-560.png')); report.screenshots.push('desktop-session-search-560.png');
  await page.locator('#session-search').press('Escape');
  await page.locator('#session-search').press('Escape');
  assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'false');
  await resizeViewport(...opened);
  check('the empty session opens on the rat and offers a goal first');
  assert.match(fs.readFileSync(path.join(dataDir, 'diagnostics.log'), 'utf8'), /\tstart\tYunusPi .*Electron /);
  check('the desktop writes its start to the diagnostics log');
  const nativePid = await electron.evaluate(() => process.pid);
  assert.ok(activePiProcesses(path.join(repo, 'core/coding-agent')).includes(nativePid), 'the running Electron executable remains an owner without a core CLI parent');
  check('live Electron blocks updates without a CLI launch owner');
  const open = async id => { await page.locator(`[data-session-id="${id}"] .session-select`).click(); await page.waitForFunction(() => !document.getElementById('prompt').disabled); };
  const send = async message => { await page.locator('#prompt').fill(message); await page.locator('#send').click(); };
  const done = async () => page.waitForFunction(() => document.getElementById('stop').hidden, { timeout: 30_000 });
  const finder = page.locator('#session-search');
  await finder.fill('two project:alpha');
  assert.deepEqual(await page.locator('#session-list .session-name').allTextContents(), ['Alpha two']);
  await finder.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-session-id]')?.dataset.sessionId), second.id);
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'session-search');
  await finder.press('Enter');
  await page.waitForSelector(`[data-session-id="${second.id}"] [aria-current="page"]`);
  await finder.fill('id:' + first.id);
  await finder.press('Enter');
  await page.waitForSelector(`[data-session-id="${first.id}"] [aria-current="page"]`);
  await finder.fill('two project:alpha');
  await finder.press('ArrowDown');
  await page.evaluate(id => window.yunuspi.updateSession(id, { title: 'Renamed elsewhere' }), second.id);
  await page.waitForFunction(() => document.activeElement.id === 'session-search');
  await page.evaluate(id => window.yunuspi.updateSession(id, { title: 'Alpha two' }), second.id);
  await finder.fill('no-such-preview');
  assert.equal(await page.locator('#session-list').innerText(), 'No matching sessions.');
  await finder.press('Escape');
  assert.equal(await finder.inputValue(), '');
  await page.waitForFunction(() => !document.getElementById('prompt').disabled);
  check('session search combines words, project and ID filters with keyboard navigation');
  await page.locator('#project-button').click();
  await page.locator('#dialog').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(output, 'desktop-project-menu.png'), animations: 'disabled' }); report.screenshots.push('desktop-project-menu.png');
  await page.keyboard.press('Escape');
  await send('SLOW alpha-session-one');
  await page.waitForFunction(() => !document.getElementById('stop').hidden);
  await open(second.id); await send('alpha-session-two'); await done();
  assert.match(await page.locator('#messages').innerText(), /alpha-session-two/);
  assert.doesNotMatch(await page.locator('#messages').innerText(), /alpha-session-one/);
  await open(first.id); await done();
  assert.match(await page.locator('#messages').innerText(), /alpha-session-one/);
  assert.doesNotMatch(await page.locator('#messages').innerText(), /alpha-session-two/);
  await page.waitForFunction(() => document.getElementById('usage-caption').textContent.includes('~$0.0010 total'));
  check('same-project simultaneous streams remain independent');
  const attaching = await page.evaluate(projectId => window.yunuspi.createSession(projectId), pa.id);
  fs.writeFileSync(attachGate, attaching.id);
  try {
    await page.evaluate(id => window.yunuspi.prompt(id, 'Reattach during the blocked stream start'), attaching.id);
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(attachHeld) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
    assert.ok(fs.existsSync(attachHeld), 'the assistant start is paused before any assistant event is sent');
    await open(attaching.id);
    assert.doesNotMatch(await page.locator('#messages').innerText(), /The streamed answer appears once/);
  } finally { fs.rmSync(attachGate, { force: true }); }
  await page.getByText('The streamed answer appears once.', { exact: true }).waitFor();
  await done();
  assert.equal((await page.locator('#messages').innerText()).match(/The streamed answer appears once/g)?.length, 1);
  await page.evaluate(id => window.yunuspi.sessionAction(id, 'close'), attaching.id);
  await open(first.id);
  check('fresh desktop attach waits for the ordered stream event and renders the answer once');
  const imaging = await page.evaluate(projectId => window.yunuspi.createSession(projectId), pa.id);
  await open(imaging.id);
  await send('Hold for queued image fixture');
  await page.getByText('Waiting for two queued images.', { exact: true }).waitFor();
  const sendQueuedImage = async (color, keys) => {
    await page.locator('#prompt').fill('Same attachment caption');
    const url = await page.locator('#prompt').evaluate((node, shade) => {
      const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1;
      const brush = canvas.getContext('2d'); brush.fillStyle = shade; brush.fillRect(0, 0, 1, 1);
      const dataUrl = canvas.toDataURL('image/png');
      const bytes = Uint8Array.from(atob(dataUrl.split(',')[1]), value => value.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([bytes], 'fixture.png', { type: 'image/png' }));
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      return dataUrl;
    }, color);
    await page.locator('#attachment-list img').waitFor();
    await page.locator('#prompt').press(keys);
    await page.waitForFunction(() => document.getElementById('session-caption').textContent !== 'Sending…');
    return url;
  };
  const followUpImage = await sendQueuedImage('red', 'Alt+Enter');
  const steeredImage = await sendQueuedImage('blue', 'Enter');
  await page.getByText('Queued for after this turn', { exact: true }).waitFor();
  await page.getByText('Steering · read at the next step', { exact: true }).waitFor();
  await open(first.id);
  await open(imaging.id);
  assert.equal(await page.getByText('Queued for after this turn', { exact: true }).count(), 1,
    'a queued follow-up survives the first reattach to its worker');
  assert.equal(await page.getByText('Steering · read at the next step', { exact: true }).count(), 1,
    'a queued steer survives the first reattach to its worker');
  finishImageHold();
  await page.getByText('Checking the first delivered image.', { exact: true }).waitFor();
  assert.deepEqual(queuedImages, [steeredImage]);
  const queuedPreview = page.locator('#messages .message.user').filter({ hasText: 'Queued for after this turn' });
  assert.equal(await queuedPreview.locator('img').getAttribute('src'), followUpImage);
  finishSteer();
  await page.getByText('Both images arrived.', { exact: true }).waitFor();
  await done();
  assert.deepEqual(queuedImages, [steeredImage, followUpImage]);
  assert.deepEqual(await page.locator('#messages .message.user img').evaluateAll(images => images.map(image => image.getAttribute('src'))),
    [steeredImage, followUpImage]);
  await page.evaluate(id => window.yunuspi.sessionAction(id, 'close'), imaging.id);
  await open(first.id);
  check('same-caption queued images survive switching sessions and follow their own delivery events');
  await page.evaluate(id => window.yunuspi.prompt(id, '/desktop-charge'), first.id);
  await page.waitForFunction(() => document.getElementById('usage-caption').textContent.includes('~$0.2510 total'));
  check('detached billing refreshes the live total while the session is idle');
  const firstTranscriptDir = store.transcriptDirectory(first.id);
  const firstFiles = fs.readdirSync(firstTranscriptDir).filter(name => name.endsWith('.jsonl'));
  assert.equal(firstFiles.length, 1, 'the idle fixture owns one transcript');
  const detachedWriter = SessionManager.open(path.join(firstTranscriptDir, firstFiles[0]));
  detachedWriter.appendSummaryUsageReceipt({
    id: 'fixture-external-process', owner: 'fixture', provider: 'desktop-example', model: 'metered-helper',
    status: 'completed', usage: { cost: { total: 0.125, source: 'provider-reported' } },
  });
  await page.waitForFunction(() => document.getElementById('usage-caption').textContent.includes('~$0.3760 total'), undefined, { timeout: 8_000 });
  check('a receipt written outside the worker refreshes the live desktop total');
  await page.locator('#prompt').fill('unsent alpha draft');
  await open(third.id); await send('beta-project-three'); await done();
  await open(first.id); assert.equal(await page.locator('#prompt').inputValue(), 'unsent alpha draft');
  check('multiple projects and per-session drafts survive switching');
  await page.evaluate(id => window.yunuspi.setThinking(id, 'max'), first.id);
  assert.equal(new SessionStore(dataDir).session(first.id).thinkingLevel, 'max');
  check('extended thinking selection persists without changing the selected model');
  await page.locator('#prompt').fill('TOOL read this fixture'); await page.locator('#send').click();
  await page.waitForSelector('.tool-card[data-status="done"]'); await done();
  await page.locator('.tool-card summary').last().click();
  assert.match(await page.locator('.tool-output').last().innerText(), /desktop tool fixture is readable/);
  check('real core tool execution expands in the GUI');
  // A turn of several steps folds into one block once it is done; the answer stays outside it.
  await send('STEPS over the fixture');
  const block = page.locator('.work:not(.bare)').last();
  await page.locator('.work:not(.bare)[data-state="done"]').last().waitFor();
  await done();
  assert.equal(await block.getAttribute('data-state'), 'done');
  assert.equal(await block.getAttribute('data-open'), 'false', 'a finished turn of three steps is folded');
  assert.equal(await block.locator('.work-body').isVisible(), false);
  const headline = await block.locator('.work-head').innerText();
  assert.match(headline, /Worked/); assert.match(headline, /read 1 file/); assert.match(headline, /1 failed on the way/);
  await page.screenshot({ path: path.join(output, 'desktop-work-folded.png') }); report.screenshots.push('desktop-work-folded.png');
  assert.match(await page.locator('#messages > .message.assistant').last().innerText(), /Desktop verified/);
  assert.equal(await block.locator('.message.assistant').count(), 3, 'the narration of each step belongs to the block');
  await block.locator('.work-head').click();
  assert.equal(await block.getAttribute('data-open'), 'true');
  await block.locator('.work-head').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'desktop-work-open.png') }); report.screenshots.push('desktop-work-open.png');
  await block.screenshot({ path: path.join(output, 'desktop-work-timeline.png') }); report.screenshots.push('desktop-work-timeline.png');
  assert.equal(await block.locator('.tool-card').count(), 3);
  assert.equal(await block.locator('.tool-card[data-status="error"]').count(), 1);
  assert.match(await block.locator('.tool-card[data-status="error"] .tool-trouble').innerText(), /missing\.txt|ENOENT|not found|no such file/i, 'a failed step says what failed without being opened');
  assert.match(await block.locator('.tool-card').first().locator('.tool-title').innerText(), /^Read\s+.*sample\.txt/);
  check('a turn of several steps folds into one block that names what was done and what failed');
  // Coming back to a session already in memory draws each message once, and keeps the block as the user left it.
  await open(second.id); await open(first.id);
  assert.equal(await page.locator('#messages .message.user', { hasText: 'STEPS over the fixture' }).count(), 1);
  assert.equal(await page.locator('#messages .tool-card[data-status="error"]').count(), 1);
  assert.equal(await page.locator('.work').last().getAttribute('data-open'), 'true', 'the block stays open after switching sessions');
  check('re-opening a session shows its transcript once');
  const laneViewport = await viewport();
  await resizeViewport(1320, 860);
  await send('LANES over the fixture');
  const laneCard = page.locator('.lane-card[data-multiple]');
  const laneShot = async name => { await page.screenshot({ path: path.join(output, name), animations: 'disabled' }); report.screenshots.push(name); };
  try {
    await laneCard.locator('.lane-row[data-state="error"]').waitFor();
    const rows = laneCard.locator('.lane-row');
    assert.equal(await rows.count(), 3);
    assert.equal(await rows.evaluateAll(nodes => new Set(nodes.map(node => node.dataset.lane)).size), 3);
    for (const [agent, state] of [['helper', 'done'], ['legwork', 'running'], ['advisor', 'error']]) {
      assert.equal(await laneCard.getByRole('group', { name: `${agent}, desktop-fixture, ${state}`, exact: true }).count(), 1);
    }
    assert.match(await rows.nth(0).locator('.lane-state').innerText(), /3 steps.*12 s.*4\.1k tokens.*\$0\.02/);
    assert.match(await rows.nth(1).locator('.lane-state').innerText(), /Reading.*conversation\.mjs/);
    assert.match(await rows.nth(2).locator('.lane-state').innerText(), /Failed:.*missing-config\.json/);
    await laneCard.scrollIntoViewIfNeeded();
    await laneShot('desktop-lanes.png');
    await resizeViewport(560, 640);
    await laneCard.scrollIntoViewIfNeeded();
    assert.ok(await laneCard.evaluate(node => node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth + 1), 'lane card fits at 560 px');
    await laneShot('desktop-lanes-560.png');
  } finally { fs.writeFileSync(lanesRelease, 'released'); }
  await resizeViewport(1320, 860);
  await done();
  const laneWork = page.locator('.work').filter({ has: laneCard });
  if (await laneWork.getAttribute('data-open') === 'false') await laneWork.locator('.work-head').click();
  assert.equal(await page.getByRole('group', { name: 'scout, desktop-fixture, done', exact: true }).count(), 1);
  await page.locator('#workbench-toggle').click();
  await page.locator('#activity-tab').click();
  await page.locator('#activity-list .activity-row > .lane-chip').first().waitFor();
  await laneShot('desktop-lanes-activity.png');
  await page.locator('#workbench-close').click();
  await resizeViewport(...laneViewport);
  check('subagent lanes show distinct colors and accessible live and final states at desktop and narrow widths');
  const commandList = await page.evaluate(id => window.yunuspi.commands(id), first.id);
  assert.ok(commandList.commands.some(command => command.name === 'desktop-confirm'), 'fixture extension command must load');
  const beforeOutline = requests.length;
  await send('/turns');
  await page.waitForSelector('#dialog[open] .dialog-list button');
  assert.match(await page.locator('#dialog-title').innerText(), /Turns ·/);
  const previousTurn = page.locator('#dialog-content button').filter({ hasText: 'STEPS over the fixture' });
  assert.match(await previousTurn.innerText(), /3 tools.*1 failed/);
  await laneShot('desktop-turns.png');
  await resizeViewport(560, 640);
  assert.ok(await previousTurn.evaluate(node => node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth + 1));
  await laneShot('desktop-turns-560.png');
  await previousTurn.click();
  await page.waitForFunction(() => /Turn \d+.*3 tools.*1 failed[\s\S]*STEPS over the fixture[\s\S]*Desktop verified/.test(document.getElementById('messages').innerText));
  await laneShot('desktop-turn-detail.png');
  await resizeViewport(...laneViewport);
  assert.equal(requests.length, beforeOutline, 'browsing the outline must stay local');
  check('turns opens an earlier reply with tool outcomes without a provider request');
  await send('/desktop-confirm');
  await page.waitForSelector('#dialog[open]');
  assert.equal(await page.locator('#dialog-title').innerText(), 'Desktop confirmation', await page.locator('#dialog').innerText());
  await page.locator('#prompt').evaluate(node => { node.value = 'newer draft during confirmation'; node.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.waitForSelector('#dialog:not([open])', { state: 'attached' });
  await page.waitForFunction(() => !document.getElementById('send').disabled);
  assert.equal(await page.locator('#prompt').inputValue(), 'newer draft during confirmation');
  await page.waitForTimeout(350);
  assert.match(new SessionStore(dataDir).session(first.id).draft, /newer draft/);
  check('extension dialogs work and preserve newer preflight drafts');
  await page.evaluate(id => window.yunuspi.prompt(id, '/desktop-timeout'), second.id);
  await open(second.id);
  assert.equal(await page.locator('#dialog').evaluate(node => node.open), false, 'expired background dialog must never reopen');
  await open(first.id);
  check('background dialog deadlines clear queued UI and suspension guards');
  await page.evaluate(id => window.yunuspi.prompt(id, '/desktop-job'), first.id);
  const jobPid = Number(fs.readFileSync(path.join(scratch, 'job.pid'), 'utf8'));
  await open(history.id);
  assert.match(await page.locator('#usage-caption').innerText(), /\$0\.2500 total/);
  await page.locator('#prompt').pressSequentially('/');
  await page.getByRole('option', { name: /\/goal/ }).waitFor();
  await page.locator('#prompt').press('Escape');
  await page.locator('#prompt').pressSequentially('cost', { delay: 55 });
  await page.locator('#prompt').press('Enter');
  await page.waitForFunction(() => document.getElementById('context-content').textContent.includes('$0.2500 total') && !document.getElementById('workbench').hidden);
  assert.ok(!(await page.evaluate(() => window.yunuspi.snapshot())).runtime.some(worker => worker.id === history.id), 'typing /cost must not start an agent while completing the slash command');
  await page.locator('#workbench-close').click();
  await open(first.id);
  manager.appendSummaryUsageReceipt({ id: 'late-desktop-cost', owner: 'fixture', provider: 'desktop-example', model: 'metered-helper',
    status: 'completed', usage: { cost: { total: 0.125, source: 'provider-reported' } } });
  manager.appendMessage({ role: 'user', content: 'Late saved transcript row', timestamp: Date.now() });
  await open(history.id);
  await page.waitForFunction(() => document.getElementById('usage-caption').textContent.includes('$0.3750 total'));
  assert.match(await page.locator('#messages').innerText(), /Late saved transcript row/);
  assert.ok(!(await page.evaluate(() => window.yunuspi.snapshot())).runtime.some(worker => worker.id === history.id));
  await page.waitForSelector('#load-earlier:not([hidden])');
  let gap = await page.locator('#conversation').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
  assert.ok(gap < 3, `initial history bottom gap ${gap}`);
  await page.locator('#conversation').evaluate(node => { node.scrollTop = 0; });
  await page.waitForTimeout(80);
  const anchor = await page.locator('.message').first().getAttribute('data-key');
  const before = (await page.locator(`[data-key="${anchor}"]`).boundingBox()).y;
  await page.locator('#load-earlier').click();
  await page.waitForFunction(() => !document.getElementById('load-earlier').disabled);
  const after = (await page.locator(`[data-key="${anchor}"]`).boundingBox()).y;
  assert.ok(Math.abs(after - before) < 3, `history anchor moved ${after - before}`);
  check('paged long history preserves its visible scroll anchor');
  manager.appendSummaryUsageReceipt({ id: 'later-desktop-cost', owner: 'fixture', provider: 'desktop-example', model: 'metered-helper',
    status: 'completed', usage: { cost: { total: 0.0625, source: 'provider-reported' } } });
  await send('/cost');
  await page.waitForFunction(() => document.getElementById('context-content').textContent.includes('$0.4375 total'));
  assert.ok(!(await page.evaluate(() => window.yunuspi.snapshot())).runtime.some(worker => worker.id === history.id));
  await page.locator('#workbench-close').click();
  check('live cost refresh and passive reopen show the recorded total, including /cost on a dormant session');
  const savedPage = await page.evaluate(id => window.yunuspi.openSession(id), history.id);
  const branch = manager.getBranch();
  manager.branch(branch[130].id);
  manager.appendMessage({ role: 'user', content: 'Current history after starting the runtime', timestamp: Date.now() });
  await page.evaluate(id => window.yunuspi.warm(id), history.id);
  const stalePage = await page.evaluate(({ id, before, revision }) => window.yunuspi.history(id, before, revision),
    { id: history.id, before: savedPage.before, revision: savedPage.revision });
  assert.equal(stalePage.reset, true, 'starting a runtime must not apply its numeric cursor to an old saved branch');
  await page.locator('#load-earlier').click();
  await page.getByText('Current history after starting the runtime', { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('#messages').innerText(), /Late saved transcript row/);
  const livePage = await page.evaluate(id => window.yunuspi.openSession(id), history.id);
  assert.match(livePage.revision, /^worker:/);
  const unchanged = await page.evaluate(({ id, revision }) => window.yunuspi.openSession(id, revision),
    { id: history.id, revision: livePage.revision });
  assert.equal(unchanged.messages, undefined, 'reopen on the same runtime keeps existing pages');
  check('a saved history cursor stays bound to its snapshot when the runtime starts');
  await page.locator('#jump-bottom').click();
  await page.locator('#prompt').fill('A long draft\n'.repeat(35));
  gap = await page.locator('#conversation').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
  assert.ok(gap < 3, `composer resize moved pinned view ${gap}`);
  for (const [width, height] of [[1440, 900], [1000, 720], [560, 420]]) {
    await resizeViewport(width, height);
    const bounds = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth, scrollHeight: document.getElementById('conversation').clientHeight, composer: document.getElementById('composer').getBoundingClientRect().toJSON() }));
    assert.deepEqual([bounds.width, bounds.height], [width, height], 'composer measured at an unexpected viewport size');
    assert.ok(bounds.overflow <= 1, `horizontal document overflow at ${width}`);
    assert.ok(bounds.scrollHeight >= 100, `conversation is too short at ${width}`);
    assert.ok(bounds.composer.bottom <= bounds.height + 1, `composer bottom ${bounds.composer.bottom} is clipped at ${bounds.width}×${bounds.height}`);
    if (width === 560) {
      await page.locator('#workbench-toggle').click();
      assert.equal(await page.locator('#workbench').getAttribute('aria-modal'), 'true');
      for (let index = 0; index < 5; index++) { await page.keyboard.press('Tab'); assert.equal(await page.locator('#workbench').evaluate(node => node.contains(document.activeElement)), true); }
      await page.keyboard.press('Escape'); assert.equal(await page.locator('#main').evaluate(node => node.inert), false);
    }
    await page.screenshot({ path: path.join(output, `desktop-${width}.png`) }); report.screenshots.push(`desktop-${width}.png`);
  }
  check('wide, compact and short windows preserve composer and scrolling');
  await resizeViewport(1320, 850);
  await page.emulateMedia({ colorScheme: scheme || 'dark', reducedMotion: 'reduce' });
  await page.locator('#prompt').fill(''); await page.screenshot({ path: path.join(output, 'desktop-dark.png') }); report.screenshots.push('desktop-dark.png');
  assert.equal(await page.locator('.working-mark i').first().evaluate(node => getComputedStyle(node).animationName), 'none');
  check('dark appearance and reduced motion render correctly');
  await page.evaluate(id => window.yunuspi.sessionAction(id, 'archive'), second.id);
  await page.locator('#archive-view').click();
  await page.locator(`[data-session-id="${second.id}"] .session-select`).click();
  await page.getByRole('button', { name: 'Restore session', exact: true }).click();
  assert.equal(new SessionStore(dataDir).session(second.id).state, 'closed');
  await page.locator('#archive-view').click(); await open(second.id);
  assert.match(await page.locator('#messages').innerText(), /alpha-session-two/);
  check('archive, restore and reopening retain the conversation');
  await page.locator('#prompt').fill('/desktop-b');
  await page.waitForSelector('#command-menu:not([hidden]) .command-option.boost', { timeout: 30_000 });
  assert.match(await page.locator('#command-menu .command-group').first().innerText(), /Standards/);
  assert.equal(await page.locator('#prompt').getAttribute('aria-expanded'), 'true');
  await page.screenshot({ path: path.join(output, 'desktop-command-menu.png') }); report.screenshots.push('desktop-command-menu.png');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#prompt').inputValue(), '/desktop-boost ');
  await page.keyboard.type('/desktop-boost-t');
  await page.waitForSelector('#command-menu:not([hidden]) .command-option.boost');
  assert.match(await page.locator('#command-menu').innerText(), /Joins \/desktop-boost/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#command-menu').isHidden(), true);
  await page.locator('#prompt').fill('/desktop-hidden');
  await page.waitForFunction(() => document.getElementById('command-menu').hidden);
  await page.locator('#prompt').fill('/');
  await page.waitForSelector('#command-menu:not([hidden]) .command-option');
  assert.doesNotMatch(await page.locator('#command-menu').innerText(), /desktop-hidden-shortcut/);
  assert.match(await page.locator('#command-menu .command-group').first().innerText(), /Commands/);
  assert.match(await page.locator('#command-menu .command-option').first().innerText(), /^\/goal\s/);
  await page.screenshot({ path: path.join(output, 'desktop-command-menu-open.png') }); report.screenshots.push('desktop-command-menu-open.png');
  await page.locator('#prompt').fill('');
  check('the slash menu opens on /goal, lists commands before optional standards, completes and chains them, and does not advertise hidden shortcuts');
  const requestsBeforeCommands = requests.length;
  await page.locator('#prompt').fill('/desktop-boost /desktop-boost-two go');
  await page.waitForFunction(() => document.querySelectorAll('#prompt-marks .command-token[data-kind="boost"]').length === 2 && /one goal for your task/.test(document.getElementById('command-lens').textContent));
  await page.locator('#prompt').fill('/desktop-boost /desktop-bost-two /notaboost go');
  await page.waitForFunction(() => document.querySelector('#prompt-marks .command-token[data-kind="near"]') && document.querySelector('#prompt-marks .command-token[data-kind="unknown"]')
    && /Did you mean \/desktop-boost-two/.test(document.getElementById('command-lens').textContent) && /\/notaboost is not a command/.test(document.getElementById('command-lens').textContent));
  await page.screenshot({ path: path.join(output, 'desktop-command-lens.png') }); report.screenshots.push('desktop-command-lens.png');
  await page.locator('#prompt').fill('/desktop-boost /desktop-bost-two go');
  check('the composer marks boosts, near misses and non-commands where they stand and says what Enter will do');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#dialog[open]');
  assert.match(await page.locator('#dialog-title').innerText(), /Did you mean \/desktop-boost-two\?/);
  await page.screenshot({ path: path.join(output, 'desktop-did-you-mean.png') }); report.screenshots.push('desktop-did-you-mean.png');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('messages').innerText.includes('Boost ran with desktop-boost /desktop-boost-two go'), null, { timeout: 30_000 });
  await page.locator('#prompt').fill('/nonsensecommand now');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /is not a command/.test(document.getElementById('toast').textContent));
  assert.equal(await page.locator('#prompt').inputValue(), '/nonsensecommand now', 'the draft stays for editing');
  await page.evaluate(() => { document.getElementById('toast').textContent = ''; });
  // A trailing space keeps the slash menu closed: it also lists installed skills whose description holds "tre", which Enter would pick instead.
  await page.locator('#prompt').fill('/tre ');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /\/tree works in the terminal app only/.test(document.getElementById('toast').textContent));
  assert.equal(await page.locator('#dialog').evaluate(node => node.open), false, 'a terminal-only command is explained, never offered as a correction to send');
  assert.equal(requests.length, requestsBeforeCommands, 'neither the corrected chain nor an unknown or terminal-only command reached the provider');
  await page.locator('#prompt').fill('');
  check('a near-miss command is offered back and Enter sends the correction; an unknown one is never sent');
  await page.evaluate(id => window.yunuspi.projectAction(id, 'archive'), pb.id);
  assert.equal(await page.locator('#session-list').innerText().then(text => text.includes('Beta one')), false);
  assert.equal(new SessionStore(dataDir).project(pb.id).archived, true);
  await page.locator('#archive-view').click();
  await page.getByRole('button', { name: `Restore project ${pb.name}` }).click();
  await page.waitForFunction(() => !document.getElementById('archive-count').textContent);
  await page.locator('#archive-view').click();
  assert.match(await page.locator('#session-list').innerText(), /Beta one/);
  assert.equal(new SessionStore(dataDir).project(pb.id).archived, undefined);
  check('a whole project archives out of the sidebar and restores with its sessions');
  await page.evaluate(id => window.yunuspi.sessionAction(id, 'close'), second.id);
  assert.equal(new SessionStore(dataDir).session(second.id).state, 'closed');
  check('closing a session stops its worker and retains its history');
  const residentBeforeBrowsing = (await page.evaluate(() => window.yunuspi.snapshot())).runtime.length;
  for (let index = 0; index < 7; index++) {
    const session = await page.evaluate(projectId => window.yunuspi.createSession(projectId), pa.id);
    await open(session.id);
  }
  const pooled = await page.evaluate(() => window.yunuspi.snapshot());
  assert.equal(pooled.runtime.length, residentBeforeBrowsing, 'browsing must not start or stop extension runtimes');
  process.kill(jobPid, 0);
  assert.ok(pooled.runtime.some(worker => worker.id === first.id), 'background work owner stays resident');
  await page.locator('#model-button').click();
  await page.waitForSelector('#dialog[open]', { timeout: 1000 });
  assert.ok(await page.locator('#dialog-content .dialog-search, #dialog-content .dialog-loading').count(), 'the model menu shows its search or its loading state');
  await page.waitForSelector('#dialog-content .dialog-list button', { timeout: 60_000 });
  await page.locator('#dialog-content .dialog-search').fill('fixture');
  assert.match(await page.locator('#dialog-content').innerText(), /Local fixture/);
  assert.ok(await page.locator('#dialog-content .model-row .provider-mark').count(), 'every row starts with its provider mark');
  assert.ok(await page.locator('#dialog-content .model-row .route-kind, #dialog-content .model-row .route-fixed').count(), 'each route says what kind it is');
  await page.waitForFunction(() => document.querySelector('#dialog-content .model-facts:not([hidden]) .fact'), null, { timeout: 15_000 }).catch(() => {});
  assert.ok(await page.locator('#dialog-content .model-facts .fact').count(), 'the facts line shows price, context or speed');
  await page.locator('#dialog-content .dialog-search').press('ArrowDown');
  assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('model-pick')), 'ArrowDown moves from the search to the first row');
  await page.screenshot({ path: path.join(output, 'desktop-model-picker.png') }); report.screenshots.push('desktop-model-picker.png');
  // An installed program whose server is down gets one line above the list; Start says so when it cannot start it.
  {
    const notice = page.locator('#dialog-content .catalog-note');
    await notice.waitFor({ timeout: 30_000 });
    assert.match(await notice.innerText(), /^LM Studio is not running\.$/);
    assert.equal(await page.locator('#dialog-content .catalog-note').count(), 1, 'Ollama is not installed, so it gets no line');
    await page.screenshot({ path: path.join(output, 'desktop-model-picker-start.png') }); report.screenshots.push('desktop-model-picker-start.png');
    await page.getByRole('button', { name: 'Start LM Studio' }).click();
    await page.waitForFunction(() => document.querySelector('#dialog-content .catalog-note')?.dataset.tone === 'warn', null, { timeout: 30_000 });
    assert.match(await notice.innerText(), /Run lms server start in a terminal/);
  }
  // The footer adds a local server or endpoint: the form takes the dialog, and Back returns to the list.
  {
    await page.getByRole('button', { name: 'Add a local server or endpoint' }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'local-kind', 'the cursor moves into the form');
    assert.equal(await page.locator('#dialog-title').innerText(), 'Add a local server or endpoint');
    await page.locator('#local-kind').selectOption('anthropic');
    assert.equal(await page.locator('#local-address').getAttribute('placeholder'), 'https://api.example.com/anthropic');
    assert.equal(await page.locator('#local-model-ids').getAttribute('placeholder'), 'Optional, comma separated');
    await page.locator('#local-model-ids').fill('claude-sonnet, claude-haiku');
    await page.screenshot({ path: path.join(output, 'desktop-model-picker-add.png') }); report.screenshots.push('desktop-model-picker-add.png');
    await page.locator('#local-kind').selectOption('ollama');
    assert.equal(await page.locator('#local-model-ids').isVisible(), false, 'only the compatible kinds take model ids');
    await page.getByRole('button', { name: 'Back to models' }).click();
    assert.equal(await page.locator('#dialog-title').innerText(), 'Choose a model');
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('dialog-search')), true, 'Back puts the cursor in the search');
    assert.ok(await page.locator('#dialog-content .model-row').count(), 'the list is back');
  }
  await page.locator('#dialog-close').click();
  check('the model menu opens at once on a session whose runtime is still starting, and adds a local server from its footer');
  await page.locator('#model-button').click();
  await page.waitForSelector('#dialog-content .dialog-search', { timeout: 60_000 });
  await page.locator('#dialog-content .dialog-search').fill('qwen3.8-flash');
  const qwen = page.locator('#dialog-content .model-row').filter({ hasText: 'qwen/qwen3.8-flash' });
  await qwen.locator('.route-upstream-toggle').click();
  for (const [slug, name] of [['fixture-one', 'Fixture One'], ['fixture-two', 'Fixture Two']]) {
    const row = qwen.locator(`.route-upstream-row[data-slug="${slug}"]`);
    await row.waitFor();
    assert.match(await row.innerText(), new RegExp(name));
    assert.match(await row.innerText(), /\$/);
  }
  await page.screenshot({ path: path.join(output, 'desktop-model-upstreams.png') }); report.screenshots.push('desktop-model-upstreams.png');
  await qwen.locator('.route-upstream-row[data-slug="fixture-one"]').click();
  await page.waitForFunction(() => document.querySelector('.route-upstream-row[data-slug="fixture-one"]')?.getAttribute('aria-pressed') === 'true');
  assert.match(await qwen.locator('.route-upstream-toggle').innerText(), /fixture-one/);
  await qwen.locator('.route-upstream-row[data-slug=""]').click();
  await page.waitForFunction(() => document.querySelector('.route-upstream-row[data-slug=""]')?.getAttribute('aria-pressed') === 'true');
  await page.locator('#dialog-content .dialog-search').fill('desktop-fixture');
  await page.locator('#dialog-content .model-row').filter({ hasText: 'desktop-fixture' }).locator('.model-pick').click();
  await page.waitForSelector('#dialog[open]', { state: 'hidden' });
  check('OpenRouter upstream names and prices are shown and the selected upstream is saved');
  await open(first.id); assert.match(await page.locator('#messages').innerText(), /TOOL read this fixture/);
  check('many histories browse without starting or stopping workers');
  // Menus and the drawer no other step opens; each one is captured so the design passes can look at it.
  await page.locator('#thinking-button').click();
  await page.waitForSelector('#dialog[open] #dialog-content .dialog-list button', { timeout: 60_000 });
  assert.ok(await page.locator('#dialog-content button[aria-current="true"]').count() <= 1, 'the thinking menu marks at most the level in use');
  await page.screenshot({ path: path.join(output, 'desktop-dialog-thinking.png') }); report.screenshots.push('desktop-dialog-thinking.png');
  await page.locator('#dialog-close').click();
  await page.locator('#session-menu').click();
  await page.waitForSelector('#dialog[open] #dialog-content .dialog-list button');
  await page.screenshot({ path: path.join(output, 'desktop-dialog-session.png') }); report.screenshots.push('desktop-dialog-session.png');
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.waitForSelector('#dialog[open] #dialog-content input');
  await page.screenshot({ path: path.join(output, 'desktop-dialog-rename.png') }); report.screenshots.push('desktop-dialog-rename.png');
  await page.locator('#dialog-close').click();
  await page.locator('#workbench-toggle').click();
  await page.locator('#workbench').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(output, 'desktop-workbench-activity.png') }); report.screenshots.push('desktop-workbench-activity.png');
  await page.locator('#context-tab').click();
  await page.screenshot({ path: path.join(output, 'desktop-workbench-context.png') }); report.screenshots.push('desktop-workbench-context.png');
  await page.locator('#workbench-close').click();
  check('the thinking menu, the session menu, the rename dialog and the workbench open and close');
  // Architecture is a modal view: browsing it must not change the session or draft.
  await page.locator('#prompt').fill('Architecture draft stays here');
  const archBefore = await page.evaluate(async () => ({ activeId: (await window.yunuspi.snapshot()).activeId, draft: document.getElementById('prompt').value, transcript: document.getElementById('messages').innerText }));
  const archShot = async name => { await page.screenshot({ path: path.join(output, name), animations: 'disabled' }); report.screenshots.push(name); };
  await page.locator('#architecture-open').click();
  await page.locator('#architecture[open]').waitFor();
  await page.locator('[data-arch-tab="pie"]').click();
  await archShot('arch-pie.png');
  await page.locator('[data-stage="gates"]').click(); await archShot('arch-gates.png');
  await page.locator('[data-lens="memory"]').click(); await archShot('arch-memory.png');
  await page.locator('[data-ext="advisor"]').first().click(); await archShot('arch-advisor.png');
  await page.locator('[data-arch-tab="ask"]').click();
  for (let i = 0; i < 3; i++) await page.locator('#arch-next').click();
  await archShot('arch-ask-4.png');
  for (let i = 0; i < 4; i++) await page.locator('#arch-next').click();
  await archShot('arch-ask-8.png');
  await page.locator('[data-arch-tab="layers"]').click(); await archShot('arch-layers.png');
  await page.locator('[data-layer="core"]').focus(); await page.keyboard.press('Enter');
  assert.equal(await page.locator('[data-layer="core"]').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#arch-panel').innerText(), /core-rs\/yp-agent\/src\/run\.rs/);
  await page.locator('[data-layer="host"]').click(); await archShot('arch-layers-host.png');
  await page.locator('[data-arch-tab="pie"]').click(); await page.locator('.arch-layers').waitFor({ state: 'hidden' });
  await page.locator('[data-arch-tab="where"]').click(); await archShot('arch-where.png');
  {
    // The map's flowing dashes run while the window is shown and stop while it is hidden.
    const flow = () => page.locator('.arch-flow:visible').first().evaluate(node => getComputedStyle(node).animationPlayState);
    await page.locator('.arch-flow:visible').first().waitFor({ timeout: 5000 });
    await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
    await page.waitForFunction(() => !document.documentElement.classList.contains('is-paused'), undefined, { timeout: 5000 });
    assert.equal(await flow(), 'running');
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal(await flow(), 'paused', 'the architecture flow pauses with a hidden window');
    await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForFunction(() => !document.documentElement.classList.contains('is-paused'), undefined, { timeout: 5000 });
    assert.equal(await flow(), 'running', 'and runs again when the window returns');
  }
  await page.locator('[data-platform="windows"]').click(); await archShot('arch-windows.png');
  await resizeViewport(560, 420);
  await page.locator('[data-arch-tab="pie"]').click(); await archShot('arch-pie-560.png');
  await page.locator('[data-arch-tab="layers"]').click(); await archShot('arch-layers-560.png');
  await page.locator('[data-arch-tab="where"]').click(); await archShot('arch-where-560.png');
  await resizeViewport(1320, 850);
  await page.keyboard.press('Escape');
  await page.locator('#architecture[open]').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'architecture-open');
  assert.deepEqual(await page.evaluate(async () => ({ activeId: (await window.yunuspi.snapshot()).activeId, draft: document.getElementById('prompt').value, transcript: document.getElementById('messages').innerText })), archBefore);
  const archRequests = requests.length;
  await send('/architecture'); await page.locator('#architecture[open]').waitFor();
  assert.equal(requests.length, archRequests, '/architecture must not send a prompt');
  assert.equal(await page.locator('#messages').innerText(), archBefore.transcript);
  await page.keyboard.press('Escape'); await page.locator('#architecture[open]').waitFor({ state: 'hidden' });
  check('architecture entry points preserve the session and the command stays local');
  // The harness writes a goal as a user message; the transcript draws it as a card and a continuing row.
  await send('[goal-tracked g7a1] Goal: Ship the new dock\n\nAcceptance criteria (tracked):\n- The dock opens on the welcome\n- The context pie fills as the turn runs\n');
  await done();
  await send('[goal g7a1, continuation 2/20] The goal is not finished: 1 criteria still open.');
  await done();
  await page.locator('#messages .goal-card').last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'desktop-goal-card.png') }); report.screenshots.push('desktop-goal-card.png');
  check('a goal kickoff and a continuation are drawn as a card and a row');
  await send('/desktop-notify');
  await page.waitForFunction(() => document.querySelector('#messages .message.notice[data-tone="warning"]')?.textContent.includes('Long notice.'));
  const covered = await page.evaluate(() => ['model-button', 'thinking-button', 'prompt', 'attach'].filter(id => {
    const rect = document.getElementById(id).getBoundingClientRect();
    return document.querySelector('#messages .message.notice')?.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }));
  assert.deepEqual(covered, [], 'a notice must not cover composer controls');
  assert.equal(await page.locator('#toast').evaluate(node => node.hidden || !node.textContent.includes('Long notice')), true, 'extension notices stay in the transcript instead of a fading toast');
  check('extension notices stay readable in the transcript, clear of the composer');
  check('background jobs survive opening more histories');
  await page.locator('#settings').click();
  await page.locator('#provider-id').focus(); await page.keyboard.press('Tab');
  assert.equal(await page.locator('#provider-key').evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Escape'); assert.equal(await page.locator('#dialog').evaluate(node => node.open), false);
  check('dialog keyboard focus and Escape close work');
  // Team models: each choice is written at once through the harness settings owner,
  // and comes back selected when Settings is opened again.
  const ready = () => page.waitForFunction(() => { const picker = document.getElementById('team-legwork'); return picker && !picker.disabled; }, { timeout: 60_000 });
  await page.locator('#settings').click(); await page.locator('#settings-tab-team').click(); await ready();
  await page.locator('#team-helper').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'desktop-settings-team.png') }); report.screenshots.push('desktop-settings-team.png');
  // Smart controls: the five learning controllers list with their switches and modes.
  await page.locator('#settings-tab-ml').click();
  await page.waitForFunction(() => document.querySelectorAll('#settings-pane-ml select').length >= 5, null, { timeout: 15000 });
  await page.screenshot({ path: path.join(output, 'desktop-settings-ml.png') }); report.screenshots.push('desktop-settings-ml.png');
  check('Settings shows the five smart controls with a mode each');
  await page.locator('#settings-tab-team').click(); await ready();
  // The two non-model controls look like the pickers: same height, fill and border, and nothing is cut off at the bottom.
  const teamControls = () => page.evaluate(() => {
    const dialog = document.getElementById('dialog'), frame = dialog.getBoundingClientRect();
    return {
      overflow: dialog.scrollWidth - dialog.clientWidth,
      controls: ['team-helper', 'team-legwork', 'team-paidVendors', 'team-subscriptionPoints'].map(id => {
        const node = document.getElementById(id), style = getComputedStyle(node), box = node.getBoundingClientRect();
        return { id, height: Math.round(box.height), background: style.backgroundColor, border: style.borderTopWidth, radius: style.borderTopLeftRadius, inside: box.left >= frame.left - 1 && box.right <= frame.right + 1 };
      })
    };
  });
  const matching = async label => {
    const { overflow, controls } = await teamControls();
    const [picker, ...others] = controls;
    for (const control of others) assert.deepEqual({ ...control, id: picker.id }, picker, `${control.id} matches the other Team controls at ${label}`);
    for (const control of controls) assert.equal(control.inside, true, `${control.id} fits inside the dialog at ${label}`);
    assert.ok(overflow <= 1, `the Team controls do not widen the dialog at ${label} (${overflow}px)`);
  };
  await page.locator('#team-subscriptionPoints').scrollIntoViewIfNeeded();
  await matching('desktop width');
  await page.screenshot({ path: path.join(output, 'desktop-settings-team-bottom.png') }); report.screenshots.push('desktop-settings-team-bottom.png');
  await page.locator('#team-helper').scrollIntoViewIfNeeded();
  await page.locator('#team-helper').focus(); await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'team-legwork');
  const focusRing = await page.locator('#team-legwork').evaluate(node => { const style = getComputedStyle(node); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });
  assert.equal(focusRing.style, 'solid', 'a focused model picker shows the dialog focus ring');
  assert.ok(focusRing.width >= 1.5, `the focus ring is drawn (${focusRing.width}px)`);
  await page.screenshot({ path: path.join(output, 'desktop-settings-team-focus.png') }); report.screenshots.push('desktop-settings-team-focus.png');
  // The pickers answer the keyboard on their own: Enter opens one on its search box, every typed word
  // must match, and Enter on the search picks the first match and saves it.
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.closest('.team-panel') !== null), true, 'opening a picker puts the cursor in its search box');
  // With an empty query the picker lists every model, or names how many are left; it never stops
  // at a silent cut. The Team list is a session runtime's own catalog, so each row carries a name.
  const teamList = page.locator('#team-legwork + .team-hint + .team-panel .dialog-list');
  const teamShown = await teamList.locator(':scope > button').count();
  const teamHint = await teamList.locator('p.empty-hint').allInnerTexts();
  assert.ok(teamShown >= 1, 'an empty query lists models');
  for (const hint of teamHint) assert.match(hint, /^\d+ more: type to narrow$|^No model matches\.$/, `an unexpected end line: ${hint}`);
  await page.keyboard.type('fixture');
  assert.match(await teamList.innerText(), /Local fixture/, 'the Team picker shows the model name');
  assert.match(await teamList.innerText(), /desktop-example · desktop-fixture/, 'and the provider · id beneath it');
  await page.locator('#team-legwork + .team-hint + .team-panel .dialog-search').fill('');
  await page.keyboard.type('fixture desktop');
  assert.equal(await page.locator('#team-legwork + .team-hint + .team-panel .dialog-list button').count(), 1, 'a search of two words keeps the one model that has both');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('team-legwork').hasAttribute('aria-busy'));
  assert.match(await page.locator('#team-legwork').innerText(), /desktop-example · desktop-fixture$/, 'Enter on the search picks the model and saves it');
  const teamWindow = await viewport();
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(360, 320));
  await resizeViewport(400, 700);
  const fit = await page.evaluate(() => {
    const content = document.getElementById('dialog-content').getBoundingClientRect();
    document.getElementById('team-helper').click();
    const outside = [...document.querySelectorAll('.team-section .team-picker, .team-section .team-panel:not([hidden])')].filter(node => {
      const box = node.getBoundingClientRect(); return box.left < content.left - 1 || box.right > content.right + 1;
    });
    return { width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth, outside: outside.length };
  });
  assert.ok(fit.overflow <= 1 && fit.outside === 0, `the Team section fits a ${fit.width}px window without sideways scrolling`);
  await page.screenshot({ path: path.join(output, 'desktop-settings-team-narrow.png') }); report.screenshots.push('desktop-settings-team-narrow.png');
  await page.locator('#team-subscriptionPoints').scrollIntoViewIfNeeded();
  await matching('400 px');
  await page.screenshot({ path: path.join(output, 'desktop-settings-team-narrow-bottom.png') }); report.screenshots.push('desktop-settings-team-narrow-bottom.png');
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(560, 420));
  await resizeViewport(...teamWindow);
  // Escape inside an open picker closes only the picker; the next one closes the dialog.
  assert.equal(await page.locator('#team-helper').getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#team-helper').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#dialog').evaluate(node => node.open), true, 'Escape in a picker leaves Settings open');
  await page.keyboard.press('Escape'); assert.equal(await page.locator('#dialog').evaluate(node => node.open), false);
  await page.locator('#settings').click(); await page.locator('#settings-tab-team').click(); await ready();
  assert.match(await page.locator('#team-legwork').innerText(), /desktop-example · desktop-fixture$/, 'the saved model stays chosen after reopening Settings');
  await page.locator('#settings-tab-models').click();
  await page.waitForFunction(() => { const list = document.querySelector('#settings-pane-models .saved-routes'); return list && list.textContent.trim() && !/^Loading…$/.test(list.textContent.trim()); });
  await page.screenshot({ path: path.join(output, 'desktop-settings-models.png') }); report.screenshots.push('desktop-settings-models.png');
  await page.keyboard.press('Escape');
  const teamFile = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.equal(teamFile.team.legwork, 'desktop-example/desktop-fixture');
  assert.equal(teamFile.defaultProvider, 'desktop-example', 'writing a team role keeps the rest of the settings file');
  assert.equal(teamFile.retry.enabled, false);
  check('Team choices save at once, fit a narrow window and come back selected after reopening Settings');
  // Refresh catalogs, in Team and in the model menu. This run is offline (PI_OFFLINE), so the harness must say so beside the
  // button, in the warning tone, and leave the button usable; the fetching itself is covered by tests/desktop-catalog-refresh.test.mjs.
  for (const [opener, scope, shot] of [
    [async () => { await page.locator('#settings').click(); await page.locator('#settings-tab-team').click(); await ready(); }, '#settings-pane-team', 'desktop-settings-team-refresh.png'],
    [async () => { await page.locator('#model-button').click(); await page.waitForSelector('#dialog-content .catalog-refresh-button', { timeout: 60_000 }); }, '#dialog-content', 'desktop-model-picker-refresh.png'],
  ]) {
    await opener();
    const refreshButton = page.locator(`${scope} .catalog-refresh-button`), refreshStatus = page.locator(`${scope} .catalog-refresh-status`);
    await refreshButton.click();
    await refreshStatus.filter({ hasText: /PI_OFFLINE/ }).waitFor({ timeout: 90_000 });
    assert.equal(await refreshStatus.getAttribute('data-tone'), 'warn');
    assert.equal(await refreshButton.isEnabled(), true, 'the button works again after a refused refresh');
    assert.match(await refreshButton.innerText(), /^Refresh catalogs$/);
    await page.screenshot({ path: path.join(output, shot) }); report.screenshots.push(shot);
    await page.keyboard.press('Escape'); assert.equal(await page.locator('#dialog').evaluate(node => node.open), false);
  }
  check('Refresh catalogs in Team and in the model menu names offline mode instead of pretending to refresh');
  // Local models: the tab asks only when it is opened. A server added through the form is saved with no key in
  // settings.json, lists its models with the small one marked, and Remove takes it away again.
  {
    const modelServer = http.createServer((request, response) => {
      const found = request.url === '/v1/models';
      response.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
      response.end(found ? JSON.stringify({ data: [{ id: 'fixture-large', max_model_len: 65536 }, { id: 'fixture-small', max_model_len: 4096 }] }) : '{}');
    });
    await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve));
    const serverAddress = `http://127.0.0.1:${modelServer.address().port}/v1`;
    const pane = page.locator('#settings-pane-local');
    const settled = () => page.waitForFunction(() => ![...document.querySelectorAll('#settings-pane-local .local-row .local-state')].some(node => node.textContent === 'Checking…'), { timeout: 30_000 });
    const narrowShot = async name => {
      const wide = await viewport();
      await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(360, 320));
      await resizeViewport(400, 700);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(overflow <= 1, 'Local models fits a 400px window without sideways scrolling');
      await page.screenshot({ path: `/tmp/localmodels-${name}-narrow.png` });
      await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(560, 420));
      await resizeViewport(...wide);
    };
    try {
      // A Team picker ends with the way to add a server: it opens the Local models tab with the cursor in the form.
      await page.locator('#settings').click(); await page.locator('#settings-tab-team').click(); await ready();
      await page.locator('#team-helper').click();
      await page.locator('.team-panel:not([hidden]) .catalog-action').waitFor();
      await page.screenshot({ path: path.join(output, 'desktop-settings-team-picker.png') }); report.screenshots.push('desktop-settings-team-picker.png');
      await page.locator('.team-panel:not([hidden]) .catalog-action').click();
      assert.equal(await page.locator('#settings-tab-local').getAttribute('aria-selected'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'local-kind');
      await page.keyboard.press('Escape'); assert.equal(await page.locator('#dialog').evaluate(node => node.open), false);
      await page.locator('#settings').click(); await page.locator('#settings-tab-local').click();
      await pane.locator('.local-row').first().waitFor(); await settled();
      assert.equal(await pane.locator('.local-row').count(), 2, 'LM Studio and Ollama on this computer are listed');
      assert.equal(await page.locator('#local-detect').isChecked(), true);
      // Each detected program says whether it is installed; a stopped one can be started, and a refusal says what to run by hand.
      const lmRow = pane.locator('.local-row').filter({ hasText: 'LM Studio' }), ollamaRow = pane.locator('.local-row').filter({ hasText: 'Ollama' });
      assert.equal(await lmRow.locator('.local-state').first().innerText(), 'Installed, not running · 3 models on disk');
      assert.equal(await ollamaRow.locator('.local-state').first().innerText(), 'Not installed');
      assert.equal(await ollamaRow.getByRole('button', { name: /^Start/ }).count(), 0, 'a program that is not installed has no Start');
      await page.screenshot({ path: path.join(output, 'desktop-settings-local.png') }); report.screenshots.push('desktop-settings-local.png');
      await lmRow.getByRole('button', { name: 'Start LM Studio' }).click();
      await lmRow.locator('.local-state[data-tone="warn"]').waitFor({ timeout: 30_000 });
      assert.match(await lmRow.locator('.local-state[data-tone="warn"]').innerText(), /Run lms server start in a terminal/);
      await page.screenshot({ path: path.join(output, 'desktop-settings-local-start.png') }); report.screenshots.push('desktop-settings-local-start.png');
      await page.locator('#local-kind').selectOption('anthropic');
      assert.equal(await page.locator('#local-model-ids').isVisible(), true);
      await page.locator('#local-address').fill('https://api.example.com/anthropic'); await page.locator('#local-model-ids').fill('claude-sonnet, claude-haiku');
      await page.locator('#local-kind').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(output, 'desktop-settings-local-form.png') }); report.screenshots.push('desktop-settings-local-form.png');
      await page.locator('#local-address').fill(''); await page.locator('#local-model-ids').fill('');
      await page.screenshot({ path: '/tmp/localmodels-empty.png' }); await narrowShot('empty');
      await page.locator('#local-kind').selectOption('openai');
      assert.equal(await page.locator('#local-address').getAttribute('placeholder'), 'http://127.0.0.1:8000/v1', 'the address hint follows the kind');
      await page.locator('#local-address').fill(serverAddress);
      await page.locator('#local-name').fill('Fixture server');
      await page.locator('#local-api-key').fill('sk-e2e-local');
      await pane.getByRole('button', { name: 'Test', exact: true }).click();
      await pane.locator('.local-form .local-models li').first().waitFor();
      assert.equal(await pane.locator('.local-form .local-models li').count(), 2);
      assert.equal(await pane.locator('.local-form .local-flag').count(), 1, 'only the 4K model is marked too small');
      assert.equal(fs.existsSync(path.join(agentDir, 'auth.json')) && fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8').includes('sk-e2e-local'), false, 'Test stores no key');
      await page.locator('#local-name').scrollIntoViewIfNeeded();
      await page.screenshot({ path: '/tmp/localmodels-test.png' }); await narrowShot('test');
      await pane.getByRole('button', { name: 'Add server', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('#settings-pane-local .local-row').length === 3 || /could not|cannot|Choose|too long|already|Up to/i.test(document.querySelector('#settings-pane-local .local-form > .local-state')?.textContent ?? ''), { timeout: 30_000 });
      assert.equal(await pane.locator('.local-row').count(), 3, `Add reported: ${await pane.locator('.local-form > .local-state').innerText()}`); await settled();
      const added = pane.locator('.local-row').filter({ hasText: 'Fixture server' });
      assert.match(await added.locator('.local-state').innerText(), /^2 models$/);
      await added.getByRole('button', { name: 'Models', exact: true }).click();
      assert.equal(await added.locator('.local-flag').innerText(), 'Too small for YunusPi');
      const written = fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8');
      assert.equal(JSON.parse(written).localModels.servers[0].baseUrl, serverAddress);
      assert.equal(written.includes('sk-e2e-local'), false, 'the key never reaches settings.json');
      assert.equal(fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8').includes('sk-e2e-local'), true, 'the key is stored with the provider keys');
      await added.scrollIntoViewIfNeeded(); await page.screenshot({ path: '/tmp/localmodels-server.png' }); await narrowShot('server');
      await page.locator('#local-detect').focus(); await page.keyboard.press('Space');
      await page.waitForFunction(() => document.querySelectorAll('#settings-pane-local .local-row').length === 1, { timeout: 30_000 });
      assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8')).localModels.autoDetect, false, 'the switch saves at once');
      await page.locator('#local-detect').focus(); await page.keyboard.press('Space');
      await page.waitForFunction(() => document.querySelectorAll('#settings-pane-local .local-row').length === 3, { timeout: 30_000 });
      await pane.locator('.local-row').filter({ hasText: 'Fixture server' }).getByRole('button', { name: /^Remove/ }).click();
      await page.waitForFunction(() => document.querySelectorAll('#settings-pane-local .local-row').length === 2, { timeout: 30_000 });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8')).localModels.servers, []);
    } finally { await new Promise(resolve => modelServer.close(resolve)); }
    await page.keyboard.press('Escape'); assert.equal(await page.locator('#dialog').evaluate(node => node.open), false);
    check('Local models lists the detected servers, tests and adds a server without a key in settings.json, marks a small model, and removes it again');
  }
  await electron.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.evaluate(id => window.yunuspi.sessionAction(id, 'delete'), second.id);
  assert.ok(!new SessionStore(dataDir).data.sessions.some(session => session.id === second.id));
  assert.ok(new SessionStore(dataDir).data.sessions.some(session => session.id === first.id));
  check('confirmed deletion removes only the selected session');
  const prefs = await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences());
  assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false); assert.equal(prefs.sandbox, true);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  assert.deepEqual(errors, []);
  report.memoryKiB = await electron.evaluate(({ app }) => app.getAppMetrics().reduce((total, process) => total + process.memory.workingSetSize, 0));
  check('sandboxed renderer has no Node access and no page errors');
  await open(first.id); await page.locator('#prompt').fill('final unsent draft before shutdown');
  const executable = await electron.evaluate(() => process.execPath);
  const secondLaunch = prompt => new Promise((resolve, reject) => {
    // Only the automation harness disables Chromium's OS sandbox, matching
    // Playwright's primary launch. The product launcher never sets this flag.
    const child = spawn(executable, ['--no-sandbox', path.join(repo, 'desktop/main.mjs')], { env: { ...env, YUNUSPI_OPEN_PROJECT: beta, YUNUSPI_INITIAL_PROMPT: prompt }, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); reject(Error('Secondary launch did not hand off.')); }, 10_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(Error(`Secondary launch exited ${code}`)); });
  });
  const countBefore = new SessionStore(dataDir).data.sessions.length;
  await secondLaunch('Forwarded project draft');
  await page.waitForFunction(() => document.getElementById('prompt').value === 'Forwarded project draft');
  assert.equal(new SessionStore(dataDir).session(first.id).draft, 'final unsent draft before shutdown');
  assert.equal(new SessionStore(dataDir).data.sessions.length, countBefore + 1);
  await secondLaunch('');
  assert.equal(new SessionStore(dataDir).data.sessions.length, countBefore + 1);
  check('secondary launches forward project drafts without replacing the existing session');
  const recoverySession = await page.evaluate(projectId => window.yunuspi.createSession(projectId), pa.id);
  await open(recoverySession.id);
  await send('Hold the queue recovery fixture');
  await page.getByText('Holding this fixture turn open.', { exact: true }).waitFor();
  await finder.fill('is:working');
  await page.waitForSelector(`#session-list [data-session-id="${recoverySession.id}"]`);
  await screenshotWithState(path.join(output, 'desktop-session-search.png')); report.screenshots.push('desktop-session-search.png');
  await finder.press('Escape');
  assert.equal(await finder.inputValue(), '');
  await finder.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt');
  assert.equal(await page.locator('#stop').isVisible(), true);
  check('Escape leaves session search without cancelling a running turn');
  await page.evaluate(({ id, image }) => window.yunuspi.prompt(id, '', [image], 'followUp'), { id: recoverySession.id, image: recoveryImage });
  await page.evaluate(id => window.yunuspi.prompt(id, 'A separate queued message', [], 'followUp'), recoverySession.id);
  await page.locator('#prompt').fill('Independent unsent draft');
  await page.evaluate(id => window.yunuspi.sessionAction(id, 'close'), recoverySession.id);
  assert.equal(recoveredImageRequests, 0, 'close never automatically submits recovered images');
  // Release all workers through the real shutdown path, then verify saved state.
  const snapshot = await page.evaluate(() => window.yunuspi.snapshot());
  for (const runtime of snapshot.runtime) await page.evaluate(id => window.yunuspi.sessionAction(id, 'close'), runtime.id);
  await electron.close(); electron = null;
  const persisted = new SessionStore(dataDir); assert.equal(persisted.session(first.id).draft, 'final unsent draft before shutdown');
  check('worker shutdown and saved drafts survive desktop exit');
  electron = await _electron.launch({ args: [path.join(repo, 'desktop/main.mjs')], env, timeout: 30_000 });
  page = await electron.firstWindow();
  await open(recoverySession.id);
  assert.equal(await page.locator('#prompt').inputValue(), 'Independent unsent draft');
  const recovered = page.getByRole('button', { name: 'Recovered messages (2)' });
  await recovered.press('Enter');
  await page.getByRole('button', { name: '1 image', exact: true }).press('Enter');
  try {
    assert.match(await page.locator('#dialog-content img').getAttribute('src'), /^data:image\/png;base64,/);
  } catch (error) {
    await page.screenshot({ path: path.join(output, 'desktop-fail-696.png') });
    console.log('Failure dialog text:', await page.locator('#dialog-content').innerText());
    throw error;
  }
  {
    // Opening a recovered session and previewing its image only read from disk; a worker here means something started one.
    const { runtime } = await page.evaluate(() => window.yunuspi.snapshot());
    assert.ok(!runtime.some(worker => worker.id === recoverySession.id), `a worker started before the send: ${JSON.stringify(runtime)}`);
  }
  await page.getByRole('button', { name: 'Send recovered message' }).press('Enter');
  await page.getByRole('button', { name: 'Recovered messages (1)' }).waitFor();
  await page.waitForFunction(() => document.getElementById('stop').hidden);
  assert.equal(recoveredImageRequests, 1);
  assert.equal(await page.locator('#prompt').inputValue(), 'Independent unsent draft');
  check('queued image-only messages survive close and restart and are delivered once after review');

  const crashed = await page.evaluate(projectId => window.yunuspi.createSession(projectId), pa.id);
  await open(crashed.id);
  fs.writeFileSync(crashToolPid + '.arm', crashed.id);
  await send('TOOL crash recovery fixture');
  await strictAssert.doesNotReject(async () => {
    for (let count = 0; count < 200; count++) {
      if (fs.existsSync(crashToolPid)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('The crash fixture did not reach the tool hook.');
  });
  await page.evaluate(id => window.yunuspi.prompt(id, 'Keep this queued message', [], 'followUp'), crashed.id);
  await page.locator('#prompt').fill('Keep this independent draft');
  const workerPid = Number(fs.readFileSync(crashToolPid, 'utf8'));
  strictAssert.equal(fs.readlinkSync(`/proc/${workerPid}/cwd`), alpha);
  process.kill(workerPid, 'SIGKILL');
  await page.locator('#turn-text', { hasText: 'Interrupted' }).waitFor();
  await page.locator('#session-error').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#continue-turn').isVisible(), true, 'the worker failure and the interrupted turn are both visible');
  await page.getByRole('button', { name: 'Recovered messages (1)' }).waitFor();
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep this independent draft');
  const recoveryScreenshot = path.join(output, 'desktop-interrupted-turn.png');
  if (scheme) await page.emulateMedia({ colorScheme: scheme });
  await page.locator('.composer-zone').screenshot({ path: recoveryScreenshot });
  report.screenshots.push(recoveryScreenshot);
  await page.locator('#review-recovered').click();
  await page.getByRole('button', { name: 'Keep this queued message' }).waitFor();
  await page.screenshot({ path: path.join(output, 'desktop-recovered-input.png') }); report.screenshots.push('desktop-recovered-input.png');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Continue turn' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('#messages .message.assistant')].some(node => node.textContent.includes('Continue the interrupted turn.')));
  assert.ok(continuedHistory, 'the fixture provider received the continuation request');
  assert.ok(continuedHistory.some(message => message.role === 'user' && providerText(message).includes('TOOL crash recovery fixture')), 'the provider received the original user message');
  assert.ok(continuedHistory.some(message => message.role === 'tool' && message.tool_call_id === 'desktop-read' && providerText(message).includes('outcome is unknown')), 'the provider received an unknown result for the interrupted tool');
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep this independent draft');
  check('SIGKILL during a tool keeps history, queue and draft, then continues with a valid tool pair');
  await page.waitForFunction(() => document.getElementById('stop').hidden);
  await page.evaluate(id => window.yunuspi.prompt(id, '/desktop-worker-pid'), crashed.id);
  const idleDeadline = Date.now() + 10_000;
  while (!fs.existsSync(idleWorkerPid) && Date.now() < idleDeadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(fs.existsSync(idleWorkerPid), 'the fixture worker reported its process id');
  const idlePid = Number(fs.readFileSync(idleWorkerPid, 'utf8'));
  assert.equal(fs.readlinkSync(`/proc/${idlePid}/cwd`), alpha);
  process.kill(idlePid, 'SIGKILL');
  await page.locator('#session-error').waitFor({ state: 'visible' });
  const errorBox = await page.locator('#session-error').boundingBox();
  const composerBox = await page.locator('.composer-zone').boundingBox();
  const left = Math.min(errorBox.x, composerBox.x), top = Math.min(errorBox.y, composerBox.y);
  await page.screenshot({ path: path.join(output, 'desktop-session-error.png'), animations: 'disabled', clip: { x: left, y: top, width: Math.max(errorBox.x + errorBox.width, composerBox.x + composerBox.width) - left, height: Math.max(errorBox.y + errorBox.height, composerBox.y + composerBox.height) - top } }); report.screenshots.push('desktop-session-error.png');
  await page.locator('#retry-session').click();
  await page.waitForFunction(() => document.getElementById('session-error').hidden && !document.getElementById('prompt').disabled, undefined, { timeout: 30_000 });
  await electron.close(); electron = null;

  // Simulate a previous build's workspace using only the isolated fixture.
  const prior = '0.0.1';
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  new SessionStore(dataDir, { harnessVersion: prior });
  electron = await _electron.launch({ args: [path.join(repo, 'desktop/main.mjs')], env, timeout: 30_000 });
  page = await electron.firstWindow();
  if (scheme) await page.emulateMedia({ colorScheme: scheme });
  await open(crashed.id);
  await page.getByText(`YunusPi updated from ${prior} to ${version}.`, { exact: true }).waitFor();
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep this independent draft');
  const versionScreenshot = path.join(output, 'desktop-updated-notice.png');
  await page.locator('.composer-zone').screenshot({ path: versionScreenshot });
  report.screenshots.push(versionScreenshot);
  check('an older workspace reopens the session and displays the version change');

  // Status line: every state is driven through the renderer's real event channel, as the worker would send it.
  // A goal's status comes from a live worker, so the session needs one before the Paused fixture.
  await page.evaluate(id => window.yunuspi.prompt(id, '/desktop-worker-pid'), crashed.id);
  await page.waitForFunction(async id => (await window.yunuspi.snapshot()).runtime.some(worker => worker.id === id && worker.status === 'ready' && !worker.busy), crashed.id, { timeout: 30_000 });
  let sequence = 1_000_000;
  const inject = event => electron.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send('yunuspi:event', value), { type: 'agent', sessionId: crashed.id, event, sequence: sequence++ });
  const line = async (name, kind, text, { shot = true } = {}) => {
    await page.locator(`#turn-mark[data-state="${kind}"]`).waitFor({ timeout: 5000 });
    await page.waitForFunction(expected => document.getElementById('turn-text').textContent === expected && !document.getElementById('turn-line-body').hasAttribute('data-fading'), text);
    assert.equal(await page.locator('#turn-line-body').getAttribute('aria-live'), 'polite');
    if (!shot) return;
    const file = path.join(output, `desktop-state-${name}.png`);
    await page.locator('.composer-zone').screenshot({ path: file }); report.screenshots.push(file);
  };
  const assistant = (content, extra = {}) => ({ role: 'assistant', content, timestamp: Date.now(), ...extra });
  await inject({ type: 'agent_start' });
  await line('working', 'working', 'Working');
  await inject({ type: 'message_start', message: assistant([]) });
  await inject({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Weighing the options.' } });
  await line('thinking', 'thinking', 'Thinking');
  await inject({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Here is the plan.' } });
  await line('writing', 'writing', 'Writing');
  // What an answer has already shown stays in place while more arrives: selected text, an open thought and the
  // button a person is pressing would otherwise be lost several times a second.
  const write = (delta, contentIndex = 1, type = 'text_delta') => inject({ type: 'message_update', assistantMessageEvent: { type, contentIndex, delta } });
  const answer = page.locator('#messages > :last-child');
  await write('\n\n```js\nconst kept = 1;\n```\n\nA first paragraph to select.\n\nThe next one');
  await answer.getByText('The next one', { exact: true }).waitFor();
  await answer.locator('.thinking > summary').click();
  await answer.evaluate(node => {
    window.keptNodes = ['.code-block button', '.thinking', '.thinking-body'].map(name => node.querySelector(name));
    getSelection().selectAllChildren([...node.querySelectorAll('.prose p')].find(p => p.textContent.startsWith('A first')));
  });
  await write(' Then I compare them.', 0, 'thinking_delta');
  await write(' grows.\n\nAnd a last one.');
  await answer.getByText('And a last one.', { exact: true }).waitFor();
  assert.deepEqual(await answer.evaluate(node => ({ kept: window.keptNodes.every(kept => node.contains(kept)), open: node.querySelector('.thinking').open, thought: node.querySelector('.thinking-body').textContent,
    selected: getSelection().toString().trim(), paragraphs: [...node.querySelectorAll('.prose > p')].map(p => p.textContent) })),
  { kept: true, open: true, thought: 'Weighing the options. Then I compare them.', selected: 'A first paragraph to select.', paragraphs: ['Here is the plan.', 'A first paragraph to select.', 'The next one grows.', 'And a last one.'] });
  check('a streaming answer keeps selected text, an open thought and its finished blocks');
  await inject({ type: 'message_end', message: assistant([{ type: 'text', text: 'Here is the plan.' }]) });
  await inject({ type: 'tool_execution_start', toolCallId: 'state-1', toolName: 'bash', args: { command: 'sleep 3' } });
  await line('tool', 'tool', 'Running bash');
  await page.waitForFunction(() => /^[2-9] s$/.test(document.querySelector('.tool-time[data-since]')?.textContent ?? ''), undefined, { timeout: 6000 });
  check('a running tool row counts its own seconds');
  assert.match(await page.locator('#turn-counter').textContent(), /^\d+ s$/);
  await inject({ type: 'tool_execution_start', toolCallId: 'state-2', toolName: 'read', args: { path: 'a.txt' } });
  await inject({ type: 'tool_execution_start', toolCallId: 'state-3', toolName: 'grep', args: { pattern: 'x' } });
  await line('tools', 'tool', 'Running 3 tools');
  for (const id of ['state-1', 'state-2', 'state-3']) await inject({ type: 'tool_execution_end', toolCallId: id, toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] } });
  await page.waitForFunction(() => document.querySelector('.tool-time[data-since]') === null);
  const editDiff = '  6 export const defaults = {\n- 7   retries: 2,\n+ 7   retries: 3,\n  8 };';
  await inject({ type: 'tool_execution_start', toolCallId: 'edit-1', toolName: 'edit', args: { path: 'src/config.js' } });
  await inject({ type: 'tool_execution_end', toolCallId: 'edit-1', toolName: 'edit', diff: editDiff, firstChangedLine: 7,
    result: { content: [{ type: 'text', text: 'Successfully edited src/config.js' }] } });
  const card = page.locator('.tool-card').filter({ has: page.locator('.tool-diff-stat') }).last();
  const group = page.locator('.work-head:visible').last();
  if (await group.count() && await group.getAttribute('aria-expanded') === 'false') await group.click();
  await card.locator('summary').click({ timeout: 5000 });
  assert.equal(await card.locator('.diff-add').textContent(), '+1');
  assert.equal(await card.locator('.diff-del').textContent(), '−1');
  assert.match(await card.locator('.diff-row[data-kind="add"] .diff-code').textContent(), /retries: 3/);
  const editViewport = await viewport();
  for (const [width, height] of [[1320, 850], [560, 640]]) {
    await resizeViewport(width, height);
    await card.scrollIntoViewIfNeeded();
    assert.ok(await card.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1));
    await laneShot(`desktop-edit-${width}.png`);
  }
  // Only exercise the clipboard on the private X server.
  if (xvfb) {
    await card.locator('.tool-copy').click();
    await card.getByRole('button', { name: 'Copied', exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await electron.evaluate(({ clipboard }) => clipboard.readText()), editDiff);
  }
  await resizeViewport(...editViewport);
  check('expanded edit rows show the changed lines and fit narrow and wide windows');
  await inject({ type: 'auto_compaction_start' });
  await line('compacting', 'compacting', 'Making room in context');
  await inject({ type: 'auto_compaction_end' });
  await inject({ type: 'auto_retry_start', attempt: 2, maxAttempts: 5, delayMs: 10_000, errorMessage: '429 Too Many Requests' });
  await line('retrying', 'retrying', 'Retrying', { shot: false });
  // The wedge is shot at six seconds of ten: about 60 % of it still open.
  await page.waitForFunction(() => document.getElementById('turn-counter').textContent === 'in 6 s', undefined, { timeout: 6000 });
  // The wedge on the mark's inner pie must carry the countdown (it once fell back to a full disc).
  const wedge = await page.locator('#turn-mark').evaluate(node => parseFloat(getComputedStyle(node, '::after').getPropertyValue('--sweep')));
  assert.ok(wedge > 150 && wedge < 260, `at six seconds of ten the wedge is about 60 % open, not ${wedge} degrees`);
  await page.locator('.composer-zone').screenshot({ path: path.join(output, 'desktop-state-retrying.png') }); report.screenshots.push('desktop-state-retrying.png');
  assert.match(await page.locator('#turn-line-body').textContent(), /^Retrying\s*in [3-6] s\s*attempt 2 of 5, rate limit$/);
  // One dot, drawn by the stylesheet: the same gap on both sides of it.
  assert.deepEqual(await page.locator('#turn-detail').evaluate(node => { const before = getComputedStyle(node, '::before'); return [before.content, before.marginRight, getComputedStyle(node.parentElement).columnGap]; }), ['"·"', '8px', '8px']);
  const sweepBefore = await page.locator('#turn-mark').evaluate(node => node.style.getPropertyValue('--sweep'));
  await page.waitForFunction(before => document.getElementById('turn-mark').style.getPropertyValue('--sweep') !== before, sweepBefore, { timeout: 4000 });
  check('the retry countdown closes its wedge each second without a new announcement');
  await inject({ type: 'auto_retry_end' });
  await inject({ type: 'extension_ui_request', id: 'state-ask', method: 'confirm', title: 'Run the migration?', message: 'It changes three tables.' });
  await line('waiting', 'waiting', 'Waiting for you', { shot: false });
  assert.equal(await page.locator('#connection span').textContent(), 'Waiting for you', 'the header chip follows the dock line');
  await page.screenshot({ path: path.join(output, 'desktop-state-waiting.png') }); report.screenshots.push('desktop-state-waiting.png');
  await inject({ type: 'extension_ui_closed', id: 'state-ask' });
  await page.locator('#dialog').waitFor({ state: 'hidden' });
  await inject({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Again.' } });
  await line('thinking-again', 'thinking', 'Thinking', { shot: false });
  // Reduced motion: still marks, the same words.
  await page.emulateMedia({ reducedMotion: 'reduce', ...(scheme && { colorScheme: scheme }) });
  const mark = () => page.locator('#turn-mark').evaluate(node => ({ name: getComputedStyle(node, '::after').animationName, play: getComputedStyle(node, '::after').animationPlayState }));
  assert.equal((await mark()).name, 'none');
  await page.screenshot({ path: path.join(output, 'desktop-state-reduced-motion.png'), clip: { ...(await page.locator('.composer-zone').boundingBox()) } }); report.screenshots.push('desktop-state-reduced-motion.png');
  await page.emulateMedia({ reducedMotion: 'no-preference', ...(scheme && { colorScheme: scheme }) });
  assert.ok((await mark()).name !== 'none', 'live marks move again');
  // A hidden window holds its loops.
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('is-paused')), true);
  assert.equal((await mark()).play, 'paused');
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  check('every live state shows its words and mark, reduced motion stills the marks and a hidden window pauses them');
  await inject({ type: 'agent_end', messages: [assistant([{ type: 'text', text: 'Done.' }], { stopReason: 'stop' })] });
  await line('done', 'done', 'Done');
  // A paused goal outranks the turn that ended before it.
  await inject({ type: 'extension_ui_request', id: 'state-goal', method: 'setStatus', statusKey: 'goal', statusText: 'goal ⏸ 1/3' });
  await line('paused', 'paused', 'Paused');
  await inject({ type: 'extension_ui_request', id: 'state-goal', method: 'setStatus', statusKey: 'goal' });
  await line('done-again', 'done', 'Done', { shot: false });
  await inject({ type: 'agent_start' });
  await inject({ type: 'agent_end', aborted: true, messages: [] });
  await line('stopped', 'stopped', 'Stopped');
  await inject({ type: 'agent_start' });
  await inject({ type: 'agent_end', messages: [assistant([], { stopReason: 'error', errorMessage: 'Provider overloaded (529)' })] });
  await line('failed', 'failed', 'Failed');
  assert.equal(await page.locator('#turn-detail').textContent(), 'provider overloaded');
  check('Done, Stopped and Failed end the turn with their own words');
  await electron.close(); electron = null;

  // After a restart the stored reason decides the words: stopped, failed, and a turn the app lost.
  for (const [name, turn, kind, text] of [['stopped', ['interrupted', 'stopped'], 'stopped', 'Stopped'], ['failed', ['interrupted', 'failed', 'Provider overloaded (529)'], 'failed', 'Failed'], ['interrupted', ['running'], 'interrupted', 'Interrupted']]) {
    new SessionStore(dataDir, { harnessVersion: version }).setTurnState(crashed.id, ...turn);
    electron = await _electron.launch({ args: [path.join(repo, 'desktop/main.mjs')], env, timeout: 30_000 });
    page = await electron.firstWindow();
    if (scheme) await page.emulateMedia({ colorScheme: scheme });
    await open(crashed.id);
    await page.locator(`#turn-mark[data-state="${kind}"]`).waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('#turn-text').textContent(), text);
    assert.equal(await page.locator('#continue-turn').isVisible(), true);
    const file = path.join(output, `desktop-state-restart-${name}.png`);
    await page.locator('.composer-zone').screenshot({ path: file }); report.screenshots.push(file);
    if (name === 'stopped') {
      // Keyboard: Shift+Tab from the prompt reaches Continue turn, and it shows a focus ring.
      await page.locator('#prompt').focus();
      for (let step = 0; step < 4 && await page.evaluate(() => document.activeElement.id) !== 'continue-turn'; step++) await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'continue-turn', 'Continue turn is reachable with the keyboard');
      const ring = await page.locator('#continue-turn').evaluate(node => { const style = getComputedStyle(node); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth), shadow: style.boxShadow }; });
      assert.ok((ring.style !== 'none' && ring.width > 0) || ring.shadow !== 'none', `Continue turn shows keyboard focus: ${JSON.stringify(ring)}`);
      const focusFile = path.join(output, 'desktop-state-focus.png');
      await page.locator('.composer-zone').screenshot({ path: focusFile }); report.screenshots.push(focusFile);
    }
    if (name === 'interrupted') {
      const sample = async () => (await electron.evaluate(({ app }) => app.getAppMetrics())).filter(item => item.type === 'Tab').reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0);
      await sample(); await new Promise(resolve => setTimeout(resolve, 20_000));
      report.idleRendererCpuPercent = Number((await sample()).toFixed(2));
    }
    await electron.close(); electron = null;
  }
  check('a restart tells Stopped, Failed and Interrupted apart and keeps the reason');
  report.requests = requests.length;
  if (softFailures.length) { report.softFailures = softFailures; process.exitCode = 1; }
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ bootMs: report.bootMs, readyMs: report.readyMs, checks: report.checks.length, output }));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  report.error = error.stack; fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  throw error;
} finally {
  if (electron) await electron.evaluate(({ app }) => app.exit(1)).catch(() => {});
  try {
    const pid = Number(fs.readFileSync(path.join(scratch, 'job.pid'), 'utf8'));
    const owner = fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '');
    if (Number.isInteger(pid) && owner === alpha) process.kill(pid, 'SIGTERM');
  } catch { /* The real session shutdown normally reaps the fixture first. */ }
  xvfb?.kill();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
