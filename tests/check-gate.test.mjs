// Check gate: what counts as a check, a code change, a failure; and the once-per-prompt flows at settle and before a push.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The self-review that follows the gate has its own tests (self-review.test.mjs).
process.env.PI_SELF_REVIEW = '0';
const jiti = createJiti(import.meta.dirname);
const ev = await jiti.import('../agent/extensions/lib/check-evidence.ts');
const { default: checkGate } = await jiti.import('../agent/extensions/check-gate.ts');

const POSITIVE = [
  'npm test', 'pnpm t', 'yarn test --coverage', 'npm run test:unit', 'npm run build', 'npm run typecheck',
  'npx tsc --noEmit', 'npx -y vitest run', './node_modules/.bin/jest', 'tsc -p .', 'eslint src', 'node --test tests/', 'node --check x.js',
  'pytest -q', 'python3 -m pytest tests', 'python -u -m unittest', 'ruff check .', 'uv run pytest', 'mypy src',
  'go test ./...', 'cargo clippy', 'make', 'make test', 'make -j4 check', 'mvn verify', 'dotnet build', 'shellcheck run.sh', 'bash -n run.sh', 'docker build .',
  'python3 scripts/x.py', 'node build/x.mjs', 'tsx src/a.ts', 'bash tools/x.sh', './scripts/test.sh', 'bin/check',
  'python3 -c "from app import main; main()"', 'curl -s http://localhost:3000/health', 'curl 127.0.0.1:8080/api',
  // wrappers, chains and pipes
  'cd app && npm test', 'NODE_ENV=test npm test', 'timeout 120 pytest -q', 'time nice -n 5 cargo test', 'env -i FOO=1 go test ./...',
  'npm run build && git status', 'git status; npm test | tail -20', 'set -o pipefail; npm test 2>&1 | tee out.log',
];
const NEGATIVE = [
  'git status', 'git diff HEAD', 'grep -rn "npm test" .', 'rg tsc src', 'cat package.json', 'ls -la', 'sed -n 1,20p a.ts',
  'npm install', 'pip install pytest', 'npm run dev', 'npm start', 'node --version', 'pytest --help', 'curl https://example.com/api',
  'python3 -c "print(1)"', 'node -e "console.log(2)"', 'echo "npm test"', 'cd app', 'git push origin main', 'make --version',
];

test('commands that prove a change are recognized, wrapped and piped forms included', () => {
  assert.ok(POSITIVE.length >= 15);
  for (const command of POSITIVE) assert.equal(ev.isCheckCommand(command), true, command);
});

test('commands that only look, install or start something are not checks', () => {
  assert.ok(NEGATIVE.length >= 10);
  for (const command of NEGATIVE) assert.equal(ev.isCheckCommand(command), false, command);
});

test('the goal verification takes the same tool list', () => {
  assert.equal(ev.isCheckToolStep('shellcheck x.sh'), true);
  assert.equal(ev.isCheckToolStep('git push'), false);
});

test('exit and FAIL_MARK decide the outcome', () => {
  const out = (command, result) => ev.checkOutcome(command, result);
  assert.deepEqual(out('npm test', { failed: false, output: '12 passed' }), { kind: 'pass' });
  assert.equal(out('npm test', { failed: true, output: 'boom' }).kind, 'fail');
  assert.equal(out('git status', { failed: true }), undefined);
  assert.equal(out('npm test', { failed: false, background: true }).kind, 'background');
  for (const output of [undefined, '', '  \n']) {
    assert.equal(out('npm test', { failed: false, output }).kind, 'pass');
    assert.equal(out('npm test', { output }).kind, 'unknown');
  }
  for (const output of ['EXIT_CODE=1', 'exit code: 17', 'passed\nEXIT_CODE=2']) assert.equal(out('npm test', { failed: false, output }).kind, 'fail');
  for (const output of ['EXIT_CODE=0', 'exit code: 0', 'example EXIT_CODE=1']) assert.equal(out('npm test', { failed: false, output }).kind, 'pass');
  // exit 0 through a pipe does not clear a failure the output shows
  const piped = out('npm test 2>&1 | tail -5', { failed: false, output: 'Tests: 3 failed, 9 passed' });
  assert.equal(piped.kind, 'fail');
  assert.match(piped.snippet, /3 failed/);
  assert.equal(out('npm test 2>&1 | tail -5', { failed: false, output: '9 passed' }).kind, 'pass');
  // the marker is not read when the command exits 0 without a pipe
  assert.equal(out('npm test', { failed: false, output: '2 failed' }).kind, 'pass');
  // the exit status of a later command hides the check's own, whatever joins them but &&
  for (const command of ['npm test; echo done', 'npm test || true', 'pytest 2>&1 | tail -5', 'npm test\necho done']) {
    assert.equal(out(command, { failed: false, output: 'Tests: 3 failed, 9 passed' }).kind, 'fail', command);
    assert.equal(out(command, { failed: false, output: '9 passed' }).kind, 'pass', command);
  }
  // a lone command, a trailing separator and an && chain keep their exit code
  for (const command of ['npm test', 'npm test;', 'npm test\n', 'cd app && npm test', 'npm test && npm run build'])
    assert.equal(out(command, { failed: false, output: '2 failed' }).kind, 'pass', command);
  for (const sample of ['2 errors', '1 failing', 'not ok 3 - x', 'Traceback (most recent call last):', 'src/a.ts: error TS2322', 'FAIL src/a.test.ts', 'npm ERR! code 1', 'FAILED tests/x.py::t', 'thread panicked at x', 'E   assert 1 == 2'])
    assert.match(sample, ev.FAIL_MARK, sample);
  for (const sample of ['0 failed', 'all passed', 'no errors found']) assert.doesNotMatch(sample, ev.FAIL_MARK, sample);
});

test('code files and exclusions', () => {
  assert.equal(ev.isCodeFile('src/a.ts'), true);
  assert.equal(ev.isCodeFile('/p/app/x.PY', '/p/app'), true);
  for (const file of ['README.md', 'node_modules/x/a.js', 'dist/a.js', 'a.min.js', '/tmp/x.py', 'vendor/a.go', 'data.json']) assert.equal(ev.isCodeFile(file), false, file);
  // a project that lives under a folder named build is not excluded
  assert.equal(ev.isCodeFile('/work/build/proj/a.ts', '/work/build/proj'), true);
  assert.deepEqual(ev.shellWrittenFiles('sed -i s/a/b/ src/a.ts && cat > b.py <<EOF\nx\nEOF'), ['src/a.ts', 'b.py']);
  assert.deepEqual(ev.shellWrittenFiles('echo x | tee -a log.txt > /dev/null'), ['log.txt']);
  // an arrow inside a quoted message is text, not a write
  for (const command of ['git commit -m "rename a.ts -> b.ts"', "git commit -m 'a.ts > b.ts'", 'echo a \\> b.ts', 'npm test 2>&1 | tail -5', 'node x.js >&2'])
    assert.deepEqual(ev.shellWrittenFiles(command), [], command);
  assert.deepEqual(ev.shellWrittenFiles('echo "a > b" > out.py'), ['out.py']);
  assert.deepEqual(ev.shellWrittenFiles('git commit -m "x -> y.ts" && echo hi >> log.ts'), ['log.ts']);
  assert.deepEqual(ev.shellWrittenFiles('echo hi > "my file.ts"'), ['my file.ts']);
  assert.deepEqual(ev.shellWrittenFiles("echo hi >'my file.ts'"), ['my file.ts']);
});

test('pages of the product are visible files; fixtures and mail templates are not', () => {
  for (const file of ['site/index.html', 'src/App.tsx', 'src/styles/main.css', 'public/logo.svg', 'src/components/Hero.vue', '/p/app/pages/contact.html']) assert.equal(ev.isVisibleFile(file, '/p/app'), true, file);
  for (const file of [
    'test/fixtures/page.html', 'tests/render.svg', 'src/__tests__/Card.tsx', 'src/Card.test.tsx', 'src/Card.spec.jsx', 'pages/home.fixture.html',
    'src/__snapshots__/a.svg', 'fixtures/site.css', 'emails/welcome.html', 'src/mail/reset.hbs', 'templates/email/receipt.html',
  ]) assert.equal(ev.isVisibleFile(file), false, file);
  // only the project's own folders count: a checkout that lives under a folder named docs or test is not excluded
  assert.equal(ev.isVisibleFile('/srv/docs/shop/index.html', '/srv/docs/shop'), true);
  assert.equal(ev.isVisibleFile('/p/app/index.html', '/p/app'), true);
  // a test fixture is still code to check
  assert.equal(ev.isCodeFile('tests/render.test.ts'), true);
});

test('publishing commands', () => {
  for (const command of ['git push', 'git push origin main', 'cd x && git -C y push --force', 'npm publish', 'gh release create v1']) assert.equal(ev.isPublishCommand(command), true, command);
  for (const command of ['git pull', 'git status', 'git push --help', 'echo git push']) assert.equal(ev.isPublishCommand(command), false, command);
});

test('a report that puts work off is found', () => {
  assert.equal(ev.deferredPhrase('The pipeline follows as its own small update.'), 'follows as its own small update');
  assert.equal(ev.deferredPhrase('Docs left for later.'), 'left for later');
  assert.equal(ev.deferredPhrase('All done and verified.'), undefined);
  for (const [report, phrase] of [
    ['I deferred the migration.', 'I deferred'],
    ["We've postponed the rollout.", "We've postponed"],
    ['I have deferred the docs.', 'I have deferred'],
    ['The rest is deferred to a later round.', 'deferred to a later'],
    ['Postponed until the next release.', 'Postponed until the next'],
    ['Done.\n**Deferred:** logging', 'Deferred:'],
    ['Done.\n## Postponed:\n- docs', 'Postponed:'],
  ]) assert.equal(ev.deferredPhrase(report), phrase, report);
  // the word as part of the subject is not a promise to do it later
  for (const report of ['Scripts are now loaded deferred.', 'I documented how deferred payments work.', 'The postponed jobs table is unchanged.', 'Deferred rendering is on by default.', 'The change is not deferred or postponed in any way.', 'As a next step you could add tests.'])
    assert.equal(ev.deferredPhrase(report), undefined, report);
});

test('bearings use reach facts, publish timing, surviving backups and unanswered questions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bearings-gate-'));
  const facts = { root: dir, remote: 'origin', unpushed: 2, liveSigns: ['deploy.sh'], cacheLayers: ['Cloudflare'] };
  try {
    const h = harness(dir, facts); await h.ready(); await h.prompt();
    await h.edit(join(dir, 'a.md'));
    writeFileSync(join(dir, 'site-backup.zip'), 'x');
    await h.run('cp site.zip site-backup.zip');
    await h.run('cp x gone-backup.zip');
    await h.fire('tool_result', { toolName: 'ask_user', details: { outcome: 'auto', question: 'Which option?' } });
    await h.reply(); await h.settle();
    const text = h.sent[0].message.content;
    assert.match(text, /2 commits here are not on the branch's upstream yet/);
    assert.match(text, /No push or deploy ran after the last change/);
    assert.match(text, /live copy may sit behind Cloudflare/);
    assert.match(text, /site-backup.zip/); assert.doesNotMatch(text, /gone-backup.zip/);
    assert.match(text, /Which option\?/);
    const deployed = harness(dir, { ...facts, remote: null, unpushed: null, cacheLayers: [] });
    await deployed.ready(); await deployed.prompt(); await deployed.edit(join(dir, 'a.md'));
    await deployed.run('npm publish'); await deployed.reply(); await deployed.settle();
    assert.equal(deployed.sent.length, 0);
    await deployed.edit(join(dir, 'b.md')); await deployed.reply(); await deployed.settle();
    assert.match(deployed.sent[0].message.content, /No push or deploy ran/);
    const noLive = harness(dir, { ...facts, remote: null, unpushed: null, liveSigns: [] });
    await noLive.ready(); await noLive.prompt(); await noLive.edit(join(dir, 'a.md')); await noLive.reply(); await noLive.settle();
    assert.equal(noLive.sent.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const BG_TERMINAL = 'pi-background-tasks:terminal:v1';

function harness(cwd = '/p', reach = { root: null, remote: null, unpushed: null, liveSigns: [], cacheLayers: [] }) {
  const handlers = {}, listeners = {}, sent = [];
  const pi = {
    on: (name, fn) => { (handlers[name] ??= []).push(fn); },
    events: { on: (name, fn) => { (listeners[name] ??= []).push(fn); } },
    sendMessage: async (message, options) => { sent.push({ message, options }); },
  };
  const ctx = { cwd, hasPendingMessages: () => false, signal: undefined, sessionManager: { getSessionId: () => 'check-gate-fixture', getBranch: () => [] } };
  checkGate(pi, () => reach);
  const fire = async (name, event) => { let out; for (const fn of handlers[name] ?? []) out = (await fn(event, ctx)) ?? out; return out; };
  const done = fire('session_start', {});
  return {
    sent,
    ready: () => done,
    prompt: (source = 'interactive', text = 'do it') => fire('input', { source, text }),
    edit: (path) => fire('tool_result', { toolName: 'edit', input: { path }, details: {}, content: [], isError: false }),
    run: (command, { exitCode = 0, output = 'check passed', isError = false } = {}) => fire('tool_result', { toolName: 'bash', input: { command }, details: { exitCode }, content: [{ type: 'text', text: output }], isError }),
    screenshot: () => fire('tool_result', { toolName: 'browser_session', input: { action: 'screenshot' }, details: {}, content: [], isError: false }),
    read: (path, content = []) => fire('tool_result', { toolName: 'read', input: { path }, details: {}, content, isError: false }),
    // The shapes the background-tasks tools return: bg_run and bg_logs carry a task snapshot, bg_status a list of them, bg_wait the provider outcome.
    bgRun: (command, id = 'b1') => fire('tool_result', { toolName: 'bg_run', input: { command, isAgent: false }, details: { task: { id, command, status: 'running' } }, content: [{ type: 'text', text: `Started background task ${id}` }], isError: false }),
    fire,
    bgWait: (id, status = 'completed', exitCode = 0) => fire('tool_result', { toolName: 'bg_wait', input: { id }, details: { mode: 'management', results: [], providerOutcome: { provider: 'bg_run', id, status, ...(exitCode === undefined ? {} : { exitCode }) } }, content: [{ type: 'text', text: `Waited 3s. Background task "${id}" ${status}${exitCode === undefined ? '' : ` (exit ${exitCode})`}.` }], isError: false }),
    bgStatus: (...tasks) => fire('tool_result', { toolName: 'bg_status', input: {}, details: { tasks }, content: [{ type: 'text', text: tasks.map(task => `${task.id} ${task.status}`).join('\n') }], isError: false }),
    bgLogs: (task, output) => fire('tool_result', { toolName: 'bg_logs', input: { taskId: task.id }, details: { task, path: '/x', bytesRead: output.length, truncated: false, tail: true }, content: [{ type: 'text', text: output }], isError: false }),
    terminal: (task) => { for (const fn of listeners[BG_TERMINAL] ?? []) fn({ schema_version: 1, task }); },
    reply: (text = 'done', stopReason = 'stop') => fire('message_end', { message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } }),
    settle: () => fire('agent_settled', {}),
    call: (command, toolName = 'bash') => fire('tool_call', { toolName, input: { command } }),
  };
}
const start = async () => { const h = harness(); await h.ready(); await h.prompt(); return h; };

test('a child never emits bearings', async () => {
  const old = process.env.PI_SUBAGENT_CHILD; process.env.PI_SUBAGENT_CHILD = '1';
  try {
    const h = harness('/p', { root: '/p', remote: 'origin', unpushed: 2, liveSigns: ['deploy.sh'], cacheLayers: [] });
    await h.ready(); await h.prompt(); await h.edit('/p/a.ts'); await h.reply(); await h.settle();
    assert.equal(h.sent.length, 0);
  } finally { if (old === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = old; }
});

test('edit then settle sends one continuation, and a second settle does not repeat it', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts'); await h.reply(); await h.settle();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /Code changed after its last check: src\/a\.ts\./);
  assert.doesNotMatch(h.sent[0].message.content, /list every copy the change must reach|\[bearings\]/);
  assert.equal(h.sent[0].options.triggerTurn, true);
  await h.reply(); await h.settle();
  assert.equal(h.sent.length, 1, 'once per prompt');
});

test('edit, passing check, settle sends nothing', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts'); await h.run('npm test', { output: '5 passed' }); await h.reply(); await h.settle();
  assert.equal(h.sent.length, 0);
});

test('a failing check names the command and the failure', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts');
  await h.run('npm test 2>&1 | tail -5', { output: 'Tests: 2 failed, 7 passed' });
  await h.reply(); await h.settle();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /The last check failed: `npm test 2>&1 \| tail -5` — Tests: 2 failed/);
});

test('a report that already states the failed check is not asked to do it again', async () => {
  for (const report of ['Two tests still fail: the retry case and the timeout case.', 'I ran `npm test 2>&1 | tail -5` and read the output; the build is red.']) {
    const h = await start();
    await h.edit('/p/src/a.ts');
    await h.run('npm test 2>&1 | tail -5', { output: 'Tests: 2 failed, 7 passed' });
    await h.reply(report); await h.settle();
    assert.equal(h.sent.length, 0, report);
  }
  // a success claim next to the failure still gets the notice
  for (const report of ['All tests pass; fixed the failing test.', 'The build is green now, the earlier failure was a typo.', 'Ran `npm test 2>&1 | tail -5`.']) {
    const h = await start();
    await h.edit('/p/src/a.ts');
    await h.run('npm test 2>&1 | tail -5', { output: 'Tests: 2 failed, 7 passed' });
    await h.reply(report); await h.settle();
    assert.match(h.sent[0]?.message.content ?? '', /The last check failed/, report);
  }
  {
    const h = await start();
    await h.edit('/p/src/a.ts');
    await h.run('npm test', { output: 'Tests: 2 failed, 7 passed' });
    await h.reply('npm test still fails: 2 failed'); await h.settle();
    assert.equal(h.sent.length, 0);
  }
  // unchecked code is still asked about, whatever the report says
  const h = await start();
  await h.edit('/p/src/a.ts'); await h.reply('The failure was a typo; fixed.'); await h.settle();
  assert.match(h.sent[0].message.content, /Code changed after its last check/);
});

test('notes, an interrupted run and a stop with work pending stay silent', async () => {
  const h = await start();
  await h.edit('/p/README.md'); await h.reply(); await h.settle();
  assert.equal(h.sent.length, 0, 'a note is not code');
  await h.edit('/p/a.py'); await h.reply('stopped', 'aborted'); await h.settle();
  assert.equal(h.sent.length, 0, 'an interrupt is not a finish');
});

test('a push is held once per prompt while code is unchecked', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts');
  const first = await h.call('git push origin main');
  assert.equal(first.block, true);
  assert.match(first.reason, /Hold the push: code changed after its last check \(src\/a\.ts\)/);
  assert.equal(await h.call('git push origin main'), undefined, 'the second attempt goes through');
  assert.equal(await h.call('git status'), undefined);
  await h.prompt(); await h.run('npm test');
  assert.equal(await h.call('git push'), undefined, 'nothing unchecked');
});

test('a push started in the background is held like one run in the foreground', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts');
  const first = await h.call('git push origin main', 'bg_run');
  assert.equal(first.block, true);
  assert.match(first.reason, /Hold the push: code changed after its last check \(src\/a\.ts\)/);
  assert.equal(await h.call('git push origin main', 'bg_run'), undefined, 'the second attempt goes through');
  assert.equal(await h.call('git push origin main', 'read'), undefined, 'other tools are not commands');
});

test('a final report that defers work after changes is named once, joined with the check text', async () => {
  const h = await start();
  await h.edit('/p/a.ts'); await h.run('npm test');
  await h.reply('Fixed. The migration follows as its own small update.'); await h.settle();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /Your report puts off «follows as its own small update»/);
});

test('a visible change with no look is asked for, and a screenshot clears it', async () => {
  const h = await start();
  await h.edit('/p/site/index.html'); await h.reply(); await h.settle();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /Changed and not looked at: site\/index\.html\./);
  const looked = await start();
  await looked.edit('/p/site/index.html'); await looked.screenshot(); await looked.reply(); await looked.settle();
  assert.equal(looked.sent.length, 0);
});

test('the switches turn the gate off', async () => {
  process.env.PI_LOOK_GATE = '0';
  try {
    const h = await start();
    await h.edit('/p/site/index.html'); await h.reply(); await h.settle();
    assert.equal(h.sent.length, 0, 'PI_LOOK_GATE=0 silences the look part');
    await h.edit('/p/a.ts'); await h.reply(); await h.settle();
    assert.equal(h.sent.length, 1, 'the check part still speaks');
  } finally { delete process.env.PI_LOOK_GATE; }
  process.env.PI_CHECK_GATE = '0';
  try {
    const h = await start();
    await h.edit('/p/a.ts'); await h.reply(); await h.settle();
    assert.equal(h.sent.length, 0);
  } finally { delete process.env.PI_CHECK_GATE; }
});

test('one message per settle and one hold per command across the older gates', async () => {
  const h = await start();
  assert.equal(ev.checkGateCovers(), false, 'nothing unchecked');
  await h.edit('/p/src/a.ts');
  await h.reply();
  assert.equal(ev.checkGateCovers(), true, 'the older test and checkpoint nudges stay silent when the gate will ask');
  await h.settle();
  assert.equal(ev.checkGateCovers(), true, 'and when it just asked, whichever owner settles second');
  await h.run('npm test'); await h.prompt();
  assert.equal(ev.checkGateCovers(), false);
  // a command another gate already held passes this one
  await h.edit('/p/src/b.ts');
  ev.noteHeld('git push origin main', 'receipts');
  assert.equal(await h.call('git push origin main'), undefined);
  ev.clearHeld();
  assert.equal((await h.call('git push origin main')).block, true);
});

test('a user who forbids running checks or opening a browser is understood, a plain mention is not', () => {
  const bans = (text) => ev.runsForbiddenBy(text);
  for (const text of [
    "don't run tests", 'Do not run the tests', 'please dont run any tests', 'never run the build', 'no builds', 'No tests please.', 'skip the tests', 'without running anything',
    "don't test it", 'no need to run the checks', 'just fix it, do not run the linter', 'Do not run unit tests, write the code only',
    'sadece kodu yaz, çalıştırma', 'testleri çalıştırma', 'çalıştırmayın', 'çalıştırmadan yaz', 'test etme', 'build alma', 'derleme yapma', 'testlere gerek yok', 'sadece kodu yaz, calistirma',
  ]) assert.equal(bans(text).check, true, text);
  for (const text of ['do not run anything', "Don't execute anything", 'hiçbir şey çalıştırma', 'hicbir sey calistirma', 'nothing should be run']) assert.deepEqual(bans(text), { check: true, look: true }, text);
  for (const text of ["don't open a browser", 'no screenshots', 'do not take screenshots', 'without opening a browser', 'tarayıcı açma', 'ekran görüntüsü alma', 'screenshot alma'])
    assert.deepEqual(bans(text), { check: false, look: true }, text);
  for (const text of [
    'run the tests and tell me', 'Run npm test, then fix whatever fails', "don't forget to run the tests", 'do not skip the tests', 'please run the build before you push',
    'I never run tests on Fridays, but you should', 'do not run tests in production', 'skip tests for docs', 'add a command that runs the tests', 'no tests failed?',
    'testleri çalıştır', 'testleri çalıştırma komutunu ekle', 'derleme hatasını düzelt', 'take a screenshot of the page', 'open the browser and look',
    'Fix the bug:\n```\nnpm test -- --no-tests\n```\n> do not run anything\nthanks',
  ]) assert.deepEqual(bans(text), { check: false, look: false }, text);
});

test('the older nudges are muted only while the gate will ask about the same code at this settle', async () => {
  // the run did not end with a stop: the gate is silent, the other nudges speak
  const interrupted = await start();
  await interrupted.edit('/p/src/a.ts'); await interrupted.reply('stopped', 'aborted');
  assert.equal(ev.checkGateCovers(), false, 'an interrupt is not a finish');
  await interrupted.reply('done', 'stop');
  assert.equal(ev.checkGateCovers(), true, 'a stop with unchecked code is');
  // the gate asked on an earlier turn: it stays silent for the rest of the prompt, so the others may speak
  const asked = await start();
  await asked.edit('/p/src/a.ts'); await asked.reply(); await asked.settle();
  assert.equal(ev.checkGateCovers(), true);
  await asked.reply('still not checked'); await asked.settle();
  assert.equal(asked.sent.length, 1);
  assert.equal(ev.checkGateCovers(), false, 'the gate does not ask twice');
  // a failure the report already states is not asked again
  const stated = await start();
  await stated.edit('/p/src/a.ts'); await stated.run('npm test', { exitCode: 1, output: '2 failed' });
  await stated.reply('The tests still fail: 2 failed, the cause is in a.ts.');
  assert.equal(ev.checkGateCovers(), false, 'the report states the failure, the gate has nothing to add');
});

test('a user who says not to run anything gets no check ask and no push hold', async () => {
  for (const text of ["Write the parser. Don't run tests.", 'do not run anything', 'sadece kodu yaz, çalıştırma', 'no builds please']) {
    const h = harness(); await h.ready(); await h.prompt('interactive', text);
    await h.edit('/p/src/a.ts');
    assert.equal(await h.call('git push origin main'), undefined, `${text}: no hold`);
    await h.reply(); assert.equal(ev.checkGateCovers(), false, `${text}: the older nudges are not muted`);
    await h.settle();
    assert.equal(h.sent.length, 0, text);
  }
  // the next prompt is the user's again: a plain mention keeps the gate on
  const h = harness(); await h.ready(); await h.prompt('interactive', "Don't run tests.");
  await h.edit('/p/src/a.ts'); await h.reply(); await h.settle();
  assert.equal(h.sent.length, 0);
  await h.prompt('interactive', 'Now run the tests and tell me what fails.');
  await h.edit('/p/src/b.ts'); await h.reply(); await h.settle();
  assert.equal(h.sent.length, 1);
  // an extension's own message is not the user's
  const e = harness(); await e.ready(); await e.prompt('interactive', "Don't run tests."); await e.prompt('extension', 'run the tests');
  await e.edit('/p/src/a.ts'); await e.reply(); await e.settle();
  assert.equal(e.sent.length, 0, 'the ban stands for the prompt');
  // deferring work is not running anything: that ask stays
  const d = harness(); await d.ready(); await d.prompt('interactive', "Don't run tests.");
  await d.edit('/p/src/a.ts'); await d.reply('Done. The docs follow as its own small update.'); await d.settle();
  assert.equal(d.sent.length, 1);
  assert.doesNotMatch(d.sent[0].message.content, /Code changed after its last check/);
  assert.match(d.sent[0].message.content, /puts off/);
});

test('the look follows a ban on browsers and screenshots, and the check part stays', async () => {
  for (const text of ["Don't open a browser.", 'no screenshots', 'tarayıcı açma']) {
    const h = harness(); await h.ready(); await h.prompt('interactive', text);
    await h.edit('/p/site/index.html'); await h.edit('/p/src/a.ts');
    await h.reply(); await h.settle();
    assert.equal(h.sent.length, 1, text);
    assert.match(h.sent[0].message.content, /Code changed after its last check/);
    assert.doesNotMatch(h.sent[0].message.content, /not looked at/, text);
  }
  const quiet = harness(); await quiet.ready(); await quiet.prompt('interactive', 'do not run anything');
  await quiet.edit('/p/site/index.html'); await quiet.reply(); await quiet.settle();
  assert.equal(await quiet.call('git push'), undefined);
  assert.equal(quiet.sent.length, 0);
});

test('fixtures and mail templates are not asked for a look', async () => {
  const h = await start();
  for (const file of ['/p/tests/fixtures/page.html', '/p/emails/welcome.html']) await h.edit(file);
  await h.reply(); await h.settle();
  assert.equal(h.sent.length, 0);
  // the test file's own code is still checked, and a test page of it is not looked at
  await h.edit('/p/src/Card.test.tsx'); await h.reply(); await h.settle();
  assert.match(h.sent[0].message.content, /Card\.test\.tsx/);
  assert.doesNotMatch(h.sent[0].message.content, /not looked at/);
});

// A project folder with real image files: whether a read image counts as a look depends on when the file was written.
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'check-gate-'));
  const image = (name, ageMs) => {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'png');
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
    return file;
  };
  return { dir, page: join(dir, 'site/page.html'), image, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const startIn = async cwd => { const h = harness(cwd); await h.ready(); await h.prompt(); return h; };
const PICTURE = [{ type: 'image', data: 'x', mimeType: 'image/png' }];

test('reading an old image from the project is not a look at the page that changed', async () => {
  const p = project();
  try {
    const h = await startIn(p.dir);
    await h.edit(p.page);
    await h.read(p.image('logo.png', 3_600_000), PICTURE);
    await h.reply(); await h.settle();
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].message.content, /Changed and not looked at: site\/page\.html/);
    // the push hold names it too
    const pushed = await startIn(p.dir);
    await pushed.edit(p.page);
    await pushed.read(join(p.dir, 'logo.png'), PICTURE);
    assert.match((await pushed.call('git push')).reason, /Changed and not looked at: site\/page\.html/);
  } finally { p.cleanup(); }
});

test('an image written after the change is a look, found by relative path, with a little slack for coarse mtimes', async () => {
  const p = project();
  try {
    for (const [path, ageMs] of [['shots/new.png', 0], ['./shots/slack.PNG', 1_000]]) {
      const h = await startIn(p.dir);
      await h.edit(p.page);
      p.image(path.replace(/^\.\//, ''), ageMs);
      await h.read(path, PICTURE);
      await h.reply(); await h.settle();
      assert.equal(h.sent.length, 0, path);
    }
    // not later than the slack allows
    const h = await startIn(p.dir);
    await h.edit(p.page);
    await h.read(p.image('shots/stale.png', 10_000), PICTURE);
    await h.reply(); await h.settle();
    assert.equal(h.sent.length, 1);
  } finally { p.cleanup(); }
});

test('an image that cannot be read from disk is not a look, and a page read from a document is', async () => {
  const p = project();
  try {
    const missing = await startIn(p.dir);
    await missing.edit(p.page); await missing.read('shots/gone.png', PICTURE); await missing.reply(); await missing.settle();
    assert.equal(missing.sent.length, 1);
    const text = await startIn(p.dir);
    await text.edit(p.page); await text.read(p.image('notes.png', 0), []); await text.reply(); await text.settle();
    assert.equal(text.sent.length, 0, 'a fresh image path is a look even when the tool shows no image part');
    const pdf = await startIn(p.dir);
    await pdf.edit(p.page); await pdf.read(join(p.dir, 'out.pdf'), PICTURE); await pdf.reply(); await pdf.settle();
    assert.equal(pdf.sent.length, 0, 'a rendered PDF page is image content from a path that is not an image file');
    const plain = await startIn(p.dir);
    await plain.edit(p.page); await plain.read(join(p.dir, 'out.pdf'), [{ type: 'text', text: 'words' }]); await plain.reply(); await plain.settle();
    assert.equal(plain.sent.length, 1, 'text from a file shows no pixels');
  } finally { p.cleanup(); }
});

test('silent successful checks pass, but lost background results remain pending', async () => {
  const foreground = await start();
  await foreground.edit('/p/src/a.ts'); await foreground.run('npm test', { output: '' }); await foreground.reply(); await foreground.settle();
  assert.equal(foreground.sent.length, 0);
  const background = await start();
  await background.edit('/p/src/a.ts'); await background.bgRun('npm test'); await background.bgWait('b1'); await background.reply(); await background.settle();
  assert.equal(background.sent.length, 0);
  const contradictory = await start();
  await contradictory.edit('/p/src/a.ts'); await contradictory.bgRun('npm test');
  contradictory.terminal({ id: 'b1', status: 'completed', exitCode: 0 });
  await contradictory.bgLogs({ id: 'b1', status: 'completed', exitCode: 0 }, 'EXIT_CODE=3');
  await contradictory.reply(); await contradictory.settle();
  assert.match(contradictory.sent[0]?.message.content ?? '', /EXIT_CODE=3/);
  for (const exitCode of [0, 1]) {
    const h = await start();
    await h.edit('/p/src/a.ts'); await h.bgRun('npm test');
    h.terminal({ id: 'b1', status: 'completed' });
    await h.bgLogs({ id: 'b1', status: 'completed', exitCode }, '');
    await h.reply(); await h.settle();
    if (exitCode) assert.match(h.sent[0]?.message.content ?? '', /last check failed/);
    else assert.equal(h.sent.length, 0);
  }
});

test('a check started in the background does not count until it finishes', async () => {
  const started = await start();
  await started.edit('/p/src/a.ts'); await started.bgRun('npm test'); await started.reply(); await started.settle();
  assert.match(started.sent[0]?.message.content ?? '', /Code changed after its last check: src\/a\.ts\./, 'still unchecked while it runs');

  const passed = await start();
  await passed.edit('/p/src/a.ts'); await passed.bgRun('npm test'); await passed.bgLogs({ id: 'b1', status: 'completed', exitCode: 0 }, 'tests passed'); await passed.reply(); await passed.settle();
  assert.equal(passed.sent.length, 0);

  for (const [status, exitCode] of [['failed', 1], ['killed', undefined]]) {
    const failed = await start();
    await failed.edit('/p/src/a.ts'); await failed.bgRun('npm test'); await failed.bgWait('b1', status, exitCode); await failed.reply(); await failed.settle();
    assert.match(failed.sent[0]?.message.content ?? '', /The last check failed: `npm test`/, status);
  }

  // an id the gate never saw start a check changes nothing
  const other = await start();
  await other.edit('/p/src/a.ts'); await other.bgWait('elsewhere'); await other.reply(); await other.settle();
  assert.match(other.sent[0]?.message.content ?? '', /Code changed after its last check/);
});

test('bg_status, bg_logs and the terminal event end a background check with its real exit and output', async () => {
  const running = await start();
  await running.edit('/p/src/a.ts'); await running.bgRun('npm test'); await running.bgStatus({ id: 'b1', status: 'running' }); await running.reply(); await running.settle();
  assert.match(running.sent[0]?.message.content ?? '', /Code changed after its last check/, 'a running task is not a result');

  const status = await start();
  await status.edit('/p/src/a.ts'); await status.bgRun('npm test');
  await status.bgStatus({ id: 'zz', status: 'completed', exitCode: 0 }, { id: 'b1', status: 'failed', exitCode: 2 }); await status.reply(); await status.settle();
  assert.match(status.sent[0]?.message.content ?? '', /The last check failed: `npm test`/);

  // the exit of `| tail` is not the check's: the output decides
  const logs = await start();
  await logs.edit('/p/src/a.ts'); await logs.bgRun('npm test 2>&1 | tail -5');
  await logs.bgLogs({ id: 'b1', status: 'completed', exitCode: 0 }, 'Tests: 2 failed, 7 passed'); await logs.reply(); await logs.settle();
  assert.match(logs.sent[0]?.message.content ?? '', /The last check failed: `npm test 2>&1 \| tail -5` — Tests: 2 failed/);

  // the registry announces every end, also when the agent never asks
  const passing = await start();
  await passing.edit('/p/src/a.ts'); await passing.bgRun('npm test'); passing.terminal({ id: 'b1', status: 'completed', exitCode: 0 }); await passing.reply(); await passing.settle();
  assert.equal(passing.sent.length, 0);
  const failing = await start();
  await failing.edit('/p/src/a.ts'); await failing.bgRun('npm test'); failing.terminal({ id: 'b1', status: 'failed', exitCode: 1 }); await failing.reply(); await failing.settle();
  assert.match(failing.sent[0]?.message.content ?? '', /The last check failed/);
  // a second report of the same end changes nothing
  failing.terminal({ id: 'b1', status: 'completed', exitCode: 0 });
  assert.equal(failing.sent.length, 1);
});

test('code edited while a background check ran is still unchecked when it passes', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts'); await h.bgRun('npm test'); await h.edit('/p/src/b.ts'); await h.bgLogs({ id: 'b1', status: 'completed', exitCode: 0 }, 'tests passed'); await h.reply(); await h.settle();
  assert.match(h.sent[0]?.message.content ?? '', /Code changed after its last check: src\/b\.ts\./);
  // the same file edited again after the start
  const again = await start();
  await again.edit('/p/src/a.ts'); await again.bgRun('npm test'); await again.edit('/p/src/a.ts'); await again.bgLogs({ id: 'b1', status: 'completed', exitCode: 0 }, 'tests passed'); await again.reply(); await again.settle();
  assert.match(again.sent[0]?.message.content ?? '', /Code changed after its last check: src\/a\.ts\./);
});

test('a push is held while the background check runs and goes through once it passed', async () => {
  const running = await start();
  await running.edit('/p/src/a.ts'); await running.bgRun('npm test');
  assert.match((await running.call('git push origin main')).reason, /Hold the push: code changed after its last check \(src\/a\.ts\)/);
  const passed = await start();
  await passed.edit('/p/src/a.ts'); await passed.bgRun('npm test'); await passed.bgLogs({ id: 'b1', status: 'completed', exitCode: 0 }, 'tests passed');
  assert.equal(await passed.call('git push origin main'), undefined);
  const failed = await start();
  await failed.edit('/p/src/a.ts'); await failed.bgRun('npm test'); await failed.bgWait('b1', 'failed', 1);
  assert.match((await failed.call('git push origin main')).reason, /Hold the push: the last check failed \(`npm test`\)/);
});

test('a check that managed bash detached to the background is not a pass yet', async () => {
  const h = await start();
  await h.edit('/p/src/a.ts');
  await h.run('npm test', { output: '[managed bash] Still running — detached to background after 30s grace.\n  job: j1 · pid 4 · state: running' });
  await h.reply('Done.'); await h.settle();
  assert.match(h.sent[0]?.message.content ?? '', /Code changed after its last check/);
});

test('a piped background check that printed a failure is a failure, read from its output file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-bg-out-'));
  try {
    const file = join(dir, 'b1.output');
    writeFileSync(file, 'Tests: 2 failed, 7 passed\n');
    const h = await start();
    await h.edit('/p/src/a.ts');
    await h.fire('tool_result', { toolName: 'bg_run', input: { command: 'npm test 2>&1 | tail -5' }, details: { task: { id: 'b1', status: 'running', outputPath: file } }, content: [{ type: 'text', text: 'Started background task b1' }], isError: false });
    await h.bgWait('b1');
    await h.reply(); await h.settle();
    assert.match(h.sent[0]?.message.content ?? '', /The last check failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a docs site page is a page; the user ban on running reaches other owners', () => {
  assert.equal(ev.isVisibleFile('/p/docs/index.html', '/p'), true);
  const ledger = ev.createCheckLedger();
  ledger.newPrompt("Write the parser, don't run the tests.");
  assert.equal(ledger.checksForbidden(), true);
  ledger.newPrompt('Write the parser and run the tests.');
  assert.equal(ledger.checksForbidden(), false);
});

test('completed output paths are evicted before an older running check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-evict-'));
  try {
    const file = join(dir, 'output'); writeFileSync(file, 'Tests: 2 failed, 7 passed\n');
    const h = await start(); await h.edit('/p/src/a.ts');
    const run = (id, command) => h.fire('tool_result', { toolName: 'bg_run', input: { command }, details: { task: { id, status: 'running', outputPath: file } }, content: [], isError: false });
    await run('check', 'npm test 2>&1 | tail -5');
    for (let i = 0; i < 31; i++) { await run(`other${i}`, 'echo hello'); h.terminal({ id: `other${i}`, status: 'completed', exitCode: 0 }); }
    await run('new', 'echo hello');
    h.terminal({ id: 'check', status: 'completed', exitCode: 0 });
    await h.reply(); await h.settle();
    assert.match(h.sent[0]?.message.content ?? '', /The last check failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const pass = { failed: false, output: 'ok' };
const unchecked = ledger => ledger.snapshot().unchecked.sort();
const changed = (files, cwd = '/p') => { const ledger = ev.createCheckLedger(); for (const file of files) ledger.change(file.startsWith('/') ? file : `${cwd}/${file}`, cwd); return ledger; };

test('a whole-project check clears every earlier change', () => {
  for (const command of ['npm test', 'pnpm run build', 'cargo test', 'make', 'go test ./...', 'pytest', 'pytest -q -k "slow"', 'tsc', 'tsc -p tsconfig.json', 'npx tsc --build', 'gradle test', 'mvn verify', 'dotnet test X.csproj', './scripts/test.sh', 'curl -s http://localhost:3000/health', 'eslint .']) {
    const ledger = changed(['a.ts', 'src/b.py', 'lib/c.go']);
    ledger.check(command, pass);
    assert.deepEqual(unchecked(ledger), [], command);
  }
});

test('a check that names files clears only the changed files it names or holds', () => {
  const run = (command, files = ['a.ts', 'src/b.js', 'src/deep/c.js', 'lib/d.js']) => { const ledger = changed(files); ledger.check(command, pass); return unchecked(ledger); };
  assert.deepEqual(run('node --check src/b.js'), ['a.ts', 'lib/d.js', 'src/deep/c.js'], 'one named file');
  assert.deepEqual(run('node --check ./src/b.js && node --check lib/d.js'), ['a.ts', 'src/deep/c.js'], 'two checks joined, each by name');
  assert.deepEqual(run('node --check other.js'), ['a.ts', 'lib/d.js', 'src/b.js', 'src/deep/c.js'], 'a check of some other file proves none of these');
  assert.deepEqual(run('eslint src/'), ['a.ts', 'lib/d.js'], 'a named folder covers what lives under it');
  assert.deepEqual(run('eslint src --fix'), ['a.ts', 'lib/d.js'], 'a bare folder name counts when a changed file lives in it');
  assert.deepEqual(run('eslint -c cfg.json --ext .js src/b.js'), ['a.ts', 'lib/d.js', 'src/deep/c.js'], 'config and flag values are not files to check');
  assert.deepEqual(run('node --check /p/src/b.js'), ['a.ts', 'lib/d.js', 'src/deep/c.js'], 'an absolute path is read against the project');
  assert.deepEqual(run('cd /p/src && node --check b.js'), ['a.ts', 'lib/d.js', 'src/deep/c.js'], 'a cd in front moves the base');
  assert.deepEqual(run('python app.py'), ['a.ts', 'lib/d.js', 'src/b.js', 'src/deep/c.js'], 'running a program proves the file it runs');
});

test('a scoped check keeps the failure handling and the revision rule', () => {
  const ledger = changed(['a.ts', 'src/b.js']);
  const outcome = ledger.check('node --check src/b.js', { failed: true, output: 'SyntaxError: nope' });
  assert.equal(outcome.kind, 'fail');
  assert.deepEqual(unchecked(ledger), ['a.ts']);
  assert.equal(ledger.snapshot().failed.command, 'node --check src/b.js');
  ledger.change('/p/src/b.js', '/p');
  ledger.check('node --check src/b.js', pass);
  assert.deepEqual(unchecked(ledger), ['a.ts'], 'the pass clears b.js again and the failure');
  assert.equal(ledger.snapshot().failed, undefined);
  assert.match(ledger.finish({ check: true, look: true }), /Code changed after its last check: a\.ts\./);
});

test('a test run on a test file covers the sources its name or its imports tie to it, and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cov-'));
  try {
    mkdirSync(join(dir, 'tests')); mkdirSync(join(dir, 'lib')); mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'tests/parser.test.mjs'), "import test from 'node:test';\nimport { read } from '../lib/reader.mjs';\nconst note = 'writer';\n");
    const files = ['lib/parser.mjs', 'lib/reader.mjs', 'lib/writer.mjs', 'lib/index.mjs', 'other/index.mjs', 'tests/parser.test.mjs'];
    const run = command => { const ledger = changed(files.map(file => join(dir, file)), dir); ledger.check(command, pass); return unchecked(ledger); };
    assert.deepEqual(run('node --test tests/parser.test.mjs'), ['lib/index.mjs', 'lib/writer.mjs', 'other/index.mjs'], 'name (parser), import line (reader) and the test itself; a word in a string is not an import');
    assert.deepEqual(run(`cd ${dir} && node --test-reporter=spec --test tests/parser.test.mjs`), ['lib/index.mjs', 'lib/writer.mjs', 'other/index.mjs'], 'wrapped and flagged the same way');
    assert.deepEqual(run('npm test -- tests/parser.test.mjs'), ['lib/index.mjs', 'lib/writer.mjs', 'other/index.mjs'], 'arguments after -- name the tests');
    assert.deepEqual(run('node --check tests/parser.test.mjs'), files.filter(file => file !== 'tests/parser.test.mjs').sort(), 'a syntax check of a test file is not a test run');
    assert.deepEqual(run('node --test tests/missing.test.mjs'), [...files].sort(), 'a test file that cannot be read ties nothing');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a common file name needs its folder to match: index in one folder is not index in another', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cov-'));
  try {
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests/menu.test.mjs'), "import { open } from '../ui/menu/index.mjs';\n");
    const ledger = changed(['ui/menu/index.mjs', 'ui/footer/index.mjs'].map(file => join(dir, file)), dir);
    ledger.check('node --test tests/menu.test.mjs', pass);
    assert.deepEqual(unchecked(ledger), ['ui/footer/index.mjs']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed check stays failed until a pass covers its files; a whole-project pass clears it', () => {
  const failing = { failed: true, output: 'SyntaxError: nope' };
  const ledger = changed(['src/a.js', 'src/b.js', 'lib/c.js']);
  ledger.check('node --check src/a.js && node --check src/b.js', failing);
  assert.equal(ledger.snapshot().failed.command, 'node --check src/a.js && node --check src/b.js');
  ledger.check('node --check lib/c.js', pass);
  assert.ok(ledger.snapshot().failed, 'a pass on another file does not clear it');
  ledger.check('node --check src/a.js', pass);
  assert.ok(ledger.snapshot().failed, 'one of its two files is not enough');
  ledger.check('node --check ./src/b.js', pass);
  assert.equal(ledger.snapshot().failed, undefined, 'every file it covered now passed');

  const whole = changed(['src/a.js', 'lib/c.js']);
  whole.check('npm test', failing);
  whole.check('node --check src/a.js', pass);
  assert.ok(whole.snapshot().failed, 'a failed whole-project check needs a whole-project pass');
  whole.check('npm run build', pass);
  assert.equal(whole.snapshot().failed, undefined);

  const scoped = changed(['src/a.js', 'lib/c.js']);
  scoped.check('node --check src/a.js', failing);
  scoped.check('make', pass);
  assert.equal(scoped.snapshot().failed, undefined, 'a whole-project pass clears a scoped failure');
  assert.deepEqual(unchecked(scoped), []);

  const unrelated = changed(['lib/c.js']);
  unrelated.check('node --check other.js', failing);
  unrelated.check('node --check lib/c.js', pass);
  assert.ok(unrelated.snapshot().failed, 'a failure that covered no changed file is cleared by the same command or a whole-project pass');
  unrelated.check('node --check other.js', pass);
  assert.equal(unrelated.snapshot().failed, undefined);
});

test('node flags that take a value may stand before --test, --check and -c', () => {
  for (const command of ['node --import tsx --test tests/a.test.mjs', 'node --require ./setup.cjs --test tests/a.test.mjs', 'node --loader ts-node/esm --test', 'node --experimental-strip-types --experimental-test-coverage --test tests/a.test.ts', 'node -r ts-node/register --check a.js', 'node --import=tsx --test tests/a.test.mjs', 'node --env-file .env --test']) {
    assert.equal(ev.isCheckToolStep(command), true, command);
  }
  for (const command of ['node --import tsx app.mjs', 'node --import tsx --version', 'node --import tsx']) assert.equal(ev.isCheckToolStep(command), false, command);
  const ledger = changed(['lib/a.mjs', 'lib/b.mjs']);
  ledger.check('node --import tsx --test tests/a.test.mjs', pass);
  assert.deepEqual(unchecked(ledger), ['lib/b.mjs'], 'the import value is not read as a file the command checks');
});

test('each failed check stays outstanding until a pass answers it', () => {
  const failing = { failed: true, output: 'SyntaxError: nope' };
  const ledger = changed(['a.js', 'b.js']);
  ledger.check('node --check a.js', failing);
  ledger.check('node --check b.js', failing);
  assert.equal(ledger.snapshot().failed.command, 'node --check b.js', 'the latest failure is the one named');
  ledger.check('node --check b.js', pass);
  assert.equal(ledger.snapshot().failed?.command, 'node --check a.js', 'b passing does not answer a');
  assert.match(ledger.finish({ check: true, look: true }) ?? '', /The last check failed: `node --check a\.js`/);
  ledger.check('node --check ./a.js', pass);
  assert.equal(ledger.snapshot().failed, undefined);
  const many = changed([]);
  for (let i = 0; i < 12; i++) many.check(`node --check f${i}.js`, failing);
  assert.equal(many.snapshot().failed.command, 'node --check f11.js');
  many.check('make', pass);
  assert.equal(many.snapshot().failed, undefined, 'a whole-project pass answers every outstanding failure');
});

test('a file edited again while a background check ran is neither marked checked nor cleared of its failure', () => {
  const ledger = changed(['a.js']);
  ledger.check('node --check ./a.js', { failed: true, output: 'SyntaxError: nope' });
  ledger.check('node --check a.js', { background: true, taskId: 't1' });
  ledger.change('/p/a.js', '/p');
  ledger.backgroundEnded('t1', { failed: false, output: 'ok' });
  assert.deepEqual(unchecked(ledger), ['a.js'], 'the newer edit is still unchecked');
  assert.equal(ledger.snapshot().failed?.command, 'node --check ./a.js', 'and the earlier failure is not answered by a run that predates the edit');
  ledger.check('node --check a.js', pass);
  assert.deepEqual(unchecked(ledger), []);
  assert.equal(ledger.snapshot().failed, undefined);
});

test('a whole-project runner after cd covers only that folder', () => {
  const files = ['packages/a/x.js', 'packages/a/deep/y.js', 'packages/b/z.js', 'root.js'];
  const run = command => { const ledger = changed(files); ledger.check(command, pass); return unchecked(ledger); };
  assert.deepEqual(run('cd packages/a && npm test'), ['packages/b/z.js', 'root.js']);
  assert.deepEqual(run('cd /p/packages/a && npm run build'), ['packages/b/z.js', 'root.js']);
  assert.deepEqual(run('cd packages/a && pytest'), ['packages/b/z.js', 'root.js'], 'a bare runner is whole-project inside the folder');
  assert.deepEqual(run('cd packages/a && eslint .'), ['packages/b/z.js', 'root.js']);
  assert.deepEqual(run('cd packages/b && make test && cd ../.. && npm test'), [], 'back at the root the next runner covers everything');
});

test('alternatives joined by || cover only what every alternative covers', () => {
  const files = ['a.js', 'b.js', 'c.js'];
  const run = command => { const ledger = changed(files); ledger.check(command, pass); return unchecked(ledger); };
  assert.deepEqual(run('node --check a.js || node --check b.js'), ['a.js', 'b.js', 'c.js'], 'either may have been skipped');
  assert.deepEqual(run('node --check a.js && node --check b.js'), ['c.js'], 'both ran');
  assert.deepEqual(run('npm test || npm run lint'), [], 'two whole-project alternatives still cover everything');
  assert.deepEqual(run('npm test || node --check a.js'), ['b.js', 'c.js'], 'the narrower alternative bounds it');
  assert.deepEqual(run('node --check a.js && node --check b.js || node --check b.js'), ['a.js', 'c.js'], 'only b is covered by both chains');
  assert.deepEqual(run('npm test || true'), ['a.js', 'b.js', 'c.js'], 'a check followed by a fallback that checks nothing proves nothing');
});

test('a test file that is a pipe or a folder is not opened for import lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cov-'));
  try {
    mkdirSync(join(dir, 'tests')); mkdirSync(join(dir, 'lib'));
    execFileSync('mkfifo', [join(dir, 'tests/pipe.test.mjs')]);
    const ledger = changed(['lib/reader.mjs', 'lib/pipe.mjs'].map(file => join(dir, file)), dir);
    ledger.check('node --test tests/pipe.test.mjs', pass);
    assert.deepEqual(unchecked(ledger), ['lib/reader.mjs'], 'the name still ties pipe.mjs; a pipe cannot say what else it imports');
    mkdirSync(join(dir, 'tests/dir.test.mjs'));
    const second = changed([join(dir, 'lib/reader.mjs')], dir);
    second.check('node --test tests/dir.test.mjs', pass);
    assert.deepEqual(unchecked(second), ['lib/reader.mjs']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an ordinary session checks reader copy and controls after a plausible final answer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rulebook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = harness(dir);
  await h.ready();
  await h.prompt('interactive', 'Create README.md and build the export screen.');
  const write = async content => {
    writeFileSync(join(dir, 'invoice.html'), content);
    await h.fire('tool_result', { toolName:'write', input:{ path:'invoice.html', content }, isError:false });
  };
  const filter = '<button class="pill">Remove April filter</button>';
  const caveat = '<p>April figures cover only the first week.</p>';
  await write(filter + '<span class="badge">2026-04-01</span><div onclick="save()">Save</div><p>Internal note: remove before publishing</p>' + caveat);
  await h.reply('I finished the invoice export.');
  await h.settle();
  const prompt = h.sent.at(-1).message.content;
  for (const id of ['ENG1', 'UI2', 'UI3', 'TXT3']) assert.match(prompt, new RegExp(id));
  assert.match(prompt, /invoice\.html/);
  writeFileSync(join(dir, 'README.md'), 'Open invoice.html and choose Save.');
  await write(filter + '<time>2026-04-01</time><button onclick="save()">Save</button>' + caveat);
  await h.screenshot();
  await h.reply();
  await h.settle();
  assert.equal(h.sent.filter(m => m.message.content.includes('[delivery-review-v1]')).length, 1);
});

test('a code-only answer gets one review when two public functions repeat a policy', async () => {
  const h = harness();
  await h.ready();
  await h.prompt('interactive','Simplify these functions. Return just the module.');
  const answer = ['```js', 'export function offer(n) { return n >= 5 ? 0 : 350 }',
    'export function quote(n) { return n>=5 ? 0 : 350; }', '```'].join('\n');
  await h.reply(answer);
  await h.settle();
  const reviews = () => h.sent.filter(m => /ENG1.*offer.*quote/.test(m.message.content));
  assert.equal(reviews().length, 1);
  await h.reply(answer);
  await h.settle();
  assert.equal(reviews().length, 1, 'a deliberate exception cannot loop');
});

test('independent policies, examples and shared calls do not trigger a duplicate rule review', async () => {
  for (const text of [
    'export function offer(n){return n>4?0:50} export function quote(n){return n>4?0:500}',
    'export function offer(n){return fee(n)} export function quote(n){return fee(n)}',
    'export function a(n){return n?"left":"right"} export function b(n){return n?"up":"down"}',
    'Example of the original code:\n```js\nexport function a(n){return n>4?0:50} export function b(n){return n>4?0:50}\n```',
  ]) {
    const h = harness(); await h.ready(); await h.prompt(); await h.reply(text); await h.settle();
    assert.equal(h.sent.some(m => /ENG1/.test(m.message.content)),false);
  }
});

test('explicit file-only delivery asks once for runnable source and leaves examples alone', async () => {
  const mixed = 'Notes for the draft.\n```js\nexport const id = 1;\n```';
  const h = harness();
  await h.ready();
  await h.prompt('interactive', 'Return only the complete contents of id.mjs. Preserve the identifier.');
  const reviews = () => h.sent.filter(m => /TXT3.*source/.test(m.message.content));
  await h.reply(mixed + '\nEnd of example.');
  await h.settle();
  assert.equal(reviews().length, 1);
  await h.reply(mixed);
  await h.settle();
  assert.equal(reviews().length, 1, 'bounded follow-up');
  for (const [request, reply] of [
    ['Return only the contents of id.mjs.', 'export const id = 1;'],
    ['Explain this example in a fenced block.', mixed],
    ['Return only the contents of guide.md.', mixed],
    ['Return only the contents of id.mjs. Use a Markdown code block.', mixed],
  ]) {
    const clean = harness();
    await clean.ready(); await clean.prompt('interactive',request); await clean.reply(reply); await clean.settle();
    assert.equal(clean.sent.some(m => /TXT3/.test(m.message.content)), false, request);
  }
});

test('a module prologue cannot hide repeated policy behind a format reminder', async () => {
  for (const prologue of ['class PriceAdapter { apply(n) { return offer(n) } }', '// Fees', '"use strict";']) {
    const h = harness();
    await h.ready();
    await h.prompt('interactive', 'Return only the complete contents of fees.mjs.');
    await h.reply(['```js', prologue, 'export function offer(n){return n>=5?0:350}',
      'export function quote(n){return n>=5?0:350}', '```'].join('\n'));
    await h.settle();
    const reviews = h.sent.filter(m => m.message.content.includes('[delivery-review-v1]'));
    assert.equal(reviews.length, 1);
    assert.match(reviews[0].message.content, /ENG1.*offer.*quote/, prologue);
    assert.match(reviews[0].message.content, /TXT3.*source/, prologue);
  }
});
