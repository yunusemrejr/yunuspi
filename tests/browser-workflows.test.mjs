import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agent = [path.join(root, 'agent'), path.resolve(root, '..')].find(dir => fs.existsSync(path.join(dir, 'extensions/lib/browser-session.ts')));
const { registerBrowserSession } = await import(pathToFileURL(path.join(agent, 'extensions/lib/browser-session.ts')));

test('private browser works with a long TMPDIR and removes its short alias', { timeout: 60000, skip: process.platform === 'win32' }, () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-long-tmp-'));
  const longTemp = path.join(scratch, 'nested-'.repeat(16));
  fs.mkdirSync(longTemp);
  fs.writeFileSync(path.join(scratch, 'page.html'), '<h1>Long temporary path fixture</h1>');
  const moduleUrl = pathToFileURL(path.join(agent, 'extensions/lib/browser-session.ts')).href;
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { registerBrowserSession } from ${JSON.stringify(moduleUrl)};
    const root = ${JSON.stringify(scratch)}, tmp = ${JSON.stringify(longTemp)};
    let tool; const hooks = {};
    registerBrowserSession({registerTool: value => tool = value, on: (name, fn) => hooks[name] = fn});
    const call = p => tool.execute('fixture', p, undefined, undefined, {cwd:root});
    const aliases = () => fs.readdirSync('/tmp').filter(name => name.startsWith('ypb-')).filter(name => {
      try { return fs.readlinkSync(path.join('/tmp', name, 't')).startsWith(tmp + '/pi-browser-'); } catch { return false; }
    });
    try {
      const opened = await call({action:'open', url:'page.html'});
      assert.equal(opened.isError, undefined, JSON.stringify(opened.details));
      assert.match((await call({action:'read', session:opened.details.session})).details.reading.text, /Long temporary path fixture/);
      assert.equal(aliases().length, 1, 'one private short alias points to this session');
      await call({action:'close', session:opened.details.session});
      assert.equal(aliases().length, 0, 'normal close removes the alias');
    } finally { await hooks.session_shutdown?.(); }
  `;
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: scratch, env: { ...process.env, TMPDIR: longTemp }, encoding: 'utf8', timeout: 45000,
    });
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('reconnect inspects the submitted form tab after its acknowledgement is lost', { timeout: 60000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-form-reconnect-'));
  let submissions = 0, receiptResponse;
  let received;
  const submitted = new Promise(resolve => { received = resolve; });
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/submit') {
      req.resume();
      req.on('end', () => { submissions++; receiptResponse = res; received(); });
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(req.url === '/form' ? '<form method="post" action="/submit"><button>Submit order</button></form>' :
        req.url === '/receipt' ? `<h1>Order received</h1><p>Submissions: ${submissions}</p>` : '<h1>Other tab</h1>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = createRequire(path.join(agent, 'npm/package.json'))('playwright');
  let browser;
  const hooks = {}; let tool;
  registerBrowserSession({ registerTool: value => tool = value, on: (name, fn) => hooks[name] = fn });
  const ctx = { cwd: scratch };
  const call = (p, signal) => tool.execute('fixture', p, signal, undefined, ctx);
  try {
    const profile = path.join(scratch, 'profile');
    browser = await chromium.launchPersistentContext(profile, {
      channel: process.env.PI_RENDER_BROWSER_CHANNEL ?? 'chrome', headless: true,
      args: ['--remote-debugging-port=0'],
    });
    const portFile = path.join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(portFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    assert.ok(port > 0 && port <= 65535);
    const cdpUrl = `http://127.0.0.1:${port}`;
    const other = browser.pages()[0];
    await other.goto(`${base}/other`);
    const first = await call({ action: 'open', connectionMode: 'cdp', cdpUrl, url: `${base}/form` });
    assert.equal(first.isError, undefined, JSON.stringify(first.details));
    const form = browser.pages().find(page => page.url() === `${base}/form`);
    assert.ok(form, 'the harness opened the submitting tab');
    const extra = await call({ action: 'new_tab', session: first.details.session, url: `${base}/extra` });
    assert.equal(extra.isError, undefined, JSON.stringify(extra.details));
    const extraPage = browser.pages().find(page => page.url() === `${base}/extra`);
    assert.ok(extraPage);
    const controller = new AbortController();
    const pending = call({ action: 'click', session: first.details.session, tab: first.details.tab, role: 'button', name: 'Submit order' }, controller.signal);
    let deadlineTimer;
    try {
      await Promise.race([submitted, new Promise((_, reject) => { deadlineTimer = setTimeout(() => reject(Error('form was not submitted')), 10000); })]);
    } finally { clearTimeout(deadlineTimer); }
    controller.abort(); // The server committed, but the caller never receives the action result.
    await assert.rejects(pending, /cancelled|closed/i);
    receiptResponse.writeHead(303, { Location: '/receipt' });
    receiptResponse.end();
    await form.waitForURL(`${base}/receipt`, { timeout: 10000 });
    if (!extraPage.isClosed()) await extraPage.waitForEvent('close', { timeout: 5000 });
    // The test driver, unlike a user browser, enables focus emulation on
    // every page it launches. Restore native focus before reconnecting.
    for (const page of [other, form]) {
      const session = await browser.newCDPSession(page);
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      await session.detach();
    }
    await other.bringToFront();
    assert.equal(await form.evaluate(() => document.hasFocus()), false, 'the receipt is in the background');
    assert.equal(await other.evaluate(() => document.hasFocus()), true, 'the unrelated tab is active before reconnect');
    const reconnected = await call({ action: 'open', connectionMode: 'cdp', cdpUrl });
    assert.equal(reconnected.isError, undefined, JSON.stringify(reconnected.details));
    assert.equal(reconnected.details.url, `${base}/other`, 'reconnect starts on the unrelated tab');
    const session = reconnected.details.session;
    const tabs = await call({ action: 'tabs', session });
    const receipt = tabs.details.tabs.find(tab => tab.url === `${base}/receipt`);
    assert.ok(receipt, JSON.stringify(tabs.details));
    const observed = await call({ action: 'read', session, tab: receipt.tab });
    assert.match(observed.details.reading.text, /Order received/);
    assert.match(observed.details.reading.text, /Submissions: 1/);
    assert.equal(submissions, 1, 'recovery did not submit again');
    const newTab = await call({ action: 'new_tab', session, url: `${base}/normal` });
    assert.equal(newTab.isError, undefined, JSON.stringify(newTab.details));
    const normalPage = browser.pages().find(page => page.url() === `${base}/normal`);
    assert.ok(normalPage);
    await call({ action: 'close', session });
    assert.equal(normalPage.isClosed(), true, 'normal close cleans up tabs opened by that session');
    assert.equal(form.isClosed(), false, 'reconnecting does not take ownership of the recovered tab');
    while (browser.pages().length < 8) await browser.newPage();
    const urls = browser.pages().map(p => p.url());
    const full = await call({ action:'open', connectionMode:'cdp', cdpUrl, url:base+'/must-not-navigate' });
    assert.equal(full.isError, true);
    assert.match(JSON.stringify(full), /tab limit/i);
    assert.deepEqual(browser.pages().map(p => p.url()), urls, 'a full browser cannot redirect a new navigation onto an existing tab');
  } finally {
    receiptResponse?.destroy();
    await hooks.session_shutdown?.();
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('retired references cannot be reused after reloading the same URL', { timeout: 60000 }, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-retired-navigation-'));
  const server = http.createServer((_req, res) => res.end('<button onclick="window.clicked=true">Submit</button>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let tool; const hooks = {};
  registerBrowserSession({ registerTool: value => tool = value, on: (name, fn) => hooks[name] = fn });
  const call = p => tool.execute('fixture', p, undefined, undefined, { cwd: scratch });
  try {
    const opened = await call({ action: 'open', url: `http://127.0.0.1:${server.address().port}/` });
    assert.equal(opened.isError, undefined, JSON.stringify(opened.details));
    const session = opened.details.session;
    const oldRef = opened.details.targets.find(row => row.name === 'Submit').ref;
    await call({ action: 'snapshot', session }); // Retire the original reference.
    await call({ action: 'reload', session });
    await call({ action: 'snapshot', session });
    const result = await call({ action: 'click', session, ref: oldRef });
    assert.equal(result.isError, true, 'an old reference must not target the reloaded page');
    const state = await call({ action: 'evaluate', session, script: 'return !!window.clicked' });
    assert.equal(JSON.parse(state.details.evaluation.text), false);
  } finally {
    hooks.session_shutdown?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('popup diagnostics arrive before tab registration without loss, duplication or cross-tab attribution', async () => {
  const { createBrowserPageLogs } = await import(pathToFileURL(path.join(agent, 'scripts/browser-session-runner.mjs')));
  const context = new EventEmitter();
  const forPage = createBrowserPageLogs(context);
  const parent = {}, popup = {};
  const consoleEvent = (page, text) => ({
    page: () => page, text: () => text, type: () => 'error',
    location: () => ({ url: 'http://localhost/popup?private=value', lineNumber: 1, columnNumber: 0 }),
  });
  const parentLogs = forPage(parent);
  context.emit('console', consoleEvent(popup, 'Early popup diagnostic'));
  context.emit('weberror', { page: () => popup, error: () => new Error('Early popup script failure') });
  const popupLogs = forPage(popup); // The later page event adopts the early buffer.
  context.emit('console', consoleEvent(popup, 'Later popup diagnostic'));
  context.emit('console', consoleEvent(null, 'Unowned event'));
  const events = popupLogs.read({ includeText: true }).events;
  assert.deepEqual(events.map(row => row.kind), ['console-error', 'page-script-error', 'console-error']);
  assert.equal(events[0].message, 'Early popup diagnostic');
  assert.equal(events[0].location.url, 'http://localhost/popup');
  assert.match(events[1].message, /Early popup script failure/);
  assert.equal(events[2].message, 'Later popup diagnostic');
  assert.deepEqual(parentLogs.read({ includeText: true }).events, []);
  assert.equal(forPage(popup), popupLogs);
  for (let n = 0; n < 200; n++) context.emit('console', consoleEvent(popup, `Bounded ${n}`));
  assert.equal(popupLogs.summary().retained, 150);
});

test('browser workflows keep tab/ref ownership, recover asynchronous UI and request human answers', { timeout: 90000 }, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-workflows-'));
  const fixture = `<!doctype html><title>Browser workflow fixture</title><style>body{font:18px sans-serif;padding:20px}button,input{font:inherit;margin:8px}</style>
    <h1>Workflow fixture</h1><style>.policy-heading::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:blue}</style><h2 class="policy-heading">Answer</h2><label>Search<input id="search"></label><input type="password" value="SECRET_FIXTURE_PASSWORD">
    <textarea hidden>SECRET_HIDDEN_TEXT</textarea><label>Draft<textarea>SECRET_DRAFT_VALUE</textarea></label><div id="article">Rendered research alpha beta gamma</div>
    <button id="replace" onclick="this.outerHTML='<button id=replace onclick=window.wrong=true>Replacement</button>'">Replace me</button>
    <button id="popup" onclick="window.open('/popup')">Open detail</button>
    <button id="prompt" onclick="document.querySelector('#article').textContent=prompt('Fixture prompt')??'dismissed'">Prompt</button>
    <button id="slow" onclick="setTimeout(()=>{document.querySelector('#article').textContent='Asynchronous result';window.ready=true;history.pushState({},'', '/ready')},200)">Start async</button>
    <button id="captcha" onclick="document.querySelector('#article').textContent='Verify you are human';document.querySelector('#challenge').hidden=false">Show challenge</button>
    <label id="challenge" hidden>Challenge answer<input id="answer" oninput="if(this.value==='fixture answer'){document.querySelector('#article').textContent='Verified';document.querySelector('#challenge').hidden=true}"></label>
    <iframe id="embedded" src="/frame"></iframe><div id="shadow"></div>
    <script>const shadow=document.querySelector('#shadow').attachShadow({mode:'open'});shadow.innerHTML='<button>Shadow action</button>';shadow.firstChild.onclick=event=>event.target.textContent='Shadow saved';shadow.append('Bare shadow text');</script>`;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(req.url === '/frame' ? '<button>Frame button</button>' : req.url === '/popup' ? '<script>console.error("Popup diagnostic"); throw new Error("Popup script diagnostic")</script><h1>Popup detail</h1>' : fixture);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let tool; const hooks = {};
  registerBrowserSession({ registerTool: value => tool = value, on: (name, fn) => hooks[name] = fn });
  const ctx = { cwd: scratch, model: { input: ['text', 'image'] }, sessionManager: { getSessionId: () => 'browser-workflow-fixture' } };
  const raw = (p, context = ctx, signal) => tool.execute('fixture', p, signal, undefined, context);
  let session;
  const call = async p => { const r = await raw({ session, ...p }); assert.notEqual(r.isError, true, JSON.stringify(r.details)); return r.details; };
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    let opened;
    try { opened = await raw({ action: 'open', url, visible: process.env.PI_BROWSER_VISIBLE === '1' }); }
    catch (error) { if (process.env.PI_BROWSER_REQUIRE === '1') throw error; t.skip('Chromium unavailable; PI_BROWSER_REQUIRE=1 makes it required'); return; }
    assert.notEqual(opened.isError, true, JSON.stringify(opened.details));
    session = opened.details.session;
    const tab = opened.details.tab;
    const search = opened.details.targets.find(target => target.name === 'Search');
    assert.ok(search.ref);
    assert.equal((await call({ action: 'verify', ref: search.ref, state: 'visible' })).verification.matches, true);
    assert.equal((await call({ action: 'verify', selector: '#search', state: 'hidden' })).verification.matches, false);
    assert.equal((await call({ action: 'verify', selector: '#missing', state: 'detached' })).verification.matches, true);
    assert.equal((await call({ action: 'verify', selector: '#missing', state: 'attached' })).verification.matches, false);
    assert.equal((await call({ action: 'verify', selector: '#challenge', state: 'hidden' })).verification.matches, true);
    const beforePredicate = (await call({ action: 'tabs' })).lease.actionsRemaining;
    assert.equal((await call({ action: 'verify', kind: 'function', script: 'document.querySelectorAll("#search").length === 1' })).verification.matches, true);
    const negative = await call({ action: 'verify', kind: 'function', script: 'return false' });
    assert.equal(negative.verification.matches, false, 'a failed assertion stays failed without re-executing the predicate');
    assert.equal(negative.lease.actionsRemaining, beforePredicate - 2, 'page scripts consume the mutation budget');
    const truthy = await raw({ action: 'verify', session, kind: 'function', script: 'return "true"' });
    assert.equal(truthy.isError, true);
    assert.match(truthy.details.failure.outcome, /effects may have occurred/);
    assert.match(truthy.details.failure.nextStep, /returning a boolean/);
    const ambiguousState = await raw({ action: 'verify', session, selector: 'button', state: 'visible' });
    assert.equal(ambiguousState.isError, true, 'state assertions cannot silently accept one of many targets');
    assert.equal(ambiguousState.details.failure.kind, 'ambiguous-target');
    assert.match(ambiguousState.details.failure.nextStep, /exact target/);
    const mixed = await raw({ action: 'verify', session, selector: '#search', state: 'visible', script: 'return true' });
    assert.equal(mixed.isError, true, 'state assertions reject an unrelated script rather than ignoring it');
    assert.doesNotMatch(JSON.stringify(opened), /SECRET_FIXTURE_PASSWORD|SECRET_HIDDEN_TEXT|SECRET_DRAFT_VALUE/);
    await call({ action: 'fill', ref: search.ref, text: 'typed through DOM reference' });
    assert.equal((await call({ action: 'verify', selector: '#search', text: 'typed through DOM reference' })).verification.matches, true);
    for (const action of ['screenshot','observe']) {
      const capture=await call({action});
      assert.ok(capture.noise.findings.some(f=>f.kind==='decorative-dot-marker'),'interactive captures share the UI policy scanner');
    }
    await call({ action: 'press', key: 'Control+A' });
    const fresh = await call({ action: 'snapshot' });
    const scoped = await call({ action: 'snapshot', ref: fresh.targets.find(row => row.name === 'Search').ref });
    assert.equal(scoped.targets.length, 1);
    // Every observation hands out fresh refs; a ref for a unique, unchanged control still works one observation later, and says so.
    const pair = (await call({ action: 'snapshot' })).targets, searchRef = pair.find(row => row.name === 'Search').ref, draftRef = pair.find(row => row.name === 'Draft').ref;
    await call({ action: 'fill', ref: searchRef, text: 'first field' });
    const second = await call({ action: 'fill', ref: draftRef, text: 'second field through an older ref' });
    assert.deepEqual(Object.keys(second.refRemapped), [draftRef]); assert.match(second.refNote, /use the refs in targets/);
    assert.equal((await call({ action: 'verify', selector: 'label textarea', text: 'second field through an older ref' })).verification.matches, true);
    const ambiguous = (await call({ action: 'snapshot' })).targets;
    assert.equal(ambiguous.filter(row => row.name === 'Search').length, 1);
    const renamed = (await call({ action: 'snapshot' })).targets.find(row => row.name === 'Replace me').ref;
    await call({ action: 'evaluate', script: "document.querySelector('#replace').textContent='Changed meaning'; return true;" });
    assert.equal((await raw({ action: 'click', session, ref: renamed })).isError, true);
    await call({ action: 'evaluate', script: "document.querySelector('#replace').textContent='Replace me'; return true;" });
    const before = await call({ action: 'snapshot' });
    const replaced = before.targets.find(row => row.name === 'Replace me').ref;
    await call({ action: 'evaluate', script: "document.querySelector('#replace').outerHTML='<button id=replace onclick=window.wrong=true>Replacement</button>'; return true;" });
    const stale = await raw({ action: 'click', session, ref: replaced });
    assert.equal(stale.isError, true);
    assert.match(stale.details.failure.nextStep, /snapshot/);
    assert.equal(JSON.parse((await call({ action: 'evaluate', script: 'return !!window.wrong;' })).evaluation.text), false);
    const shadow = (await call({ action: 'snapshot' })).targets.find(row => row.name === 'Shadow action');
    await call({ action: 'click', ref: shadow.ref });
    assert.match((await call({ action: 'read' })).reading.text, /Shadow saved\nBare shadow text/);
    const frame = (await call({ action: 'snapshot' })).frames.find(frame => frame.url.endsWith('/frame')).frame;
    const inFrame = await call({ action: 'snapshot', frame });
    assert.ok(inFrame.targets.find(row => row.name === 'Frame button'));
    await call({ action: 'click', ref: inFrame.targets[0].ref });
    const marked = await call({ action: 'markers' });
    assert.ok(marked.output && marked.markers.length);
    if (process.env.PI_BROWSER_CAPTURE) fs.copyFileSync(marked.output, process.env.PI_BROWSER_CAPTURE);
    const marker = marked.markers.find(row => row.name === 'Search').id;
    await call({ action: 'fill', marker, text: 'marker input' });
    await call({ action: 'reload' });
    assert.equal((await raw({ action: 'click', session, marker })).isError, true);
    await call({ action: 'click', selector: '#popup' });
    const popup = (await call({ action: 'tabs' })).tabs.find(row => row.tab !== tab);
    assert.ok(popup);
    await call({ action: 'wait', tab: popup.tab, kind: 'text', text: 'Popup detail' });
    const popupLogs = (await call({ action: 'logs', tab: popup.tab, includeText: true })).logs;
    assert.equal(popupLogs.filter(row => row.message === 'Popup diagnostic').length, 1);
    assert.ok(popupLogs.some(row => row.kind === 'page-script-error' && row.message.includes('Popup script diagnostic')));
    assert.ok(!(await call({ action: 'logs', tab, includeText: true })).logs.some(row => row.message === 'Popup diagnostic'));
    assert.equal((await raw({ action: 'inspect', session, tab: popup.tab, ref: search.ref })).isError, true);
    await call({ action: 'close_tab', tab: popup.tab });
    await call({ action: 'switch_tab', tab });
    await call({ action: 'dialog', mode: 'accept', text: 'supplied prompt answer' });
    await call({ action: 'click', selector: '#prompt' });
    assert.match((await call({ action: 'read', query: 'SUPPLIED PROMPT', maxChars: 100 })).reading.text, /supplied prompt answer/);
    await call({ action: 'click', selector: '#prompt' });
    assert.match((await call({ action: 'read' })).reading.text, /dismissed/);
    await call({ action: 'click', selector: '#slow' });
    await call({ action: 'wait', kind: 'function', script: 'return window.ready === true;', timeoutMs: 3000 });
    await call({ action: 'wait', kind: 'url', url: '**/ready' });
    await call({ action: 'wait', kind: 'text', text: 'Asynchronous result' });
    await call({ action: 'wait', kind: 'load', state: 'domcontentloaded' });
    const read = (await call({ action: 'read', maxChars: 100 })).reading;
    assert.equal(read.text.length, 100);
    assert.ok(read.hasMore);
    assert.doesNotMatch((await call({ action: "read" })).reading.text, /SECRET_DRAFT_VALUE|SECRET_HIDDEN_TEXT|SECRET_FIXTURE_PASSWORD/);
    assert.equal((await call({ action: 'read', offset: read.nextOffset, maxChars: 100 })).reading.offset, 100);
    assert.equal((await call({ action: 'read', query: 'absent fixture phrase' })).reading.found, false);
    await call({ action: 'evaluate', script: "document.querySelector('#article').textContent='İ FOO İ FOO'; return true;" });
    const unicode = (await call({ action: 'read', selector: '#article', query: 'foo', offset: 3 })).reading;
    assert.deepEqual([unicode.offset, unicode.text, unicode.found], [8, 'FOO', true]);
    await call({ action: 'evaluate', script: "document.querySelector('#article').textContent='x'.repeat(250000)+' omitted'; return true;" });
    const cap = (await call({ action: 'read', selector: '#article', offset: 249998, maxChars: 100 })).reading;
    assert.deepEqual([cap.text, cap.hasMore, cap.truncated], ['xx', false, true]);
    const timed = await raw({ action: 'evaluate', session, timeoutMs: 100, script: 'await new Promise(()=>{});' });
    assert.equal(timed.isError, true);
    assert.equal(timed.details.failure.kind, 'timeout');
    assert.equal((await call({ action: 'evaluate', script: "return 'x'.repeat(3000000);", maxChars: 100 })).evaluation.text.length, 100);
    await call({ action: 'back' });
    await call({ action: 'forward' });
    const challenge = await call({ action: 'click', selector: '#captcha' });
    assert.equal(challenge.humanHelp.kind, 'verification');
    const relay = await raw({ action: 'request_help', session, reason: 'What answer is shown in this fixture?' });
    assert.equal(relay.details.humanHelp.status, 'awaiting_user');
    assert.equal(relay.details.lease.generation, challenge.lease.generation + 1, 'Parent-relayed help also renews the lease before returning the capture');
    let asked = false;
    const answer = await raw({ action: 'request_help', session, reason: 'What answer is shown in this fixture?' }, { ...ctx, hasUI: true, ui: { input: async (question, _, options) => { asked = true; assert.match(question, /Screenshot:/); assert.equal(options.timeout, 300000); const duplicate = await raw({ action: 'request_help', session, reason: 'Concurrent help' }); assert.equal(duplicate.details.humanHelp.status, 'awaiting_user'); return 'fixture answer'; } } });
    assert.ok(asked);
    assert.equal(answer.details.humanHelp.answer, 'fixture answer');
    await call({ action: 'fill', selector: '#answer', text: answer.details.humanHelp.answer });
    assert.equal((await call({ action: 'snapshot' })).humanHelp, null);
    const cancelled = await raw({ action: 'request_help', session, reason: 'Fixture cancellation' }, { ...ctx, hasUI: true, ui: { input: async () => undefined } });
    assert.equal(cancelled.details.humanHelp.status, 'cancelled');
    for (let n = 1; n < 8; n++) await call({ action: 'new_tab', url: url + '/popup' });
    assert.equal((await raw({ action: 'new_tab', session, url })).isError, true);
    for (const item of (await call({ action: 'tabs' })).tabs) await call({ action: 'close_tab', tab: item.tab });
    assert.deepEqual((await call({ action: 'tabs' })).tabs, []);
    await call({ action: 'new_tab', url });
    await call({ action: 'evaluate', script: "localStorage.setItem('tab-shared','yes'); return true;" });
    const shared = await call({ action: 'new_tab', url });
    assert.equal(JSON.parse((await call({ action: 'evaluate', tab: shared.tab, script: "return localStorage.getItem('tab-shared');" })).evaluation.text), 'yes');
    const session2 = (await raw({ action: 'open', url })).details.session;
    assert.equal(JSON.parse((await raw({ session: session2, action: 'evaluate', script: 'return localStorage.getItem("tab-shared");' })).details.evaluation.text), null);
    await call({ action: 'close' });
    assert.ok(!fs.existsSync(marked.output));
  } finally {
    await hooks.session_shutdown();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
